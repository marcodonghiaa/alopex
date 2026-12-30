// import_splitwise (20270207000000) while the Splitwise sync is on: each synced expense cancels out
// one row of the file, not every row that looks like it. Before, two equal expenses in the file
// (two coffees, same day and price) were both skipped when the sync had only one of them.
// Then import_splitwise (20270209000000): an import never changes a synced share. An old review that
// still holds a row the sync has since taken over and changed is refused, and nothing is saved.
// Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { fullChainDb, skip } = require('./full-chain-db.js');

const NAME = '20270207000000_splitwise_import_one_to_one';
const GUARD = '20270209000000_splitwise_import_keeps_synced';
const PAYBACK = '20270215000000_payback_by_hand';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const lit = (v) => `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;

// Fingerprints as the dashboard builds them: date|description|cost|currency|my net, then #1, #2...
const base = (date, description, amount) => `${date}|${description}|${amount * 200}|EUR|-${amount * 100}`;
const row = (date, description, n = 1, over = {}) => ({
  fingerprint: `${base(date, description, over.amount ?? 3)}#${n}`, booking_date: date, description, category: null,
  amount: 3, currency: 'EUR', linked_account_uid: null, linked_entry_reference: null, ...over,
});

test('import_splitwise cancels out one row per synced expense', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('splitwise_one_to_one');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}')`);

  // A share the sync has. `fingerprint` set: a CSV row the sync adopted.
  const synced = (id, date, description, { fingerprint = `sw:${id}`, group = 'Flat', user = A, amount = 3 } = {}) =>
    admin(`insert into public.splitwise_expenses (user_id, group_name, fingerprint, booking_date, description, amount, currency, batch_id, splitwise_id, source)
      values ('${user}', '${group}', '${fingerprint}', '${date}', '${description}', ${amount}, 'EUR', gen_random_uuid(), ${id}, 'api')`);
  const importRows = (rows, { from = '2026-11-01', to = '2026-11-30', group = 'Flat' } = {}) => {
    const out = as(A, `select public.import_splitwise(gen_random_uuid(), '${group}', '${from}', '${to}', ${lit(rows)}, '[]')`);
    return out.startsWith('ERROR') ? out : JSON.parse(out).shares;
  };
  // What is stored: the synced ones by Splitwise id, the CSV ones by day and #n.
  const stored = () => admin(`select coalesce(string_agg(coalesce(splitwise_id::text, to_char(booking_date, 'DD') || substring(fingerprint from '#\\d+$')), ','
    order by booking_date, splitwise_id nulls last, fingerprint), '') from public.splitwise_expenses where user_id = '${A}'`);
  const everything = () => admin(`select string_agg((to_jsonb(e) - 'batch_id')::text, E'\\n' order by fingerprint) from public.splitwise_expenses e`);
  const check = (name, fn) => t.test(name, () => {
    admin('delete from public.splitwise_expenses');
    fn();
  });
  const coffees = [row('2026-11-10', 'Coffee', 1), row('2026-11-10', 'Coffee', 2)];

  await check('a day off is the same expense, two days off is another one', () => {
    synced(1, '2026-11-10', 'Pizza');
    assert.strictEqual(importRows([row('2026-11-11', ' PIZZA '), row('2026-11-12', 'Pizza'), row('2026-11-10', 'Beer', 1, { amount: 6 })]), 2);
    assert.strictEqual(stored(), '1,10#1,12#1');
  });

  await check('two equal rows and one synced: one is imported, and importing again changes nothing', () => {
    synced(1, '2026-11-10', 'Coffee');
    assert.strictEqual(importRows(coffees), 1);
    assert.strictEqual(stored(), '1,10#2');
    const before = everything();
    importRows(coffees);
    assert.strictEqual(everything(), before);
    importRows([...coffees].reverse());
    assert.strictEqual(everything(), before, 'the order of the file does not matter');
  });

  await check('two equal rows and two synced: none is imported', () => {
    synced(1, '2026-11-10', 'Coffee');
    synced(2, '2026-11-10', 'Coffee');
    assert.strictEqual(importRows(coffees), 0);
    assert.strictEqual(stored(), '1,2');
  });

  await check('days next to each other pair up as far as they can', () => {
    synced(1, '2026-11-11', 'Coffee');
    synced(2, '2026-11-12', 'Coffee');
    assert.strictEqual(importRows([row('2026-11-10', 'Coffee'), row('2026-11-11', 'Coffee')]), 0);
    assert.strictEqual(stored(), '1,2');
  });

  await check('the synced one is itself the second row of the file: the first is imported', () => {
    synced(1, '2026-11-10', 'Coffee', { fingerprint: coffees[1].fingerprint });
    assert.strictEqual(importRows(coffees), 1);
    assert.strictEqual(stored(), '1,10#1');
    const before = everything();
    importRows(coffees);
    assert.strictEqual(everything(), before);
  });

  await check('the second row sent alone, the synced one being the first: it is imported', () => {
    // The dashboard leaves out rows whose fingerprint is stored already.
    synced(1, '2026-11-10', 'Coffee', { fingerprint: coffees[0].fingerprint });
    assert.strictEqual(importRows([coffees[1]], { from: '2026-11-11', to: '2026-11-11' }), 1);
    assert.strictEqual(stored(), '1,10#2');
  });

  await check('a synced CSV row whose date moved a day still cancels out', () => {
    synced(1, '2026-11-11', 'Coffee', { fingerprint: coffees[0].fingerprint });
    assert.strictEqual(importRows([row('2026-11-11', 'Coffee')]), 0);
    assert.strictEqual(stored(), '1');
  });

  await check('a CSV row stored before the sync had it goes when the file is imported again', () => {
    assert.strictEqual(importRows([coffees[0]]), 1);
    synced(1, '2026-11-10', 'Coffee');
    assert.strictEqual(importRows([coffees[0]]), 0);
    assert.strictEqual(stored(), '1');
  });

  await check('the row already stored is the one kept, with the category you gave it', () => {
    importRows(coffees);
    admin(`update public.splitwise_expenses set category = 'Bars' where fingerprint like '%#1'`);
    admin(`delete from public.splitwise_expenses where fingerprint like '%#2'`);
    synced(1, '2026-11-10', 'Coffee');
    assert.strictEqual(importRows(coffees), 1);
    assert.strictEqual(stored(), '1,10#1');
    assert.strictEqual(admin('select category from public.splitwise_expenses where splitwise_id is null'), 'Bars');
  });

  await check('a synced expense in another group counts, one of another user does not', () => {
    synced(1, '2026-11-10', 'Coffee', { group: 'Trip' });
    synced(2, '2026-11-10', 'Coffee', { user: B });
    assert.strictEqual(importRows(coffees), 1);
    assert.strictEqual(stored(), '1,10#2');
  });

  await check('importing the file again leaves the synced rows as they are', () => {
    synced(1, '2026-11-10', 'Coffee', { fingerprint: coffees[0].fingerprint });
    synced(2, '2026-11-20', 'Taxi');
    const before = everything();
    assert.strictEqual(importRows([coffees[0], row('2026-11-20', 'Taxi')]), 0);
    assert.strictEqual(everything(), before);
  });

  // A file row the sync took over (it keeps its fingerprint), then changed in Splitwise.
  const changedSince = () => {
    importRows([row('2026-11-02', 'Dinner')]);
    admin(`update public.splitwise_expenses set splitwise_id = 1, source = 'api', amount = 25, booking_date = '2026-11-09'`);
  };
  const refused = /A Splitwise share changed since the review\. Reload and try again\./;

  await check('an old review does not overwrite a synced share, and nothing else of it is saved', () => {
    changedSince();
    const before = everything();
    assert.match(String(importRows([row('2026-11-02', 'Dinner'), row('2026-11-03', 'Museum')])), refused);
    assert.strictEqual(everything(), before);
  });

  await check('an old review that links a bank payment leaves the payment as it was', () => {
    const uid = 'cccccccc-0000-0000-0000-000000000003';
    admin(`insert into public.accounts (uid, user_id, currency) values ('${uid}', '${A}', 'EUR')`);
    admin(`insert into public.transactions (user_id, account_uid, entry_reference, booking_date, amount, currency)
      values ('${A}', '${uid}', 'pay-1', '2026-11-02', 6, 'EUR')`);
    changedSince();
    const before = everything();
    const linked = row('2026-11-02', 'Dinner', 1, { linked_account_uid: uid, linked_entry_reference: 'pay-1' });
    const links = [{ account_uid: uid, entry_reference: 'pay-1', action: 'set_personal_amount', personal_amount: 3 }];
    assert.match(as(A, `select public.import_splitwise(gen_random_uuid(), 'Flat', '2026-11-01', '2026-11-30', ${lit([linked])}, ${lit(links)})`), refused);
    assert.strictEqual(everything(), before);
    assert.strictEqual(admin(`select personal_amount is null and import_batch_id is null from public.transactions where entry_reference = 'pay-1'`), 't');
  });

  await check('a row that is not synced is still updated by a new import', () => {
    importRows([row('2026-11-02', 'Dinner')]);
    assert.strictEqual(importRows([{ ...row('2026-11-02', 'Dinner'), amount: 6 }]), 1);
    assert.strictEqual(admin('select amount = 6 from public.splitwise_expenses'), 't');
  });

  await check('a file of 5000 rows with 5000 synced expenses stays quick', () => {
    admin(`insert into public.splitwise_expenses (user_id, group_name, fingerprint, booking_date, description, amount, currency, batch_id, splitwise_id, source)
      select '${A}', 'Flat', 'sw:' || i, date '2020-01-01' + (i % 2000), 'Item ' || i % 50, 1 + i % 7, 'EUR', gen_random_uuid(), i, 'api' from generate_series(1, 5000) i`);
    const out = JSON.parse(as(A, `set local statement_timeout = '8s'; select public.import_splitwise(gen_random_uuid(), 'Flat', '2020-01-01', '2026-01-01',
      (select jsonb_agg(jsonb_build_object('fingerprint', 'x|' || i || '#1', 'booking_date', date '2020-01-01' + (i % 2000), 'description', 'Item ' || i % 50,
        'amount', 1 + i % 7, 'currency', 'EUR')) from generate_series(1, 5000) i), '[]')`));
    assert.strictEqual(out.shares, 0);
  });

  await t.test('each rollback restores the function before it, and only signed-in users can run any of them', () => {
    const def = () => admin(`select pg_get_functiondef('public.import_splitwise'::regproc)`);
    const roles = () => admin(`select string_agg(r, ',') from unnest(array['anon', 'authenticated', 'service_role']) r
      where has_function_privilege(r, 'public.import_splitwise(uuid, text, date, date, jsonb, jsonb)', 'execute')`);
    const now = def();
    const who = roles();
    assert.doesNotMatch(who, /anon/);
    assert.match(who, /authenticated/);
    // Newest first: undo each one, and compare with the migration that wrote the version before it.
    for (const [undone, before] of [[PAYBACK, GUARD], [GUARD, NAME], [NAME, '20261213000000_splitwise_api_sync']]) {
      applySql(`supabase/rollbacks/${undone}.down.sql`);
      const src = fs.readFileSync(`supabase/migrations/${before}.sql`, 'utf8');
      const previous = src.slice(src.indexOf('create or replace function public.import_splitwise('));
      const body = previous.slice(previous.indexOf('$function$') + 10, previous.indexOf('$function$;'));
      assert.strictEqual(admin(`select md5(prosrc) = md5($q$${body}$q$) from pg_proc where oid = 'public.import_splitwise'::regproc`), 't', undone);
      assert.strictEqual(roles(), who);
    }
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${GUARD}.sql`);
    applySql(`supabase/migrations/${PAYBACK}.sql`);
    assert.strictEqual(def(), now);
    assert.strictEqual(roles(), who);
  });
});
