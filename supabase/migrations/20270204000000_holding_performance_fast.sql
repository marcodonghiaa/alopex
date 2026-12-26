-- holding_performance() sorted every price snapshot of every holding on each call, then scanned that
-- whole list again per holding: ~1 s for five years of daily prices over 50 holdings and 25 coins.
-- The Portfolio and Crypto pages call it for the range start and for each day of the Return line,
-- so a range change waited for ~20 such calls. Now each holding's first, latest and start prices
-- are index lookups (same rows and numbers; test compares against the previous function), and
-- holding_performance_days() answers all the Return line's days in one request.

-- Coins sit on several sources (Ledger, Coinbase): their latest/first price per coin across sources.
create index if not exists crypto_snapshots_user_symbol_date
  on public.crypto_snapshots (user_id, asset_symbol, snapshot_date);

create or replace function public.holding_performance(p_from date, p_last_move boolean default false)
returns table (
  kind text,
  key text,
  name text,
  quantity numeric,
  start_date date,
  start_price_eur numeric,
  end_date date,
  end_price_eur numeric,
  status text
)
language plpgsql
stable
security invoker
set search_path = public
as $$
#variable_conflict use_column
declare
  uid uuid := (select auth.uid());
begin
  if p_from is null then
    raise exception 'p_from is required' using errcode = '22004';
  end if;

  -- A day's price is its lowest price above zero (a coin on two sources can have two); every
  -- lookup below picks (day, lowest price) in one index walk, as the previous de-duplication did.
  return query
  with held as (
    select 'stock'::text as k, h.isin as ky, h.name as nm, h.shares as q
    from public.portfolio_holdings h
    where h.user_id = uid and (h.shares > 0 or exists (
      select 1 from public.holding_trades t where t.user_id = uid and t.kind = 'stock' and t.key = h.isin
    ))
    union all
    select 'crypto', c.asset_symbol, min(c.name), sum(c.amount)
    from public.crypto_holdings c
    where c.user_id = uid
    group by c.asset_symbol
    having sum(c.amount) > 0 or exists (
      select 1 from public.holding_trades t where t.user_id = uid and t.kind = 'crypto' and t.key = c.asset_symbol
    )
  ),
  ends as (
    select h.*, e.d as ed, e.price as ep, e.cur as ecur, f.d as fd, f.price as fp, f.cur as fcur
    from held h
    left join lateral (
      (select ps.snapshot_date as d, ps.price, ps.currency as cur from public.portfolio_snapshots ps
        where h.k = 'stock' and ps.user_id = uid and ps.isin = h.ky and ps.price > 0
        order by ps.snapshot_date desc limit 1)
      union all
      (select cs.snapshot_date, cs.price_usd, 'USD' from public.crypto_snapshots cs
        where h.k = 'crypto' and cs.user_id = uid and cs.asset_symbol = h.ky and cs.price_usd > 0
        order by cs.snapshot_date desc, cs.price_usd limit 1)
    ) e on true
    left join lateral (
      (select ps.snapshot_date as d, ps.price, ps.currency as cur from public.portfolio_snapshots ps
        where h.k = 'stock' and ps.user_id = uid and ps.isin = h.ky and ps.price > 0
        order by ps.snapshot_date limit 1)
      union all
      (select cs.snapshot_date, cs.price_usd, 'USD' from public.crypto_snapshots cs
        where h.k = 'crypto' and cs.user_id = uid and cs.asset_symbol = h.ky and cs.price_usd > 0
        order by cs.snapshot_date, cs.price_usd limit 1)
    ) f on true
  ),
  pick as (
    select x.k, x.ky, x.nm, x.q, x.ed, x.ep, x.ecur,
      coalesce(s.d, x.fd) as sd, coalesce(s.price, x.fp) as sp, coalesce(s.cur, x.fcur) as scur,
      (x.ed is not null and s.d is null) as is_since
    from ends x
    -- The start: with p_last_move, the latest of the 7 days before the last price whose price
    -- differs from it, else the day before the last price; otherwise the latest day on or before
    -- p_from (and the last price).
    left join lateral (
      select coalesce(m.d, b.d) as d,
        case when m.d is not null then m.price else b.price end as price,
        case when m.d is not null then m.cur else b.cur end as cur
      from (
        select y.d, y.price, y.cur from (
          select ps.snapshot_date as d, ps.price, ps.currency as cur from public.portfolio_snapshots ps
          where x.k = 'stock' and ps.user_id = uid and ps.isin = x.ky and ps.price > 0
            and ps.snapshot_date between x.ed - 7 and x.ed - 1
          union all
          (select distinct on (cs.snapshot_date) cs.snapshot_date, cs.price_usd, 'USD' from public.crypto_snapshots cs
          where x.k = 'crypto' and cs.user_id = uid and cs.asset_symbol = x.ky and cs.price_usd > 0
            and cs.snapshot_date between x.ed - 7 and x.ed - 1
          order by cs.snapshot_date, cs.price_usd)
        ) y
        where p_last_move and y.price is distinct from x.ep
        order by y.d desc
        limit 1
      ) m
      full join (
        (select ps.snapshot_date as d, ps.price, ps.currency as cur from public.portfolio_snapshots ps
          where x.k = 'stock' and ps.user_id = uid and ps.isin = x.ky and ps.price > 0
            and ps.snapshot_date <= case when p_last_move then x.ed - 1 else least(p_from, x.ed) end
          order by ps.snapshot_date desc limit 1)
        union all
        (select cs.snapshot_date, cs.price_usd, 'USD' from public.crypto_snapshots cs
          where x.k = 'crypto' and cs.user_id = uid and cs.asset_symbol = x.ky and cs.price_usd > 0
            and cs.snapshot_date <= case when p_last_move then x.ed - 1 else least(p_from, x.ed) end
          order by cs.snapshot_date desc, cs.price_usd limit 1)
      ) b on true
    ) s on x.ed is not null
  ),
  priced as (
    select p.*,
      public.fx_rate_to_eur(p.ecur, p.ed) as erate,
      public.fx_rate_to_eur(p.scur, p.sd) as srate
    from pick p
  )
  select
    priced.k, priced.ky, priced.nm, priced.q,
    case when priced.erate is null or priced.srate is null then null else priced.sd end,
    priced.sp * priced.srate,
    case when priced.erate is null or priced.srate is null then null else priced.ed end,
    priced.ep * priced.erate,
    case
      when priced.ed is null or priced.erate is null or priced.srate is null then 'no_price'
      when priced.is_since then 'since'
      when priced.ed < max(priced.ed) over () - 3 then 'stale' -- stopped updating
      when not p_last_move and least(p_from, priced.ed) - priced.sd > 7 then 'stale'
      else 'ok'
    end
  from priced
  order by priced.k, priced.ky;
end;
$$;

-- Every day of the Return line in one request: {"2026-01-05": [rows as holding_performance], ...}.
-- One JSON value, so the 1000-row cap of the API never cuts it. At most 60 days per call.
create or replace function public.holding_performance_days(p_days date[])
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if p_days is null or cardinality(p_days) > 60 then
    raise exception 'p_days: 1 to 60 days' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_object_agg(d::text, coalesce((
      select jsonb_agg(to_jsonb(r)) from public.holding_performance(d) r
    ), '[]'::jsonb))
    from (select distinct unnest(p_days) as d) days
    where d is not null
  ), '{}'::jsonb);
end;
$$;

revoke all on function public.holding_performance_days(date[]) from public, anon;
grant execute on function public.holding_performance_days(date[]) to authenticated;
