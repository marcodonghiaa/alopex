-- Rollback of 20270215000000_payback_by_hand: a payment marked as a transfer can no longer be a payback, a
-- payback must be in the currency of the bill, a Splitwise import marks a payback again, and a pending
-- payment can be a payback again.
-- Paybacks recorded meanwhile stay, and can still be undone. Undo then gives a transfer back as one the
-- user marked by hand, whoever marked it before. Marks taken off older paybacks do not come back.
--   supabase migration repair --status reverted 20270215000000 --linked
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
     and t.import_batch_id is distinct from p_batch;

  return jsonb_build_object('shares', n_shares, 'links', n_links);
end;
$function$;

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
  update transactions t
     set personal_amount = null,
         flow_type = case when flow_type = 'transfer' then null else flow_type end,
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
$function$
;

drop function public.can_be_payback(public.transactions);
drop function public.value_in_payback(numeric, text, text, date);
alter table public.transactions drop column payback_prior_source;
