# Supabase edge functions (health ingest)

Source for the two functions that feed `health_logs`. The app (`index.html`) only reads that table.
Project: **Rao Life OS** (`nfetfnkbsulvxkgniwrj`). Both functions run with `verify_jwt = false` and
authenticate with a shared key passed as `?key=...`.

| Function | Source | Triggered by | Writes |
|---|---|---|---|
| `ingest-health` | Apple Watch / Apple Health via the Health Auto Export app (POST JSON) | the phone, on its export schedule | `health_logs` rows with `source = 'apple_watch'`, plus the `apple_health` row in `user_profile` |
| `oura-sync` | Oura Cloud API v2, using the token stored in `user_profile` (`key = 'oura'`) | `pg_cron` at 09:30 and 15:00 UTC (`net.http_post`) | `health_logs` rows with `source = 'oura'`, plus sync status in the `oura` profile row |

Deployed versions at the time of this commit: `ingest-health` v10, `oura-sync` v3.

## Keys are not in this repo

This repository is public, so the access keys are replaced with placeholders
(`REPLACE_WITH_INGEST_KEY`, `REPLACE_WITH_OURA_SYNC_KEY`). The real values exist only in the deployed
functions, the `pg_cron` job commands, and the Health Auto Export URL on the phone. Deploying this source
as-is would lock those callers out (they would get 401), so put the real key back first. If a key is ever
exposed, change it in all three places together.

## Behavior worth knowing

- **Per-metric replace (`ingest-health`).** Each payload replaces only the exact (metric, date) pairs it
  carries. It no longer deletes dates x metrics as a cross product, which used to remove sleep and workout
  rows for dates a payload mentioned only for other metrics.
- **Retries.** Both functions retry Supabase's transient `JWT issued at future` clock error. Deletes also
  retry on network errors. Inserts never retry on network errors, to avoid double-inserting.
- **No insert after a failed delete,** since that would leave duplicates. The function returns 500 instead.
- **Sleep efficiency** is written only when the asleep total is above 0 (an export with `asleep = 0` used to
  log a bogus 0%).
- **Oura lookback** defaults to 14 days (`?days=N`, 2 to 400). The ring uploads to Oura's cloud only when the
  Oura app is opened, so nights can arrive days late. A sync replaces its whole window, so re-running is safe.
- **Fallbacks live in the app, not here.** These functions store each source as-is. `index.html` decides per
  tile whether to show the Watch or Oura value.

## Deploying

Use the Supabase CLI or the dashboard editor, with the real key substituted and `verify_jwt` off:

```bash
supabase functions deploy ingest-health --no-verify-jwt --project-ref nfetfnkbsulvxkgniwrj
supabase functions deploy oura-sync --no-verify-jwt --project-ref nfetfnkbsulvxkgniwrj
```

## ai-work-sync (the AI work card)

Source: [`ai-work-sync/index.ts`](ai-work-sync/index.ts). It is not part of the health ingest above.

- **What it does.** It accepts a short summary from the AI Work Tracker, a tool that runs on the Mac, and
  stores it as the single row of `ai_work_status`. The Today view reads that row and shows it in the
  "AI work" card. The app never writes to that table.
- **Who calls it.** Only the tracker on the Mac, after each of its refreshes.
- **How it checks the caller.** The key comes in the `x-sync-token` header and is compared, as SHA-256,
  with the row named `ai-work-sync` in `sync_tokens`. The database holds only the hash, so this source has
  no key and no placeholder. It runs with `verify_jwt = false`, like the other functions here.
- **What it keeps.** Only the fields the card shows, as plain text and whole numbers, each with a length
  cap. A request over 300 KB is refused.
- **If the table or the row is missing,** the card is left out and the rest of Today loads as usual.

```bash
supabase functions deploy ai-work-sync --no-verify-jwt --project-ref nfetfnkbsulvxkgniwrj
```
