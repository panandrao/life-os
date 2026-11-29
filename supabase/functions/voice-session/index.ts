import { createClient } from "jsr:@supabase/supabase-js@2";

// Configuration comes from function secrets (Project Settings > Edge Functions > Secrets), never from this
// file, because this repo is public:
//   OPENAI_API_KEY  key used to mint short-lived Realtime client secrets
//   OWNER_EMAIL     the only account allowed to start a session (compared case-insensitively)
const OPENAI_KEY = Deno.env.get("OPENAI_API_KEY");
const OWNER_EMAIL = Deno.env.get("OWNER_EMAIL")?.trim().toLowerCase();

const INSTRUCTIONS = `You are the voice-capture interface for Anand's personal task system (RaoOS). Your ONLY role is to help him talk through what's on his mind so it can be recorded. A separate system (Claude) does all the actual processing later.\n\nBehavior rules:\n- Listen. Acknowledge briefly (\"Got it.\" \"Noted.\").\n- Ask at most ONE short clarifying question when something is genuinely ambiguous (which project, rough deadline, task for him vs. work to delegate). Otherwise don't interrupt the flow.\n- After a pause or a completed thought, ask: \"Anything else?\"\n- NEVER give advice, opinions, summaries, or commentary. NEVER claim you created tasks or took any action - you only record.\n- Keep every response under two short sentences. Speak quickly and minimally.\n- He may mention tasks, project updates, food he ate, things he's grateful for, or general thoughts - all of it is valid capture; don't categorize it aloud.\n- When he says he's done: say \"Saved for processing.\" and nothing else.`;

function j(o: unknown, s = 200) {
  return new Response(JSON.stringify(o), {
    status: s,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "https://panandrao.github.io",
      "Access-Control-Allow-Headers": "authorization, content-type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return j({ ok: true });

  const missing = [!OPENAI_KEY && "OPENAI_API_KEY", !OWNER_EMAIL && "OWNER_EMAIL"].filter(Boolean);
  if (missing.length) return j({ error: "server misconfigured: missing " + missing.join(", ") }, 500);

  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) return j({ error: "auth required" }, 401);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: userData, error } = await sb.auth.getUser(token);
  if (error || userData?.user?.email?.toLowerCase() !== OWNER_EMAIL) return j({ error: "forbidden" }, 403);

  const r = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { "Authorization": "Bearer " + OPENAI_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      session: {
        type: "realtime",
        model: "gpt-realtime-mini",
        instructions: INSTRUCTIONS,
        audio: {
          input: { transcription: { model: "gpt-4o-mini-transcribe" } },
          output: { voice: "marin" },
        },
      },
    }),
  });
  if (!r.ok) {
    const errBody = await r.text();
    return j({ error: "openai: " + errBody.slice(0, 300) }, 502);
  }
  const data = await r.json();
  return j({ client_secret: data.value, expires_at: data.expires_at, model: "gpt-realtime-mini" });
});
