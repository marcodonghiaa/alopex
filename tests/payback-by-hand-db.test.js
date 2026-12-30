// Only money that counted as income could be a payback, only in the currency of the bill, and importing the
// Splitwise file afterwards took its Undo away. 20270215000000_payback_by_hand also takes a payment wrongly
// marked as a transfer, compares currencies, and leaves a payback out of an import. Real Postgres, every
// migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
// protects=the right payments can be a payback, in any currency, and an import never damages one; fails_when=undo loses what the payment was, a debt closes at the wrong value, or a payback is counted twice
const test = require('node:test');
const assert = require('node:assert');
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

test('a payback marked by hand', { skip }, async (t) => {
  const db = fullChainDb('payback_by_hand');
  t.after(db.drop);
  const { admin, as } = db;
  admin(seed);
  const { clear, pay, came, split, preview, apply, record, undo, byHand, shares, settled, income } = world(db);
  // What the payment counts as, and who decided it: "transfer rule".
  const flow = (ref) => admin(`select coalesce(flow_type, 'none') || ' ' || coalesce(flow_source, 'none') from public.transactions where entry_reference = '${ref}'`);

  await t.test('a payment the app marked as a transfer is accepted; undo makes it that transfer again', () => {
    clear();
    pay('lunch', 80);
    split('lunch', 20, { Anna: 20, Ben: 20, Carla: 20 });
    came('from-anna', 20, { flow_type: "'transfer'", flow_source: "'rule'" });

    assert.deepStrictEqual(suggested(preview('from-anna')), { lunch: 20 });
    assert.strictEqual(JSON.parse(ok(apply('from-anna', { lunch: 20 }))).not_placed, 0);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20, Carla 20-0=20');
    assert.strictEqual(flow('from-anna'), 'transfer user', 'the app no longer changes it by itself');
    assert.strictEqual(income(), '0');

    ok(undo('from-anna'));
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20');
    assert.strictEqual(flow('from-anna'), 'transfer rule');
  });

  await t.test('a transfer the user marked by hand comes back as theirs', () => {
    clear();
    pay('lunch', 80);
    split('lunch', 20, { Anna: 20, Ben: 20, Carla: 20 });
    came('from-anna', 20);
    ok(as(A, "update public.transactions set flow_type = 'transfer' where entry_reference = 'from-anna'"));

    ok(apply('from-anna', { lunch: 20 }));
    ok(undo('from-anna'));
    assert.strictEqual(flow('from-anna'), 'transfer user');
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20');
  });

  const refused = {
    'pending (the bank replaces that row, the payback would be lost)': { pending: 'true' },
    'a refund': { refund_of: "'lunch'" },
    'a split payment': { personal_amount: 5 },
    'linked to Splitwise': { import_batch_id: 'gen_random_uuid()' },
    'money from an own account': { flow_type: "'transfer'", flow_source: "'own_account'" },
    'from an account the bank says is the user\'s': { own_counterparty: 'true' },
    'half of a transfer between own accounts': { flow_type: "'transfer'", flow_source: "'pair'" },
    'a sale found in a broker file': { flow_type: "'transfer'", flow_source: "'broker'" },
    'answered as own money': { flow_type: "'transfer'", flow_source: "'answer'", credit_answer: "'own_money'" },
    'answered as a sold investment': { flow_type: "'transfer'", flow_source: "'answer'", credit_answer: "'sold_investment'" },
  };
  for (const [what, extra] of Object.entries(refused)) {
    await t.test(`refused: ${what}`, () => {
      clear();
      pay('lunch', 80);
      split('lunch', 20, { Anna: 20, Ben: 20, Carla: 20 });
      came('from-anna', 20, extra);
      const before = flow('from-anna');

      assert.match(preview('from-anna'), /ERROR: .*Payment not found/);
      assert.match(apply('from-anna', { lunch: 20 }), /ERROR: .*Payment not found/);
      assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20, Carla 20-0=20');
      assert.strictEqual(flow('from-anna'), before);
    });
  }

  await t.test('refused: a transfer between own accounts the user confirmed', () => {
    clear();
    pay('lunch', 80);
    split('lunch', 20, { Anna: 20, Ben: 20, Carla: 20 });
    came('from-anna', 20);
    pay('sent', 20, { booking_date: "'2027-01-20'" });
    const pair = admin(`insert into public.transfer_pairs (user_id, out_account_uid, out_ref, in_account_uid, in_ref)
      values ('${A}', '${ACC}', 'sent', '${BANK}', 'from-anna') returning id`).split('\n')[0];
    admin("update public.transactions set flow_type = 'transfer', flow_source = 'pair' where entry_reference in ('sent', 'from-anna')");
    ok(as(A, `select public.resolve_transfer_pair('${pair}', true)`));
    assert.strictEqual(flow('from-anna'), 'transfer user');

    assert.match(preview('from-anna'), /ERROR: .*Payment not found/);
    assert.match(apply('from-anna', { lunch: 20 }), /ERROR: .*Payment not found/);
  });

  await t.test('a confirmed transfer the user changed to income since is accepted', () => {
    ok(as(A, "update public.transactions set flow_type = 'income' where entry_reference = 'from-anna'"));
    assert.deepStrictEqual(suggested(preview('from-anna')), { lunch: 20 });
  });
});

test('a payback in a foreign currency', { skip }, async (t) => {
  const db = fullChainDb('payback_currencies');
  t.after(db.drop);
  const { admin, as } = db;
  admin(seed);
  const { clear, pay, came, split, preview, apply, undo, shares, settled } = world(db);
  // On the arrival day (20 January, no rate of its own) one dollar is worth 0.90 euro, from the 18th.
  const rates = () => admin(`delete from public.fx_rates; insert into public.fx_rates (date, currency, rate_to_eur) values
    ('2027-01-10', 'USD', 0.8), ('2027-01-18', 'USD', 0.9), ('2027-01-21', 'USD', 0.5)`);
  // Anna owes 20 dollars, worth 18 euro on the arrival day.
  const dollarLunch = () => {
    clear();
    rates();
    pay('lunch', 80, { currency: "'USD'" });
    split('lunch', 40, { Anna: 20, Ben: 20 });
  };
  // What the preview says about the first share: open value in the payback's currency, suggested amount, question.
  const offer = (ref) => {
    const p = JSON.parse(ok(preview(ref)));
    const [s] = p.shares;
    return { open: s.open, value: s.open_value, amount: s.amount, ask: s.ask_paid_in_full, not_placed: p.not_placed };
  };
  // Answers "paid in full?" with yes.
  const paidInFull = (ref, amount) => as(A, `select public.apply_payback('${BANK}', '${ref}', 'Anna',
    '${JSON.stringify([{ account_uid: ACC, entry_reference: 'lunch', amount, paid_in_full: true }])}'::jsonb)`);

  await t.test('bill and payback in the same foreign currency are compared in that currency, with no rate needed', () => {
    dollarLunch();
    admin('delete from public.fx_rates');
    came('from-anna', 20, { currency: "'USD'" });
    assert.deepStrictEqual(suggested(preview('from-anna')), { lunch: 20 });
    assert.strictEqual(JSON.parse(ok(apply('from-anna', { lunch: 20 }))).not_placed, 0);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20');
  });

  await t.test('a bill in another currency is worth its value on the day the payback arrived', () => {
    dollarLunch();
    came('from-anna', 18);
    assert.deepStrictEqual(offer('from-anna'), { open: 20, value: 18, amount: 18, ask: false, not_placed: 0 });
    assert.strictEqual(JSON.parse(ok(apply('from-anna', { lunch: 18 }))).not_placed, 0);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20');
    ok(undo('from-anna'));
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20');
  });

  await t.test('no known rate: the bill is not suggested, and picking it is refused', () => {
    dollarLunch();
    admin('delete from public.fx_rates');
    came('from-anna', 18);
    assert.deepStrictEqual(JSON.parse(ok(preview('from-anna'))).shares, []);
    assert.match(apply('from-anna', { lunch: 18 }), /There is no exchange rate for the day this payback arrived/);
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20');
  });

  await t.test('up to 3% short: asks "paid in full?", and yes closes the debt and ignores the difference', () => {
    dollarLunch();
    came('from-anna', 17.46); // 3% of 18 is 0.54: exactly the limit
    assert.deepStrictEqual(offer('from-anna'), { open: 20, value: 18, amount: 17.46, ask: true, not_placed: 0 });
    assert.strictEqual(JSON.parse(ok(paidInFull('from-anna', 17.46))).not_placed, 0);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20');
    ok(undo('from-anna'));
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20', 'undo also takes back the ignored difference');
  });

  await t.test('answering no leaves the difference open', () => {
    dollarLunch();
    came('from-anna', 17.5);
    ok(apply('from-anna', { lunch: 17.5 })); // 17.50 euro at 0.90 are 19.44 dollars
    assert.strictEqual(shares('lunch'), 'Anna 20-19.44=0.56, Ben 20-0=20');
  });

  await t.test('more than 3% short, or in the same currency: no question, and a yes is refused', () => {
    dollarLunch();
    came('from-anna', 17.45);
    assert.deepStrictEqual(offer('from-anna'), { open: 20, value: 18, amount: 17.45, ask: false, not_placed: 0 });
    assert.match(paidInFull('from-anna', 17.45), /The difference is too big to count as paid in full/);
    came('in-dollars', 19.9, { currency: "'USD'" });
    assert.deepStrictEqual(offer('in-dollars'), { open: 20, value: 20, amount: 19.9, ask: false, not_placed: 0 });
    assert.match(paidInFull('in-dollars', 19.9), /Only a payment in another currency can be counted as paid in full/);
    assert.strictEqual(shares('lunch'), 'Anna 20-0=20, Ben 20-0=20', 'a refused answer writes nothing');
  });

  await t.test('up to 3% too much: yes ignores that too and nothing is left "not placed", no leaves it not placed', () => {
    // What later screens subtract from the payback to find the money that is not placed.
    const placed = () => as(A, "select sum(payback_amount) from public.payback_uses where payback_ref = 'from-anna'");
    dollarLunch();
    came('from-anna', 18.54); // 0.54 above 18: exactly the limit
    assert.deepStrictEqual(offer('from-anna'), { open: 20, value: 18, amount: 18, ask: true, not_placed: 0.54 });
    assert.strictEqual(JSON.parse(ok(paidInFull('from-anna', 18))).not_placed, 0);
    assert.strictEqual(shares('lunch'), 'Anna 20-20=0, Ben 20-0=20');
    assert.strictEqual(placed(), '18.54');
    ok(undo('from-anna'));
    assert.strictEqual(JSON.parse(ok(apply('from-anna', { lunch: 18 }))).not_placed, 0.54);
    assert.strictEqual(placed(), '18');

    dollarLunch();
    came('from-anna', 18.55);
    assert.deepStrictEqual(offer('from-anna'), { open: 20, value: 18, amount: 18, ask: false, not_placed: 0.55 });
    assert.match(paidInFull('from-anna', 18), /The difference is too big to count as paid in full/);
  });
});
