import { createClient } from "jsr:@supabase/supabase-js@2";
import * as webpush from "jsr:@negrel/webpush";

// This repo is public, so the real values below live only in the deployed function.
// Replace the three REPLACE_WITH_* placeholders before deploying from here.
const SEND_KEY = "REPLACE_WITH_PUSH_SEND_KEY";
// VAPID key pair as JWKs ({ publicKey: {...}, privateKey: {...} }), as produced by vapid-gen.
// It must stay the same pair the phones subscribed with, or existing subscriptions stop receiving pushes.
const VAPID_JWKS = { publicKey: "REPLACE_WITH_VAPID_PUBLIC_JWK", privateKey: "REPLACE_WITH_VAPID_PRIVATE_JWK" };
const CONTACT = "mailto:REPLACE_WITH_OWNER_EMAIL";

function j(o: unknown, s = 200) {
  return new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.get("key") !== SEND_KEY) return j({ error: "unauthorized" }, 401);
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
  const appServer = await webpush.ApplicationServer.new({ contactInformation: CONTACT, vapidKeys });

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
