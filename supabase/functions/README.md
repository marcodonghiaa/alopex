# Supabase Edge Functions

Source of truth for the Edge Functions: bank linking, account deletion, holdings, statements, rules.
Deploy with `supabase functions deploy --project-ref <ref>` (what
`npx create-alopex` runs) — `verify_jwt` per function is codified in `supabase/config.toml`, so a
plain deploy from this repo reproduces the same gating described below.

Imports are pinned to exact versions, and `deno.lock` (next to `deno.json`) pins what they pull in.
CI checks with `--frozen`. To bump a version, change it in the imports, then run
`deno check --config supabase/functions/deno.json --node-modules-dir=none supabase/functions/*/index.ts`
and commit the updated lock.

- **start-bank-consent** — signs an Enable Banking consent request for the
  logged-in user, returns the URL to redirect the browser to. `verify_jwt: true`.
- **bank-consent-callback** — the redirect target Enable Banking sends the
  user back to after consent. Links nothing: it checks the request and sends
  the browser to the dashboard with the code. `verify_jwt: false` (it's a
  bank's plain browser redirect, no Authorization header).
- **complete-bank-consent** — called by the signed-in dashboard with that code.
  Exchanges it and saves the accounts, only for the user who started the link.
  Stores each account's type from the bank (`cash_account_type`: CACC checking, SVGS savings,
  CARD credit card, LOAN loan, anything else other). `verify_jwt: true`.
- **delete-account** — called by the signed-in dashboard with `{ "confirm": "DELETE", "password" }`;
  checks the password again before anything is deleted.
  Deletes the user (every row cascades), then closes their stored Enable Banking
  sessions. Refuses the instance owner while other users exist. `verify_jwt: true`.
- **remove-authenticator** — called by the signed-in dashboard with `{ "factorId", "password" }`
  or `{ "factorId", "code" }`; removes that two-step sign-in authenticator only after the password
  or a fresh code from any of the user's authenticators (5 checks per 15 minutes, shared with
  delete-account). The database refuses Supabase Auth's own unenroll of a verified authenticator
  (`remove_mfa_factor`, migration 20270201000000), so a stolen signed-in token alone can't turn
  two-step sign-in off. `verify_jwt: true`.
- **add-holding** — searches Yahoo Finance (stocks, ETFs, funds) or CoinGecko
  (crypto) by name, ticker or ISIN, and adds the chosen holding with today's
  price so it shows at once. Writes the holding as the user (RLS), the price
  with the service role. A stock you already hold under another key (added by ticker, now by
  ISIN, or the reverse) answers 409 `{ error: "already_held", key }` instead of a second holding.
  `verify_jwt: true`.
- **reapply-rules** — the Rules page's "Apply to past transactions": `{ "apply": false }`
  previews how many transactions your rules would re-categorize (with a few examples),
  `{ "apply": true }` does it. The JWT identifies the user; reads and writes use the service key
  scoped to that user. Categories set by hand, and Transfer rows, never change.
  `{ "retired": <deleted rule> }` (after a delete) instead plans only the rows that rule filed
  and no remaining rule matches, back to uncategorized for the next sync.
  `verify_jwt: true`.
- **refresh-recurring** — the Subscriptions page calls it when it opens: runs the
  detect-recurring detection for the caller only, so a renamed transaction, one marked One-time,
  recategorized or deleted shows there at once instead of after the next scheduled run. The JWT
  identifies the user; reads and the save use the service key scoped to that user.
  `verify_jwt: true`.
- **parse-statement** — reads the transactions out of a bank statement PDF with Gemini
  for the dashboard's import (`{ pdf: <base64> }` → `{ rows }`). The PDF is never stored and
  nothing is written: the dashboard adds the rows you confirm. Needs `GEMINI_API_KEY`;
  the whole PDF (name, IBAN) goes to Google, which on the free tier may use it, so prefer a
  paid-tier key.
  `verify_jwt: true`.
- **list-banks** — read-only lookup of Enable Banking's supported banks for
  a country, powers the bank picker. `verify_jwt: true`.
- **sync-bank** — syncs balance and transactions for one account
  (`{"account_uid": "..."}`). Callers send a project secret key (`sb_secret_...`) on
  the `apikey` header; the function checks it against `SUPABASE_SECRET_KEYS`
  (`verify_jwt: false`, secret keys are not JWTs). A project still on the legacy
  keys only must create its secret keys first (Settings → API Keys), or every
  call gets 401. An account with no type yet gets it from the bank's
  account details once (`checking` when the bank sends none). Banks allow ~4 unattended calls a day per account.

- **post-sync** — what the sync pipeline runs after the bank sync, moved into
  Supabase: categories for new rows (your rules, your past choices, then Gemini), transaction types, Splitwise
  share categories, then `flow_type` with its
  `flow_source` (your flow rules, a Transfer category from your rules or past
  choices, a counterparty that is one of your own accounts, the bank code, then the
  direction; recent `default` rows are re-checked; a credit with no name, text or bank code becomes
  `uncounted`, out of income until you say what it is, and is not sent to Gemini), suggested transfer pairs between
  your own accounts (`transfer_pairs`, same amount and currency, opposite sides,
  within 4 days, no tie; stale suggestions are removed; the credit can also be one
  your flow rule marked as transfer, and that row is never changed) and refund pairs. No bank calls; it only fills empty values or changes rows
  whose `flow_source` is `default`, `bank` or `pair`, never a flow you set (`user`), a credit you answered (`answer`)
  or one from before this release (`legacy`). Same auth as
  `sync-bank` (secret key on `apikey`, `verify_jwt: false`).

- **sync-prices** — today's exchange rates (Frankfurter, with a 100-day backfill
  on a fresh install), then a price snapshot for every stock/ETF (Yahoo) and coin
  (CoinGecko) holding, with the owner's Coinbase balances synced first when
  configured. No bank calls; one step failing doesn't stop the
  others. Same auth as `sync-bank`.
- **notify** — push notifications: `{"job":"worth-it"}` sends the "Worth it?"
  prompts (hourly), `{"job":"consent"}` the bank-access reminders
  (daily), with web-push via npm. Same auth as `sync-bank`.

- **detect-recurring** — the subscription radar: finds recurring charges for every user and stores
  them in `recurring_streams` (`upsert_detected_streams`). No bank calls. pg_cron calls it 4 times a
  day, after each bank sync (job `detect-recurring`). Same auth as `sync-bank`.
- **splitwise-connect** — the dashboard's Splitwise connection. `{ "apiKey", "consent": true }`
  checks the user's personal Splitwise API key (`get_current_user`) and stores it in Supabase
  Vault (`splitwise_save_connection`; never a table column), returning `{ displayName }`; 5 tries
  per 10 minutes per user (`splitwise_attempts`). A key whose account has no Splitwise Pro (which
  Splitwise requires for API keys) is refused with `code: "pro_required"`.
  `{ "disconnect": true, "deleteData": true|false }` deletes the key and the connection, and with
  `deleteData` the shares, review list and balances the sync added (bank payments it changed are
  freed; CSV-imported shares it adopted stay). `verify_jwt: true`.
- **sync-splitwise** — reads each connected user's Splitwise expenses and groups with their own key
  and writes them with `splitwise_sync_apply`: shares of expenses someone else paid, a review list
  for the ones you paid and settle-ups, edits, deletions and balances per currency. Changes since
  the last run (minus a day), everything once a week. pg_cron calls it 4 times a day (job
  `sync-splitwise`) with a project secret key on `apikey`, like `post-sync`; the signed-in dashboard
  calls it for "Sync now" (own connection only) or with `{ "preview": true }` for a
  dry run returning `{ new, adopted, review, deleted }`, each once a minute per user (counted in
  `splitwise_attempts` before any work, failed runs included). A refused key (401) sets the connection
  to `needs_reconnect`, a 403 naming Splitwise Pro to `pro_required` (Sync now answers 409 with that
  `code`); the cron skips both until the user connects again. A 429 from Splitwise ends the run. `verify_jwt: false`.

## Secrets

Set once via `supabase secrets set --project-ref <ref> KEY=value` (what
`npx create-alopex` runs), or in the Supabase Dashboard (Project Settings → Edge
Functions → Secrets). Never committed anywhere:

- `ENABLE_BANKING_APP_ID`
- `ENABLE_BANKING_PRIVATE_KEY` (the full PEM)
- `GEMINI_API_KEY`, optional `GEMINI_MODEL` (default `gemini-3.5-flash-lite`) —
  used by `post-sync` to categorize (without them only your rules and past
  choices categorize) and by `parse-statement`.
- `COINBASE_API_KEY_NAME`, `COINBASE_API_PRIVATE_KEY`, `COINBASE_USER_ID` —
  optional, for `sync-prices` to sync one user's Coinbase balances (the user id
  is whose holdings they are).
- `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` — for `notify` to
  send push notifications; without them nothing is sent.
- `FRONTEND_URL` (optional) — an extra allowed dashboard origin, kept for older setups.
  Normally unneeded: the dashboard registers its own address
  (table `dashboard_origins`) when you sign in, and the functions allow those origins in CORS.
  `bank-consent-callback` sends the browser back to the origin that started the link.

`SUPABASE_URL` and the project's API keys are auto-injected by Supabase into every function;
nothing to set for those. The functions use the new keys (`SUPABASE_SECRET_KEYS`,
`SUPABASE_PUBLISHABLE_KEYS`) when present, else the legacy `SUPABASE_SERVICE_ROLE_KEY` and
`SUPABASE_ANON_KEY` (one place: `_shared/clients.ts`).
