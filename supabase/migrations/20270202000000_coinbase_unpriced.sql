-- H045: a Coinbase coin with no CoinGecko id (or fiat cash held at Coinbase) was skipped with only
-- a log line, so crypto and net worth read too low with no word in the dashboard. The price sync
-- now keeps each owner's list of those coins here, replaced on every run, and the Crypto page says
-- "N Coinbase coins not priced". Written by the service role only; owners read their own rows.
-- Safe to re-run.
create table if not exists public.coinbase_unpriced (
  user_id uuid not null references auth.users (id) on delete cascade,
  asset_symbol text not null check (asset_symbol ~ '^[A-Za-z0-9._-]{1,40}$'),
  amount numeric not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, asset_symbol)
);

alter table public.coinbase_unpriced enable row level security;

drop policy if exists "Users can view own unpriced Coinbase coins" on public.coinbase_unpriced;
create policy "Users can view own unpriced Coinbase coins" on public.coinbase_unpriced
  for select to authenticated using ((select auth.uid()) = user_id);

-- Read-only for owners: the default privileges would also let them write (RLS has no write policy,
-- but nothing needs the grant).
revoke all on public.coinbase_unpriced from anon, authenticated;
grant select on public.coinbase_unpriced to authenticated;
