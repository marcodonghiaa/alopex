import { assertEquals } from "jsr:@std/assert@1.0.19";
import { type RemoveAuthenticatorDeps, removeAuthenticatorHandler } from "./handler.ts";
import { mfaRefusal } from "../_shared/mfa.ts";

// H359: GoTrue lets any aal2 session unenroll a factor, so a stolen token alone could turn
// two-step sign-in off. The database now refuses that (20270201000000); this function removes a
// factor only after a password or a fresh code, checked here on the server.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const F1 = "11111111-1111-4111-8111-111111111111";
const F2 = "22222222-2222-4222-8222-222222222222";

type Over = {
  user?: { id: string; email?: string } | null;
  mfa?: { data: unknown; error: { code?: string } | null };
  attempt?: { data: unknown; error: unknown };
  passwordError?: unknown;
  signedInAs?: string | null;
  factors?: { data: string[] | null; error: unknown };
  goodCodeFor?: string | null;
  verifyThrows?: boolean;
  removed?: { data: unknown; error: unknown };
};

function setup(o: Over = {}) {
  const steps: string[] = [];
  const user = "user" in o ? o.user! : { id: "u1", email: "a@b.c" };
  const deps: RemoveAuthenticatorDeps = {
    userIdFor: (authorization) => (steps.push(`getUser ${authorization}`), Promise.resolve(user?.id ?? null)),
    mfaRefusal: () =>
      mfaRefusal({ rpc: (fn: string) => (steps.push(fn), Promise.resolve(o.mfa ?? { data: true, error: null })) }),
    user: (userId) => (steps.push(`email ${userId}`), Promise.resolve({ data: { user }, error: null })),
    signIn: (email, password) => {
      steps.push(`signIn ${email} ${password}`);
      const id = "signedInAs" in o ? o.signedInAs : "u1";
      const session = id && !o.passwordError ? { access_token: "check-jwt" } : null;
      return Promise.resolve({ data: { user: id ? { id } : null, session }, error: o.passwordError ?? null });
    },
    signOut: (token) => (steps.push(`signOut ${token}`), Promise.resolve({ error: null })),
    rpc: (fn, args) => {
      if (fn === "splitwise_attempt") {
        steps.push(`${fn} ${args.p_user} ${args.p_kind} ${args.p_max} ${args.p_window}`);
        return Promise.resolve(o.attempt ?? { data: true, error: null });
      }
      steps.push(`${fn} ${args.p_user} ${args.p_factor}`);
      return Promise.resolve(o.removed ?? { data: true, error: null });
    },
    verifiedFactors: (userId) => (steps.push(`factors ${userId}`), Promise.resolve(o.factors ?? { data: [F1, F2], error: null })),
    verifyCode: (authorization, factorId, code) => {
      steps.push(`verify ${authorization} ${factorId} ${code}`);
      if (o.verifyThrows) return Promise.reject(new Error("auth down"));
      return Promise.resolve(factorId === ("goodCodeFor" in o ? o.goodCodeFor : F2));
    },
  };
  const call = async (body: unknown, method = "POST") => {
    const res = await removeAuthenticatorHandler(deps)(
      new Request("http://x/remove-authenticator", {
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

Deno.test("password: limited, checked on a separate sign-in, then the factor is removed", async () => {
  const s = setup();
  assertEquals(await s.call({ factorId: F1, password: "pw" }), { status: 200, body: { ok: true } });
  assertEquals(s.steps, [
    "getUser Bearer jwt",
    "mfa_satisfied",
    "email u1",
    "splitwise_attempt u1 delete 5 15 minutes",
    "signIn a@b.c pw",
    "signOut check-jwt",
    `remove_mfa_factor u1 ${F1}`,
  ]);
});

Deno.test("code: any of the user's authenticators may confirm it", async () => {
  const s = setup();
  assertEquals(await s.call({ factorId: F1, code: "123 456" }), { status: 200, body: { ok: true } });
  assertEquals(s.steps.slice(3), [
    "factors u1",
    `verify Bearer jwt ${F1} 123456`,
    `verify Bearer jwt ${F2} 123456`,
    `remove_mfa_factor u1 ${F1}`,
  ]);
});

Deno.test("a wrong password or code removes nothing", async () => {
  for (const o of [{ passwordError: { status: 400 } }, { signedInAs: "u9" }]) {
    const s = setup(o);
    assertEquals(await s.call({ factorId: F1, password: "pw" }), { status: 403, body: { error: "Wrong password" } });
    assertEquals(s.steps.some((x) => x.startsWith("remove_mfa_factor")), false);
  }
  const code = setup({ goodCodeFor: null });
  assertEquals(await code.call({ factorId: F1, code: "123456" }), { status: 403, body: { error: "That code didn't work. Try the next one." } });
  assertEquals(code.steps.some((x) => x.startsWith("remove_mfa_factor")), false);
  const down = setup({ verifyThrows: true });
  assertEquals((await down.call({ factorId: F1, code: "123456" })).status, 503);
  const noFactors = setup({ factors: { data: null, error: { status: 500 } } });
  assertEquals((await noFactors.call({ factorId: F1, code: "123456" })).status, 503);
});

Deno.test("checks are limited: over the limit or unable to count, nothing is tried", async () => {
  const limited = setup({ attempt: { data: false, error: null } });
  assertEquals(await limited.call({ factorId: F1, code: "123456" }), { status: 429, body: { error: "Too many tries. Wait 15 minutes and try again." } });
  assertEquals(limited.steps.some((x) => x.startsWith("verify") || x.startsWith("factors")), false);
  const down = setup({ attempt: { data: null, error: { code: "XX000" } } });
  assertEquals((await down.call({ factorId: F1, password: "pw" })).status, 503);
  assertEquals(down.steps.some((x) => x.startsWith("signIn")), false);
});

Deno.test("only POST, signed in, past two-step sign-in, with a factor id and a proof", async () => {
  assertEquals((await setup().call(null, "GET")).status, 405);
  assertEquals((await setup({ user: null }).call({ factorId: F1, password: "pw" })).status, 401);
  assertEquals((await setup({ mfa: { data: false, error: null } }).call({ factorId: F1, password: "pw" })).status, 403);
  for (const factorId of [undefined, "", "x", 7]) {
    assertEquals(await setup().call({ factorId, password: "pw" }), { status: 400, body: { error: "Unknown authenticator" } });
  }
  for (const body of [{ factorId: F1 }, { factorId: F1, password: "" }, { factorId: F1, password: "x".repeat(1025) }, { factorId: F1, code: "12345" }]) {
    const s = setup();
    assertEquals(await s.call(body), { status: 400, body: { error: "Enter your password or a code from your authenticator app." } });
    assertEquals(s.steps.some((x) => x.startsWith("splitwise_attempt")), false);
  }
  assertEquals((await setup().call("not json")).status, 400);
  assertEquals(await setup({ user: { id: "u1" } }).call({ factorId: F1, password: "pw" }), {
    status: 400,
    body: { error: "This account has no password to confirm with" },
  });
});

Deno.test("another user's or a gone factor: 404; a failed remove: 500", async () => {
  assertEquals(await setup({ removed: { data: false, error: null } }).call({ factorId: F1, password: "pw" }), {
    status: 404,
    body: { error: "That authenticator is already gone" },
  });
  assertEquals(await setup({ removed: { data: null, error: { code: "XX000" } } }).call({ factorId: F1, password: "pw" }), {
    status: 500,
    body: { error: "Couldn't remove the authenticator, please try again" },
  });
});
