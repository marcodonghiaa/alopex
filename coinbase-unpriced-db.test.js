// H045: the price sync keeps each owner's unpriced Coinbase coins in coinbase_unpriced
// (20270201000000_coinbase_unpriced) so the Crypto page can say they are left out of the totals.
// Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270201000000_coinbase_unpriced';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';

test('coinbase unpriced coins', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('coinbase_unpriced');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.coinbase_unpriced (user_id, asset_symbol, amount) values ('${A}', 'ZZZ', 5), ('${A}', 'EUR', 120.5), ('${B}', 'QQQ', 1)`);

  await t.test('the migration is safe to re-run and keeps rows', () => {
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.strictEqual(admin(`select count(*) from public.coinbase_unpriced`), '3');
  });

  await t.test('an owner reads only their own coins', () => {
    assert.match(as(A, `select string_agg(asset_symbol, ',' order by asset_symbol) from public.coinbase_unpriced`), /^EUR,ZZZ$/m);
    assert.match(as(B, `select string_agg(asset_symbol, ',') from public.coinbase_unpriced`), /^QQQ$/m);
  });

  await t.test('owners cannot write the list; only the sync (service role) does', () => {
    assert.match(as(A, `insert into public.coinbase_unpriced (user_id, asset_symbol, amount) values ('${A}', 'NEW', 1)`), /permission denied/);
    assert.match(as(A, `update public.coinbase_unpriced set amount = 0`), /permission denied/);
    assert.match(as(A, `delete from public.coinbase_unpriced`), /permission denied/);
    assert.match(admin(`select has_table_privilege('anon', 'public.coinbase_unpriced', 'select')`), /^f$/);
  });

  await t.test('a symbol the sync could not have stored is refused', () => {
    assert.throws(() => admin(`insert into public.coinbase_unpriced (user_id, asset_symbol, amount) values ('${A}', 'a"b', 1)`), /coinbase_unpriced_asset_symbol_check/);
  });

  await t.test('deleting the account deletes its list', () => {
    admin(`delete from auth.users where id = '${B}'`);
    assert.strictEqual(admin(`select count(*) from public.coinbase_unpriced where user_id = '${B}'`), '0');
  });

  await t.test('the rollback drops the table', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(admin(`select to_regclass('public.coinbase_unpriced') is null`), 't');
    assert.ok(fs.existsSync(`supabase/rollbacks/${NAME}.down.sql`));
  });
});
