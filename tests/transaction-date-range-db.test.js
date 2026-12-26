// transactions.booking_date and value_date took any date Postgres knows, also 'infinity' and years
// past 9999, which the Edge Functions can't read and date subtraction refuses. 20270205000000
// empties such dates and allows only years 1 to 9999 (or no date).
// Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270205000000_transaction_date_range';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const BANK = 'aaaaaaaa-1111-0000-0000-000000000001';
const BAD = ['infinity', '-infinity', '5874897-12-31', '10000-01-01', '0001-12-31 BC'];

test('transaction dates stay within years 1 to 9999', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('tx_dates', { upTo: NAME });
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}');
    insert into public.accounts (uid, user_id, currency, bank_name) values ('${BANK}', '${A}', 'EUR', 'Trade Republic');
    insert into public.holding_trades (user_id, kind, key, side, trade_date, shares, price_eur, fee_eur, tax_eur, source, external_id)
      values ('${A}', 'stock', 'IE00TEST0001', 'buy', '2026-10-01', 0.5, 100, 0, 0, 'trade_republic', 't1')`);
  const manual = (d) => as(A, `select public.add_manual_transaction('${d}'::date, 'Coffee', 3, 'DBIT')`);
  const quote = (d) => (d === null ? 'null' : `'${d}'`);
  const insert = (ref, booking, value) => {
    try {
      return admin(`insert into public.transactions (entry_reference, account_uid, user_id, amount, currency, credit_debit_indicator, booking_date, value_date)
        values ('${ref}', '${BANK}', '${A}', 50, 'EUR', 'DBIT', ${quote(booking)}, ${quote(value)})`);
    } catch (e) { return `ERROR: ${e.stderr}`; }
  };
  const dates = (ref) => admin(`select concat_ws('|', coalesce(booking_date::text, 'none'), coalesce(value_date::text, 'none')) from public.transactions where entry_reference = '${ref}'`);
  const match = () => as(A, 'select public.match_broker_rows()');

  await t.test('before: such dates are stored, and broker matching fails on one', () => {
    assert.doesNotMatch(manual('infinity'), /ERROR/);
    BAD.forEach((d, i) => assert.strictEqual(insert(`old${i}`, d, '2026-10-01'), '', d));
    assert.strictEqual(insert('oldvalue', '2026-10-01', 'infinity'), '');
    assert.strictEqual(insert('fine', '2020-10-01', '2020-10-02'), '');
    assert.match(match(), /cannot subtract infinite dates/);
  });

  await t.test('the migration empties only the bad dates, on bank and manual rows; twice is safe', () => {
    const before = admin('select count(*) from public.transactions');
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
    BAD.forEach((d, i) => assert.strictEqual(dates(`old${i}`), 'none|2026-10-01', d));
    assert.strictEqual(dates('oldvalue'), '2026-10-01|none');
    assert.strictEqual(dates('fine'), '2020-10-01|2020-10-02');
    assert.strictEqual(admin(`select count(*) from public.transactions where entry_reference like 'manual-%' and booking_date is null and value_date is null`), '1');
    assert.strictEqual(admin('select count(*) from public.transactions'), before);
    assert.doesNotMatch(match(), /ERROR/);
  });

  await t.test('new bad dates are refused in both columns; normal and empty ones pass', () => {
    for (const d of BAD) {
      assert.match(manual(d), /transactions_date_range/, d);
      assert.match(insert('x', d, null), /transactions_date_range/, d);
      assert.match(insert('x', null, d), /transactions_date_range/, d);
    }
    assert.match(as(A, `update public.transactions set booking_date = 'infinity' where entry_reference like 'manual-%'`), /transactions_date_range/);
    assert.doesNotMatch(manual('2026-10-01'), /ERROR/);
    [['0001-01-01', '9999-12-31'], [null, null]].forEach(([b, v], i) => assert.strictEqual(insert(`ok${i}`, b, v), ''));
  });

  await t.test('rollback lets any date in again; re-apply works', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.doesNotMatch(manual('infinity'), /ERROR/);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.match(manual('infinity'), /transactions_date_range/);
  });
});
