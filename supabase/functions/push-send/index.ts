import { createClient } from "jsr:@supabase/supabase-js@2";
import * as webpush from "jsr:@negrel/webpush";

// Configuration comes from function secrets (Project Settings > Edge Functions > Secrets), never from this
// file, because this repo is public:
//   PUSH_SEND_KEY  shared key in the ?key= parameter of the callers (the pg_cron jobs)
//   VAPID_JWKS     the VAPID key pair as JSON ({"publicKey": {...}, "privateKey": {...}}). It must stay the
//                  pair the phones subscribed with, or existing subscriptions stop receiving pushes.
//   OWNER_EMAIL    contact address sent to push services
const SEND_KEY = Deno.env.get("PUSH_SEND_KEY");
const VAPID_RAW = Deno.env.get("VAPID_JWKS");
const OWNER_EMAIL = Deno.env.get("OWNER_EMAIL")?.trim();

function j(o: unknown, s = 200) {
  return new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (!SEND_KEY || url.searchParams.get("key") !== SEND_KEY) return j({ error: "unauthorized" }, 401);

  // Past the key check, say exactly which configuration is wrong (names only, never values).
  let VAPID_JWKS: any = null;
  try { VAPID_JWKS = JSON.parse(VAPID_RAW ?? ""); } catch { /* reported below */ }
  const problems: string[] = [];
  if (!VAPID_JWKS?.publicKey || !VAPID_JWKS?.privateKey) problems.push("VAPID_JWKS (missing or not the expected JSON)");
  if (!OWNER_EMAIL) problems.push("OWNER_EMAIL");
  if (problems.length) return j({ error: "server misconfigured: " + problems.join(", ") }, 500);

  const mode = url.searchParams.get("mode") ?? "custom";

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  let payload: { title: string; body: string; url: string; tag: string } | null = null;

  if (mode === "brief") {
    const { data } = await sb.from("daily_briefs").select("content_md, generated_at, brief_date").order("brief_date", { ascending: false }).limit(1).maybeSingle();
    if (!data) return j({ status: "skip", reason: "no brief" });
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    if (data.brief_date !== today) return j({ status: "skip", reason: "brief not fresh" });
    let first = "";
    const m = data.content_md.match(/### Focus\s*\n\s*[-*]\s*(.+)/);
    if (m) first = m[1].replace(/\*\*/g, "").slice(0, 110);
    payload = { title: "Your brief is ready", body: first || "Tap to see today's plan.", url: "./#today", tag: "brief" };
  } else if (mode === "gratitude") {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const { data } = await sb.from("gratitude_logs").select("id").eq("entry_date", today).maybeSingle();
    if (data) return j({ status: "skip", reason: "already logged" });
    payload = { title: "Three things before bed?", body: "Tonight's gratitude takes 30 seconds.", url: "./#reflect", tag: "gratitude" };
  } else {
    if (req.method !== "POST") return j({ status: "ready" });
    let b: any; try { b = await req.json(); } catch { return j({ error: "bad json" }, 400); }
    if (!b?.title) return j({ error: "title required" }, 400);
    payload = { title: String(b.title).slice(0, 80), body: String(b.body ?? "").slice(0, 160), url: String(b.url ?? "./"), tag: String(b.tag ?? "custom") };
  }

  const { data: subs } = await sb.from("push_subscriptions").select("*");
  if (!subs?.length) return j({ status: "ok", sent: 0, reason: "no subscribers" });

  const vapidKeys = await webpush.importVapidKeys(VAPID_JWKS as any, { extractable: false });
  const appServer = await webpush.ApplicationServer.new({ contactInformation: "mailto:" + OWNER_EMAIL, vapidKeys });

  let sent = 0; const errors: string[] = [];
  for (const s of subs) {
    try {
      const subscriber = appServer.subscribe({ endpoint: s.endpoint, keys: s.keys } as any);
      await subscriber.pushTextMessage(JSON.stringify(payload), {});
      sent++;
      await sb.from("push_subscriptions").update({ last_success_at: new Date().toISOString() }).eq("id", s.id);
    } catch (e) {
      const msg = String(e);
      errors.push(msg.slice(0, 120));
      if (/404|410|expired|gone/i.test(msg)) {
        await sb.from("push_subscriptions").delete().eq("id", s.id);
      }
    }
  }
  return j({ status: "ok", mode, sent, of: subs.length, errors: errors.length ? errors : undefined });
});
