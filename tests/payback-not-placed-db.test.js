// Money a payback brought in above every open share had nowhere to go: it was no income, but it lowered nothing
// either. 20270216000000_payback_not_placed lists it, puts it on a payment, sends it to Splitwise or dismisses
// it. Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
// protects=extra payback money lowers the spending it was for, once, and undo restores what was there; fails_when=it counts as income, is used twice, or undo leaves a wrong debt or spending behind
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
    clear: () => admin('delete from public.transactions; delete from public.payback_uses; delete from public.payer_links; delete from public.splitwise_balances; delete from public.splitwise_expenses; delete from public.fx_rates'),
    pay,
    // Money that came in on the bank account.
    came: (ref, amount, extra = {}) => pay(ref, amount, { account_uid: `'${BANK}'`, credit_debit_indicator: "'CRDT'", booking_date: "'2027-02-20'", debtor_name: "'ANNA ROSSI'", ...extra }),
    split: (ref, mine, shares) => ok(as(A, `select public.save_split('${ACC}', '${ref}', ${mine},
      '${JSON.stringify(Object.entries(shares).map(([person, amount]) => ({ person, amount })))}'::jsonb)`)),
    apply: (ref, shares, contact = 'Anna') => ok(as(A, `select public.apply_payback('${BANK}', '${ref}', '${contact}',
      '${JSON.stringify(Object.entries(shares).map(([bill, amount]) => ({ account_uid: ACC, entry_reference: bill, amount })))}'::jsonb)`)),
    record: (ref, contact = 'Anna') => ok(as(A, `select public.record_payback('${BANK}', '${ref}', '${contact}', true)`)),
    // Puts money of a payback on a payment: as much as fits, or the given amount.
    place: (ref, bill, amount = 'null', user = A) => as(user, `select public.place_payback('${BANK}', '${ref}', '${ACC}', '${bill}', ${amount})`),
    dismiss: (ref, user = A) => as(user, `select public.dismiss_payback('${BANK}', '${ref}')`),
    undo: (ref) => ok(as(A, `select public.undo_payback('${BANK}', '${ref}', false)`)),
    // "Anna 20-0=20": owes 20, paid 0, still open 20.
    shares: (ref) => ok(as(A, `select coalesce(string_agg(format('%s %s-%s=%s', person, trim_scale(owed), trim_scale(paid),
      trim_scale(open)), ', ' order by position), 'none') from public.person_shares where entry_reference = '${ref}'`)),
    // What the payment itself says about its split.
    bill: (ref) => ok(as(A, `select concat_ws('/', coalesce(trim_scale(personal_amount)::text, '-'), coalesce(owed_by, '-'), owed_settled,
      case when settled_at is null then 'no date' else 'date' end) from public.transactions where entry_reference = '${ref}'`)),
    // Spending per month, as the money views count it: "2027-01 100, 2027-02 5".
    spending: () => ok(as(A, `select coalesce(string_agg(m || ' ' || s, ', ' order by m), 'none') from (
      select to_char(booking_date, 'YYYY-MM') as m, trim_scale(-sum(personal_signed_amount_eur)) as s
        from public.v_transactions_eur where flow_type = 'spend' group by 1) x`)),
    income: () => ok(as(A, "select coalesce(trim_scale(sum(signed_amount_eur)), 0) from public.v_transactions_eur where flow_type = 'income'")),
  };
};

test('extra money on a payment', { skip }, async (t) => {
  const db = fullChainDb('payback_extra');
  t.after(db.drop);
  db.admin(seed);
  const { admin, as } = db;
  const { clear, pay, came, split, apply, record, place, undo, shares, bill, spending, income } = world(db);

  await t.test('Anna owes 20, sends 30, and the extra 10 was for a dinner of 50: the dinner counts for 40, in its own month', () => {
    clear();
    pay('lunch', 80, { booking_date: "'2027-02-10'" });
    split('lunch', 20, { Anna: 20, Ben: 20, Carla: 20 });
    pay('dinner', 50);
    came('from-anna', 30);
    assert.strictEqual(JSON.parse(apply('from-anna', { lunch: 20 })).not_placed, 10);
    assert.strictEqual(spending(), '2027-01 50, 2027-02 20');

    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'dinner'))), { placed: 10, not_placed: 0 });
    assert.strictEqual(spending(), '2027-01 40, 2027-02 20');
    assert.strictEqual(income(), '0');
    assert.strictEqual(shares('dinner'), 'Anna 10-10=0');
    assert.strictEqual(bill('dinner'), '40/Anna/t/date');
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20, Carla 20-0=20');
  });

  await t.test('undo takes the whole payback back: the dinner is as it was, never split, and the lunch is open again', () => {
    undo('from-anna');
    assert.strictEqual(bill('dinner'), '-/-/f/no date');
    assert.strictEqual(shares('dinner'), 'none');
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20');
    assert.strictEqual(spending(), '2027-01 50, 2027-02 20');
    assert.strictEqual(income(), '30');
  });

  await t.test('two paybacks with extra money on one payment: undoing one leaves the other, in any order', () => {
    for (const [first, second, left] of [['from-anna', 'from-ben', '45/Ben/t/date'], ['from-ben', 'from-anna', '40/Anna/t/date']]) {
      clear();
      pay('dinner', 50);
      came('from-anna', 10);
      came('from-ben', 5);
      apply('from-anna', {});
      apply('from-ben', {}, 'Ben');
      ok(place('from-anna', 'dinner'));
      ok(place('from-ben', 'dinner'));
      assert.strictEqual(shares('dinner'), 'Anna 10-10=0, Ben 5-5=0');
      assert.strictEqual(bill('dinner'), '35/Anna, Ben/t/date');
      undo(first);
      assert.strictEqual(bill('dinner'), left);
      undo(second);
      assert.strictEqual(bill('dinner'), '-/-/f/no date');
    }
  });

  await t.test('spending never goes below zero: what does not fit goes on another payment, or stays not placed', () => {
    clear();
    pay('coffee', 4);
    pay('dinner', 50);
    came('from-anna', 30);
    apply('from-anna', {});
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'coffee'))), { placed: 4, not_placed: 26 });
    assert.strictEqual(spending(), '2027-01 50');
    assert.match(place('from-anna', 'coffee'), /Nothing of your own part is left on this payment/);
    assert.match(place('from-anna', 'dinner', 27), /That is more than is left of this payback/);
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'dinner', 6))), { placed: 6, not_placed: 20 });
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'dinner', 5))), { placed: 5, not_placed: 15 });
    assert.strictEqual(bill('dinner'), '39/Anna/t/date');
    came('more', 60);
    apply('more', {});
    assert.match(place('more', 'dinner', 40), /That is more than fits on this payment/);
    assert.deepStrictEqual(JSON.parse(ok(place('more', 'dinner'))), { placed: 39, not_placed: 21 });
    assert.strictEqual(spending(), '2027-01 0');
    assert.match(place('from-anna', 'nothing'), /Payment not found/);
    for (const amount of [0, -1]) assert.match(place('from-anna', 'dinner', amount), /Choose an amount/);
    undo('more');
    undo('from-anna');
    assert.strictEqual(bill('dinner'), '-/-/f/no date');
    assert.strictEqual(bill('coffee'), '-/-/f/no date');
  });

  await t.test('on a payment that is split already: the others still owe their part, and undo gives the same split back', () => {
    clear();
    pay('trip', 90);
    split('trip', 50, { Ben: 40 });
    came('from-anna', 10);
    apply('from-anna', {});
    ok(place('from-anna', 'trip'));
    assert.strictEqual(shares('trip'), 'Ben 40-0=40, Anna 10-10=0');
    assert.strictEqual(bill('trip'), '40/Ben, Anna/f/no date');
    undo('from-anna');
    assert.strictEqual(shares('trip'), 'Ben 40-0=40');
    assert.strictEqual(bill('trip'), '50/Ben/f/no date');
  });

  await t.test('on a payment that person still owes on: their open part is paid first, the rest lowers yours', () => {
    clear();
    pay('trip', 90);
    split('trip', 30, { Anna: 20, Ben: 40 });
    came('from-anna', 25);
    came('again', 7);
    apply('from-anna', {});
    apply('again', {});
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'trip', 12))), { placed: 12, not_placed: 13 });
    assert.strictEqual(shares('trip'), 'Anna 20-12=8, Ben 40-0=40');
    assert.strictEqual(bill('trip'), '30/Anna, Ben/f/no date');
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'trip'))), { placed: 13, not_placed: 0 });
    assert.strictEqual(shares('trip'), 'Anna 25-25=0, Ben 40-0=40');
    assert.strictEqual(bill('trip'), '25/Anna, Ben/f/no date');
    ok(place('again', 'trip'));
    assert.strictEqual(shares('trip'), 'Anna 32-32=0, Ben 40-0=40');
    // What the first payback paid of the share opens again; the extra of the second stays.
    undo('from-anna');
    assert.strictEqual(shares('trip'), 'Anna 27-7=20, Ben 40-0=40');
    assert.strictEqual(bill('trip'), '23/Anna, Ben/f/no date');
    undo('again');
    assert.strictEqual(shares('trip'), 'Anna 20-0=20, Ben 40-0=40');
    assert.strictEqual(bill('trip'), '30/Anna, Ben/f/no date');
  });

  await t.test('a bill split before shares existed: the open equal part is paid, a settled one is not touched', () => {
    clear();
    pay('old-dinner', 90, { personal_amount: 30, owed_by: "'Anna, Ben'" });
    pay('old-taxi', 40, { personal_amount: 20, owed_by: "'Ben'", owed_settled: 'true', settled_at: "'2027-01-12'" });
    pay('old-hotel', 40, { personal_amount: 20 });
    came('from-anna', 35);
    apply('from-anna', {});
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'old-dinner'))), { placed: 35, not_placed: 0 });
    assert.strictEqual(shares('old-dinner'), 'Anna 35-35=0, Ben 30-0=30');
    assert.strictEqual(bill('old-dinner'), '25/Anna, Ben/f/no date');
    undo('from-anna');
    assert.strictEqual(shares('old-dinner'), 'Anna 30-0=30, Ben 30-0=30');
    assert.strictEqual(bill('old-dinner'), '30/Anna, Ben/f/no date');

    apply('from-anna', {});
    assert.match(place('from-anna', 'old-taxi'), /Reopen this split first/);
    assert.strictEqual(shares('old-taxi'), 'Ben 20-20=0');
    assert.match(place('from-anna', 'old-hotel'), /Name who owes this split first/);
    assert.strictEqual(shares('old-hotel'), 'Not assigned 20-0=20');
  });

  const cannotTake = {
    'a refunded payment': { flow_type: "'refunded'" },
    'a transfer': { flow_type: "'transfer'" },
    'linked to Splitwise': { import_batch_id: 'gen_random_uuid()' },
    'money that came in': { credit_debit_indicator: "'CRDT'" },
    'pending (the bank replaces that row, the money would be lost)': { pending: 'true' },
  };
  for (const [what, extra] of Object.entries(cannotTake)) {
    await t.test(`refused as the payment to put it on: ${what}`, () => {
      clear();
      pay('dinner', 50, extra);
      came('from-anna', 10);
      apply('from-anna', {});
      const before = bill('dinner');
      assert.match(place('from-anna', 'dinner'), /This payment cannot take money from a payback/);
      assert.strictEqual(bill('dinner'), before);
    });
  }

  await t.test('refused: a payment that is no payback, a deleted one, a name that cannot be on a split, another user', () => {
    clear();
    pay('dinner', 50);
    pay('gone', 50, { deleted_at: 'now()' });
    came('gift', 10);
    came('not-a-payback', 10);
    record('not-a-payback', '');
    came('comma', 10);
    record('comma', 'Rossi, Anna');
    came('nobody', 10);
    record('nobody', 'Not assigned');
    came('from-anna', 10);
    apply('from-anna', {});
    came('deleted', 10);
    apply('deleted', {});
    admin("update public.transactions set deleted_at = now() where entry_reference = 'deleted'");
    for (const ref of ['gift', 'not-a-payback', 'deleted', 'dinner']) assert.match(place(ref, 'dinner'), /Payment not found/, ref);
    assert.match(place('comma', 'dinner'), /A name cannot contain a comma/);
    assert.match(place('nobody', 'dinner'), /Contact required/);
    assert.match(place('from-anna', 'gone'), /Payment not found/);
    assert.match(place('from-anna', 'dinner', 'null', B), /Payment not found/);
    pay('of-b', 50, { account_uid: `'${ACC_B}'`, user_id: `'${B}'` });
    assert.match(as(A, `select public.place_payback('${BANK}', 'from-anna', '${ACC_B}', 'of-b')`), /Payment not found/);
    assert.strictEqual(bill('dinner'), '-/-/f/no date');
    ok(place('from-anna', 'dinner'));
    assert.match(place('from-anna', 'dinner'), /Nothing is left of this payback/);
  });

  await t.test('in another currency: the payback counts at its value on the day it arrived', () => {
    clear();
    pay('museum', 100, { currency: "'USD'" });
    pay('taxi', 40, { currency: "'USD'" });
    split('taxi', 10, { Anna: 30 });
    came('from-anna', 45);
    apply('from-anna', {});
    assert.match(place('from-anna', 'museum'), /There is no exchange rate for the day this payback arrived/);
    // One dollar is 0.50 euro when the bills were paid, 0.90 when the money came.
    admin("insert into public.fx_rates (date, currency, rate_to_eur) values ('2027-01-01', 'USD', 0.5), ('2027-02-20', 'USD', 0.9)");
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'taxi'))), { placed: 36, not_placed: 9 });
    assert.strictEqual(shares('taxi'), 'Anna 40-40=0');
    assert.strictEqual(bill('taxi'), '0/Anna/t/date', '27 euro are the 30 dollars Anna owed, 9 are the 10 of your part');
    assert.deepStrictEqual(JSON.parse(ok(place('from-anna', 'museum'))), { placed: 9, not_placed: 0 });
    assert.strictEqual(bill('museum'), '90/Anna/t/date');
    assert.strictEqual(spending(), '2027-01 45', '90 dollars at the rate of the day you paid');
    undo('from-anna');
    assert.strictEqual(bill('museum'), '-/-/f/no date');
    assert.strictEqual(bill('taxi'), '10/Anna/f/no date');
    assert.strictEqual(shares('taxi'), 'Anna 30-0=30');
  });

  await t.test('the buttons of the live site keep extra money where it is', () => {
    clear();
    pay('dinner', 50);
    came('from-anna', 10);
    apply('from-anna', {});
    ok(place('from-anna', 'dinner'));
    const edit = (set) => as(A, `update public.transactions set ${set} where entry_reference = 'dinner'`);
    assert.match(edit('personal_amount = null, owed_by = null'), /Part of this split was already paid/);
    assert.match(edit('deleted_at = now()'), /This payment has a payback on it/);
    ok(as(A, `select public.settle_splits('[{"account_uid":"${ACC}","entry_reference":"dinner"}]'::jsonb, false)`));
    assert.strictEqual(bill('dinner'), '40/Anna/t/date');
    // You can still split the rest with someone else; undo then takes only Anna's part off.
    split('dinner', 25, { Anna: 10, Ben: 15 });
    assert.strictEqual(shares('dinner'), 'Anna 10-10=0, Ben 15-0=15');
    undo('from-anna');
    assert.strictEqual(shares('dinner'), 'Ben 15-0=15');
    assert.strictEqual(bill('dinner'), '35/Ben/f/no date');
  });

  for (const undoneFirst of ['payback', 'import']) {
    await t.test(`a Splitwise import links the dinner afterwards; undone, the ${undoneFirst} first: the dinner is as it was`, () => {
      clear();
      pay('dinner', 50);
      came('from-anna', 10);
      apply('from-anna', {});
      ok(place('from-anna', 'dinner'));
      const batch = 'cccccccc-0000-0000-0000-000000000001';
      const row = { fingerprint: 'row', booking_date: '2027-01-10', description: 'Dinner', category: 'Dine Out', amount: 20, currency: 'EUR', linked_account_uid: ACC, linked_entry_reference: 'dinner' };
      ok(as(A, `select public.import_splitwise('${batch}', 'Trip', '2027-01-01', '2027-01-31', '${JSON.stringify([row])}'::jsonb, '[]'::jsonb)`));
      const undoImport = () => ok(as(A, `select public.undo_splitwise_import('${batch}')`));
      if (undoneFirst === 'payback') {
        undo('from-anna');
        assert.strictEqual(spending(), '2027-01 50', 'Anna\'s money is off again, also while the link is there');
        undoImport();
      } else {
        undoImport();
        assert.strictEqual(bill('dinner'), '40/Anna/t/date');
        undo('from-anna');
      }
      assert.strictEqual(bill('dinner'), '-/-/f/no date');
      assert.strictEqual(shares('dinner'), 'none');
    });
  }

  await t.test('Splitwise changes your part of the dinner after the import; payback and import undone: nothing of the split is left', () => {
    clear();
    pay('dinner', 50);
    came('from-anna', 10);
    apply('from-anna', {});
    ok(place('from-anna', 'dinner'));
    const batch = 'cccccccc-0000-0000-0000-000000000002';
    const row = { fingerprint: 'row', booking_date: '2027-01-10', description: 'Dinner', category: 'Dine Out', amount: 20, currency: 'EUR', linked_account_uid: ACC, linked_entry_reference: 'dinner' };
    ok(as(A, `select public.import_splitwise('${batch}', 'Trip', '2027-01-01', '2027-01-31', '${JSON.stringify([row])}'::jsonb, '[]'::jsonb)`));
    admin("update public.transactions set personal_amount = 25 where entry_reference = 'dinner'");
    undo('from-anna');
    assert.strictEqual(bill('dinner'), '25/-/f/no date', 'your part is what Splitwise says');
    ok(as(A, `select public.undo_splitwise_import('${batch}')`));
    assert.strictEqual(bill('dinner'), '-/-/f/no date');
    split('dinner', 25, { Ben: 25 });
  });

  await t.test('the bank lowers the payment below what the others owe: undo still works', () => {
    clear();
    pay('trip', 90);
    split('trip', 50, { Ben: 40 });
    ok(as(A, `select public.settle_share('${ACC}', 'trip', 'Ben', 10)`));
    came('from-anna', 10);
    apply('from-anna', {});
    ok(place('from-anna', 'trip'));
    admin("update public.transactions set amount = 30 where entry_reference = 'trip'");
    undo('from-anna');
    assert.strictEqual(shares('trip'), 'Ben 40-10=30');
    // Anna's name stays while the shares are above the payment: the next bank change of the amount corrects it.
    assert.strictEqual(bill('trip'), '0/Ben, Anna/f/no date');
  });

  await t.test('you change the split after the extra; undo takes only the extra off, and Anna owes what she owed before it', () => {
    clear();
    pay('dinner', 50);
    came('from-anna', 10);
    apply('from-anna', {});
    ok(place('from-anna', 'dinner'));
    split('dinner', 25, { Anna: 25 });
    assert.strictEqual(shares('dinner'), 'Anna 25-10=15');
    undo('from-anna');
    assert.strictEqual(shares('dinner'), 'Anna 15-0=15');
    assert.strictEqual(bill('dinner'), '35/Anna/f/no date');
  });

  await t.test('an amount with parts of a cent is refused', () => {
    clear();
    pay('dinner', 50);
    came('from-anna', 10);
    apply('from-anna', {});
    assert.match(place('from-anna', 'dinner', 0.004), /Choose an amount/);
    assert.match(place('from-anna', 'dinner', 5.005), /Choose an amount/);
    assert.strictEqual(shares('dinner'), 'none');
  });
});

test('the list of money not placed', { skip }, async (t) => {
  const db = fullChainDb('payback_list');
  t.after(db.drop);
  db.admin(seed);
  const { admin, as } = db;
  const { clear, pay, came, split, apply, record, place, dismiss, undo, shares, bill, spending, income } = world(db);
  // "from-anna Anna 10 of 30 EUR", oldest first.
  const list = (user = A) => ok(as(user, `select coalesce(string_agg(format('%s %s %s of %s %s', entry_reference, contact, trim_scale(not_placed),
    trim_scale(amount), currency), ', ' order by booking_date, entry_reference), 'nothing') from public.unplaced_paybacks()`));

  await t.test('extra money is listed until it is placed; skipping writes nothing, so it can be answered later', () => {
    clear();
    pay('lunch', 40);
    split('lunch', 20, { Anna: 20 });
    pay('dinner', 50);
    came('from-anna', 30);
    came('salary', 1000);
    assert.strictEqual(list(), 'nothing');
    apply('from-anna', { lunch: 20 });
    assert.strictEqual(list(), 'from-anna Anna 10 of 30 EUR');
    assert.strictEqual(list(), 'from-anna Anna 10 of 30 EUR');
    assert.strictEqual(list(B), 'nothing');
    ok(place('from-anna', 'dinner', 4));
    assert.strictEqual(list(), 'from-anna Anna 6 of 30 EUR');
    ok(place('from-anna', 'dinner'));
    assert.strictEqual(list(), 'nothing');
    undo('from-anna');
    assert.strictEqual(list(), 'nothing', 'an ordinary payment again');
  });

  await t.test('older paybacks are listed only if they lowered no debt', () => {
    clear();
    pay('old-taxi', 20, { personal_amount: 10, owed_by: "'Anna'" });
    pay('dinner', 50);
    came('closed-a-bill', 100, { booking_date: "'2027-02-01'" });
    record('closed-a-bill');
    assert.strictEqual(bill('old-taxi'), '10/Anna/t/date');
    came('closed-nothing', 30, { booking_date: "'2027-02-02'" });
    record('closed-nothing');
    came('not-a-payback', 5);
    record('not-a-payback', '');
    assert.strictEqual(list(), 'closed-nothing Anna 30 of 30 EUR');
    assert.match(place('closed-a-bill', 'dinner'), /Nothing is left of this payback/);
    assert.strictEqual(spending(), '2027-01 60', 'listing it applies nothing');
    ok(place('closed-nothing', 'dinner'));
    assert.strictEqual(list(), 'nothing');
    assert.strictEqual(spending(), '2027-01 30');
  });

  await t.test('a payback that closed an old bill and part of a newer one: both are taken off what is left', () => {
    clear();
    pay('old-taxi', 20, { personal_amount: 10, owed_by: "'Anna'" });
    pay('lunch', 40, { booking_date: "'2027-01-11'" });
    split('lunch', 20, { Anna: 20 });
    came('from-anna', 50);
    record('from-anna');
    assert.strictEqual(list(), 'from-anna Anna 20 of 50 EUR');
  });

  await t.test('dismissed: not asked again, still no income, nothing else changes; undo takes the whole payback back', () => {
    clear();
    pay('lunch', 40);
    split('lunch', 20, { Anna: 20 });
    pay('dinner', 50);
    came('from-anna', 30);
    apply('from-anna', { lunch: 20 });
    assert.match(dismiss('from-anna', B), /Payment not found/);
    assert.deepStrictEqual(JSON.parse(ok(dismiss('from-anna'))), { dismissed: 10 });
    assert.strictEqual(list(), 'nothing');
    assert.strictEqual(income(), '0');
    assert.strictEqual(spending(), '2027-01 70');
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0');
    assert.match(dismiss('from-anna'), /Nothing is left of this payback/);
    assert.match(place('from-anna', 'dinner'), /Nothing is left of this payback/);

    undo('from-anna');
    assert.strictEqual(income(), '30');
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20');
    apply('from-anna', { lunch: 20 });
    assert.strictEqual(list(), 'from-anna Anna 10 of 30 EUR', 'recorded again, it is asked again');

    came('gift', 5);
    assert.match(dismiss('gift'), /Payment not found/);
    assert.match(dismiss('lunch'), /Payment not found/);
  });

  await t.test('an old payback can be dismissed too', () => {
    clear();
    came('old', 30);
    record('old');
    ok(dismiss('old'));
    assert.strictEqual(list(), 'nothing');
    undo('old');
    assert.strictEqual(income(), '30');
  });
});

test('money sent on to Splitwise', { skip }, async (t) => {
  const db = fullChainDb('payback_to_splitwise');
  t.after(db.drop);
  db.admin(seed);
  const { admin, as } = db;
  const { clear, pay, came, split, apply, place, dismiss, undo, shares, spending, income } = world(db);
  // Imports a group's balances from a file: { Anna: 30 } means Anna owes you 30 there.
  const balances = (group, owes, { currency = 'EUR', basis = 'pairwise' } = {}) => ok(as(A, `select public.save_splitwise_balances('${group}', '${JSON.stringify([
    { person: 'Me', balance: Object.values(owes).reduce((a, b) => a + b, 0), currency, is_me: true, basis },
    ...Object.entries(owes).map(([person, owed]) => ({ person, balance: -owed, currency, is_me: false, basis }))])}'::jsonb)`));
  const send = (ref, amount = 'null', user = A) => as(user, `select public.place_payback('${BANK}', '${ref}', p_amount => ${amount}, p_splitwise => true)`);
  // For each payback in the list: money left, open on Alopex bills, and what can go to Splitwise.
  const offer = (user = A) => ok(as(user, `select coalesce(string_agg(format('%s: %s left, %s on bills, %s to Splitwise', entry_reference, trim_scale(not_placed),
    trim_scale(on_bills), trim_scale(to_splitwise)), '; ' order by booking_date, entry_reference), 'nothing') from public.unplaced_paybacks()`));

  await t.test('Alopex bills first, then Splitwise, up to what Anna owes there; the rest stays not placed', () => {
    clear();
    balances('Trip', { Anna: 15, Ben: 40 });
    pay('lunch', 40);
    split('lunch', 20, { Anna: 20 });
    came('from-anna', 45);
    apply('from-anna', {});
    assert.strictEqual(offer(), 'from-anna: 45 left, 20 on bills, 15 to Splitwise');
    assert.strictEqual(offer(B), 'nothing');
    assert.match(send('from-anna', 16), /That is more than can go to Splitwise/);
    assert.match(send('from-anna', 5, B), /Payment not found/);
    ok(place('from-anna', 'lunch', 20));
    assert.deepStrictEqual(JSON.parse(ok(send('from-anna'))), {
      placed: 15, not_placed: 10, splitwise: [{ group_name: 'Trip', currency: 'EUR', amount: 15 }],
    });
    assert.strictEqual(offer(), 'from-anna: 10 left, 0 on bills, 0 to Splitwise');
    assert.match(send('from-anna'), /This person owes nothing more in Splitwise/);
    assert.strictEqual(income(), '0');
    assert.strictEqual(spending(), '2027-01 20', 'money for Splitwise lowers no spending');
    assert.strictEqual(admin("select -balance from public.splitwise_balances where person = 'Anna'"), '15', 'only an import changes the balance');
  });

  await t.test('money an open Alopex bill can take does not go to Splitwise', () => {
    clear();
    balances('Trip', { Anna: 15 });
    pay('lunch', 40);
    split('lunch', 20, { Anna: 20 });
    came('from-anna', 18);
    apply('from-anna', {});
    assert.strictEqual(offer(), 'from-anna: 18 left, 20 on bills, 0 to Splitwise');
    assert.match(send('from-anna'), /This person still owes on a bill in Alopex/);
  });

  // A file import: the expenses, with the settle-up that is Anna's payment, and then the new balances.
  let batches = 0;
  const importFile = (group, owes, settleUp) => {
    const batch = `cccccccc-0000-0000-0000-${String(++batches).padStart(12, '0')}`;
    const rows = settleUp ? [{ fingerprint: `row-${batches}`, booking_date: '2027-02-20', description: 'Payment', category: 'Travel', amount: 1, currency: 'EUR', linked_account_uid: BANK, linked_entry_reference: settleUp }] : [];
    ok(as(A, `select public.import_splitwise('${batch}', '${group}', '2027-02-01', '2027-02-28', '${JSON.stringify(rows)}'::jsonb, '[]'::jsonb)`));
    balances(group, owes);
  };

  await t.test('the next import brings the new balance and does not count the money twice', () => {
    clear();
    balances('Trip', { Anna: 30 });
    came('first', 20);
    apply('first', {});
    ok(send('first'));
    came('second', 50, { booking_date: "'2027-02-21'" });
    apply('second', {});
    assert.strictEqual(offer(), 'second: 50 left, 0 on bills, 10 to Splitwise', 'the 20 sent before are taken off');

    importFile('Trip', { Anna: 10 }, 'first');
    assert.strictEqual(offer(), 'second: 50 left, 0 on bills, 10 to Splitwise', 'the new balance has the 20 in it already');
    assert.strictEqual(income(), '0');
    undo('first');
    assert.strictEqual(income(), '20');
    assert.strictEqual(offer(), 'second: 50 left, 0 on bills, 10 to Splitwise');
  });

  await t.test('several groups: importing one does not forget what was sent to the other', () => {
    clear();
    balances('Home', { Anna: 20 });
    balances('Trip', { Anna: 30 });
    came('first', 45);
    apply('first', {});
    assert.deepStrictEqual(JSON.parse(ok(send('first'))).splitwise,
      [{ group_name: 'Home', currency: 'EUR', amount: 20 }, { group_name: 'Trip', currency: 'EUR', amount: 25 }]);
    came('second', 60, { booking_date: "'2027-02-21'" });
    apply('second', {});
    assert.strictEqual(offer(), 'second: 60 left, 0 on bills, 5 to Splitwise');
    importFile('Home', { Anna: 8 });
    assert.strictEqual(offer(), 'second: 60 left, 0 on bills, 13 to Splitwise');
    undo('first');
    assert.strictEqual(offer(), 'second: 60 left, 0 on bills, 38 to Splitwise');
  });

  await t.test('a balance in another currency, one you owe, and one that does not say who owes whom', () => {
    clear();
    balances('Old', { Anna: 99 }, { basis: 'group' });
    balances('Theirs', { Anna: -12 });
    balances('No rate', { Anna: 7 }, { currency: 'CHF' });
    balances('States', { Anna: 20 }, { currency: 'USD' });
    admin("insert into public.fx_rates (date, currency, rate_to_eur) values ('2027-01-01', 'USD', 0.5), ('2027-02-20', 'USD', 0.9)");
    came('from-anna', 30);
    apply('from-anna', {}, ' anna ');
    assert.strictEqual(offer(), 'from-anna: 30 left, 0 on bills, 18 to Splitwise');
    assert.deepStrictEqual(JSON.parse(ok(send('from-anna', 9))), { placed: 9, not_placed: 21, splitwise: [{ group_name: 'States', currency: 'USD', amount: 10 }] });
    assert.deepStrictEqual(JSON.parse(ok(send('from-anna'))), { placed: 9, not_placed: 12, splitwise: [{ group_name: 'States', currency: 'USD', amount: 10 }] });
    ok(dismiss('from-anna'));
    assert.strictEqual(offer(), 'nothing');
    assert.match(as(A, `select public.place_payback('${BANK}', 'from-anna', '${ACC}', 'x', null, true)`), /Nothing is left of this payback/);
    undo('from-anna');
    apply('from-anna', {});
    assert.strictEqual(offer(), 'from-anna: 30 left, 0 on bills, 18 to Splitwise');
    assert.match(as(A, `select public.place_payback('${BANK}', 'from-anna', '${ACC}', 'x', null, true)`), /Choose a payment or Splitwise, not both/);
    assert.match(as(A, `select public.place_payback('${BANK}', 'from-anna')`), /Payment not found/);
  });
});

// protects=a double tap or two tabs never use the same money twice; fails_when=the second request does not wait for the first, or decides on what it read before waiting
test('two answers at the same time use the money once', { skip }, async (t) => {
  const name = 'payback_extra_race';
  const db = fullChainDb(name);
  t.after(db.drop);
  db.admin(seed);
  const { clear, pay, came, apply, bill } = world(db);
  const dbUrl = process.env.RLS_TEST_DATABASE_URL.replace(/^(postgres(?:ql)?:\/\/[^/]*\/)[^?]*/, `$1${name}_${process.pid}`);
  const session = (sql) => new Promise((resolve) => {
    execFile('psql', [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', `begin; set local role authenticated;
      set local request.jwt.claims = '{"sub":"${A}","role":"authenticated"}'; ${sql}; commit;`],
    (err, out, errOut) => resolve(err ? `ERROR ${errOut}` : out.trim()));
  });
  // The first runs its call and keeps its transaction open for a second; the second starts meanwhile.
  const race = async (first, second) => {
    const one = session(`${first}; select pg_sleep(1)`);
    for (let i = 0; db.admin(`select count(*) from pg_stat_activity where datname = '${name}_${process.pid}' and wait_event = 'PgSleep'`) === '0'; i += 1) {
      assert.ok(i < 100, 'the first connection never got going');
      await new Promise((r) => setTimeout(r, 20));
    }
    const two = await session(second);
    ok(await one);
    return two;
  };
  const PLACE = (on) => `select public.place_payback('${BANK}', 'from-anna', '${ACC}', '${on}')`;
  const DISMISS = `select public.dismiss_payback('${BANK}', 'from-anna')`;
  const start = () => { clear(); pay('dinner', 50); pay('taxi', 50); came('from-anna', 10); apply('from-anna', {}); };

  for (const [what, second] of [['placed on two payments', PLACE('taxi')], ['placed and dismissed', DISMISS]]) {
    await t.test(what, async () => {
      start();
      assert.match(await race(PLACE('dinner'), second), /Nothing is left of this payback/);
      assert.strictEqual(bill('dinner'), '40/Anna/t/date');
      assert.strictEqual(bill('taxi'), '-/-/f/no date');
    });
  }
});

// Every function with its rights, and every view, column, constraint, trigger, index and policy.
const schemaOf = (admin) => admin(`select string_agg(x, '~~~' order by x) from (
  select concat('function ', pg_get_functiondef(oid), proacl) x from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f'
  union all select concat('column ', table_name, '.', column_name, ' ', data_type, ' ', column_default, ' ', is_nullable) from information_schema.columns where table_schema = 'public'
  union all select concat('view ', viewname, definition) from pg_views where schemaname = 'public'
  union all select concat('table ', relname, relacl, relrowsecurity) from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'v')
  union all select concat('constraint ', conrelid::regclass, conname, pg_get_constraintdef(oid), convalidated) from pg_constraint where connamespace = 'public'::regnamespace
  union all select concat('trigger ', pg_get_triggerdef(t.oid)) from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
  union all select concat('index ', indexdef) from pg_indexes where schemaname = 'public'
  union all select concat('policy ', tablename, policyname, cmd, qual, with_check, roles) from pg_policies where schemaname = 'public') s`);
const missing = (from, to) => { const has = new Set(to.split('~~~')); return from.split('~~~').filter((x) => !has.has(x)); };
const same = (now, before) => assert.deepStrictEqual({ added: missing(now, before), lost: missing(before, now) }, { added: [], lost: [] });

// protects=the rollbacks from this change down to payment shares work in order, with paybacks recorded; fails_when=one leaves a function, column or right behind, or a debt nobody owes
test('rolled back', { skip }, async (t) => {
  const CHAIN = ['20270212000000_payment_shares', '20270213000000_payback_on_shares', '20270214000000_uncounted_credits',
    '20270215000000_payback_by_hand', '20270216000000_payback_not_placed'];
  const NAME = CHAIN.at(-1);
  const db = fullChainDb('payback_rollback', { upTo: CHAIN[0] });
  t.after(db.drop);
  const { admin, as, applySql } = db;
  admin(seed);
  const { pay, came, split, apply, record, place, dismiss, undo, shares, bill, spending, income } = world(db);
  const up = (name) => applySql(`supabase/migrations/${name}.sql`);
  const down = (name) => applySql(`supabase/rollbacks/${name}.down.sql`);
  const schemas = CHAIN.map((name) => { const before = schemaOf(admin); up(name); return before; });

  pay('lunch', 80);
  split('lunch', 20, { Anna: 20, Ben: 40 });
  for (const ref of ['dinner', 'cinema']) pay(ref, 50);
  pay('trip', 90);
  split('trip', 50, { Ben: 40 });
  pay('old-taxi', 20, { personal_amount: 10, owed_by: "'Dora'" });
  admin(`insert into public.splitwise_balances (user_id, group_name, person, balance, currency, basis) values ('${A}', 'Trip', 'Anna', -5, 'EUR', 'pairwise')`);
  came('from-anna', 40);
  apply('from-anna', { lunch: 20 });
  ok(place('from-anna', 'dinner', 6));
  ok(place('from-anna', 'trip', 4));
  ok(as(A, `select public.place_payback('${BANK}', 'from-anna', p_splitwise => true)`));
  ok(dismiss('from-anna'));
  came('from-ben', 85);
  record('from-ben', 'Ben');
  ok(place('from-ben', 'trip'));
  came('from-dora', 10);
  record('from-dora', 'Dora');
  came('from-carla', 7);
  apply('from-carla', {}, 'Carla');
  ok(place('from-carla', 'cinema'));
  undo('from-carla');
  // Extra money on a payment that Splitwise gave another own part since.
  pay('concert', 50);
  came('from-eva', 10);
  apply('from-eva', {}, 'Eva');
  ok(place('from-eva', 'concert'));
  const batch = 'cccccccc-0000-0000-0000-000000000003';
  admin(`update public.transactions set import_batch_id = '${batch}', personal_amount = 25 where entry_reference = 'concert'`);

  await t.test('applying it twice changes nothing', () => {
    const [before, rows] = [schemaOf(admin), admin('select string_agg(u::text, \';\' order by id) from public.payback_uses u')];
    up(NAME);
    same(schemaOf(admin), before);
    assert.strictEqual(admin('select string_agg(u::text, \';\' order by id) from public.payback_uses u'), rows);
  });

  await t.test('this one: extra money comes off the payments, what paid a share stays, and undo still works', () => {
    assert.strictEqual(bill('dinner'), '44/Anna/t/date');
    assert.strictEqual(shares('trip'), 'Ben 45-45=0, Anna 4-4=0');
    down(NAME);
    same(schemaOf(admin), schemas[4]);
    assert.strictEqual(bill('dinner'), '-/-/f/no date');
    assert.strictEqual(shares('trip'), 'Ben 40-40=0');
    assert.strictEqual(bill('trip'), '50/Ben/t/date');
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 40-40=0');
    assert.strictEqual(income(), '7');
    undo('from-anna');
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 40-40=0');
    assert.strictEqual(bill('dinner'), '-/-/f/no date');
    apply('from-anna', { lunch: 20 });
  });

  await t.test('a payment Splitwise changed since keeps that own part, and nothing of the extra', () => {
    assert.strictEqual(bill('concert'), '25/-/f/no date');
    ok(as(A, `select public.undo_splitwise_import('${batch}')`));
    assert.strictEqual(bill('concert'), '-/-/f/no date');
    admin("delete from public.transactions where entry_reference = 'concert'");
  });

  await t.test('and then every older one, back to before shares existed', () => {
    for (const i of [3, 2, 1, 0]) {
      down(CHAIN[i]);
      same(schemaOf(admin), schemas[i]);
    }
    // Paybacks are still paybacks, and "my part" of each payment is what it was.
    assert.strictEqual(income(), '7');
    assert.strictEqual(spending(), '2027-01 180');
    for (const [ref, is] of [['lunch', '20/Anna, Ben/t/date'], ['trip', '50/Ben/t/date'], ['old-taxi', '10/Dora/t/date'], ['dinner', '-/-/f/no date']]) assert.strictEqual(bill(ref), is);
  });

  await t.test('and all of it can be applied again', () => {
    CHAIN.forEach((name, i) => { same(schemaOf(admin), schemas[i]); up(name); });
    ok(as(A, 'select * from public.unplaced_paybacks()'));
  });
});
