// The owner dashboard's client (docs/specs/sprint-10/x-owner-dashboard.md, slice S1). A separate file from api.ts and admin-api.ts on
// purpose: these routes take the OWNER's own session (cookie `kit_owner_session`, HttpOnly, so nothing here can read it) and a CSRF
// header copied from `kit_owner_csrf`, and they exist only on the owner host. The organizer's `api()` would send neither.
//
// Nothing here is stored in the browser: no token in localStorage or sessionStorage. A page reload asks the server who is signed in.

export class OwnerApiError extends Error {
  status: number;
  code: string;
  constructor(code: string, status: number) {
    super(code);
    this.name = "OwnerApiError";
    this.code = code;
    this.status = status;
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
  if (!response.ok) throw new OwnerApiError(typeof payload.error === "string" ? payload.error : "REQUEST_FAILED", response.status);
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

export const ownerApi = {
  session: () => call<{ owner: OwnerIdentity; via: string }>("GET", "/v1/owner/session"),
  login: (input: { username: string; password: string; code?: string; recoveryCode?: string }) => call<{ owner: OwnerIdentity }>("POST", "/v1/owner/auth/login", input),
  enrolStart: (input: { username: string; password: string; enrolmentToken: string }) => call<{ secret: string; otpauthUri: string }>("POST", "/v1/owner/auth/enrol/start", input),
  enrolConfirm: (input: { username: string; password: string; enrolmentToken: string; code: string }) => call<{ owner: OwnerIdentity; recoveryCodes: string[] }>("POST", "/v1/owner/auth/enrol/confirm", input),
  logout: () => call<{ ok: true }>("POST", "/v1/owner/auth/logout", {}),
  accounts: () => call<{ accounts: OwnerAccountSummary[] }>("GET", "/v1/owner/accounts?limit=500"),
  account: (id: string) => call<OwnerAccountSummary & { trips: OwnerAccountTrip[] }>("GET", `/v1/owner/accounts/${encodeURIComponent(id)}`),
  trips: () => call<{ trips: OwnerTripSummary[] }>("GET", "/v1/owner/trips?limit=500"),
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
    case "ORIGIN_INVALID": case "CSRF_INVALID": return "The page was out of date. Reload it and try again.";
    default: return "The request could not be completed.";
  }
}
