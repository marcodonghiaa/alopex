// A split only stored "my part" and a list of names, so everyone owed an equal part and a bill was
// either fully open or fully settled. 20270212000000_payment_shares stores what each person owes and
// what they paid. Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
// protects=what each person owes and paid on a split payment; fails_when=shares and payment disagree, or another user reaches them
const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('node:child_process');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270212000000_payment_shares';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const ACC = 'aaaaaaaa-1111-0000-0000-000000000001';
const ACC_B = 'bbbbbbbb-1111-0000-0000-000000000002';

const dbName = `payment_shares_${process.pid}`;

test('what each person owes on a shared payment', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('payment_shares');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.accounts (uid, user_id, currency, manual) values
      ('${ACC}', '${A}', 'EUR', true), ('${ACC_B}', '${B}', 'EUR', true);`);

  const ok = (out) => { assert.doesNotMatch(out, /ERROR/); return out; };
  // One fresh payment of user A. `extra` sets more columns, as SQL values.
  const payment = (amount, extra = {}) => {
    const cols = { entry_reference: "'lunch'", account_uid: `'${ACC}'`, user_id: `'${A}'`, amount, currency: "'EUR'", credit_debit_indicator: "'DBIT'", booking_date: "'2027-01-10'", ...extra };
    admin(`delete from public.transactions; insert into public.transactions (${Object.keys(cols)}) values (${Object.values(cols)})`);
  };
  const split = (mine, shares, user = A) => as(user, `select public.save_split('${ACC}', 'lunch', ${mine},
    '${JSON.stringify(Object.entries(shares).map(([person, amount]) => ({ person, amount })))}'::jsonb)`);
  // No amount settles all that is still open.
  const settle = (person, amount = 'null', user = A) => as(user, `select public.settle_share('${ACC}', 'lunch', '${person}', ${amount})`);
  // "Anna 20-0=20": owes 20, paid 0, still open 20.
  const shares = (user = A) => ok(as(user, `select coalesce(string_agg(format('%s %s-%s=%s', person,
    trim_scale(owed), trim_scale(paid), trim_scale(open)), ', ' order by position), 'none') from public.person_shares`));
  const bill = () => admin(`select format('%s|%s|%s', trim_scale(personal_amount), owed_by, owed_settled) from public.transactions`);

  await t.test('a lunch of 80 split by 4 gives three shares of 20', () => {
    payment(80);
    ok(split(20, { Anna: 20, Ben: 20, Carla: 20 }));
    assert.strictEqual(shares(), 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20');
    assert.strictEqual(bill(), '20|Anna, Ben, Carla|f');
  });

  await t.test('10 split by 3 loses no cent, and a split can be changed', () => {
    payment(10);
    ok(split(3.34, { Anna: 3.33, Ben: 3.33 }));
    assert.strictEqual(shares(), 'Anna 3.33-0=3.33, Ben 3.33-0=3.33');
    ok(split(5, { Carla: 1, anna: 4 }));
    assert.strictEqual(shares(), 'Carla 1-0=1, anna 4-0=4');
    assert.strictEqual(bill(), '5|Carla, anna|f');
  });

  await t.test('a split with no name, or with shares that do not add up, is refused', () => {
    payment(80);
    const raw = (json, mine = 20) => as(A, `select public.save_split('${ACC}', 'lunch', ${mine}, ${json})`);
    assert.match(split(20, { ' ': 60 }), /ERROR:.*Every share needs a name/);
    assert.match(raw(`'[{"amount": 60}]'`), /ERROR:.*Every share needs a name/);
    assert.match(raw(`'[]'`), /ERROR:.*Every share needs a name/);
    assert.match(raw('null'), /ERROR:.*Every share needs a name/);
    assert.match(raw(`'{"person": "Anna"}'`), /ERROR:.*Every share needs a name/);
    assert.match(split(20, { ['x'.repeat(101)]: 60 }), /ERROR:.*up to 100 characters/);
    assert.match(split(20, { 'Anna, Ben': 60 }), /ERROR:.*cannot contain a comma/);
    assert.match(split(20, { Anna: 30, 'ANNA ': 30 }), /ERROR:.*only once/);
    assert.match(split(20, { Anna: 60, Ben: 0 }), /ERROR:.*more than zero/);
    assert.match(split(20, { Anna: 70, Ben: -10 }), /ERROR:.*more than zero/);
    assert.match(raw(`'[{"person": "Anna"}]'`), /ERROR:.*more than zero/);
    assert.match(split(20, { Anna: 20, Ben: 20 }), /ERROR:.*do not add up/);
    assert.match(split(-20, { Anna: 100 }), /ERROR:.*do not add up/);
    assert.match(raw(`'[{"person": "Anna", "amount": "NaN"}]'`), /ERROR:.*do not add up/);
    assert.match(split('null', { Anna: 80 }), /ERROR:.*do not add up/);
    assert.strictEqual(shares(), 'none');
    assert.strictEqual(bill(), '||f');
  });

  await t.test('a Splitwise, deleted, settled or missing payment cannot be split here', () => {
    payment(80, { import_batch_id: "'aaaaaaaa-9999-0000-0000-000000000001'" });
    assert.match(split(20, { Anna: 60 }), /ERROR:.*Splitwise/);
    payment(80, { deleted_at: 'now()' });
    assert.match(split(20, { Anna: 60 }), /ERROR:.*Payment not found/);
    payment(80, { personal_amount: 20, owed_by: "'Anna'", owed_settled: true });
    assert.match(split(30, { Anna: 50 }), /ERROR:.*Reopen this split first/);
    payment(80, { entry_reference: "'dinner'" });
    assert.match(split(20, { Anna: 60 }), /ERROR:.*Payment not found/);
  });

  await t.test('an old bill reads as equal parts, and reading writes nothing', () => {
    const stored = () => admin('select count(*) from public.payment_shares');
    payment(80, { personal_amount: 20, owed_by: "' Anna, Ben ,,Carla'" });
    assert.strictEqual(shares(), 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20');
    payment(10, { personal_amount: 0, owed_by: "'Anna, Ben, Carla'" });
    assert.strictEqual(shares(), 'Anna 3.34-0=3.34, Ben 3.33-0=3.33, Carla 3.33-0=3.33');
    payment(80, { personal_amount: 20, owed_by: "'Anna, Ben, anna'" });
    assert.strictEqual(shares(), 'Anna 40-0=40, Ben 20-0=20');
    payment(80, { personal_amount: 20 });
    assert.strictEqual(shares(), 'Not assigned 60-0=60');
    payment(80, { personal_amount: 20, owed_by: "'Anna, Ben'", owed_settled: true });
    assert.strictEqual(shares(), 'Anna 30-30=0, Ben 30-30=0');
    assert.strictEqual(stored(), '0');
  });

  await t.test('only a live split counts: not a whole payment, a transfer, a refund, an import or a deleted one', () => {
    const old = { personal_amount: 20, owed_by: "'Anna'" };
    for (const extra of [{ personal_amount: 'null' }, { personal_amount: 80 }, { flow_type: "'transfer'" }, { flow_type: "'refunded'" },
      { import_batch_id: "'aaaaaaaa-9999-0000-0000-000000000001'" }, { deleted_at: 'now()' }]) {
      payment(80, { ...old, ...extra });
      assert.strictEqual(shares(), 'none', JSON.stringify(extra));
    }
    payment(80);
    ok(split(20, { Anna: 60 }));
    admin('update public.transactions set deleted_at = now()');
    assert.strictEqual(shares(), 'none', 'a deleted bill with saved shares');
  });

  await t.test('euro amounts use the rate of the day; a split refund is money you owe back', () => {
    admin(`insert into public.fx_rates (date, currency, rate_to_eur) values ('2027-01-09', 'USD', 0.5)`);
    const eur = () => ok(as(A, `select string_agg(format('%s %s/%s/%s', person, trim_scale(owed_eur), trim_scale(paid_eur), trim_scale(open_eur)), ', ' order by position) from public.person_shares`));
    payment(80, { currency: "'USD'" });
    ok(split(20, { Anna: 40, Ben: 20 }));
    assert.strictEqual(eur(), 'Anna 20/0/20, Ben 10/0/10');
    payment(80, { credit_debit_indicator: "'CRDT'", personal_amount: 20, owed_by: "'Anna'" });
    assert.strictEqual(shares(), 'Anna 60-0=60');
    assert.strictEqual(eur(), 'Anna -60/0/-60');
  });

  await t.test('Anna settles 15 of her 20: she still owes 5, Ben and Carla still owe 20', () => {
    payment(80);
    ok(split(20, { Anna: 20, Ben: 20, Carla: 20 }));
    ok(settle('Anna', 15));
    assert.strictEqual(shares(), 'Anna 20-15=5, Ben 20-0=20, Carla 20-0=20');
    assert.strictEqual(bill(), '20|Anna, Ben, Carla|f');
    ok(settle(' anna '));
    assert.strictEqual(shares(), 'Anna 20-20=0, Ben 20-0=20, Carla 20-0=20');
    ok(settle('Ben'));
    ok(settle('Carla', 20));
    assert.strictEqual(bill(), '20|Anna, Ben, Carla|t');
    assert.strictEqual(admin('select settled_at is not null from public.transactions'), 't');
  });

  await t.test('settling one share of an old bill keeps the other equal parts open', () => {
    payment(10, { personal_amount: 0, owed_by: "'Anna, Ben, Carla'" });
    ok(settle('Ben'));
    assert.strictEqual(shares(), 'Anna 3.34-0=3.34, Ben 3.33-3.33=0, Carla 3.33-0=3.33');
    assert.strictEqual(bill(), '0|Anna, Ben, Carla|f');
  });

  await t.test('settling too much, nothing, an unknown person or a paid share is refused', () => {
    payment(80);
    ok(split(20, { Anna: 40, Ben: 20 }));
    ok(settle('Anna', 15));
    for (const amount of ['25.01', "'NaN'"]) assert.match(settle('Anna', amount), /ERROR:.*more than is still open/);
    for (const amount of ['0', '-1']) assert.match(settle('Anna', amount), /ERROR:.*more than zero/);
    assert.match(settle('Dan'), /ERROR:.*does not owe anything/);
    ok(settle('Ben'));
    assert.match(settle('Ben'), /ERROR:.*already paid/);
    assert.strictEqual(shares(), 'Anna 40-15=25, Ben 20-20=0');
    payment(80, { personal_amount: 20 });
    assert.match(settle('Not assigned'), /ERROR:.*Name who owes/);
    payment(80, { personal_amount: 20, owed_by: "'Anna'", owed_settled: true });
    assert.match(settle('Anna'), /ERROR:.*Reopen this split first/);
    payment(80, { personal_amount: 20, owed_by: "'Anna'", import_batch_id: "'aaaaaaaa-9999-0000-0000-000000000001'" });
    assert.match(settle('Anna'), /ERROR:.*Splitwise/);
    assert.strictEqual(admin('select count(*) from public.payment_shares'), '0');
  });

  await t.test('a share cannot go below what was paid, and its person cannot be removed', () => {
    payment(80);
    ok(split(20, { Anna: 20, Ben: 40 }));
    ok(settle('Anna', 15));
    assert.match(split(26, { Anna: 14, Ben: 40 }), /ERROR:.*already paid/);
    assert.match(split(40, { Ben: 40 }), /ERROR:.*already paid/);
    assert.strictEqual(shares(), 'Anna 20-15=5, Ben 40-0=40');
    ok(split(50, { Anna: 15, Carla: 15 }));
    assert.strictEqual(shares(), 'Anna 15-15=0, Carla 15-0=15');
    ok(split(65, { Anna: 15 }));
    assert.strictEqual(bill(), '65|Anna|t', 'lowering to what was paid closes it');
    ok(split(60, { Anna: 20 }));
    assert.strictEqual(shares(), 'Anna 20-15=5');
    assert.strictEqual(bill(), '60|Anna|f', 'raising it opens it again');
  });

  // What the website does today: change the columns of the payment itself.
  const edit = (set, user = A) => as(user, `update public.transactions set ${set} where entry_reference = 'lunch'`);

  await t.test('changing the payment itself, with nothing paid, goes back to equal parts', () => {
    for (const [set, expected] of [
      ['personal_amount = 40', 'Anna 20-0=20, Ben 20-0=20'],
      ["owed_by = 'Anna, Ben, Carla'", 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20'],
      ['amount = 100', 'Anna 40-0=40, Ben 40-0=40'],
      ['personal_amount = null, owed_by = null', 'none'],
    ]) {
      payment(80);
      ok(split(20, { Anna: 50, Ben: 10 }));
      ok(edit(set));
      assert.strictEqual(shares(), expected, set);
      assert.strictEqual(admin('select count(*) from public.payment_shares'), '0', set);
    }
  });

  await t.test('a change that leaves the shares true keeps them', () => {
    payment(80);
    ok(split(20, { Anna: 50, Ben: 10 }));
    ok(settle('Anna', 15));
    ok(edit("owed_by = 'ben,Anna', personal_amount = 20.00"));
    ok(edit("category = 'Dining'"));
    assert.strictEqual(shares(), 'Anna 50-15=35, Ben 10-0=10');
  });

  await t.test('changing the payment itself is refused once something was paid', () => {
    payment(80);
    ok(split(20, { Anna: 50, Ben: 10 }));
    ok(settle('Anna', 15));
    for (const set of ['personal_amount = 40', 'personal_amount = null, owed_by = null', "owed_by = 'Ben'", 'amount = 100']) {
      assert.match(edit(set), /ERROR:.*already paid/, set);
    }
    assert.strictEqual(shares(), 'Anna 50-15=35, Ben 10-0=10');
    assert.strictEqual(bill(), '20|Anna, Ben|f');
  });

  await t.test('a bill cannot be marked settled or open against what its shares say', () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    assert.match(edit('owed_settled = true'), /ERROR:.*share by share/);
    ok(settle('Anna'));
    assert.match(edit('owed_settled = false'), /ERROR:.*share by share/);
    assert.strictEqual(bill(), '20|Anna|t');
  });

  await t.test('a new amount from the bank never fails and never loses a share or what was paid', () => {
    for (const [paid, expected] of [[15, 'Anna 50-15=35, Ben 10-0=10'], [null, 'Anna 50-0=50, Ben 10-0=10']]) {
      payment(80);
      ok(split(20, { Anna: 50, Ben: 10 }));
      if (paid) ok(settle('Anna', paid));
      ok(admin('update public.transactions set amount = 82.5'));
      assert.strictEqual(shares(), expected);
      assert.strictEqual(bill(), '22.5|Anna, Ben|f');
      ok(admin('update public.transactions set amount = 15'));
      assert.strictEqual(shares(), expected);
      assert.strictEqual(bill(), '0|Anna, Ben|f');
    }
  });

  await t.test('a bank amount below the shares: the bill still settles and opens, and keeps its shares', () => {
    const lowered = () => {
      payment(80);
      ok(split(20, { Anna: 30, Ben: 30 }));
      admin('update public.transactions set amount = 50');
      assert.strictEqual(bill(), '0|Anna, Ben|f');
    };
    lowered();
    ok(settle('Anna'));
    ok(settle('Ben'));
    assert.strictEqual(bill(), '0|Anna, Ben|t');

    lowered();
    admin(`insert into public.transactions (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, personal_amount, owed_by)
      values ('other', '${ACC}', '${A}', 10, 'EUR', 'DBIT', '2027-01-10', 5, 'Carla')`);
    const all = (settled) => as(A, `select public.settle_splits('[{"account_uid": "${ACC}", "entry_reference": "lunch"}, {"account_uid": "${ACC}", "entry_reference": "other"}]', ${settled})`);
    ok(all(true));
    assert.strictEqual(admin('select count(*) from public.transactions where owed_settled'), '2');
    ok(all(false));
    assert.strictEqual(admin('select count(*) from public.transactions where owed_settled'), '0');
    assert.strictEqual(admin(`select string_agg(person || ' ' || trim_scale(amount), ', ' order by position) from public.payment_shares`), 'Anna 30, Ben 30');
  });

  await t.test('undoing a Splitwise import gives back the split made by hand', () => {
    const batch = 'aaaaaaaa-9999-0000-0000-000000000001';
    payment(80);
    ok(split(20, { Anna: 50, Ben: 10 }));
    ok(settle('Anna', 15));
    admin(`update public.transactions set import_batch_id = '${batch}', personal_amount = 30`);
    assert.strictEqual(admin('select trim_scale(personal_amount) from public.transactions'), '30', 'Splitwise decides while linked');
    ok(as(A, `select public.undo_splitwise_import('${batch}')`));
    assert.strictEqual(shares(), 'Anna 50-15=35, Ben 10-0=10');
    assert.strictEqual(bill(), '20|Anna, Ben|f');
  });

  // "Settle all" on the website, and its undo.
  const settleAll = (on, refs = ['lunch'], user = A) => as(user, `select public.settle_splits('${JSON.stringify(refs.map((entry_reference) => ({ account_uid: ACC, entry_reference })))}'::jsonb, ${on})`);
  // Money a payback paid on a share. The payback functions of the next step will write this.
  const paidBack = (person_key, amount) => admin(`insert into public.payback_uses (user_id, kind, bill_account, bill_ref, person_key, amount, payback_account, payback_ref)
    values ('${A}', 'share', '${ACC}', 'lunch', '${person_key}', ${amount}, '${ACC}', 'pay-${person_key}')`);

  await t.test('"Settle all" closes what is still open, and its undo keeps what paybacks paid', () => {
    payment(80);
    ok(split(20, { Anna: 20, Ben: 40 }));
    paidBack('anna', 15);
    ok(settle('Ben', 10));
    ok(settleAll(true));
    assert.strictEqual(shares(), 'Anna 20-20=0, Ben 40-40=0');
    assert.strictEqual(bill(), '20|Anna, Ben|t');
    assert.match(settleAll(true), /ERROR:.*changed since the page loaded/);
    ok(settleAll(false));
    assert.strictEqual(shares(), 'Anna 20-15=5, Ben 40-0=40');
    assert.strictEqual(bill(), '20|Anna, Ben|f');
    assert.strictEqual(admin('select settled_at is null from public.transactions'), 't');
  });

  await t.test('a bill that paybacks paid in full stays settled', () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    paidBack('anna', 45);
    ok(settle('Anna'));
    admin("delete from public.payback_uses where kind = 'by_hand'");
    paidBack('anna', 15);
    ok(settleAll(false));
    assert.strictEqual(shares(), 'Anna 60-60=0');
    assert.strictEqual(bill(), '20|Anna|t');
  });

  await t.test('"Settle all" saves nothing when one of the bills is gone, and never touches another user', () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    assert.match(settleAll(true, ['lunch', 'gone']), /ERROR:.*changed since the page loaded/);
    assert.match(settleAll(true, ['lunch'], B), /ERROR:.*changed since the page loaded/);
    assert.strictEqual(shares(), 'Anna 60-0=60');
    ok(settle('Anna', 5));
    ok(settleAll(false, ['lunch'], B));
    assert.strictEqual(shares(), 'Anna 60-5=55');
  });

  await t.test('an old bill, with or without names, still settles and opens as a whole', () => {
    for (const [owed_by, open, paid] of [["'Anna, Ben'", 'Anna 30-0=30, Ben 30-0=30', 'Anna 30-30=0, Ben 30-30=0'],
      ['null', 'Not assigned 60-0=60', 'Not assigned 60-60=0']]) {
      payment(80, { personal_amount: 20, owed_by });
      ok(settleAll(true));
      assert.strictEqual(shares(), paid);
      ok(settleAll(false));
      assert.strictEqual(shares(), open);
      assert.strictEqual(admin('select count(*) from public.payment_shares'), '0');
    }
  });

  await t.test('another user can neither read nor change the shares, and nobody writes them directly', () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    ok(settle('Anna', 5));
    assert.strictEqual(shares(B), 'none');
    assert.strictEqual(as(B, 'select (select count(*) from public.payment_shares) + (select count(*) from public.payback_uses)'), '0');
    assert.match(split(50, { Ben: 30 }, B), /ERROR:.*Payment not found/);
    assert.match(settle('Anna', 'null', B), /ERROR:.*Payment not found/);
    for (const user of [A, B]) {
      for (const sql of [
        `insert into public.payment_shares (user_id, account_uid, entry_reference, person, amount, position) values ('${user}', '${ACC}', 'lunch', 'Eve', 1, 9)`,
        'update public.payment_shares set amount = 1',
        'delete from public.payment_shares',
        `insert into public.payback_uses (user_id, kind, bill_account, bill_ref, person_key, amount) values ('${user}', 'by_hand', '${ACC}', 'lunch', 'anna', 1)`,
        'update public.payback_uses set amount = 1',
        'delete from public.payback_uses',
      ]) assert.match(as(user, sql), /ERROR:.*permission denied/, sql);
    }
    assert.strictEqual(shares(), 'Anna 60-5=55');
  });

  await t.test('a deleted payment is owed nothing, and restoring it brings its shares back', () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    ok(settle('Anna', 5));
    ok(edit('deleted_at = now()'));
    assert.strictEqual(shares(), 'none');
    ok(edit('deleted_at = null'));
    assert.strictEqual(shares(), 'Anna 60-5=55');
  });

  await t.test('removing the payment for good removes its shares', () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    ok(settle('Anna', 5));
    admin("delete from public.transactions where entry_reference = 'lunch'");
    assert.strictEqual(admin('select (select count(*) from public.payment_shares) + (select count(*) from public.payback_uses)'), '0');
  });

  // Two real connections: the first holds its transaction open for 2 seconds, the second must wait.
  const dbUrl = (process.env.RLS_TEST_DATABASE_URL ?? '').replace(/^(postgres(?:ql)?:\/\/[^/]*\/)[^?]*/, `$1${dbName}`);
  const session = (sql) => new Promise((resolve) => {
    const started = Date.now();
    execFile('psql', [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c',
      `begin; set local role authenticated; set local request.jwt.claims = '{"sub":"${A}","role":"authenticated"}'; ${sql}; commit;`],
    (err, out, errOut) => resolve({ out: err ? `ERROR ${errOut}` : out.trim(), ms: Date.now() - started }));
  });
  const race = async (first, second) => {
    const one = session(`${first}; select pg_sleep(2)`);
    for (let i = 0; admin(`select count(*) from pg_stat_activity where datname = '${dbName}' and wait_event = 'PgSleep'`) === '0'; i += 1) {
      assert.ok(i < 100, 'the first connection never got going');
      await new Promise((r) => setTimeout(r, 20));
    }
    const two = await session(second);
    ok((await one).out);
    assert.ok(two.ms > 1000, `the second did not wait: ${two.ms} ms`);
    return two.out;
  };
  const SETTLE = `select public.settle_share('${ACC}', 'lunch', 'Anna', 15)`;
  const EDIT = "update public.transactions set personal_amount = 40 where entry_reference = 'lunch'";

  await t.test('a share settled while the split is edited on another device: one waits for the other', async () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    assert.match(await race(SETTLE, EDIT), /already paid/);
    assert.strictEqual(shares(), 'Anna 60-15=45');

    payment(80);
    ok(split(20, { Anna: 60 }));
    ok(await race(EDIT, SETTLE));
    assert.strictEqual(shares(), 'Anna 40-15=25');
  });

  await t.test('the same share settled twice at once is paid once', async () => {
    payment(80);
    ok(split(20, { Anna: 60 }));
    const FULL = `select public.settle_share('${ACC}', 'lunch', 'Anna', null)`;
    assert.match(await race(FULL, FULL), /already paid/);
    assert.strictEqual(shares(), 'Anna 60-60=0');
  });

  await t.test('the migration can run twice, be rolled back and run again', () => {
    payment(80);
    ok(split(50, { Anna: 10, Ben: 20 }));
    ok(settle('Anna', 5));
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.strictEqual(shares(), 'Anna 10-5=5, Ben 20-0=20');

    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(admin(`select concat_ws(',', to_regclass('public.payment_shares'), to_regclass('public.payback_uses'),
      to_regclass('public.person_shares'), to_regproc('public.save_split'), to_regproc('public.settle_share'),
      to_regproc('public.all_shares_paid'), to_regproc('public.keep_shares_true'))`), '');
    ok(edit('personal_amount = 20'));
    ok(settleAll(true));
    assert.strictEqual(bill(), '20|Anna, Ben|t');
    ok(settleAll(false));

    applySql(`supabase/migrations/${NAME}.sql`);
    assert.strictEqual(shares(), 'Anna 30-0=30, Ben 30-0=30');
  });
});
