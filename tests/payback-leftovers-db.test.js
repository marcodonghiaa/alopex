// "Not a payback" deleted the payer's saved link and undo did not bring it back, and settling a bill
// by hand did not wait for a payback in progress, so a refund could be counted twice.
// 20270208000000_payback_leftovers fixes both (issue 152).
// Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('node:child_process');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270208000000_payback_leftovers';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const ACC = 'aaaaaaaa-1111-0000-0000-000000000001';
const ACC_B = 'bbbbbbbb-1111-0000-0000-000000000002';
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

test('payback leftovers', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('payback_leftovers', { upTo: NAME });
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.accounts (uid, user_id, currency) values ('${ACC}', '${A}', 'EUR'), ('${ACC_B}', '${B}', 'EUR');
    insert into public.transactions (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, debtor_name)
    values ('pay-1', '${ACC}', '${A}', 60, 'EUR', 'CRDT', '${daysAgo(5)}', 'Anna Rossi');`);

  const setLinks = (values) => admin(`delete from public.payer_links; ${values ? `insert into public.payer_links (user_id, payer_key, contact, replaced_contact) values ${values}` : ''}`);
  const links = () => admin(`select coalesce(string_agg(payer_key || '=' || contact || '/' || coalesce(replaced_contact, '∅'), ','), '∅') from public.payer_links`);
  const record = (contact, remember = false, ref = 'pay-1') => `select public.record_payback('${ACC}', '${ref}', '${contact}', ${remember})`;
  const undo = (forget = false, ref = 'pay-1') => `select public.undo_payback('${ACC}', '${ref}', ${forget})`;
  const ok = (out) => assert.doesNotMatch(out, /ERROR/);
  const kept = () => admin(`select count(*) from public.transactions where dismissed_link_contact is not null or dismissed_link_replaced is not null`);

  // Two connections. Each statement list runs as its own signed-in transaction.
  const dbName = `payback_leftovers_${process.pid}`;
  const dbUrl = process.env.RLS_TEST_DATABASE_URL.replace(/^(postgres(?:ql)?:\/\/[^/]*\/)[^?]*/, `$1${dbName}`);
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
    const done = [await one, two];
    done.forEach(({ out }) => ok(out));
    return done;
  };
  // Gio owes 30 and 30 and is owed a 30 refund. A 1-euro payment settles the first bill only by
  // using that refund; once the refund is settled by hand it can settle nothing.
  const gio = () => admin(`delete from public.transactions where entry_reference like 'g-%';
    insert into public.transactions (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, debtor_name, personal_amount, owed_by)
    values ('g-b1', '${ACC}', '${A}', 60, 'EUR', 'DBIT', '${daysAgo(30)}', null, 30, 'Gio'),
           ('g-b2', '${ACC}', '${A}', 60, 'EUR', 'DBIT', '${daysAgo(29)}', null, 30, 'Gio'),
           ('g-refund', '${ACC}', '${A}', 60, 'EUR', 'CRDT', '${daysAgo(28)}', null, 30, 'Gio'),
           ('g-other', '${ACC}', '${A}', 60, 'EUR', 'DBIT', '${daysAgo(27)}', null, 30, 'Someone else'),
           ('g-pay', '${ACC}', '${A}', 1, 'EUR', 'CRDT', '${daysAgo(2)}', 'Gio Neri', null, null);
    delete from public.transactions where user_id = '${B}';
    insert into public.transactions (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, personal_amount, owed_by)
    values ('b-bill', '${ACC_B}', '${B}', 60, 'EUR', 'DBIT', '${daysAgo(30)}', 30, 'Gio');`);
  const settle = (ref) => `update public.transactions set owed_settled = true, settled_at = now(), settled_by_account = null, settled_by_ref = null where entry_reference = '${ref}'`;
  const settled = () => admin(`select coalesce(string_agg(entry_reference, ',' order by entry_reference), '∅') from public.transactions where owed_settled`);

  await t.test('before: undoing "not a payback" leaves the payer unlinked', () => {
    setLinks(`('${A}', 'anna rossi', 'Anna', 'Bea')`);
    ok(as(A, record('')));
    ok(as(A, undo()));
    assert.strictEqual(links(), '∅');
  });

  await t.test('before: a refund being settled by hand is also counted by the payback', async () => {
    gio();
    await race(settle('g-refund'), record('Gio', false, 'g-pay'));
    assert.match(settled(), /g-b1/);
  });

  await t.test('before: settling another bill does not wait for the payback', async () => {
    gio();
    const [, two] = await race(record('Gio', false, 'g-pay'), settle('g-other'));
    assert.ok(two.ms < 1000, `took ${two.ms} ms`);
  });

  await t.test('the migration applies, and applies again', () => {
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
  });

  await t.test('undoing "not a payback" brings the link back, with the contact it had replaced', () => {
    for (const forget of [false, true]) {
      setLinks(`('${A}', 'anna rossi', 'Anna', 'Bea')`);
      ok(as(A, record('')));
      assert.strictEqual(links(), '∅');
      ok(as(A, undo(forget)));
      assert.strictEqual(links(), 'anna rossi=Anna/Bea');
      assert.strictEqual(kept(), '0');
    }
  });

  await t.test('a payer with no link gets none', () => {
    setLinks('');
    ok(as(A, record('')));
    ok(as(A, undo()));
    assert.strictEqual(links(), '∅');
  });

  await t.test('a link made after the answer is kept', () => {
    for (const forget of [false, true]) {
      setLinks(`('${A}', 'anna rossi', 'Anna', null)`);
      ok(as(A, record('')));
      setLinks(`('${A}', 'anna rossi', 'Carla', null)`);
      ok(as(A, undo(forget)));
      assert.strictEqual(links(), 'anna rossi=Carla/∅');
      assert.strictEqual(kept(), '0');
    }
  });

  await t.test('another user\'s link for the same payer is never touched', () => {
    setLinks(`('${B}', 'anna rossi', 'Bruno', null)`);
    ok(as(A, record('')));
    ok(as(A, undo()));
    assert.strictEqual(links(), 'anna rossi=Bruno/∅');
  });

  await t.test('undoing a real payback still works as before', () => {
    setLinks(`('${A}', 'anna rossi', 'Bea', null)`);
    ok(as(A, record('Anna', true)));
    assert.strictEqual(links(), 'anna rossi=Anna/Bea');
    ok(as(A, undo(true)));
    assert.strictEqual(links(), 'anna rossi=Bea/∅');
  });

  await t.test('a refund being settled by hand is not also counted by the payback', async () => {
    gio();
    const [, two] = await race(settle('g-refund'), record('Gio', false, 'g-pay'));
    assert.ok(two.ms > 1000, `took ${two.ms} ms`);
    assert.strictEqual(settled(), 'g-refund');
  });

  await t.test('settling by hand waits for a payback in progress, for that user only', async () => {
    gio();
    const [, two] = await race(record('Gio', false, 'g-pay'), settle('g-other'));
    assert.ok(two.ms > 1000, `took ${two.ms} ms`);
    assert.strictEqual(settled(), 'g-b1,g-other,g-refund');
    gio();
    const [, other] = await race(record('Gio', false, 'g-pay'), settle('b-bill'), B);
    assert.ok(other.ms < 1000, `took ${other.ms} ms`);
  });

  await t.test('undo waits its turn too, and never deadlocks', async () => {
    gio();
    ok(as(A, record('Gio', false, 'g-pay')));
    const [, two] = await race(settle('g-other'), undo(false, 'g-pay'));
    assert.ok(two.ms > 1000, `took ${two.ms} ms`);
    assert.strictEqual(settled(), 'g-other');
    // Undo and record of the same payment, over and over at the same time: one may be refused
    // ("already checked", "not found"), neither may fail any other way.
    for (let i = 0; i < 15; i += 1) {
      const outs = await Promise.all([session(record('Gio', false, 'g-pay')), session(undo(false, 'g-pay')), session(settle('g-other'))]);
      for (const { out } of outs) assert.doesNotMatch(out, /deadlock/);
    }
  });

  await t.test('syncs, which act for no signed-in user, do not wait', () => {
    admin(`begin; ${settle('g-other')}; do $$ begin
      if exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()) then raise exception 'took the lock'; end if;
    end $$; commit;`);
  });

  await t.test('the remembered contacts are capped, and only signed-in users can call the functions', () => {
    for (const col of ['dismissed_link_contact', 'dismissed_link_replaced']) {
      assert.match(as(A, `update public.transactions set ${col} = repeat('x', 101) where entry_reference = 'pay-1'`), /ERROR.*check constraint/s);
    }
    assert.strictEqual(admin(`select bool_or(has_function_privilege('anon', p.oid, 'execute')) from pg_proc p where proname in ('record_payback', 'undo_payback', 'wait_for_payback')`), 'f');
    assert.strictEqual(admin(`select has_function_privilege('authenticated', 'public.record_payback(uuid,text,text,boolean)', 'execute') and has_function_privilege('authenticated', 'public.undo_payback(uuid,text,boolean)', 'execute')`), 't');
  });

  await t.test('the rollback removes the columns and trigger, and the functions keep working', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(admin(`select count(*) from pg_attribute where attname like 'dismissed_link_%' and not attisdropped`), '0');
    assert.strictEqual(admin(`select count(*) from pg_proc where proname = 'wait_for_payback'`), '0');
    setLinks(`('${A}', 'anna rossi', 'Anna', null)`);
    ok(as(A, record('')));
    ok(as(A, undo()));
    assert.strictEqual(links(), '∅');
    ok(as(A, record('Anna', true)));
    ok(as(A, undo(true)));
    gio();
    ok(as(A, settle('g-other')));
    // And forward again after a rollback.
    applySql(`supabase/migrations/${NAME}.sql`);
  });
});
