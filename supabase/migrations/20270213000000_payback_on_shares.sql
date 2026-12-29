-- A payback (money a friend sends back) could only close whole bills, and only bills with one name on them.
-- On an 80 lunch split by four, the 20 from one person had nowhere to go.
--
-- preview_payback suggests which of that person's shares the money pays, apply_payback records what you
-- confirmed: a share closes in full or in part, and the payment counts as a transfer, never as income.
-- undo_payback takes back exactly what one payback paid. record_payback (the one-click version) keeps its
-- signature and now also pays one person's share on a payment with saved amounts. A payment with a
-- payback on it can't be deleted until the payback is undone. No existing row is changed here.
--
-- Roll back: supabase/rollbacks/20270213000000_payback_on_shares.down.sql
create index if not exists payback_uses_payback_idx on public.payback_uses (payback_account, payback_ref);

-- Pays (part of) one person's share with a payback: writes the use, and closes the payment once nobody
-- owes anything on it. The callers hold the per-user lock and have checked that every row is the user's.
create or replace function public.pay_share(
  p_user uuid, p_account uuid, p_ref text, p_person_key text, p_amount numeric,
  p_payback_account uuid, p_payback_ref text, p_payback_amount numeric, p_payback_currency text, p_amount_eur numeric
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  insert into public.payback_uses (user_id, kind, bill_account, bill_ref, person_key, amount,
                                   payback_account, payback_ref, payback_amount, payback_currency, amount_eur)
  values (p_user, 'share', p_account, p_ref, p_person_key, p_amount,
          p_payback_account, p_payback_ref, p_payback_amount, p_payback_currency, p_amount_eur);
  if public.all_shares_paid(p_account, p_ref) then
    update public.transactions t set owed_settled = true, settled_at = now()
     where t.user_id = p_user and t.account_uid = p_account and t.entry_reference = p_ref;
  end if;
end;
$$;
revoke execute on function public.pay_share(uuid, uuid, text, text, numeric, uuid, text, numeric, text, numeric)
  from public, anon, authenticated;

-- Remembers that this payer is this person, for their next payment. True when that is new.
create or replace function public.link_payer(p_user uuid, p_debtor text, p_creditor text, p_contact text)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_key text := public.payer_key(public.payer_name_of(p_debtor, p_creditor));
begin
  if v_key is null then return false; end if;
  insert into public.payer_links (user_id, payer_key, contact) values (p_user, v_key, p_contact)
  -- The contact it replaces is kept, so undo can put it back.
  on conflict (user_id, payer_key) do update
    set contact = excluded.contact, replaced_contact = payer_links.contact
  where payer_links.contact is distinct from excluded.contact;
  return found;
end;
$$;
revoke execute on function public.link_payer(uuid, text, text, text) from public, anon, authenticated;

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
  if not public.payback_eligible(v_credit) then raise exception 'Payment not found'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'account_uid', s.account_uid, 'entry_reference', s.entry_reference, 'person', s.person,
           'booking_date', s.booking_date, 'currency', s.currency, 'open', s.open, 'amount', s.amount)
           order by s.nr), '[]'::jsonb),
         coalesce(sum(s.amount), 0)
    into v_shares, v_placed
    from (
      -- One share of exactly this amount wins (the oldest such one). Otherwise oldest first, the last
      -- one in part.
      select o.*, case when min(o.nr) filter (where o.open = v_credit.amount) over () is null
                       then greatest(least(o.open, v_credit.amount - o.older), 0)
                       when o.nr = min(o.nr) filter (where o.open = v_credit.amount) over () then o.open
                       else 0 end as amount
        from (
          select p.account_uid, p.entry_reference, p.person, p.booking_date, p.currency, p.open,
                 row_number() over w as nr, sum(p.open) over w - p.open as older
            from public.person_shares p
            -- Money out only: a split refund that came in is money you owe them.
            join public.transactions t on t.user_id = p.user_id and t.account_uid = p.account_uid
             and t.entry_reference = p.entry_reference and t.credit_debit_indicator = 'DBIT'
           where p.user_id = uid and p.person_key = lower(v_contact) and p.open > 0
             and p.currency = v_credit.currency
          window w as (order by p.booking_date, p.entry_reference, p.account_uid)
        ) o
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
  if not public.payback_eligible(v_credit) then raise exception 'Payment not found'; end if;

  v_left := v_credit.amount;
  v_rate := coalesce(
    (select r.rate_to_eur from public.fx_rates r
      where r.currency = v_credit.currency and r.date <= v_credit.booking_date
      order by r.date desc limit 1),
    case when v_credit.currency = 'EUR' then 1::numeric end);

  for v_share in
    select x.account_uid, x.entry_reference, x.amount
      from jsonb_to_recordset(p_shares) as x(account_uid uuid, entry_reference text, amount numeric)
  loop
    if v_share.amount is null or v_share.amount <= 0 then raise exception 'Choose an amount'; end if;
    select t.currency into v_currency from public.transactions t
     where t.user_id = uid and t.account_uid = v_share.account_uid and t.entry_reference = v_share.entry_reference
       and t.credit_debit_indicator = 'DBIT' and t.deleted_at is null
     for update;
    if not found then raise exception 'Payment not found'; end if;
    if v_currency is distinct from v_credit.currency then
      raise exception 'This payment is in another currency than the payback';
    end if;

    select p.open into v_open from public.person_shares p
     where p.user_id = uid and p.account_uid = v_share.account_uid and p.entry_reference = v_share.entry_reference
       and p.person_key = lower(v_contact);
    if not found then raise exception 'This person does not owe anything on this payment'; end if;
    if v_open <= 0 then raise exception 'This share is already paid'; end if;
    if v_share.amount > v_open then raise exception 'That is more than is still open'; end if;
    if v_share.amount > v_left then raise exception 'The shares add up to more than this payment'; end if;

    -- A bill from before shares existed: save the equal parts it is read with, so one can be paid.
    insert into public.payment_shares (user_id, account_uid, entry_reference, person, amount, position)
    select uid, p.account_uid, p.entry_reference, p.person, p.owed, p.position
      from public.person_shares p
     where p.user_id = uid and p.account_uid = v_share.account_uid
       and p.entry_reference = v_share.entry_reference and p.owed > 0
    on conflict (account_uid, entry_reference, person_key) do nothing;

    perform public.pay_share(uid, v_share.account_uid, v_share.entry_reference, lower(v_contact), v_share.amount,
                             p_account, p_ref, v_share.amount, v_credit.currency, v_share.amount * v_rate);
    v_left := v_left - v_share.amount;
  end loop;

  update public.transactions t set payback_contact = v_contact, flow_type = 'transfer',
         -- A type set by hand is kept for undo; one the app chose goes back to the app.
         payback_prior_flow = case when v_credit.flow_source = 'user' then v_credit.flow_type end
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref;

  if coalesce(p_remember, true) then
    v_linked := public.link_payer(uid, v_credit.debtor_name, v_credit.creditor_name, v_contact);
  end if;
  return jsonb_build_object('not_placed', v_left, 'linked', v_linked);
end;
$$;
revoke execute on function public.apply_payback(uuid, text, text, jsonb, boolean) from public, anon;
grant execute on function public.apply_payback(uuid, text, text, jsonb, boolean) to authenticated;

-- Takes back everything one payback closed, and nothing else: its part of the shares, and the bills it
-- settled whole. A bill stays settled only when its saved shares are still paid without it. Returns how
-- many bills that touched. The callers hold the per-user lock.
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

  update public.transactions
     set payback_contact = null, payback_prior_flow = null,
         dismissed_link_contact = null, dismissed_link_replaced = null,
         flow_type = case when v_credit.payback_contact = '' then flow_type else v_credit.payback_prior_flow end
   where user_id = uid and account_uid = p_account and entry_reference = p_ref;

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

-- The one-click payback, as before (20270208000000), but on a payment with saved shares it now pays
-- that person's share instead of refusing. It writes the shares, so it runs with the owner's rights:
-- every statement is tied to the signed-in user.
create or replace function public.record_payback(
  p_account uuid,
  p_ref text,
  p_contact text,
  p_remember boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  v_contact text := trim(coalesce(p_contact, ''));
  v_credit public.transactions%rowtype;
  v_left numeric;
  v_settled_eur numeric := 0;
  v_rate numeric;
  v_linked boolean := false;
  v_settled text[] := '{}';
  v_bill record;
  v_credits numeric := 0;
  v_rows jsonb;
  v_dropped public.payer_links%rowtype;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if p_account is null or p_ref is null then raise exception 'Payment not found'; end if;
  -- '' means "not a payback"; a missing name is a client bug, never a silent dismissal.
  if p_contact is null then raise exception 'Contact required'; end if;
  if char_length(v_contact) > 100 then raise exception 'Contact name too long'; end if;
  -- One payback at a time per user: two confirmed at once would each count the same open bills and
  -- refunds. The second waits, then reads what the first wrote.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));

  select * into v_credit from public.transactions
   where user_id = uid and account_uid = p_account and entry_reference = p_ref
     and credit_debit_indicator = 'CRDT' and deleted_at is null
   for update;
  if not found then raise exception 'Payment not found'; end if;
  if v_credit.payback_contact is not null then raise exception 'Payment already checked'; end if;
  if not public.payback_eligible(v_credit) then raise exception 'Payment not found'; end if;

  if v_contact = '' then
    -- A payer you linked sent money that is not a payback: the link was a guess too far, drop it
    -- (their next payment is matched by name or amount again). The payment keeps it for undo.
    delete from public.payer_links
     where user_id = uid
       and payer_key = public.payer_key(public.payer_name_of(v_credit.debtor_name, v_credit.creditor_name))
    returning * into v_dropped;
    update public.transactions
       set payback_contact = '', dismissed_link_contact = v_dropped.contact,
           dismissed_link_replaced = v_dropped.replaced_contact
     where user_id = uid and account_uid = p_account and entry_reference = p_ref;
    return jsonb_build_object('settled', '[]'::jsonb, 'settled_eur', 0, 'left_eur', null, 'linked', false);
  end if;

  -- A flow you set by hand ('income') is kept for undo; one the app chose goes back to the app.
  update public.transactions set payback_contact = v_contact, flow_type = 'transfer',
         payback_prior_flow = case when v_credit.flow_source = 'user' then v_credit.flow_type end
   where user_id = uid and account_uid = p_account and entry_reference = p_ref;

  -- The payment in euros, as the dashboard counts it (no rate: nothing is settled).
  v_rate := coalesce(
    (select r.rate_to_eur from public.fx_rates r
      where r.currency = v_credit.currency and r.date <= v_credit.booking_date
      order by r.date desc limit 1),
    case when v_credit.currency = 'EUR' then 1::numeric end);
  v_left := round(v_credit.amount * v_rate, 2);

  -- What that person still owes, oldest first, as on the Who owes you page: their share of every bill
  -- with saved shares; the bills without saved shares that carry their name alone (one that names
  -- several people has one settled flag for everyone, so it is left alone); and split refunds that
  -- count against them.
  select coalesce(jsonb_agg(jsonb_build_object(
           'account_uid', r.account_uid, 'entry_reference', r.entry_reference, 'owed_eur', r.owed_eur,
           'open', r.open, 'currency', r.currency)
           order by r.booking_date, r.entry_reference), '[]'::jsonb)
    into v_rows
    from (
      select t.account_uid, t.entry_reference, t.booking_date,
             round(v.personal_signed_amount_eur - v.signed_amount_eur, 2) as owed_eur,
             null::numeric as open, t.currency
        from public.transactions t
        join public.v_transactions_eur v
          on v.account_uid = t.account_uid and v.entry_reference = t.entry_reference
       where t.user_id = uid and t.deleted_at is null
         and not t.owed_settled
         and t.personal_amount is not null and t.personal_amount >= 0
         and t.import_batch_id is null
         and coalesce(t.flow_type, '') not in ('refunded', 'transfer')
         -- Names as the page reads them: comma-separated, blanks dropped ("Carla," is Carla alone).
         and array(select lower(trim(n)) from unnest(string_to_array(t.owed_by, ',')) n where trim(n) <> '')
             = array[lower(v_contact)]
         and v.personal_signed_amount_eur - v.signed_amount_eur <> 0
         and not exists (select 1 from public.payment_shares s
                          where s.account_uid = t.account_uid and s.entry_reference = t.entry_reference)
      union all
      select p.account_uid, p.entry_reference, p.booking_date, round(p.open_eur, 2), p.open, p.currency
        from public.person_shares p
       where p.user_id = uid and p.person_key = lower(v_contact) and p.open > 0 and round(p.open_eur, 2) > 0
         and exists (select 1 from public.payment_shares s
                      where s.account_uid = p.account_uid and s.entry_reference = p.entry_reference)
    ) r;
  -- Refunds owed to them add to the money; bills settle oldest first, whole.
  select coalesce(sum(x.owed_eur), 0) into v_credits
    from jsonb_to_recordset(v_rows) as x(owed_eur numeric) where x.owed_eur < 0;
  v_left := v_left - v_credits;

  for v_bill in
    select x.account_uid, x.entry_reference, x.owed_eur, x.open, x.currency
      from jsonb_array_elements(v_rows) with ordinality as e(r, n),
           jsonb_to_record(e.r) as x(account_uid uuid, entry_reference text, owed_eur numeric,
                                    open numeric, currency text)
     where x.owed_eur > 0
     order by e.n
  loop
    exit when v_left is null or v_bill.owed_eur > v_left + 0.005;
    if v_bill.open is not null then
      -- Saved shares: only this person's share closes, the others still owe theirs.
      perform public.pay_share(uid, v_bill.account_uid, v_bill.entry_reference, lower(v_contact), v_bill.open,
                               p_account, p_ref,
                               case when v_bill.currency = v_credit.currency then v_bill.open
                                    else greatest(round(v_bill.owed_eur / v_rate, 2), 0.01) end,
                               v_credit.currency, v_bill.owed_eur);
    else
      update public.transactions
         set owed_settled = true, settled_at = now(),
             settled_by_account = p_account, settled_by_ref = p_ref
       where user_id = uid and account_uid = v_bill.account_uid and entry_reference = v_bill.entry_reference
         and not owed_settled;
      -- Settled by hand after this list was read: skip it.
      continue when not found;
    end if;
    v_left := v_left - v_bill.owed_eur;
    v_settled_eur := v_settled_eur + v_bill.owed_eur;
    v_settled := v_settled || v_bill.entry_reference;
  end loop;

  if v_credits < 0 then
    if v_settled_eur + v_credits >= -0.005 then
      -- The settled bills use the refunds in full: close them too (undo reopens them with the bills).
      update public.transactions t
         set owed_settled = true, settled_at = now(),
             settled_by_account = p_account, settled_by_ref = p_ref
        from jsonb_to_recordset(v_rows) as x(account_uid uuid, entry_reference text, owed_eur numeric)
       where x.owed_eur < 0 and t.user_id = uid and t.account_uid = x.account_uid
         and t.entry_reference = x.entry_reference and not t.owed_settled;
      v_settled_eur := v_settled_eur + v_credits;
    else
      -- They would use only part of a refund, which can't be settled in part: settle nothing.
      perform public.release_payback(uid, p_account, p_ref);
      v_left := v_left + v_credits + v_settled_eur;
      v_settled_eur := 0;
      v_settled := '{}';
    end if;
  end if;

  if coalesce(p_remember, true) then
    v_linked := public.link_payer(uid, v_credit.debtor_name, v_credit.creditor_name, v_contact);
  end if;

  return jsonb_build_object(
    'settled', to_jsonb(v_settled),
    'settled_eur', v_settled_eur,
    'left_eur', case when v_left is null then null else greatest(round(v_left, 2), 0) end,
    'linked', v_linked);
end;
$$;
revoke execute on function public.record_payback(uuid, text, text, boolean) from public, anon;
grant execute on function public.record_payback(uuid, text, text, boolean) to authenticated;

-- A payment with a payback on it can't be deleted: the money would lose the bill it paid. Undo the payback
-- first. Shares paid by hand don't count, and neither does a payback that is itself gone (its account was
-- removed, or it was deleted earlier): nothing would be left to undo. A payback deleted in the same request
-- still counts, so the order of the rows makes no difference.
create or replace function public.keep_paid_payment()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- Only people delete payments. The sync and the server's own jobs have no signed-in user.
  if auth.uid() is null then return new; end if;
  if exists (
    select 1
      from (select u.payback_account, u.payback_ref
              from public.payback_uses u
             where u.user_id = old.user_id and u.bill_account = old.account_uid
               and u.bill_ref = old.entry_reference and u.kind <> 'by_hand'
            union all
            select old.settled_by_account, old.settled_by_ref) used
      join public.transactions p
        on p.user_id = old.user_id and p.account_uid = used.payback_account
       and p.entry_reference = used.payback_ref
     where p.deleted_at is null or p.deleted_at = new.deleted_at
  ) then
    raise exception 'This payment has a payback on it. Undo the payback first.';
  end if;
  return new;
end;
$$;
revoke execute on function public.keep_paid_payment() from public, anon, authenticated;

drop trigger if exists transactions_keep_paid_payment on public.transactions;
create trigger transactions_keep_paid_payment
  before update of deleted_at on public.transactions
  for each row when (old.deleted_at is null and new.deleted_at is not null)
  execute function public.keep_paid_payment();

-- The same one-at-a-time lock the payback functions take, before any row is held: a payback being recorded
-- right now is finished before the check above looks.
drop trigger if exists transactions_delete_waits_for_payback on public.transactions;
create trigger transactions_delete_waits_for_payback
  before update of deleted_at on public.transactions
  for each statement execute function public.wait_for_payback();
