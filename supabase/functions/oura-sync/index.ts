import { createClient } from "jsr:@supabase/supabase-js@2";

// Shared key, read from the OURA_SYNC_KEY function secret (Project Settings > Edge Functions > Secrets).
// Never hardcode it: this repo is public. If the secret is missing, every call is rejected.
const SYNC_KEY = Deno.env.get("OURA_SYNC_KEY");
const METRICS = ["sleep_hours", "sleep_score", "readiness", "steps", "hrv", "resting_hr", "resp_rate", "total_sleep", "deep_sleep", "rem_sleep", "sleep_efficiency", "activity_score", "active_cal"];

function json(o: unknown, s = 200) {
  return new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (!SYNC_KEY || url.searchParams.get("key") !== SYNC_KEY) return json({ error: "unauthorized" }, 401);
  // Default lookback is 14 days: the ring only uploads to Oura's cloud when the Oura app is opened,
  // so nights can arrive well after the fact. Re-syncing a window is idempotent (delete + insert).
  const days = Math.min(400, Math.max(2, parseInt(url.searchParams.get("days") || "14")));

  const sb = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
  const { data: prof } = await sb.from("user_profile").select("value").eq("key", "oura").maybeSingle();
  const token = prof?.value?.token;
  if (!token) return json({ status: "no_token" });

  const end = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const start = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const qs = "start_date=" + start + "&end_date=" + end;

  async function oura(path: string) {
    const r = await fetch("https://api.ouraring.com/v2/usercollection/" + path + "?" + qs, {
      headers: { Authorization: "Bearer " + token },
    });
    if (!r.ok) throw new Error(path + " -> HTTP " + r.status);
    return (await r.json()).data ?? [];
  }

  try {
    const [dailySleep, sleeps, readiness, activity] = await Promise.all([
      oura("daily_sleep"),
      oura("sleep"),
      oura("daily_readiness"),
      oura("daily_activity"),
    ]);

    const rows: Record<string, unknown>[] = [];
    const push = (day: string, metric: string, value: number | null | undefined, unit?: string) => {
      if (value == null || !isFinite(value as number)) return;
      rows.push({ log_date: day, metric, value, unit: unit ?? null, source: "oura", details: {} });
    };

    for (const d of dailySleep) push(d.day, "sleep_score", d.score);

    const byDay: Record<string, any[]> = {};
    for (const s of sleeps) {
      (byDay[s.day] ||= []).push(s);
    }
    for (const [day, periods] of Object.entries(byDay)) {
      const longs = periods.filter((p) => p.type === "long_sleep");
      const use = longs.length ? longs : periods;
      const totSecs = use.reduce((a, p) => a + (p.total_sleep_duration ?? 0), 0);
      const inBed = use.reduce((a, p) => a + (p.time_in_bed ?? 0), 0);
      const deep = use.reduce((a, p) => a + (p.deep_sleep_duration ?? 0), 0);
      const rem = use.reduce((a, p) => a + (p.rem_sleep_duration ?? 0), 0);
      if (totSecs > 0) push(day, "sleep_hours", Math.round(totSecs / 360) / 10, "hours");
      if (totSecs > 0) push(day, "total_sleep", Math.round(totSecs / 360) / 10, "hours");
      if (deep > 0) push(day, "deep_sleep", Math.round(deep / 360) / 10, "hours");
      if (rem > 0) push(day, "rem_sleep", Math.round(rem / 360) / 10, "hours");
      if (totSecs > 0 && inBed > 0) push(day, "sleep_efficiency", Math.round((totSecs / inBed) * 100));
      const hrvs = use.map((p) => p.average_hrv).filter((v) => v != null);
      if (hrvs.length) push(day, "hrv", Math.round(hrvs.reduce((a, b) => a + b, 0) / hrvs.length), "ms");
      const rhrs = use.map((p) => p.lowest_heart_rate).filter((v) => v != null);
      if (rhrs.length) push(day, "resting_hr", Math.min(...rhrs), "bpm");
      const rr = use.map((p) => p.average_breath).filter((v) => v != null);
      if (rr.length) push(day, "resp_rate", Math.round((rr.reduce((a, b) => a + b, 0) / rr.length) * 10) / 10, "br/min");
    }

    for (const d of readiness) push(d.day, "readiness", d.score);
    for (const d of activity) {
      push(d.day, "steps", d.steps);
      push(d.day, "activity_score", d.score);
      push(d.day, "active_cal", d.active_calories, "kcal");
    }

    if (rows.length) {
      await sb.from("health_logs").delete().eq("source", "oura").gte("log_date", start).lte("log_date", end).in("metric", METRICS);
      const { error } = await sb.from("health_logs").insert(rows);
      if (error) throw error;
    }
    const newVal = Object.assign({}, prof!.value, { last_sync: new Date().toISOString(), last_rows: rows.length, last_error: null });
    await sb.from("user_profile").upsert({ key: "oura", value: newVal, updated_at: new Date().toISOString() });
    return json({ status: "ok", rows: rows.length, range: [start, end] });
  } catch (e) {
    const newVal = Object.assign({}, prof!.value, { last_error: String(e), last_error_at: new Date().toISOString() });
    await sb.from("user_profile").upsert({ key: "oura", value: newVal, updated_at: new Date().toISOString() });
    return json({ status: "error", message: String(e) }, 500);
  }
});
