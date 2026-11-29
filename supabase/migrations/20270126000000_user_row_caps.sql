-- DB-2: a signed-in user could insert rows without limit (straight through PostgREST, or by
-- looping add_manual_transaction / add_manual_debt) and fill the project's disk quota, which turns
-- the database read-only for every user on the install, and slows the jobs that scan all users.
-- Every table a signed-in user can insert into now has a per-user row cap. One statement-level
-- trigger per table, so a CSV import of thousands of rows pays one count, not one per row. It
-- only counts for role `authenticated` (also inside the definer RPCs, which keep the caller's JWT):
-- the service role (bank, Splitwise and Coinbase sync), cron and migrations are never capped.
--
-- The caps are far above what one household keeps, so nobody hits them by using the app:
--   transactions 500,000   ~30 years of 40 bank and manual rows a day
--   spend_history 200,000  monthly totals per category; decades of history imports
--   splitwise_expenses, holding_trades, investment_events 50,000: 4 a day for 30 years
--   net_worth_history, net_worth_reconstructed 50,000: one row a day for over 100 years
--   splitwise_balances, merchant_aliases, category_budgets 10,000; category_rules,
--   payer_links, subscription_billing_overrides 2,000; accounts, user_categories and each
--   holdings table 500 (each holding costs a price call on every price sync);
--   pending_bank_consents 100 (they expire after 15 minutes); push_subscriptions 50 (one per device)
-- A table already over its cap keeps its rows; only new inserts are refused.

create or replace function public.enforce_user_row_cap()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  cap bigint := tg_argv[0]::bigint;
  n bigint;
begin
  if auth.role() is distinct from 'authenticated' or not exists (select 1 from new_rows) then
    return null;
  end if;
  -- Counts at most cap + 1 rows, through the user_id index.
  execute format('select count(*) from (select 1 from %I.%I where user_id = $1 limit $2) c', tg_table_schema, tg_table_name)
    into n using auth.uid(), cap + 1;
  if n > cap then
    raise exception 'You can keep at most % %. Delete some before adding more.', cap, replace(tg_table_name, '_', ' ');
  end if;
  return null;
end;
$function$;

create index if not exists pending_bank_consents_user_id_idx on public.pending_bank_consents (user_id);
create index if not exists push_subscriptions_user_id_idx on public.push_subscriptions (user_id);

do $$
declare
  t record;
begin
  for t in select * from (values
    ('transactions', 500000), ('spend_history', 200000),
    ('splitwise_expenses', 50000), ('holding_trades', 50000), ('investment_events', 50000),
    ('net_worth_history', 50000), ('net_worth_reconstructed', 50000),
    ('splitwise_balances', 10000), ('merchant_aliases', 10000), ('category_budgets', 10000),
    ('category_rules', 2000), ('payer_links', 2000), ('subscription_billing_overrides', 2000),
    ('accounts', 500), ('user_categories', 500),
    ('portfolio_holdings', 500), ('crypto_holdings', 500), ('cd_holdings', 500),
    ('pending_bank_consents', 100), ('push_subscriptions', 50)
  ) v (name, cap) loop
    execute format('drop trigger if exists user_row_cap on public.%I', t.name);
    execute format('create trigger user_row_cap after insert on public.%I referencing new table as new_rows
      for each statement execute function public.enforce_user_row_cap(%L)', t.name, t.cap);
  end loop;
end $$;
