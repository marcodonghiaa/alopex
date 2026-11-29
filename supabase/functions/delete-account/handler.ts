// The delete-account request handler, apart from Deno.serve so it can be tested.
import type { Reply } from "../_shared/origins.ts";
import { errorTag } from "../_shared/log-safe.ts";
import { type CallerDeps, callerOrReply } from "../_shared/caller.ts";
import { readJson, TOO_LARGE } from "../_shared/body.ts";

type Answer<T> = PromiseLike<{ data: T; error: unknown }>;

export type DeleteAccountDeps = CallerDeps & {
  // The signed-in user's email, for the password check (service role).
  user(userId: string): Answer<{ user: { email?: string } | null }>;
  // A fresh sign-in with the typed password, kept apart from the caller's session.
  signIn(email: string, password: string): Answer<{ user: { id: string } | null; session?: { access_token: string } | null }>;
  // Ends that sign-in's session (service role), so a refused or failed delete leaves none behind.
  signOut(accessToken: string): PromiseLike<{ error: unknown }>;
  rpc(fn: string, args: Record<string, unknown>): Answer<unknown>; // service role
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
  const { data: userData, error: userError } = await deps.user(userId);
  if (userError) {
    console.error(`delete-account: user not read: ${errorTag(userError)}`);
    return json({ error: "Couldn't delete the account, please try again" }, 500);
  }
  const email = userData.user?.email;
  if (!email) return json({ error: "This account has no password to confirm with" }, 400);
  // FN-5: 5 password checks per 15 minutes per user, counted before the sign-in: GoTrue only sees
  // this function's address, so its own limit doesn't slow a stolen session down.
  const { data: attempt, error: attemptError } = await deps.rpc("splitwise_attempt", { p_user: userId, p_kind: "delete", p_max: 5, p_window: "15 minutes" });
  if (attemptError) {
    console.error(`delete-account: attempt check failed: ${errorTag(attemptError)}`);
    return json({ error: "Couldn't check your password right now. Try again later." }, 503);
  }
  if (attempt !== true) return json({ error: "Too many tries. Wait 15 minutes and try again." }, 429);
  const { data: signedIn, error: passwordError } = await deps.signIn(email, password);
  const checkToken = signedIn?.session?.access_token;
  if (checkToken) {
    const { error: signOutError } = await Promise.resolve(deps.signOut(checkToken)).catch((err) => ({ error: err }));
    if (signOutError) console.error(`delete-account: check session not signed out: ${errorTag(signOutError)}`);
  }
  if (passwordError || signedIn.user?.id !== userId) {
    return json({ error: "Wrong password" }, 403);
  }

  const { data: allowed, error: ownerError } = await deps.rpc("can_delete_user", { p_user: userId });
  if (ownerError) {
    console.error(`delete-account: owner check failed: ${errorTag(ownerError)}`);
    return json({ error: "Couldn't delete the account, please try again" }, 500);
  }
  if (!allowed) {
    return json({ error: "You set up this instance: remove the other users first" }, 409);
  }

  const { data: sessions, error: sessionsError } = await deps.sessionIds(userId);
  const { data: accountSessions, error: accountSessionsError } = await deps.accountSessionIds(userId);
  if (sessionsError || accountSessionsError) {
    console.error(`delete-account: sessions not read: ${errorTag(sessionsError ?? accountSessionsError)}`);
    return json({ error: "Couldn't delete the account, please try again" }, 500);
  }
  // Delete first: if it fails, the user keeps working banks. The session ids are already read.
  const { error } = await deps.deleteUser(userId);
  if (error) {
    console.error(`delete-account failed: ${errorTag(error)}`);
    return json({ error: "Couldn't delete the account, please try again" }, 500);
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
