// The account page's "send a password reset" (docs/specs/sprint-10/x-owner-f8-admin-housekeeping.md, section 4, rules 1 and 2). The owner
// starts the person's own self-service reset: the mail goes to them, and nothing here ever holds an address, a token or a link.
//
// SERVER SHAPES READ HERE AND NOWHERE ELSE: the account answer's `passwordReset: { enabled, available }` and the route's
// `202 {"started": true}`, `409 NO_EMAIL_SIGN_IN`, `429 too_soon`, `503 unavailable`, 401/403. Anything else reads as "failed", and a
// missing or malformed `passwordReset` reads as off (the page shows nothing), never as on.
import { call, OwnerApiError } from "./owner-api";

export interface PasswordResetFacts { enabled: boolean; available: boolean }

/** Off unless the server said `enabled: true`; "available" only counts when it is on. */
export function readPasswordReset(raw: unknown): PasswordResetFacts {
  const facts = typeof raw === "object" && raw !== null ? (raw as { passwordReset?: unknown }).passwordReset : null;
  if (typeof facts !== "object" || facts === null || (facts as { enabled?: unknown }).enabled !== true) return { enabled: false, available: false };
  return { enabled: true, available: (facts as { available?: unknown }).available === true };
}

export type ResetOutcome = "sent" | "too_soon" | "no_email" | "unavailable" | "forbidden" | "stale" | "failed";

export const RESET_WORDS: Record<ResetOutcome, string> = {
  sent: "Reset email sent.",
  too_soon: "A reset was sent in the last 15 minutes.",
  no_email: "This account does not sign in with email.",
  unavailable: "Mail is not set up on this server.",
  forbidden: "This sign-in cannot send a reset.",
  stale: "The page was out of date. Reload it and try again.",
  failed: "That did not work.",
};

/** Asks the server to start the reset. Never throws: every answer, and a network failure, is one of the outcomes. */
export async function sendPasswordReset(accountId: string): Promise<ResetOutcome> {
  try {
    const answer = await call<{ started?: unknown }>("POST", `/v1/owner/accounts/${encodeURIComponent(accountId)}/password-reset`);
    return answer.started === true ? "sent" : "failed";
  } catch (error) {
    if (!(error instanceof OwnerApiError)) return "failed";
    if (error.status === 409 && error.code === "NO_EMAIL_SIGN_IN") return "no_email";
    if (error.status === 429 && error.code === "too_soon") return "too_soon";
    if (error.status === 503 && error.code === "unavailable") return "unavailable";
    if (error.code === "CSRF_INVALID" || error.code === "ORIGIN_INVALID") return "stale";
    if (error.status === 401 || error.status === 403) return "forbidden";
    return "failed";
  }
}
