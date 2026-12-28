-- Some banks send money out (DBIT) with a minus sign. Those rows were stored with a negative amount,
-- so they counted as money in and never matched the credit in your other account. sync-bank now
-- stores them without the sign; this corrects the rows already stored.
-- Deploy sync-bank and post-sync BEFORE this migration: a sync on the old code would write the
-- negative amounts back.

-- 1. Remember which debits had the wrong sign. post-sync looks at each of them once without its
-- 90-day limit, to find the other side of the transfer, then deletes the line. Server only.
create table if not exists public.transfer_pair_rechecks (
  id bigint generated always as identity primary key,
  account_uid uuid not null,
  entry_reference text not null,
  booking_date date not null,
  unique (account_uid, entry_reference),
  foreign key (account_uid, entry_reference)
    references public.transactions (account_uid, entry_reference) on delete cascade
);
alter table public.transfer_pair_rechecks enable row level security;
revoke all on table public.transfer_pair_rechecks from anon, authenticated;
grant select, delete on table public.transfer_pair_rechecks to service_role;

-- A sync on the new code may already have corrected a row before this runs: the bank's own data
-- (raw) still shows its minus sign.
insert into public.transfer_pair_rechecks (account_uid, entry_reference, booking_date)
select t.account_uid, t.entry_reference, t.booking_date
  from public.transactions t
 where t.credit_debit_indicator = 'DBIT'
   and (t.amount < 0 or t.raw -> 'transaction_amount' ->> 'amount' like '-%')
   and t.booking_date is not null
on conflict (account_uid, entry_reference) do nothing;

-- 2. The correction itself. Credits are left alone.
update public.transactions
   set amount = abs(amount)
 where credit_debit_indicator = 'DBIT' and amount < 0;

-- 3. A suggested pair can now have a credit that your own rule marked as transfer. Confirming or
-- rejecting such a pair changes only the debit; the rule's row stays as it is. Everything else is as
-- in 20261229000000. Same signature: grants are kept.
create or replace function public.resolve_transfer_pair(p_pair uuid, p_keep boolean)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_pair public.transfer_pairs;
  v_rows int;
  v_rule_credit boolean;
begin
  if p_keep is null then
    raise exception 'p_keep is required';
  end if;
  select * into v_pair from public.transfer_pairs
   where id = p_pair and user_id = auth.uid()
   for update;
  if not found then
    raise exception 'Transfer pair not found';
  end if;
  if v_pair.status <> 'suggested' then
    raise exception 'Transfer pair already %', v_pair.status;
  end if;

  update public.transfer_pairs set status = case when p_keep then 'confirmed' else 'rejected' end
   where id = p_pair;

  -- The credit can be one your own rule marked as transfer; then the debit must be the paired side.
  v_rule_credit := exists (
    select 1 from public.transactions t
     where t.user_id = v_pair.user_id
       and t.account_uid = v_pair.in_account_uid and t.entry_reference = v_pair.in_ref
       and t.flow_source = 'rule' and t.flow_type = 'transfer');

  perform 1 from public.transactions t
   where t.user_id = v_pair.user_id
     and t.deleted_at is null
     and ((t.account_uid = v_pair.out_account_uid and t.entry_reference = v_pair.out_ref
           and (t.flow_source = 'pair' or (t.flow_source = 'bank' and not v_rule_credit)))
       or (t.account_uid = v_pair.in_account_uid and t.entry_reference = v_pair.in_ref
           and (t.flow_source in ('pair', 'bank') or v_rule_credit)))
     for update;
  get diagnostics v_rows = row_count;
  if v_rows <> 2 then
    raise exception 'Transfer pair is stale: a transaction changed since it was suggested';
  end if;

  -- Rejecting: only a side post-sync paired goes back to its direction. A 'bank' side (EXCHANGE,
  -- TOPUP) was a transfer before the pair was suggested and stays one. A 'rule' side is never changed.
  update public.transactions t
     set flow_type = case
           when p_keep then 'transfer'
           when t.credit_debit_indicator = 'DBIT' then 'spend'
           else 'income'
         end,
         flow_source = 'user'
   where t.user_id = v_pair.user_id
     and t.flow_source in ('pair', 'bank')
     and (p_keep or t.flow_source = 'pair')
     and t.deleted_at is null
     and ((t.account_uid = v_pair.out_account_uid and t.entry_reference = v_pair.out_ref)
       or (t.account_uid = v_pair.in_account_uid and t.entry_reference = v_pair.in_ref));
end;
$$;
