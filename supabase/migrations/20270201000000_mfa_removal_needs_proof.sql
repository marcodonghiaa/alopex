-- H359: GoTrue lets any aal2 session unenroll a verified factor, so a stolen signed-in token
-- could turn two-step sign-in off without the password or a code. Now a verified factor can
-- only be deleted through remove_mfa_factor, which the remove-authenticator Edge Function calls
-- (service role) after it checked the password or a fresh code. GoTrue's own unenroll of a
-- verified factor fails. Unfinished (unverified) factors, which the dashboard clears before
-- adding one, and deleting the whole user (delete-account cascades) still work.

create or replace function public.mfa_factor_delete_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status::text = 'verified'
     and current_setting('alopex.remove_mfa_factor', true) is distinct from old.id::text
     and exists (select 1 from auth.users u where u.id = old.user_id) then
    raise exception 'mfa_removal_needs_proof: remove an authenticator with your password or a code'
      using errcode = '42501';
  end if;
  return old;
end;
$$;
revoke all on function public.mfa_factor_delete_guard() from public, anon, authenticated;

drop trigger if exists mfa_factor_delete_guard on auth.mfa_factors;
create trigger mfa_factor_delete_guard
  before delete on auth.mfa_factors
  for each row execute function public.mfa_factor_delete_guard();

-- Deletes one of p_user's factors; false when it isn't theirs. The permission it sets is local to
-- this call's transaction.
create or replace function public.remove_mfa_factor(p_user uuid, p_factor uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  removed int;
begin
  perform set_config('alopex.remove_mfa_factor', p_factor::text, true);
  delete from auth.mfa_factors where id = p_factor and user_id = p_user;
  get diagnostics removed = row_count;
  perform set_config('alopex.remove_mfa_factor', '', true);
  return removed > 0;
end;
$$;
revoke all on function public.remove_mfa_factor(uuid, uuid) from public, anon, authenticated;
grant execute on function public.remove_mfa_factor(uuid, uuid) to service_role;
