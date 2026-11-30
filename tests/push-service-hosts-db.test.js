// FN-7: push_endpoint_ok (20270118000000) let any DNS name through, so an endpoint like
// https://169.254.169.254.nip.io/x made the notify job POST to an internal address every hour.
// 20270131000000 allows only the browsers' push services: fcm.googleapis.com (Chrome, Edge,
// Android), updates.push.services.mozilla.com (Firefox), web.push.apple.com (Safari) and
// *.notify.windows.com (Windows). Rows on other hosts could never get a push and are deleted.
// Real Postgres, every migration. Needs psql and RLS_TEST_DATABASE_URL; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270131000000_push_service_hosts';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const OK = ['https://fcm.googleapis.com/fcm/send/a1', 'https://updates.push.services.mozilla.com/wpush/v2/gAAA',
  'https://web.push.apple.com/QH9x', 'https://wns2-par02p.notify.windows.com/w/?token=AwY'];
const BAD = ['https://169.254.169.254.nip.io/x', 'https://10-0-0-5.sslip.io/x', 'https://push.example.com/x',
  'https://fcm.googleapis.com.evil.com/x', 'https://fcm.googleapis.com:8443/x', 'https://notify.windows.com/x'];

test('push endpoints are limited to the push services', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('push_hosts', { upTo: NAME });
  t.after(drop);
  admin(`insert into auth.users (id) values ('${A}')`);
  const insert = (ep) => as(A, `insert into public.push_subscriptions (user_id, endpoint, p256dh, auth) values ('${A}', '${ep}', 'k', 'a')`);
  const claim = (ep) => as(A, `select public.claim_push_subscription('${ep}', 'k', 'a')`);
  const endpoints = () => admin(`select string_agg(endpoint, ',' order by endpoint) from public.push_subscriptions`);

  await t.test('before: any DNS name is stored', () => {
    assert.doesNotMatch(insert(BAD[0]), /ERROR/);
    assert.doesNotMatch(insert(OK[0]), /ERROR/);
  });

  await t.test('the migration deletes rows on other hosts and keeps push-service ones', () => {
    applySql(`supabase/migrations/${NAME}.sql`);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.strictEqual(endpoints(), OK[0]);
  });

  await t.test('direct inserts and the claim RPC take only push-service hosts', () => {
    for (const ep of BAD) {
      assert.match(insert(ep), /push_subscriptions_valid/, ep);
      assert.match(claim(ep), /push_subscriptions_valid|invalid push endpoint/, ep);
    }
    for (const ep of OK.slice(1)) assert.doesNotMatch(claim(ep), /ERROR/, ep);
    assert.strictEqual(admin('select count(*) from public.push_subscriptions'), '4');
  });

  await t.test('rollback lets any DNS name in again; re-apply works', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.doesNotMatch(insert(BAD[1]), /ERROR/);
    applySql(`supabase/migrations/${NAME}.sql`);
    assert.doesNotMatch(endpoints(), /sslip/);
  });
});
