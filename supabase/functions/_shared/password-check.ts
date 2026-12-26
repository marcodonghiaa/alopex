// The password re-check before a step a stolen session must not take alone (delete-account,
// remove-authenticator): a fresh sign-in, apart from the caller's session, limited per user.
import { errorTag } from "./log-safe.ts";

type Answer<T> = PromiseLike<{ data: T; error: unknown }>;

export type PasswordCheckDeps = {
  // The signed-in user's email, for the password check (service role).
  user(userId: string): Answer<{ user: { email?: string } | null }>;
  // A fresh sign-in with the typed password, kept apart from the caller's session.
  signIn(email: string, password: string): Answer<{ user: { id: string } | null; session?: { access_token: string } | null }>;
  // Ends that sign-in's session (service role), so a refused or failed step leaves none behind.
  signOut(accessToken: string): PromiseLike<{ error: unknown }>;
  rpc(fn: string, args: Record<string, unknown>): Answer<unknown>; // service role
};

export type Refusal = { body: { error: string }; status: number };

/**
 * FN-5: 5 checks per 15 minutes per user (splitwise_attempt kind 'delete'), counted before the
 * check: GoTrue only sees this function's address, so its own limit doesn't slow a stolen session.
 */
export async function claimCheck(deps: Pick<PasswordCheckDeps, "rpc">, userId: string, fn: string): Promise<Refusal | null> {
  const { data, error } = await deps.rpc("splitwise_attempt", { p_user: userId, p_kind: "delete", p_max: 5, p_window: "15 minutes" });
  if (error) {
    console.error(`${fn}: attempt check failed: ${errorTag(error)}`);
    return { body: { error: "Couldn't check your password right now. Try again later." }, status: 503 };
  }
  return data === true ? null : { body: { error: "Too many tries. Wait 15 minutes and try again." }, status: 429 };
}

/** null when `password` is the user's own, else the reply to send. */
export async function passwordRefusal(deps: PasswordCheckDeps, userId: string, password: string, fn: string, sorry: string): Promise<Refusal | null> {
  const { data: userData, error: userError } = await deps.user(userId);
  if (userError) {
    console.error(`${fn}: user not read: ${errorTag(userError)}`);
    return { body: { error: sorry }, status: 500 };
  }
  const email = userData.user?.email;
  if (!email) return { body: { error: "This account has no password to confirm with" }, status: 400 };
  const limited = await claimCheck(deps, userId, fn);
  if (limited) return limited;
  const { data: signedIn, error: passwordError } = await deps.signIn(email, password);
  const checkToken = signedIn?.session?.access_token;
  if (checkToken) {
    const { error: signOutError } = await Promise.resolve(deps.signOut(checkToken)).catch((err) => ({ error: err }));
    if (signOutError) console.error(`${fn}: check session not signed out: ${errorTag(signOutError)}`);
  }
  if (passwordError || signedIn.user?.id !== userId) return { body: { error: "Wrong password" }, status: 403 };
  return null;
}
