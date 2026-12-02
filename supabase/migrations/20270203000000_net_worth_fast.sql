-- Net Worth loads in one pass and one request.
-- 1. v_net_worth_daily, same columns and same numbers, rebuilt without re-reading history per day:
--    the old view looked up, for every day, the latest snapshot of every account, ISIN and coin
--    among all earlier rows, so its time grew with days squared (a year of daily snapshots took
--    ~1.4 s, three years ~30 s, past the 8 s statement timeout). Now each account, ISIN and coin
--    gets one row per day from its first snapshot on and carries its latest snapshot forward with
--    window functions: time grows with days (a year ~70 ms, three years ~240 ms). The rules are
--    unchanged: bank balances count for 31 days after their last snapshot (manual accounts always,
--    at the day's exchange rate), credit cards and loans are debts, a holding or coin counts when
--    its latest value is from the latest snapshot day or it is still held.
-- 2. net_worth_series(): the three sources behind the Net Worth page (live days, imported months,
--    rebuilt months) as one JSON value, so the page asks once instead of paging three reads.
--    Security invoker: row level security decides what each user sees, as for the tables.
create or replace view public.v_net_worth_daily
with (security_invoker = true) as
with all_dates as (
  select net_worth_snapshots.user_id, net_worth_snapshots.snapshot_date from net_worth_snapshots
  union
  select portfolio_snapshots.user_id, portfolio_snapshots.snapshot_date from portfolio_snapshots
  union
  select crypto_snapshots.user_id, crypto_snapshots.snapshot_date from crypto_snapshots
),
-- Bank: one row per account and day from its first snapshot on, carrying its latest snapshot.
bank_grid as (
  select d.user_id, d.snapshot_date, a.uid, a.manual, a.is_debt,
    e.snapshot_date as row_date, e.currency, e.amount, e.amount_eur,
    count(e.snapshot_date) over (partition by a.uid order by d.snapshot_date) as grp
  from (
    select a.uid, a.user_id, a.manual,
      coalesce(a.account_type in ('credit_card', 'loan'), false) as is_debt,
      min(s.snapshot_date) as first_date
    from accounts a join net_worth_snapshots s on s.account_uid = a.uid
    group by a.uid
  ) a
  join all_dates d on d.user_id = a.user_id and d.snapshot_date >= a.first_date
  left join v_net_worth_eur e on e.account_uid = a.uid and e.snapshot_date = d.snapshot_date
),
bank_latest as (
  select g.user_id, g.snapshot_date, g.uid, g.manual, g.is_debt,
    first_value(g.row_date) over w as row_date,
    first_value(g.currency) over w as currency,
    first_value(g.amount) over w as amount,
    first_value(g.amount_eur) over w as amount_eur
  from bank_grid g
  window w as (partition by g.uid, g.grp order by g.snapshot_date)
),
bank as (
  select x.user_id, x.snapshot_date,
    sum(x.amount_eur) filter (where not x.is_debt) as bank_total_eur,
    sum(abs(x.amount_eur)) filter (where x.is_debt) as liabilities_eur
  from (
    select l.user_id, l.snapshot_date, l.is_debt,
      case when l.manual then l.amount * coalesce(
          (select r.rate_to_eur from fx_rates r
           where r.currency = l.currency and r.date <= l.snapshot_date
           order by r.date desc limit 1),
          case when l.currency = 'EUR' then 1::numeric end)
        else l.amount_eur end as amount_eur
    from bank_latest l
    where l.row_date > l.snapshot_date - 31 or l.manual
  ) x
  group by x.user_id, x.snapshot_date
),
-- Portfolio: one row per ISIN and day from its first snapshot on, carrying its latest value.
port_grid as (
  select d.user_id, d.snapshot_date, k.isin, ps.snapshot_date as row_date, ps.value_eur,
    count(ps.snapshot_date) over (partition by k.user_id, k.isin order by d.snapshot_date) as grp
  from (
    select user_id, isin, min(snapshot_date) as first_date from portfolio_snapshots group by user_id, isin
  ) k
  join all_dates d on d.user_id = k.user_id and d.snapshot_date >= k.first_date
  left join portfolio_snapshots ps
    on ps.user_id = k.user_id and ps.isin = k.isin and ps.snapshot_date = d.snapshot_date
),
port_latest as (
  select y.*, max(y.row_date) over (partition by y.user_id, y.snapshot_date) as last_any
  from (
    select g.user_id, g.snapshot_date, g.isin,
      first_value(g.row_date) over w as row_date,
      first_value(g.value_eur) over w as value_eur
    from port_grid g
    window w as (partition by g.user_id, g.isin, g.grp order by g.snapshot_date)
  ) y
),
port as (
  select x.user_id, x.snapshot_date,
    sum(x.value_eur) as portfolio_total_eur,
    sum(x.value_eur) filter (where exists (
      select 1 from portfolio_holdings h
      where h.user_id = x.user_id and h.isin = x.isin and h.asset_type = 'Bond'
    )) as portfolio_bonds_eur
  from port_latest x
  where x.row_date = x.last_any
    or exists (select 1 from portfolio_holdings h where h.user_id = x.user_id and h.isin = x.isin)
  group by x.user_id, x.snapshot_date
),
-- Crypto: the same per coin and source.
coin_grid as (
  select d.user_id, d.snapshot_date, k.asset_symbol, k.source, cs.snapshot_date as row_date, cs.value_eur,
    count(cs.snapshot_date) over (
      partition by k.user_id, k.asset_symbol, k.source order by d.snapshot_date) as grp
  from (
    select user_id, asset_symbol, source, min(snapshot_date) as first_date
    from crypto_snapshots group by user_id, asset_symbol, source
  ) k
  join all_dates d on d.user_id = k.user_id and d.snapshot_date >= k.first_date
  left join crypto_snapshots cs
    on cs.user_id = k.user_id and cs.asset_symbol = k.asset_symbol and cs.source = k.source
    and cs.snapshot_date = d.snapshot_date
),
coin_latest as (
  select y.*, max(y.row_date) over (partition by y.user_id, y.snapshot_date) as last_any
  from (
    select g.user_id, g.snapshot_date, g.asset_symbol, g.source,
      first_value(g.row_date) over w as row_date,
      first_value(g.value_eur) over w as value_eur
    from coin_grid g
    window w as (partition by g.user_id, g.asset_symbol, g.source, g.grp order by g.snapshot_date)
  ) y
),
coin as (
  select x.user_id, x.snapshot_date, sum(x.value_eur) as crypto_total_eur
  from coin_latest x
  where x.row_date = x.last_any
    or exists (
      select 1 from crypto_holdings h
      where h.user_id = x.user_id and h.asset_symbol = x.asset_symbol and h.source = x.source
    )
  group by x.user_id, x.snapshot_date
)
select
  d.user_id,
  d.snapshot_date,
  coalesce(b.bank_total_eur, 0) + coalesce(p.portfolio_total_eur, 0) + coalesce(c.crypto_total_eur, 0)
    - coalesce(b.liabilities_eur, 0) as total_eur,
  coalesce(b.bank_total_eur, 0) as bank_total_eur,
  coalesce(p.portfolio_total_eur, 0) as portfolio_total_eur,
  coalesce(c.crypto_total_eur, 0) as crypto_total_eur,
  coalesce(p.portfolio_bonds_eur, 0) as portfolio_bonds_eur,
  coalesce(b.liabilities_eur, 0) as liabilities_eur
from (select distinct all_dates.user_id, all_dates.snapshot_date from all_dates) d
left join bank b on b.user_id = d.user_id and b.snapshot_date = d.snapshot_date
left join port p on p.user_id = d.user_id and p.snapshot_date = d.snapshot_date
left join coin c on c.user_id = d.user_id and c.snapshot_date = d.snapshot_date
order by d.snapshot_date;

create or replace function public.net_worth_series()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'live', coalesce((
      select jsonb_agg(jsonb_build_object(
        'snapshot_date', v.snapshot_date, 'total_eur', v.total_eur, 'bank_total_eur', v.bank_total_eur,
        'portfolio_total_eur', v.portfolio_total_eur, 'crypto_total_eur', v.crypto_total_eur,
        'portfolio_bonds_eur', v.portfolio_bonds_eur, 'liabilities_eur', v.liabilities_eur)
        order by v.snapshot_date)
      from public.v_net_worth_daily v), '[]'::jsonb),
    'history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'snapshot_date', h.snapshot_date, 'stocks_eur', h.stocks_eur, 'bonds_eur', h.bonds_eur,
        'crypto_eur', h.crypto_eur, 'cash_eur', h.cash_eur, 'other_eur', h.other_eur,
        'liabilities_eur', h.liabilities_eur, 'total_eur', h.total_eur)
        order by h.snapshot_date)
      from public.net_worth_history h), '[]'::jsonb),
    'reconstructed', coalesce((
      select jsonb_agg(jsonb_build_object(
        'snapshot_date', r.snapshot_date, 'stocks_eur', r.stocks_eur, 'bonds_eur', r.bonds_eur,
        'cash_eur', r.cash_eur, 'crypto_eur', r.crypto_eur)
        order by r.snapshot_date)
      from public.net_worth_reconstructed r), '[]'::jsonb)
  )
$$;

revoke all on function public.net_worth_series() from public, anon;
grant execute on function public.net_worth_series() to authenticated, service_role;
