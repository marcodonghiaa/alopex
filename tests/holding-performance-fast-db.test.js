// 20270204000000_holding_performance_fast: holding_performance() with index lookups gives exactly the
// rows of the previous function (messy data: sparse days, zero prices, a coin on two sources with
// different prices the same day, currencies with rate gaps, sold holdings kept by their trades,
// holdings with no price yet, both p_last_move modes, many start days), per user.
// holding_performance_days() returns those rows for many days in one JSON value. Rollback too.
// Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270204000000_holding_performance_fast';
const A = 'aaaaaaaa-0000-0000-0000-00000000000a';
const B = 'bbbbbbbb-0000-0000-0000-00000000000b';

// Random but repeatable rows for one user (setseed), anchored on a fixed day.
const seed = (u, s) => `select setseed(${s});
do $$
declare u uuid := '${u}'; i int; src text; d0 date := '2026-06-01';
begin
  insert into auth.users(id) values (u);
  for i in 1..12 loop
    insert into public.portfolio_holdings(user_id, isin, yahoo_symbol, name, shares, broker_label, asset_type)
      values (u, 'IE' || i, 'S' || i, 'S' || i, case when i in (4, 9) then 0 else i end, 'b', 'Stock');
    -- 11 and 12 have no price at all; 5 stops updating 30 days early; some zero prices.
    if i < 11 then
      insert into public.portfolio_snapshots(user_id, isin, snapshot_date, price, currency, value_native, value_eur)
        select u, 'IE' || i, d::date,
          case when random() < 0.05 then 0 else round((10 + random() * 90)::numeric, 2) end,
          (array['EUR', 'USD', 'GBP', 'JPY'])[1 + i % 4], 1, 1
        from generate_series(d0 - 400 + i * 15, d0 - (case when i = 5 then 30 else 0 end), '1 day') d
        where random() < 0.5;
    end if;
  end loop;
  -- Sold stocks 4 and 9 (0 shares) stay through their trades; 12 has a trade but no price.
  insert into public.holding_trades(user_id, kind, key, side, trade_date, shares, price_eur)
    values (u, 'stock', 'IE4', 'buy', d0 - 300, 1, 50), (u, 'stock', 'IE12', 'buy', d0 - 10, 1, 5),
      (u, 'crypto', 'X5', 'buy', d0 - 200, 1, 100);
  for i in 1..6 loop
    foreach src in array array['Ledger', 'Coinbase'] loop
      continue when i in (2, 3) and src = 'Coinbase';
      insert into public.crypto_holdings(user_id, asset_symbol, name, amount, source, coingecko_id)
        values (u, 'X' || i, 'X' || i, case when i = 5 then 0 else 1 end, src, 'x' || i);
      insert into public.crypto_snapshots(user_id, asset_symbol, source, snapshot_date, amount, price_usd, value_usd, value_eur)
        select u, 'X' || i, src, d::date, 1,
          case when random() < 0.05 then 0 else round((100 + random() * 900)::numeric, 2) end, 1, 1
        from generate_series(d0 - 380 + i * 10, d0, '1 day') d
        where random() < 0.6;
    end loop;
  end loop;
  -- Some days flat, so p_last_move has to look back for a different price.
  update public.portfolio_snapshots set price = 42 where user_id = u and isin = 'IE1' and snapshot_date > d0 - 5;
  update public.crypto_snapshots set price_usd = 7 where user_id = u and asset_symbol = 'X1' and snapshot_date > d0 - 9;
end $$;`;

const DAYS = ['1970-01-01', '2025-04-01', '2025-05-17', '2025-09-30', '2026-01-01', '2026-03-15', '2026-05-01',
  '2026-05-28', '2026-06-01', '2026-07-01'];

test('holding_performance with index lookups: same rows, many days in one request, rollback', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('hp_fast', { upTo: NAME });
  t.after(drop);
  // Rates with gaps: GBP starts late (early days have no rate), JPY never has one.
  admin(`insert into public.fx_rates(date, currency, rate_to_eur)
    select d::date, 'USD', round((0.8 + random() * 0.2)::numeric,4) from generate_series('2025-01-01'::date, '2026-06-01'::date, '4 days') d
    union all
    select d::date, 'GBP', 1.15 from generate_series('2025-08-01'::date, '2026-06-01'::date, '9 days') d;`);
  admin(seed(A, 0.31));
  admin(seed(B, 0.42));
  admin('alter function public.holding_performance(date, boolean) rename to holding_performance_before;');

  applySql(`supabase/migrations/${NAME}.sql`);
  admin('grant execute on function public.holding_performance_before(date, boolean) to authenticated;');
  for (const u of [A, B]) {
    for (const day of DAYS) {
      for (const move of [false, true]) {
        const args = `'${day}', ${move}`;
        const diff = as(u, `select (select count(*) from (select * from public.holding_performance_before(${args})
            except select * from public.holding_performance(${args})) x)
          || ' ' || (select count(*) from (select * from public.holding_performance(${args})
            except select * from public.holding_performance_before(${args})) y)
          || ' ' || (select count(*) from public.holding_performance(${args}))`);
        const [gone, extra, rows] = diff.split(' ');
        assert.strictEqual(`${gone} ${extra}`, '0 0', `${u} ${args}: same rows (${diff})`);
        assert.ok(Number(rows) >= 14, `${u} ${args}: every held, sold-with-trades and coin row (${rows})`);
      }
    }
  }
  // The statuses the data was built to reach, so the comparison covered them.
  const statuses = as(A, `select string_agg(distinct status, ',' order by status) from (
    select status from public.holding_performance('2026-01-01') union all select status from public.holding_performance('1970-01-01')) s`);
  assert.strictEqual(statuses, 'no_price,ok,since,stale');

  // Many days in one request: each day's rows equal that day's call, as JSON.
  const days = JSON.parse(as(A, `select public.holding_performance_days(array['2026-01-01', '2026-05-01', '2026-01-01', null]::date[])::text`));
  assert.deepStrictEqual(Object.keys(days).sort(), ['2026-01-01', '2026-05-01'], 'each day once, nulls skipped');
  for (const day of ['2026-01-01', '2026-05-01']) {
    const one = JSON.parse(as(A, `select coalesce(jsonb_agg(to_jsonb(r)), '[]')::text from public.holding_performance('${day}') r`));
    assert.deepStrictEqual(days[day], one, `${day}: same rows as the single call`);
  }
  assert.ok(days['2026-01-01'].every((r) => 'start_price_eur' in r && 'kind' in r && 'status' in r));
  // Another user's days are theirs; no days, an empty object; too many days refused.
  const b = JSON.parse(as(B, `select public.holding_performance_days(array['2026-01-01']::date[])::text`));
  assert.notDeepStrictEqual(b['2026-01-01'], days['2026-01-01']);
  assert.strictEqual(as(A, `select public.holding_performance_days(array[]::date[])::text`), '{}');
  assert.match(as(A, `select public.holding_performance_days(array(select '2026-01-01'::date + i from generate_series(1, 61) i))`), /1 to 60 days/);
  let refused = '';
  try { admin(`begin; set local role anon; select public.holding_performance_days(array['2026-01-01']::date[]); rollback;`); } catch (e) { refused = String(e.stderr); }
  assert.match(refused, /permission denied/);
  // The index the coin lookups walk.
  assert.strictEqual(admin(`select count(*) from pg_indexes where indexname = 'crypto_snapshots_user_symbol_date'`), '1');

  applySql(`supabase/rollbacks/${NAME}.down.sql`);
  for (const day of ['2025-05-17', '2026-05-28']) {
    for (const move of [false, true]) {
      const args = `'${day}', ${move}`;
      assert.strictEqual(as(A, `select count(*) from (select * from public.holding_performance_before(${args})
        except select * from public.holding_performance(${args})) x`), '0', `rollback ${args}`);
    }
  }
  assert.strictEqual(admin(`select count(*) from pg_proc where proname = 'holding_performance_days'`), '0');
  assert.strictEqual(admin(`select count(*) from pg_indexes where indexname = 'crypto_snapshots_user_symbol_date'`), '0');
});
