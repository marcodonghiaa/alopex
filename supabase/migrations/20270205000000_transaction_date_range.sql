-- booking_date and value_date took any date Postgres knows, also 'infinity' and years past 9999.
-- A user could save one through add_manual_transaction() or the API. The Edge Functions can't read
-- such a date, so it upset the order in which refunds are paired for every user of an install, and
-- "date - date" fails on an infinite one.
-- Now both columns take years 1 to 9999, or no date. Dates outside that are emptied first (the row
-- stays); they can't be real. Safe to run twice.
update public.transactions set booking_date = null
  where booking_date < date '0001-01-01' or booking_date > date '9999-12-31';
update public.transactions set value_date = null
  where value_date < date '0001-01-01' or value_date > date '9999-12-31';

alter table public.transactions drop constraint if exists transactions_date_range;
alter table public.transactions add constraint transactions_date_range check (
  booking_date between date '0001-01-01' and date '9999-12-31'
  and value_date between date '0001-01-01' and date '9999-12-31'
);
