# Supabase edge functions

Source for every edge function in the **Rao Life OS** project (`nfetfnkbsulvxkgniwrj`), one folder each.
The app (`index.html`) calls only `voice-session`; the rest are called by cron, the phone or a script on the
Mac. All of them run with `verify_jwt = false` and do their own checking (a shared key, a hashed token, or a
Supabase login, as noted below).

| Function | Purpose | Secrets in this repo? |
|---|---|---|
| `ingest-health`, `oura-sync` | Health data into `health_logs` (below) | No: keys come from function secrets |
| `ai-work-sync` | AI work card on Today | No: token is stored as a hash in the database |
| `sb-index-sync` | Second Brain index | No: token is stored as a hash in the database |
| `push-send` | Web push notifications | No: keys come from function secrets |
| `voice-session` | Voice capture session | No: keys come from function secrets |
| `vapid-gen` | One-off VAPID key generator | **Placeholder**: trigger key |
| `app` | Retired stub | No |

## Health ingest

Two functions feed `health_logs`. The app only reads that table.

| Function | Source | Triggered by | Writes |
|---|---|---|---|
| `ingest-health` | Apple Watch / Apple Health via the Health Auto Export app (POST JSON) | the phone, on its export schedule | `health_logs` rows with `source = 'apple_watch'`, plus the `apple_health` row in `user_profile` |
| `oura-sync` | Oura Cloud API v2, using the token stored in `user_profile` (`key = 'oura'`) | `pg_cron` at 09:30 and 15:00 UTC (`net.http_post`) | `health_logs` rows with `source = 'oura'`, plus sync status in the `oura` profile row |

## Keys live in Supabase secrets

This repository is public, so no key is in the source. These functions read their keys from edge function
secrets (Project Settings > Edge Functions > Secrets):

| Secret | Used by | Where the same value must also be |
|---|---|---|
| `INGEST_KEY` | `ingest-health` | the `key=` parameter of the Health Auto Export URL on the phone |
| `OURA_SYNC_KEY` | `oura-sync` | the `key=` parameter in the `pg_cron` job commands (`oura-sync-early`, `oura-sync-midday`) |
| `PUSH_SEND_KEY` | `push-send` | the `key=` parameter in the `pg_cron` job commands (`push-brief`, `push-gratitude`). It is 17 characters, starting `push-`. |
| `VAPID_JWKS` | `push-send` | nowhere else, but it must be the key pair your phones subscribed with (its public half is in `index.html`). Save it as one line of JSON: `{"publicKey":{...},"privateKey":{...}}`. |
| `OPENAI_API_KEY` | `voice-session` | your OpenAI account (revoke a key there if it is ever exposed) |
| `OWNER_EMAIL` | `push-send`, `voice-session` | the email you log into the app with; `voice-session` allows only this account |

If a key secret is missing or does not match, the function answers 401 to every call (it fails closed), and
the work it does stops until the values agree again. `push-send` and `voice-session` also check the rest of
their configuration once a caller gets past the key or login check, and answer 500 naming the secret
(never its value) that is missing or malformed. To rotate a key, set the new secret value and update the
phone URL or the cron jobs in the same sitting. The function source never needs to change.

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

Set both secrets first, then deploy with `verify_jwt` off (the keys do the authentication):

```bash
supabase functions deploy ingest-health --no-verify-jwt --project-ref nfetfnkbsulvxkgniwrj
supabase functions deploy oura-sync --no-verify-jwt --project-ref nfetfnkbsulvxkgniwrj
```

Quick check after a deploy (read-only, writes nothing): a GET to
`.../functions/v1/ingest-health?key=<INGEST_KEY>` returns `{"status":"ready"}`, and the same URL with a wrong
or missing key returns 401.

## ai-work-sync (the AI work card)

Source: [`ai-work-sync/index.ts`](ai-work-sync/index.ts). It is not part of the health ingest above.

- **What it does.** It links the "AI work" card on Today with the AI Work Tracker, a tool that runs on the
  Mac. It handles three requests, all from the tracker:
  - **A summary.** Stored as the single row of `ai_work_status`, which the card reads. The app never
    writes to that table.
  - **`{"op": "pull"}`.** Returns the "Mark handled" requests the card added to `ai_work_actions`,
    oldest first.
  - **`{"op": "ack", "ids": [...]}`.** Deletes the requests the tracker has dealt with.
- **Mark handled.** The card's Mark handled and Undo buttons add a row to `ai_work_actions` holding only an
  opaque session reference (a hash), a time and `handled` or `unhandled`. The signed-in owner may add,
  read and delete these rows, but not change one. The tracker fetches them every 2 minutes while it is
  open, or at its nightly refresh. It applies them on the Mac only for sessions in projects shared with
  the card, and then clears them. Until then the card shows the session as waiting for the Mac, with Undo.
- **Who calls it.** Only the tracker on the Mac.
- **How it checks the caller.** The key comes in the `x-sync-token` header and is compared, as SHA-256,
  with the row named `ai-work-sync` in `sync_tokens`. The database holds only the hash, so this source has
  no key and no placeholder. It runs with `verify_jwt = false`, like the other functions here.
- **What it keeps.** Only the fields the card shows, as plain text and whole numbers, each with a length
  cap. A request over 300 KB is refused.
- **If a table or the row is missing,** the card is left out, or shown without buttons, and the rest of
  Today loads as usual.

```bash
supabase functions deploy ai-work-sync --no-verify-jwt --project-ref nfetfnkbsulvxkgniwrj
```

## Other functions

Behavior below is read from the deployed source. `vapid-gen` is the only function still committed with a
placeholder (its trigger key), because it is a one-off utility; the real value lives only in the deployed
function, so it is documentation until that is moved to a secret or the function is retired.

- **`push-send`**. Sends Web Push notifications to every row of `push_subscriptions` and
  deletes subscriptions that answer 404 or 410. Called with `?key=` and a `mode`: `brief` (only if today's
  brief exists, in US Eastern time; the body is its first Focus bullet), `gratitude` (only if there is no
  gratitude entry for today) or, as a POST, a custom `{title, body, url, tag}`. `pg_cron` calls the first two
  daily. The VAPID key pair must stay the one the phones subscribed with, or pushes silently stop arriving.
- **`voice-session`**. Called by the app. It checks the caller's Supabase login belongs to the
  owner, then asks OpenAI's Realtime API for a short-lived client secret and returns it, so the OpenAI key
  never reaches the browser. The prompt makes the voice assistant a recorder only: it acknowledges, asks at
  most one question and gives no advice. CORS is limited to the GitHub Pages origin.
- **`vapid-gen`** (placeholder). One-off utility that generates a VAPID key pair and returns it, behind a
  trigger key. It is the kind of key pair `push-send` needs (the two were created a minute apart), and it
  is not needed day to day, so it can probably be retired once the keys are safely stored elsewhere.
- **`sb-index-sync`**. Upserts Second Brain manifest rows (up to 2,000 per request) into `sb_index`. The
  caller, a script on the Mac, sends a token in `x-sync-token`. It is compared as a SHA-256 hash with the row
  named `sb-index-sync` in `sync_tokens`, so no key is in the source. Only known file types and
  well-formed fields are kept.
- **`app`**. Answers 410 Gone with a message pointing to the GitHub Pages address, so it only redirects
  anyone who still has an old link.
