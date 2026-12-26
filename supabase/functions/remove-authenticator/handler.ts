// The remove-authenticator request handler, apart from Deno.serve so it can be tested.
// H359: the database refuses GoTrue's own unenroll of a verified factor (20270201000000), so a
// stolen signed-in token alone can't turn two-step sign-in off. This removes one only after the
// password or a fresh code from any of the user's authenticators, checked here.
import type { Reply } from "../_shared/origins.ts";
import { errorTag } from "../_shared/log-safe.ts";
import { type CallerDeps, callerOrReply } from "../_shared/caller.ts";
import { readJson, TOO_LARGE } from "../_shared/body.ts";
import { claimCheck, type PasswordCheckDeps, passwordRefusal } from "../_shared/password-check.ts";

type Answer<T> = PromiseLike<{ data: T; error: unknown }>;

export type RemoveAuthenticatorDeps = CallerDeps & PasswordCheckDeps & {
  verifiedFactors(userId: string): Answer<string[] | null>; // service role
  // True when `code` is right for that factor, checked with the caller's own session.
  verifyCode(authorization: string, factorId: string, code: string): Promise<boolean>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SORRY = "Couldn't remove the authenticator, please try again";

export const removeAuthenticatorHandler = (deps: RemoveAuthenticatorDeps) => async (req: Request, json: Reply): Promise<Response> => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const userId = await callerOrReply(req, deps, json, "remove-authenticator");
  if (userId instanceof Response) return userId;

  const body = await readJson(req);
  if (body === TOO_LARGE) return json({ error: "Request too large" }, 413);
  const factorId = body?.factorId;
  if (typeof factorId !== "string" || !UUID.test(factorId)) return json({ error: "Unknown authenticator" }, 400);
  const code = typeof body?.code === "string" ? body.code.replace(/[\s-]/g, "") : null;
  const password = body?.password;
  const hasCode = code !== null && /^\d{6}$/.test(code);
  if (!hasCode && (typeof password !== "string" || !password || password.length > 1024)) {
    return json({ error: "Enter your password or a code from your authenticator app." }, 400);
  }

  if (hasCode) {
    const limited = await claimCheck(deps, userId, "remove-authenticator");
    if (limited) return json(limited.body, limited.status);
    try {
      const { data: factors, error } = await deps.verifiedFactors(userId);
      if (error || !factors) throw error;
      let ok = false;
      for (const id of factors) {
        if (await deps.verifyCode(req.headers.get("Authorization")!, id, code)) {
          ok = true;
          break;
        }
      }
      if (!ok) return json({ error: "That code didn't work. Try the next one." }, 403);
    } catch (err) {
      console.error(`remove-authenticator: code check failed: ${errorTag(err)}`);
      return json({ error: "Couldn't check the code right now. Try again later." }, 503);
    }
  } else {
    const refused = await passwordRefusal(deps, userId, password, "remove-authenticator", SORRY);
    if (refused) return json(refused.body, refused.status);
  }

  const { data: removed, error } = await deps.rpc("remove_mfa_factor", { p_user: userId, p_factor: factorId });
  if (error) {
    console.error(`remove-authenticator failed: ${errorTag(error)}`);
    return json({ error: SORRY }, 500);
  }
  if (removed !== true) return json({ error: "That authenticator is already gone" }, 404);
  return json({ ok: true });
};
