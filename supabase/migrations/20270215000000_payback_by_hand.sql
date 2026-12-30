-- A payback marked by hand: also a payment wrongly marked as a transfer, also in another currency than the
-- bill. And a Splitwise import leaves a payment that is already a payback alone.

-- Who decided the flow before the payback, so undo gives back exactly what was there.
alter table public.transactions add column if not exists payback_prior_source text;

-- Which payments the user may mark as a payback. payback_eligible stays narrower: automatic matching and
-- record_payback use it, and they must not touch transfers.
create or replace function public.can_be_payback(t public.transactions)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select t.credit_debit_indicator = 'CRDT'
     and t.deleted_at is null
     and t.amount > 0
     and coalesce(t.flow_type, 'income') in ('income', 'uncounted', 'transfer')
     -- The bank replaces a pending row when the payment is final: a payback on it would be lost.
     and not coalesce(t.pending, false)
     and t.refund_of is null
     and t.personal_amount is null
     and t.import_batch_id is null
     -- The user's own money: from an own account, half of a transfer, or an investment they sold.
     and not coalesce(t.own_counterparty, false)
     and coalesce(t.flow_source, '') not in ('own_account', 'pair', 'broker')
     and coalesce(t.credit_answer, '') not in ('own_money', 'sold_investment')
     -- A confirmed pair counts only while the payment is still a transfer: the user may have changed it since.
     and not (t.flow_type is not distinct from 'transfer' and exists (
       select 1 from public.transfer_pairs p
        where p.user_id = t.user_id and p.in_account_uid = t.account_uid and p.in_ref = t.entry_reference
          and p.status = 'confirmed'));
$$;
revoke execute on function public.can_be_payback(public.transactions) from public, anon;
grant execute on function public.can_be_payback(public.transactions) to authenticated;

-- What one unit of a currency was worth in euro on a day: the newest rate on or before it. Null when no
-- rate is known. Only the euro is worth 1 without one.
create or replace function public.rate_on(p_currency text, p_day date)
returns numeric
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(
    (select r.rate_to_eur from public.fx_rates r
      where r.currency = p_currency and r.date <= p_day
      order by r.date desc limit 1),
    case when p_currency = 'EUR' then 1::numeric end);
$$;
revoke execute on function public.rate_on(text, date) from public, anon;
grant execute on function public.rate_on(text, date) to authenticated;

-- What an open share is worth in the currency of the payback, on the day the payback arrived. The same
-- currency needs no rate. Null when a rate is missing.
create or replace function public.value_in_payback(p_open numeric, p_currency text, p_payback_currency text, p_day date)
returns numeric
language sql
stable
security invoker
set search_path = ''
as $$
  select case when p_currency = p_payback_currency then p_open
              else round(p_open * public.rate_on(p_currency, p_day) / nullif(public.rate_on(p_payback_currency, p_day), 0), 2) end;
$$;
revoke execute on function public.value_in_payback(numeric, text, text, date) from public, anon;
grant execute on function public.value_in_payback(numeric, text, text, date) to authenticated;

-- What a payback could pay: every open share of that person, oldest first, each with the amount to
-- suggest (0: not suggested). Writes nothing.
create or replace function public.preview_payback(p_account uuid, p_ref text, p_contact text)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  v_contact text := btrim(coalesce(p_contact, ''));
  v_credit public.transactions%rowtype;
  v_shares jsonb;
  v_placed numeric;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  -- "Not assigned" is how a share with no name reads, not a person who can pay.
  if lower(v_contact) in ('', 'not assigned') then raise exception 'Contact required'; end if;
  select * into v_credit from public.transactions t
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref
     and t.credit_debit_indicator = 'CRDT' and t.deleted_at is null;
  if not found then raise exception 'Payment not found'; end if;
  if v_credit.payback_contact is not null then raise exception 'Payment already checked'; end if;
  if not public.can_be_payback(v_credit) then raise exception 'Payment not found'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'account_uid', s.account_uid, 'entry_reference', s.entry_reference, 'person', s.person,
           'booking_date', s.booking_date, 'currency', s.currency, 'open', s.open,
           'open_value', s.open_value, 'amount', s.amount,
           -- A small gap in another currency is most likely the exchange rate: ask, never decide.
           'ask_paid_in_full', s.currency <> v_credit.currency and s.amount > 0
             and s.gap <> 0 and abs(s.gap) <= 0.03 * s.open_value)
           order by s.nr), '[]'::jsonb),
         coalesce(sum(s.amount), 0)
    into v_shares, v_placed
    from (
      -- The gap of a share: what stays open of it, or (below zero, on the last share paid) the money
      -- that is left over once every share is paid.
      select a.*, a.open_value - a.amount
                  - case when a.nr = max(a.nr) filter (where a.amount > 0) over ()
                         then v_credit.amount - sum(a.amount) over () else 0 end as gap
        from (
          -- One share of exactly this amount wins (the oldest such one). Otherwise oldest first, the last
          -- one in part.
          select o.*, case when min(o.nr) filter (where o.open_value = v_credit.amount) over () is null
                           then greatest(least(o.open_value, v_credit.amount - o.older), 0)
                           when o.nr = min(o.nr) filter (where o.open_value = v_credit.amount) over () then o.open_value
                           else 0 end as amount
            from (
              select p.account_uid, p.entry_reference, p.person, p.booking_date, p.currency, p.open, v.open_value,
                     row_number() over w as nr, sum(v.open_value) over w - v.open_value as older
                from public.person_shares p
                -- Money out only: a split refund that came in is money you owe them.
                join public.transactions t on t.user_id = p.user_id and t.account_uid = p.account_uid
                 and t.entry_reference = p.entry_reference and t.credit_debit_indicator = 'DBIT'
               -- Everything is compared in the currency of the payback. A bill with no known rate is left out.
               cross join lateral (
                 select public.value_in_payback(p.open, p.currency, v_credit.currency, v_credit.booking_date) as open_value
               ) v
               where p.user_id = uid and p.person_key = lower(v_contact) and p.open > 0
                 and v.open_value is not null
              window w as (order by p.booking_date, p.entry_reference, p.account_uid)
            ) o
        ) a
    ) s;

  return jsonb_build_object('shares', v_shares, 'not_placed', v_credit.amount - v_placed, 'currency', v_credit.currency);
end;
$$;
revoke execute on function public.preview_payback(uuid, text, text) from public, anon;
grant execute on function public.preview_payback(uuid, text, text) to authenticated;

-- Records a payback on the shares the user confirmed. Money that fits none of them is returned as
-- not_placed: it is the payment's amount minus its uses, so it needs no row of its own.
create or replace function public.apply_payback(
  p_account uuid, p_ref text, p_contact text, p_shares jsonb, p_remember boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  v_contact text := btrim(coalesce(p_contact, ''));
  v_credit public.transactions%rowtype;
  v_rate numeric;
  v_left numeric;
  v_share record;
  v_currency text;
  v_open numeric;
  v_value numeric;
  v_paid numeric;
  v_extra numeric;
  v_sent numeric;
  v_linked boolean := false;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  -- "Not assigned" is how a share with no name reads, not a person who can pay.
  if lower(v_contact) in ('', 'not assigned') then raise exception 'Contact required'; end if;
  if char_length(v_contact) > 100 then raise exception 'Contact name too long'; end if;
  -- An empty list is allowed (nothing fits, all of it stays not placed); a missing one is a client bug.
  if jsonb_typeof(p_shares) is distinct from 'array' then raise exception 'Shares required'; end if;
  -- The lock every payback function takes, before any row.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));

  select * into v_credit from public.transactions t
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref
     and t.credit_debit_indicator = 'CRDT' and t.deleted_at is null
   for update;
  if not found then raise exception 'Payment not found'; end if;
  if v_credit.payback_contact is not null then raise exception 'Payment already checked'; end if;
  if not public.can_be_payback(v_credit) then raise exception 'Payment not found'; end if;

  v_left := v_credit.amount;
  v_rate := public.rate_on(v_credit.currency, v_credit.booking_date);

  -- Money in the payback that was put on no share. A "paid in full" takes it along.
  select greatest(v_credit.amount - coalesce(sum(x.amount), 0), 0) into v_extra
    from jsonb_to_recordset(p_shares) as x(amount numeric);

  for v_share in
    select x.account_uid, x.entry_reference, x.amount, coalesce(x.paid_in_full, false) as paid_in_full
      from jsonb_to_recordset(p_shares) as x(account_uid uuid, entry_reference text, amount numeric, paid_in_full boolean)
  loop
    if v_share.amount is null or v_share.amount <= 0 then raise exception 'Choose an amount'; end if;
    select t.currency into v_currency from public.transactions t
     where t.user_id = uid and t.account_uid = v_share.account_uid and t.entry_reference = v_share.entry_reference
       and t.credit_debit_indicator = 'DBIT' and t.deleted_at is null
     for update;
    if not found then raise exception 'Payment not found'; end if;

    select p.open into v_open from public.person_shares p
     where p.user_id = uid and p.account_uid = v_share.account_uid and p.entry_reference = v_share.entry_reference
       and p.person_key = lower(v_contact);
    if not found then raise exception 'This person does not owe anything on this payment'; end if;
    if v_open <= 0 then raise exception 'This share is already paid'; end if;
    -- The amounts come in the currency of the payback; the share is paid in the currency of the bill.
    v_value := public.value_in_payback(v_open, v_currency, v_credit.currency, v_credit.booking_date);
    if v_value is null then raise exception 'There is no exchange rate for the day this payback arrived'; end if;
    if v_share.amount > v_value then raise exception 'That is more than is still open'; end if;
    if v_share.amount > v_left then raise exception 'The shares add up to more than this payment'; end if;
    v_sent := v_share.amount;
    if v_share.paid_in_full then
      v_sent := v_share.amount + v_extra;
      v_extra := 0;
      if v_currency = v_credit.currency then
        raise exception 'Only a payment in another currency can be counted as paid in full';
      end if;
      if abs(v_sent - v_value) > 0.03 * v_value then
        raise exception 'The difference is too big to count as paid in full';
      end if;
    end if;

    -- A bill from before shares existed: save the equal parts it is read with, so one can be paid.
    insert into public.payment_shares (user_id, account_uid, entry_reference, person, amount, position)
    select uid, p.account_uid, p.entry_reference, p.person, p.owed, p.position
      from public.person_shares p
     where p.user_id = uid and p.account_uid = v_share.account_uid
       and p.entry_reference = v_share.entry_reference and p.owed > 0
    on conflict (account_uid, entry_reference, person_key) do nothing;

    -- The full value pays exactly what is open, so rounding never leaves a cent behind.
    v_paid := case when v_sent >= v_value then v_open
                   when v_currency = v_credit.currency then v_sent
                   else least(round(v_sent * v_rate / public.rate_on(v_currency, v_credit.booking_date), 2), v_open) end;
    if v_paid <= 0 then raise exception 'Choose an amount'; end if;

    -- "Paid in full" writes off what the exchange rate left open. Before pay_share, which closes the
    -- bill once every share is paid.
    if v_share.paid_in_full and v_paid < v_open then
      insert into public.payback_uses (user_id, kind, bill_account, bill_ref, person_key, amount, payback_account, payback_ref)
      values (uid, 'gap_ignored', v_share.account_uid, v_share.entry_reference, lower(v_contact), v_open - v_paid, p_account, p_ref);
    end if;

    perform public.pay_share(uid, v_share.account_uid, v_share.entry_reference, lower(v_contact), v_paid,
                             p_account, p_ref, v_sent, v_credit.currency, v_sent * v_rate);
    v_left := v_left - v_sent;
  end loop;

  -- flow_source 'user': rules and transfer matching leave the payment alone while it is a payback.
  -- The setting lets this function write both flow columns itself, past the triggers for user edits.
  perform set_config('alopex.broker_match', 'on', true);
  update public.transactions t set payback_contact = v_contact, flow_type = 'transfer', flow_source = 'user',
         -- A type set by hand and a transfer are kept for undo; the rest goes back to the app.
         payback_prior_flow = case when v_credit.flow_source = 'user' or v_credit.flow_type = 'transfer' then v_credit.flow_type end,
         payback_prior_source = case when v_credit.flow_source = 'user' or v_credit.flow_type = 'transfer' then v_credit.flow_source end
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref;
  perform set_config('alopex.broker_match', 'off', true);

  if coalesce(p_remember, true) then
    v_linked := public.link_payer(uid, v_credit.debtor_name, v_credit.creditor_name, v_contact);
  end if;
  return jsonb_build_object('not_placed', v_left, 'linked', v_linked);
end;
$$;
revoke execute on function public.apply_payback(uuid, text, text, jsonb, boolean) from public, anon;
grant execute on function public.apply_payback(uuid, text, text, jsonb, boolean) to authenticated;


-- As before (20270208000000), and the shares this payback paid open again. It writes the shares, so it
-- now runs with the owner's rights: every statement is tied to the signed-in user.
create or replace function public.undo_payback(p_account uuid, p_ref text, p_forget boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  v_credit public.transactions%rowtype;
  v_reopened int;
  v_key text;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  -- Same lock as record_payback, taken before any row: the updates below wait for it too, and
  -- waiting for it while holding the payment's row could deadlock with record_payback.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));

  select * into v_credit from public.transactions
   where user_id = uid and account_uid = p_account and entry_reference = p_ref
     and credit_debit_indicator = 'CRDT'
   for update;
  if not found or v_credit.payback_contact is null then raise exception 'Payment not found'; end if;

  v_reopened := public.release_payback(uid, p_account, p_ref);

  -- The same setting as in apply_payback: the old flow_source comes back as it was.
  perform set_config('alopex.broker_match', 'on', true);
  update public.transactions
     set payback_contact = null, payback_prior_flow = null, payback_prior_source = null,
         dismissed_link_contact = null, dismissed_link_replaced = null,
         flow_type = case when v_credit.payback_contact = '' then flow_type else v_credit.payback_prior_flow end,
         -- A payback from before payback_prior_source existed kept only types set by hand.
         flow_source = case when v_credit.payback_contact = '' then flow_source
                            when v_credit.payback_prior_flow is null then null
                            else coalesce(v_credit.payback_prior_source, 'user') end
   where user_id = uid and account_uid = p_account and entry_reference = p_ref;
  perform set_config('alopex.broker_match', 'off', true);

  v_key := public.payer_key(public.payer_name_of(v_credit.debtor_name, v_credit.creditor_name));
  if v_credit.payback_contact = '' then
    -- "Not a payback" made no link, so there is none to forget. The one it deleted comes back,
    -- unless you linked this payer again since: the newer link stays.
    if v_key is not null and v_credit.dismissed_link_contact is not null then
      insert into public.payer_links (user_id, payer_key, contact, replaced_contact)
      values (uid, v_key, v_credit.dismissed_link_contact, v_credit.dismissed_link_replaced)
      on conflict (user_id, payer_key) do nothing;
    end if;
  elsif coalesce(p_forget, false) then
    -- The link this payback replaced comes back; one it made new is deleted.
    update public.payer_links set contact = replaced_contact, replaced_contact = null
     where user_id = uid and payer_key = v_key
       and contact = v_credit.payback_contact and replaced_contact is not null;
    if not found then
      delete from public.payer_links where user_id = uid and payer_key = v_key;
    end if;
  end if;

  return jsonb_build_object('reopened', v_reopened);
end;
$$;
revoke execute on function public.undo_payback(uuid, text, boolean) from public, anon;
grant execute on function public.undo_payback(uuid, text, boolean) to authenticated;
