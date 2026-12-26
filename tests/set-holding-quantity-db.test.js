// set_holding_quantity with no stored FX rate: today's EUR value comes from the rate implied by the
// holding's own latest snapshot, on a real Postgres with every migration.
// Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const ISIN = 'US0000000001';
// The function dates today's row in UTC.
const day = (ago) => `(now() at time zone 'utc')::date - ${ago}`;

// The same cases run for both kinds. `snap` takes [days ago, quantity, EUR value or null]; the price is always 10.
const KINDS = {
  stock: {
    holding: (user) => `insert into public.portfolio_holdings (user_id, isin, yahoo_symbol, name, shares, broker_label) values ('${user}', '${ISIN}', 'AAA', 'Acme', 7, 'T');`,
    snap: (user, [ago, qty, eur], currency = 'USD') => `insert into public.portfolio_snapshots (user_id, isin, snapshot_date, price, currency, value_native, value_eur)
      values ('${user}', '${ISIN}', ${day(ago)}, 10, '${currency}', ${10 * qty}, ${eur});`,
    set: (qty) => `select public.set_holding_quantity('stock', '${ISIN}', ${qty})`,
    row: (ago) => `select value_native || ' ' || coalesce(round(value_eur, 6)::float8::text, 'null') from public.portfolio_snapshots where user_id = '${A}' and snapshot_date = ${day(ago)}`,
  },
  crypto: {
    holding: (user, source = 'Ledger') => `insert into public.crypto_holdings (user_id, source, asset_symbol, name, amount, coingecko_id) values ('${user}', '${source}', 'BTC', 'Bitcoin', 7, 'bitcoin');`,
    snap: (user, [ago, qty, eur], source = 'Ledger') => `insert into public.crypto_snapshots (user_id, asset_symbol, source, snapshot_date, amount, price_usd, value_usd, value_eur)
      values ('${user}', 'BTC', '${source}', ${day(ago)}, ${qty}, 10, ${10 * qty}, ${eur});`,
    set: (qty) => `select public.set_holding_quantity('crypto', 'BTC', ${qty}, 'Ledger')`,
    row: (ago) => `select value_usd || ' ' || coalesce(round(value_eur, 6)::float8::text, 'null') from public.crypto_snapshots where user_id = '${A}' and source = 'Ledger' and snapshot_date = ${day(ago)}`,
  },
};
const RATE = (rate) => `insert into public.fx_rates (date, currency, rate_to_eur) values (${day(1)}, 'USD', ${rate});`;

test('set_holding_quantity keeps a EUR value without a stored rate', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('set_holding_quantity');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');`);
  const reset = (seed) => admin(`truncate public.portfolio_snapshots, public.portfolio_holdings, public.crypto_snapshots, public.crypto_holdings, public.fx_rates cascade; ${seed}`);

  for (const [kind, k] of Object.entries(KINDS)) {
    // Sets each quantity in turn as A, checking the call went through, then returns today's row.
    const change = (...quantities) => {
      for (const qty of quantities) assert.strictEqual(as(A, k.set(qty)), '1');
      return admin(k.row(0));
    };

    await t.test(`${kind}: an earlier EUR value is scaled to the new quantity and stays as it was`, () => {
      reset(k.holding(A) + k.snap(A, [2, 7, 35]) + k.snap(A, [1, 7, 63]));
      assert.strictEqual(change(5), '50 45');
      assert.strictEqual(admin(k.row(1)), '70 63');
    });
    await t.test(`${kind}: today's EUR value is scaled, not replaced by NULL`, () => {
      reset(k.holding(A) + k.snap(A, [0, 7, 63]));
      assert.strictEqual(change(5), '50 45');
    });
    await t.test(`${kind}: a newer snapshot with no EUR value is passed over`, () => {
      reset(k.holding(A) + k.snap(A, [2, 7, 63]) + k.snap(A, [1, 7, null]) + k.snap(A, [0, 7, null]));
      assert.strictEqual(change(5), '50 45');
    });
    await t.test(`${kind}: set to 0 and back on the same day uses the snapshot before the 0`, () => {
      reset(k.holding(A) + k.snap(A, [1, 7, 63]));
      assert.strictEqual(change(0), '0 0');
      assert.strictEqual(change(5), '50 45');
    });
    await t.test(`${kind}: quantity 0 is 0 EUR with no rate and no EUR history`, () => {
      reset(k.holding(A) + k.snap(A, [1, 7, null]));
      assert.strictEqual(change(0), '0 0');
    });
    await t.test(`${kind}: no EUR history leaves the EUR value NULL`, () => {
      reset(k.holding(A) + k.snap(A, [1, 7, null]));
      assert.strictEqual(change(5), '50 null');
    });
    await t.test(`${kind}: a stored rate wins over the implied one`, () => {
      reset(k.holding(A) + k.snap(A, [1, 7, 63]) + RATE(0.8));
      assert.strictEqual(change(5), '50 40');
    });
    await t.test(`${kind}: another user's snapshots are never used`, () => {
      reset(k.holding(A) + k.holding(B) + k.snap(A, [1, 7, null]) + k.snap(B, [1, 7, 63]));
      assert.strictEqual(change(5), '50 null');
    });
  }

  await t.test('stock: EUR needs no rate; an earlier value in another currency is not used', () => {
    const { holding, snap, set, row } = KINDS.stock;
    reset(holding(A) + snap(A, [1, 7, 70], 'EUR'));
    assert.strictEqual(as(A, set(5)), '1');
    assert.strictEqual(admin(row(0)), '50 50');
    reset(holding(A) + snap(A, [2, 7, 63], 'GBP') + snap(A, [1, 7, null], 'USD'));
    assert.strictEqual(as(A, set(5)), '1');
    assert.strictEqual(admin(row(0)), '50 null');
  });

  await t.test('crypto: the same coin at another source is not used', () => {
    const { holding, snap, set, row } = KINDS.crypto;
    reset(holding(A) + holding(A, 'Coinbase') + snap(A, [1, 7, null]) + snap(A, [1, 7, 63], 'Coinbase'));
    assert.strictEqual(as(A, set(5)), '1');
    assert.strictEqual(admin(row(0)), '50 null');
  });

  await t.test('rollback restores the old function with the same search_path and permissions', () => {
    const proc = `select prosecdef || ' ' || proconfig::text || ' ' || has_function_privilege('anon', oid, 'execute') || ' ' || has_function_privilege('authenticated', oid, 'execute') from pg_proc where proname = 'set_holding_quantity'`;
    const expected = 'true {"search_path=public, pg_temp"} false true';
    assert.strictEqual(admin(proc), expected);
    applySql('supabase/rollbacks/20270206000000_holding_quantity_keeps_eur.down.sql');
    assert.strictEqual(admin(proc), expected);
    const { holding, snap, set, row } = KINDS.stock;
    reset(holding(A) + snap(A, [1, 7, 63]));
    assert.strictEqual(as(A, set(5)), '1');
    assert.strictEqual(admin(row(0)), '50 null');
  });
});
