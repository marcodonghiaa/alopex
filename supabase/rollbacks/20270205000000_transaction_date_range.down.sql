-- Rollback of 20270205000000_transaction_date_range: the two date columns take any date again.
-- Dates the migration emptied don't come back.
--   supabase migration repair --status reverted 20270205000000 --linked
alter table public.transactions drop constraint if exists transactions_date_range;
