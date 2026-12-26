-- Rollback of 20270201000000_mfa_removal_needs_proof: GoTrue's unenroll works again on its own.
-- Deploy the previous dashboard first (it unenrolls directly); the remove-authenticator function
-- answers 500 without remove_mfa_factor.
--   supabase migration repair --status reverted 20270201000000 --linked
drop trigger if exists mfa_factor_delete_guard on auth.mfa_factors;
drop function if exists public.mfa_factor_delete_guard();
drop function if exists public.remove_mfa_factor(uuid, uuid);
