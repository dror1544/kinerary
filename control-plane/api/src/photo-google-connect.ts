/**
 * "Connect Google Photos" (#699 S3a, AC-16): the authorization-code flow with PKCE, the connection it makes, and the helpers
 * that open an adapter from a stored connection (the connection test here, the poller in photo-library-poller.ts).
 *
 *   start     GET /v1/photo-connections/google/start     302 to Google with access_type=offline, prompt=consent, PKCE S256 and a state
 *   callback  GET /v1/photo-connections/google/callback  302 to /trips?photo=google_connected, or ...=google_error&code=<fixed code>
 *
 * The state is the only thing that ties Google's answer to the person who asked, so it is held to a high bar:
 *   - random (32 bytes), stored as its SHA-256 only, with the PKCE verifier SEALED under the connection-credential key;
 *   - bound to the user AND to the web session that started it (a state started in one session cannot finish in another, nor for
 *     another user), expires in ten minutes, and is single use: it is DELETEd to be read, in one statement, before anything else is
 *     looked at, so a replay, a wrong session and an `error=` answer all spend it;
 *   - never in a log, a response body or a column in the clear. Google's `error` text is never echoed: the redirect carries a fixed code.
 * The redirect address is the profile's, fixed (config.ts); nothing a request says is ever used as one.
 *
 * No state matches, or the exchange fails, or a required scope was unticked at Google's consent screen: nothing is stored.
 */
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { decryptCredential, encryptCredential } from "./photo-credentials.js";
import {
  GOOGLE_ENDPOINTS, GOOGLE_REQUIRED_SCOPES, createGoogleAdapter, createGoogleMappingStore, googleTokenRequest, missingGoogleScope,
  type GoogleClientSettings,
} from "./photo-google.js";
import {
  GOOGLE_NOT_CONFIGURED, NOT_CONFIGURED, PhotoLibraryOpError, currentKey, guardOf, inTransaction, log,
  type ConnectionRow, type PhotoLibraryAdapter, type PhotoLibrarySettings, type RouteAnswer,
} from "./photo-library.js";
import { resolveSecretRef } from "./secrets.js";

export const GOOGLE_STATE_TTL_SECONDS = 600;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Where the browser lands afterwards: the dashboard's trips page, with a fixed code. Never Google's words. */
export const GOOGLE_CONNECTED_LOCATION = "/trips?photo=google_connected";
export type GoogleConnectErrorCode =
  | "not_signed_in" | "state_invalid" | "access_denied" | "google_refused" | "code_rejected" | "exchange_failed"
  | "no_refresh_token" | "scope_missing" | "not_configured";
export const googleErrorLocation = (code: GoogleConnectErrorCode): string => `/trips?photo=google_error&code=${code}`;

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const base64url = (bytes: number): string => randomBytes(bytes).toString("base64url");

/** The one client secret read: resolved on each use (a rotated file is picked up), never kept, never logged. */
async function clientSecret(settings: PhotoLibrarySettings, google: GoogleClientSettings): Promise<string | null> {
  try {
    const value = (await (settings.resolveSecret ?? resolveSecretRef)(google.clientSecretRef)).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export interface GoogleStart {
  status: 302;
  location: string;
}

/**
 * Begins the flow for a signed-in user. One pending flow per user: a new start replaces the last (so the table holds at most one
 * live row each), and expired rows of anyone are removed here (there is no job).
 */
export async function startGoogleConnect(
  db: pg.Pool, settings: PhotoLibrarySettings, user: { id: string; sessionId: string },
): Promise<GoogleStart | RouteAnswer> {
  const google = settings.google;
  if (!google) return GOOGLE_NOT_CONFIGURED;
  const key = await currentKey(settings);
  if (!key) return NOT_CONFIGURED;
  const state = base64url(32);
  const verifier = base64url(32); // 43 characters: the RFC 7636 minimum
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const digest = sha256Hex(state);
  const sealed = encryptCredential(key, verifier, { connectionId: digest, userId: user.id });
  await db.query("DELETE FROM control_plane.photo_oauth_states WHERE expires_at < now() OR user_id = $1", [user.id]);
  await db.query(
    `INSERT INTO control_plane.photo_oauth_states (state_digest, user_id, session_id, verifier_ct, credential_key_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))`,
    [digest, user.id, user.sessionId, sealed.ciphertext, sealed.keyId, GOOGLE_STATE_TTL_SECONDS]);
  const authorize = new URL((settings.googleEndpoints ?? GOOGLE_ENDPOINTS).authorizeUrl);
  authorize.search = new URLSearchParams({
    client_id: google.clientId,
    redirect_uri: google.redirectUri,
    response_type: "code",
    scope: GOOGLE_REQUIRED_SCOPES.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    access_type: "offline", // a refresh token, not only an access token
    prompt: "consent", // Google sends a refresh token only on a consent screen
  }).toString();
  return { status: 302, location: authorize.href };
}

export type GoogleFinish = { ok: true } | { ok: false; code: GoogleConnectErrorCode };

/**
 * Finishes the flow. `query` is Google's answer as the browser delivered it; every value is treated as hostile text.
 */
export async function finishGoogleConnect(
  db: pg.Pool, settings: PhotoLibrarySettings, user: { id: string; sessionId: string }, query: Record<string, unknown>,
): Promise<GoogleFinish> {
  const google = settings.google;
  if (!google) return { ok: false, code: "not_configured" };
  const key = await currentKey(settings);
  if (!key) return { ok: false, code: "not_configured" };
  const state = typeof query.state === "string" ? query.state : "";
  if (!STATE_PATTERN.test(state)) return { ok: false, code: "state_invalid" };
  const digest = sha256Hex(state);
  // Spent by being read: one statement, so two callbacks cannot both have it.
  const taken = await db.query<{ user_id: string; session_id: string; verifier_ct: string; credential_key_id: string; live: boolean }>(
    `DELETE FROM control_plane.photo_oauth_states WHERE state_digest = $1
     RETURNING user_id, session_id, verifier_ct, credential_key_id, (expires_at > now()) AS live`, [digest]);
  const row = taken.rows[0];
  if (!row || !row.live || row.user_id !== user.id || row.session_id !== user.sessionId) {
    log(settings, "warn", "photo_library.google_state_refused", { reason: !row ? "unknown_or_spent" : !row.live ? "expired" : "other_session" });
    return { ok: false, code: "state_invalid" };
  }
  if (typeof query.error === "string") return { ok: false, code: query.error === "access_denied" ? "access_denied" : "google_refused" };
  const code = typeof query.code === "string" && query.code.length > 0 && query.code.length <= 2048 && !/\s/.test(query.code) ? query.code : null;
  if (!code) return { ok: false, code: "exchange_failed" };

  let verifier: string;
  try {
    verifier = decryptCredential(key, { ciphertext: row.verifier_ct, keyId: row.credential_key_id }, { connectionId: digest, userId: user.id });
  } catch {
    return { ok: false, code: "exchange_failed" };
  }
  const secret = await clientSecret(settings, google);
  if (!secret) {
    log(settings, "error", "photo_library.google_client_secret_unavailable", { effect: "Connect Google Photos fails for everyone until the client secret reference resolves" });
    return { ok: false, code: "not_configured" };
  }
  let answer;
  try {
    answer = await googleTokenRequest(settings.googleEndpoints ?? GOOGLE_ENDPOINTS, guardOf(settings), {
      grant_type: "authorization_code", code, redirect_uri: google.redirectUri, client_id: google.clientId, client_secret: secret, code_verifier: verifier,
    });
  } catch (error) {
    const kind = error instanceof PhotoLibraryOpError ? error.code : "unreachable";
    if (kind === "client_rejected") {
      log(settings, "error", "photo_library.google_client_rejected", { effect: "Google refused this Kinerary's client id or secret: Connect Google Photos fails for everyone until the profile is corrected" });
    } else {
      log(settings, "warn", "photo_library.google_exchange_failed", { safe_error_code: kind });
    }
    return { ok: false, code: kind === "unauthorized" || kind === "rejected" ? "code_rejected" : "exchange_failed" };
  }
  const missing = missingGoogleScope(answer.scopes);
  if (missing) {
    log(settings, "warn", "photo_library.google_scope_missing", { scope: missing });
    return { ok: false, code: "scope_missing" };
  }
  if (!answer.refreshToken) return { ok: false, code: "no_refresh_token" };
  const refreshToken = answer.refreshToken;

  await inTransaction(db, user.id, async (client) => {
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM control_plane.photo_connections WHERE user_id = $1 AND provider = 'google_photos' FOR UPDATE", [user.id]);
    const id = existing.rows[0]?.id ?? `phc_${randomBytes(16).toString("hex")}`;
    const sealed = encryptCredential(key, refreshToken, { connectionId: id, userId: user.id });
    if (existing.rows[0]) {
      // A second connect replaces the first in place (L3): same id, new token, active again.
      await client.query(
        `UPDATE control_plane.photo_connections
            SET credential_ct = $3, credential_key_id = $4, status = 'active', last_checked_at = now(), last_error_code = NULL
          WHERE id = $1 AND user_id = $2`, [id, user.id, sealed.ciphertext, sealed.keyId]);
    } else {
      await client.query(
        `INSERT INTO control_plane.photo_connections (id, user_id, provider, credential_ct, credential_key_id, status, is_default, last_checked_at)
         VALUES ($1, $2, 'google_photos', $3, $4, 'active',
                 NOT EXISTS (SELECT 1 FROM control_plane.photo_connections WHERE user_id = $2 AND is_default), now())`,
        [id, user.id, sealed.ciphertext, sealed.keyId]);
    }
  });
  return { ok: true };
}

/**
 * The adapter for one stored Google connection, or the reason there is none. Never throws: a client secret that does not resolve is
 * the deployment's problem and must not read as "the user's token is bad".
 */
export async function openGoogleAdapter(
  db: pg.Pool, settings: PhotoLibrarySettings, row: { id: string }, refreshToken: string, tripTitle: string | null,
): Promise<PhotoLibraryAdapter | RouteAnswer> {
  const google = settings.google;
  if (!google) return GOOGLE_NOT_CONFIGURED;
  const secret = await clientSecret(settings, google);
  if (!secret) {
    log(settings, "error", "photo_library.google_client_secret_unavailable", { effect: "Google Photos copying and tests fail until the client secret reference resolves" });
    return GOOGLE_NOT_CONFIGURED;
  }
  return createGoogleAdapter({
    refreshToken, clientId: google.clientId, clientSecret: secret, ...(settings.googleEndpoints ? { endpoints: settings.googleEndpoints } : {}),
    guard: guardOf(settings), store: createGoogleMappingStore(db, row.id), tripTitle,
  });
}

export const openGoogleForTest = (db: pg.Pool, settings: PhotoLibrarySettings) =>
  (row: ConnectionRow, refreshToken: string) => openGoogleAdapter(db, settings, row, refreshToken, null);
