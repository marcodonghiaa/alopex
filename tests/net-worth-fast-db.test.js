// 20270203000000_net_worth_fast: v_net_worth_daily rebuilt in one pass gives exactly the numbers of
// the previous view (messy data: sparse days, gaps past the 31-day bank cut-off, manual and foreign
// accounts, a currency with no rate, debts, coins and ISINs on their own days, holdings sold), and
// net_worth_series() returns the three Net Worth sources as one JSON value, per user. Rollback too.
// Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270203000000_net_worth_fast';
const A = 'aaaaaaaa-0000-0000-0000-00000000000a';
const B = 'bbbbbbbb-0000-0000-0000-00000000000b';
const VIEW = 'v_net_worth_daily';

// Random but repeatable rows for one user (setseed), anchored on a fixed day.
const seed = (u, s) => `select setseed(${s});
do $$
declare u uuid := '${u}'; a uuid; i int; cur text; d0 date := '2026-06-01';
begin
  insert into auth.users(id) values (u);
  for i in 1..8 loop
    a := gen_random_uuid();
    cur := (array['EUR','USD','GBP','JPY'])[1 + i % 4];
    insert into public.accounts(uid, user_id, currency, manual, account_type)
      values (a, u, cur, i in (2, 5), (array[null, 'credit_card', 'loan', null, 'checking'])[1 + i % 5]);
    insert into public.net_worth_snapshots(account_uid, user_id, currency, amount, snapshot_date)
      select a, u, cur, round((random() * 20000 - 2000)::numeric, 2), d::date
      from generate_series(d0 - 400, d0, '1 day') d
      where random() < (case when i in (2, 5) then 0.03 else 0.3 end)
        and not (i in (3, 4) and d::date between d0 - 300 and d0 - 200);
  end loop;
  for i in 1..10 loop
    insert into public.portfolio_holdings(user_id, isin, yahoo_symbol, name, shares, broker_label, asset_type)
      values (u, 'IE' || i, 'S' || i, 'S' || i, 1, 'b', case when i % 3 = 0 then 'Bond' else 'Stock' end);
    insert into public.portfolio_snapshots(user_id, isin, snapshot_date, price, currency, value_native, value_eur)
      select u, 'IE' || i, d::date, 1, 'EUR', 1,
        case when random() < 0.05 then null else round((random() * 900)::numeric, 2) end
      from generate_series(d0 - 400 + i * 20, d0 - (case when i > 6 then 100 else 0 end), '1 day') d
      where random() < 0.4;
  end loop;
  for i in 1..6 loop
    insert into public.crypto_holdings(user_id, asset_symbol, name, amount, source, coingecko_id)
      values (u, 'X' || i, 'X' || i, 1, (array['Ledger', 'Coinbase'])[1 + i % 2], 'x' || i);
    insert into public.crypto_snapshots(user_id, asset_symbol, source, snapshot_date, amount, price_usd, value_usd, value_eur)
      select u, 'X' || i, (array['Ledger', 'Coinbase'])[1 + i % 2], d::date, 1, 1, 1, round((random() * 300)::numeric, 2)
      from generate_series(d0 - 380, d0 - (case when i > 3 then 60 else 0 end), '1 day') d
      where random() < 0.25;
  end loop;
end $$;`;

test('net worth view in one pass: same numbers, one-request series, rollback', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('net_worth_fast', { upTo: NAME });
  t.after(drop);
  admin(`insert into public.fx_rates(date, currency, rate_to_eur)
    select d::date, c, round((0.8 + random() * 0.4)::numeric, 4)
    from generate_series('2025-01-01'::date, '2026-06-01'::date, '3 days') d, unnest(array['USD', 'GBP']) c;`);
  admin(seed(A, 0.11));
  admin(seed(B, 0.22));
  // Sold holdings: the snapshots stay (as if the delete had not cascaded), so the "latest day or
  // still held" rule is exercised, not only the still-held half.
  const sold = `alter table public.portfolio_snapshots drop constraint portfolio_snapshots_user_id_isin_fkey;
    alter table public.crypto_snapshots drop constraint crypto_snapshots_user_id_asset_symbol_source_fkey;
    delete from public.portfolio_holdings where user_id = '${B}' and isin in ('IE3', 'IE7', 'IE8', 'IE9', 'IE10');
    delete from public.crypto_holdings where user_id = '${B}' and asset_symbol in ('X4', 'X5', 'X6');`;
  admin(sold);
  admin(`create table public.before_out as select * from public.${VIEW};`);
  const before = admin('select count(*) from public.before_out');
  assert.ok(Number(before) > 500, `enough days to compare: ${before}`);
  const diff = () => admin(`select (select count(*) from (select * from public.before_out except select * from public.${VIEW}) x)
    || ' ' || (select count(*) from (select * from public.${VIEW} except select * from public.before_out) y)`);

  applySql(`supabase/migrations/${NAME}.sql`);
  assert.strictEqual(diff(), '0 0', 'every row and number equal to the previous view');
  // And per user through row level security.
  assert.strictEqual(as(A, `select count(*) from public.${VIEW}`),
    admin(`select count(*) from public.before_out where user_id = '${A}'`));

  // The series: this user's rows only, the same values the page read from the three sources.
  const series = (u) => JSON.parse(as(u, 'select public.net_worth_series()::text'));
  const s = series(A);
  assert.deepStrictEqual(Object.keys(s).sort(), ['history', 'live', 'reconstructed']);
  assert.strictEqual(s.live.length, Number(admin(`select count(*) from public.before_out where user_id = '${A}'`)));
  const last = admin(`select total_eur from public.before_out where user_id = '${A}' order by snapshot_date desc limit 1`);
  assert.strictEqual(s.live.at(-1).total_eur, Number(last));
  assert.deepStrictEqual(Object.keys(s.live[0]).sort(), ['bank_total_eur', 'crypto_total_eur', 'liabilities_eur',
    'portfolio_bonds_eur', 'portfolio_total_eur', 'snapshot_date', 'total_eur']);
  const sorted = s.live.map((r) => r.snapshot_date);
  assert.deepStrictEqual(sorted, [...sorted].sort(), 'oldest day first');
  admin(`insert into public.net_worth_history(user_id, snapshot_date, stocks_eur, cash_eur, total_eur) values ('${A}', '2024-12-31', 10, 5, 15);
    insert into public.net_worth_reconstructed(user_id, snapshot_date, stocks_eur, bonds_eur, cash_eur) values ('${A}', '2025-01-31', 1, 2, 3);`);
  const s2 = series(A);
  assert.deepStrictEqual(s2.history, [{ snapshot_date: '2024-12-31', stocks_eur: 10, bonds_eur: 0, crypto_eur: 0,
    cash_eur: 5, other_eur: 0, liabilities_eur: 0, total_eur: 15 }]);
  assert.deepStrictEqual(s2.reconstructed, [{ snapshot_date: '2025-01-31', stocks_eur: 1, bonds_eur: 2, cash_eur: 3, crypto_eur: 0 }]);
  assert.deepStrictEqual(series(B).history, [], 'another user sees none of it');
  // A user with nothing yet: empty lists, not nulls.
  const C = 'cccccccc-0000-0000-0000-00000000000c';
  admin(`insert into auth.users(id) values ('${C}')`);
  assert.deepStrictEqual(series(C), { live: [], history: [], reconstructed: [] });
  // Signed out: refused.
  let refused = '';
  try { admin('begin; set local role anon; select public.net_worth_series(); rollback;'); } catch (e) { refused = String(e.stderr); }
  assert.match(refused, /permission denied/);

  applySql(`supabase/rollbacks/${NAME}.down.sql`);
  assert.strictEqual(diff(), '0 0', 'rollback restores the previous view');
  assert.strictEqual(admin(`select count(*) from pg_proc where proname = 'net_worth_series'`), '0');
});
