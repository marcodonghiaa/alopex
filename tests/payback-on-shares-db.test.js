// A payback used to close whole bills only, and only bills with one name on them.
// 20270213000000_payback_on_shares lets it pay one person's share, in full or in part, keeps the money that
// fits no share, and can undo it. Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL;
// skipped without it.
// protects=a payback lowers what that person owes and is never income; fails_when=money is counted twice or lost, undo touches another payback, or another user reaches it
const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('node:child_process');
const { fullChainDb, skip } = require('./full-chain-db');

const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const ACC = 'aaaaaaaa-1111-0000-0000-000000000001';
const BANK = 'aaaaaaaa-2222-0000-0000-000000000001';
const ACC_B = 'bbbbbbbb-1111-0000-0000-000000000002';

const seed = `insert into auth.users (id) values ('${A}'), ('${B}');
  insert into public.accounts (uid, user_id, currency, manual) values
    ('${ACC}', '${A}', 'EUR', true), ('${BANK}', '${A}', 'EUR', true), ('${ACC_B}', '${B}', 'EUR', true);`;
const ok = (out) => { assert.doesNotMatch(out, /ERROR/); return out; };

// The calls and readings every test uses, on one database.
const world = ({ admin, as }) => {
  const pay = (ref, amount, extra = {}) => {
    const cols = { entry_reference: `'${ref}'`, account_uid: `'${ACC}'`, user_id: `'${A}'`, amount, currency: "'EUR'", credit_debit_indicator: "'DBIT'", booking_date: "'2027-01-10'", ...extra };
    admin(`insert into public.transactions (${Object.keys(cols)}) values (${Object.values(cols)})`);
  };
  return {
    clear: () => admin('delete from public.transactions; delete from public.payback_uses; delete from public.payer_links'),
    pay,
    // Money that came in on the bank account.
    came: (ref, amount, extra = {}) => pay(ref, amount, { account_uid: `'${BANK}'`, credit_debit_indicator: "'CRDT'", booking_date: "'2027-01-20'", debtor_name: "'ANNA ROSSI'", ...extra }),
    split: (ref, mine, shares) => ok(as(A, `select public.save_split('${ACC}', '${ref}', ${mine},
      '${JSON.stringify(Object.entries(shares).map(([person, amount]) => ({ person, amount })))}'::jsonb)`)),
    preview: (ref, contact = 'Anna', user = A) => as(user, `select public.preview_payback('${BANK}', '${ref}', '${contact}')`),
    // { lunch: 20 } pays 20 on the lunch.
    apply: (ref, shares, contact = 'Anna', user = A) => as(user, `select public.apply_payback('${BANK}', '${ref}', '${contact}',
      '${JSON.stringify(Object.entries(shares).map(([bill, amount]) => ({ account_uid: ACC, entry_reference: bill, amount })))}'::jsonb)`),
    record: (ref, contact = 'Anna', user = A) => as(user, `select public.record_payback('${BANK}', '${ref}', '${contact}', true)`),
    undo: (ref, user = A) => as(user, `select public.undo_payback('${BANK}', '${ref}', false)`),
    byHand: (ref, person, amount = 'null') => ok(as(A, `select public.settle_share('${ACC}', '${ref}', '${person}', ${amount})`)),
    // "Anna 20-0=20": owes 20, paid 0, still open 20.
    shares: (ref) => ok(as(A, `select coalesce(string_agg(format('%s %s-%s=%s', person, trim_scale(owed), trim_scale(paid),
      trim_scale(open)), ', ' order by position), 'none') from public.person_shares where entry_reference = '${ref}'`)),
    settled: (ref) => admin(`select owed_settled from public.transactions where entry_reference = '${ref}'`),
    income: () => ok(as(A, "select coalesce(trim_scale(sum(signed_amount_eur)), 0) from public.v_transactions_eur where flow_type = 'income'")),
  };
};
// What the preview suggests, as { lunch: 20 }.
const suggested = (out) => Object.fromEntries(JSON.parse(ok(out)).shares.filter((s) => s.amount > 0).map((s) => [s.entry_reference, s.amount]));

test('a payback pays shares', { skip }, async (t) => {
  const db = fullChainDb('payback_on_shares');
  t.after(db.drop);
  const { admin, as } = db;
  admin(seed);
  const { clear, pay, came, split, preview, apply, record, undo, byHand, shares, settled, income } = world(db);

  await t.test('Anna sends 20 for a lunch of 80 split by 4: only her share closes, income stays the same', () => {
    clear();
    pay('lunch', 80);
    split('lunch', 20, { Anna: 20, Ben: 20, Carla: 20 });
    came('salary', 1000, { debtor_name: "'EMPLOYER'" });
    const before = income();
    came('from-anna', 20);

    const choice = suggested(preview('from-anna'));
    assert.deepStrictEqual(choice, { lunch: 20 });
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20', 'the preview writes nothing');

    assert.strictEqual(JSON.parse(ok(apply('from-anna', choice))).not_placed, 0);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20, Carla 20-0=20');
    assert.strictEqual(settled('lunch'), 'f');
    assert.strictEqual(before, '1000');
    assert.strictEqual(income(), '1000');
  });

  await t.test('Anna sends 15 of the 20 she owes: 5 stays open', () => {
    clear();
    pay('lunch', 80);
    split('lunch', 20, { Anna: 20, Ben: 20, Carla: 20 });
    came('from-anna', 15);

    const choice = suggested(preview('from-anna'));
    assert.deepStrictEqual(choice, { lunch: 15 });
    ok(apply('from-anna', choice));
    assert.strictEqual(shares('lunch'), 'Anna 20-15=5, Ben 20-0=20, Carla 20-0=20');
  });

  // Anna owes 30 on the older bill and 20 on the newer one.
  const twoBills = () => {
    clear();
    pay('hotel', 60, { booking_date: "'2027-01-05'" });
    split('hotel', 30, { Anna: 30 });
    pay('lunch', 40);
    split('lunch', 20, { Anna: 20 });
  };

  await t.test('Anna owes 30 and 20 and sends 20: the 20 is suggested, not part of the older 30', () => {
    twoBills();
    came('from-anna', 20);
    assert.deepStrictEqual(suggested(preview('from-anna')), { lunch: 20 });
    assert.strictEqual(JSON.parse(preview('from-anna')).shares.length, 2, 'the other bill is still there to choose');
  });

  await t.test('Anna owes 30 and 20 and sends 40: the older 30 closes, 10 of the 20 stays open', () => {
    twoBills();
    came('from-anna', 40);
    const choice = suggested(preview('from-anna'));
    assert.deepStrictEqual(choice, { hotel: 30, lunch: 10 });
    ok(apply('from-anna', choice));
    assert.strictEqual(shares('hotel'), 'Anna 30-30=0');
    assert.strictEqual(settled('hotel'), 't');
    assert.strictEqual(shares('lunch'), 'Anna 20-10=10');
    assert.strictEqual(settled('lunch'), 'f');
  });

  await t.test('another bill than the suggested one: the choice is used', () => {
    twoBills();
    came('from-anna', 20);
    ok(apply('from-anna', { hotel: 20 }));
    assert.strictEqual(shares('hotel'), 'Anna 30-20=10');
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20');
  });

  await t.test('money that fits no share is reported as not placed, and is no income', () => {
    twoBills();
    came('from-anna', 70);
    const seen = JSON.parse(ok(preview('from-anna')));
    assert.strictEqual(seen.not_placed, 20);
    assert.strictEqual(JSON.parse(ok(apply('from-anna', { hotel: 30, lunch: 20 }))).not_placed, 20);
    assert.strictEqual(income(), '0');
    // Still readable afterwards: what came in, minus what it paid.
    assert.strictEqual(ok(as(A, `select trim_scale(t.amount - sum(u.payback_amount)) from public.transactions t
      join public.payback_uses u on u.payback_account = t.account_uid and u.payback_ref = t.entry_reference
      where t.entry_reference = 'from-anna' group by t.amount`)), '20');

    came('gift', 5);
    assert.strictEqual(JSON.parse(ok(apply('gift', {}))).not_placed, 5, 'no share chosen at all');
    assert.strictEqual(income(), '0');
  });

  await t.test('a choice that cannot be right is refused, and writes nothing', () => {
    twoBills();
    came('from-anna', 40);
    came('other', 40);
    pay('dollars', 40, { currency: "'USD'" });
    admin("insert into public.fx_rates (date, currency, rate_to_eur) values ('2027-01-01', 'USD', 0.5) on conflict do nothing");
    split('dollars', 20, { Anna: 20 });
    pay('of-b', 40, { account_uid: `'${ACC_B}'`, user_id: `'${B}'`, personal_amount: 20, owed_by: "'Anna'" });
    const raw = (json, contact = 'Anna') => as(A, `select public.apply_payback('${BANK}', 'from-anna', '${contact}', ${json})`);

    assert.match(apply('from-anna', { lunch: 21 }), /That is more than is still open/);
    assert.match(apply('from-anna', { lunch: 0 }), /Choose an amount/);
    assert.match(apply('from-anna', { lunch: -5 }), /Choose an amount/);
    assert.match(raw(`'[{"account_uid":"${ACC}","entry_reference":"lunch"}]'`), /Choose an amount/);
    assert.match(raw(`'[{"account_uid":"${ACC}","entry_reference":"lunch","amount":"NaN"}]'`), /That is more than is still open/);
    assert.match(raw('null'), /Shares required/);
    assert.match(raw("'{}'"), /Shares required/);
    assert.match(apply('from-anna', { lunch: 20 }, 'Ben'), /This person does not owe anything on this payment/);
    assert.match(apply('from-anna', { nothing: 20 }), /Payment not found/);
    // Counted in the currency of the payback: 20 dollars at 0.5 are only 10 euro.
    assert.match(apply('from-anna', { dollars: 20 }), /That is more than is still open/);
    assert.match(raw(`'[{"account_uid":"${ACC_B}","entry_reference":"of-b","amount":20}]'`), /Payment not found/);
    for (const name of ['', '  ', 'Not assigned', 'not ASSIGNED ']) {
      assert.match(apply('from-anna', { lunch: 20 }, name), /Contact required/);
      assert.match(preview('from-anna', name), /Contact required/);
    }
    assert.match(apply('from-anna', { lunch: 20 }, 'x'.repeat(101)), /Contact name too long/);
    assert.match(apply('from-anna', { lunch: 20 }, 'Anna', B), /Payment not found/);
    assert.match(preview('from-anna', 'Anna', B), /Payment not found/);

    came('small', 25);
    assert.match(apply('small', { hotel: 20, lunch: 10 }), /more than this payment/);
    assert.deepStrictEqual([shares('hotel'), shares('lunch')], ['Anna 30-0=30', 'Anna 20-0=20'], 'a refused choice writes nothing');

    ok(apply('from-anna', { lunch: 20 }));
    assert.match(apply('from-anna', { hotel: 20 }), /Payment already checked/);
    assert.match(preview('from-anna'), /Payment already checked/);
    assert.match(apply('other', { lunch: 1 }), /This share is already paid/);
    // Not money a person can pay back with: a refund of something bought.
    came('refund', 20, { refund_of: "'lunch'" });
    assert.match(apply('refund', { hotel: 20 }), /Payment not found/);
    assert.match(preview('refund'), /Payment not found/);
  });

  await t.test('an old bill with several names: the equal part of that person is paid when you confirm it', () => {
    clear();
    // How a split was saved before shares existed: a total and names, no part per person.
    pay('old-dinner', 90, { personal_amount: 30, owed_by: "'Anna, Ben'" });
    // A split refund that came in is money you owe Anna, not a share she can pay.
    pay('old-refund', 40, { personal_amount: 20, owed_by: "'Anna'", credit_debit_indicator: "'CRDT'" });
    came('from-anna', 30);
    const saved = () => ok(as(A, "select count(*) from public.payment_shares where entry_reference = 'old-dinner'"));

    const seen = JSON.parse(ok(preview('from-anna')));
    assert.deepStrictEqual(seen.shares.map((s) => [s.entry_reference, s.open, s.amount]), [['old-dinner', 30, 30]]);
    assert.match(apply('from-anna', { 'old-dinner': 31 }), /more than is still open/);
    assert.match(apply('from-anna', { 'old-refund': 20 }), /Payment not found/);
    assert.strictEqual(saved(), '0', 'looking and refusing leave the old bill alone');

    ok(apply('from-anna', { 'old-dinner': 30 }));
    assert.strictEqual(saved(), '2');
    assert.strictEqual(shares('old-dinner'), 'Anna 30-30=0, Ben 30-0=30');
    assert.strictEqual(settled('old-dinner'), 'f');
    came('from-ben', 30, { debtor_name: "'BEN VERDI'" });
    ok(apply('from-ben', { 'old-dinner': 30 }, 'Ben'));
    assert.strictEqual(settled('old-dinner'), 't', 'closed once both paid');
  });

  await t.test('the payer is remembered for the next payment, unless you say not to', () => {
    const links = () => ok(as(A, "select coalesce(string_agg(contact, ','), 'none') from public.payer_links"));
    twoBills();
    came('from-anna', 20);
    came('again', 5);
    ok(as(A, `select public.apply_payback('${BANK}', 'again', 'Anna', '[]'::jsonb, false)`));
    assert.strictEqual(links(), 'none');
    assert.strictEqual(JSON.parse(ok(apply('from-anna', { lunch: 20 }))).linked, true);
    assert.strictEqual(links(), 'Anna');
  });

  await t.test('undo takes back only that payback, and the payment gets its old type and category back', () => {
    clear();
    pay('hotel', 100);
    split('hotel', 50, { Anna: 50 });
    byHand('hotel', 'Anna', 5);
    came('first', 20);
    came('second', 25);
    // One the person set by hand, one the app chose.
    ok(as(A, "update public.transactions set category = 'Gifts', flow_type = 'income' where entry_reference = 'first'"));
    const kind = (ref) => ok(as(A, `select concat_ws('/', coalesce(category, '-'), coalesce(category_source, '-'), coalesce(flow_type, '-'),
      flow_source, coalesce(payback_contact, '-'), coalesce(payback_prior_flow, '-')) from public.transactions where entry_reference = '${ref}'`));
    const before = [kind('first'), kind('second')];
    const earned = income();

    ok(apply('first', { hotel: 20 }));
    ok(apply('second', { hotel: 25 }));
    assert.strictEqual(shares('hotel'), 'Anna 50-50=0');
    assert.strictEqual(settled('hotel'), 't');
    assert.strictEqual(income(), '0');

    assert.strictEqual(JSON.parse(ok(undo('first'))).reopened, 1);
    assert.strictEqual(shares('hotel'), 'Anna 50-30=20', 'the second payback and the part paid by hand stay');
    assert.strictEqual(settled('hotel'), 'f');
    assert.strictEqual(kind('first'), before[0]);

    ok(undo('second'));
    assert.strictEqual(shares('hotel'), 'Anna 50-5=45');
    assert.strictEqual(kind('second'), before[1]);
    assert.strictEqual(income(), earned);
    assert.match(undo('second'), /Payment not found/, 'only once');

    ok(apply('first', { hotel: 20 }));
    assert.match(undo('first', B), /Payment not found/);
    assert.strictEqual(shares('hotel'), 'Anna 50-25=25', 'and it can be recorded again');
  });

  await t.test('the one-click payback pays only that person on a bill with several people', () => {
    twoBills();
    pay('trip', 90, { booking_date: "'2027-01-08'" });
    split('trip', 30, { Anna: 25, Ben: 35 });
    came('in', 60);
    // 30 (hotel) and 20 (lunch) or 25 (trip): oldest first, whole shares, and it stops at the first that does not fit.
    const done = JSON.parse(ok(record('in')));
    assert.deepStrictEqual(done, { settled: ['hotel', 'trip'], settled_eur: 55, left_eur: 5, linked: true });
    assert.strictEqual(shares('hotel'), 'Anna 30-30=0');
    assert.strictEqual(settled('hotel'), 't');
    assert.strictEqual(shares('trip'), 'Anna 25-25=0, Ben 35-0=35');
    assert.strictEqual(settled('trip'), 'f', 'Ben still owes his part');
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20');
    assert.strictEqual(income(), '0');

    assert.match(undo('in', B), /Payment not found/);
    assert.strictEqual(JSON.parse(ok(undo('in'))).reopened, 2);
    assert.strictEqual(shares('hotel'), 'Anna 30-0=30');
    assert.strictEqual(shares('trip'), 'Anna 25-0=25, Ben 35-0=35');
    assert.strictEqual(settled('hotel'), 'f');
    assert.match(record('in', 'Anna', B), /Payment not found/);
  });

  await t.test('the one-click payback leaves an old bill with several names alone, and closes one with a single name whole', () => {
    clear();
    pay('old-trip', 90, { personal_amount: 30, owed_by: "'Anna, Ben'", booking_date: "'2027-01-02'" });
    pay('old-taxi', 20, { personal_amount: 10, owed_by: "'Anna'", booking_date: "'2027-01-03'" });
    came('in', 100);
    assert.deepStrictEqual(JSON.parse(ok(record('in'))), { settled: ['old-taxi'], settled_eur: 10, left_eur: 90, linked: true });
    assert.strictEqual(settled('old-trip'), 'f');
    assert.strictEqual(shares('old-trip'), 'Anna 30-0=30, Ben 30-0=30');
    assert.strictEqual(admin('select count(*) from public.payment_shares'), '0', 'old bills are not rewritten');
    ok(undo('in'));
    assert.strictEqual(settled('old-taxi'), 'f');
  });

  await t.test('a refund used only in part settles nothing, and takes the shares just paid back', () => {
    clear();
    pay('refund', 50, { credit_debit_indicator: "'CRDT'", personal_amount: 0, owed_by: "'Anna'", booking_date: "'2027-01-02'" });
    pay('lunch', 40);
    split('lunch', 20, { Anna: 20 });
    came('in', 5);
    assert.deepStrictEqual(JSON.parse(ok(record('in'))), { settled: [], settled_eur: 0, left_eur: 5, linked: true });
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20');
    assert.strictEqual(settled('lunch'), 'f');
    assert.strictEqual(settled('refund'), 'f');
    ok(undo('in'));

    // With enough bills to use the whole refund, both close and both open again.
    pay('hotel', 80, { booking_date: "'2027-01-11'" });
    split('hotel', 40, { Anna: 40 });
    came('in-2', 10);
    assert.deepStrictEqual(JSON.parse(ok(record('in-2'))), { settled: ['lunch', 'hotel'], settled_eur: 10, left_eur: 0, linked: false });
    assert.strictEqual(settled('refund'), 't');
    assert.strictEqual(shares('hotel'), 'Anna 40-40=0');
    assert.strictEqual(JSON.parse(ok(undo('in-2'))).reopened, 3);
    assert.strictEqual(settled('refund'), 'f');
    assert.strictEqual(shares('hotel'), 'Anna 40-0=40');
  });

  await t.test('removing the bank account the payback came in on keeps the share paid', () => {
    clear();
    pay('lunch', 60);
    split('lunch', 20, { Anna: 20, Ben: 20 });
    came('in', 20);
    ok(apply('in', { lunch: 20 }));
    admin(`delete from public.accounts where uid = '${BANK}'`);
    try {
      assert.strictEqual(admin("select count(*) from public.transactions where entry_reference = 'in'"), '0', 'the payback left with its account');
      assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20');
    } finally {
      admin(`insert into public.accounts (uid, user_id, currency, manual) values ('${BANK}', '${A}', 'EUR', true)`);
    }
  });

  // protects=a payment with a payback on it cannot be deleted, so the money never loses its bill; fails_when=the delete goes through, or a share paid by hand blocks it
  await t.test('a payment with a payback on it cannot be deleted until the payback is undone', () => {
    const { clear, pay, came, split, apply, record, undo, byHand } = world(db);
    clear();
    const del = (ref) => as(A, `update public.transactions set deleted_at = now() where entry_reference = '${ref}' returning 'deleted'`);
    const refused = /This payment has a payback on it\. Undo the payback first/;
    pay('lunch', 40); split('lunch', 20, { Anna: 20 });
    pay('dinner', 40); split('dinner', 20, { Anna: 20 });
    pay('taxi', 20, { personal_amount: 10, owed_by: "'Anna'" });
    came('in', 15);
    ok(apply('in', { lunch: 15 }));
    byHand('dinner', 'Anna', 20);

    assert.match(del('lunch'), refused, 'partly paid is enough');
    assert.match(as(A, 'update public.transactions set deleted_at = now()'), refused, 'also in a bulk delete');
    assert.strictEqual(admin('select count(*) from public.transactions where deleted_at is not null'), '0');
    assert.strictEqual(ok(del('dinner')), 'deleted', 'by hand is not a payback');

    ok(undo('in'));
    assert.strictEqual(ok(del('lunch')), 'deleted');

    // An old bill, settled whole by the one-click payback.
    came('in2', 10);
    ok(record('in2'));
    assert.match(del('taxi'), refused);
    assert.match(as(A, "update public.transactions set deleted_at = now() where entry_reference in ('in2', 'taxi')"), refused, 'also together with its payback');
    ok(undo('in2'));
    assert.strictEqual(ok(del('taxi')), 'deleted');

    // A payback that was deleted before leaves nothing to undo, so it does not hold the bill.
    came('in3', 20);
    pay('hotel', 40); split('hotel', 20, { Anna: 20 });
    ok(apply('in3', { hotel: 20 }));
    assert.match(as(A, "update public.transactions set deleted_at = now() where entry_reference in ('in3', 'hotel')"), refused, 'whichever row comes first');
    assert.strictEqual(ok(del('in3')), 'deleted');
    assert.strictEqual(ok(del('hotel')), 'deleted');
  });
});

// protects=paybacks recorded before the update can still be undone; fails_when=the new undo does not reopen a bill the old record_payback settled
test('a payback recorded before this update can still be undone', { skip }, (t) => {
  const db = fullChainDb('payback_before_shares', { upTo: '20270213000000_payback_on_shares' });
  t.after(db.drop);
  db.admin(seed);
  const { pay, came, apply, record, undo, settled, shares } = world(db);
  pay('taxi', 20, { personal_amount: 10, owed_by: "'Anna'" });
  pay('trip', 90, { personal_amount: 30, owed_by: "'Anna, Ben'" });
  came('in', 10, { category: "'Salary'" });
  assert.deepStrictEqual(JSON.parse(ok(record('in'))).settled, ['taxi']);
  const bills = () => db.admin("select string_agg(t::text, ';' order by entry_reference) from public.transactions t where entry_reference in ('taxi', 'trip')");
  const before = bills();
  // Every function with its rights, every trigger and every index.
  const schema = () => db.admin(`select string_agg(x, ';' order by x) from (
    select concat(pg_get_functiondef(oid), proacl) x from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f'
    union all select pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
    union all select indexdef from pg_indexes where schemaname = 'public') s`);
  const schemaBefore = schema();

  db.applySql('supabase/migrations/20270213000000_payback_on_shares.sql');
  assert.strictEqual(bills(), before, 'the update leaves existing bills as they are');
  assert.strictEqual(settled('taxi'), 't');
  assert.match(apply('in', { trip: 10 }), /Payment already checked/);

  assert.strictEqual(JSON.parse(ok(undo('in'))).reopened, 1);
  assert.strictEqual(settled('taxi'), 'f');
  assert.strictEqual(shares('taxi'), 'Anna 10-0=10');
  assert.strictEqual(db.admin("select concat_ws('/', category, coalesce(payback_contact, '-'), coalesce(settled_by_ref, '-')) from public.transactions where entry_reference = 'in'"), 'Salary/-/-');

  // And from now on it can be recorded the new way.
  ok(apply('in', { trip: 10 }));
  assert.strictEqual(shares('trip'), 'Anna 30-10=20, Ben 30-0=30');

  // Rolled back, everything is as it was and what was paid stays paid. Then the update can run again.
  db.applySql('supabase/rollbacks/20270213000000_payback_on_shares.down.sql');
  assert.strictEqual(schema(), schemaBefore);
  assert.strictEqual(shares('trip'), 'Anna 30-10=20, Ben 30-0=30');
  db.applySql('supabase/migrations/20270213000000_payback_on_shares.sql');
  ok(undo('in'));
  assert.strictEqual(shares('trip'), 'Anna 30-0=30, Ben 30-0=30');
});

// protects=two requests at once (two tabs, a double click) do not count the money twice; fails_when=the second does not wait for the first, or decides on what it read before waiting
test('two requests at the same time count the money once', { skip }, async (t) => {
  const name = 'payback_race';
  const db = fullChainDb(name);
  t.after(db.drop);
  const { admin } = db;
  admin(seed);
  const { clear, pay, came, split, shares } = world(db);

  // Two real connections: the first runs its call and holds its transaction open for two seconds.
  const dbName = `${name}_${process.pid}`;
  const dbUrl = process.env.RLS_TEST_DATABASE_URL.replace(/^(postgres(?:ql)?:\/\/[^/]*\/)[^?]*/, `$1${dbName}`);
  const session = (sql) => new Promise((resolve) => {
    const started = Date.now();
    execFile('psql', [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', `begin; set local role authenticated;
      set local request.jwt.claims = '{"sub":"${A}","role":"authenticated"}'; ${sql}; commit;`],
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

  const APPLY = (ref) => `select public.apply_payback('${BANK}', '${ref}', 'Anna', '[{"account_uid":"${ACC}","entry_reference":"lunch","amount":20}]'::jsonb)`;
  const RECORD = (ref) => `select public.record_payback('${BANK}', '${ref}', 'Anna', true)`;
  const DELETE = "update public.transactions set deleted_at = now() where entry_reference = 'lunch'";
  const start = (annaOwes) => {
    clear();
    pay('lunch', 40 + annaOwes);
    split('lunch', 20, { Anna: annaOwes, Ben: 20 });
    came('in', 20);
    came('in2', 20);
  };

  await t.test('the same payback twice: the second is refused', async () => {
    start(40);
    assert.match(await race(APPLY('in'), APPLY('in')), /Payment already checked/);
    assert.strictEqual(shares('lunch'), 'Anna 40-20=20, Ben 20-0=20');
  });

  await t.test('two paybacks on the same share: only the first one pays it', async () => {
    start(20);
    assert.match(await race(APPLY('in'), APPLY('in2')), /This share is already paid/);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20');
  });

  await t.test('the one-click payback at the same time as a chosen one: only the first one pays', async () => {
    start(20);
    assert.deepStrictEqual(JSON.parse(ok(await race(APPLY('in'), RECORD('in2')))).settled, []);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20');
  });

  await t.test('deleting the bill while it is being paid: refused', async () => {
    start(20);
    assert.match(await race(APPLY('in'), DELETE), /This payment has a payback on it/);
  });

  await t.test('paying a bill while it is being deleted: refused', async () => {
    start(20);
    assert.match(await race(DELETE, APPLY('in')), /Payment not found/);
    assert.strictEqual(admin("select count(*) from public.payback_uses"), '0');
  });
});
