-- A payback can bring in more than that person owes. The extra was no income, but it lowered nothing either.
-- unplaced_paybacks lists that money. place_payback puts it on the payment it was for, or notes it was sent to
-- Splitwise. dismiss_payback stops the question. undo_payback takes all of it back, as before.
-- Roll back: supabase/rollbacks/20270216000000_payback_not_placed.down.sql

-- Which Splitwise debt a 'splitwise' use was sent to: its amount is in that currency. Each group is imported at
-- its own time, so without the group an import of one would forget what was sent to another.
alter table public.payback_uses add column if not exists splitwise_group text;
alter table public.payback_uses add column if not exists splitwise_currency text;

-- How much money of a payback is on nothing yet, in the payback's own currency: what came in, minus its uses,
-- minus the bills record_payback closed whole (settled_by_*, for bills with no saved shares; a split refund
-- closed with them adds to the money, as it did there). A payback that only closed bills that way has nothing
-- left: nothing tells it from the ones recorded before uses existed, and those are done once they lowered a debt.
create or replace function public.payback_left(t public.transactions)
returns numeric
language sql
stable
security invoker
set search_path = ''
as $$
  select case when u.uses = 0 and s.bills > 0 then 0
              else greatest(t.amount - u.used
                - coalesce(round(s.settled_eur / nullif(public.fx_rate_to_eur(t.currency, t.booking_date), 0), 2), 0), 0) end
    from (select count(*) as uses, coalesce(sum(x.payback_amount), 0) as used from public.payback_uses x
           where x.user_id = t.user_id and x.payback_account = t.account_uid and x.payback_ref = t.entry_reference) u
   cross join (select count(*) as bills, sum(round(v.personal_signed_amount_eur - v.signed_amount_eur, 2)) as settled_eur
                 from public.transactions b
                 join public.v_transactions_eur v on v.account_uid = b.account_uid and v.entry_reference = b.entry_reference
                where b.user_id = t.user_id and b.settled_by_account = t.account_uid
                  and b.settled_by_ref = t.entry_reference) s;
$$;
revoke execute on function public.payback_left(public.transactions) from public, anon;
grant execute on function public.payback_left(public.transactions) to authenticated;

-- What the person who sent a payback still owes in each Splitwise group, as of its last import, minus what was sent there since:
-- the next import brings the new balance, so older money is in it already. Groups saved with only a total
-- per group (basis 'group') do not say who owes whom.
create or replace function public.payback_splitwise_open(t public.transactions)
returns table (group_name text, currency text, open numeric, open_value numeric)
language sql
stable
security invoker
set search_path = ''
as $$
  select d.group_name, d.currency, d.open, v.open_value
    from (
      select b.group_name, b.currency,
             -sum(b.balance) - coalesce((
               select sum(u.amount) from public.payback_uses u
                where u.user_id = t.user_id and u.kind = 'splitwise' and u.person_key = lower(btrim(t.payback_contact))
                  and u.splitwise_group = b.group_name and u.splitwise_currency = b.currency
                  and u.created_at >= max(b.updated_at)), 0) as open
        from public.splitwise_balances b
       where b.user_id = t.user_id and not b.is_me and b.basis <> 'group'
         and lower(btrim(b.person)) = lower(btrim(t.payback_contact))
       group by b.group_name, b.currency
    ) d
   cross join lateral (
     select public.value_in_payback(d.open, d.currency, t.currency, t.booking_date) as open_value) v
   where d.open > 0 and v.open_value > 0;
$$;
revoke execute on function public.payback_splitwise_open(public.transactions) from public, anon;
grant execute on function public.payback_splitwise_open(public.transactions) to authenticated;

-- Every payback with money that is on nothing yet. on_bills: what that person still owes on bills in Alopex, in
-- the payback's currency on the day it arrived; the same bills preview_payback offers (money out only, and none
-- without an exchange rate). to_splitwise: what place_payback can send to Splitwise after those bills. Reads
-- only: nothing is placed by itself. person_shares works out every split payment each time: read once for all.
create or replace function public.unplaced_paybacks()
returns table (account_uid uuid, entry_reference text, booking_date date, contact text, currency text,
               amount numeric, not_placed numeric, on_bills numeric, to_splitwise numeric)
language sql
stable
security invoker
set search_path = ''
as $$
  with unplaced as materialized (
    select t as payback, l.not_placed
      from public.transactions t
     cross join lateral (select public.payback_left(t) as not_placed) l
     where t.user_id = (select auth.uid()) and t.credit_debit_indicator = 'CRDT' and t.deleted_at is null
       and t.payback_contact <> '' and l.not_placed > 0
  ), bills as materialized (
    select p.person_key, p.open, p.currency
      from public.person_shares p
      join public.transactions b on b.user_id = p.user_id and b.account_uid = p.account_uid
       and b.entry_reference = p.entry_reference and b.credit_debit_indicator = 'DBIT'
     where p.user_id = (select auth.uid()) and p.open > 0
  )
  select (n.payback).account_uid, (n.payback).entry_reference, (n.payback).booking_date, btrim((n.payback).payback_contact),
         (n.payback).currency, (n.payback).amount, n.not_placed, o.on_bills,
         greatest(least(n.not_placed - o.on_bills, w.open_value), 0)
    from unplaced n
   cross join lateral (
     select coalesce(sum(public.value_in_payback(b.open, b.currency, (n.payback).currency, (n.payback).booking_date)), 0) as on_bills
       from bills b where b.person_key = lower(btrim((n.payback).payback_contact))) o
   cross join lateral (select coalesce(sum(x.open_value), 0) as open_value from public.payback_splitwise_open(n.payback) x) w
   order by 3, 2, 1;
$$;
revoke execute on function public.unplaced_paybacks() from public, anon;
grant execute on function public.unplaced_paybacks() to authenticated;

-- What an amount of the payback pays of a debt in another currency. The full value pays exactly all of it, so
-- rounding never leaves a cent behind.
create or replace function public.paid_with(p_sent numeric, p_value numeric, p_open numeric, p_payback_currency text, p_currency text, p_day date)
returns numeric
language sql
stable
security invoker
set search_path = ''
as $$
  select case when p_sent >= p_value then p_open
              else least(public.value_in_payback(p_sent, p_payback_currency, p_currency, p_day), p_open) end;
$$;
revoke execute on function public.paid_with(numeric, numeric, numeric, text, text, date) from public, anon, authenticated;

-- Writes down that money of a payback goes to what that person owes in Splitwise. The balance itself changes
-- only with the next import. The caller holds the per-user lock and has checked the payback is the user's.
create or replace function public.send_to_splitwise(p_credit public.transactions, p_left numeric, p_amount numeric)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_owed numeric := coalesce((select sum(o.open_value) from public.payback_splitwise_open(p_credit) o), 0);
  -- Alopex bills first: only what they cannot take goes to Splitwise, up to what the person owes there.
  v_free numeric := p_left - (
    select l.on_bills from public.unplaced_paybacks() l
     where l.account_uid = p_credit.account_uid and l.entry_reference = p_credit.entry_reference);
  v_todo numeric;
  v_group record;
  v_sent numeric;
  v_paid numeric;
  v_groups jsonb := '[]'::jsonb;
begin
  if v_owed <= 0 then raise exception 'This person owes nothing more in Splitwise'; end if;
  if v_free <= 0 then raise exception 'This person still owes on a bill in Alopex. Put the money there first.'; end if;
  if p_amount > least(v_free, v_owed) then raise exception 'That is more than can go to Splitwise'; end if;
  v_todo := coalesce(p_amount, least(v_free, v_owed));
  for v_group in
    select * from public.payback_splitwise_open(p_credit) o order by o.group_name, o.currency
  loop
    v_sent := least(v_todo, v_group.open_value);
    exit when v_sent <= 0;
    v_paid := public.paid_with(v_sent, v_group.open_value, v_group.open, p_credit.currency, v_group.currency, p_credit.booking_date);
    if v_paid <= 0 then raise exception 'Choose an amount'; end if;
    insert into public.payback_uses (user_id, kind, person_key, amount, splitwise_group, splitwise_currency,
                                     payback_account, payback_ref, payback_amount, payback_currency, amount_eur)
    values (p_credit.user_id, 'splitwise', lower(btrim(p_credit.payback_contact)), v_paid, v_group.group_name, v_group.currency,
            p_credit.account_uid, p_credit.entry_reference, v_sent, p_credit.currency,
            v_sent * public.fx_rate_to_eur(p_credit.currency, p_credit.booking_date));
    v_groups := v_groups || jsonb_build_object('group_name', v_group.group_name, 'currency', v_group.currency, 'amount', v_paid);
    v_todo := v_todo - v_sent;
  end loop;
  p_amount := coalesce(p_amount, least(v_free, v_owed));
  return jsonb_build_object('placed', p_amount, 'not_placed', p_left - p_amount, 'splitwise', v_groups);
end;
$$;
revoke execute on function public.send_to_splitwise(public.transactions, numeric, numeric) from public, anon, authenticated;

-- Puts money of a payback, as much as fits or p_amount (in the payback's currency), on one payment or on what
-- that person owes in Splitwise (p_splitwise). On a payment, what they still owe there is paid first; the rest
-- was for the user's own part, and lowers it. That is spending in the month of that payment, never income.
create or replace function public.place_payback(
  p_account uuid, p_ref text, p_bill_account uuid default null, p_bill_ref text default null,
  p_amount numeric default null, p_splitwise boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  v_credit public.transactions%rowtype;
  v_bill public.transactions%rowtype;
  v_contact text;
  v_left numeric;
  v_open numeric;
  v_mine numeric;
  -- The same two amounts in the currency of the payback.
  v_open_value numeric;
  v_mine_value numeric;
  v_amount numeric;
  v_share numeric;
  v_extra numeric;
  v_share_paid numeric;
  v_extra_paid numeric;
  v_rate numeric;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  -- The lock every payback function takes, before any row.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));
  select * into v_credit from public.transactions t
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref
     and t.credit_debit_indicator = 'CRDT' and t.deleted_at is null and t.payback_contact <> ''
   for update;
  if not found then raise exception 'Payment not found'; end if;
  v_contact := btrim(v_credit.payback_contact);
  if lower(v_contact) = 'not assigned' then raise exception 'Contact required'; end if;
  -- The payment keeps its names as one comma-separated text.
  if v_contact like '%,%' then raise exception 'A name cannot contain a comma'; end if;
  v_left := public.payback_left(v_credit);
  if v_left <= 0 then raise exception 'Nothing is left of this payback'; end if;
  if p_amount <= 0 or p_amount <> round(p_amount, 2) then raise exception 'Choose an amount'; end if;
  if p_amount > v_left then raise exception 'That is more than is left of this payback'; end if;

  if coalesce(p_splitwise, false) then
    if p_bill_account is not null or p_bill_ref is not null then
      raise exception 'Choose a payment or Splitwise, not both';
    end if;
    return public.send_to_splitwise(v_credit, v_left, p_amount);
  end if;

  select * into v_bill from public.transactions t
   where t.user_id = uid and t.account_uid = p_bill_account and t.entry_reference = p_bill_ref and t.deleted_at is null
   for update;
  if not found then raise exception 'Payment not found'; end if;
  -- Only the user's own spending. The bank replaces a pending row: the money on it would be lost.
  if v_bill.credit_debit_indicator <> 'DBIT' or v_bill.pending or v_bill.import_batch_id is not null
     or coalesce(v_bill.flow_type, 'spend') <> 'spend' then
    raise exception 'This payment cannot take money from a payback';
  end if;
  -- Split before shares existed: it has no saved shares yet.
  if v_bill.personal_amount < v_bill.amount and not exists (
    select 1 from public.payment_shares s where s.account_uid = p_bill_account and s.entry_reference = p_bill_ref) then
    if v_bill.owed_settled then raise exception 'Reopen this split first'; end if;
    if btrim(coalesce(v_bill.owed_by, ''), ' ,') = '' then raise exception 'Name who owes this split first'; end if;
  end if;

  -- What that person still owes here is paid first. The rest lowers the user's own part, never below zero.
  v_open := coalesce((select p.open from public.person_shares p
                       where p.user_id = uid and p.account_uid = p_bill_account and p.entry_reference = p_bill_ref
                         and p.person_key = lower(v_contact)), 0);
  v_mine := coalesce(v_bill.personal_amount, v_bill.amount);
  if v_open + v_mine <= 0 then raise exception 'Nothing of your own part is left on this payment'; end if;
  -- The money is in the currency of the payback, the bill in its own: compared on the day the payback came.
  v_open_value := public.value_in_payback(v_open, v_bill.currency, v_credit.currency, v_credit.booking_date);
  v_mine_value := public.value_in_payback(v_mine, v_bill.currency, v_credit.currency, v_credit.booking_date);
  if v_open_value is null or v_mine_value is null then
    raise exception 'There is no exchange rate for the day this payback arrived';
  end if;
  if p_amount > v_open_value + v_mine_value then raise exception 'That is more than fits on this payment'; end if;
  v_amount := least(coalesce(p_amount, v_left), v_open_value + v_mine_value);
  v_share := least(v_amount, v_open_value);
  v_extra := v_amount - v_share;
  v_rate := public.fx_rate_to_eur(v_credit.currency, v_credit.booking_date);
  v_share_paid := public.paid_with(v_share, v_open_value, v_open, v_credit.currency, v_bill.currency, v_credit.booking_date);
  v_extra_paid := public.paid_with(v_extra, v_mine_value, v_mine, v_credit.currency, v_bill.currency, v_credit.booking_date);
  if v_amount <= 0 or (v_share > 0 and v_share_paid <= 0) or (v_extra > 0 and v_extra_paid <= 0) then
    raise exception 'Choose an amount';
  end if;

  -- A bill from before shares existed: save the equal parts it is read with, so one can be paid.
  insert into public.payment_shares (user_id, account_uid, entry_reference, person, amount, position)
  select uid, p.account_uid, p.entry_reference, p.person, p.owed, p.position
    from public.person_shares p
   where p.user_id = uid and p.account_uid = p_bill_account and p.entry_reference = p_bill_ref and p.owed > 0
  on conflict (account_uid, entry_reference, person_key) do nothing;

  if v_share > 0 then
    perform public.pay_share(uid, p_bill_account, p_bill_ref, lower(v_contact), v_share_paid, p_account, p_ref,
                             v_share, v_credit.currency, v_share * v_rate);
  end if;
  if v_extra > 0 then
    -- The person's share grows by the extra, already paid, and the user's own part shrinks by the same. The
    -- shares first: keep_shares_true then finds the payment and its shares in agreement.
    insert into public.payment_shares as s (user_id, account_uid, entry_reference, person, amount, position)
    values (uid, p_bill_account, p_bill_ref, v_contact, v_extra_paid,
            (select coalesce(max(x.position), 0) + 1 from public.payment_shares x
              where x.account_uid = p_bill_account and x.entry_reference = p_bill_ref))
    on conflict (account_uid, entry_reference, person_key) do update set amount = s.amount + excluded.amount;
    insert into public.payback_uses (user_id, kind, bill_account, bill_ref, person_key, amount,
                                     payback_account, payback_ref, payback_amount, payback_currency, amount_eur)
    values (uid, 'extra', p_bill_account, p_bill_ref, lower(v_contact), v_extra_paid, p_account, p_ref, v_extra, v_credit.currency,
            v_extra * v_rate);
    update public.transactions t
       set personal_amount = v_mine - v_extra_paid,
           owed_by = (select string_agg(s.person, ', ' order by s.position) from public.payment_shares s
                       where s.account_uid = p_bill_account and s.entry_reference = p_bill_ref),
           owed_settled = d.settled, settled_at = case when d.settled then coalesce(t.settled_at, now()) end
      from (select public.all_shares_paid(p_bill_account, p_bill_ref) as settled) d
     where t.user_id = uid and t.account_uid = p_bill_account and t.entry_reference = p_bill_ref;
  end if;
  return jsonb_build_object('placed', v_amount, 'not_placed', v_left - v_amount);
end;
$$;
revoke execute on function public.place_payback(uuid, text, uuid, text, numeric, boolean) from public, anon;
grant execute on function public.place_payback(uuid, text, uuid, text, numeric, boolean) to authenticated;

-- As in 20270213000000, and extra money goes back to the user's own part: the share it raised shrinks again. A
-- payment that was never split has no shares left then, and is not split any more.
create or replace function public.release_payback(p_user uuid, p_account uuid, p_ref text)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_bills jsonb;
begin
  -- extra: this payback lowered the user's own part of the bill. own_part: that part can go up again, because no
  -- Splitwise link set it since.
  select coalesce(jsonb_agg(jsonb_build_object('account', b.account, 'ref', b.ref, 'extra', b.extra, 'own_part', b.own_part)), '[]'::jsonb) into v_bills
    from (select x.account, x.ref, bool_or(x.extra) as extra,
                 bool_or(x.extra) and exists (
                   select 1 from public.transactions t
                    where t.user_id = p_user and t.account_uid = x.account and t.entry_reference = x.ref
                      and (t.import_batch_id is null or t.personal_amount = t.amount - (
                             select sum(s.amount) from public.payment_shares s
                              where s.account_uid = x.account and s.entry_reference = x.ref))) as own_part
            from (select u.bill_account as account, u.bill_ref as ref, u.kind = 'extra' as extra from public.payback_uses u
                   where u.user_id = p_user and u.payback_account = p_account and u.payback_ref = p_ref
                     and u.bill_ref is not null
                  union all
                  select t.account_uid, t.entry_reference, false from public.transactions t
                   where t.user_id = p_user and t.settled_by_account = p_account and t.settled_by_ref = p_ref) x
           group by x.account, x.ref) b;

  -- The shares and the uses first: keep_shares_true then finds the payment and its shares in agreement.
  -- A share that was only extra money goes: a share is never zero.
  with extra as (
    select u.bill_account, u.bill_ref, u.person_key, sum(u.amount) as amount from public.payback_uses u
     where u.user_id = p_user and u.payback_account = p_account and u.payback_ref = p_ref and u.kind = 'extra'
     group by u.bill_account, u.bill_ref, u.person_key
  ), gone as (
    delete from public.payment_shares s using extra e
     where s.user_id = p_user and s.account_uid = e.bill_account and s.entry_reference = e.bill_ref
       and s.person_key = e.person_key and s.amount <= e.amount
  )
  update public.payment_shares s set amount = s.amount - e.amount from extra e
   where s.user_id = p_user and s.account_uid = e.bill_account and s.entry_reference = e.bill_ref
     and s.person_key = e.person_key and s.amount > e.amount;
  delete from public.payback_uses u
   where u.user_id = p_user and u.payback_account = p_account and u.payback_ref = p_ref;

  update public.transactions t
     -- The bank can have lowered the payment below what the others owe. The own part is zero then, and stays.
     set personal_amount = case when b.own_part and b.owed is null then null
                                when b.own_part and b.owed <= t.amount then t.amount - b.owed
                                else t.personal_amount end,
         owed_by = case when b.extra and (b.owed is null or b.owed <= t.amount) then b.names else t.owed_by end,
         owed_settled = b.settled, settled_at = case when b.settled then t.settled_at end,
         settled_by_account = null, settled_by_ref = null
    from (select x.account, x.ref, x.extra, x.own_part, s.owed, s.names,
                 s.owed is not null and public.all_shares_paid(x.account, x.ref) as settled
            from jsonb_to_recordset(v_bills) as x(account uuid, ref text, extra boolean, own_part boolean)
           cross join lateral (
             select sum(p.amount) as owed, string_agg(p.person, ', ' order by p.position) as names
               from public.payment_shares p
              where p.account_uid = x.account and p.entry_reference = x.ref) s) b
   where t.user_id = p_user and t.account_uid = b.account and t.entry_reference = b.ref
     -- While a bill is linked to Splitwise, Splitwise says whether it is settled.
     and (t.import_batch_id is null or b.extra or (t.settled_by_account = p_account and t.settled_by_ref = p_ref));
  return jsonb_array_length(v_bills);
end;
$$;
revoke execute on function public.release_payback(uuid, uuid, text) from public, anon, authenticated;

-- "Do not ask about this money again." It stays out of income, and lowers nothing.
create or replace function public.dismiss_payback(p_account uuid, p_ref text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  v_credit public.transactions%rowtype;
  v_left numeric;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  -- The lock every payback function takes, before any row.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));
  select * into v_credit from public.transactions t
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref
     and t.credit_debit_indicator = 'CRDT' and t.deleted_at is null and t.payback_contact <> ''
   for update;
  if not found then raise exception 'Payment not found'; end if;
  v_left := public.payback_left(v_credit);
  if v_left <= 0 then raise exception 'Nothing is left of this payback'; end if;
  insert into public.payback_uses (user_id, kind, payback_account, payback_ref, payback_amount, payback_currency, amount_eur)
  values (uid, 'dismissed', p_account, p_ref, v_left, v_credit.currency,
          v_left * public.fx_rate_to_eur(v_credit.currency, v_credit.booking_date));
  return jsonb_build_object('dismissed', v_left);
end;
$$;
revoke execute on function public.dismiss_payback(uuid, text) from public, anon;
grant execute on function public.dismiss_payback(uuid, text) to authenticated;
