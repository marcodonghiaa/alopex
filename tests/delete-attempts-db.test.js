// FN-5: delete-account claims one 'delete' attempt per password check (5 per 15 minutes,
// 20270130000000_delete_attempts), so a stolen session can't guess the password without limit.
// Reuses splitwise_attempt. Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270130000000_delete_attempts';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';

test('delete attempts', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('delete_attempts', { upTo: NAME });
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}');
    insert into public.splitwise_attempts (user_id, kind) values ('${A}', 'statement'), ('${A}', 'connect')`);
  const claim = (who) => admin(`select public.splitwise_attempt('${who}', 'delete', 5, '15 minutes')`);

  await t.test('before: the delete kind is refused', () => {
    assert.throws(() => claim(A), /splitwise_attempts_kind_check/);
  });

  await t.test('existing rows survive the migration, which is safe to re-run', () => {
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.strictEqual(admin(`select count(*) from public.splitwise_attempts`), '2');
  });

  await t.test('5 password checks per user, then false; other users and kinds count apart', () => {
    for (let i = 0; i < 5; i++) assert.strictEqual(claim(A), 't');
    assert.strictEqual(claim(A), 'f');
    assert.strictEqual(claim(B), 't');
    assert.strictEqual(admin(`select public.splitwise_attempt('${A}', 'statement', 10, '10 minutes')`), 't');
  });

  await t.test('signed-in users still cannot claim attempts themselves', () => {
    assert.match(as(A, `select public.splitwise_attempt('${A}', 'delete', 100, '1 second')`), /permission denied/);
  });

  await t.test('the rollback removes delete rows and restores the old kinds', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(admin(`select count(*) from public.splitwise_attempts where kind = 'delete'`), '0');
    assert.throws(() => claim(A), /splitwise_attempts_kind_check/);
    applySql(`supabase/migrations/${NAME}.sql`);
  });
});
