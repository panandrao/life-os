// ai-work-sync: the link between RaoOS and the AI Work Tracker on the Mac.
//
// Auth: an access key in the x-sync-token header, checked as SHA-256 against the row named
// 'ai-work-sync' in public.sync_tokens. Only the hash is stored, so there is no key in this file.
// verify_jwt is off because the caller is a script on the Mac that holds no Supabase sign-in.
//
// Three requests, all from the tracker:
//   - a summary ({ projects: [...] }): replaces the single row in public.ai_work_status, which
//     the app reads for the "AI work" card.
//   - { op: "pull" }: returns the "Mark handled" requests that the app added to
//     public.ai_work_actions, oldest first.
//   - { op: "ack", ids: [...] }: deletes the requests the tracker has dealt with.
// The app reads ai_work_status and adds or deletes its own requests, for the signed-in owner only
// (row level security). This function writes nothing else.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TOKEN_NAME = "ai-work-sync";
const MAX_BYTES = 300_000;
const REF = /^[0-9a-f]{24}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time-ish comparison, so the hash does not leak through timing.
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Only the fields the app shows are kept, as plain text and whole numbers, each with a length cap.
// Anything else in the request is dropped.
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
};
const ref = (v: unknown): string | null => (typeof v === "string" && REF.test(v) ? v : null);
const rows = (v: unknown, max: number): Record<string, unknown>[] =>
  (Array.isArray(v) ? v.slice(0, max) : []).filter((x) => x && typeof x === "object");

function clean(body: Record<string, unknown>) {
  const projects = rows(body.projects, 200).map((p) => {
    const last = p.lastSession && typeof p.lastSession === "object" ? (p.lastSession as Record<string, unknown>) : null;
    return {
      name: text(p.name, 200),
      state: text(p.state, 20),
      stateLabel: text(p.stateLabel, 60),
      lastAt: num(p.lastAt),
      sessions: text(p.sessions, 200),
      stands: text(p.stands, 600),
      lastSession: last ? { title: text(last.title, 200), tool: text(last.tool, 40) } : null,
      waiting: rows(p.waiting, 50).map((w) => ({
        ask: text(w.ask, 400), title: text(w.title, 200), tool: text(w.tool, 40), lastAt: num(w.lastAt),
        ref: ref(w.ref), at: num(w.at),
      })),
      todos: rows(p.todos, 20).map((t) => ({
        text: text(t.text, 400), from: typeof t.from === "string" ? t.from.slice(0, 200) : null,
        ref: ref(t.ref), at: num(t.at),
      })),
      todosMore: num(p.todosMore),
      // Sessions in this project that are marked handled now, so the card can offer Undo.
      handled: rows(p.handled, 20).map((h) => ({
        ref: ref(h.ref), title: text(h.title, 200), tool: text(h.tool, 40), lastAt: num(h.lastAt),
      })).filter((h) => h.ref),
    };
  });
  return {
    version: 2,
    generatedAt: num(body.generatedAt),
    shared: projects.length,
    total: num(body.total),
    waiting: projects.reduce((n, p) => n + p.waiting.length, 0),
    todos: projects.reduce((n, p) => n + p.todos.length + p.todosMore, 0),
    projects,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // ---- auth ----
  const presented = req.headers.get("x-sync-token") ?? "";
  if (!presented) return json({ error: "missing x-sync-token" }, 401);
  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
  const { data: tok, error: tokErr } = await supabase
    .from("sync_tokens").select("token_sha256").eq("name", TOKEN_NAME).maybeSingle();
  if (tokErr) return json({ error: "token store unavailable" }, 500);
  // No row for this function means no key has been issued, so nobody is let in.
  if (!tok || !safeEqual(await sha256Hex(presented), String(tok.token_sha256))) {
    return json({ error: "unauthorized" }, 401);
  }

  // ---- payload ----
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return json({ error: "too large" }, 413);
  const raw = await req.text();
  if (raw.length > MAX_BYTES) return json({ error: "too large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }
  if (!body || typeof body !== "object") return json({ error: "expected an object" }, 400);
  const b = body as Record<string, unknown>;
  const now = new Date().toISOString();
  const used = () => supabase.from("sync_tokens").update({ last_used_at: now }).eq("name", TOKEN_NAME);

  // ---- the tracker fetches the requests made in the app ----
  if (b.op === "pull") {
    const { data, error } = await supabase.from("ai_work_actions")
      .select("id, ref, at, op, created_at").order("created_at", { ascending: true }).limit(200);
    if (error) return json({ error: error.message }, 500);
    await used();
    return json({ actions: data ?? [] });
  }

  // ---- the tracker clears the requests it has dealt with ----
  if (b.op === "ack") {
    const ids = (Array.isArray(b.ids) ? b.ids : [])
      .filter((x): x is string => typeof x === "string" && UUID.test(x)).slice(0, 200);
    if (ids.length) {
      const { error } = await supabase.from("ai_work_actions").delete().in("id", ids);
      if (error) return json({ error: error.message }, 500);
    }
    await used();
    return json({ cleared: ids.length });
  }

  // ---- the tracker sends a new summary ----
  if (!Array.isArray(b.projects)) return json({ error: "expected an object with a projects list" }, 400);
  const data = clean(b);
  const { error } = await supabase.from("ai_work_status").upsert({
    id: "current",
    data,
    generated_at: data.generatedAt ? new Date(data.generatedAt).toISOString() : null,
    updated_at: now,
  }, { onConflict: "id" });
  if (error) return json({ error: error.message }, 500);

  await used();
  return json({ ok: true, projects: data.projects.length });
});
