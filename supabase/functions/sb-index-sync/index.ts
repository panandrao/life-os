// sb-index-sync — upserts Second Brain manifest rows into public.sb_index.
// Auth: custom bearer token in x-sync-token, verified as SHA-256 against
// public.sync_tokens. verify_jwt is disabled because this is called by a
// headless script on Anand's Mac that holds no Supabase JWT.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const ALLOWED_TYPES = new Set([
  "DOC", "PDF", "IMG", "DECK", "SHEET", "VID", "CODE",
  "MISC", "WEB", "DATA", "AUD", "PKG",
]);

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Constant-time-ish comparison to avoid leaking the hash via timing.
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function clean(row: Record<string, unknown>) {
  const docId = String(row.id ?? "").trim();
  const bucket = String(row.bucket ?? "").trim();
  const type = String(row.type ?? "").trim().toUpperCase();
  const path = String(row.path ?? "").trim();
  if (!docId || !bucket || !path) return null;
  if (!ALLOWED_TYPES.has(type)) return null;

  // modified may be "", null, or YYYY-MM-DD
  const rawMod = row.modified == null ? "" : String(row.modified).trim();
  const modified = /^\d{4}-\d{2}-\d{2}$/.test(rawMod) ? rawMod : null;

  const rawSize = Number(row.size);
  const size = Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : null;

  return {
    doc_id: docId,
    bucket,
    type,
    volume: row.volume ? String(row.volume) : null,
    path,
    modified,
    size,
    fingerprint: row.fingerprint ? String(row.fingerprint) : null,
    flag: row.flag ? String(row.flag) : null,
    updated_at: new Date().toISOString(),
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "POST only" }), {
      status: 405, headers: { "Content-Type": "application/json" },
    });
  }

  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

  // ---- auth ----
  const presented = req.headers.get("x-sync-token") ?? "";
  if (!presented) {
    return new Response(JSON.stringify({ error: "missing x-sync-token" }), {
      status: 401, headers: { "Content-Type": "application/json" },
    });
  }
  const { data: tok, error: tokErr } = await supabase
    .from("sync_tokens").select("token_sha256").eq("name", "sb-index-sync").single();
  if (tokErr || !tok) {
    return new Response(JSON.stringify({ error: "token store unavailable" }), {
      status: 500, headers: { "Content-Type": "application/json" },
    });
  }
  if (!safeEqual(await sha256Hex(presented), String(tok.token_sha256))) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401, headers: { "Content-Type": "application/json" },
    });
  }

  // ---- payload ----
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "invalid JSON" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }

  const rows = Array.isArray(body) ? body : (body as any)?.rows;
  if (!Array.isArray(rows)) {
    return new Response(JSON.stringify({ error: "expected an array of rows, or {rows:[...]}" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  if (rows.length > 2000) {
    return new Response(JSON.stringify({ error: "max 2000 rows per request" }), {
      status: 413, headers: { "Content-Type": "application/json" },
    });
  }

  const cleaned = [];
  let skipped = 0;
  for (const r of rows) {
    const c = r && typeof r === "object" ? clean(r as Record<string, unknown>) : null;
    if (c) cleaned.push(c); else skipped++;
  }

  if (cleaned.length === 0) {
    return new Response(JSON.stringify({ upserted: 0, skipped }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }

  // De-dupe within the batch; onConflict errors if a doc_id repeats.
  const byId = new Map<string, unknown>();
  for (const c of cleaned) byId.set(c.doc_id, c);
  const unique = Array.from(byId.values());

  const { error } = await supabase
    .from("sb_index").upsert(unique as any, { onConflict: "doc_id" });

  if (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500, headers: { "Content-Type": "application/json" },
    });
  }

  await supabase.from("sync_tokens")
    .update({ last_used_at: new Date().toISOString() }).eq("name", "sb-index-sync");

  return new Response(
    JSON.stringify({ upserted: unique.length, skipped, deduped: cleaned.length - unique.length }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
});
