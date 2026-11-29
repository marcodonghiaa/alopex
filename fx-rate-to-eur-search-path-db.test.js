// DB-3: fx_rate_to_eur (20270106000000) had no pinned search_path (the advisor's mutable search_path
// lint). Harmless today (security invoker, every name qualified), but a later edit with a bare
// name would follow the caller's path. 20270127000000 pins it to '', the repo convention. Real
// Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270127000000_fx_rate_to_eur_search_path';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';

test('fx_rate_to_eur pins its search_path', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('fx_rate_search_path');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}');
    insert into public.fx_rates (currency, date, rate_to_eur) values ('USD', '2026-01-01', 0.9);`);
  const config = () => admin(`select coalesce(array_to_string(proconfig, ','), 'none') from pg_proc where oid = 'public.fx_rate_to_eur(text, date)'::regprocedure`);

  await t.test("search_path is ''; the answers are unchanged", () => {
    assert.strictEqual(config(), 'search_path=""');
    assert.strictEqual(as(A, `select public.fx_rate_to_eur('USD', '2026-03-01')`), '0.9');
    assert.strictEqual(as(A, `set local search_path = pg_temp, public; select public.fx_rate_to_eur('EUR', '2026-03-01')`), '1');
  });

  await t.test('rollback removes the setting; re-apply works', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(config(), 'none');
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.strictEqual(config(), 'search_path=""');
  });
});
