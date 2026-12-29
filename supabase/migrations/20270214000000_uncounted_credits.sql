-- Some banks send a credit with only a date and an amount. Alopex counted it as income, so a sale or
-- money moved from another own account made income too high.
--
-- A credit with no name, no text and no bank code is now "not counted yet" (flow_type 'uncounted'): out
-- of income, still in the account balance, until the user says what it is or a broker CSV proves it.
-- credit_answer keeps what the user chose. The flow follows from it, so undoing a CSV import brings the
-- answer back. Accounts filled in by hand are never asked about: the user wrote those payments.
--
-- Past credits are included, so past income totals go down until they are answered.
-- Roll back: supabase/rollbacks/20270214000000_uncounted_credits.down.sql

alter table public.transactions add column if not exists credit_answer text;
alter table public.investment_events add column if not exists sender text;

alter table public.transactions
  drop constraint if exists transactions_flow_type_check,
  drop constraint if exists transactions_flow_source_check,
  drop constraint if exists transactions_credit_answer_check,
  drop constraint if exists transactions_answer_source_check;
alter table public.transactions
  add constraint transactions_flow_type_check check (flow_type in ('spend', 'income', 'transfer', 'refunded', 'uncounted')),
  add constraint transactions_flow_source_check check (flow_source in ('user', 'legacy', 'rule', 'own_account', 'pair', 'bank', 'default', 'broker', 'answer')),
  add constraint transactions_credit_answer_check check (credit_answer in ('sold_investment', 'own_money', 'interest', 'salary', 'other_income')),
  add constraint transactions_answer_source_check check (flow_source is distinct from 'answer' or credit_answer is not null);

-- Who sent a deposit in the broker's CSV, compared in the browser: the user's own account, or somebody
-- else. Empty when the CSV does not say. The IBAN itself is never sent or stored.
alter table public.investment_events drop constraint if exists investment_events_sender_check;
alter table public.investment_events add constraint investment_events_sender_check check (sender in ('own', 'other'));

-- The one test for "the bank says nothing about this credit". The bank sync has no copy of it:
-- it reads this function and resting_flow as columns of transactions, through the API. Their
-- names, their one argument and the service_role grant are therefore part of what it relies on.
create or replace function public.is_unexplained_credit(t public.transactions)
returns boolean language sql stable set search_path = '' as $$
  select case
    when t.credit_debit_indicator is distinct from 'CRDT' or t.import_batch_id is not null then false
    when concat(t.creditor_name, t.debtor_name, t.remittance_info, t.bank_transaction_code,
                t.raw -> 'bank_transaction_code' ->> 'sub_code',
                t.raw -> 'bank_transaction_code' ->> 'description') ~ '\S' then false
    else not exists (select 1 from public.accounts a where a.uid = t.account_uid and a.manual)
  end
$$;

create or replace function public.credit_answer_flow(p_answer text)
returns text language sql immutable set search_path = '' as $$
  select case when p_answer in ('sold_investment', 'own_money') then 'transfer' when p_answer is not null then 'income' end
$$;

create or replace function public.credit_answer_category(p_answer text)
returns text language sql immutable set search_path = '' as $$
  select case public.credit_answer_flow(p_answer) when 'transfer' then 'Transfer' when 'income' then 'Income' end
$$;

-- What a payment counts as when nobody answered and no other row explains it. A category picked by hand
-- is an answer too.
create or replace function public.unanswered_flow(t public.transactions)
returns text language sql stable set search_path = '' as $$
  select case
    when t.credit_debit_indicator = 'DBIT' then 'spend'
    when not public.is_unexplained_credit(t) then 'income'
    when t.category_source = 'manual' and t.category is not null then case when t.category = 'Transfer' then 'transfer' else 'income' end
    else 'uncounted'
  end
$$;

-- Where a payment goes back to when a broker row or a transfer pair no longer explains it: the user's
-- answer first.
create or replace function public.resting_flow(t public.transactions)
returns text language sql stable set search_path = '' as $$
  select coalesce(public.credit_answer_flow(t.credit_answer), public.unanswered_flow(t))
$$;

revoke execute on function public.is_unexplained_credit(public.transactions), public.credit_answer_flow(text),
  public.credit_answer_category(text),
  public.unanswered_flow(public.transactions), public.resting_flow(public.transactions) from public, anon;
grant execute on function public.is_unexplained_credit(public.transactions), public.credit_answer_flow(text),
  public.credit_answer_category(text),
  public.unanswered_flow(public.transactions), public.resting_flow(public.transactions) to authenticated, service_role;

-- Only the flow of a payment not sorted yet changes: such a credit is not income while it waits.
create or replace view public.v_transactions_eur with (security_invoker = true) as
select t.user_id, t.entry_reference, t.account_uid, t.booking_date, t.category,
       coalesce(t.custom_name, t.broker_label, t.creditor_name) as creditor_name,
       t.currency, t.amount,
       case when t.credit_debit_indicator = 'DBIT' then -1 else 1 end::numeric * t.amount * fx.rate_to_eur as signed_amount_eur,
       t.transaction_type, t.credit_debit_indicator, t.created_at, t.worth_it,
       case when t.credit_debit_indicator = 'DBIT' then -1 else 1 end::numeric * coalesce(t.personal_amount, t.amount) * fx.rate_to_eur as personal_signed_amount_eur,
       coalesce(t.flow_type, public.resting_flow(t)) as flow_type,
       t.personal_amount, t.owed_by, t.owed_settled, t.settled_at, t.refund_of, t.note, t.tags,
       coalesce(t.custom_name, t.broker_label, t.debtor_name) as payer_name,
       t.creditor_name as bank_creditor_name, t.pending
  from public.transactions t
  left join lateral (
    select coalesce((select r.rate_to_eur from public.fx_rates r
                      where r.currency = t.currency and r.date <= t.booking_date order by r.date desc limit 1),
                    case when t.currency = 'EUR' then 1::numeric end) as rate_to_eur) fx on true
 where t.deleted_at is null;

-- For the web app: every credit the bank does not explain, what the user said and what the CSV says.
create or replace view public.v_unexplained_credits with (security_invoker = true) as
select t.user_id, t.account_uid, t.entry_reference, t.booking_date, t.currency, t.amount,
       v.signed_amount_eur as amount_eur, t.pending, s.state,
       s.state = 'waiting' and coalesce(t.booking_date, t.value_date, t.created_at::date) <= current_date - 4 as question_due,
       t.credit_answer, c.says as csv_says,
       s.state = 'csv' and t.credit_answer is not null and c.says is distinct from t.credit_answer as csv_corrected,
       case when t.flow_type = 'income' and t.flow_source in ('answer', 'user')
            then case t.credit_answer when 'salary' then 'regular' when 'other_income' then 'one_off' end end as income_kind,
       l.last_csv_date,
       coalesce(t.booking_date, t.value_date, t.created_at::date) > l.last_csv_date as after_last_csv
  from public.transactions t
  join public.v_transactions_eur v on v.account_uid = t.account_uid and v.entry_reference = t.entry_reference
  cross join lateral (
    select case
      -- An empty name means "not a payback": the question stays open.
      when t.payback_contact <> '' then 'payback'
      when v.flow_type = 'uncounted' then 'waiting'
      when t.flow_source = 'broker' then 'csv'
      when t.credit_answer is null then null
      when t.flow_source = 'user' then 'final'
      when t.flow_source is null or t.flow_source = 'answer' then 'answered'
    end as state) s
  left join lateral (
    select case when h.id is not null then 'sold_investment'
                when e.kind = 'deposit' and e.sender = 'own' then 'own_money'
                when e.kind = 'deposit' and e.sender = 'other' then 'other_income'
                else e.kind end as says
      from (select 1) one
      left join public.holding_trades h on h.user_id = t.user_id and t.broker_ref = 'trade:' || h.id
      left join public.investment_events e on e.user_id = t.user_id and t.broker_ref = 'event:' || e.id) c on true
  left join lateral (
    select greatest((select max(h.trade_date) from public.holding_trades h where h.user_id = t.user_id and h.source = b.source),
                    (select max(e.event_date) from public.investment_events e where e.user_id = t.user_id and e.source = b.source)) as last_csv_date
      from public.accounts a join public.broker_sources() b on b.bank_name = a.bank_name
     where a.uid = t.account_uid) l on true
 where t.credit_debit_indicator = 'CRDT' and s.state is not null
   and (t.credit_answer is not null or public.is_unexplained_credit(t));
revoke all on public.v_unexplained_credits from public, anon, authenticated, service_role;
grant select on public.v_unexplained_credits to authenticated, service_role;

-- Every broker CSV row that can explain a bank payment. proof: it may replace an answer (a trade,
-- dividend, interest, reward, tax, fee, or a deposit from the user's own account). asks: a deposit whose
-- sender the CSV does not give.
create or replace function public.broker_candidates(p_user uuid)
returns table (user_id uuid, source text, ref text, d date, amt numeric, flow text, cat text, label text, proof boolean, asks boolean)
language sql stable set search_path = '' as $$
  select h.user_id, h.source, 'trade:' || h.id, h.trade_date,
         round(case when h.side = 'buy' then -(h.shares * h.price_eur + h.fee_eur + h.tax_eur)
                    else h.shares * h.price_eur - h.fee_eur - h.tax_eur end, 2),
         'transfer', 'Transfer',
         (case when h.side = 'buy' then 'Buy ' else 'Sell ' end) || coalesce(ph.name, h.key),
         true, false
    from public.holding_trades h
    left join public.portfolio_holdings ph on ph.user_id = h.user_id and ph.isin = h.key
   where (p_user is null or h.user_id = p_user) and h.source in (select s.source from public.broker_sources() s)
  union all
  select e.user_id, e.source, 'event:' || e.id, e.event_date, round(e.amount_eur, 2),
         case when e.kind in ('dividend', 'interest', 'reward', 'tax_refund') then 'income'
              when e.kind in ('tax', 'fee') then 'spend'
              when e.kind = 'deposit' and e.sender = 'other' and e.amount_eur > 0 then 'income'
              else 'transfer' end,
         case when e.kind in ('dividend', 'interest', 'reward', 'tax_refund') then 'Income'
              when e.kind = 'tax' then 'Taxes' when e.kind = 'fee' then 'Others'
              when e.kind = 'deposit' and e.sender = 'other' and e.amount_eur > 0 then 'Income'
              else 'Transfer' end,
         case e.kind when 'dividend' then 'Dividend ' || coalesce(ph.name, e.key, '') when 'interest' then 'Interest'
           when 'reward' then case when e.raw_type ilike '%saveback%' then 'Saveback' else 'Reward' end
           when 'tax' then 'Tax' when 'tax_refund' then 'Tax refund' when 'fee' then 'Fee'
           when 'deposit' then 'Deposit' when 'withdrawal' then 'Withdrawal' else 'Shares moved' end,
         e.kind in ('dividend', 'interest', 'reward', 'tax', 'tax_refund', 'fee')
           or (e.kind = 'deposit' and e.sender is not distinct from 'own'),
         e.kind = 'deposit' and e.sender is null and e.amount_eur > 0
    from public.investment_events e
    left join public.portfolio_holdings ph on ph.user_id = e.user_id and ph.isin = e.key
   where (p_user is null or e.user_id = p_user) and e.source in (select s.source from public.broker_sources() s)
     and e.kind not in ('corporate_action', 'other') and e.amount_eur <> 0
$$;
revoke execute on function public.broker_candidates(uuid) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.match_broker_rows(p_user uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := coalesce(auth.role(), '');
  v_user uuid := p_user;
  v_cleared int := 0;
  v_matched int := 0;
  v_n int;
  v_unmatched int;
  v_tier int;
begin
  -- Signed in: only your own rows. Service role (post-sync) or the database itself: p_user, or everyone.
  if v_role = 'authenticated' then
    if p_user is not null and p_user is distinct from auth.uid() then
      raise exception 'You can only match your own rows';
    end if;
    v_user := auth.uid();
  elsif v_role not in ('service_role', '') then
    raise exception 'Sign in to match broker rows';
  end if;
  perform set_config('alopex.broker_match', 'on', true);

  -- 1. Rows whose broker row is gone (import undone): back to the user's answer, or to how the bank sent them.
  update public.transactions t
     set broker_ref = null,
         broker_label = null,
         flow_type = case when t.flow_source = 'broker' then public.resting_flow(t) else t.flow_type end,
         flow_source = case when t.flow_source = 'broker' then case when t.credit_answer is null then 'default' else 'answer' end else t.flow_source end,
         category = case when t.category_source = 'rule' then public.credit_answer_category(t.credit_answer) else t.category end,
         category_source = case when t.category_source = 'rule' and t.credit_answer is null then null else t.category_source end
   where t.broker_ref is not null
     and (v_user is null or t.user_id = v_user)
     and not exists (select 1 from public.holding_trades h where h.user_id = t.user_id and t.broker_ref = 'trade:' || h.id)
     and not exists (select 1 from public.investment_events e where e.user_id = t.user_id and t.broker_ref = 'event:' || e.id);
  get diagnostics v_cleared = row_count;

  -- 2. Link: same day first, then within 3 days. A row linked in a tier is out of the next one.
  for v_tier in 1..2 loop
    with bank as (
      select t.user_id, t.account_uid, t.entry_reference, t.booking_date as d, s.source,
             round(case when t.credit_debit_indicator = 'DBIT' then -abs(t.amount) else abs(t.amount) end, 2) as amt
        from public.transactions t
        join public.accounts a on a.uid = t.account_uid
        join public.broker_sources() s on s.bank_name = a.bank_name
       where (v_user is null or t.user_id = v_user)
         and t.deleted_at is null and t.broker_ref is null
         and t.currency = 'EUR' and t.booking_date is not null
         and t.flow_type is distinct from 'refunded'
         and coalesce(t.flow_source, 'default') in ('default', 'bank', 'pair', 'answer')
    ),
    free as (
      select c.* from public.broker_candidates(v_user) c
       where not exists (select 1 from public.transactions t where t.user_id = c.user_id and t.broker_ref = c.ref)
    ),
    pairs as (
      select b.account_uid, b.entry_reference, f.ref, trim(f.label) as label,
             count(*) over (partition by b.account_uid, b.entry_reference) as per_bank,
             count(*) over (partition by f.user_id, f.ref) as per_cand
        from bank b
        join free f on f.user_id = b.user_id and f.source = b.source
         and abs(f.amt - b.amt) <= 0.02
         and (case when v_tier = 1 then f.d = b.d else abs(f.d - b.d) <= 3 end)
    )
    update public.transactions t
       set broker_ref = p.ref, broker_label = p.label
      from pairs p
     where p.per_bank = 1 and p.per_cand = 1
       and t.account_uid = p.account_uid and t.entry_reference = p.entry_reference;
    get diagnostics v_n = row_count;
    v_matched := v_matched + v_n;
  end loop;

  -- 3. What each link means. Checked on every linked row, not only new ones: a later import can add who
  --    sent a deposit. A final answer ('user') is never here.
  --      transfer pair: stays a transfer, takes the CSV's category;
  --      proof: the CSV decides, also over an answer;
  --      no proof, answered (or a category picked by hand): stays as it is;
  --      no proof, a deposit without a sender, and the bank says nothing either: still not counted yet;
  --      no proof, anything else: the CSV fills it in.
  update public.transactions t
     set flow_type = n.flow,
         flow_source = n.source,
         category = case when t.category_source in ('manual', 'legacy') then t.category else n.cat end,
         category_source = case when t.category_source in ('manual', 'legacy') then t.category_source
                                when n.cat is not null then 'rule' end
    from (
      select x.account_uid, x.entry_reference, r.rule,
             case r.rule when 'csv' then c.flow when 'keep' then coalesce(x.flow_type, public.resting_flow(x)) else public.resting_flow(x) end as flow,
             case r.rule when 'csv' then 'broker' when 'keep' then coalesce(x.flow_source, 'default') when 'answer' then 'answer' else 'default' end as source,
             case r.rule when 'answer' then public.credit_answer_category(x.credit_answer) when 'ask' then null else c.cat end as cat
        from public.transactions x
        join public.broker_candidates(v_user) c on c.user_id = x.user_id and c.ref = x.broker_ref
        cross join lateral (
          select case
            when x.flow_source = 'pair' then 'keep'
            when c.proof then 'csv'
            when x.credit_answer is not null then 'answer'
            when x.category_source = 'manual' and x.category is not null and public.is_unexplained_credit(x) then 'keep'
            when c.asks and public.is_unexplained_credit(x) then 'ask'
            else 'csv'
          end as rule) r
       where (v_user is null or x.user_id = v_user)
         and x.deleted_at is null
         and x.flow_type is distinct from 'refunded'
         and coalesce(x.flow_source, 'default') in ('default', 'bank', 'pair', 'answer', 'broker')
    ) n
   where t.account_uid = n.account_uid and t.entry_reference = n.entry_reference
     and (t.flow_type is distinct from n.flow or t.flow_source is distinct from n.source
          -- A category Alopex set stays: the user may have renamed it since.
          or (n.cat is not null and coalesce(t.category_source, 'ai') = 'ai'));

  -- 4. What's left on broker accounts: shown as "N not matched yet".
  select count(*) into v_unmatched
    from public.transactions t
    join public.accounts a on a.uid = t.account_uid
   where a.bank_name in (select s.bank_name from public.broker_sources() s)
     and (v_user is null or t.user_id = v_user)
     and t.deleted_at is null and t.broker_ref is null
     and t.currency = 'EUR'
     and t.flow_type is distinct from 'refunded'
     and coalesce(t.flow_source, 'default') in ('default', 'bank', 'pair', 'answer');

  perform set_config('alopex.broker_match', 'off', true);
  return jsonb_build_object('matched', v_matched, 'cleared', v_cleared, 'unmatched', v_unmatched);
end $function$;

-- A flow the user sets by hand is theirs, and replaces an answer. Paybacks and imports set the flow too,
-- and give it back later: they leave the answer alone.
create or replace function public.flow_source_user()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.flow_type is distinct from old.flow_type or new.flow_source is distinct from old.flow_source then
    if new.flow_type = 'uncounted' and (tg_op = 'INSERT' or old.flow_type is distinct from 'uncounted') then
      raise exception 'Only Alopex marks a payment as not counted yet';
    end if;
    new.flow_source := case when new.flow_type is null then null else 'user' end;
  end if;
  if tg_op = 'UPDATE' and new.flow_type is not null and new.flow_type is distinct from old.flow_type
     and new.payback_contact is not distinct from old.payback_contact
     and new.import_batch_id is not distinct from old.import_batch_id then
    new.credit_answer := null;
  end if;
  return new;
end $$;

-- Picking a category for a credit that waits answers it.
create or replace function public.mark_manual_category()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.category_source := 'manual';
  if new.flow_type = 'uncounted' and new.category is not null then
    new.flow_type := case when new.category = 'Transfer' then 'transfer' else 'income' end;
    new.flow_source := case when new.category = 'Transfer' then 'user' else 'default' end;
  end if;
  return new;
end $$;

-- Same as before, plus credit_answer.
CREATE OR REPLACE FUNCTION public.restrict_transaction_updates()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user text[] := array[
    'category', 'category_source', 'transaction_type', 'transaction_type_source', 'worth_it',
    'worth_it_prompted_at', 'personal_amount', 'owed_by', 'owed_settled', 'settled_at', 'flow_type',
    'flow_source', 'deleted_at', 'import_batch_id', 'custom_name', 'note', 'tags', 'payback_contact',
    'settled_by_account', 'settled_by_ref', 'payback_prior_flow',
    'dismissed_link_contact', 'dismissed_link_replaced'];
  v_bank text[] := array[
    'amount', 'currency', 'credit_debit_indicator', 'creditor_name', 'booking_date', 'value_date'];
  v_free text[];
begin
  v_free := v_user || 'merchant_key'::text
    || case when exists (select 1 from public.accounts where uid = old.account_uid and manual)
         then v_bank else '{}'::text[] end;
  -- flow_source_user drops an answer the user's own choice replaces. Nothing else may touch it here:
  -- answers are written by answer_credits.
  if new.credit_answer is null and new.flow_type is distinct from old.flow_type then
    v_free := v_free || 'credit_answer'::text;
  end if;
  if (to_jsonb(new) - v_free) is distinct from (to_jsonb(old) - v_free)
     or (new.merchant_key is not null and new.merchant_key is distinct from old.merchant_key)
  then
    raise exception 'Bank-provided fields on transactions cannot be changed';
  end if;
  return new;
end;
$function$
;

-- A credit that waits can be somebody paying the user back.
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

-- The user's answer for one or several credits; null clears it. All of them or none. An answer covers only
-- these credits. A CSV may still correct it (flow_source 'answer'), once: put back after that, it is the
-- user's final word ('user').
create or replace function public.answer_credits(p_rows jsonb, p_answer text)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_want int;
  v_found int;
  v_ready int;
begin
  if v_uid is null then
    raise exception 'Sign in to answer';
  end if;
  if p_answer not in ('sold_investment', 'own_money', 'interest', 'salary', 'other_income') then
    raise exception 'Unknown answer';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'Pick between 1 and 500 payments';
  end if;
  if jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Pick between 1 and 500 payments';
  end if;

  -- The same lock as record_payback: a credit is a payback or answered, never both.
  perform pg_advisory_xact_lock(hashtextextended('record_payback:' || v_uid::text, 0));

  select count(*) into v_want
    from (select distinct r ->> 'account_uid', r ->> 'entry_reference' from jsonb_array_elements(p_rows) r) w;

  with locked as materialized (
    select t.*
      from public.transactions t
     where t.user_id = v_uid and t.credit_debit_indicator = 'CRDT' and t.deleted_at is null
       and (t.account_uid::text, t.entry_reference) in (
         select r ->> 'account_uid', r ->> 'entry_reference' from jsonb_array_elements(p_rows) r)
     order by t.account_uid, t.entry_reference
       for update
  )
  select count(*), count(*) filter (where coalesce(l.payback_contact, '') = '' and (
           l.flow_type = 'uncounted'
           or (l.flow_type is null and public.resting_flow(t) = 'uncounted')
           or (l.credit_answer is not null and coalesce(l.flow_source, 'answer') in ('answer', 'broker', 'user'))
           or (l.flow_source = 'broker' and public.is_unexplained_credit(t))))
    into v_found, v_ready
    from locked l
    join public.transactions t on t.account_uid = l.account_uid and t.entry_reference = l.entry_reference;
  if v_found <> v_want then
    raise exception 'Payment not found';
  end if;
  if v_ready <> v_want then
    raise exception 'This payment is not waiting for an answer';
  end if;

  perform set_config('alopex.broker_match', 'on', true);
  if p_answer is not null then
    update public.transactions t
       set credit_answer = p_answer,
           flow_type = public.credit_answer_flow(p_answer),
           flow_source = case when t.flow_source = 'broker' or (t.flow_source = 'user' and t.credit_answer is not null) then 'user' else 'answer' end,
           category = case when t.category_source in ('manual', 'legacy') and t.category is not null then t.category else public.credit_answer_category(p_answer) end,
           category_source = case when t.category_source in ('manual', 'legacy') and t.category is not null then t.category_source else 'rule' end
     where t.user_id = v_uid
       and (t.account_uid::text, t.entry_reference) in (
         select r ->> 'account_uid', r ->> 'entry_reference' from jsonb_array_elements(p_rows) r);
  else
    -- Where a CSV decides, only the answer goes.
    update public.transactions t
       set credit_answer = null,
           flow_type = case when t.flow_source = 'broker' then t.flow_type else public.unanswered_flow(t) end,
           flow_source = case when t.flow_source = 'broker' then 'broker' else 'default' end,
           category = case when t.flow_source is distinct from 'broker' and t.category_source = 'rule' then null else t.category end,
           category_source = case when t.flow_source is distinct from 'broker' and t.category_source = 'rule' then null else t.category_source end
     where t.user_id = v_uid
       and (t.account_uid::text, t.entry_reference) in (
         select r ->> 'account_uid', r ->> 'entry_reference' from jsonb_array_elements(p_rows) r);
  end if;
  perform set_config('alopex.broker_match', 'off', true);

  if p_answer is null then
    perform public.match_broker_rows(v_uid);
  end if;
  return v_want;
end $$;
revoke execute on function public.answer_credits(jsonb, text) from public, anon, service_role;
grant execute on function public.answer_credits(jsonb, text) to authenticated;

-- Confirming or rejecting a suggested transfer. Only the last update changed.
create or replace function public.resolve_transfer_pair(p_pair uuid, p_keep boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  -- A credit nobody explained has no direction to go back to: it returns to the user's answer, or waits
  -- again. The flag keeps the triggers from reading this as a flow or an answer set by hand.
  perform set_config('alopex.broker_match', 'on', true);
  update public.transactions t
     set flow_type = case
           when p_keep then 'transfer'
           when back.to_rest then public.resting_flow(t)
           when t.credit_debit_indicator = 'DBIT' then 'spend'
           else 'income'
         end,
         flow_source = case
           when p_keep or not back.to_rest then 'user'
           when t.credit_answer is not null then 'answer'
           else 'default'
         end
    from (
      select r.account_uid, r.entry_reference,
             r.credit_answer is not null or public.unanswered_flow(r) = 'uncounted' as to_rest
        from public.transactions r
       where r.user_id = v_pair.user_id
         and ((r.account_uid = v_pair.out_account_uid and r.entry_reference = v_pair.out_ref)
           or (r.account_uid = v_pair.in_account_uid and r.entry_reference = v_pair.in_ref))
    ) back
   where t.account_uid = back.account_uid
     and t.entry_reference = back.entry_reference
     and t.user_id = v_pair.user_id
     and t.flow_source in ('pair', 'bank')
     and (p_keep or t.flow_source = 'pair')
     and t.deleted_at is null;
  perform set_config('alopex.broker_match', 'off', true);
end;
$function$;


-- Past credits. Only rows Alopex counted as income by itself. The AI guessed their category from nothing,
-- so it goes too; a category the user picked means the credit is answered.
update public.transactions t
   set flow_type = 'uncounted',
       category = case when t.category_source in ('ai', 'rule') then null else t.category end,
       category_source = case when t.category_source in ('ai', 'rule') then null else t.category_source end
 where t.flow_type = 'income' and t.flow_source = 'default' and public.unanswered_flow(t) = 'uncounted';

-- Deposits a CSV filled in without saying who sent them are asked again.
do $$ begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  perform public.match_broker_rows(null);
  perform set_config('request.jwt.claims', '', true);
end $$;
