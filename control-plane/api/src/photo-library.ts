/**
 * A user's photo-library connection (#699, docs/specs/sprint-9/699-user-photo-library.md), slice S1a: connect, test,
 * list, choose the default, disconnect. Nothing syncs yet (S2) and Google Photos comes in S3.
 *
 * Two halves:
 *
 *   - The ADAPTER, one per service behind one interface (`check`, `ensureAlbum`, `upload`, `findAsset`, `describe`,
 *     `addToBest`, `shareLink`). There is no delete, on purpose: Kinerary never deletes anything in a user's library (P1),
 *     and `guardedFetch` refuses any method but GET, POST and PUT at run time. The poller (photo-library-poller.ts) drives it in S2a.
 *   - The CONNECTION STORE the portal routes call. Every query is scoped by the session's user id, so another account's
 *     connection id and an unknown one get the same 404 (AC-19). A response is built field by field from an allow-list
 *     (`connectionView`), never by spreading a row, and never carries the credential (AC-3).
 *
 * Every call to a library goes through photo-library-guard.ts (AC-4). The key travels only in the `x-api-key` header,
 * never in an address; nothing a library answers is passed on to the user as text.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import {
  PhotoCredentialError, decryptCredential, encryptCredential, loadCredentialKey, type CredentialKey,
} from "./photo-credentials.js";
import {
  PhotoLibraryGuardError, guardedFetch, libraryAddressString, parseLibraryAddress, type GuardErrorCode, type GuardOptions, type Resolver,
} from "./photo-library-guard.js";
import { featureEnabled } from "./feature-switches.js";
import type { GoogleClientSettings, GoogleEndpoints } from "./photo-google.js";
import { structuredLog } from "./redaction.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

/** The per-trip feature switch (shared/feature-switches): off, nothing here is read, claimed or sent for the trip. */
export const PHOTO_LIBRARY_SWITCH = "photo_library";

// ── the adapter ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type PhotoService = "immich" | "google_photos";

export type CheckFailureCode = GuardErrorCode | "not_immich" | "invalid_key" | "key_lacks_permission" | "invalid_grant" | "client_rejected" | "scope_missing";

export type CheckResult = { ok: true } | { ok: false; code: CheckFailureCode; permission?: string };

export interface PhotoLibraryAdapter {
  /** Is the library there, and does the credential work for what Kinerary does with it? One call per step, no retries. */
  check(): Promise<CheckResult>;
  /**
   * The album Kinerary made FOR THIS TRIP with this name, else a new one. The name is the site's, kept readable; what
   * identifies the album is its description, `albumMark(tripId)`. Only an album carrying exactly that mark is ever matched, so
   * two trips never share an album (nor its public link) and a person's own album of the same name is never used.
   * `kind` says which album: "trip" (the poller's per-job album: Immich keeps one per phase, named `name`; Google ONE per trip, named like
   * the trip) or "best" ("Best of <trip>"). Immich ignores it.
   */
  ensureAlbum(input: { tripId: string; name: string; kind?: "trip" | "best" }): Promise<{ albumRef: string }>;
  /**
   * The photo's ORIGINAL bytes, untouched, into the library and into the album. Idempotent on `deviceAssetId`: an answer
   * that says the library already has it is success. `ours` is false when that existing asset is one Kinerary did not
   * upload (the same bytes were already in the person's library): it is added to the album and nothing else changes on it.
   */
  upload(input: { albumRef: string; deviceAssetId: string; filename: string; contentType: string; bytes: Buffer; takenAt: string | null }):
    Promise<{ assetRef: string; duplicate: boolean; ours: boolean }>;
  /** The asset Kinerary uploaded for this photo, found in the album Kinerary made. Never looks anywhere else. */
  findAsset(input: { albumRef: string; deviceAssetId: string }): Promise<{ assetRef: string } | null>;
  /** Sets the description of an asset Kinerary uploaded. The text is the site's, passed through unchanged. */
  describe(input: { assetRef: string; description: string }): Promise<void>;
  /**
   * Adds the asset to the "Best of" album and marks it a favourite. The album is the mirror; the favourite is best-effort
   * (a key without that permission still fills the album), and `favourite` says whether it was set so the caller can say so.
   */
  addToBest(input: { assetRef: string; albumRef: string }): Promise<{ favourite: boolean }>;
  /**
   * The album's share link, created once with the #508 rules (no per-photo metadata, no download). `created` says this call
   * made it. Null when no link can be given: the connection has no public https address (`publicUrl`) to build it on. The
   * server's own address is never used for a link: a library with no public address has no public album link.
   */
  shareLink(input: { albumRef: string; publicUrl: string | null }): Promise<{ url: string; created: boolean } | null>;
}

export type OpErrorCode = GuardErrorCode | "unauthorized" | "not_found" | "rejected" | "library_error" | "bad_answer" | "client_rejected";

/** A library call that did not work. The code is fixed vocabulary: the library's own text is never kept or passed on. */
export class PhotoLibraryOpError extends Error {
  readonly code: OpErrorCode;
  readonly status: number | undefined;
  constructor(code: OpErrorCode, status?: number) {
    super(`the photo library call failed: ${code}`);
    this.name = "PhotoLibraryOpError";
    this.code = code;
    this.status = status;
  }
  toJSON(): { code: OpErrorCode } { return { code: this.code }; }
}

/** The start of what is written on every album Kinerary makes (see `albumMark`). */
export const KINERARY_ALBUM_MARK = "Created by Kinerary";

/**
 * Written on every album Kinerary makes, with the trip it was made for: the only way it recognises its own. An album is matched
 * by name AND this exact text, so a person's own album of the same name, an album of another trip and one carrying only the
 * bare "Created by Kinerary" are never used.
 */
export const albumMark = (tripId: string): string => `${KINERARY_ALBUM_MARK} for ${tripId}`;
export const KINERARY_DEVICE_ID = "kinerary";
const UPLOAD_TIMEOUT_MS = 120_000;
const LISTING_MAX_BYTES = 16 * 1024 * 1024;
const ALBUM_MAX_BYTES = 32 * 1024 * 1024;

/** The permission Kinerary needs and checks for first: it reads back the albums it made. */
const REQUIRED_PERMISSION = "album.read";
/** What copying a photo and writing its story uses, in the order a person is told about a gap (sharedLink.* only add the album link). */
const COPY_PERMISSIONS = ["asset.upload", "album.read", "album.create", "albumAsset.create", "asset.update"] as const;

function permissionNamed(body: Buffer, apiKey: string): string {
  try {
    const message = (JSON.parse(body.toString("utf8")) as { message?: unknown }).message;
    const match = typeof message === "string" ? /Missing required permission:\s*([A-Za-z]+(?:\.[A-Za-z]+){1,2})\b/.exec(message) : null;
    const named = match?.[1];
    // A strict shape, and never anything the key contains: the server's text is not passed on.
    if (named && named.length <= 40 && !apiKey.includes(named)) return named;
  } catch { /* not JSON: fall back */ }
  return REQUIRED_PERMISSION;
}

export function createImmichAdapter(input: { serverUrl: string; apiKey: string; guard: GuardOptions }): PhotoLibraryAdapter {
  const base = parseLibraryAddress(input.serverUrl);
  const at = (path: string): URL => {
    const url = new URL(base.href);
    url.pathname = `${base.pathname === "/" ? "" : base.pathname}${path}`;
    return url;
  };
  /** One guarded call. Answers outside `ok` become a PhotoLibraryOpError whose code never carries the library's own words. */
  async function call(
    method: "GET" | "POST" | "PUT", path: string,
    options: { ok: readonly number[]; json?: unknown; raw?: { body: Buffer; contentType: string }; search?: string; timeoutMs?: number; maxBytes?: number },
  ): Promise<Buffer> {
    const url = at(path);
    if (options.search) url.search = options.search;
    const headers: Record<string, string> = { accept: "application/json", "x-api-key": input.apiKey };
    let body: Buffer | string | undefined;
    if (options.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(options.json); }
    if (options.raw) { headers["content-type"] = options.raw.contentType; headers["content-length"] = String(options.raw.body.length); body = options.raw.body; }
    const timeoutMs = options.timeoutMs ?? input.guard.timeoutMs;
    const maxBytes = options.maxBytes ?? input.guard.maxBytes;
    const answer = await guardedFetch(url, { method, headers, ...(body !== undefined ? { body } : {}) }, {
      ...input.guard, ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}),
    });
    if (options.ok.includes(answer.status)) return answer.body;
    if (answer.status === 401 || answer.status === 403) throw new PhotoLibraryOpError("unauthorized", answer.status);
    if (answer.status === 404) throw new PhotoLibraryOpError("not_found", answer.status);
    if (answer.status >= 500) throw new PhotoLibraryOpError("library_error", answer.status);
    throw new PhotoLibraryOpError("rejected", answer.status);
  }
  const parse = (body: Buffer): unknown => {
    try { return JSON.parse(body.toString("utf8")); } catch { throw new PhotoLibraryOpError("bad_answer"); }
  };
  const asRecord = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new PhotoLibraryOpError("bad_answer");
    return value as Record<string, unknown>;
  };
  const idOf = (value: unknown): string => {
    const id = asRecord(value).id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new PhotoLibraryOpError("bad_answer");
    return id;
  };
  const refOf = (ref: string): string => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ref)) throw new PhotoLibraryOpError("rejected");
    return ref;
  };
  const listingBytes = input.guard.maxBytes ?? LISTING_MAX_BYTES;
  const albumBytes = input.guard.maxBytes ?? ALBUM_MAX_BYTES;

  async function addToAlbum(albumRef: string, assetRef: string): Promise<void> {
    const answer = parse(await call("PUT", `/api/albums/${refOf(albumRef)}/assets`, { ok: [200], json: { ids: [refOf(assetRef)] } }));
    if (!Array.isArray(answer)) throw new PhotoLibraryOpError("bad_answer");
    for (const entry of answer) {
      const row = asRecord(entry);
      // "duplicate" means it is in the album already: that is what was asked for.
      if (row.success !== true && row.error !== "duplicate") throw new PhotoLibraryOpError("rejected");
    }
  }

  async function findAsset(albumRef: string, deviceAssetId: string): Promise<{ assetRef: string } | null> {
    // The album Kinerary made, and nothing else: the assets listed are the ones in it.
    const album = asRecord(parse(await call("GET", `/api/albums/${refOf(albumRef)}`, { ok: [200], maxBytes: albumBytes })));
    const assets = Array.isArray(album.assets) ? album.assets : [];
    for (const entry of assets) {
      const asset = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
      if (asset.deviceAssetId === deviceAssetId && asset.deviceId === KINERARY_DEVICE_ID && typeof asset.id === "string") return { assetRef: idOf(asset) };
    }
    return null;
  }

  /**
   * A public https address to build a share link on: the connection's own public address and nothing else. The server's
   * address is never a fallback (it may be a LAN or VPN name that only looks public), so a library with no public address
   * has no public album link.
   */
  function shareBase(publicUrl: string | null): string | null {
    if (!publicUrl) return null;
    try {
      const parsed = parseLibraryAddress(publicUrl);
      if (parsed.protocol === "https:") return libraryAddressString(parsed);
    } catch { /* not an address */ }
    return null;
  }

  return {
    async check(): Promise<CheckResult> {
      try {
        // Needs no key: is this an Immich at all?
        const ping = await guardedFetch(at("/api/server/ping"), { headers: { accept: "application/json" } }, input.guard);
        let pong = false;
        try { pong = ping.status === 200 && (JSON.parse(ping.body.toString("utf8")) as { res?: unknown }).res === "pong"; } catch { pong = false; }
        if (!pong) return { ok: false, code: "not_immich" };
        // Needs album.read: does the key work, with the permission Kinerary uses? (Never users/me: a narrow key lacks user.read.)
        const albums = await guardedFetch(at("/api/albums"), { headers: { accept: "application/json", "x-api-key": input.apiKey } }, input.guard);
        if (albums.status === 200) {
          let list = false;
          try { list = Array.isArray(JSON.parse(albums.body.toString("utf8"))); } catch { list = false; }
          if (!list) return { ok: false, code: "not_immich" };
          // The key's own list of what it may do (Immich: GET /api/api-keys/me, which a key may always read about itself): a key
          // missing something the copy needs is refused now, by name, not on the first photo. An Immich that does not answer it
          // is trusted as before. Share links are optional (no link is made without them), so they are not required here.
          const own = await guardedFetch(at("/api/api-keys/me"), { headers: { accept: "application/json", "x-api-key": input.apiKey } }, input.guard);
          if (own.status === 200) {
            let granted: string[] | null = null;
            try {
              const parsed = (JSON.parse(own.body.toString("utf8")) as { permissions?: unknown }).permissions;
              if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) granted = parsed as string[];
            } catch { granted = null; }
            if (granted && !granted.includes("all")) {
              const missing = COPY_PERMISSIONS.find((name) => !granted!.includes(name));
              if (missing) return { ok: false, code: "key_lacks_permission", permission: missing };
            }
          }
          return { ok: true };
        }
        if (albums.status === 401) return { ok: false, code: "invalid_key" };
        if (albums.status === 403) return { ok: false, code: "key_lacks_permission", permission: permissionNamed(albums.body, input.apiKey) };
        if (albums.status >= 500) return { ok: false, code: "unreachable" };
        return { ok: false, code: "not_immich" };
      } catch (error) {
        if (error instanceof PhotoLibraryGuardError) return { ok: false, code: error.code };
        return { ok: false, code: "unreachable" };
      }
    },
    async ensureAlbum({ tripId, name }) {
      const mark = albumMark(tripId);
      const listed = parse(await call("GET", "/api/albums", { ok: [200], maxBytes: listingBytes }));
      if (!Array.isArray(listed)) throw new PhotoLibraryOpError("bad_answer");
      // Only an album carrying Kinerary's mark FOR THIS TRIP counts: a person's album with the same name, another trip's, and
      // one with only the bare mark are not ours to read or fill.
      const mine = listed
        .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
        .filter((entry) => entry.albumName === name && entry.description === mark && typeof entry.id === "string")
        .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || String(a.id).localeCompare(String(b.id)));
      if (mine[0]) return { albumRef: idOf(mine[0]) };
      const created = parse(await call("POST", "/api/albums", { ok: [200, 201], json: { albumName: name, description: mark } }));
      return { albumRef: idOf(created) };
    },

    async upload({ albumRef, deviceAssetId, filename, contentType, bytes, takenAt }) {
      if (!/^[\x20-\x7e]{1,128}$/.test(deviceAssetId)) throw new PhotoLibraryOpError("rejected");
      const type = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,60}\/[A-Za-z0-9][A-Za-z0-9.+-]{0,60}$/.test(contentType) ? contentType : "application/octet-stream";
      const safeName = filename.replace(/[^\x20-\x7e]|["\\]/g, "_").slice(0, 200).trim() || "photo";
      const created = takenAt && !Number.isNaN(Date.parse(takenAt)) ? new Date(takenAt).toISOString() : new Date().toISOString();
      const boundary = `----kinerary${randomBytes(12).toString("hex")}`;
      const field = (name: string, value: string) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, "utf8");
      const raw = Buffer.concat([
        field("deviceAssetId", deviceAssetId), field("deviceId", KINERARY_DEVICE_ID), field("fileCreatedAt", created), field("fileModifiedAt", created),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="assetData"; filename="${safeName}"\r\nContent-Type: ${type}\r\n\r\n`, "utf8"),
        bytes, // the site's stored original, byte for byte (AC-22)
        Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
      ]);
      const answer = asRecord(parse(await call("POST", "/api/assets", {
        ok: [200, 201], raw: { body: raw, contentType: `multipart/form-data; boundary=${boundary}` }, timeoutMs: input.guard.timeoutMs ?? UPLOAD_TIMEOUT_MS,
      })));
      const assetRef = idOf(answer);
      // "duplicate": the library already holds these bytes. That is success, and the album and description still follow.
      const duplicate = answer.status === "duplicate";
      await addToAlbum(albumRef, assetRef);
      let ours = true;
      if (duplicate) {
        // The same bytes may be a photo the person already had. Kinerary changes only what it uploaded itself.
        const found = await findAsset(albumRef, deviceAssetId);
        ours = found?.assetRef === assetRef;
      }
      return { assetRef, duplicate, ours };
    },

    findAsset: ({ albumRef, deviceAssetId }) => findAsset(albumRef, deviceAssetId),

    async describe({ assetRef, description }) {
      await call("PUT", `/api/assets/${refOf(assetRef)}`, { ok: [200], json: { description } });
    },

    async addToBest({ assetRef, albumRef }) {
      await addToAlbum(albumRef, assetRef);
      try {
        await call("PUT", `/api/assets/${refOf(assetRef)}`, { ok: [200], json: { isFavorite: true } });
        return { favourite: true };
      } catch (error) {
        if (error instanceof PhotoLibraryOpError && error.code === "unauthorized") return { favourite: false };
        throw error;
      }
    },

    async shareLink({ albumRef, publicUrl }) {
      const origin = shareBase(publicUrl);
      if (!origin) return null; // never a link built on a private address
      const linkFor = (key: unknown): string => {
        if (typeof key !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(key)) throw new PhotoLibraryOpError("bad_answer");
        return `${origin}/share/${key}`;
      };
      const listed = parse(await call("GET", "/api/shared-links", { ok: [200], search: `?albumId=${encodeURIComponent(refOf(albumRef))}`, maxBytes: listingBytes }));
      if (Array.isArray(listed)) {
        const existing = listed
          .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
          .find((link) => link.type === "ALBUM" && (link.album as { id?: unknown } | undefined)?.id === albumRef
            && link.allowDownload === false && link.showMetadata === false);
        if (existing) return { url: linkFor(existing.key), created: false };
      }
      // The #508 rules: no per-photo metadata, no download, nobody uploads through it.
      const made = asRecord(parse(await call("POST", "/api/shared-links", {
        ok: [200, 201], json: { type: "ALBUM", albumId: albumRef, allowDownload: false, showMetadata: false, allowUpload: false },
      })));
      return { url: linkFor(made.key), created: true };
    },
  };
}

// ── the connection store ────────────────────────────────────────────────────────────────────────────────────────────

/** `photo_library` from the profile (config.ts `photoLibraryPortalSettings`), plus what tests inject. */
export interface PhotoLibrarySettings {
  credentialKeySecretRef: string;
  allowedPrivateHosts: readonly string[];
  /** Tests only: a stand-in resolver, shorter limits, a secret resolver and a log sink. */
  resolveHost?: Resolver;
  timeoutMs?: number;
  maxBytes?: number;
  resolveSecret?: (ref: string) => Promise<string>;
  log?: (line: string) => void;
  /**
   * Google Photos (S3a): the profile's `photo_library.google_photos_*` values, present only when ALL THREE are set. Absent, Google is
   * dark: its routes answer 503 `google_photos_not_configured` and `GET /v1/photo-connections` says `providers.google: false`.
   */
  google?: GoogleClientSettings;
  /** Tests only: a stand-in Google. Never a profile value and never a request: the real addresses are constants (photo-google.ts). */
  googleEndpoints?: GoogleEndpoints;
}

export const CONNECTION_ID_PATTERN = /^phc_[A-Za-z0-9]{8,64}$/;

export interface ConnectionView {
  id: string;
  service: PhotoService;
  serverUrl: string | null;
  publicUrl: string | null;
  state: "active" | "needs_reconnect";
  isDefault: boolean;
  lastCheckedAt: string | null;
  lastErrorCode: string | null;
}

export interface ConnectionRow {
  id: string;
  user_id: string;
  provider: PhotoService;
  server_url: string | null;
  public_url: string | null;
  credential_ct: string;
  credential_key_id: string;
  status: "active" | "needs_reconnect";
  is_default: boolean;
  last_checked_at: Date | null;
  last_error_code: string | null;
}

/** The ONLY shape a connection leaves the control plane in. Field by field; the credential columns are not read. */
export function connectionView(row: ConnectionRow): ConnectionView {
  return {
    id: row.id,
    service: row.provider,
    serverUrl: row.server_url,
    publicUrl: row.public_url,
    state: row.status,
    isDefault: row.is_default,
    lastCheckedAt: row.last_checked_at ? row.last_checked_at.toISOString() : null,
    lastErrorCode: row.last_error_code,
  };
}

export const COLUMNS = "id, user_id, provider, server_url, public_url, credential_ct, credential_key_id, status, is_default, last_checked_at, last_error_code";

export interface RouteAnswer {
  status: number;
  body: Record<string, unknown>;
}

export const NOT_FOUND: RouteAnswer = { status: 404, body: { error: "NOT_FOUND" } };
export const GOOGLE_NOT_CONFIGURED: RouteAnswer = {
  status: 503,
  body: { error: "google_photos_not_configured", message: "Google Photos is not set up on this Kinerary yet." },
};
export const NOT_CONFIGURED: RouteAnswer = {
  status: 503,
  body: { error: "photo_library_not_configured", message: "Photo libraries are not set up on this Kinerary yet." },
};

const FAILURE_STATUS: Record<CheckFailureCode, number> = {
  invalid_address: 400, address_not_allowed: 400,
  not_immich: 422, invalid_key: 422, key_lacks_permission: 422, redirect_refused: 422, response_too_large: 422,
  invalid_grant: 422, client_rejected: 502, scope_missing: 422,
  unreachable: 502, timeout: 502, method_not_allowed: 500,
};

const FAILURE_MESSAGE: Record<CheckFailureCode, string> = {
  invalid_address: "Enter the address as http:// or https://, with no user name or password in it.",
  address_not_allowed: "That address is on a private or local network this Kinerary may not reach.",
  not_immich: "There is no Immich server at that address.",
  invalid_key: "Immich did not accept that API key.",
  key_lacks_permission: "The API key works, but lacks a permission Kinerary needs.",
  scope_missing: "Google Photos was connected without a permission Kinerary needs. Connect again and keep every box ticked.",
  invalid_grant: "Google no longer accepts the access you gave Kinerary. Connect Google Photos again.",
  client_rejected: "Google did not accept this Kinerary's own sign-in settings. You cannot fix this; it has been logged for the operator.",
  redirect_refused: "The server answered with a redirect. Enter the address Immich itself is served at.",
  response_too_large: "The server's answer was larger than an Immich server sends.",
  unreachable: "The server could not be reached.",
  timeout: "The server took too long to answer.",
  method_not_allowed: "Kinerary refused to send that request to the library.",
};

/** A 401 or 403 from the library: the person has to give Kinerary a working key again (AC-6). */
const NEEDS_RECONNECT: ReadonlySet<CheckFailureCode> = new Set(["invalid_key", "key_lacks_permission", "invalid_grant", "scope_missing"]);

export function failure(result: Extract<CheckResult, { ok: false }>): Record<string, unknown> {
  return { error: result.code, message: FAILURE_MESSAGE[result.code], ...(result.permission ? { permission: result.permission } : {}) };
}

export function log(settings: PhotoLibrarySettings, level: "warn" | "error", event: string, fields: Record<string, unknown>): void {
  const line = structuredLog(level, event, fields);
  if (settings.log) settings.log(line);
  else process.stderr.write(`${line}\n`);
}

export function guardOf(settings: PhotoLibrarySettings): GuardOptions {
  return {
    allowedPrivateHosts: settings.allowedPrivateHosts,
    ...(settings.resolveHost ? { resolve: settings.resolveHost } : {}),
    ...(settings.timeoutMs !== undefined ? { timeoutMs: settings.timeoutMs } : {}),
    ...(settings.maxBytes !== undefined ? { maxBytes: settings.maxBytes } : {}),
  };
}

export async function currentKey(settings: PhotoLibrarySettings): Promise<CredentialKey | null> {
  try {
    return await loadCredentialKey(settings.credentialKeySecretRef, settings.resolveSecret);
  } catch (error) {
    // Loud, and without the value: the reference names where the key should be, which is what the operator needs.
    log(settings, "error", "photo_library.credential_key_unavailable", {
      safe_error_code: error instanceof PhotoCredentialError ? error.code : "UNKNOWN",
      effect: "photo-library connections answer 503 photo_library_not_configured",
    });
    return null;
  }
}

export async function inTransaction<T>(db: pg.Pool, userId: string, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // One change to a user's connections at a time: the default and the one-per-service rule are both per user.
    await client.query("SELECT 1 FROM control_plane.users WHERE id = $1 FOR UPDATE", [userId]);
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function listConnections(db: pg.Pool | pg.PoolClient, userId: string): Promise<ConnectionView[]> {
  const rows = await db.query<ConnectionRow>(
    `SELECT ${COLUMNS} FROM control_plane.photo_connections WHERE user_id = $1 ORDER BY created_at, id`, [userId]);
  return rows.rows.map(connectionView);
}

// Immich issues base64url keys. Nothing else is accepted, so a key can never hold a character (`,` `;` `}` quotes,
// spaces, line breaks) that would end a redaction match early or split a header.
const API_KEY_SHAPE = /^[A-Za-z0-9_-]{1,512}$/;

export async function connectImmich(db: pg.Pool, settings: PhotoLibrarySettings, userId: string, body: unknown): Promise<RouteAnswer> {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  let serverUrl: URL;
  let publicUrl: URL | null = null;
  try {
    serverUrl = parseLibraryAddress(input.serverUrl);
  } catch {
    return { status: 400, body: { ...failure({ ok: false, code: "invalid_address" }), field: "serverUrl" } };
  }
  if (input.publicUrl !== undefined && input.publicUrl !== null && input.publicUrl !== "") {
    // Never fetched: it is the address a share link would use. It only has to be a plain http(s) address.
    try { publicUrl = parseLibraryAddress(input.publicUrl); } catch {
      return { status: 400, body: { ...failure({ ok: false, code: "invalid_address" }), field: "publicUrl" } };
    }
  }
  if (typeof input.apiKey !== "string" || !API_KEY_SHAPE.test(input.apiKey)) {
    return { status: 400, body: { error: "invalid_request", field: "apiKey", message: "Paste the API key Immich gave you." } };
  }
  const apiKey = input.apiKey;
  // No key to seal it with means nothing is checked and nothing is stored.
  const key = await currentKey(settings);
  if (!key) return NOT_CONFIGURED;
  const result = await createImmichAdapter({ serverUrl: serverUrl.href, apiKey, guard: guardOf(settings) }).check();
  if (!result.ok) {
    log(settings, "warn", "photo_library.connect_refused", { service: "immich", safe_error_code: result.code });
    return { status: FAILURE_STATUS[result.code], body: failure(result) };
  }
  return inTransaction(db, userId, async (client) => {
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM control_plane.photo_connections WHERE user_id = $1 AND provider = 'immich' FOR UPDATE", [userId]);
    const id = existing.rows[0]?.id ?? `phc_${randomBytes(16).toString("hex")}`;
    const sealed = encryptCredential(key, apiKey, { connectionId: id, userId });
    const values = [id, userId, libraryAddressString(serverUrl), publicUrl ? libraryAddressString(publicUrl) : null, sealed.ciphertext, sealed.keyId];
    const row = existing.rows[0]
      // A second connect replaces the first in place (L3: one per service): same id, new key, active again.
      ? await client.query<ConnectionRow>(
        `UPDATE control_plane.photo_connections
            SET server_url = $3, public_url = $4, credential_ct = $5, credential_key_id = $6,
                status = 'active', last_checked_at = now(), last_error_code = NULL
          WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`, values)
      : await client.query<ConnectionRow>(
        `INSERT INTO control_plane.photo_connections
           (id, user_id, provider, server_url, public_url, credential_ct, credential_key_id, status, is_default, last_checked_at)
         VALUES ($1, $2, 'immich', $3, $4, $5, $6, 'active',
                 NOT EXISTS (SELECT 1 FROM control_plane.photo_connections WHERE user_id = $2 AND is_default), now())
         RETURNING ${COLUMNS}`, values);
    return { status: existing.rows[0] ? 200 : 201, body: { connection: connectionView(row.rows[0]!) } };
  });
}

export async function ownRow(db: pg.Pool | pg.PoolClient, userId: string, id: string, lock = false): Promise<ConnectionRow | null> {
  if (!CONNECTION_ID_PATTERN.test(id)) return null;
  const row = await db.query<ConnectionRow>(
    `SELECT ${COLUMNS} FROM control_plane.photo_connections WHERE id = $1 AND user_id = $2${lock ? " FOR UPDATE" : ""}`, [id, userId]);
  return row.rows[0] ?? null;
}

/**
 * One check of a stored connection. A 401 or 403 from the library makes it `needs_reconnect`; one call, never retried
 * here (AC-6). A failure that is not the key's (unreachable, timeout, a refused address) is recorded and leaves the state.
 */
export async function testConnection(
  db: pg.Pool, settings: PhotoLibrarySettings, userId: string, id: string,
  /** Opens the adapter for a Google Photos row from its decrypted refresh token (photo-google-connect.ts), or answers why it cannot. */
  openGoogle?: (row: ConnectionRow, refreshToken: string) => Promise<PhotoLibraryAdapter | RouteAnswer>,
): Promise<RouteAnswer> {
  const row = await ownRow(db, userId, id);
  if (!row) return NOT_FOUND;
  if (row.provider === "google_photos" && !openGoogle) return { status: 409, body: { error: "not_supported", message: "This library cannot be tested yet." } };
  if (row.provider === "google_photos" && !settings.google) return GOOGLE_NOT_CONFIGURED;
  const key = await currentKey(settings);
  if (!key) return NOT_CONFIGURED;
  let result: CheckResult;
  try {
    const secret = decryptCredential(key, { ciphertext: row.credential_ct, keyId: row.credential_key_id }, { connectionId: row.id, userId });
    if (row.provider === "google_photos") {
      const opened = await openGoogle!(row, secret);
      if ("check" in opened) result = await opened.check();
      else return opened;
    } else {
      result = await createImmichAdapter({ serverUrl: row.server_url ?? "", apiKey: secret, guard: guardOf(settings) }).check();
    }
  } catch (error) {
    // A row sealed under a key that is gone, or one that does not open: only a reconnect helps.
    const code = error instanceof PhotoCredentialError ? error.code : "credential_unreadable";
    log(settings, "warn", "photo_library.credential_unreadable", { connection_id: row.id, safe_error_code: code });
    const updated = await db.query<ConnectionRow>(
      `UPDATE control_plane.photo_connections SET status = 'needs_reconnect', last_error_code = $3, last_checked_at = now()
        WHERE id = $1 AND user_id = $2 AND credential_ct = $4 RETURNING ${COLUMNS}`, [row.id, userId, code, row.credential_ct]);
    return { status: 200, body: { connection: connectionView(updated.rows[0] ?? (await ownRow(db, userId, id)) ?? row), check: { ok: false, error: code } } };
  }
  if (!result.ok) {
    // `client_rejected` is this deployment's own sign-in settings failing, not the user's connection: loud for the operator, and the state is left.
    log(settings, result.code === "client_rejected" ? "error" : "warn", "photo_library.check_failed", { connection_id: row.id, safe_error_code: result.code });
  }
  const updated = await db.query<ConnectionRow>(
    `UPDATE control_plane.photo_connections
        SET status = CASE WHEN $3::boolean THEN 'active' WHEN $4::boolean THEN 'needs_reconnect' ELSE status END,
            last_error_code = $5, last_checked_at = now()
      WHERE id = $1 AND user_id = $2 AND credential_ct = $6 RETURNING ${COLUMNS}`,
    [row.id, userId, result.ok, !result.ok && NEEDS_RECONNECT.has(result.code), result.ok ? null : result.code, row.credential_ct]);
  // A reconnect that landed while this check ran re-sealed the row: its verdict is about the old key, so it writes nothing.
  return {
    status: 200,
    body: { connection: connectionView(updated.rows[0] ?? (await ownRow(db, userId, id)) ?? row), check: result.ok ? { ok: true } : { ok: false, ...failure(result) } },
  };
}

/** Exactly one default per user (AC-2): the old one is cleared first, then the new one set (the index is not deferrable). */
export async function setDefaultConnection(db: pg.Pool, userId: string, id: string): Promise<RouteAnswer> {
  if (!CONNECTION_ID_PATTERN.test(id)) return NOT_FOUND;
  return inTransaction(db, userId, async (client) => {
    if (!(await ownRow(client, userId, id, true))) return NOT_FOUND;
    await client.query("UPDATE control_plane.photo_connections SET is_default = false WHERE user_id = $1 AND is_default AND id <> $2", [userId, id]);
    const row = await client.query<ConnectionRow>(
      `UPDATE control_plane.photo_connections SET is_default = true WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`, [id, userId]);
    return { status: 200, body: { connection: connectionView(row.rows[0]!) } };
  });
}

/**
 * Disconnect (AC-5): the row goes, and the credential with it. The library is not called: nothing in it is touched.
 * Disconnecting the default makes the oldest remaining connection the default (AC-2).
 */
export async function disconnectConnection(db: pg.Pool, userId: string, id: string): Promise<RouteAnswer> {
  if (!CONNECTION_ID_PATTERN.test(id)) return NOT_FOUND;
  return inTransaction(db, userId, async (client) => {
    const gone = await client.query<{ is_default: boolean }>(
      "DELETE FROM control_plane.photo_connections WHERE id = $1 AND user_id = $2 RETURNING is_default", [id, userId]);
    if (!gone.rows[0]) return NOT_FOUND;
    if (gone.rows[0].is_default) {
      await client.query(
        `UPDATE control_plane.photo_connections SET is_default = true
          WHERE id = (SELECT id FROM control_plane.photo_connections WHERE user_id = $1 ORDER BY created_at, id LIMIT 1)`, [userId]);
    }
    return { status: 200, body: { disconnected: true, connections: await listConnections(client, userId) } };
  });
}

// ── the trip's setting ──────────────────────────────────────────────────────────────────────────────────────────────

export interface TripLibraryView {
  syncEnabled: boolean;
  /** The trip's `photo_library` feature switch: true only when it is on for this trip (a switch nobody recognises is off). */
  switchEnabled: boolean;
  /**
   * `ownerName` is the library owner's display name, the same one the trip's member list already shows every organizer (so it
   * says nothing new to the people allowed to read this). It is for the dashboard's "who receives the copies" notice (#699 L5,
   * as amended 2026-12-01: the group is not told by the bot). Never an id, an address, or anything of another member's.
   */
  library: { id: string; service: PhotoService; serverHost?: string; ownerName?: string } | null;
}

/**
 * Who may read or change a trip's photo-library setting (AC-10, server side): an ACTIVE membership that is the owner or an
 * organizer with dashboard access, on a trip that is not retired. Not a member of the trip at all, or no such trip: 404, the
 * same answer, so the route does not say which trips exist. A member who is not an organizer: 403.
 */
async function tripOrganizerGate(db: pg.Pool, tripId: string, userId: string): Promise<RouteAnswer | null> {
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return NOT_FOUND;
  const row = await db.query<{ role: string; dashboard_access: boolean }>(
    `SELECT m.role, m.dashboard_access
       FROM control_plane.trips t JOIN control_plane.trip_memberships m ON m.trip_id = t.id
      WHERE t.id = $1 AND m.user_id = $2 AND m.status = 'active' AND ${NOT_RETIRED_SQL}`, [tripId, userId]);
  const membership = row.rows[0];
  if (!membership) return NOT_FOUND;
  if ((membership.role !== "owner" && membership.role !== "organizer") || membership.dashboard_access !== true) {
    return { status: 403, body: { error: "NOT_ORGANIZER" } };
  }
  return null;
}

/** The trip's library is its OWNER's default connection, in state active (AC-7), whoever is asking. Never the asker's own. */
async function tripLibraryView(db: pg.Pool, tripId: string): Promise<TripLibraryView> {
  const setting = await db.query<{ sync_enabled: boolean }>("SELECT sync_enabled FROM control_plane.trip_photo_library WHERE trip_id = $1", [tripId]);
  const connection = await db.query<{ id: string; provider: PhotoService; server_url: string | null; owner_name: string | null }>(
    `SELECT c.id, c.provider, c.server_url, u.display_name AS owner_name
       FROM control_plane.trip_memberships m
       JOIN control_plane.users u ON u.id = m.user_id
       JOIN control_plane.photo_connections c ON c.user_id = m.user_id AND c.is_default AND c.status = 'active'
      WHERE m.trip_id = $1 AND m.role = 'owner' AND m.status = 'active'
      ORDER BY m.created_at, m.id LIMIT 1`, [tripId]);
  const row = connection.rows[0];
  const ownerName = row?.owner_name?.trim() || undefined;
  let serverHost: string | undefined;
  if (row?.server_url) { try { serverHost = new URL(row.server_url).host; } catch { serverHost = undefined; } }
  return {
    // No row means the setting has never been touched: it is on (the migration's default).
    syncEnabled: setting.rows[0]?.sync_enabled ?? true,
    // The same resolver the poller asks (control_plane.feature_enabled): anything but a literal true, and any error, is off.
    switchEnabled: await featureEnabled(db, tripId, PHOTO_LIBRARY_SWITCH),
    library: row ? { id: row.id, service: row.provider, ...(serverHost ? { serverHost } : {}), ...(ownerName ? { ownerName } : {}) } : null,
  };
}

export async function getTripPhotoLibrary(db: pg.Pool, userId: string, tripId: string): Promise<RouteAnswer> {
  const refused = await tripOrganizerGate(db, tripId, userId);
  if (refused) return refused;
  return { status: 200, body: { ...(await tripLibraryView(db, tripId)) } };
}

/** `{ syncEnabled: boolean }` and nothing else: any other field is refused rather than ignored. */
export async function setTripPhotoLibrary(db: pg.Pool, userId: string, tripId: string, body: unknown): Promise<RouteAnswer> {
  const refused = await tripOrganizerGate(db, tripId, userId);
  if (refused) return refused;
  const input = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== "syncEnabled" || typeof input.syncEnabled !== "boolean") {
    return { status: 400, body: { error: "INVALID_REQUEST", field: "syncEnabled" } };
  }
  await db.query(
    // `updated_at` is the moment the setting last CHANGED: the poller syncs only photos saved after it (AC-9). A first row that
    // says "on" changes nothing (no row already meant on), so it is dated at the epoch; pressing "on" when it is on moves nothing.
    `INSERT INTO control_plane.trip_photo_library (trip_id, sync_enabled, updated_by, updated_at)
     VALUES ($1, $2, $3, CASE WHEN $2::boolean THEN to_timestamp(0) ELSE now() END)
     ON CONFLICT (trip_id) DO UPDATE SET
       updated_at = CASE WHEN control_plane.trip_photo_library.sync_enabled IS DISTINCT FROM EXCLUDED.sync_enabled THEN now() ELSE control_plane.trip_photo_library.updated_at END,
       sync_enabled = EXCLUDED.sync_enabled, updated_by = EXCLUDED.updated_by`,
    [tripId, input.syncEnabled, userId]);
  return { status: 200, body: { ...(await tripLibraryView(db, tripId)) } };
}
