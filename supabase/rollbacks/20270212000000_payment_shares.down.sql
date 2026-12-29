-- Rollback of 20270212000000_payment_shares: removes the shares per person. What each person owes when it
-- was not an equal part, and what one person paid while the others still owe, are lost: names owe equal
-- parts again, and a bill is either open or settled. "My part" and settled bills stay as they are.
-- "Settle all" goes back to the version of 20270210000000.
--   supabase migration repair --status reverted 20270212000000 --linked
drop trigger if exists transactions_keep_shares_true on public.transactions;
drop trigger if exists transactions_split_waits_for_payback on public.transactions;
drop function if exists public.keep_shares_true();
drop function if exists public.save_split(uuid, text, numeric, jsonb);
drop function if exists public.settle_share(uuid, text, text, numeric);
drop view if exists public.person_shares;

create or replace function public.settle_splits(p_rows jsonb, p_settled boolean)
returns void
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  uid uuid := auth.uid();
  v_wanted int;
  v_saved int;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if p_settled is null then raise exception 'Settled or open is required'; end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'No splits to save';
  end if;
  if jsonb_array_length(p_rows) > 5000 then raise exception 'Too many splits at once'; end if;

  -- Its own statement, before any row is read: the update then sees what a finished payback saved.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));

  select count(*) into v_wanted
    from (select distinct x.account_uid, x.entry_reference
            from jsonb_to_recordset(p_rows) as x(account_uid uuid, entry_reference text)) d;

  -- Changed by hand: no longer the work of a payment, so undoing that payment leaves these rows alone.
  update public.transactions t
     set owed_settled = p_settled,
         settled_at = case when p_settled then now() end,
         settled_by_account = null, settled_by_ref = null
    from (select distinct x.account_uid, x.entry_reference
            from jsonb_to_recordset(p_rows) as x(account_uid uuid, entry_reference text)) d
   where t.user_id = uid
     and t.account_uid = d.account_uid and t.entry_reference = d.entry_reference
     and (not p_settled or (not t.owed_settled and t.deleted_at is null));
  get diagnostics v_saved = row_count;

  -- The exception undoes the update.
  if p_settled and v_saved <> v_wanted then
    raise exception 'These splits changed since the page loaded. Check the new total and try again.';
  end if;
end;
$$;
revoke execute on function public.settle_splits(jsonb, boolean) from public, anon;
grant execute on function public.settle_splits(jsonb, boolean) to authenticated;

drop function if exists public.all_shares_paid(uuid, text);
drop table if exists public.payback_uses;
drop table if exists public.payment_shares;
