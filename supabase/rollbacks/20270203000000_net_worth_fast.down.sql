-- Rollback of 20270203000000_net_worth_fast: the dashboard before this change reads the three
-- tables directly, so deploy it first; then the function goes and the view is the previous one.
--   supabase migration repair --status reverted 20270203000000 --linked
drop function if exists public.net_worth_series();
create or replace view public.v_net_worth_daily
with (security_invoker = true) as
with all_dates as (
  select net_worth_snapshots.user_id, net_worth_snapshots.snapshot_date from net_worth_snapshots
  union
  select portfolio_snapshots.user_id, portfolio_snapshots.snapshot_date from portfolio_snapshots
  union
  select crypto_snapshots.user_id, crypto_snapshots.snapshot_date from crypto_snapshots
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
left join lateral (
  select
    sum(x.amount_eur) filter (where not x.is_debt) as bank_total_eur,
    sum(abs(x.amount_eur)) filter (where x.is_debt) as liabilities_eur
  from (
    select distinct on (e.account_uid) e.account_uid,
      case when a.manual then e.amount * coalesce(
          (select r.rate_to_eur from fx_rates r
           where r.currency = e.currency and r.date <= d.snapshot_date
           order by r.date desc limit 1),
          case when e.currency = 'EUR' then 1::numeric end)
        else e.amount_eur end as amount_eur,
      coalesce(a.account_type in ('credit_card', 'loan'), false) as is_debt
    from v_net_worth_eur e
    join accounts a on a.uid = e.account_uid
    where e.user_id = d.user_id
      and e.snapshot_date <= d.snapshot_date
      and (e.snapshot_date > d.snapshot_date - 31 or a.manual)
    order by e.account_uid, e.snapshot_date desc
  ) x
) b on true
left join lateral (
  select
    sum(x.value_eur) as portfolio_total_eur,
    sum(x.value_eur) filter (where exists (
      select 1 from portfolio_holdings h
      where h.user_id = x.user_id and h.isin = x.isin and h.asset_type = 'Bond'
    )) as portfolio_bonds_eur
  from (
    select distinct on (ps.isin) ps.user_id, ps.isin, ps.snapshot_date, ps.value_eur
    from portfolio_snapshots ps
    where ps.user_id = d.user_id and ps.snapshot_date <= d.snapshot_date
    order by ps.isin, ps.snapshot_date desc
  ) x
  where x.snapshot_date = (
      select max(ps2.snapshot_date) from portfolio_snapshots ps2
      where ps2.user_id = d.user_id and ps2.snapshot_date <= d.snapshot_date
    )
    or exists (
      select 1 from portfolio_holdings h
      where h.user_id = x.user_id and h.isin = x.isin
    )
) p on true
left join lateral (
  select sum(y.value_eur) as crypto_total_eur
  from (
    select distinct on (cs.asset_symbol, cs.source)
      cs.user_id, cs.asset_symbol, cs.source, cs.snapshot_date, cs.value_eur
    from crypto_snapshots cs
    where cs.user_id = d.user_id and cs.snapshot_date <= d.snapshot_date
    order by cs.asset_symbol, cs.source, cs.snapshot_date desc
  ) y
  where y.snapshot_date = (
      select max(cs2.snapshot_date) from crypto_snapshots cs2
      where cs2.user_id = d.user_id and cs2.snapshot_date <= d.snapshot_date
    )
    or exists (
      select 1 from crypto_holdings h
      where h.user_id = y.user_id and h.asset_symbol = y.asset_symbol and h.source = y.source
    )
) c on true
order by d.snapshot_date;
