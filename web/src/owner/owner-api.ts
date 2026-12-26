// The owner dashboard's client (docs/specs/sprint-10/x-owner-dashboard.md, slice S1). A separate file from api.ts and admin-api.ts on
// purpose: these routes take the OWNER's own session (cookie `kit_owner_session`, HttpOnly, so nothing here can read it) and a CSRF
// header copied from `kit_owner_csrf`, and they exist only on the owner host. The organizer's `api()` would send neither.
//
// Nothing here is stored in the browser: no token in localStorage or sessionStorage. A page reload asks the server who is signed in.

export class OwnerApiError extends Error {
  status: number;
  code: string;
  /** A short word the server adds to some refusals (`INVALID_REQUEST`), for the page to say in plain language; null when it sent none. */
  reason: string | null;
  constructor(code: string, status: number, reason: string | null = null) {
    super(code);
    this.name = "OwnerApiError";
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}

function csrfToken(): string {
  const match = document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("kit_owner_csrf="));
  return match ? decodeURIComponent(match.slice("kit_owner_csrf=".length)) : "";
}

export async function call<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET") headers["X-CSRF-Token"] = csrfToken();
  const response = await fetch(path, { method, headers, credentials: "same-origin", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new OwnerApiError(typeof payload.error === "string" ? payload.error : "REQUEST_FAILED", response.status, typeof payload.reason === "string" ? payload.reason : null);
  return payload as T;
}

export interface OwnerIdentity { id: string; username: string }
export interface OwnerAccountSummary { id: string; displayName: string; createdAt: string; tripCount: number; activeTripCount: number; lastActivityAt: string | null }
export interface OwnerAccountTrip { id: string; slug: string; state: string; active: boolean; role: string; lastActivityAt: string | null }
export interface OwnerTripSummary {
  id: string; slug: string; state: string; active: boolean; owner: { id: string; displayName: string } | null;
  memberCount: number; lastActivityAt: string | null; channels: Array<"telegram" | "whatsapp" | "web">;
}
export interface OwnerKey { id: string; name: string; scope: "read" | "act"; prefix: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }

export type OwnerUsageGroup = "trip" | "service" | "user" | "model" | "day";
export interface OwnerUsageMeasures {
  calls: number; okCalls: number; fallbackCalls: number; inputTokens: number; outputTokens: number; totalTokens: number;
  noTokenCalls: number;
  /** An exact decimal string in dollars, or null when no call of the group has a cost: the page says "unknown", never 0. */
  costUsd: string | null;
  /**
   * Where the cost comes from: what the providers reported, a companion's own estimate, the owner's price table (for a provider that
   * reports none), or `mixed`. Null when no call has a cost. Optional so a page reading an older server still renders.
   */
  costSource?: OwnerCostSource | null;
  /** The calls behind each source; with `unpricedCalls` (the unknown calls, left out of `costUsd`) they add up to `calls`. */
  reportedCalls?: number; estimatedCalls?: number; computedCalls?: number;
  unpricedCalls: number;
}
export type OwnerCostSource = "reported" | "estimated" | "computed" | "mixed";
export interface OwnerUsageRow extends OwnerUsageMeasures { key: string | null; label: string | null }
export interface OwnerUsageReport {
  by: OwnerUsageGroup; range: { from: string; to: string }; filters: { trip: string | null; user: string | null; service: string | null };
  totals: OwnerUsageMeasures; rows: OwnerUsageRow[]; truncated: boolean;
  unpricedModels: Array<{ provider: string | null; model: string | null; calls: number }>;
  firstRecordedAt: string | null;
}
/** The shared flight status service (`GET /v1/owner/flight-service`): counts and states only, one block per provider. */
export type OwnerFlightProviderId = "aerodatabox" | "aviationstack";
export interface OwnerFlightProvider {
  id: OwnerFlightProviderId;
  setup: "ready" | "no_key" | "no_adapter" | "insecure_url";
  key: "accepted" | "refused" | "unknown";
  lastSuccessAt: string | null; lastKeyRefusedAt: string | null; lastFailureAt: string | null; lastFailureCode: string | null;
  used: number; cap: number; remaining: number; nearlySpent: boolean; spent: boolean; tripCap: number;
  trips: Array<{ slug: string; calls: number; cap: number; spent: boolean }>;
}
export interface OwnerFlightService {
  feed: { state: "running" | "disabled"; reason: "no_key" | "no_web_profile" | "no_notifications" | null };
  order: OwnerFlightProviderId[];
  month: string;
  providers: OwnerFlightProvider[];
}
export interface OwnerPrice { provider: string; model: string; effectiveFrom: string; inputUsdPerMillion: string; outputUsdPerMillion: string; setBy: string }

export interface OwnerUsageQuery { by: OwnerUsageGroup; from: string; to: string; trip?: string | null; user?: string | null; limit?: number }
function usageQuery(input: OwnerUsageQuery): string {
  const query = new URLSearchParams({ by: input.by, from: input.from, to: input.to });
  if (input.trip) query.set("trip", input.trip);
  if (input.user) query.set("user", input.user);
  return query.toString();
}

export const ownerApi = {
  session: () => call<{ owner: OwnerIdentity; via: string }>("GET", "/v1/owner/session"),
  login: (input: { username: string; password: string; code?: string; recoveryCode?: string }) => call<{ owner: OwnerIdentity }>("POST", "/v1/owner/auth/login", input),
  enrolStart: (input: { username: string; password: string; enrolmentToken: string }) => call<{ secret: string; otpauthUri: string }>("POST", "/v1/owner/auth/enrol/start", input),
  enrolConfirm: (input: { username: string; password: string; enrolmentToken: string; code: string }) => call<{ owner: OwnerIdentity; recoveryCodes: string[] }>("POST", "/v1/owner/auth/enrol/confirm", input),
  logout: () => call<{ ok: true }>("POST", "/v1/owner/auth/logout", {}),
  accounts: () => call<{ accounts: OwnerAccountSummary[] }>("GET", "/v1/owner/accounts?limit=500"),
  /** `passwordReset` is read through account-reset-api.ts's `readPasswordReset`, which treats a missing or malformed value as off. */
  account: (id: string) => call<OwnerAccountSummary & { trips: OwnerAccountTrip[]; passwordReset?: unknown }>("GET", `/v1/owner/accounts/${encodeURIComponent(id)}`),
  trips: () => call<{ trips: OwnerTripSummary[] }>("GET", "/v1/owner/trips?limit=500"),
  usage: (input: OwnerUsageQuery) => call<OwnerUsageReport>("GET", `/v1/owner/usage?${usageQuery(input)}${input.limit ? `&limit=${input.limit}` : ""}`),
  /** The same slice as a spreadsheet file (`GET /v1/owner/usage.csv`): a link for the browser to follow with its session cookie, not a fetch. */
  usageCsvUrl: (input: OwnerUsageQuery) => `/v1/owner/usage.csv?${usageQuery(input)}`,
  flightService: () => call<OwnerFlightService>("GET", "/v1/owner/flight-service"),
  prices: () => call<{ prices: OwnerPrice[] }>("GET", "/v1/owner/prices"),
  /** Adds a dated price (dollars per million tokens, as decimal strings). Never changes an earlier one; `from` empty means now. */
  setPrice: (input: { provider: string; model: string; input: string; output: string; from?: string }) =>
    call<{ price: OwnerPrice }>("POST", "/v1/owner/prices", input),
  keys: () => call<{ keys: OwnerKey[] }>("GET", "/v1/owner/keys"),
  createKey: (input: { name: string; scope: "read" | "act" }) => call<{ key: OwnerKey; secret: string }>("POST", "/v1/owner/keys", input),
  revokeKey: (id: string) => call<{ ok: true }>("DELETE", `/v1/owner/keys/${encodeURIComponent(id)}`),
};

export function describeOwnerError(error: unknown): string {
  const code = error instanceof OwnerApiError ? error.code : "";
  switch (code) {
    case "INVALID_CREDENTIALS": return "That did not work. Check the user name, the password and the code.";
    case "OWNER_LOCKED": return "Too many attempts. This account is locked for 15 minutes.";
    case "RATE_LIMITED": return "Too many attempts from this address. Wait a minute and try again.";
    case "ENROLMENT_NOT_STARTED": return "Start again from the first step.";
    case "INVALID_DATE": return "That date is not valid (use a calendar day).";
    case "INVALID_RANGE": return "Pick a valid period (at most 400 days, the first day not after the last).";
    case "INVALID_PROVIDER": return "The provider is the runner kind: lower-case letters, digits, dot, dash or underscore (claude, codex, openrouter, hermes).";
    case "INVALID_MODEL": return "The model id has a character that is not allowed (no spaces).";
    case "INVALID_PRICE": return "Prices are plain non-negative decimals with at most six places, in dollars per million tokens.";
    case "PRICE_EXISTS": return "A price for that model already starts at that instant. Pick a later start date.";
    case "PRICE_IN_PAST": return "A price cannot start in the past: it would change what calls already recorded cost. Pick today or a later day.";
    case "INSUFFICIENT_SCOPE": return "This session cannot change prices.";
    case "ORIGIN_INVALID": case "CSRF_INVALID": return "The page was out of date. Reload it and try again.";
    default: return "The request could not be completed.";
  }
}
