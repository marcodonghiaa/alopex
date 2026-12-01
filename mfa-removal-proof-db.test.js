// H359: a stolen signed-in (aal2) token could call GoTrue's unenroll and turn two-step sign-in
// off with no password or code. 20270201000000_mfa_removal_needs_proof refuses any delete of a
// verified factor unless remove_mfa_factor (service role, called by the remove-authenticator
// function after it checked a password or fresh code) asked for it. Unfinished (unverified)
// factors and deleting the whole user still work. Real Postgres. Needs RLS_TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert');
const { fullChainDb, skip } = require('./full-chain-db');

const NAME = '20270201000000_mfa_removal_needs_proof';
const A = 'aaaaaaaa-0000-0000-0000-000000000001';
const B = 'bbbbbbbb-0000-0000-0000-000000000002';
const FA = 'faaaaaaa-0000-0000-0000-000000000001';
const FA2 = 'faaaaaaa-0000-0000-0000-000000000002';
const FU = 'fbbbbbbb-0000-0000-0000-000000000003';
const FB = 'fccccccc-0000-0000-0000-000000000004';

test('2FA removal needs proof', { skip }, async (t) => {
  const { admin, as, applySql, drop } = fullChainDb('mfa_removal_proof', { upTo: NAME });
  t.after(drop);
  // GoTrue's real table cascades from auth.users; the shim's doesn't.
  admin(`alter table auth.mfa_factors add foreign key (user_id) references auth.users(id) on delete cascade;
    insert into auth.users (id) values ('${A}'), ('${B}');
    insert into auth.mfa_factors (id, user_id, status, factor_type) values
      ('${FA}', '${A}', 'verified', 'totp'), ('${FA2}', '${A}', 'verified', 'totp'),
      ('${FU}', '${A}', 'unverified', 'totp'), ('${FB}', '${B}', 'verified', 'totp')`);
  const factors = () => admin(`select string_agg(id::text, ',' order by id) from auth.mfa_factors`);
  // GoTrue deletes as its own role, as one statement.
  const gotrueDelete = (id) => { try { admin(`delete from auth.mfa_factors where id = '${id}'`); return 'ok'; } catch (e) { return String(e.stderr); } };

  applySql(`supabase/migrations/${NAME}.sql`);
  applySql(`supabase/migrations/${NAME}.sql`); // safe to re-run

  await t.test('a direct delete of a verified factor (GoTrue unenroll) is refused', () => {
    assert.match(gotrueDelete(FA), /mfa_removal_needs_proof/);
    assert.match(factors(), new RegExp(FA));
  });

  await t.test('an unfinished (unverified) factor can still be removed directly', () => {
    assert.strictEqual(gotrueDelete(FU), 'ok');
  });

  await t.test('signed-in users cannot call remove_mfa_factor', () => {
    assert.match(as(A, `select public.remove_mfa_factor('${A}', '${FA}')`), /permission denied/);
  });

  await t.test('remove_mfa_factor removes only that user\'s factor, and only that one', () => {
    assert.strictEqual(admin(`select public.remove_mfa_factor('${A}', '${FB}')`), 'f'); // B's factor
    assert.strictEqual(admin(`select public.remove_mfa_factor('${A}', '${FA}')`), 't');
    assert.strictEqual(factors(), [FA2, FB].join(','));
    // The permission lasts only for that call's transaction: a later direct delete is refused.
    assert.match(gotrueDelete(FA2), /mfa_removal_needs_proof/);
  });

  await t.test('the lost-phone recovery in UPGRADING.md works for the instance owner', () => {
    const doc = require('node:fs').readFileSync('UPGRADING.md', 'utf8');
    const sql = doc.match(/`(select public\.remove_mfa_factor\(user_id, id\)[^`]*)`/)[1];
    admin(`update auth.users set email = 'you@example.com' where id = '${B}'`);
    admin(sql);
    assert.strictEqual(factors(), FA2);
    admin(`insert into auth.mfa_factors (id, user_id, status, factor_type) values ('${FB}', '${B}', 'verified', 'totp')`);
  });

  await t.test('deleting the user still removes their factors (delete-account)', () => {
    admin(`delete from auth.users where id = '${B}'`);
    assert.strictEqual(factors(), FA2);
  });

  await t.test('the rollback lets GoTrue delete again', () => {
    applySql(`supabase/rollbacks/${NAME}.down.sql`);
    assert.strictEqual(gotrueDelete(FA2), 'ok');
    assert.match(as(A, `select 1`), /^1$/);
    assert.throws(() => admin(`select public.remove_mfa_factor('${A}', '${FA2}')`), /does not exist/);
  });
});
