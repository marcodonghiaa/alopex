-- DB-1: fx_backfill_needed reads every user's rows, and post-sync makes one Frankfurter call per
-- row it returns, in sequence. One signed-in user could insert Splitwise shares in thousands of
-- made-up currencies dated year 1 and stall post-sync for everyone, every run. Now it only asks for
-- currencies in the ECB reference set (what Frankfurter serves, including the ones since replaced
-- by the euro or redenominated), from no earlier than the ECB's first day, and at most 50 rows.
-- Same signature: grants are kept.

create or replace function public.fx_backfill_needed()
returns table (currency text, from_date date, to_date date)
language sql
stable
security definer
set search_path = ''
as $function$
  with need as (
    select t.currency, greatest(min(t.booking_date), date '1999-01-04') as first_day
    from (
      select x.currency, x.booking_date from public.transactions x where x.deleted_at is null
      union all
      select s.currency, s.booking_date from public.splitwise_expenses s where s.linked_entry_reference is null
    ) t
    where t.booking_date is not null
      and t.currency in ('USD', 'JPY', 'BGN', 'CYP', 'CZK', 'DKK', 'EEK', 'GBP', 'HUF', 'LTL', 'LVL', 'MTL',
        'PLN', 'ROL', 'RON', 'SEK', 'SIT', 'SKK', 'CHF', 'ISK', 'NOK', 'HRK', 'RUB', 'TRL', 'TRY', 'AUD',
        'BRL', 'CAD', 'CNY', 'HKD', 'IDR', 'ILS', 'INR', 'KRW', 'MXN', 'MYR', 'NZD', 'PHP', 'SGD', 'THB', 'ZAR')
    group by t.currency
  )
  select n.currency, n.first_day, coalesce(f.first_rate, current_date)
  from need n
  left join lateral (select min(r.date) as first_rate from public.fx_rates r where r.currency = n.currency) f on true
  where f.first_rate is null or n.first_day < f.first_rate
  order by n.currency
  limit 50;
$function$;
