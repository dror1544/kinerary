/**
 * How a web session was signed in, and which of those are a FULL session (docs/specs/sprint-10/x-trip-delete.md, "Who may press it").
 *
 * `web_sessions` could not tell a session from the account's own password or Google from one minted by an emailed link, a password
 * reset, a site-invite redemption, a trip password or a Telegram Mini App launch: every one of them called `createWebSession` the same
 * way. Deleting a trip is irreversible, so it is asked only of a session that proved the ACCOUNT: its own email and password, or Google
 * (#477: "password or Google"). Everything else, including a session from before the column existed, is asked to sign in again.
 *
 * FAIL SAFE: anything that is not exactly one of the two full methods is not full. NULL (a session from before the column), a value this
 * release does not know (a newer release's method, read after a rollback), a different case, a stray space: all not full. The check lives
 * here and is NOT folded into `scopeDecision`'s "account" policy, which is about Telegram-scoped sessions: making a NULL method fail
 * there would sign out every account route for every session that predates the column. Only the routes that ask for a full session
 * (`requireFullSession` in portal.ts) call it.
 */

/** Every value `web_sessions.sign_in_method` may hold. Mirrors the column's CHECK (20261225100000_trip_delete.sql). */
export const SIGN_IN_METHODS = Object.freeze([
  "password", "google", "email_link", "password_reset", "invite", "trip_password", "telegram",
] as const);
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

/** The methods that prove the account itself. A trip password is the trip's shared password, not the account's. */
export const FULL_SIGN_IN_METHODS: readonly SignInMethod[] = Object.freeze(["password", "google"] as const);

/** A value read from the database, as a method this release knows, or null. Never throws, never guesses. */
export function readSignInMethod(value: unknown): SignInMethod | null {
  return typeof value === "string" && (SIGN_IN_METHODS as readonly string[]).includes(value) ? (value as SignInMethod) : null;
}

/** True only for the two methods that sign in the account itself. Unknown, NULL and undefined are false. */
export function isFullSignInMethod(value: unknown): boolean {
  const method = readSignInMethod(value);
  return method !== null && FULL_SIGN_IN_METHODS.includes(method);
}

/**
 * What a session that is not a full one is told, by the routes that ask for one. The code is distinct from `ACCOUNT_SIGN_IN_REQUIRED`
 * (portal-scope.ts), which is for a Telegram-minted session: this one is for a person who IS signed in as the account, by a door that
 * does not prove the account (an emailed link, a reset, an invite, a trip password, or a session from before the column).
 */
export const FULL_SIGN_IN_REQUIRED = Object.freeze({
  status: 403 as const,
  body: Object.freeze({ error: "FULL_SIGN_IN_REQUIRED" as const, message: "Sign in with your password or Google to delete a trip." }),
});
