// 20270211000000_debit_minus_sign: debits stored with a minus sign are corrected once and remembered
// for one pairing check, and a pair whose credit your own rule marked as transfer can be confirmed or
// rejected without touching the rule's row.
// protects=money out never counts as money in; only wrong debits change; the one-time list is server-only; a rule's row survives confirm and reject
// fails_when=the correction skips or widens its condition, a re-synced row is not remembered, clients can read the list, or resolve_transfer_pair changes or refuses a rule's transfer credit
// Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270211000000_debit_minus_sign';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const OUT = 'aaaaaaaa-1111-0000-0000-000000000001';
const IN = 'aaaaaaaa-1111-0000-0000-000000000002';
const PAIR = 'cccccccc-0000-0000-0000-000000000001';

test('debits stored with a minus sign', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('debit_minus_sign', { upTo: NAME });
  t.after(drop);
  const raw = (amount) => `'{"transaction_amount":{"amount":"${amount}","currency":"EUR"}}'::jsonb`;
  admin(`insert into auth.users (id) values ('${A}');
    insert into public.accounts (uid, user_id, currency) values ('${OUT}', '${A}', 'EUR'), ('${IN}', '${A}', 'EUR');
    insert into public.transactions
      (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, raw) values
      ('credit-negative', '${OUT}', '${A}', -7, 'EUR', 'CRDT', '2026-03-01', ${raw('-7')}),
      ('no-date', '${OUT}', '${A}', -8, 'EUR', 'DBIT', null, ${raw('-8')}),
      ('ok', '${OUT}', '${A}', 20, 'EUR', 'DBIT', '2026-03-01', ${raw('20')}),
      ('resynced', '${OUT}', '${A}', 30, 'EUR', 'DBIT', '2026-03-02', ${raw('-30')}),
      ('wrong', '${OUT}', '${A}', -40.5, 'EUR', 'DBIT', '2026-03-03', ${raw('-40.5')})`);
  applySql(`supabase/migrations/${NAME}.sql`);
  applySql(`supabase/migrations/${NAME}.sql`); // twice: safe to re-run

  const amounts = () => admin(`select string_agg(entry_reference || '=' || amount::float8, ',' order by entry_reference)
    from public.transactions`);
  const rechecks = () => admin(`select string_agg(entry_reference || '@' || booking_date, ',' order by entry_reference)
    from public.transfer_pair_rechecks`);

  await t.test('only debits with a minus sign are corrected', () => {
    assert.strictEqual(amounts(), 'credit-negative=-7,no-date=8,ok=20,resynced=30,wrong=40.5');
    assert.strictEqual(admin(`select raw -> 'transaction_amount' ->> 'amount' from public.transactions
      where entry_reference = 'wrong'`), '-40.5');
  });

  await t.test('corrected debits are remembered, also one a new sync already corrected', () => {
    assert.strictEqual(rechecks(), 'resynced@2026-03-02,wrong@2026-03-03');
  });

  await t.test('signed-in users get permission denied, even with RLS off; the service role can read and delete', () => {
    admin(`alter table public.transfer_pair_rechecks disable row level security`);
    assert.match(as(A, `select count(*) from public.transfer_pair_rechecks`), /permission denied/);
    assert.match(as(A, `delete from public.transfer_pair_rechecks`), /permission denied/);
    admin(`alter table public.transfer_pair_rechecks enable row level security`);
    assert.strictEqual(admin(`select has_table_privilege('anon', 'public.transfer_pair_rechecks', 'select')`), 'f');
    assert.strictEqual(admin(`begin; set local role service_role;
      delete from public.transfer_pair_rechecks where entry_reference = 'resynced'; commit;
      select count(*) from public.transfer_pair_rechecks`), '1');
  });

  await t.test('deleting the transaction removes it from the list', () => {
    admin(`delete from public.transactions where entry_reference = 'wrong'`);
    assert.strictEqual(admin(`select count(*) from public.transfer_pair_rechecks`), '0');
  });

  // A suggested pair: o (DBIT, transfer) and i (CRDT), each with the flow_source it had when suggested.
  const seed = (outSource, inSource, inType = 'transfer') => admin(`
    delete from public.transfer_pairs; delete from public.transactions;
    insert into public.transactions
      (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, flow_type, flow_source)
    values ('o', '${OUT}', '${A}', 50, 'EUR', 'DBIT', '2026-03-10', 'transfer', '${outSource}'),
           ('i', '${IN}', '${A}', 50, 'EUR', 'CRDT', '2026-03-10', '${inType}', '${inSource}');
    insert into public.transfer_pairs (id, user_id, out_account_uid, out_ref, in_account_uid, in_ref)
    values ('${PAIR}', '${A}', '${OUT}', 'o', '${IN}', 'i')`);
  const flows = () => admin(`select string_agg(entry_reference || '=' || flow_type || '/' || flow_source, ',' order by entry_reference)
    from public.transactions`);
  const status = () => admin(`select status from public.transfer_pairs`);
  const resolve = (keep) => as(A, `select public.resolve_transfer_pair('${PAIR}', ${keep})`);

  await t.test("rejecting a pair with a rule's credit changes only the debit", () => {
    seed('pair', 'rule');
    assert.strictEqual(resolve(false), '');
    assert.strictEqual(flows(), 'i=transfer/rule,o=spend/user');
    assert.strictEqual(status(), 'rejected');
  });

  await t.test("confirming a pair with a rule's credit changes only the debit", () => {
    seed('pair', 'rule');
    assert.strictEqual(resolve(true), '');
    assert.strictEqual(flows(), 'i=transfer/rule,o=transfer/user');
    assert.strictEqual(status(), 'confirmed');
  });

  await t.test('a pair without a rule side works as before', () => {
    seed('bank', 'pair');
    assert.strictEqual(resolve(false), '');
    assert.strictEqual(flows(), 'i=income/user,o=transfer/bank');
  });

  for (const [what, seedArgs, after] of [
    ["a rule's credit that is now income", ['pair', 'rule', 'income'], 'i=income/rule,o=transfer/pair'],
    ["a rule's credit with a bank-coded debit", ['bank', 'rule'], 'i=transfer/rule,o=transfer/bank'],
    ["a rule's credit with a rule's debit", ['rule', 'rule'], 'i=transfer/rule,o=transfer/rule'],
  ]) {
    await t.test(`${what} makes the pair stale: nothing changes`, () => {
      seed(...seedArgs);
      assert.match(resolve(false), /stale/);
      assert.strictEqual(flows(), after);
      assert.strictEqual(status(), 'suggested');
    });
  }

  await t.test('the rollback drops the list, restores the old function and keeps the corrected amounts', () => {
    seed('pair', 'rule');
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(admin(`select to_regclass('public.transfer_pair_rechecks') is null`), 't');
    assert.match(resolve(false), /stale/);
    assert.strictEqual(flows(), 'i=transfer/rule,o=transfer/pair');
    assert.strictEqual(admin(`select amount::float8 from public.transactions where entry_reference = 'o'`), '50');
  });
});
