// The delete-account request handler, apart from Deno.serve so it can be tested.
import type { Reply } from "../_shared/origins.ts";
import { errorTag } from "../_shared/log-safe.ts";
import { type CallerDeps, callerOrReply } from "../_shared/caller.ts";
import { readJson, TOO_LARGE } from "../_shared/body.ts";
import { passwordRefusal, type PasswordCheckDeps } from "../_shared/password-check.ts";

type Answer<T> = PromiseLike<{ data: T; error: unknown }>;

export type DeleteAccountDeps = CallerDeps & PasswordCheckDeps & {
  sessionIds(userId: string): Answer<{ session_id: string }[] | null>; // service role
  // The session each account reads from: bank_sessions is written best effort at link time.
  accountSessionIds(userId: string): Answer<{ bank_session_id: string | null }[] | null>; // service role
  deleteUser(userId: string): PromiseLike<{ error: unknown }>; // service role
  closeSessions(sessionIds: string[]): Promise<unknown>;
};

export const deleteAccountHandler = (deps: DeleteAccountDeps) => async (req: Request, json: Reply): Promise<Response> => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const userId = await callerOrReply(req, deps, json, "delete-account");
  if (userId instanceof Response) return userId;

  const body = await readJson(req);
  if (body === TOO_LARGE) return json({ error: "Request too large" }, 413);
  if (body?.confirm !== "DELETE") return json({ error: "Type DELETE to confirm" }, 400);
  const password = body?.password;
  if (typeof password !== "string" || !password || password.length > 1024) {
    return json({ error: "Enter your password to confirm" }, 400);
  }
  const SORRY = "Couldn't delete the account, please try again";
  const refused = await passwordRefusal(deps, userId, password, "delete-account", SORRY);
  if (refused) return json(refused.body, refused.status);

  const { data: allowed, error: ownerError } = await deps.rpc("can_delete_user", { p_user: userId });
  if (ownerError) {
    console.error(`delete-account: owner check failed: ${errorTag(ownerError)}`);
    return json({ error: SORRY }, 500);
  }
  if (!allowed) {
    return json({ error: "You set up this instance: remove the other users first" }, 409);
  }

  const { data: sessions, error: sessionsError } = await deps.sessionIds(userId);
  const { data: accountSessions, error: accountSessionsError } = await deps.accountSessionIds(userId);
  if (sessionsError || accountSessionsError) {
    console.error(`delete-account: sessions not read: ${errorTag(sessionsError ?? accountSessionsError)}`);
    return json({ error: SORRY }, 500);
  }
  // Delete first: if it fails, the user keeps working banks. The session ids are already read.
  const { error } = await deps.deleteUser(userId);
  if (error) {
    console.error(`delete-account failed: ${errorTag(error)}`);
    return json({ error: SORRY }, 500);
  }
  // Links made before either was stored have no session id: those expire on their own
  // (at most 180 days) and can be revoked from the bank's own app meanwhile.
  const ids = new Set([
    ...(sessions ?? []).map((s) => s.session_id),
    ...(accountSessions ?? []).map((a) => a.bank_session_id).filter((id): id is string => !!id),
  ]);
  await deps.closeSessions([...ids]).catch((err) => {
    console.error(`delete-account: sessions not closed: ${errorTag(err)}`);
  });
  return json({ ok: true });
};
