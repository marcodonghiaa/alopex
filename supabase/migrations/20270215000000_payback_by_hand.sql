-- A payback marked by hand: also a payment wrongly marked as a transfer, also in another currency than the
-- bill. A Splitwise import leaves a payment that is already a payback alone. And a pending payment can no
-- longer be a payback, also not through record_payback.

-- Who decided the flow before the payback. Kept for a type the user set and for a transfer, so undo gives
-- those back as they were; any other payment goes back to the type the app works out.
alter table public.transactions add column if not exists payback_prior_source text;

-- Which payments automatic matching and record_payback may use. New: not a pending one. The bank can still
-- change or cancel it, and the debt would stay closed.
CREATE OR REPLACE FUNCTION public.payback_eligible(t transactions)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select t.credit_debit_indicator = 'CRDT'
     and t.deleted_at is null
     and t.amount > 0
     and coalesce(t.flow_type, 'income') in ('income', 'uncounted')
     and t.import_batch_id is null
     and t.personal_amount is null
     and t.refund_of is null
     and not coalesce(t.own_counterparty, false)
    and not coalesce(t.pending, false)
$function$
;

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
              else round(p_open * public.fx_rate_to_eur(p_currency, p_day) / nullif(public.fx_rate_to_eur(p_payback_currency, p_day), 0), 2) end;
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
           -- A small gap in another currency is most likely the exchange rate: ask, never decide. Small is
           -- 3% of all the shares this payback pays, because the rate moved the whole payment.
           'ask_paid_in_full', s.currency <> v_credit.currency and s.amount > 0
             and s.gap <> 0 and abs(s.gap) <= 0.03 * s.total)
           order by s.nr), '[]'::jsonb),
         coalesce(sum(s.amount), 0)
    into v_shares, v_placed
    from (
      -- The gap of a share: what stays open of it, or (below zero, on the last share paid) the money
      -- that is left over once every share is paid.
      select a.*, a.open_value - a.amount
                  - case when a.nr = max(a.nr) filter (where a.amount > 0) over ()
                         then v_credit.amount - sum(a.amount) over () else 0 end as gap,
             sum(a.open_value) filter (where a.amount > 0) over () as total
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
  v_keep boolean;
  v_rate numeric;
  v_left numeric;
  v_share record;
  v_currency text;
  v_open numeric;
  v_value numeric;
  v_paid numeric;
  v_extra numeric;
  v_sent numeric;
  v_total numeric := 0;
  v_gap numeric := 0;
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
  v_rate := public.fx_rate_to_eur(v_credit.currency, v_credit.booking_date);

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
    v_total := v_total + v_value;
    if v_share.paid_in_full then
      v_sent := v_share.amount + v_extra;
      v_extra := 0;
      if v_currency = v_credit.currency then
        raise exception 'Only a payment in another currency can be counted as paid in full';
      end if;
      v_gap := v_gap + abs(v_sent - v_value);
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
                   else least(round(v_sent * v_rate / public.fx_rate_to_eur(v_currency, v_credit.booking_date), 2), v_open) end;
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
  -- The same 3% of all the shares together as in preview_payback. The error also takes back what the loop wrote.
  if v_gap > 0.03 * v_total then
    raise exception 'The difference is too big to count as paid in full';
  end if;

  -- A type set by hand and a transfer are kept for undo; the rest goes back to the app.
  v_keep := coalesce(v_credit.flow_source = 'user' or v_credit.flow_type = 'transfer', false);
  -- flow_source 'user': rules and transfer matching leave the payment alone while it is a payback.
  -- The setting lets this function write both flow columns itself, past the triggers for user edits.
  perform set_config('alopex.broker_match', 'on', true);
  update public.transactions t set payback_contact = v_contact, flow_type = 'transfer', flow_source = 'user',
         payback_prior_flow = case when v_keep then v_credit.flow_type end,
         payback_prior_source = case when v_keep then v_credit.flow_source end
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

-- As in 20270213000000, except that a payment that was a transfer becomes that transfer again, set by the
-- same source as before.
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

-- As in 20270209000000, except that a payment already recorded as a payback is not marked as part of the
-- import. The mark hid its Undo, and undoing the import then changed what the payback counts as. It also
-- takes the payback lock now.
create or replace function public.import_splitwise(
  p_batch uuid, p_group text, p_from date, p_to date, p_shares jsonb, p_links jsonb
) returns jsonb
language plpgsql
set search_path = public
as $function$
declare
  uid uuid := auth.uid();
  n_shares int;
  n_links int;
  taken uuid[] := '{}';
  skipped text[] := '{}';
  r record;
  twin uuid;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if jsonb_array_length(p_shares) > 5000 or jsonb_array_length(p_links) > 5000 then
    raise exception 'Too many rows';
  end if;
  -- Same lock as record_payback, taken before any row, so a payback and an import never cross.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));

  -- A share the sync already has (the rule of splitwise_csv_match) would count twice. Each synced
  -- share hides one row of the file: two coffees on one day, one of them synced, leave one to import.
  for r in
    with p as (
      select * from jsonb_to_recordset(p_shares) as s(fingerprint text, booking_date date,
             description text, amount numeric, currency text)
    ), pairs as (
      select p.fingerprint, p.booking_date, a.id, a.splitwise_id, a.booking_date as twin_date,
             a.group_name = p_group as same_group,
             a.group_name = p_group and a.fingerprint = p.fingerprint as is_own
        from p
        join splitwise_expenses a
          on a.user_id = uid and a.splitwise_id is not null
         and a.booking_date between p.booking_date - 1 and p.booking_date + 1
         and lower(btrim(a.description)) = lower(btrim(p.description))
         and a.amount = p.amount and a.currency = p.currency
       -- Equal rows of a file differ only in the number at the end of the fingerprint (#1, #2). A
       -- synced share that is another of those rows, and is not in this import, is not this row.
       where not (a.group_name = p_group and a.fingerprint <> p.fingerprint
                  and a.fingerprint ~ '#\d+$' and p.fingerprint ~ '#\d+$'
                  and regexp_replace(a.fingerprint, '#\d+$', '') = regexp_replace(p.fingerprint, '#\d+$', '')
                  and a.fingerprint not in (select p2.fingerprint from p p2))
    ), candidates as (
      select fingerprint, booking_date,
             (array_agg(id) filter (where is_own))[1] as own,
             array_agg(id order by twin_date, same_group desc, splitwise_id) as twins
        from pairs
       group by fingerprint, booking_date
    )
    -- A row that is itself synced takes its own share. Then by date, so that days next to each
    -- other pair up as far as they can; of equal rows, the one already stored here is kept.
    select c.fingerprint, c.own, c.twins
      from candidates c
     order by c.own is null, c.booking_date,
              exists (select 1 from splitwise_expenses e
                       where e.user_id = uid and e.group_name = p_group
                         and e.fingerprint = c.fingerprint and e.splitwise_id is null),
              c.fingerprint
  loop
    twin := r.own;
    if twin is null then
      select t.id into twin from unnest(r.twins) with ordinality as t(id, n)
       where t.id <> all (taken) order by t.n limit 1;
    end if;
    if twin is not null then
      taken := taken || twin;
      skipped := skipped || r.fingerprint;
    end if;
  end loop;

  insert into splitwise_expenses (user_id, group_name, fingerprint, booking_date, description,
      category, amount, currency, batch_id, linked_account_uid, linked_entry_reference)
    select uid, p_group, s.fingerprint, s.booking_date, s.description, s.category, s.amount,
           s.currency, p_batch, s.linked_account_uid, s.linked_entry_reference
      from jsonb_to_recordset(p_shares) as s(fingerprint text, booking_date date, description text,
           category text, amount numeric, currency text, linked_account_uid uuid,
           linked_entry_reference text)
     where s.fingerprint <> all (skipped)
    on conflict (user_id, group_name, fingerprint) do update
      set booking_date = excluded.booking_date,
          category = coalesce(splitwise_expenses.category, excluded.category),
          amount = excluded.amount,
          currency = excluded.currency,
          batch_id = excluded.batch_id,
          linked_account_uid = excluded.linked_account_uid,
          linked_entry_reference = excluded.linked_entry_reference
      where splitwise_expenses.splitwise_id is null;
  get diagnostics n_shares = row_count;
  -- Fewer rows written than sent: a synced share holds one of the fingerprints and no longer looks
  -- like the row (a row that still does was skipped above). The review is out of date.
  if n_shares <> (select count(*) from jsonb_to_recordset(p_shares) as s(fingerprint text)
                   where s.fingerprint <> all (skipped)) then
    raise exception 'A Splitwise share changed since the review. Reload and try again.';
  end if;

  delete from splitwise_expenses
   where user_id = uid and group_name = p_group and booking_date between p_from and p_to
     and batch_id is distinct from p_batch and splitwise_id is null;

  update transactions t
     set personal_amount = case l.action when 'set_personal_amount' then l.personal_amount else t.personal_amount end,
         flow_type = case l.action when 'mark_transfer' then 'transfer' else t.flow_type end,
         import_batch_id = p_batch
    from jsonb_to_recordset(p_links) as l(account_uid uuid, entry_reference text, action text, personal_amount numeric)
   where t.user_id = uid and t.account_uid = l.account_uid and t.entry_reference = l.entry_reference
     and l.action in ('set_personal_amount', 'mark_transfer')
     and t.personal_amount is null and t.deleted_at is null
     and t.flow_type is distinct from 'transfer' and t.flow_type is distinct from 'refunded';
  get diagnostics n_links = row_count;
  if n_links <> jsonb_array_length(p_links) then
    raise exception 'A bank transaction changed since the review. Reload and try again.';
  end if;

  update transactions t set import_batch_id = p_batch
    from splitwise_expenses s
   where s.user_id = uid and s.batch_id = p_batch and s.linked_entry_reference is not null
     and t.user_id = uid and t.account_uid = s.linked_account_uid
     and t.entry_reference = s.linked_entry_reference
     -- A recorded payback keeps its own Undo: the import neither marks it nor takes it back later.
     and coalesce(t.payback_contact, '') = ''
     and t.import_batch_id is distinct from p_batch;

  return jsonb_build_object('shares', n_shares, 'links', n_links);
end;
$function$;

-- As in 20261213000000, except that a payment recorded as a payback stays one, and that it
-- takes the payback lock.
create or replace function public.undo_splitwise_import(p_batch uuid) returns jsonb
language plpgsql
set search_path = public
as $function$
declare
  uid uuid := auth.uid();
  n_shares int;
  n_links int;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  -- Same lock as record_payback, taken before any row, so a payback and an import never cross.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));
  update transactions t
     set personal_amount = null,
         -- A payback an older import marked stays what it is: only the mark goes.
         flow_type = case when flow_type = 'transfer' and coalesce(payback_contact, '') = '' then null else flow_type end,
         import_batch_id = null
   where t.user_id = uid and t.import_batch_id = p_batch
     and not exists (select 1 from splitwise_expenses s
                      where s.user_id = uid and s.splitwise_id is not null
                        and s.linked_account_uid = t.account_uid and s.linked_entry_reference = t.entry_reference)
     and not exists (select 1 from splitwise_review r
                      where r.user_id = uid and r.status = 'linked'
                        and r.linked_account_uid = t.account_uid and r.linked_entry_reference = t.entry_reference);
  get diagnostics n_links = row_count;
  delete from splitwise_expenses where user_id = uid and batch_id = p_batch and splitwise_id is null;
  get diagnostics n_shares = row_count;
  return jsonb_build_object('shares', n_shares, 'links', n_links);
end;
$function$;

-- Paybacks an older import marked: take the mark off, so their Undo works again. The payment stays
-- a payback. The Splitwise expense keeps its own link to the payment.
update public.transactions
   set import_batch_id = null
 where import_batch_id is not null and coalesce(payback_contact, '') <> '';
