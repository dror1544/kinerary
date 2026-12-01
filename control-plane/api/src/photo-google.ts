/**
 * Google Photos as a photo library (#699 S3a, docs/specs/sprint-9/699-user-photo-library.md, "Google Photos", AC-16 to AC-18):
 * the adapter behind `PhotoLibraryAdapter`, the OAuth token client and the mapping store the adapter keeps its album and media-item
 * ids in.
 *
 * WHAT THIS IS WRITTEN AGAINST, and what has never been run. Google changed the Library API on 31 March 2025: an app can only
 * see and change what it created itself. This file uses only the calls documented for that, and has been run ONLY against a
 * stand-in (test/photo-google-standin.ts). The points where the real answer is not documented are listed in the S3a handover and
 * marked `UNCERTAIN` below; the owner's first real Google test checks those first.
 *
 *   Scopes requested (photo-google-connect.ts), the narrowest set the calls below need:
 *     photoslibrary.appendonly             upload bytes, mediaItems:batchCreate, albums.create, albums:batchAddMediaItems
 *     photoslibrary.readonly.appcreateddata  mediaItems.get on an item Kinerary made (is the mapping still true?)
 *     photoslibrary.edit.appcreateddata    mediaItems.patch (the description: P2)
 *   NOT requested: photoslibrary.readonly / photoslibrary (the user's own library), photoslibrary.sharing (removed by Google).
 *
 *   Endpoints, all on fixed Google hosts (never an address a request or a person supplied):
 *     POST oauth2.googleapis.com/token                                       code and refresh-token exchange
 *     POST photoslibrary.googleapis.com/v1/uploads                           raw bytes -> upload token
 *     POST photoslibrary.googleapis.com/v1/mediaItems:batchCreate            token -> media item, into the trip's album
 *     GET  photoslibrary.googleapis.com/v1/mediaItems/{id}                   does a mapped item still exist for this account
 *     PATCH photoslibrary.googleapis.com/v1/mediaItems/{id}?updateMask=description
 *     POST photoslibrary.googleapis.com/v1/albums                            the trip's album, once
 *     POST photoslibrary.googleapis.com/v1/albums/{id}:batchAddMediaItems   "Best of <trip>"
 *   Never called: albums.list, mediaItems.list or search (the user's albums and photos are never read), any DELETE or batchRemove.
 *
 * Nothing is deleted in the user's library (P1). Every call goes through `guardedFetch`, with PATCH switched on for this adapter
 * alone (`allowPatch`); DELETE cannot be switched on.
 */
import type pg from "pg";
import { PhotoLibraryGuardError, guardedFetch, type GuardOptions } from "./photo-library-guard.js";
import type { CheckResult, PhotoLibraryAdapter } from "./photo-library.js";
import { PhotoLibraryOpError } from "./photo-library.js";

export const GOOGLE_SCOPES = {
  appendonly: "https://www.googleapis.com/auth/photoslibrary.appendonly",
  readAppCreated: "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata",
  editAppCreated: "https://www.googleapis.com/auth/photoslibrary.edit.appcreateddata",
} as const;
/** Every one is needed: a user who unticks one at Google's consent screen is refused at connect time, naming it. */
export const GOOGLE_REQUIRED_SCOPES: readonly string[] = Object.values(GOOGLE_SCOPES);

export interface GoogleEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  apiBase: string;
}

/** The fixed addresses. Only a test overrides them, through `PhotoLibrarySettings.googleEndpoints`: never a profile value, never a request. */
export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  apiBase: "https://photoslibrary.googleapis.com",
};

/** What the profile's `photo_library.google_photos_*` values come to. Present only when all three are set. */
export interface GoogleClientSettings {
  clientId: string;
  clientSecretRef: string;
  redirectUri: string;
}

/** The id forms Google uses are url-safe base64-ish; anything else is not an id this adapter will put in a path. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;
/** `mediaItems.batchCreate`: a description "must be shorter than 1000 characters". */
const DESCRIPTION_MAX = 999;
/** `Album.title`: "shouldn't be more than 500 characters". */
const TITLE_MAX = 500;
const UPLOAD_TIMEOUT_MS = 120_000;
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

// ── the token client ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface GoogleTokenAnswer {
  accessToken: string;
  expiresInSeconds: number;
  refreshToken: string | null;
  /** The scopes Google says were granted, as it wrote them. Null when the answer did not say. */
  scopes: string[] | null;
}

/**
 * One call to Google's token endpoint. Google's own words are never kept: `error` is read only when it is a short lowercase code.
 * `invalid_grant` is the user's: the refresh token is revoked or expired (AC-6), so it is `unauthorized`. `invalid_client` is
 * OURS (a wrong client id or secret in the profile): it is `client_rejected`, so a deployment mistake can never flip every user's
 * connection to needs_reconnect.
 */
export async function googleTokenRequest(
  endpoints: GoogleEndpoints, guard: GuardOptions, form: Record<string, string>,
): Promise<GoogleTokenAnswer> {
  const body = new URLSearchParams(form).toString();
  const answer = await guardedFetch(new URL(endpoints.tokenUrl), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) },
    body,
  }, guard);
  let json: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(answer.body.toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch { /* not JSON: judged by the status alone */ }
  if (answer.status === 200) {
    const accessToken = json.access_token;
    if (typeof accessToken !== "string" || accessToken.length === 0 || accessToken.length > 4096 || /\s/.test(accessToken)) throw new PhotoLibraryOpError("bad_answer");
    const expires = typeof json.expires_in === "number" && Number.isFinite(json.expires_in) ? json.expires_in : 3600;
    const refreshToken = typeof json.refresh_token === "string" && json.refresh_token.length > 0 && json.refresh_token.length <= 4096 && !/\s/.test(json.refresh_token)
      ? json.refresh_token : null;
    const scopes = typeof json.scope === "string" ? json.scope.split(/\s+/).filter(Boolean) : null;
    return { accessToken, expiresInSeconds: Math.max(60, Math.min(expires, 86_400)), refreshToken, scopes };
  }
  const code = typeof json.error === "string" && /^[a-z_]{1,64}$/.test(json.error) ? json.error : "";
  if (code === "invalid_grant") throw new PhotoLibraryOpError("unauthorized", answer.status);
  if (code === "invalid_client" || code === "unauthorized_client") throw new PhotoLibraryOpError("client_rejected", answer.status);
  if (answer.status >= 500 || answer.status === 429) throw new PhotoLibraryOpError("library_error", answer.status);
  throw new PhotoLibraryOpError("rejected", answer.status);
}

/** Which of the required scopes a grant lacks (the first, by name), or null. An answer that does not list scopes is trusted: the next call finds out. */
export function missingGoogleScope(granted: readonly string[] | null): string | null {
  if (!granted) return null;
  const missing = GOOGLE_REQUIRED_SCOPES.find((scope) => !granted.includes(scope));
  return missing ? missing.replace("https://www.googleapis.com/auth/", "") : null;
}

// ── the mapping store ───────────────────────────────────────────────────────────────────────────────────────────────────

export type GoogleAlbumKind = "trip" | "best";

/** What the adapter keeps between calls: which album is a trip's, and which media item is a photo's. One connection's own rows only. */
export interface GoogleMappingStore {
  getAlbum(tripId: string, kind: GoogleAlbumKind): Promise<string | null>;
  putAlbum(tripId: string, kind: GoogleAlbumKind, albumId: string, productUrl: string | null): Promise<string>;
  dropAlbum(albumId: string): Promise<void>;
  getItem(deviceAssetId: string): Promise<{ mediaItemId: string; bestAdded: boolean } | null>;
  putItem(deviceAssetId: string, mediaItemId: string): Promise<void>;
  dropItem(deviceAssetId: string): Promise<void>;
  /** The item is in the "Best of" album now. Keyed by the media item id the adapter handed out. */
  markBestAdded(mediaItemId: string): Promise<void>;
  isBestAdded(mediaItemId: string): Promise<boolean>;
}

export function createGoogleMappingStore(db: pg.Pool, connectionId: string): GoogleMappingStore {
  return {
    async getAlbum(tripId, kind) {
      const row = await db.query<{ album_id: string }>(
        "SELECT album_id FROM control_plane.photo_google_albums WHERE connection_id = $1 AND trip_id = $2 AND kind = $3", [connectionId, tripId, kind]);
      return row.rows[0]?.album_id ?? null;
    },
    async putAlbum(tripId, kind, albumId, productUrl) {
      // A second writer's album wins (the primary key): both ids are Kinerary's, and the loser is only an empty album.
      await db.query(
        `INSERT INTO control_plane.photo_google_albums (connection_id, trip_id, kind, album_id, product_url) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (connection_id, trip_id, kind) DO NOTHING`, [connectionId, tripId, kind, albumId, productUrl]);
      const row = await db.query<{ album_id: string }>(
        "SELECT album_id FROM control_plane.photo_google_albums WHERE connection_id = $1 AND trip_id = $2 AND kind = $3", [connectionId, tripId, kind]);
      return row.rows[0]?.album_id ?? albumId;
    },
    async dropAlbum(albumId) {
      await db.query("DELETE FROM control_plane.photo_google_albums WHERE connection_id = $1 AND album_id = $2", [connectionId, albumId]);
    },
    async getItem(deviceAssetId) {
      const row = await db.query<{ media_item_id: string; best_added: boolean }>(
        "SELECT media_item_id, best_added FROM control_plane.photo_google_items WHERE connection_id = $1 AND device_asset_id = $2", [connectionId, deviceAssetId]);
      return row.rows[0] ? { mediaItemId: row.rows[0].media_item_id, bestAdded: row.rows[0].best_added } : null;
    },
    async putItem(deviceAssetId, mediaItemId) {
      await db.query(
        `INSERT INTO control_plane.photo_google_items (connection_id, device_asset_id, media_item_id) VALUES ($1, $2, $3)
         ON CONFLICT (connection_id, device_asset_id) DO UPDATE SET media_item_id = EXCLUDED.media_item_id, best_added = false`, [connectionId, deviceAssetId, mediaItemId]);
    },
    async dropItem(deviceAssetId) {
      await db.query("DELETE FROM control_plane.photo_google_items WHERE connection_id = $1 AND device_asset_id = $2", [connectionId, deviceAssetId]);
    },
    async markBestAdded(mediaItemId) {
      await db.query("UPDATE control_plane.photo_google_items SET best_added = true WHERE connection_id = $1 AND media_item_id = $2", [connectionId, mediaItemId]);
    },
    async isBestAdded(mediaItemId) {
      const row = await db.query<{ best_added: boolean }>(
        "SELECT best_added FROM control_plane.photo_google_items WHERE connection_id = $1 AND media_item_id = $2", [connectionId, mediaItemId]);
      return row.rows[0]?.best_added === true;
    },
  };
}

// ── the adapter ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface GoogleAdapterInput {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  endpoints?: GoogleEndpoints;
  guard: GuardOptions;
  store: GoogleMappingStore;
  /** The trip's own title: the one album per trip is named like it (L2). Null: the name the job brings is used. */
  tripTitle: string | null;
}

const clip = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};

/** The only hosts an album's `productUrl` may name. It is shown to a person as "open the album", so Google's word is pinned, not trusted. */
const PRODUCT_URL_HOSTS: ReadonlySet<string> = new Set(["photos.google.com", "photos.app.goo.gl"]);

/**
 * Google's `productUrl` for an album, or null. Kept only when it is https, on one of the two Google Photos hosts, with no userinfo and
 * no port, printable ASCII and at most 2000 characters; anything else (a different host, `photos.google.com.evil.test`, `a@b`,
 * `javascript:`) is dropped. The album is stored either way: only the link is lost (AC-18, no link: the photo still lands).
 */
export function pinnedProductUrl(value: unknown): string | null {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,2000}$/.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return null;
  return PRODUCT_URL_HOSTS.has(url.hostname) ? value : null;
}

export function createGoogleAdapter(input: GoogleAdapterInput): PhotoLibraryAdapter {
  const endpoints = input.endpoints ?? GOOGLE_ENDPOINTS;
  // PATCH (mediaItems.patch) is the documented way to rewrite a description. This adapter is the only caller that asks for it.
  const guard: GuardOptions = { ...input.guard, allowPatch: true };
  let access: { token: string; expiresAt: number } | null = null;

  async function accessToken(): Promise<string> {
    if (access && access.expiresAt > Date.now()) return access.token;
    const answer = await googleTokenRequest(endpoints, guard, {
      grant_type: "refresh_token", refresh_token: input.refreshToken, client_id: input.clientId, client_secret: input.clientSecret,
    });
    // A refreshed token may come back with a (possibly rotated) refresh token; Google documents none, so none is kept (UNCERTAIN).
    access = { token: answer.accessToken, expiresAt: Date.now() + answer.expiresInSeconds * 1000 - TOKEN_EXPIRY_MARGIN_MS };
    return access.token;
  }

  const api = (path: string): URL => new URL(`${endpoints.apiBase.replace(/\/$/, "")}${path}`);

  /** One guarded API call. The library's own words never leave: a failure is a fixed code. */
  async function call(
    method: "GET" | "POST" | "PATCH", path: string,
    options: { ok: readonly number[]; json?: unknown; raw?: { body: Buffer; headers: Record<string, string> }; timeoutMs?: number },
  ): Promise<Buffer> {
    const token = await accessToken();
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${token}` };
    let body: Buffer | string | undefined;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(body));
    }
    if (options.raw) { Object.assign(headers, options.raw.headers); headers["content-length"] = String(options.raw.body.length); body = options.raw.body; }
    const answer = await guardedFetch(api(path), { method, headers, ...(body !== undefined ? { body } : {}) }, {
      ...guard, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (options.ok.includes(answer.status)) return answer.body;
    if (answer.status === 401) { access = null; throw new PhotoLibraryOpError("unauthorized", 401); }
    if (answer.status === 403) {
      // UNCERTAIN: a 403 can also mean "the Photos Library API is not enabled for the project" (a deployment mistake, not the
      // user's). That reads as the client being refused, so it never flips a connection.
      const text = answer.body.toString("utf8");
      if (/SERVICE_DISABLED|accessNotConfigured|has not been used in project/i.test(text)) throw new PhotoLibraryOpError("client_rejected", 403);
      access = null;
      throw new PhotoLibraryOpError("unauthorized", 403);
    }
    if (answer.status === 404) throw new PhotoLibraryOpError("not_found", 404);
    if (answer.status === 429 || answer.status >= 500) throw new PhotoLibraryOpError("library_error", answer.status);
    throw new PhotoLibraryOpError("rejected", answer.status);
  }

  const parse = (body: Buffer): Record<string, unknown> => {
    try {
      const value = JSON.parse(body.toString("utf8")) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* fall through */ }
    throw new PhotoLibraryOpError("bad_answer");
  };
  const idOf = (value: unknown): string => {
    if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new PhotoLibraryOpError("bad_answer");
    return value;
  };
  const refOf = (ref: string): string => {
    if (!ID_PATTERN.test(ref)) throw new PhotoLibraryOpError("rejected");
    return ref;
  };

  return {
    /** The refresh token still works, and Google says it carries the three scopes. One token call; nothing of the user's is read. */
    async check(): Promise<CheckResult> {
      try {
        const answer = await googleTokenRequest(endpoints, guard, {
          grant_type: "refresh_token", refresh_token: input.refreshToken, client_id: input.clientId, client_secret: input.clientSecret,
        });
        const missing = missingGoogleScope(answer.scopes);
        if (missing) return { ok: false, code: "scope_missing", permission: missing };
        return { ok: true };
      } catch (error) {
        if (error instanceof PhotoLibraryGuardError) return { ok: false, code: error.code };
        if (error instanceof PhotoLibraryOpError) {
          if (error.code === "unauthorized") return { ok: false, code: "invalid_grant" };
          if (error.code === "client_rejected") return { ok: false, code: "client_rejected" };
        }
        return { ok: false, code: "unreachable" };
      }
    },

    /**
     * ONE album per trip (L2), named like the trip, and "Best of <trip>". Which album is the trip's is the stored mapping, never a
     * search by title: Google gives back no marker to match and a list would read albums. Made once; a mapped album that Google no
     * longer knows is dropped by `upload` and `addToBest` (a 404), so the next try makes a fresh one (a reconnect with another account).
     */
    async ensureAlbum({ tripId, name, kind }) {
      const which: GoogleAlbumKind = kind === "best" ? "best" : "trip";
      const known = await input.store.getAlbum(tripId, which);
      if (known) return { albumRef: known };
      const title = clip(which === "trip" ? (input.tripTitle?.trim() || name) : name, TITLE_MAX);
      const created = parse(await call("POST", "/v1/albums", { ok: [200, 201], json: { album: { title } } }));
      const id = idOf(created.id);
      const productUrl = pinnedProductUrl(created.productUrl);
      return { albumRef: await input.store.putAlbum(tripId, which, id, productUrl) };
    },

    /**
     * The original bytes, untouched (AC-22), into Google and into the trip's album. Idempotent on `deviceAssetId` through the mapping:
     * a photo already mapped (and still there for this account) is not sent again. The residual window: a crash between Google
     * answering batchCreate and the mapping row being written uploads that one photo twice on the retry; Google has no
     * "already have these bytes" answer to ask instead.
     */
    async upload({ albumRef, deviceAssetId, filename, contentType, bytes }) {
      const mapped = await input.store.getItem(deviceAssetId);
      if (mapped) {
        try {
          await call("GET", `/v1/mediaItems/${refOf(mapped.mediaItemId)}`, { ok: [200] });
          return { assetRef: mapped.mediaItemId, duplicate: true, ours: true };
        } catch (error) {
          // Gone for this account (a reconnect with another Google account): the mapping is stale, so send it afresh.
          if (!(error instanceof PhotoLibraryOpError && error.code === "not_found")) throw error;
          await input.store.dropItem(deviceAssetId);
        }
      }
      const type = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,60}\/[A-Za-z0-9][A-Za-z0-9.+-]{0,60}$/.test(contentType) ? contentType : "application/octet-stream";
      const safeName = filename.replace(/[^\x20-\x7e]|["\\]/g, "_").slice(0, 200).trim() || "photo";
      const sent = await call("POST", "/v1/uploads", {
        ok: [200],
        raw: { body: bytes, headers: { "content-type": "application/octet-stream", "x-goog-upload-content-type": type, "x-goog-upload-protocol": "raw" } },
        timeoutMs: input.guard.timeoutMs ?? UPLOAD_TIMEOUT_MS,
      });
      const uploadToken = sent.toString("utf8").trim();
      if (!/^[\x21-\x7e]{1,8192}$/.test(uploadToken)) throw new PhotoLibraryOpError("bad_answer");
      let created: Buffer;
      try {
        // The description follows as its own call (`describe`), so the interface stays the one the Immich road uses.
        created = await call("POST", "/v1/mediaItems:batchCreate", {
          // 207 is Google's "partial success"; with one item it is still read item by item below.
          ok: [200, 207],
          json: { albumId: refOf(albumRef), newMediaItems: [{ description: "", simpleMediaItem: { uploadToken, fileName: safeName } }] },
          // The long deadline, like the upload: an answer that comes late after Google CREATED the item would otherwise fail the job with no
          // mapping written, and the retry would put the photo in twice.
          timeoutMs: input.guard.timeoutMs ?? UPLOAD_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof PhotoLibraryOpError && error.code === "not_found") await input.store.dropAlbum(albumRef);
        throw error;
      }
      const results = parse(created).newMediaItemResults;
      const first = Array.isArray(results) ? results[0] as Record<string, unknown> | undefined : undefined;
      const status = first?.status as { code?: unknown } | undefined;
      const item = first?.mediaItem as { id?: unknown } | undefined;
      // A 200 can still carry a failed item: a non-zero status code is the failure, and an item without an id is none.
      if (!first || (typeof status?.code === "number" && status.code !== 0) || !item) throw new PhotoLibraryOpError("rejected");
      const mediaItemId = idOf(item.id);
      await input.store.putItem(deviceAssetId, mediaItemId);
      return { assetRef: mediaItemId, duplicate: false, ours: true };
    },

    /** The media item Kinerary made for this photo: the mapping, and nothing else. The library is never searched. */
    async findAsset({ deviceAssetId }) {
      const mapped = await input.store.getItem(deviceAssetId);
      return mapped ? { assetRef: mapped.mediaItemId } : null;
    },

    /** `mediaItems.patch` with `updateMask=description`: only `id` and `description` are read. Longer than Google allows is cut, with an ellipsis. */
    async describe({ assetRef, description }) {
      const id = refOf(assetRef);
      await call("PATCH", `/v1/mediaItems/${id}?updateMask=description`, { ok: [200], json: { id, description: clip(description, DESCRIPTION_MAX) } });
    },

    /**
     * Into "Best of <trip>". Google has no favourite call, so `favourite` is false (the poller does not blame a key for it). A photo
     * already added is not added again: whether Google refuses a second add is not documented (UNCERTAIN), so it is never sent.
     */
    async addToBest({ assetRef, albumRef }) {
      const id = refOf(assetRef);
      if (await input.store.isBestAdded(id)) return { favourite: false };
      try {
        await call("POST", `/v1/albums/${refOf(albumRef)}:batchAddMediaItems`, { ok: [200], json: { mediaItemIds: [id] } });
      } catch (error) {
        if (error instanceof PhotoLibraryOpError && error.code === "not_found") await input.store.dropAlbum(albumRef);
        throw error;
      }
      await input.store.markBestAdded(id);
      return { favourite: false };
    },

    /**
     * No link. Google removed `albums.share` and the sharing scope on 31 March 2025 (the documented API has no way to make one),
     * so nothing is called: the photo is in the album, the job ends done with no link (AC-18), and the dashboard offers "Open in
     * Google Photos". A link Google could make would also carry none of the #508 rules (no per-photo location, no download).
     */
    async shareLink() {
      return null;
    },
  };
}
