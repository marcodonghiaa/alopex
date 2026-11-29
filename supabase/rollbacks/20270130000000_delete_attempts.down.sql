-- Rollback of 20270130000000_delete_attempts: delete attempts are dropped and the kinds are as in
-- 20270113000000_statement_attempts. Deploy the previous delete-account first, or every account
-- deletion answers 503.
--   supabase migration repair --status reverted 20270130000000 --linked
delete from public.splitwise_attempts where kind = 'delete';
alter table public.splitwise_attempts drop constraint if exists splitwise_attempts_kind_check;
alter table public.splitwise_attempts add constraint splitwise_attempts_kind_check
  check (kind in ('sync', 'preview', 'connect', 'statement'));
