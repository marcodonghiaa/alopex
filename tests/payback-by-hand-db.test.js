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
