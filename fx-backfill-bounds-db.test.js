// DB-1: fx_backfill_needed unions every user's rows, and post-sync makes one Frankfurter call per
// gap, in sequence. One signed-in user inserting Splitwise shares in AAA..ZZZ dated 0001-01-01 made
// it return ~17k gaps, every run. It now asks only for currencies the ECB publishes, from no earlier
// than its first day (1999-01-04), and at most 50 rows. Needs psql and RLS_TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270125000000_fx_backfill_bounds';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';

test('fx_backfill_needed is bounded', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('fx_backfill_bounds');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}');`);
  // The attack: one PostgREST insert of 17,576 fake currencies, plus a real one from year 1.
  assert.doesNotMatch(as(A, `insert into public.splitwise_expenses (user_id, group_name, fingerprint, booking_date, description, amount, currency, batch_id)
    select '${A}', 'g', 'f' || n, '0001-01-01', 'x', 1, chr(65 + n / 676) || chr(65 + n / 26 % 26) || chr(65 + n % 26), gen_random_uuid()
    from generate_series(0, 17575) n;
    insert into public.splitwise_expenses (user_id, group_name, fingerprint, booking_date, description, amount, currency, batch_id)
    values ('${A}', 'g', 'usd', '0001-01-01', 'x', 1, 'USD', gen_random_uuid())`), /ERROR/);
  const gaps = () => admin(`select coalesce(string_agg(currency || ':' || from_date, ',' order by currency), '') from public.fx_backfill_needed()`);

  await t.test('only currencies the rate source serves, from its first day', () => {
    const rows = gaps().split(',');
    assert.ok(rows.length <= 50, `${rows.length} gaps`);
    assert.ok(rows.includes('USD:1999-01-04'), rows.join(','));
    assert.ok(!rows.some((r) => r.startsWith('AAA:') || r.startsWith('EUR:') || r.startsWith('ZZZ:')));
    assert.ok(rows.every((r) => r.split(':')[1] >= '1999-01-04'));
  });

  await t.test('a currency whose rates go back to the first day needs nothing more', () => {
    admin(`insert into public.fx_rates (currency, date, rate_to_eur) values ('USD', '1999-01-04', 0.85)`);
    assert.ok(!gaps().split(',').some((r) => r.startsWith('USD:')));
  });

  await t.test('rollback brings back the unbounded version; re-apply bounds it again', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(gaps().split(',').length, 17575);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.ok(gaps().split(',').length <= 50);
  });
});
