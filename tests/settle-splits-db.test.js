// "Settle all" saved one account at a time. A payback answered on another device could land in between
// and use a refund that "Settle all" was about to settle too, so the refund paid for two bills.
// 20270210000000_settle_splits_one_step settles the whole list in one step.
// Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('node:child_process');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270210000000_settle_splits_one_step';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const ACC = 'aaaaaaaa-1111-0000-0000-000000000001';
const ACC2 = 'aaaaaaaa-2222-0000-0000-000000000001';
const ACC_B = 'bbbbbbbb-1111-0000-0000-000000000002';
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

test('settle splits in one step', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('settle_splits', { upTo: NAME });
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.accounts (uid, user_id, currency) values
      ('${ACC}', '${A}', 'EUR'), ('${ACC2}', '${A}', 'EUR'), ('${ACC_B}', '${B}', 'EUR');`);

  // Gio owes 30 on g-bill and is owed 30 back on g-refund: the page shows 0 open. g-hidden is a bill of
  // 30 that this page has not loaded yet. g-pay is 1 euro from Gio.
  const gio = (hiddenDaysAgo) => admin(`delete from public.transactions;
    insert into public.transactions (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, debtor_name, personal_amount, owed_by)
    values ('g-bill', '${ACC}', '${A}', 60, 'EUR', 'DBIT', '${daysAgo(30)}', null, 30, 'Gio'),
           ('g-refund', '${ACC2}', '${A}', 60, 'EUR', 'CRDT', '${daysAgo(28)}', null, 30, 'Gio'),
           ('g-hidden', '${ACC}', '${A}', 60, 'EUR', 'DBIT', '${daysAgo(hiddenDaysAgo)}', null, 30, 'Gio'),
           ('g-pay', '${ACC}', '${A}', 1, 'EUR', 'CRDT', '${daysAgo(2)}', 'Gio Neri', null, null),
           ('b-bill', '${ACC_B}', '${B}', 60, 'EUR', 'DBIT', '${daysAgo(30)}', null, 30, 'Gio');`);
  const NEWER = 10;
  const OLDER = 40;
  const ok = (out) => assert.doesNotMatch(out, /ERROR/);
  const settled = () => admin(`select coalesce(string_agg(entry_reference, ',' order by entry_reference), '∅') from public.transactions where owed_settled`);
  const byPayback = () => admin(`select coalesce(string_agg(entry_reference, ',' order by entry_reference), '∅') from public.transactions where settled_by_account = '${ACC}' and settled_by_ref = 'g-pay'`);
  const record = `select public.record_payback('${ACC}', 'g-pay', 'Gio', false)`;
  const undo = `select public.undo_payback('${ACC}', 'g-pay', false)`;
  const oldSettle = (ref) => `update public.transactions set owed_settled = true, settled_at = now(), settled_by_account = null, settled_by_ref = null where entry_reference = '${ref}'`;
  const row = (account_uid, entry_reference) => ({ account_uid, entry_reference });
  const SHOWN = [row(ACC, 'g-bill'), row(ACC2, 'g-refund')];
  const settle = (rows, on = true) => `select public.settle_splits('${JSON.stringify(rows)}'::jsonb, ${on})`;
  const CHANGED = /ERROR.*These splits changed since the page loaded/s;

  // Two connections. Each statement list runs as its own signed-in transaction.
  const dbName = `settle_splits_${process.pid}`;
  const dbUrl = (process.env.RLS_TEST_DATABASE_URL ?? '').replace(/^(postgres(?:ql)?:\/\/[^/]*\/)[^?]*/, `$1${dbName}`);
  const session = (sql, user = A) => new Promise((resolve) => {
    const started = Date.now();
    execFile('psql', [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c',
      `begin; set local role authenticated; set local request.jwt.claims = '{"sub":"${user}","role":"authenticated"}'; ${sql}; commit;`],
    (err, out, errOut) => resolve({ out: err ? `ERROR ${errOut}` : out.trim(), ms: Date.now() - started }));
  });
  // `first` holds its transaction open for 2 s; `second` starts once it is under way.
  const race = async (first, second, user) => {
    const one = session(`${first}; select pg_sleep(2)`);
    for (let i = 0; admin(`select count(*) from pg_stat_activity where datname = '${dbName}' and wait_event = 'PgSleep'`) === '0'; i += 1) {
      assert.ok(i < 100, 'the first connection never got going');
      await new Promise((r) => setTimeout(r, 20));
    }
    const two = await session(second, user);
    ok((await one).out);
    return two;
  };

  await t.test('before: a payback between two saves uses a refund that is then settled too', () => {
    gio(NEWER);
    ok(as(A, oldSettle('g-bill')));
    ok(as(A, record));
    ok(as(A, oldSettle('g-refund')));
    // One refund of 30 and one euro closed two bills of 30.
    assert.strictEqual(settled(), 'g-bill,g-hidden,g-refund');
  });

  await t.test('the migration applies, and applies again', () => {
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
  });

  await t.test('a payback waits for the whole list, and the refund is used once', async () => {
    gio(NEWER);
    const two = await race(settle(SHOWN), record);
    ok(two.out);
    assert.ok(two.ms > 1000, `took ${two.ms} ms`);
    assert.strictEqual(settled(), 'g-bill,g-refund');
    assert.strictEqual(byPayback(), '∅');
  });

  await t.test('a list that a payback changed first is refused whole, and that payback can still be undone', async () => {
    // With an older hidden bill, the payback uses the refund on that one. Settling the rest of the
    // list would close g-bill with the same refund.
    for (const [age, left] of [[NEWER, 'g-bill,g-refund'], [OLDER, 'g-hidden,g-refund']]) {
      gio(age);
      const two = await race(record, settle(SHOWN));
      assert.match(two.out, CHANGED);
      assert.ok(two.ms > 1000, `took ${two.ms} ms`);
      assert.strictEqual(settled(), left);
      assert.strictEqual(byPayback(), left);
      ok(as(A, undo));
      assert.strictEqual(settled(), '∅');
    }
  });

  await t.test('settles by hand, and reopens', () => {
    gio(NEWER);
    ok(as(A, settle([...SHOWN, SHOWN[0]])));
    assert.strictEqual(settled(), 'g-bill,g-refund');
    assert.strictEqual(admin('select count(*) from public.transactions where settled_at is not null'), '2');
    ok(as(A, settle(SHOWN, false)));
    assert.strictEqual(settled(), '∅');
    assert.strictEqual(admin('select count(*) from public.transactions where settled_at is not null'), '0');
  });

  await t.test('a bill reopened by hand no longer belongs to the payback', () => {
    gio(NEWER);
    ok(as(A, record));
    ok(as(A, settle([SHOWN[0]], false)));
    assert.strictEqual(settled(), 'g-refund');
    assert.strictEqual(byPayback(), 'g-refund');
  });

  await t.test('a deleted, unknown or foreign row refuses the whole list', () => {
    for (const bad of [row(ACC_B, 'b-bill'), row(ACC, 'nope'), row(ACC2, 'g-bill'), row(null, 'g-bill')]) {
      gio(NEWER);
      assert.match(as(A, settle([...SHOWN, bad])), CHANGED);
      assert.strictEqual(settled(), '∅');
    }
    admin("update public.transactions set deleted_at = now() where entry_reference = 'g-refund'");
    assert.match(as(A, settle(SHOWN)), CHANGED);
    assert.strictEqual(settled(), '∅');
    // Reopening never touches another user's row either.
    admin("update public.transactions set owed_settled = true where entry_reference = 'b-bill'");
    ok(as(A, settle([row(ACC_B, 'b-bill')], false)));
    assert.strictEqual(settled(), 'b-bill');
  });

  await t.test('another user does not wait', async () => {
    gio(NEWER);
    const two = await race(settle(SHOWN), settle([row(ACC_B, 'b-bill')]), B);
    ok(two.out);
    assert.ok(two.ms < 1000, `took ${two.ms} ms`);
  });

  await t.test('bad input is refused', () => {
    for (const rows of ['null', `'null'::jsonb`, `'{}'::jsonb`, `'[]'::jsonb`]) {
      assert.match(as(A, `select public.settle_splits(${rows}, true)`), /ERROR.*No splits to save/s);
    }
    assert.match(as(A, `select public.settle_splits('${JSON.stringify(SHOWN)}'::jsonb, null)`), /ERROR.*Settled or open is required/s);
    assert.match(as(A, `select public.settle_splits((select jsonb_agg(jsonb_build_object('account_uid', '${ACC}', 'entry_reference', n::text)) from generate_series(1, 5001) n), true)`), /ERROR.*Too many splits at once/s);
  });

  await t.test('only signed-in users can call it', () => {
    const may = (role) => admin(`select has_function_privilege('${role}', 'public.settle_splits(jsonb,boolean)', 'execute')`);
    assert.strictEqual(may('anon'), 'f');
    assert.strictEqual(may('authenticated'), 't');
    assert.match(admin(`do $$ begin perform public.settle_splits('[{}]'::jsonb, true); exception when others then raise notice '%', sqlerrm; if sqlerrm <> 'Not signed in' then raise; end if; end $$; select 'refused'`), /refused/);
  });

  await t.test('the rollback removes the function, and forward again works', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(admin(`select count(*) from pg_proc where proname = 'settle_splits'`), '0');
    applySql(`supabase/migrations/${NAME}.sql`);
    gio(NEWER);
    ok(as(A, settle(SHOWN)));
    assert.strictEqual(settled(), 'g-bill,g-refund');
  });
});
