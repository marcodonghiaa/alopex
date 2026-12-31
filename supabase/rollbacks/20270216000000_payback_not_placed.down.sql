-- Rollback of 20270216000000_payback_not_placed: money of a payback that fits no share cannot be placed,
-- sent to Splitwise or dismissed any more.
-- Extra money put on a payment is taken off it again, because the older undo would leave it behind as a debt:
-- your own part of that payment goes back to what it was, and spending goes up by the same. What was sent to
-- Splitwise is forgotten. The paybacks themselves stay, and what they paid of a share stays paid.
--   supabase migration repair --status reverted 20270216000000 --linked
do $$
declare
  v_bills jsonb;
begin
  -- own_part: the user's own part can go up again, because no Splitwise link set it since.
  select coalesce(jsonb_agg(jsonb_build_object('account', t.account_uid, 'ref', t.entry_reference, 'own_part',
           t.import_batch_id is null or t.personal_amount = t.amount - (
             select sum(s.amount) from public.payment_shares s
              where s.account_uid = t.account_uid and s.entry_reference = t.entry_reference))), '[]'::jsonb) into v_bills
    from public.transactions t
   where exists (select 1 from public.payback_uses u
                  where u.kind = 'extra' and u.bill_account = t.account_uid and u.bill_ref = t.entry_reference);
  with extra as (
    select u.bill_account, u.bill_ref, u.person_key, sum(u.amount) as amount from public.payback_uses u
     where u.kind = 'extra' group by u.bill_account, u.bill_ref, u.person_key
  ), gone as (
    delete from public.payment_shares s using extra e
     where s.account_uid = e.bill_account and s.entry_reference = e.bill_ref
       and s.person_key = e.person_key and s.amount <= e.amount
  )
  update public.payment_shares s set amount = s.amount - e.amount from extra e
   where s.account_uid = e.bill_account and s.entry_reference = e.bill_ref
     and s.person_key = e.person_key and s.amount > e.amount;
  delete from public.payback_uses where kind in ('extra', 'splitwise');
  update public.transactions t
     set personal_amount = case when b.own_part is not true then t.personal_amount
                                when b.owed is not null then greatest(t.amount - b.owed, 0) end,
         owed_by = b.names,
         owed_settled = b.settled, settled_at = case when b.settled then t.settled_at end
    from (select x.account, x.ref, x.own_part, s.owed, s.names, s.owed is not null and public.all_shares_paid(x.account, x.ref) as settled
            from jsonb_to_recordset(v_bills) as x(account uuid, ref text, own_part boolean)
           cross join lateral (
             select sum(p.amount) as owed, string_agg(p.person, ', ' order by p.position) as names
               from public.payment_shares p
              where p.account_uid = x.account and p.entry_reference = x.ref) s) b
   where t.account_uid = b.account and t.entry_reference = b.ref;
end $$;

drop function if exists public.unplaced_paybacks();
drop function if exists public.dismiss_payback(uuid, text);
drop function if exists public.place_payback(uuid, text, uuid, text, numeric, boolean);
drop function if exists public.send_to_splitwise(public.transactions, numeric, numeric);
drop function if exists public.paid_with(numeric, numeric, numeric, text, text, date);
drop function if exists public.payback_splitwise_open(public.transactions);
drop function if exists public.payback_left(public.transactions);
alter table public.payback_uses drop column if exists splitwise_group;
alter table public.payback_uses drop column if exists splitwise_currency;

create or replace function public.release_payback(p_user uuid, p_account uuid, p_ref text)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_bills jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('account', b.account, 'ref', b.ref)), '[]'::jsonb) into v_bills
    from (select u.bill_account as account, u.bill_ref as ref from public.payback_uses u
           where u.user_id = p_user and u.payback_account = p_account and u.payback_ref = p_ref
             and u.bill_ref is not null
          union
          select t.account_uid, t.entry_reference from public.transactions t
           where t.user_id = p_user and t.settled_by_account = p_account and t.settled_by_ref = p_ref) b;
  -- The uses first: keep_shares_true then finds the payment and its shares in agreement.
  delete from public.payback_uses u
   where u.user_id = p_user and u.payback_account = p_account and u.payback_ref = p_ref;
  update public.transactions t
     set owed_settled = b.settled, settled_at = case when b.settled then t.settled_at end,
         settled_by_account = null, settled_by_ref = null
    from (select x.account, x.ref,
                 exists (select 1 from public.payment_shares s
                          where s.account_uid = x.account and s.entry_reference = x.ref)
                   and public.all_shares_paid(x.account, x.ref) as settled
            from jsonb_to_recordset(v_bills) as x(account uuid, ref text)) b
   where t.user_id = p_user and t.account_uid = b.account and t.entry_reference = b.ref
     -- While a bill is linked to Splitwise, Splitwise says whether it is settled.
     and (t.import_batch_id is null or (t.settled_by_account = p_account and t.settled_by_ref = p_ref));
  return jsonb_array_length(v_bills);
end;
$$;
revoke execute on function public.release_payback(uuid, uuid, text) from public, anon, authenticated;
