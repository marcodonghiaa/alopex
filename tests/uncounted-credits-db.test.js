// A credit with no name, no text and no bank code is "Not counted yet": out of income until the user
// answers, a broker CSV proves what it is, or it pairs with money out of another own account.
// Runs on a real Postgres:
//   RLS_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres node --test tests/uncounted-credits-db.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const url = process.env.RLS_TEST_DATABASE_URL;
const skip = url ? false : 'set RLS_TEST_DATABASE_URL to run';
const MIGRATION = 'supabase/migrations/20270214000000_uncounted_credits.sql';
const ROLLBACK = 'supabase/rollbacks/20270214000000_uncounted_credits.down.sql';
const MIGRATIONS = fs.readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql')).sort();

const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const TR = 'aaaaaaaa-1111-0000-0000-000000000001'; // the broker account
const BANK = 'aaaaaaaa-1111-0000-0000-000000000002';
const CASH = 'aaaaaaaa-1111-0000-0000-000000000003'; // filled in by hand
const TRB = 'bbbbbbbb-1111-0000-0000-000000000001';

const db = `uncounted_${process.pid}`;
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
const svc = (q) => psql(dbUrl(), ['-c', `begin; set local role service_role; set local request.jwt.claims = '{"role":"service_role"}'; ${q}; commit;`]);
const applySql = (file) =>
  execFileSync('psql', [dbUrl(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1'], {
    input: fs.readFileSync(file, 'utf8').replace(/^create extension if not exists (pg_net|pg_cron).*$/gm, ''),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

const lit = (v) => (v === null || v === undefined ? 'null' : `'${String(v).replaceAll("'", "''")}'`);
/** One transaction; by default a bare credit on the broker account, as the sync stored it before this. */
function tx(ref, over = {}) {
  const row = {
    entry_reference: ref, account_uid: TR, user_id: A, amount: 100, currency: 'EUR',
    credit_debit_indicator: 'CRDT', booking_date: daysAgo(10), flow_type: 'income', flow_source: 'default',
    ...over,
  };
  admin(`insert into public.transactions (${Object.keys(row).join(', ')}) values (${Object.values(row).map(lit).join(', ')})`);
}
const flow = (ref) => admin(`select concat_ws('/', coalesce(flow_type, '-'), coalesce(flow_source, '-'), coalesce(credit_answer, '-'), coalesce(category, '-')) from public.transactions where entry_reference = '${ref}'`);
const viewed = (ref, cols, who = A) => as(who, `select ${cols} from public.v_unexplained_credits where entry_reference = '${ref}'`);
const rowsArg = (refs, account = TR) => `'${JSON.stringify(refs.map((r) => ({ account_uid: account, entry_reference: r })))}'::jsonb`;
const answer = (refs, what, { who = A, account = TR } = {}) =>
  as(who, `select public.answer_credits(${rowsArg([].concat(refs), account)}, ${lit(what)})`);
const match = () => svc(`select public.match_broker_rows('${A}')`);
let n = 0;
/** One CSV row; returns its id. Amounts are unique per test so nothing else matches. */
function event(kind, amount, { sender = null, date = daysAgo(10) } = {}) {
  n += 1;
  return admin(`insert into public.investment_events (user_id, kind, event_date, amount_eur, source, external_id, raw_type${sender ? ', sender' : ''})
    values ('${A}', '${kind}', '${date}', ${amount}, 'trade_republic', 'ev-${n}', 'x'${sender ? `, '${sender}'` : ''}) returning id`);
}
function sale(amount) {
  n += 1;
  return admin(`insert into public.holding_trades (user_id, kind, key, side, trade_date, shares, price_eur, fee_eur, tax_eur, source, external_id)
    values ('${A}', 'stock', 'IE00TEST0001', 'sell', '${daysAgo(10)}', 1, ${amount}, 0, 0, 'trade_republic', 'tr-${n}') returning id`);
}
const dropEvent = (id) => admin(`delete from public.investment_events where id = '${id}'`);

test('credits the bank does not explain are not counted as income', { skip }, async (t) => {
  psql(url, ['-c', `create database ${db}`]);
  t.after(() => psql(url, ['-c', `drop database if exists ${db} with (force)`]));
  psql(dbUrl(), ['-f', 'supabase/tests/supabase-shim.sql', '-f', 'supabase/tests/full-schema-shim.sql']);
  for (const f of MIGRATIONS.filter((f) => f < MIGRATION.split('/').pop())) applySql(`supabase/migrations/${f}`);

  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.accounts (uid, user_id, currency, bank_name, manual) values
      ('${TR}', '${A}', 'EUR', 'Trade Republic', false), ('${BANK}', '${A}', 'EUR', 'Revolut', false),
      ('${CASH}', '${A}', 'EUR', 'Cash', true), ('${TRB}', '${B}', 'EUR', 'Trade Republic', false);`);

  // Everything the migration replaces, to compare before it and after its rollback.
  const names = `'resolve_transfer_pair','match_broker_rows','flow_source_user','mark_manual_category','payback_eligible','restrict_transaction_updates'`;
  const shape = () => admin(`select md5(string_agg(pg_get_functiondef(p.oid) || coalesce(p.proacl::text, ''), '|' order by p.proname)) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (${names})`)
    + admin(`select md5(pg_get_viewdef('public.v_transactions_eur'::regclass)) || (select string_agg(pg_get_constraintdef(oid), '|' order by conname) from pg_constraint where conrelid in ('public.transactions'::regclass, 'public.investment_events'::regclass) and contype = 'c')`)
    + admin(`select count(*) from information_schema.columns where table_schema = 'public'`) + '/' + admin(`select count(*) from pg_proc where pronamespace = 'public'::regnamespace`);
  const before = shape();

  // How each row looked before the migration.
  tx('old-bare', { amount: 11, category: 'Income', category_source: 'ai' });
  tx('old-other-bank', { amount: 12, account_uid: BANK, remittance_info: '  ' });
  tx('old-named', { amount: 13, creditor_name: 'ACME' });
  tx('old-payer', { amount: 14, debtor_name: 'ACME' });
  tx('old-text', { amount: 15, remittance_info: 'rent' });
  tx('old-code', { amount: 16, bank_transaction_code: 'PMNT' });
  tx('old-subcode', { amount: 17, raw: '{"bank_transaction_code":{"code":null,"sub_code":"ESCT"}}' });
  tx('old-codetext', { amount: 18, raw: '{"bank_transaction_code":{"code":null,"description":"Transfer"}}' });
  tx('old-by-hand', { amount: 19, account_uid: CASH });
  tx('old-user', { amount: 20, flow_source: 'user' });
  tx('old-legacy', { amount: 21, flow_source: 'legacy' });
  tx('old-picked', { amount: 22, category: 'Gifts', category_source: 'manual' });
  tx('old-spend', { amount: 23, credit_debit_indicator: 'DBIT', flow_type: 'spend' });
  tx('old-null', { amount: 24, flow_type: null, flow_source: null });
  admin(`insert into public.investment_events (user_id, kind, event_date, amount_eur, source, external_id, raw_type)
    values ('${A}', 'deposit', '${daysAgo(10)}', 25, 'trade_republic', 'old-dep', 'x'),
           ('${A}', 'interest', '${daysAgo(10)}', 26, 'trade_republic', 'old-int', 'x'),
           ('${A}', 'deposit', '${daysAgo(10)}', 27, 'trade_republic', 'old-named-dep', 'x')`);
  tx('old-deposit', { amount: 25 });
  tx('old-interest', { amount: 26 });
  tx('old-named-deposit', { amount: 27, creditor_name: 'ACME' });
  match();
  assert.equal(admin(`select flow_type || '/' || flow_source from public.transactions where entry_reference = 'old-deposit'`), 'transfer/broker');

  applySql(MIGRATION);
  applySql(MIGRATION);

  // protects=every past credit the bank says nothing about leaves income once, and only those
  // fails_when=the "nothing known" test misses a field, or a row the user answered is touched
  await t.test('past credits: only unexplained, unanswered ones become uncounted', () => {
    assert.equal(flow('old-bare'), 'uncounted/default/-/-', 'the AI guess goes too');
    assert.equal(flow('old-other-bank'), 'uncounted/default/-/-', 'any connected bank; blank text is no text');
    for (const ref of ['old-named', 'old-payer', 'old-text', 'old-code', 'old-subcode', 'old-codetext', 'old-by-hand']) {
      assert.equal(flow(ref), 'income/default/-/-', ref);
    }
    assert.equal(flow('old-user'), 'income/user/-/-');
    assert.equal(flow('old-legacy'), 'income/legacy/-/-');
    assert.equal(flow('old-picked'), 'income/default/-/Gifts');
    assert.equal(flow('old-spend'), 'spend/default/-/-');
    assert.equal(flow('old-deposit'), 'uncounted/default/-/-', 'a CSV deposit with no sender is asked again');
    assert.equal(flow('old-interest'), 'income/broker/-/Income');
    assert.equal(flow('old-named-deposit'), 'transfer/broker/-/Transfer');
  });

  // protects=the bank sync can read the two computed columns its queries name
  // fails_when=a function is renamed, or service_role loses the right to run it
  await t.test('the sync reads is_unexplained_credit and resting_flow as columns', () => {
    const read = (ref) => svc(`select t.is_unexplained_credit || '/' || t.resting_flow from public.transactions t where entry_reference = '${ref}'`);
    assert.equal(read('old-bare'), 'true/uncounted');
    assert.equal(read('old-named'), 'false/income');
    assert.equal(read('old-spend'), 'false/spend');
  });

  // protects=an unsorted bare credit is not income for the hours before the next sync
  // fails_when=the view falls back to income for a row with no flow yet
  await t.test('v_transactions_eur and the monthly income leave them out', () => {
    const seen = (ref) => as(A, `select flow_type from public.v_transactions_eur where entry_reference = '${ref}'`);
    assert.equal(seen('old-null'), 'uncounted');
    assert.equal(seen('old-bare'), 'uncounted');
    assert.equal(seen('old-named'), 'income');
    // 13 to 22 are income (175), plus the 26 interest. 11, 12, 24 and 25 wait.
    assert.equal(as(A, `select sum(personal_signed_amount_eur)::numeric(10,2) from public.v_transactions_eur where flow_type = 'income'`), '201.00');
  });

  // protects=the web app's list: what waits, since when, and nobody else's rows
  // fails_when=the 4-day rule or row security is lost
  await t.test('v_unexplained_credits lists what waits, due after 4 days', () => {
    tx('new-3', { amount: 31, booking_date: daysAgo(3), flow_type: 'uncounted' });
    tx('new-4', { amount: 32, booking_date: daysAgo(4), flow_type: 'uncounted' });
    assert.equal(viewed('new-3', 'state, question_due, amount_eur::int'), 'waiting|f|31');
    assert.equal(viewed('new-4', 'state, question_due'), 'waiting|t');
    assert.equal(viewed('old-null', 'state'), 'waiting');
    assert.equal(viewed('old-named', 'state'), '');
    assert.equal(viewed('old-user', 'state'), '', 'answered before this feature: not listed');
    assert.equal(viewed('new-4', 'state', B), '');
  });

  // protects=one answer covers exactly the picked credits, and can be changed or cleared
  // fails_when=the answer is not stored, or clearing leaves income behind
  await t.test('answer_credits stores, changes and clears an answer', () => {
    for (const [ref, amount] of [['ans-1', 41], ['ans-2', 42], ['ans-3', 43]]) tx(ref, { amount, flow_type: 'uncounted' });
    assert.equal(answer(['ans-1', 'ans-2', 'ans-1'], 'sold_investment'), '2');
    assert.equal(flow('ans-1'), 'transfer/answer/sold_investment/Transfer');
    assert.equal(flow('ans-2'), 'transfer/answer/sold_investment/Transfer');
    assert.equal(flow('ans-3'), 'uncounted/default/-/-', 'an answer is never a rule');
    assert.equal(answer('ans-1', 'own_money'), '1');
    assert.equal(flow('ans-1'), 'transfer/answer/own_money/Transfer');
    assert.equal(answer('ans-1', 'interest'), '1');
    assert.equal(flow('ans-1'), 'income/answer/interest/Income');
    assert.equal(viewed('ans-1', "state, coalesce(income_kind, '-')"), 'answered|-');
    answer('ans-1', 'salary');
    assert.equal(viewed('ans-1', 'credit_answer, income_kind'), 'salary|regular');
    answer('ans-1', 'other_income');
    assert.equal(viewed('ans-1', 'credit_answer, income_kind'), 'other_income|one_off');
    assert.equal(answer('ans-1', null), '1');
    assert.equal(flow('ans-1'), 'uncounted/default/-/-');
    tx('ans-null', { amount: 44, flow_type: null, flow_source: null });
    assert.equal(answer('ans-null', 'interest'), '1', 'the sync has not sorted it yet');
    assert.equal(flow('ans-null'), 'income/answer/interest/Income');
  });

  // protects=answers only reach the user's own unexplained credits, all of them or none
  // fails_when=an ownership, state or input check is missing
  await t.test('answer_credits refuses everything else', () => {
    tx('no-1', { amount: 45, flow_type: 'uncounted' });
    tx('no-b', { amount: 46, account_uid: TRB, user_id: B, flow_type: 'uncounted' });
    tx('no-gone', { amount: 47, flow_type: 'uncounted', deleted_at: daysAgo(1) });
    assert.match(answer('no-b', 'interest', { account: TRB }), /Payment not found/);
    assert.match(answer('no-gone', 'interest'), /Payment not found/);
    assert.match(answer('old-spend', 'interest'), /Payment not found/);
    assert.match(answer(['no-1', 'old-named'], 'interest'), /not waiting for an answer/);
    assert.match(answer('old-user', 'interest'), /not waiting for an answer/);
    assert.equal(flow('no-1'), 'uncounted/default/-/-', 'all or nothing');
    assert.match(answer('no-1', 'lottery'), /Unknown answer/);
    assert.match(answer([], 'interest'), /between 1 and 500/);
    assert.match(as(A, `select public.answer_credits('{"a":1}'::jsonb, 'interest')`), /between 1 and 500/);
    assert.match(as(A, `select public.answer_credits(null, 'interest')`), /between 1 and 500/);
    assert.equal(admin(`select has_function_privilege('anon', 'public.answer_credits(jsonb, text)', 'execute')`), 'f');
  });

  // protects=definite CSV proof corrects an answer, the user can put it back for good, and clearing lets the CSV decide
  // fails_when=an answer is overwritten in place, or a final answer is corrected again
  await t.test('a CSV proof corrects an answer; put back, it is final', () => {
    tx('csv-1', { amount: 51, flow_type: 'uncounted' });
    answer('csv-1', 'other_income');
    sale(51);
    match();
    assert.equal(flow('csv-1'), 'transfer/broker/other_income/Transfer');
    assert.equal(viewed('csv-1', 'state, credit_answer, csv_says, csv_corrected'), 'csv|other_income|sold_investment|t');
    answer('csv-1', 'other_income');
    assert.equal(flow('csv-1'), 'income/user/other_income/Income');
    assert.equal(viewed('csv-1', 'state, csv_says, csv_corrected'), 'final|sold_investment|f');
    match();
    assert.equal(flow('csv-1'), 'income/user/other_income/Income', 'final');
    answer('csv-1', null);
    assert.equal(flow('csv-1'), 'transfer/broker/-/Transfer');
  });

  // protects=saying "not a transfer" never turns a credit nobody explained into income
  // fails_when=a rejected pair gives a waiting credit its direction, or loses the user's answer
  await t.test('a rejected transfer pair gives the credit back', () => {
    const reject = (ref, amount, over) => {
      tx(`${ref}-out`, { amount, account_uid: BANK, credit_debit_indicator: 'DBIT', creditor_name: 'Me', flow_type: 'transfer', flow_source: 'pair' });
      tx(ref, { amount, flow_type: 'transfer', flow_source: 'pair', ...over });
      const id = admin(`insert into public.transfer_pairs (user_id, out_account_uid, out_ref, in_account_uid, in_ref)
        values ('${A}', '${BANK}', '${ref}-out', '${TR}', '${ref}') returning id`);
      assert.doesNotMatch(as(A, `select public.resolve_transfer_pair('${id}', false)`), /ERROR/);
      assert.equal(flow(`${ref}-out`), 'spend/user/-/-');
      return flow(ref);
    };
    assert.equal(reject('rej-bare', 61), 'uncounted/default/-/-');
    assert.equal(reject('rej-answered', 62, { credit_answer: 'interest', category: 'Income', category_source: 'rule' }), 'income/answer/interest/Income');
    assert.equal(reject('rej-named', 63, { creditor_name: 'ACME' }), 'income/user/-/-');
    assert.equal(reject('rej-picked', 64, { category: 'Gifts', category_source: 'manual' }), 'income/user/-/Gifts');
    assert.equal(answer('rej-bare', 'salary'), '1', 'it can be answered again');
  });

  // protects=a waiting credit can be a payback, and undoing the payback asks again
  // fails_when=payback_eligible refuses uncounted credits, or undo leaves them as income
  await t.test('a waiting credit is eligible for a payback', () => {
    tx('pay-1', { amount: 65, flow_type: 'uncounted' });
    const eligible = (ref) => as(A, `select public.payback_eligible(t) from public.transactions t where entry_reference = '${ref}'`);
    assert.equal(eligible('pay-1'), 't');
    answer('pay-1', 'own_money');
    assert.equal(eligible('pay-1'), 'f');
  });

  // protects=the browser can answer by hand but never fake an answer or a waiting state
  // fails_when=a trigger lets credit_answer or 'uncounted' through, or keeps an answer the user replaced
  await t.test('direct edits: what a signed-in user can and cannot change', () => {
    tx('edit-1', { amount: 66, flow_type: 'uncounted' });
    const edit = (ref, set) => as(A, `update public.transactions set ${set} where entry_reference = '${ref}'`);
    assert.match(edit('edit-1', `credit_answer = 'salary'`), /cannot be changed/);
    assert.match(edit('old-named', `flow_type = 'uncounted'`), /Only Alopex marks/);
    assert.equal(edit('edit-1', `note = 'hm'`), '');
    assert.equal(flow('edit-1'), 'uncounted/default/-/-');
    answer('edit-1', 'salary');
    assert.match(edit('edit-1', `credit_answer = null`), /cannot be changed/);
    assert.equal(edit('edit-1', `flow_type = 'transfer'`), '');
    assert.equal(flow('edit-1'), 'transfer/user/-/Income', 'a flow set by hand replaces the answer');
    tx('edit-2', { amount: 67, flow_type: 'uncounted' });
    edit('edit-2', `category = 'Gifts'`);
    assert.equal(flow('edit-2'), 'income/default/-/Gifts');
    tx('edit-3', { amount: 68, flow_type: 'uncounted' });
    edit('edit-3', `category = 'Transfer'`);
    assert.equal(flow('edit-3'), 'transfer/user/-/Transfer');
  });

  // protects=a CSV deposit is judged by who sent it, and only the user's own account is proof against an answer
  // fails_when=a deposit without a sender is counted, or someone else's deposit overwrites an answer
  await t.test('CSV deposits: own, other and unknown sender', () => {
    for (const [ref, amount, sender] of [['dep-own', 71, 'own'], ['dep-other', 72, 'other'], ['dep-empty', 73, null]]) {
      tx(ref, { amount, flow_type: 'uncounted' });
      event('deposit', amount, { sender });
    }
    for (const [ref, amount, sender] of [['ans-own', 74, 'own'], ['ans-other', 75, 'other'], ['ans-empty', 76, null]]) {
      tx(ref, { amount, flow_type: 'uncounted' });
      answer(ref, ref === 'ans-own' ? 'salary' : 'own_money');
      event('deposit', amount, { sender });
    }
    tx('dep-named', { amount: 77, creditor_name: 'Me' });
    event('deposit', 77);
    match();
    const all = () => ['dep-own', 'dep-other', 'dep-empty', 'ans-own', 'ans-other', 'ans-empty', 'dep-named'].map(flow);
    const expected = [
      'transfer/broker/-/Transfer', 'income/broker/-/Income', 'uncounted/default/-/-',
      'transfer/broker/salary/Transfer', 'transfer/answer/own_money/Transfer', 'transfer/answer/own_money/Transfer',
      'transfer/broker/-/Transfer',
    ];
    assert.deepEqual(all(), expected);
    match();
    assert.deepEqual(all(), expected, 'a second run changes nothing');
    assert.equal(viewed('dep-empty', 'state'), 'waiting');
    assert.equal(answer('dep-empty', 'interest'), '1');
    match();
    assert.equal(flow('dep-empty'), 'income/answer/interest/Income');
    // A later import knows the sender after all.
    admin(`update public.investment_events set sender = 'own' where amount_eur = 73`);
    match();
    assert.equal(flow('dep-empty'), 'transfer/broker/interest/Transfer');
  });

  // protects=undoing an import brings back what the user said, or asks again
  // fails_when=the credit is left as income, or the first answer is gone
  await t.test('undoing an import restores the answer or the question', () => {
    tx('undo-wait', { amount: 81, flow_type: 'uncounted' });
    tx('undo-ans', { amount: 82, flow_type: 'uncounted' });
    tx('undo-named', { amount: 83, creditor_name: 'ACME' });
    answer('undo-ans', 'other_income');
    const ids = [event('interest', 81), event('deposit', 82, { sender: 'own' }), event('interest', 83)];
    match();
    assert.deepEqual(['undo-wait', 'undo-ans', 'undo-named'].map(flow),
      ['income/broker/-/Income', 'transfer/broker/other_income/Transfer', 'income/broker/-/Income']);
    ids.forEach(dropEvent);
    match();
    assert.deepEqual(['undo-wait', 'undo-ans', 'undo-named'].map(flow),
      ['uncounted/default/-/-', 'income/answer/other_income/Income', 'income/default/-/-']);
  });

  // protects=two possible matches are no match, and a category the user picked is never replaced
  // fails_when=the matcher guesses between equal rows, or overwrites a manual category
  await t.test('no guess between equal rows; a picked category stays', () => {
    tx('two-1', { amount: 84, flow_type: 'uncounted' });
    tx('two-2', { amount: 84, flow_type: 'uncounted' });
    event('interest', 84);
    tx('picked', { amount: 85, category: 'Gifts', category_source: 'manual' });
    event('deposit', 85);
    tx('picked-proof', { amount: 86, category: 'Gifts', category_source: 'manual' });
    event('deposit', 86, { sender: 'own' });
    match();
    assert.deepEqual(['two-1', 'two-2', 'picked', 'picked-proof'].map(flow),
      ['uncounted/default/-/-', 'uncounted/default/-/-', 'income/default/-/Gifts', 'transfer/broker/-/Gifts']);
  });

  // protects=the web app can say "newer than your last CSV"
  // fails_when=the last CSV date ignores an import, or an older credit is called newer
  await t.test('a credit knows whether it is newer than the last CSV entry', () => {
    tx('new-1', { amount: 87, booking_date: daysAgo(1), flow_type: 'uncounted' });
    tx('new-2', { amount: 88, booking_date: daysAgo(20), flow_type: 'uncounted' });
    assert.equal(viewed('new-1', 'after_last_csv, last_csv_date'), `t|${daysAgo(10)}`);
    assert.equal(viewed('new-2', 'after_last_csv'), 'f');
  });

  // protects=a payback recorded on a waiting credit can be undone without inventing income
  // fails_when=undo_payback leaves the credit in income totals
  await t.test('undoing a payback leaves the credit not counted', () => {
    tx('pay-2', { amount: 89, flow_type: 'uncounted' });
    assert.doesNotMatch(as(A, `select public.record_payback('${TR}', 'pay-2', 'Anna', false)`), /ERROR/);
    assert.equal(viewed('pay-2', 'state'), 'payback');
    assert.doesNotMatch(as(A, `select public.undo_payback('${TR}', 'pay-2', false)`), /ERROR/);
    assert.equal(viewed('pay-2', 'state'), 'waiting');
    assert.equal(admin(`select flow_type from public.v_transactions_eur where entry_reference = 'pay-2'`), 'uncounted');
  });

  // protects=saying "not a payback" leaves the credit waiting for its real answer
  // fails_when=the dismissal, stored as an empty name, is read as a payback
  await t.test('"not a payback" keeps the question open', () => {
    tx('pay-3', { amount: 87, flow_type: 'uncounted' });
    assert.doesNotMatch(as(A, `select public.record_payback('${TR}', 'pay-3', '', false)`), /ERROR/);
    assert.equal(viewed('pay-3', 'state, question_due'), 'waiting|t');
    assert.equal(answer('pay-3', 'interest'), '1');
    assert.equal(viewed('pay-3', 'state, credit_answer'), 'answered|interest');
  });

  // protects=the "Payback" answer: it closes the person's share, no CSV changes it, and undoing it gives
  // back what was there before: the question, or the answer the user had given
  // fails_when=a CSV row takes over a payback, or undo loses the answer or invents income
  await t.test('a payback on a waiting or answered credit survives a CSV and can be undone', () => {
    tx('bill-4', { amount: 160, credit_debit_indicator: 'DBIT', flow_type: 'spend', owed_by: ['Anna', 'Ben'], personal_amount: 0 });
    tx('pay-4', { amount: 81, flow_type: 'uncounted' });
    tx('pay-5', { amount: 79, flow_type: 'uncounted' });
    assert.equal(answer('pay-5', 'interest'), '1');
    const share = (person) => as(A, `select open from public.person_shares where entry_reference = 'bill-4' and person = '${person}'`);
    const pay = (ref, who, amount) => as(A, `select public.apply_payback('${TR}', '${ref}', '${who}',
      '[{"account_uid":"${TR}","entry_reference":"bill-4","amount":${amount}}]'::jsonb, false)`);
    assert.doesNotMatch(pay('pay-4', 'Anna', 80), /ERROR/);
    assert.doesNotMatch(pay('pay-5', 'Ben', 79), /ERROR/);
    assert.equal(Number(share('Anna')), 0);
    assert.equal(Number(share('Ben')), 1);
    assert.match(answer('pay-4', 'interest'), /not waiting for an answer/);

    const rows = [event('interest', 81), event('dividend', 79)];
    match();
    for (const ref of ['pay-4', 'pay-5']) {
      assert.equal(viewed(ref, 'state'), 'payback');
      assert.equal(admin(`select flow_type from public.transactions where entry_reference = '${ref}'`), 'transfer');
    }
    rows.forEach(dropEvent);
    match();

    for (const ref of ['pay-4', 'pay-5']) assert.doesNotMatch(as(A, `select public.undo_payback('${TR}', '${ref}', false)`), /ERROR/);
    assert.equal(Number(share('Anna')), 80);
    assert.equal(viewed('pay-4', 'state'), 'waiting');
    assert.equal(viewed('pay-5', 'state, credit_answer, income_kind'), 'answered|interest|');
    assert.equal(admin(`select string_agg(flow_type, ',' order by entry_reference) from public.v_transactions_eur where entry_reference in ('pay-4', 'pay-5')`), 'uncounted,income');
  });

  // protects=the rollback really gives back the old database, and the migration can run again after it
  // fails_when=an object, value or old definition is left behind
  await t.test('rollback, then the migration again', () => {
    tx('back-ans', { amount: 91, flow_type: 'uncounted' });
    answer('back-ans', 'own_money');
    tx('back-wait', { amount: 92, flow_type: 'uncounted' });
    const after = shape();
    applySql(ROLLBACK);
    assert.equal(shape(), before);
    const old = (ref) => admin(`select concat_ws('/', flow_type, flow_source) from public.transactions where entry_reference = '${ref}'`);
    assert.equal(old('back-ans'), 'transfer/user');
    assert.equal(old('back-wait'), 'income/default');
    applySql(MIGRATION);
    assert.equal(shape(), after);
    assert.equal(flow('back-ans'), 'transfer/user/-/Transfer');
    assert.equal(flow('back-wait'), 'uncounted/default/-/-');
  });
});
