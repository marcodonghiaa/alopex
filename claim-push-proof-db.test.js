// DB-5: claim_push_subscription (20261231000000) moved any existing endpoint to the caller, so a
// user who learned another user's endpoint URL (a log, a screenshot) could take that device's
// pushes. 20270129000000 only moves it when the caller also sends the stored p256dh and auth: the
// browser that holds the subscription has them, someone with the URL alone does not. The owner can
// still refresh their own keys. Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270129000000_claim_push_proof';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const EP = 'https://fcm.googleapis.com/fcm/send/abc';

test('claim_push_subscription needs the stored keys to take an endpoint over', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('claim_push_proof');
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}'), ('${B}')`);
  const claim = (who, p256dh, auth) => as(who, `select public.claim_push_subscription('${EP}', '${p256dh}', '${auth}')`);
  const row = () => admin(`select user_id || ':' || p256dh || ':' || auth from public.push_subscriptions where endpoint = '${EP}'`);

  await t.test('another user with the URL but other keys is refused; nothing changes', () => {
    assert.doesNotMatch(claim(A, 'keyA', 'authA'), /ERROR/);
    assert.match(claim(B, 'keyB', 'authB'), /registered with other keys/);
    assert.match(claim(B, 'keyA', 'authB'), /registered with other keys/);
    assert.strictEqual(row(), `${A}:keyA:authA`);
  });

  await t.test('the same browser (same keys) moves to the next user', () => {
    assert.doesNotMatch(claim(B, 'keyA', 'authA'), /ERROR/);
    assert.strictEqual(row(), `${B}:keyA:authA`);
  });

  await t.test('the owner can refresh their own keys', () => {
    assert.doesNotMatch(claim(B, 'keyB2', 'authB2'), /ERROR/);
    assert.strictEqual(row(), `${B}:keyB2:authB2`);
  });

  await t.test('rollback brings back the unconditional takeover; re-apply works', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.doesNotMatch(claim(A, 'x', 'y'), /ERROR/);
    assert.strictEqual(row(), `${A}:x:y`);
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.match(claim(B, 'keyB', 'authB'), /registered with other keys/);
  });
});
