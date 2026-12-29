-- A split payment stored only "my part" and a list of names. Everyone owed an equal part, and the bill
-- was either fully open or fully settled: when one of three people paid, nothing could be written down.
--
-- payment_shares stores what each named person owes on a payment, payback_uses what closed it.
-- person_shares reads owed, paid and open per person, also for payments split before this (equal parts,
-- worked out when read; no row of theirs is changed here). save_split saves the amounts, settle_share
-- closes one person's share by hand, in full or in part, and settle_splits ("Settle all") now closes
-- and reopens the shares too.
--
-- Roll back: supabase/rollbacks/20270212000000_payment_shares.down.sql
create table if not exists public.payment_shares (
  user_id uuid not null references auth.users (id) on delete cascade,
  account_uid uuid not null,
  entry_reference text not null,
  person_key text not null generated always as (lower(btrim(person))) stored,
  person text not null,
  amount numeric not null check (amount > 0),
  position integer not null,
  primary key (account_uid, entry_reference, person_key),
  foreign key (account_uid, entry_reference)
    references public.transactions (account_uid, entry_reference) on delete cascade
);
alter table public.payment_shares enable row level security;
drop policy if exists "Users read own payment shares" on public.payment_shares;
create policy "Users read own payment shares" on public.payment_shares
  for select to authenticated using ((select auth.uid()) = user_id);
revoke all on public.payment_shares from public, anon, authenticated;
grant select on public.payment_shares to authenticated;
grant select, insert, update, delete on public.payment_shares to service_role;
create index if not exists payment_shares_user_id_idx on public.payment_shares (user_id);

-- One row for each time money closed (part of) a share. Paid = the sum of a share's rows, so undoing a
-- payback removes only its own rows. No foreign key to the payback: when its bank account is removed,
-- the share stays paid. Only 'by_hand' is written here; the other kinds come with the payback functions.
create table if not exists public.payback_uses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('share', 'by_hand', 'gap_ignored', 'extra', 'splitwise', 'dismissed')),
  bill_account uuid,
  bill_ref text,
  person_key text,
  amount numeric check (amount > 0),
  payback_account uuid,
  payback_ref text,
  payback_amount numeric check (payback_amount > 0),
  payback_currency text,
  amount_eur numeric check (amount_eur > 0),
  created_at timestamptz not null default now(),
  foreign key (bill_account, bill_ref)
    references public.transactions (account_uid, entry_reference) on delete cascade,
  check (kind in ('splitwise', 'dismissed')
         or (bill_account is not null and bill_ref is not null and person_key is not null and amount is not null)),
  check (kind = 'by_hand' or (payback_account is not null and payback_ref is not null))
);
create index if not exists payback_uses_bill_idx on public.payback_uses (bill_account, bill_ref);
alter table public.payback_uses enable row level security;
drop policy if exists "Users read own payback uses" on public.payback_uses;
create policy "Users read own payback uses" on public.payback_uses
  for select to authenticated using ((select auth.uid()) = user_id);
revoke all on public.payback_uses from public, anon, authenticated;
grant select on public.payback_uses to authenticated;
grant select, insert, update, delete on public.payback_uses to service_role;
create index if not exists payback_uses_user_id_idx on public.payback_uses (user_id);

-- The same limit per user as on the other tables (20270126000000_user_row_caps).
drop trigger if exists user_row_cap on public.payment_shares;
create trigger user_row_cap after insert on public.payment_shares referencing new table as new_rows
  for each statement execute function public.enforce_user_row_cap(200000);
drop trigger if exists user_row_cap on public.payback_uses;
create trigger user_row_cap after insert on public.payback_uses referencing new table as new_rows
  for each statement execute function public.enforce_user_row_cap(200000);

-- Who owes what on every payment that counts as split. A payment saved before this has no
-- payment_shares rows: its names owe equal parts, to the cent, the first names taking the cents left
-- over, and it is paid in full or not at all. The euro amounts are negative on money that came in (a
-- split refund): there you owe them.
create or replace view public.person_shares with (security_invoker = true) as
  with bills as (
    select t.user_id, t.account_uid, t.entry_reference, t.booking_date, t.currency, t.owed_by, t.owed_settled,
           t.amount - t.personal_amount as owed,
           -v.signed_amount_eur / t.amount as eur_per_unit
      from public.transactions t
      join public.v_transactions_eur v using (account_uid, entry_reference)
     where t.personal_amount >= 0 and t.personal_amount < t.amount
       and t.import_batch_id is null and v.flow_type not in ('refunded', 'transfer')
  ), people as (
    select b.*, s.person_key, s.person, s.position, s.amount as share,
           coalesce((select sum(u.amount) from public.payback_uses u
                      where u.bill_account = s.account_uid and u.bill_ref = s.entry_reference
                        and u.person_key = s.person_key), 0) as paid
      from bills b
      join public.payment_shares s using (account_uid, entry_reference)
    union all
    select b.*, lower(e.person), (array_agg(e.person order by e.nr))[1], min(e.nr)::integer, sum(e.share),
           case when b.owed_settled then sum(e.share) else 0 end
      from bills b
     cross join lateral (
       select n.person, n.nr,
              trunc(b.owed / n.names, 2)
                + case when n.nr <= trunc(mod(b.owed, 0.01 * n.names) * 100) then 0.01 else 0 end
                + case when n.nr = 1 then mod(b.owed, 0.01) else 0 end as share
         from (select x.person, row_number() over (order by x.ord) as nr, count(*) over () as names
                 from (select btrim(p) as person, ord
                         from unnest(string_to_array(b.owed_by, ',')) with ordinality u (p, ord)
                        where btrim(p) <> ''
                       union all
                       select 'Not assigned', 0 where btrim(coalesce(b.owed_by, ''), ' ,') = '') x) n
     ) e
     where not exists (select 1 from public.payment_shares s
                        where s.account_uid = b.account_uid and s.entry_reference = b.entry_reference)
     group by b.user_id, b.account_uid, b.entry_reference, b.booking_date, b.currency, b.owed_by, b.owed_settled,
              b.owed, b.eur_per_unit, lower(e.person)
  )
  select user_id, account_uid, entry_reference, person_key, person, position, booking_date, currency,
         share as owed, paid, share - paid as open,
         share * eur_per_unit as owed_eur, paid * eur_per_unit as paid_eur, (share - paid) * eur_per_unit as open_eur
    from people;
revoke all on public.person_shares from public, anon, authenticated;
grant select on public.person_shares to authenticated;

-- True when nobody owes anything any more on a payment with saved shares.
create or replace function public.all_shares_paid(p_account uuid, p_ref text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not exists (
    select 1 from public.payment_shares s
     where s.account_uid = p_account and s.entry_reference = p_ref
       and s.amount > coalesce((select sum(u.amount) from public.payback_uses u
                                 where u.bill_account = s.account_uid and u.bill_ref = s.entry_reference
                                   and u.person_key = s.person_key), 0));
$$;
revoke execute on function public.all_shares_paid(uuid, text) from public, anon, authenticated;

create or replace function public.save_split(p_account uuid, p_ref text, p_mine numeric, p_shares jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  bill public.transactions%rowtype;
  settled boolean;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if p_shares is null or jsonb_typeof(p_shares) <> 'array' or jsonb_array_length(p_shares) = 0
     or exists (select 1 from jsonb_array_elements(p_shares) s where coalesce(btrim(s ->> 'person'), '') = '') then
    raise exception 'Every share needs a name';
  end if;
  if jsonb_array_length(p_shares) > 100 then raise exception 'Too many people on one payment'; end if;
  if exists (select 1 from jsonb_array_elements(p_shares) s where char_length(btrim(s ->> 'person')) > 100) then
    raise exception 'A name can have up to 100 characters';
  end if;
  -- owed_by keeps the names as one comma-separated text.
  if exists (select 1 from jsonb_array_elements(p_shares) s where s ->> 'person' like '%,%') then
    raise exception 'A name cannot contain a comma';
  end if;
  if (select count(distinct lower(btrim(s ->> 'person'))) from jsonb_array_elements(p_shares) s) <> jsonb_array_length(p_shares) then
    raise exception 'Each person can be on a payment only once';
  end if;
  if exists (select 1 from jsonb_array_elements(p_shares) s where coalesce((s ->> 'amount')::numeric, 0) <= 0) then
    raise exception 'Every share must be more than zero';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));
  select * into bill from public.transactions t
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref and t.deleted_at is null
     for update;
  if not found then raise exception 'Payment not found'; end if;
  if bill.import_batch_id is not null then
    raise exception 'This split comes from Splitwise. Change it there and import again.';
  end if;
  if p_mine is null or p_mine < 0
     or p_mine + (select sum((s ->> 'amount')::numeric) from jsonb_array_elements(p_shares) s) <> bill.amount then
    raise exception 'Your part and the shares do not add up to the payment';
  end if;
  if bill.owed_settled and not exists (
    select 1 from public.payment_shares s where s.account_uid = p_account and s.entry_reference = p_ref) then
    raise exception 'Reopen this split first';
  end if;
  if exists (
    select 1
      from (select u.person_key, sum(u.amount) as paid from public.payback_uses u
             where u.bill_account = p_account and u.bill_ref = p_ref group by u.person_key) p
      left join jsonb_array_elements(p_shares) x on lower(btrim(x ->> 'person')) = p.person_key
     where p.paid > coalesce((x ->> 'amount')::numeric, 0)) then
    raise exception 'A share cannot be less than what was already paid';
  end if;

  delete from public.payment_shares s
   where s.account_uid = p_account and s.entry_reference = p_ref
     and s.person_key not in (select lower(btrim(x ->> 'person')) from jsonb_array_elements(p_shares) x);
  insert into public.payment_shares (user_id, account_uid, entry_reference, person, amount, position)
  select uid, p_account, p_ref, btrim(s.value ->> 'person'), (s.value ->> 'amount')::numeric, s.ordinality
    from jsonb_array_elements(p_shares) with ordinality s
  on conflict (account_uid, entry_reference, person_key)
    do update set person = excluded.person, amount = excluded.amount, position = excluded.position;
  settled := public.all_shares_paid(p_account, p_ref);
  update public.transactions t
     set personal_amount = p_mine,
         owed_settled = settled,
         settled_at = case when settled then coalesce(t.settled_at, now()) end,
         owed_by = (select string_agg(s.person, ', ' order by s.position) from public.payment_shares s
                     where s.account_uid = p_account and s.entry_reference = p_ref)
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref;
end;
$$;
revoke execute on function public.save_split(uuid, text, numeric, jsonb) from public, anon;
grant execute on function public.save_split(uuid, text, numeric, jsonb) to authenticated;

-- Marks one person's share as paid by hand, in full (no amount) or in part.
create or replace function public.settle_share(p_account uuid, p_ref text, p_person text, p_amount numeric default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  bill public.transactions%rowtype;
  still_open numeric;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  if p_amount <= 0 then raise exception 'The amount must be more than zero'; end if;

  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || uid::text, 0));
  select * into bill from public.transactions t
   where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref and t.deleted_at is null
     for update;
  if not found then raise exception 'Payment not found'; end if;
  if bill.import_batch_id is not null then
    raise exception 'This split comes from Splitwise. Change it there and import again.';
  end if;
  if btrim(coalesce(bill.owed_by, ''), ' ,') = '' then raise exception 'Name who owes this split first'; end if;
  if bill.owed_settled and not exists (
    select 1 from public.payment_shares s where s.account_uid = p_account and s.entry_reference = p_ref) then
    raise exception 'Reopen this split first';
  end if;
  select p.open into still_open from public.person_shares p
   where p.user_id = uid and p.account_uid = p_account and p.entry_reference = p_ref
     and p.person_key = lower(btrim(p_person));
  if not found then raise exception 'This person does not owe anything on this payment'; end if;
  if still_open <= 0 then raise exception 'This share is already paid'; end if;
  if p_amount > still_open then raise exception 'That is more than is still open'; end if;

  -- A payment saved before shares existed: write down the equal parts it had until now.
  insert into public.payment_shares (user_id, account_uid, entry_reference, person, amount, position)
  select uid, p_account, p_ref, p.person, p.owed, p.position from public.person_shares p
   where p.user_id = uid and p.account_uid = p_account and p.entry_reference = p_ref
     and p.owed > 0
  on conflict (account_uid, entry_reference, person_key) do nothing;
  insert into public.payback_uses (user_id, kind, bill_account, bill_ref, person_key, amount)
  values (uid, 'by_hand', p_account, p_ref, lower(btrim(p_person)), coalesce(p_amount, still_open));
  if public.all_shares_paid(p_account, p_ref) then
    update public.transactions t set owed_settled = true, settled_at = now()
     where t.user_id = uid and t.account_uid = p_account and t.entry_reference = p_ref;
  end if;
end;
$$;
revoke execute on function public.settle_share(uuid, text, text, numeric) from public, anon;
grant execute on function public.settle_share(uuid, text, text, numeric) to authenticated;

-- The website, the bank sync and the Splitwise import still change the payment itself. This keeps the
-- payment and its saved shares telling the same story:
--   * a person changes the split or the amount: refused once something was paid, otherwise the saved
--     shares go and the names owe equal parts again;
--   * the bank sync changes the amount: never refused. The shares stay and "my part" takes the change;
--   * a Splitwise import decides while the payment is linked to it. Undoing it brings the shares back;
--   * settled can only be what the shares say.
-- save_split writes the shares first and the payment second, so its own update already agrees.
create or replace function public.keep_shares_true()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  total numeric;
  keys text[];
  keep boolean := auth.uid() is null or old.import_batch_id is not null;
  settled boolean;
begin
  if new.import_batch_id is not null then return new; end if;
  select sum(s.amount), array_agg(s.person_key order by s.person_key) into total, keys
    from public.payment_shares s
   where s.account_uid = old.account_uid and s.entry_reference = old.entry_reference;
  if total is null then return new; end if;

  if (new.amount, new.personal_amount, new.owed_by, new.import_batch_id)
       is distinct from (old.amount, old.personal_amount, old.owed_by, old.import_batch_id)
     and ((new.personal_amount + total = new.amount) is not true
          or keys is distinct from (
            select array_agg(n.name order by n.name)
              from (select distinct lower(btrim(p)) collate "default" as name
                      from unnest(string_to_array(new.owed_by, ',')) p where btrim(p) <> '') n)) then
    if keep then
      new.personal_amount := greatest(0, new.amount - total);
      new.owed_by := (select string_agg(s.person, ', ' order by s.position) from public.payment_shares s
                       where s.account_uid = old.account_uid and s.entry_reference = old.entry_reference);
    elsif exists (select 1 from public.payback_uses u
                   where u.bill_account = old.account_uid and u.bill_ref = old.entry_reference) then
      raise exception 'Part of this split was already paid. Undo that first, then change it.';
    else
      delete from public.payment_shares s
       where s.account_uid = old.account_uid and s.entry_reference = old.entry_reference;
      return new;
    end if;
  end if;

  settled := public.all_shares_paid(old.account_uid, old.entry_reference);
  if new.owed_settled is distinct from settled then
    if not keep then raise exception 'Settle this split share by share'; end if;
    new.owed_settled := settled;
    new.settled_at := case when settled then coalesce(new.settled_at, now()) end;
  end if;
  return new;
end;
$$;
revoke execute on function public.keep_shares_true() from public, anon, authenticated;
drop trigger if exists transactions_keep_shares_true on public.transactions;
create trigger transactions_keep_shares_true
  before update on public.transactions
  for each row
  when (old.amount is distinct from new.amount or old.personal_amount is distinct from new.personal_amount
        or old.owed_by is distinct from new.owed_by or old.owed_settled is distinct from new.owed_settled
        or old.import_batch_id is distinct from new.import_batch_id)
  execute function public.keep_shares_true();

-- The same one-at-a-time lock the payback functions take, before any row is held.
drop trigger if exists transactions_split_waits_for_payback on public.transactions;
create trigger transactions_split_waits_for_payback
  before update of amount, personal_amount, owed_by on public.transactions
  for each statement execute function public.wait_for_payback();

-- "Settle all" (20270210000000) only set the flag on the payment. On a payment with saved shares it now
-- also closes what each person still owes, by hand. Opening again removes only what was closed by hand:
-- what a payback paid stays paid, and a bill that paybacks paid in full stays settled. Payments without
-- saved shares, and those linked to Splitwise, work as before. It writes the shares, so it runs with the
-- owner's rights: every statement is tied to the signed-in user.
create or replace function public.settle_splits(p_rows jsonb, p_settled boolean)
returns void
language plpgsql
security definer
set search_path = ''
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

  -- The shares first: keep_shares_true then finds the payment and its shares in agreement.
  if p_settled then
    insert into public.payback_uses (user_id, kind, bill_account, bill_ref, person_key, amount)
    select uid, 'by_hand', s.account_uid, s.entry_reference, s.person_key, s.amount - coalesce(p.paid, 0)
      from (select distinct x.account_uid, x.entry_reference
              from jsonb_to_recordset(p_rows) as x(account_uid uuid, entry_reference text)) d
      join public.transactions t using (account_uid, entry_reference)
      join public.payment_shares s using (account_uid, entry_reference)
      left join lateral (select sum(u.amount) as paid from public.payback_uses u
                          where u.bill_account = s.account_uid and u.bill_ref = s.entry_reference
                            and u.person_key = s.person_key) p on true
     where t.user_id = uid and t.import_batch_id is null and not t.owed_settled and t.deleted_at is null
       and s.amount > coalesce(p.paid, 0);
  else
    delete from public.payback_uses u
     using jsonb_to_recordset(p_rows) as x(account_uid uuid, entry_reference text), public.transactions t
     where u.user_id = uid and u.kind = 'by_hand'
       and u.bill_account = x.account_uid and u.bill_ref = x.entry_reference
       and t.user_id = uid and t.account_uid = x.account_uid and t.entry_reference = x.entry_reference
       and t.import_batch_id is null;
  end if;

  -- Changed by hand: no longer the work of a payment, so undoing that payment leaves these rows alone.
  update public.transactions t
     set owed_settled = d.settled,
         settled_at = case when p_settled then now() when d.settled then t.settled_at end,
         settled_by_account = null, settled_by_ref = null
    from (select r.account_uid, r.entry_reference,
                 p_settled or (exists (select 1 from public.payment_shares s join public.transactions b using (account_uid, entry_reference)
                                        where s.account_uid = r.account_uid and s.entry_reference = r.entry_reference
                                          and b.import_batch_id is null)
                               and public.all_shares_paid(r.account_uid, r.entry_reference)) as settled
            from (select distinct x.account_uid, x.entry_reference
                    from jsonb_to_recordset(p_rows) as x(account_uid uuid, entry_reference text)) r) d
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
