-- Rollback of 20270210000000_settle_splits_one_step: removes settle_splits. The dashboard goes back to
-- saving "Settle all" one account at a time. No data changes.
--   supabase migration repair --status reverted 20270210000000 --linked
drop function if exists public.settle_splits(jsonb, boolean);
