-- Undoes 20270217000000_card_names: names given by card payments are removed, the kept card payments
-- are deleted and matching works as before. Then run
-- `supabase migration repair --status reverted 20270217000000 --linked`.
-- The names go first: the old matching reads a 'card:' link as an undone import and resets the category.
do $$
begin
  perform set_config('alopex.broker_match', 'on', true);
  update public.transactions set broker_ref = null, broker_label = null where broker_ref like 'card:%';
  perform set_config('alopex.broker_match', 'off', true);
end $$;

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

drop table if exists public.broker_card_payments;
