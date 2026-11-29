-- DB-4: Supabase's default privileges grant anon and authenticated every table privilege on each
-- new table and view. The newer tables revoke anon themselves; the older ones (accounts,
-- transactions, push_subscriptions, pending_bank_consents, merchant_aliases, splitwise_expenses
-- and their views, 29 in all) still let anon read and write them, so RLS was the only barrier: one
-- `using (true)` policy or a forgotten `enable row level security` would open that table to anyone
-- with the public anon key. Nothing anon legitimately does touches a table: before sign-in the
-- dashboard only calls Supabase Auth, and the require_mfa pre-request hook is a security definer
-- function (its execute grant is kept). authenticated only needs select, insert, update and delete
-- (and RLS decides which rows); TRUNCATE, REFERENCES and TRIGGER go.
-- Default privileges are changed too, for tables and views added later by the same role
-- (postgres, which runs `supabase db push`). Safe to re-run.
revoke all on all tables in schema public from anon;
alter default privileges in schema public revoke all on tables from anon;
revoke truncate, references, trigger on all tables in schema public from authenticated;
alter default privileges in schema public revoke truncate, references, trigger on tables from authenticated;
