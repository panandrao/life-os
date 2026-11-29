import { createClient } from "jsr:@supabase/supabase-js@2";

// Shared key, read from the INGEST_KEY function secret (Project Settings > Edge Functions > Secrets).
// Never hardcode it: this repo is public. If the secret is missing, every call is rejected.
const KEY = Deno.env.get("INGEST_KEY");

function j(o: unknown, s = 200) {
  return new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
}
function num(v: any): number | null {
  if (typeof v === "number" && isFinite(v)) return v;
  if (v && typeof v === "object") {
    for (const k of ["qty", "Avg", "avg", "value"]) {
      if (typeof v[k] === "number" && isFinite(v[k])) return v[k];
    }
  }
  return null;
}

// Supabase occasionally rejects a request with "JWT issued at future" (auth and DB clocks differ by about a second).
// It clears within seconds, so retry a few times, like the app does. AUTH errors mean the request was rejected before
// it ran, so any call is safe to retry; NET errors are only retried for idempotent calls (deletes), never inserts.
const AUTH_RE = /issued at future|jwt expired|PGRST30[13]/i;
const NET_RE = /Failed to fetch|NetworkError|timeout/i;
async function retry<T extends { error: any }>(fn: () => PromiseLike<T>, re: RegExp): Promise<T> {
  let res = await fn();
  for (let i = 1; i < 4 && res.error && re.test(String(res.error.message ?? res.error.code ?? "")); i++) {
    await new Promise((r) => setTimeout(r, 900 * i));
    res = await fn();
  }
  return res;
}

// Health Auto Export metric name -> our metric + how to aggregate multiple same-day points.
const MAP: Record<string, { metric: string; agg: "sum" | "avg" | "last"; unit?: string }> = {
  step_count: { metric: "steps", agg: "sum" },
  apple_exercise_time: { metric: "exercise_min", agg: "sum", unit: "min" },
  active_energy: { metric: "active_energy", agg: "sum", unit: "kcal" },
  apple_stand_hour: { metric: "stand_hours", agg: "sum", unit: "hours" },
  body_mass: { metric: "weight", agg: "last", unit: "lb" },
  resting_heart_rate: { metric: "resting_hr_watch", agg: "avg", unit: "bpm" },
  heart_rate_variability: { metric: "hrv_watch", agg: "avg", unit: "ms" },
  vo2_max: { metric: "vo2_max", agg: "last" },
  respiratory_rate: { metric: "resp_rate_watch", agg: "avg", unit: "br/min" },
  blood_oxygen_saturation: { metric: "spo2", agg: "avg", unit: "%" },
  apple_sleeping_wrist_temperature: { metric: "wrist_temp", agg: "avg", unit: "degF" },
  cardio_recovery: { metric: "cardio_recovery", agg: "avg", unit: "bpm" },
  walking_heart_rate_average: { metric: "walking_hr", agg: "avg", unit: "bpm" },
  time_in_daylight: { metric: "daylight_min", agg: "sum", unit: "min" },
  flights_climbed: { metric: "flights", agg: "sum" },
  breathing_disturbances: { metric: "breathing_disturb", agg: "avg" },
};

// Sleep from Health Auto Export arrives as a metric named sleep_analysis whose points carry
// stage durations in hours (asleep/core/deep/rem/awake/inBed) plus sleepStart/sleepEnd.
const SLEEP_NAMES = new Set(["sleep_analysis", "sleep"]);

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (!KEY || url.searchParams.get("key") !== KEY) return j({ error: "unauthorized" }, 401);
  if (req.method !== "POST") return j({ status: "ready", hint: "POST Health Auto Export JSON here" });

  let body: any;
  try { body = await req.json(); } catch { return j({ error: "bad json" }, 400); }

  const metrics = body?.data?.metrics ?? body?.metrics ?? [];
  const workouts = body?.data?.workouts ?? body?.workouts ?? [];

  type Bucket = { vals: number[]; lastVal: number; lastTs: number; unit?: string };
  const buckets: Record<string, Bucket> = {};
  const unknown: Record<string, unknown> = {};
  const rows: Record<string, unknown>[] = [];

  for (const m of metrics) {
    const name = String(m?.name ?? "");

    if (SLEEP_NAMES.has(name)) {
      // One point per night. Attribute the night to the WAKE date (matches Oura's convention).
      for (const pt of m?.data ?? []) {
        const endStr = String(pt?.sleepEnd ?? pt?.endDate ?? pt?.date ?? "");
        const day = endStr.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
        const asleep = num(pt?.asleep) ?? num(pt?.totalSleep) ?? num(pt?.qty);
        const deep = num(pt?.deep), rem = num(pt?.rem), core = num(pt?.core), inBed = num(pt?.inBed), awake = num(pt?.awake);
        // Some app versions report minutes; normalize anything > 24 to hours.
        const toH = (v: number | null) => v == null ? null : (v > 24 ? v / 60 : v);
        let aH = toH(asleep);
        const dH = toH(deep), rH = toH(rem), cH = toH(core), wH = toH(awake);
        let bH = toH(inBed);
        // Many exports omit the asleep total but carry the stages; sum them so the night still logs.
        if (aH == null && (dH != null || rH != null || cH != null)) aH = Math.round(((dH ?? 0) + (rH ?? 0) + (cH ?? 0)) * 100) / 100;
        // In-bed fallback: the span between sleepStart and sleepEnd.
        if (bH == null && pt?.sleepStart && pt?.sleepEnd) {
          const ms = Date.parse(String(pt.sleepEnd)) - Date.parse(String(pt.sleepStart));
          if (isFinite(ms) && ms > 0 && ms < 24 * 3600000) bH = ms / 3600000;
        }
        const det = { start: pt?.sleepStart ?? null, end: pt?.sleepEnd ?? null, source: pt?.source ?? null };
        if (aH != null && aH > 0) rows.push({ log_date: day, metric: "sleep_hours_watch", value: Math.round(aH * 10) / 10, unit: "hours", details: det, source: "apple_watch" });
        if (dH != null && dH > 0) rows.push({ log_date: day, metric: "deep_sleep_watch", value: Math.round(dH * 10) / 10, unit: "hours", details: {}, source: "apple_watch" });
        if (rH != null && rH > 0) rows.push({ log_date: day, metric: "rem_sleep_watch", value: Math.round(rH * 10) / 10, unit: "hours", details: {}, source: "apple_watch" });
        if (cH != null && cH > 0) rows.push({ log_date: day, metric: "core_sleep_watch", value: Math.round(cH * 10) / 10, unit: "hours", details: {}, source: "apple_watch" });
        // Require a positive asleep total: an export with asleep = 0 used to log a bogus 0% efficiency.
        if (aH != null && aH > 0 && bH != null && bH > 0) rows.push({ log_date: day, metric: "sleep_efficiency_watch", value: Math.min(100, Math.round((aH / bH) * 100)), unit: "%", details: {}, source: "apple_watch" });
        if (wH != null && wH >= 0 && bH != null) rows.push({ log_date: day, metric: "awake_watch", value: Math.round(wH * 10) / 10, unit: "hours", details: {}, source: "apple_watch" });
      }
      continue;
    }

    const cfg = MAP[name];
    if (!cfg) {
      // Remember unrecognized metric names (and a sample point) so they can be added later.
      if (name && !(name in unknown)) unknown[name] = { units: m?.units ?? null, sample: (m?.data ?? [])[0] ?? null };
      continue;
    }
    for (const pt of m?.data ?? []) {
      const day = String(pt?.date ?? "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      const v = num(pt?.qty) ?? num(pt);
      if (v == null) continue;
      const ts = Date.parse(String(pt?.date ?? "")) || 0;
      const key = cfg.metric + "|" + day;
      const b = (buckets[key] ||= { vals: [], lastVal: v, lastTs: -1, unit: m?.units ?? cfg.unit });
      b.vals.push(v);
      if (ts >= b.lastTs) { b.lastTs = ts; b.lastVal = v; }
    }
  }

  for (const [key, b] of Object.entries(buckets)) {
    const [metric, day] = key.split("|");
    const cfg = Object.values(MAP).find((c) => c.metric === metric)!;
    let value: number;
    if (cfg.agg === "sum") value = b.vals.reduce((a, c) => a + c, 0);
    else if (cfg.agg === "avg") value = b.vals.reduce((a, c) => a + c, 0) / b.vals.length;
    else value = b.lastVal;
    rows.push({ log_date: day, metric, value: Math.round(value * 10) / 10, unit: b.unit ?? null, details: {}, source: "apple_watch" });
  }

  for (const w of workouts) {
    const day = String(w?.start ?? w?.date ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    let mins = num(w?.duration);
    if (mins == null && w?.start && w?.end) {
      const ms = Date.parse(w.end) - Date.parse(w.start);
      if (isFinite(ms) && ms > 0) mins = ms / 60000;
    }
    if (mins == null || mins <= 0) continue;
    if (mins > 300) mins = mins / 60;
    rows.push({
      log_date: day, metric: "workout", value: Math.round(mins), unit: "min",
      details: {
        type: w?.name ?? w?.workoutActivityType ?? "workout",
        energy_kcal: num(w?.activeEnergyBurned) ?? num(w?.activeEnergy),
        start: w?.start ?? null, end: w?.end ?? null,
        distance: num(w?.distance), distance_unit: (w?.distance && typeof w.distance === "object" ? w.distance.units ?? null : null),
        avg_hr: num(w?.avgHeartRate) ?? num(w?.heartRateAverage),
        from: "apple_watch",
      },
      source: "apple_watch",
    });
  }

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  if (rows.length) {
    // Replace only the exact (metric, date) pairs this payload carries. Deleting dates x metrics as a cross
    // product wiped rows (sleep, workouts) for dates the payload mentioned only for other metrics.
    const datesByMetric = new Map<string, Set<string>>();
    for (const r of rows) {
      const m = r.metric as string;
      if (!datesByMetric.has(m)) datesByMetric.set(m, new Set());
      datesByMetric.get(m)!.add(r.log_date as string);
    }
    const dels = await Promise.all([...datesByMetric].map(([metric, ds]) =>
      retry(() => sb.from("health_logs").delete().eq("source", "apple_watch").eq("metric", metric).in("log_date", [...ds]), new RegExp(AUTH_RE.source + "|" + NET_RE.source, "i"))
    ));
    const delErr = dels.find((d) => d.error);
    // Do not insert after a failed delete: that would leave duplicates.
    if (delErr) return j({ status: "error", message: "delete failed: " + delErr.error!.message }, 500);
    const { error } = await retry(() => sb.from("health_logs").insert(rows), AUTH_RE);
    if (error) return j({ status: "error", message: error.message }, 500);
  }
  await sb.from("user_profile").upsert({
    key: "apple_health",
    value: { last_ingest: new Date().toISOString(), last_rows: rows.length, last_metrics: [...new Set(rows.map((r) => r.metric))], unknown_metrics: unknown },
    updated_at: new Date().toISOString(),
  });
  return j({ status: "ok", rows: rows.length, metrics: [...new Set(rows.map((r) => r.metric))], unknown: Object.keys(unknown) });
});
