// Supabase Edge Function: remove-authenticator
//
// Removes one of the caller's authenticators (TOTP factors) after the password or a fresh code
// from any of their authenticators. Body: { "factorId", "password" } or { "factorId", "code" }.
// The database refuses GoTrue's own unenroll of a verified factor (20270201000000), so a stolen
// signed-in token alone can't turn two-step sign-in off (H359).

import { serveWithCors } from "../_shared/origins.ts";
import { serviceClient, signInClient, userCaller } from "../_shared/clients.ts";
import { userKey } from "../_shared/secret-key.ts";
import { removeAuthenticatorHandler } from "./handler.ts";

const service = serviceClient();
const auth = `${Deno.env.get("SUPABASE_URL")}/auth/v1`;
const apikey = userKey((name) => Deno.env.get(name));

// GoTrue's challenge + verify, as the caller. 4xx = wrong or used code; 429 and 5xx throw.
async function gotrue(path: string, authorization: string, body: unknown) {
  const res = await fetch(`${auth}${path}`, {
    method: "POST",
    headers: { apikey, Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 429 || res.status >= 500) throw new Error(`GoTrue HTTP ${res.status}`);
  return res.ok ? await res.json() : null;
}

Deno.serve(serveWithCors(removeAuthenticatorHandler({
  ...userCaller,
  user: (userId) => service.auth.admin.getUserById(userId),
  signIn: (email, password) => signInClient().auth.signInWithPassword({ email, password }),
  signOut: (accessToken) => service.auth.admin.signOut(accessToken, "local"),
  rpc: (fn, args) => service.rpc(fn, args),
  async verifiedFactors(userId) {
    const { data, error } = await service.auth.admin.mfa.listFactors({ userId });
    if (error) return { data: null, error };
    return { data: data.factors.filter((f) => f.factor_type === "totp" && f.status === "verified").map((f) => f.id), error: null };
  },
  async verifyCode(authorization, factorId, code) {
    const challenge = await gotrue(`/factors/${factorId}/challenge`, authorization, {});
    if (!challenge?.id) return false;
    // GoTrue verifies on the caller's own session: it rotates that session's tokens (the
    // dashboard's old refresh token stays usable) and signs out the user's other sessions still
    // waiting at the code step, as any code entry does. No session is created to sign out.
    return !!(await gotrue(`/factors/${factorId}/verify`, authorization, { challenge_id: challenge.id, code }));
  },
})));
