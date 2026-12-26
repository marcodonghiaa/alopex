// DB-4: Supabase's default privileges gave anon every privilege (arwdDxt) on the older user tables
// and views, so RLS was the only barrier: one `using (true)` policy or a forgotten `enable row
// level security` would have opened that table to the public anon key. authenticated also held
// TRUNCATE, REFERENCES and TRIGGER, which no user needs. 20270128000000 revokes them, for tables
// added later too (default privileges). The dashboard sends nothing to the Data API before sign-in
// (only GoTrue calls), and anon still runs the require_mfa pre-request hook. Real Postgres, every
// migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270128000000_revoke_anon_table_grants';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const ALL = 'select,insert,update,delete,truncate,references,trigger';
const EXTRA = 'truncate,references,trigger';

test('anon gets no table privileges; authenticated only the four it needs', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('anon_table_grants');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}');
    insert into public.accounts (uid, user_id, currency) values (gen_random_uuid(), '${A}', 'EUR')`);
  const holders = (role, privs) => admin(`select coalesce(string_agg(c.relname, ',' order by c.relname), '') from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and has_table_privilege('${role}', c.oid, '${privs}')`);
  const asAnon = (q) => admin(`begin; set local role anon; set local request.jwt.claims = '{"role":"anon"}'; ${q}; commit;`);

  await t.test('anon holds nothing on any public table or view', () => {
    assert.strictEqual(holders('anon', ALL), '');
    assert.throws(() => asAnon('select count(*) from public.accounts'), /permission denied for table accounts/);
    assert.throws(() => asAnon('select count(*) from public.v_transactions_eur'), /permission denied/);
  });

  await t.test('authenticated keeps select/insert/update/delete only', () => {
    assert.strictEqual(holders('authenticated', EXTRA), '');
    assert.match(holders('authenticated', 'select'), /(^|,)accounts(,|$)/);
    assert.strictEqual(as(A, 'select count(*) from public.accounts'), '1');
    assert.doesNotMatch(as(A, `insert into public.category_rules (user_id, match_field, match_text, set_category)
      values ('${A}', 'creditor_name', 'Shop', 'Groceries')`), /ERROR/);
  });

  await t.test('anon still runs the MFA pre-request hook', () => {
    assert.strictEqual(asAnon('select 1 from (select public.require_mfa()) x'), '1');
  });

  await t.test('a table added later grants anon nothing (default privileges)', () => {
    admin('create table public.later_table (id int)');
    assert.strictEqual(admin(`select has_table_privilege('anon', 'public.later_table', '${ALL}')`), 'f');
    assert.strictEqual(admin(`select has_table_privilege('authenticated', 'public.later_table', '${EXTRA}')`), 'f');
    assert.strictEqual(admin(`select has_table_privilege('authenticated', 'public.later_table', 'select,insert,update,delete')`), 't');
    admin('drop table public.later_table');
  });

  await t.test('rollback restores the old grants; re-apply works', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.match(holders('anon', 'select'), /(^|,)accounts(,|$)/);
    assert.doesNotMatch(holders('anon', 'select'), /holding_trades/); // revoked before this migration, stays so
    assert.match(holders('authenticated', 'truncate'), /(^|,)user_categories(,|$)/);
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.strictEqual(holders('anon', ALL), '');
    assert.strictEqual(holders('authenticated', EXTRA), '');
  });
});
