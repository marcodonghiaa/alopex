-- An import never changes a share the Splitwise sync owns. The sync takes over a CSV row and keeps its
-- fingerprint, so an import from an old review (a second tab, another device) could still write that
-- row and put back the amount, date and bank link it had before a change in Splitwise. Such an import
-- is now refused as a whole: skipping only the row would still mark its bank payment as split, while
-- the synced share is not linked to it, and the expense could count twice.
-- Otherwise as in 20270207000000: same signature, result and permissions.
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
