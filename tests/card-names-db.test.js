// Trade Republic's bank rows carry no shop name. The card payments of its CSV are kept in
// broker_card_payments and only name the bank row that moved the same money.
// Runs on a real Postgres:
//   RLS_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres node --test tests/card-names-db.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const url = process.env.RLS_TEST_DATABASE_URL;
const skip = url ? false : 'set RLS_TEST_DATABASE_URL to run';
const MIGRATION = 'supabase/migrations/20270217000000_card_names.sql';
const ROLLBACK = 'supabase/rollbacks/20270217000000_card_names.down.sql';
const MIGRATIONS = fs.readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql')).sort();

const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const TR = 'aaaaaaaa-1111-0000-0000-000000000001'; // the broker account
const BANK = 'aaaaaaaa-1111-0000-0000-000000000002';
const TRB = 'bbbbbbbb-1111-0000-0000-000000000001';

const db = `card_names_${process.pid}`;
const dbUrl = () => url.replace(/^(postgres(?:ql)?:\/\/[^/]*\/)[^?]*/, `$1${db}`);
function psql(target, args) {
  return execFileSync('psql', [target, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
const admin = (q) => psql(dbUrl(), ['-c', q]);
function as(sub, q) {
  try {
    return psql(dbUrl(), ['-c', `begin; set local role authenticated; set local request.jwt.claims = '{"sub":"${sub}","role":"authenticated"}'; ${q}; commit;`]);
  } catch (e) {
    return `ERROR ${String(e.stderr)}`;
  }
}
const applySql = (file) =>
  execFileSync('psql', [dbUrl(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1'], {
    input: fs.readFileSync(file, 'utf8').replace(/^create extension if not exists (pg_net|pg_cron).*$/gm, ''),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const lit = (v) => (v === null || v === undefined ? 'null' : `'${String(v).replaceAll("'", "''")}'`);

/** One transaction as the sync stores it; by default card spend on the broker account. */
function tx(ref, over = {}) {
  const row = {
    entry_reference: ref, account_uid: TR, user_id: A, amount: 10, currency: 'EUR',
    credit_debit_indicator: 'DBIT', booking_date: daysAgo(20), flow_type: 'spend', flow_source: 'default',
    ...over,
  };
  admin(`insert into public.transactions (${Object.keys(row).join(', ')}) values (${Object.values(row).map(lit).join(', ')})`);
}
let n = 0;
/** One card payment of the CSV, saved as the dashboard saves it; amount keeps the CSV's sign. Returns its id. */
function card(name, amount, { date = daysAgo(20), who = A, external = `c-${++n}` } = {}) {
  return as(who, `insert into public.broker_card_payments (source, external_id, payment_date, amount_eur, name)
    values ('trade_republic', '${external}', '${date}', ${amount}, ${lit(name)})
    on conflict (user_id, source, external_id) do nothing returning id`);
}
const match = (who = A) => JSON.parse(as(who, 'select public.match_broker_rows()'));
const name = (ref) => admin(`select coalesce(broker_label, '-') from public.transactions where entry_reference = '${ref}'`);
const row = (ref) => JSON.parse(admin(`select to_jsonb(t) from public.transactions t where entry_reference = '${ref}'`));

test('Trade Republic card payments get the shop name from the CSV', { skip }, async (t) => {
  psql(url, ['-c', `create database ${db}`]);
  t.after(() => psql(url, ['-c', `drop database if exists ${db} with (force)`]));
  psql(dbUrl(), ['-f', 'supabase/tests/supabase-shim.sql', '-f', 'supabase/tests/full-schema-shim.sql']);
  for (const f of MIGRATIONS.filter((f) => f < MIGRATION.split('/').pop())) applySql(`supabase/migrations/${f}`);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.accounts (uid, user_id, currency, bank_name, manual) values
      ('${TR}', '${A}', 'EUR', 'Trade Republic', false), ('${BANK}', '${A}', 'EUR', 'Revolut', false),
      ('${TRB}', '${B}', 'EUR', 'Trade Republic', false);`);
  applySql(MIGRATION);
  applySql(MIGRATION);

  // Every test starts with no transactions and no kept card payments.
  t.beforeEach(() => admin('delete from public.transactions; delete from public.broker_card_payments; delete from public.holding_trades'));

  // protects=a card payment gives its shop name to the bank row and changes nothing else
  // fails_when=matching writes another column of the transaction
  await t.test('a same-day card payment names the bank row', () => {
    tx('coffee');
    const before = row('coffee');
    card('Example Cafe', -10);
    const result = match();
    assert.deepEqual(row('coffee'), { ...before, broker_ref: row('coffee').broker_ref, broker_label: 'Example Cafe' });
    assert.equal(as(A, `select creditor_name from public.v_transactions_eur where entry_reference = 'coffee'`), 'Example Cafe');
    assert.equal(result.cards_named, 1);
    assert.equal(result.cards_unnamed, 0);
    assert.equal(result.matched, 0, 'trades and cash rows are counted apart');
    assert.equal(result.unmatched, 0, 'a named card row waits for nothing');
  });

  // protects=refunds, unanswered credits and hand edits keep their flow, category and amount; undo puts the rows back
  // fails_when=a card name changes a second column, or removing the card leaves or resets something
  await t.test('only the name is added, and undoing the import takes only the name back', () => {
    tx('refund', { credit_debit_indicator: 'CRDT', amount: 5, flow_type: 'refunded' });
    tx('waiting', { credit_debit_indicator: 'CRDT', amount: 6, flow_type: 'uncounted' });
    tx('answered', {
      credit_debit_indicator: 'CRDT', amount: 7, flow_type: 'income', flow_source: 'answer',
      credit_answer: 'other_income', category: 'Income', category_source: 'rule',
    });
    tx('by-hand', { amount: 8, flow_type: 'transfer', flow_source: 'user', category: 'Gifts', category_source: 'manual', custom_name: 'My gift' });
    const refs = ['refund', 'waiting', 'answered', 'by-hand'];
    const before = refs.map(row);
    const ids = [card('Shop A', 5), card('Shop B', 6), card('Shop C', 7), card('Shop D', -8)];
    assert.equal(match().cards_named, 4);
    refs.forEach((ref, i) => {
      const after = row(ref);
      assert.deepEqual(after, { ...before[i], broker_ref: after.broker_ref, broker_label: after.broker_label }, ref);
    });
    assert.deepEqual(refs.map(name), ['Shop A', 'Shop B', 'Shop C', 'Shop D']);
    assert.equal(as(A, `select creditor_name from public.v_transactions_eur where entry_reference = 'by-hand'`), 'My gift');

    as(A, `delete from public.broker_card_payments where id in (${ids.map(lit).join(', ')})`);
    const result = match();
    assert.deepEqual(refs.map(row), before);
    assert.equal(result.cards_named, 0);
  });

  // protects=exact amount, same day first then 3 days, and no guessing
  // fails_when=a tolerance creeps in, the window changes, or a tie is broken by chance
  await t.test('a card payment names a row only when the match is exact and unique', () => {
    tx('same-day', { amount: 20 });
    tx('next-day', { amount: 20, booking_date: daysAgo(19) });
    tx('three-days', { amount: 21, booking_date: daysAgo(17) });
    tx('four-days', { amount: 22, booking_date: daysAgo(16) });
    tx('one-cent', { amount: 23.01 });
    tx('wrong-way', { amount: 24, credit_debit_indicator: 'CRDT' });
    tx('twin-a', { amount: 25 });
    tx('twin-b', { amount: 25 });
    tx('two-names', { amount: 26 });
    tx('other-bank', { amount: 27, account_uid: BANK });
    card('Same Day', -20);
    card('Three Days', -21);
    card('Four Days', -22);
    card('One Cent', -23);
    card('Wrong Way', -24);
    card('Twin', -25);
    card('First', -26);
    card('Second', -26);
    card('Other Bank', -27);
    const result = match();
    assert.equal(name('same-day'), 'Same Day');
    assert.equal(name('three-days'), 'Three Days');
    for (const ref of ['next-day', 'four-days', 'one-cent', 'wrong-way', 'twin-a', 'twin-b', 'two-names', 'other-bank'])
      assert.equal(name(ref), '-', ref);
    assert.equal(result.cards_named, 2);
    assert.equal(result.cards_unnamed, 7);
    const again = match();
    assert.deepEqual([again.cards_named, again.cards_unnamed, again.cleared], [2, 7, 0], 'running twice changes nothing');
  });

  // protects=a card payment never makes a transaction and names a bank row that arrives later
  // fails_when=unmatched card payments are dropped, or inserted as transactions
  await t.test('a card payment with no bank row is kept for a later sync', () => {
    card('Later Shop', -30, { external: 'later' });
    assert.equal(card('Later Shop', -30, { external: 'later' }), '', 'importing the file again saves nothing new');
    assert.equal(match().cards_unnamed, 1);
    assert.equal(admin('select count(*) from public.transactions'), '0');
    tx('late', { amount: 30 });
    match();
    assert.equal(name('late'), 'Later Shop');
  });

  // protects=a trade explains the money better than a card name
  // fails_when=a row named by a card can no longer be matched to its trade
  await t.test('a trade imported later takes the row, and undoing it lets the card name it again', () => {
    tx('both', { amount: 40 });
    card('Shop', -40);
    match();
    admin(`insert into public.holding_trades (user_id, kind, key, side, trade_date, shares, price_eur, fee_eur, tax_eur, source, external_id)
      values ('${A}', 'stock', 'IE00B4L5Y983', 'buy', '${daysAgo(20)}', 1, 40, 0, 0, 'trade_republic', 'trade-1')`);
    const result = match();
    assert.match(row('both').broker_ref, /^trade:/);
    assert.equal(row('both').flow_source, 'broker');
    assert.equal(result.cards_unnamed, 1);
    admin('delete from public.holding_trades');
    match();
    assert.equal(name('both'), 'Shop');
    assert.equal(row('both').flow_type, 'spend');
  });

  // protects=each user's card payments name only their own rows and nobody else can read them
  // fails_when=matching or row security ignores user_id
  await t.test('card payments stay with their owner', () => {
    tx('mine', { amount: 50 });
    tx('theirs', { amount: 50, account_uid: TRB, user_id: B });
    card('Mine Only', -50);
    match();
    match(B);
    assert.equal(name('mine'), 'Mine Only');
    assert.equal(name('theirs'), '-');
    assert.equal(as(B, 'select count(*) from public.broker_card_payments'), '0');
    assert.match(as(A, `update public.broker_card_payments set name = 'x'`), /ERROR.*permission denied/s);
    assert.match(as(A, `insert into public.broker_card_payments (user_id, source, external_id, payment_date, amount_eur, name)
      values ('${B}', 'trade_republic', 'forged', '${daysAgo(1)}', -1, 'x')`), /ERROR.*row-level security/s);
  });

  // protects=names follow the evidence: the best row today, and no name once there is a tie
  // fails_when=a name given on an earlier run is never looked at again
  await t.test('a better or second candidate arriving later moves or removes the name', () => {
    tx('two-days', { amount: 70, booking_date: daysAgo(18) });
    card('Moves', -70);
    tx('one-day', { amount: 71, booking_date: daysAgo(19) });
    card('Ties', -71);
    match();
    assert.deepEqual([name('two-days'), name('one-day')], ['Moves', 'Ties']);
    tx('same-day', { amount: 70 });
    tx('second', { amount: 71, booking_date: daysAgo(18) });
    const result = match();
    assert.deepEqual(['two-days', 'same-day', 'one-day', 'second'].map(name), ['-', 'Moves', '-', '-']);
    assert.deepEqual([result.cards_named, result.cards_unnamed, result.cleared], [1, 1, 0]);
  });

  // protects=a deleted row does not keep a card payment to itself
  // fails_when=the link on a deleted row still counts as used
  await t.test('a deleted bank row gives its name to the row that replaces it', () => {
    tx('old', { amount: 72 });
    card('Shop', -72);
    match();
    admin(`update public.transactions set deleted_at = now() where entry_reference = 'old'`);
    assert.equal(match().cards_named, 0);
    tx('new', { amount: 72 });
    assert.equal(match().cards_named, 1);
    assert.deepEqual([name('old'), name('new')], ['-', 'Shop']);
  });

  // protects=money moved between the user's own accounts never gets a shop name
  // fails_when=the card pass takes a paired transfer for a card payment
  await t.test('a transfer between own accounts is not named', () => {
    tx('own', { amount: 73, flow_type: 'transfer', flow_source: 'pair' });
    tx('shop', { amount: 73 });
    card('Shop', -73);
    match();
    assert.deepEqual([name('own'), name('shop')], ['-', 'Shop']);
  });

  // protects=the rollback removes card names without touching flow or category, and can be re-applied
  // fails_when=the old matching sees a card link and resets the row
  await t.test('rollback takes the names back and the migration applies again', () => {
    tx('kept', { amount: 60, flow_type: 'transfer', flow_source: 'default', category: 'Gifts', category_source: 'ai' });
    const before = row('kept');
    card('Shop', -60);
    match();
    applySql(ROLLBACK);
    assert.deepEqual(row('kept'), before);
    assert.equal(admin(`select to_regclass('public.broker_card_payments') is null`), 't');
    assert.deepEqual(Object.keys(match()).sort(), ['cleared', 'matched', 'unmatched']);
    applySql(MIGRATION);
    card('Shop', -60);
    assert.equal(match().cards_named, 1);
  });
});
