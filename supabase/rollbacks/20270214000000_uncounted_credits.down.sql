-- Rollback of 20270214000000_uncounted_credits: removes "Not counted yet". Waiting credits count as income
-- again. What the user answered is lost, only its effect stays: the payment keeps counting the way the
-- answer said, as a choice of the user. Who sent a deposit in an imported file is lost too.
-- Put the older Edge Functions back first: the newer ones read a column this removes.
--   supabase migration repair --status reverted 20270214000000 --linked
create or replace view public.v_transactions_eur with (security_invoker = true) as
 SELECT t.user_id,
    t.entry_reference,
    t.account_uid,
    t.booking_date,
    t.category,
    COALESCE(t.custom_name, t.broker_label, t.creditor_name) AS creditor_name,
    t.currency,
    t.amount,
    (((
        CASE
            WHEN (t.credit_debit_indicator = 'DBIT'::text) THEN '-1'::integer
            ELSE 1
        END)::numeric * t.amount) * fx.rate_to_eur) AS signed_amount_eur,
    t.transaction_type,
    t.credit_debit_indicator,
    t.created_at,
    t.worth_it,
    (((
        CASE
            WHEN (t.credit_debit_indicator = 'DBIT'::text) THEN '-1'::integer
            ELSE 1
        END)::numeric * COALESCE(t.personal_amount, t.amount)) * fx.rate_to_eur) AS personal_signed_amount_eur,
    COALESCE(t.flow_type,
        CASE
            WHEN (t.credit_debit_indicator = 'DBIT'::text) THEN 'spend'::text
            ELSE 'income'::text
        END) AS flow_type,
    t.personal_amount,
    t.owed_by,
    t.owed_settled,
    t.settled_at,
    t.refund_of,
    t.note,
    t.tags,
    COALESCE(t.custom_name, t.broker_label, t.debtor_name) AS payer_name,
    t.creditor_name AS bank_creditor_name,
    t.pending
   FROM (transactions t
     LEFT JOIN LATERAL ( SELECT COALESCE(( SELECT fx_rates.rate_to_eur
                   FROM fx_rates
                  WHERE ((fx_rates.currency = t.currency) AND (fx_rates.date <= t.booking_date))
                  ORDER BY fx_rates.date DESC
                 LIMIT 1),
                CASE
                    WHEN (t.currency = 'EUR'::text) THEN (1)::numeric
                    ELSE NULL::numeric
                END) AS rate_to_eur) fx ON (true))
  WHERE (t.deleted_at IS NULL);

drop view if exists public.v_unexplained_credits;
drop function if exists public.answer_credits(jsonb, text);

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

  -- 1. Rows whose broker row is gone (import undone): back to how the bank sent them.
  update public.transactions t
     set broker_ref = null,
         broker_label = null,
         flow_type = case when t.flow_source = 'broker'
                          then case when t.credit_debit_indicator = 'DBIT' then 'spend' else 'income' end
                          else t.flow_type end,
         flow_source = case when t.flow_source = 'broker' then 'default' else t.flow_source end,
         category = case when t.category_source = 'rule' then null else t.category end,
         category_source = case when t.category_source = 'rule' then null else t.category_source end
   where t.broker_ref is not null
     and (v_user is null or t.user_id = v_user)
     and not exists (select 1 from public.holding_trades h
                      where h.user_id = t.user_id and t.broker_ref = 'trade:' || h.id)
     and not exists (select 1 from public.investment_events e
                      where e.user_id = t.user_id and t.broker_ref = 'event:' || e.id);
  get diagnostics v_cleared = row_count;

  -- 2. Match: same day first, then within 3 days. A row matched in a tier is out of the next one.
  for v_tier in 1..2 loop
    with sources as (select * from public.broker_sources()),
    bank as (
      select t.user_id, t.account_uid, t.entry_reference, t.booking_date as d, s.source,
             round(case when t.credit_debit_indicator = 'DBIT' then -abs(t.amount) else abs(t.amount) end, 2) as amt
        from public.transactions t
        join public.accounts a on a.uid = t.account_uid
        join sources s on s.bank_name = a.bank_name
       where (v_user is null or t.user_id = v_user)
         and t.deleted_at is null
         and t.broker_ref is null
         and t.currency = 'EUR'
         and t.booking_date is not null
         and t.flow_type is distinct from 'refunded'
         and coalesce(t.flow_source, 'default') in ('default', 'bank', 'pair')
    ),
    cands as (
      select h.user_id, h.source, 'trade:' || h.id as ref, h.trade_date as d,
             round(case when h.side = 'buy' then -(h.shares * h.price_eur + h.fee_eur + h.tax_eur)
                        else h.shares * h.price_eur - h.fee_eur - h.tax_eur end, 2) as amt,
             'transfer' as flow, 'Transfer' as cat,
             (case when h.side = 'buy' then 'Buy ' else 'Sell ' end) || coalesce(ph.name, h.key) as label
        from public.holding_trades h
        left join public.portfolio_holdings ph on ph.user_id = h.user_id and ph.isin = h.key
       where (v_user is null or h.user_id = v_user)
         and h.source in (select source from sources)
      union all
      select e.user_id, e.source, 'event:' || e.id, e.event_date, round(e.amount_eur, 2),
             case when e.kind in ('dividend', 'interest', 'reward', 'tax_refund') then 'income'
                  when e.kind in ('tax', 'fee') then 'spend'
                  else 'transfer' end,
             case when e.kind in ('dividend', 'interest', 'reward', 'tax_refund') then 'Income'
                  when e.kind = 'tax' then 'Taxes'
                  when e.kind = 'fee' then 'Others'
                  else 'Transfer' end,
             case e.kind
               when 'dividend' then 'Dividend ' || coalesce(ph.name, e.key, '')
               when 'interest' then 'Interest'
               when 'reward' then case when e.raw_type ilike '%saveback%' then 'Saveback' else 'Reward' end
               when 'tax' then 'Tax'
               when 'tax_refund' then 'Tax refund'
               when 'fee' then 'Fee'
               when 'deposit' then 'Deposit'
               when 'withdrawal' then 'Withdrawal'
               else 'Shares moved' end
        from public.investment_events e
        left join public.portfolio_holdings ph on ph.user_id = e.user_id and ph.isin = e.key
       where (v_user is null or e.user_id = v_user)
         and e.source in (select source from sources)
         and e.kind not in ('corporate_action', 'other')
         and e.amount_eur <> 0
    ),
    free as (
      select c.* from cands c
       where not exists (select 1 from public.transactions t
                          where t.user_id = c.user_id and t.broker_ref = c.ref)
    ),
    pairs as (
      select b.user_id, b.account_uid, b.entry_reference, f.ref, f.flow, f.cat, trim(f.label) as label,
             count(*) over (partition by b.account_uid, b.entry_reference) as per_bank,
             count(*) over (partition by f.user_id, f.ref) as per_cand
        from bank b
        join free f on f.user_id = b.user_id and f.source = b.source
                   and abs(f.amt - b.amt) <= 0.02
                   and (case when v_tier = 1 then f.d = b.d else abs(f.d - b.d) <= 3 end)
    )
    update public.transactions t
       set broker_ref = p.ref,
           broker_label = p.label,
           flow_type = case when coalesce(t.flow_source, 'default') in ('default', 'bank') then p.flow else t.flow_type end,
           flow_source = case when coalesce(t.flow_source, 'default') in ('default', 'bank') then 'broker' else t.flow_source end,
           category = case when t.category_source in ('manual', 'legacy') then t.category else p.cat end,
           category_source = case when t.category_source in ('manual', 'legacy') then t.category_source else 'rule' end
      from pairs p
     where p.per_bank = 1 and p.per_cand = 1
       and t.account_uid = p.account_uid and t.entry_reference = p.entry_reference;
    get diagnostics v_n = row_count;
    v_matched := v_matched + v_n;
  end loop;

  -- 3. What's left on broker accounts: shown as "N not matched yet".
  select count(*) into v_unmatched
    from public.transactions t
    join public.accounts a on a.uid = t.account_uid
   where a.bank_name in (select s.bank_name from public.broker_sources() s)
     and (v_user is null or t.user_id = v_user)
     and t.deleted_at is null
     and t.broker_ref is null
     and t.currency = 'EUR'
     and t.flow_type is distinct from 'refunded'
     and coalesce(t.flow_source, 'default') in ('default', 'bank', 'pair');

  perform set_config('alopex.broker_match', 'off', true);
  return jsonb_build_object('matched', v_matched, 'cleared', v_cleared, 'unmatched', v_unmatched);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.resolve_transfer_pair(p_pair uuid, p_keep boolean)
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
$function$
;

CREATE OR REPLACE FUNCTION public.flow_source_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if tg_op = 'INSERT' or new.flow_type is distinct from old.flow_type
     or new.flow_source is distinct from old.flow_source then
    new.flow_source := case when new.flow_type is null then null else 'user' end;
  end if;
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.mark_manual_category()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  new.category_source := 'manual';
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.payback_eligible(t transactions)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select t.credit_debit_indicator = 'CRDT'
     and t.deleted_at is null
     and t.amount > 0
     and coalesce(t.flow_type, 'income') = 'income'
     and t.import_batch_id is null
     and t.personal_amount is null
     and t.refund_of is null
     and not coalesce(t.own_counterparty, false)
$function$
;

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
  if (to_jsonb(new) - v_free) is distinct from (to_jsonb(old) - v_free)
     or (new.merchant_key is not null and new.merchant_key is distinct from old.merchant_key)
  then
    raise exception 'Bank-provided fields on transactions cannot be changed';
  end if;
  return new;
end;
$function$
;

drop function if exists public.broker_candidates(uuid);
drop function if exists public.resting_flow(public.transactions);
drop function if exists public.unanswered_flow(public.transactions);
drop function if exists public.is_unexplained_credit(public.transactions);
drop function if exists public.credit_answer_flow(text);
drop function if exists public.credit_answer_category(text);

alter table public.transactions
  drop constraint if exists transactions_flow_type_check,
  drop constraint if exists transactions_flow_source_check,
  drop constraint if exists transactions_credit_answer_check,
  drop constraint if exists transactions_answer_source_check;
update public.transactions set flow_type = 'income', flow_source = 'default' where flow_type = 'uncounted';
update public.transactions set flow_source = 'user' where flow_source = 'answer';
alter table public.transactions
  add constraint transactions_flow_type_check check (flow_type in ('spend', 'income', 'transfer', 'refunded')),
  add constraint transactions_flow_source_check check (flow_source in ('user', 'legacy', 'rule', 'own_account', 'pair', 'bank', 'default', 'broker')),
  drop column if exists credit_answer;
alter table public.investment_events drop column if exists sender;
