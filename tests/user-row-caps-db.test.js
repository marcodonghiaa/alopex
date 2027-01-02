// DB-2: one account on a shared install could insert rows without limit (PostgREST or the manual
// RPCs) and fill the project's disk quota for everyone. Every table a signed-in user can insert
// into now has a per-user row cap (20270126000000_user_row_caps); the service role, cron and
// migrations are not capped. Needs psql and RLS_TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270126000000_user_row_caps';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const holding = (user, n) => `('${user}', 'IE' || lpad(${n}::text, 10, '0'), 'X' || ${n} || '.DE', 'x', 1, 'Broker')`;

test('per-user row caps', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('user_row_caps');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.portfolio_holdings (user_id, isin, yahoo_symbol, name, shares, broker_label)
    select ${holding(A, 'n').slice(1, -1)} from generate_series(1, 499) n;`);
  const addHoldings = (user, from, to) => as(user, `insert into public.portfolio_holdings (user_id, isin, yahoo_symbol, name, shares, broker_label)
    select ${holding(user, 'n').slice(1, -1)} from generate_series(${from}, ${to}) n`);

  await t.test('a statement that would go over the cap fails as a whole, with a plain message', () => {
    assert.match(addHoldings(A, 500, 501), /You can keep at most 500 portfolio holdings\. Delete some before adding more\./);
    assert.strictEqual(admin(`select count(*) from public.portfolio_holdings where user_id = '${A}'`), '499');
  });

  await t.test('up to the cap works; another user has their own count', () => {
    assert.doesNotMatch(addHoldings(A, 500, 500), /ERROR/);
    assert.match(addHoldings(A, 501, 501), /at most 500 portfolio holdings/);
    assert.doesNotMatch(addHoldings(B, 1, 10), /ERROR/);
  });

  await t.test('the service role and migrations are not capped', () => {
    admin(`begin; set local request.jwt.claims = '{"role":"service_role"}';
      insert into public.portfolio_holdings (user_id, isin, yahoo_symbol, name, shares, broker_label) values ${holding(A, 9001)}; commit;`);
    admin(`insert into public.portfolio_holdings (user_id, isin, yahoo_symbol, name, shares, broker_label) values ${holding(A, 9002)}`);
    assert.strictEqual(admin(`select count(*) from public.portfolio_holdings where user_id = '${A}'`), '502');
  });

  await t.test('the definer RPCs are capped too (add_manual_debt counts accounts)', () => {
    admin(`insert into public.accounts (uid, user_id, currency) select gen_random_uuid(), '${A}', 'EUR' from generate_series(1, 500)`);
    assert.match(as(A, `select public.add_manual_debt('Loan', 100, 'EUR')`), /You can keep at most 500 accounts\./);
  });

  await t.test('every table a signed-in user can insert into has a cap and a user_id index', () => {
    const uncapped = admin(`select coalesce(string_agg(c.relname, ',' order by c.relname), '') from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
        and (c.relname in ('accounts', 'transactions')
          or exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and p.cmd in ('INSERT', 'ALL')))
        and not exists (select 1 from pg_trigger g where g.tgrelid = c.oid and g.tgname = 'user_row_cap')`);
    assert.strictEqual(uncapped, '');
    const unindexed = admin(`select coalesce(string_agg(c.relname, ',' order by c.relname), '') from pg_class c
      join pg_trigger g on g.tgrelid = c.oid and g.tgname = 'user_row_cap'
      where not exists (select 1 from pg_index i join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0]
        where i.indrelid = c.oid and a.attname = 'user_id')`);
    assert.strictEqual(unindexed, '');
  });

  await t.test('rollback removes the caps; re-apply works', () => {
    // Newest first: the tables of card_names and payment_shares use the cap function too.
    applySql('supabase/rollbacks/20270217000000_card_names.down.sql');
    applySql('supabase/rollbacks/20270212000000_payment_shares.down.sql');
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.doesNotMatch(addHoldings(A, 600, 601), /ERROR/);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.match(addHoldings(A, 602, 602), /at most 500 portfolio holdings/);
  });
});
