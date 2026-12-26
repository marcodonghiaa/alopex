-- "Settle all" saved a person's splits in several requests, one per account. Each request waits for a
-- payback in progress (20270208000000), but a payback could still land between two of them and use a
-- refund that the next request settled as well: one refund, counted twice. If a later request failed,
-- the first ones also stayed saved.
--
-- settle_splits saves the whole list in one transaction, under the lock record_payback takes. If a row
-- is no longer open, nothing is settled: the total on screen is out of date, and settling only the rest
-- could close a bill with a refund that a payback has already used.
--
-- Roll back: supabase/rollbacks/20270210000000_settle_splits_one_step.down.sql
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
