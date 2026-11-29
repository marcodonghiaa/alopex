import { assertEquals } from "jsr:@std/assert@1.0.19";
import { type DeleteAccountDeps, deleteAccountHandler } from "./handler.ts";
import { mfaRefusal } from "../_shared/mfa.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const BODY = { confirm: "DELETE", password: "pw" };

type Over = {
  user?: { id: string; email?: string } | null;
  authDown?: boolean;
  emailError?: unknown;
  mfa?: { data: unknown; error: { code?: string } | null };
  signedInAs?: string | null;
  passwordError?: unknown;
  allowed?: { data: unknown; error: unknown };
  sessions?: { data: { session_id: string }[] | null; error: unknown };
  accountSessions?: { data: { bank_session_id: string | null }[] | null; error: unknown };
  deleteError?: unknown;
  closeFails?: boolean;
  signOutFails?: boolean;
  attempt?: { data: unknown; error: unknown };
};

function setup(o: Over = {}) {
  const steps: string[] = [];
  const deps: DeleteAccountDeps = {
    userIdFor: (authorization) => {
      steps.push(`getUser ${authorization}`);
      if (o.authDown) return Promise.reject(new Error("auth down"));
      const user = "user" in o ? o.user! : { id: "u1", email: "a@b.c" };
      return Promise.resolve(user?.id ?? null);
    },
    mfaRefusal: () =>
      mfaRefusal({ rpc: (fn: string) => (steps.push(fn), Promise.resolve(o.mfa ?? { data: true, error: null })) }),
    user: (userId) => {
      steps.push(`email ${userId}`);
      const user = "user" in o ? o.user! : { id: "u1", email: "a@b.c" };
      return Promise.resolve({ data: { user }, error: o.emailError ?? null });
    },
    signIn: (email, password) => {
      steps.push(`signIn ${email} ${password}`);
      const id = "signedInAs" in o ? o.signedInAs : "u1";
      const session = id && !o.passwordError ? { access_token: "check-jwt" } : null;
      return Promise.resolve({ data: { user: id ? { id } : null, session }, error: o.passwordError ?? null });
    },
    signOut: (accessToken) => {
      steps.push(`signOut ${accessToken}`);
      return o.signOutFails ? Promise.reject(new Error("auth down")) : Promise.resolve({ error: null });
    },
    rpc: (fn, args) => {
      if (fn === "splitwise_attempt") {
        steps.push(`${fn} ${args.p_user} ${args.p_kind} ${args.p_max} ${args.p_window}`);
        return Promise.resolve(o.attempt ?? { data: true, error: null });
      }
      steps.push(`${fn} ${args.p_user}`);
      return Promise.resolve(o.allowed ?? { data: true, error: null });
    },
    sessionIds: (userId) => (steps.push(`sessions ${userId}`), Promise.resolve(o.sessions ?? { data: [{ session_id: "s1" }], error: null })),
    accountSessionIds: (userId) => (
      steps.push(`account sessions ${userId}`),
        Promise.resolve(o.accountSessions ?? { data: [{ bank_session_id: "s1" }, { bank_session_id: null }], error: null })
    ),
    deleteUser: (userId) => (steps.push(`deleteUser ${userId}`), Promise.resolve({ error: o.deleteError ?? null })),
    closeSessions: (ids) => {
      steps.push(`close ${ids.join(",")}`);
      return o.closeFails ? Promise.reject(new Error("eb down")) : Promise.resolve(ids.length);
    },
  };
  const call = async (body: unknown = BODY, method = "POST") => {
    const res = await deleteAccountHandler(deps)(
      new Request("http://x/delete-account", {
        method,
        headers: { Authorization: "Bearer jwt" },
        body: method === "POST" ? JSON.stringify(body) : undefined,
      }),
      json,
    );
    return { status: res.status, body: await res.json() };
  };
  return { call, steps };
}

const SORRY = { error: "Couldn't delete the account, please try again" };

Deno.test("password checked, then owner guard, then delete, then bank sessions closed", async () => {
  const s = setup();
  assertEquals(await s.call(), { status: 200, body: { ok: true } });
  assertEquals(s.steps, [
    "getUser Bearer jwt",
    "mfa_satisfied",
    "email u1",
    "splitwise_attempt u1 delete 5 15 minutes",
    "signIn a@b.c pw",
    "signOut check-jwt",
    "can_delete_user u1",
    "sessions u1",
    "account sessions u1",
    "deleteUser u1",
    "close s1",
  ]);
});

Deno.test("only POST, signed in, past two-step sign-in", async () => {
  assertEquals((await setup().call(null, "GET")).status, 405);
  assertEquals(await setup({ user: null }).call(), { status: 401, body: { error: "Not signed in" } });
  // An auth outage is "try again", not "not signed in" (callerOrReply).
  assertEquals(await setup({ authDown: true }).call(), {
    status: 503,
    body: { error: "Sign-in check is unavailable, please try again" },
  });
  const mfa = setup({ mfa: { data: false, error: null } });
  assertEquals((await mfa.call()).status, 403);
  assertEquals(mfa.steps.some((x) => x.startsWith("signIn")), false);
});

Deno.test("the body must confirm with DELETE and a password", async () => {
  assertEquals(await setup().call({ password: "pw" }), { status: 400, body: { error: "Type DELETE to confirm" } });
  for (const password of [undefined, "", 7, "x".repeat(1025)]) {
    assertEquals((await setup().call({ confirm: "DELETE", password })).body, { error: "Enter your password to confirm" });
  }
  assertEquals((await setup().call("not json")).status, 400);
  assertEquals(await setup({ user: { id: "u1" } }).call(), { status: 400, body: { error: "This account has no password to confirm with" } });
  // The email can't be read: try again, nothing deleted.
  const noEmail = setup({ emailError: { status: 500 } });
  assertEquals(await noEmail.call(), { status: 500, body: SORRY });
  assertEquals(noEmail.steps.some((x) => x.startsWith("signIn")), false);
});

Deno.test("a wrong password or another user is refused, nothing deleted", async () => {
  for (const o of [{ passwordError: { status: 400 } }, { signedInAs: "u9" }, { signedInAs: null }]) {
    const s = setup(o);
    assertEquals(await s.call(), { status: 403, body: { error: "Wrong password" } });
    assertEquals(s.steps.some((x) => x.startsWith("can_delete_user")), false);
  }
});

Deno.test("the instance owner with other users can't delete; failures stop before the delete", async () => {
  const owner = setup({ allowed: { data: false, error: null } });
  assertEquals(await owner.call(), { status: 409, body: { error: "You set up this instance: remove the other users first" } });
  assertEquals(owner.steps.includes("deleteUser u1"), false);
  assertEquals(await setup({ allowed: { data: null, error: { code: "XX000" } } }).call(), { status: 500, body: SORRY });
  const noSessions = setup({ sessions: { data: null, error: { code: "XX000" } } });
  assertEquals(await noSessions.call(), { status: 500, body: SORRY });
  assertEquals(noSessions.steps.includes("deleteUser u1"), false);
});

Deno.test("a failed delete closes no bank session; a failed close still answers ok", async () => {
  const failed = setup({ deleteError: { status: 500 } });
  assertEquals(await failed.call(), { status: 500, body: SORRY });
  assertEquals(failed.steps.some((x) => x.startsWith("close")), false);
  assertEquals(await setup({ closeFails: true }).call(), { status: 200, body: { ok: true } });
  assertEquals((await setup({ sessions: { data: null, error: null } }).call()).status, 200);
});

// H167: bank_sessions is written best effort at link time, so a session only the accounts
// remember (accounts.bank_session_id) stayed open at Enable Banking after the user was deleted.
Deno.test("sessions only the accounts remember are closed too, each once", async () => {
  const s = setup({
    sessions: { data: [{ session_id: "s1" }], error: null },
    accountSessions: { data: [{ bank_session_id: "s1" }, { bank_session_id: "s2" }, { bank_session_id: "s2" }, { bank_session_id: null }], error: null },
  });
  assertEquals(await s.call(), { status: 200, body: { ok: true } });
  assertEquals(s.steps.at(-1), "close s1,s2");
});

Deno.test("accounts' sessions unreadable: nothing is deleted", async () => {
  const s = setup({ accountSessions: { data: null, error: { code: "XX000" } } });
  assertEquals(await s.call(), { status: 500, body: SORRY });
  assertEquals(s.steps.includes("deleteUser u1"), false);
});

// H239: the password check's own session was left alive when the delete was refused or failed.
Deno.test("the password check's session is signed out at once, whatever happens next", async () => {
  const owner = setup({ allowed: { data: false, error: null } });
  assertEquals((await owner.call()).status, 409);
  assertEquals(owner.steps.includes("signOut check-jwt"), true);
  const other = setup({ signedInAs: "u9" });
  assertEquals((await other.call()).status, 403);
  assertEquals(other.steps.includes("signOut check-jwt"), true);
  // No session (wrong password): nothing to sign out.
  const wrong = setup({ passwordError: { status: 400 } });
  assertEquals((await wrong.call()).status, 403);
  assertEquals(wrong.steps.some((x) => x.startsWith("signOut")), false);
  // A failed sign-out doesn't block the delete.
  assertEquals(await setup({ signOutFails: true }).call(), { status: 200, body: { ok: true } });
});

// FN-5: every call tried the password, so a stolen session could guess it without limit (GoTrue
// only sees the function's own address). One attempt is claimed per password check (5 per 15
// minutes, splitwise_attempt kind 'delete', 20270130000000) before the sign-in.
Deno.test("password checks are limited: over the limit or unable to count, no sign-in is tried", async () => {
  const limited = setup({ attempt: { data: false, error: null } });
  assertEquals(await limited.call(), { status: 429, body: { error: "Too many tries. Wait 15 minutes and try again." } });
  assertEquals(limited.steps.some((x) => x.startsWith("signIn")), false);
  const down = setup({ attempt: { data: null, error: { code: "XX000" } } });
  assertEquals(await down.call(), { status: 503, body: { error: "Couldn't check your password right now. Try again later." } });
  assertEquals(down.steps.some((x) => x.startsWith("signIn")), false);
});
