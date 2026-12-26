-- Rollback of 20270202000000_coinbase_unpriced: the list of unpriced Coinbase coins goes (the next
-- price sync only logs them again, as before). Deploy the previous sync-prices first.
--   supabase migration repair --status reverted 20270202000000 --linked
drop table if exists public.coinbase_unpriced;
