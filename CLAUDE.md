# Alopex backend

Self-hosted net worth tracker for European banks. This repo = backend only: Supabase migrations,
Deno Edge Functions, installer, landing site. Dashboard lives in a separate repo (alopex-web).

## Layout

- `supabase/migrations/` — schema, one file per change, `YYYYMMDDHHMMSS_name.sql`.
- `supabase/rollbacks/` — `<same version>_name.down.sql` for each new migration.
- `supabase/functions/<name>/index.ts` — Edge Functions; shared code in `_shared/` (clients/keys in `_shared/clients.ts`). Per-function auth and behavior: `supabase/functions/README.md`. `verify_jwt` per function: `supabase/config.toml`.
- `supabase/tests/` — SQL shims used by the DB tests. `supabase/rehearsals/` — migration assertion scripts.
- `installer/` — `npx create-alopex` (Node). Its README has its own test line.
- `site/` — static landing page, plain HTML, no build (`site/README.md`).
- `tests/*.test.js` — Node tests (`node:test`). `*-db.test.js` and `*-migration.test.js` need Postgres.
- `UPGRADING.md` — user-facing release notes, newest first. Large: read only the `## Unreleased` section.

## Commands

- All Node tests: `npm test` (runs one file at a time on purpose: DB tests share one Postgres server).
- Include DB tests: `RLS_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test`. Without it they skip.
- One file: `node --test tests/some-file.test.js` (run from repo root: tests use repo-relative paths).
- Edge Functions typecheck: `deno check --frozen --config supabase/functions/deno.json --node-modules-dir=none supabase/functions/*/index.ts`
- Edge Functions tests: `deno test --frozen --config supabase/functions/deno.json --node-modules-dir=none --allow-env supabase/functions`
- CI (`.github/workflows/test.yml`) runs all of the above on Postgres 17, Node 22, Deno 2.9.6.

## Rules

- Never edit an existing migration. New file, version above every migration on main (`migration-versions.test.js` checks against `origin/main`).
- New migration → matching rollback in `supabase/rollbacks/` and an entry under `## Unreleased` in `UPGRADING.md` (migration name, deploy command, what changes for the user).
- Supabase CLI: always `supabase db push --linked` (plain `db push` targets a local DB since CLI v3).
- Every per-user table: RLS `auth.uid() = user_id`. Server-only tables get no client grants. Bank-sourced `transactions` columns are trigger-protected.
- Secrets only via `supabase secrets set` / env. Never read or print `.env` or `*.pem`.
- Deno imports pinned exact; bumping one means re-running `deno check` and committing `deno.lock`.
- Tests carry a `// protects=… fails_when=…` comment explaining what they guard. Keep it.
- README and docs claims are tested (`docs-claims.test.js`): if you change behavior a doc describes, update the doc in the same PR.
- One change per PR. Commit/PR titles: plain sentence, area prefix when useful (`Security: …`, `Subscriptions: …`).

## Compact instructions

When compacting, keep: the current task and its acceptance criteria, files changed so far, migration
versions created, failing test names with their error lines, and open decisions. Drop file dumps and
passing test output.
