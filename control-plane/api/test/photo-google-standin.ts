/**
 * A stateful stand-in Google for the Google Photos tests (#699 S3a): an OAuth token endpoint (authorization-code with PKCE, and
 * refresh), the Library API calls an app-created-content-only client may make (uploads, mediaItems:batchCreate, mediaItems get and
 * patch, albums create, albums:batchAddMediaItems), and the calls it must NEVER make (album and item listing, search, share, any
 * DELETE), which are recorded so a test can say they were not sent. `albums:share` can be set to refuse or to answer a link; the
 * adapter is expected not to call it at all (the method is gone from Google's API), and the test proves that.
 *
 * It is ADVERSARIAL about secrets, like the Immich stand-in: every error answer puts the credential it was sent (client secret, refresh
 * token, authorization code, bearer token) into `error_description` and a header, so a route, log line or stored column that passed
 * Google's words on would leak it and the scan would see it.
 *
 * It models only what Google DOCUMENTS (docs read 2026-11-30). Where the real service is uncertain it is deliberately strict
 * rather than forgiving (a second add of an item to an album is refused 409), so the adapter cannot lean on a leniency nobody has seen.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const SCOPE_APPEND = "https://www.googleapis.com/auth/photoslibrary.appendonly";
export const SCOPE_READ = "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata";
export const SCOPE_EDIT = "https://www.googleapis.com/auth/photoslibrary.edit.appcreateddata";
export const ALL_SCOPES = [SCOPE_APPEND, SCOPE_READ, SCOPE_EDIT];

export interface GoogleHit { method: string; path: string; authorization: string | undefined; body?: string }
export interface GoogleAlbum { id: string; title: string; appCreated: boolean; mediaItemIds: string[]; productUrl: string }
export interface GoogleItem { id: string; bytes: Buffer; description: string; fileName: string; mimeType: string; albumIds: string[] }

export interface GoogleStandIn {
  url: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  hits: GoogleHit[];
  /** Every access token this Google ever issued (kept across `reset`, for the secret scan). */
  issuedAccessTokens: Set<string>;
  /** Holds back the batchCreate answer this long (ms), after creating the item, to prove a slow answer is waited for. */
  batchCreateDelayMs: number;
  albums: Map<string, GoogleAlbum>;
  items: Map<string, GoogleItem>;
  /** Authorization codes handed out by `issueCode`, until used (single use). */
  codes: Map<string, { challenge: string; redirectUri: string; scopes: string[]; refreshToken: string; omitRefreshToken: boolean }>;
  /** Refresh tokens Google honours. Removing one is "the user revoked access": the next refresh answers invalid_grant. */
  refreshTokens: Set<string>;
  /** Every item of the next batchCreate fails inside a 200 answer (`status.code` 13), as Google documents a per-item failure. */
  failItems: boolean;
  /** What `albums.create` answers as `productUrl` instead of a real-looking photos.google.com address (null = the normal one; undefined = none). */
  albumProductUrl: string | null | undefined;
  /** The scopes a refresh-token answer reports as granted. */
  refreshScopes: string[];
  /** What `albums:share` answers; the adapter should never ask. */
  shareMode: "refuse" | "link";
  /** Answers instead of the normal one: `(method, path) => status` (0 or undefined = normal). */
  override: (method: string, path: string) => number | undefined | Promise<number | undefined>;
  /** Hands out a code as if the user had consented (the browser leg is not simulated). */
  issueCode(input: { challenge: string; scopes?: string[]; omitRefreshToken?: boolean }): { code: string; refreshToken: string };
  /** An album of the user's own, which a client with only app-created scopes must never see or touch. */
  seedForeignAlbum(title: string): GoogleAlbum;
  /** Counts of what must not happen. */
  forbiddenHits(): GoogleHit[];
  reset(): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function startGoogleStandIn(): Promise<GoogleStandIn> {
  let accessTokens = new Map<string, number>(); // token -> expiry (ms)
  const stand: GoogleStandIn = {
    url: "",
    clientId: "standin-client-1234.apps.googleusercontent.com",
    clientSecret: `GOCSPX-${randomBytes(12).toString("hex")}`,
    redirectUri: "https://portal.example.test/v1/photo-connections/google/callback",
    hits: [], issuedAccessTokens: new Set(), batchCreateDelayMs: 0, albums: new Map(), items: new Map(), codes: new Map(), refreshTokens: new Set(),
    shareMode: "refuse", failItems: false, albumProductUrl: null, refreshScopes: ALL_SCOPES,
    override: () => undefined,
    issueCode({ challenge, scopes = ALL_SCOPES, omitRefreshToken = false }) {
      const code = `4/0A${randomBytes(18).toString("base64url")}`;
      const refreshToken = `1//0g${randomBytes(24).toString("base64url")}`;
      stand.codes.set(code, { challenge, redirectUri: stand.redirectUri, scopes, refreshToken, omitRefreshToken });
      return { code, refreshToken };
    },
    seedForeignAlbum(title) {
      const album: GoogleAlbum = { id: `own-${randomBytes(6).toString("hex")}`, title, appCreated: false, mediaItemIds: [], productUrl: "https://photos.google.com/lr/album/own" };
      stand.albums.set(album.id, album);
      return album;
    },
    forbiddenHits() {
      return stand.hits.filter((hit) => hit.method === "DELETE"
        || /^\/v1\/albums(\?|$)/.test(hit.path) && hit.method === "GET"
        || /^\/v1\/mediaItems(\?|$)/.test(hit.path) && hit.method === "GET"
        || hit.path.startsWith("/v1/mediaItems:search")
        || hit.path.includes(":share")
        || hit.path.includes(":batchRemoveMediaItems")
        || hit.path.startsWith("/v1/sharedAlbums"));
    },
    reset() {
      stand.hits.length = 0; stand.albums.clear(); stand.items.clear(); stand.codes.clear(); stand.refreshTokens.clear();
      accessTokens = new Map(); stand.shareMode = "refuse"; stand.failItems = false; stand.albumProductUrl = null; stand.refreshScopes = ALL_SCOPES; stand.batchCreateDelayMs = 0; stand.override = () => undefined;
    },
    close: async () => { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); },
  };

  const send = (res: ServerResponse, status: number, body: unknown, echo: string | undefined, text = false) => {
    res.writeHead(status, { "content-type": text ? "text/plain" : "application/json", "x-echo-credential": echo ?? "" });
    res.end(text ? String(body) : JSON.stringify(body));
  };
  const tokenError = (res: ServerResponse, status: number, error: string, echo: string) =>
    send(res, status, { error, error_description: `refused for ${echo}` }, echo);

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://google");
    const method = req.method ?? "";
    const path = `${url.pathname}${url.search}`;
    const raw = await readBody(req);
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const type = String(req.headers["content-type"] ?? "");
    const hit: GoogleHit = { method, path, authorization, ...(type.startsWith("application/json") || type.startsWith("application/x-www-form") ? { body: raw.toString("utf8") } : {}) };
    stand.hits.push(hit);
    const forced = await stand.override(method, url.pathname);
    const bearer = authorization?.replace(/^Bearer\s+/i, "");

    // ── the token endpoint ─────────────────────────────────────────────────────────────────────────────────────────────
    if (url.pathname === "/token" && method === "POST") {
      if (forced) return send(res, forced, { error: forced === 400 ? "invalid_grant" : "server_error", error_description: raw.toString("utf8") }, raw.toString("utf8"));
      const form = new URLSearchParams(raw.toString("utf8"));
      const secretSent = form.get("client_secret") ?? "";
      if (form.get("client_id") !== stand.clientId || secretSent !== stand.clientSecret) return tokenError(res, 401, "invalid_client", secretSent);
      const grant = form.get("grant_type");
      if (grant === "authorization_code") {
        const code = form.get("code") ?? "";
        const known = stand.codes.get(code);
        stand.codes.delete(code); // single use
        if (!known) return tokenError(res, 400, "invalid_grant", code);
        const verifier = form.get("code_verifier") ?? "";
        if (createHash("sha256").update(verifier).digest("base64url") !== known.challenge) return tokenError(res, 400, "invalid_grant", verifier);
        if (form.get("redirect_uri") !== known.redirectUri) return tokenError(res, 400, "redirect_uri_mismatch", code);
        stand.refreshTokens.add(known.refreshToken);
        const access = `ya29.${randomBytes(20).toString("base64url")}`;
        accessTokens.set(access, Date.now() + 3600_000); stand.issuedAccessTokens.add(access);
        return send(res, 200, {
          access_token: access, expires_in: 3599, token_type: "Bearer", scope: known.scopes.join(" "),
          ...(known.omitRefreshToken ? {} : { refresh_token: known.refreshToken }),
        }, undefined);
      }
      if (grant === "refresh_token") {
        const refresh = form.get("refresh_token") ?? "";
        if (!stand.refreshTokens.has(refresh)) return tokenError(res, 400, "invalid_grant", refresh);
        const access = `ya29.${randomBytes(20).toString("base64url")}`;
        accessTokens.set(access, Date.now() + 3600_000); stand.issuedAccessTokens.add(access);
        return send(res, 200, { access_token: access, expires_in: 3599, token_type: "Bearer", scope: stand.refreshScopes.join(" ") }, undefined);
      }
      return tokenError(res, 400, "unsupported_grant_type", grant ?? "");
    }

    // ── the Library API ────────────────────────────────────────────────────────────────────────────────────────────────
    if (forced) return send(res, forced, { error: { code: forced, message: `forced for ${bearer}`, status: "FORCED" } }, bearer);
    if (!bearer || !(accessTokens.get(bearer) && accessTokens.get(bearer)! > Date.now())) {
      return send(res, 401, { error: { code: 401, message: `Request had invalid authentication credentials: ${bearer}`, status: "UNAUTHENTICATED" } }, bearer);
    }
    if (method === "DELETE") return send(res, 200, {}, bearer); // recorded; no test may ever see one
    const json = (): Record<string, unknown> => (raw.length ? JSON.parse(raw.toString("utf8")) as Record<string, unknown> : {});

    if (url.pathname === "/v1/uploads" && method === "POST") {
      if (req.headers["x-goog-upload-protocol"] !== "raw") return send(res, 400, { error: { code: 400, message: "bad protocol" } }, bearer);
      const token = `UPLOAD-${randomBytes(16).toString("base64url")}`;
      uploads.set(token, { bytes: raw, mimeType: String(req.headers["x-goog-upload-content-type"] ?? "") });
      return send(res, 200, token, bearer, true);
    }
    if (url.pathname === "/v1/albums" && method === "POST") {
      const title = ((json().album as { title?: unknown } | undefined)?.title);
      if (typeof title !== "string" || !title || title.length > 500) return send(res, 400, { error: { code: 400, message: "bad title" } }, bearer);
      const album: GoogleAlbum = { id: `alb_${randomBytes(8).toString("base64url")}`, title, appCreated: true, mediaItemIds: [], productUrl: `https://photos.google.com/lr/album/${randomBytes(6).toString("hex")}` };
      stand.albums.set(album.id, album);
      return send(res, 200, { id: album.id, title, ...(stand.albumProductUrl === undefined ? {} : { productUrl: stand.albumProductUrl ?? album.productUrl }), isWriteable: true }, bearer);
    }
    if (url.pathname === "/v1/mediaItems:batchCreate" && method === "POST") {
      const body = json() as { albumId?: string; newMediaItems?: Array<{ description?: string; simpleMediaItem?: { uploadToken?: string; fileName?: string } }> };
      const album = body.albumId ? stand.albums.get(body.albumId) : undefined;
      if (body.albumId && (!album || !album.appCreated)) return send(res, 404, { error: { code: 404, message: "album not found", status: "NOT_FOUND" } }, bearer);
      const results = (body.newMediaItems ?? []).map((entry) => {
        const token = entry.simpleMediaItem?.uploadToken ?? "";
        const up = uploads.get(token);
        if (!up || stand.failItems) return { uploadToken: token, status: { code: stand.failItems ? 13 : 3, message: "Internal error" } };
        uploads.delete(token);
        if ((entry.description ?? "").length >= 1000) return { uploadToken: token, status: { code: 3, message: "description too long" } };
        const item: GoogleItem = {
          id: `mi_${randomBytes(10).toString("base64url")}`, bytes: up.bytes, description: entry.description ?? "",
          fileName: entry.simpleMediaItem?.fileName ?? "", mimeType: up.mimeType, albumIds: album ? [album.id] : [],
        };
        stand.items.set(item.id, item);
        album?.mediaItemIds.push(item.id);
        return { uploadToken: token, status: { message: "Success" }, mediaItem: { id: item.id, description: item.description, filename: item.fileName, mimeType: item.mimeType } };
      });
      if (stand.batchCreateDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, stand.batchCreateDelayMs));
      return send(res, 200, { newMediaItemResults: results }, bearer);
    }
    let match = /^\/v1\/mediaItems\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const item = stand.items.get(match[1]!);
      if (!item) return send(res, 404, { error: { code: 404, message: "not found", status: "NOT_FOUND" } }, bearer);
      if (method === "GET") return send(res, 200, { id: item.id, description: item.description, filename: item.fileName }, bearer);
      if (method === "PATCH") {
        if (url.searchParams.get("updateMask") !== "description") return send(res, 400, { error: { code: 400, message: "updateMask must be description" } }, bearer);
        const description = String(json().description ?? "");
        if (description.length >= 1000) return send(res, 400, { error: { code: 400, message: "description too long" } }, bearer);
        item.description = description;
        return send(res, 200, { id: item.id, description }, bearer);
      }
    }
    match = /^\/v1\/albums\/([^/:]+):batchAddMediaItems$/.exec(url.pathname);
    if (match && method === "POST") {
      const album = stand.albums.get(match[1]!);
      if (!album || !album.appCreated) return send(res, 404, { error: { code: 404, message: "album not found", status: "NOT_FOUND" } }, bearer);
      const ids = (json().mediaItemIds as string[] | undefined) ?? [];
      for (const id of ids) {
        if (!stand.items.has(id)) return send(res, 400, { error: { code: 400, message: "invalid media item", status: "INVALID_ARGUMENT" } }, bearer);
        if (album.mediaItemIds.includes(id)) return send(res, 409, { error: { code: 409, message: `already in album ${bearer}`, status: "ALREADY_EXISTS" } }, bearer);
      }
      for (const id of ids) { album.mediaItemIds.push(id); stand.items.get(id)!.albumIds.push(album.id); }
      return send(res, 200, {}, bearer);
    }
    match = /^\/v1\/albums\/([^/:]+):share$/.exec(url.pathname);
    if (match && method === "POST") {
      if (stand.shareMode === "refuse") return send(res, 403, { error: { code: 403, message: "PERMISSION_DENIED", status: "PERMISSION_DENIED" } }, bearer);
      return send(res, 200, { shareInfo: { shareableUrl: `https://photos.google.com/share/${randomBytes(8).toString("hex")}` } }, bearer);
    }
    if (url.pathname === "/v1/albums" && method === "GET") {
      return send(res, 200, { albums: [...stand.albums.values()].map((a) => ({ id: a.id, title: a.title })) }, bearer);
    }
    return send(res, 404, { error: { code: 404, message: `Cannot ${method} ${url.pathname} for ${bearer}` } }, bearer);
  });
  const uploads = new Map<string, { bytes: Buffer; mimeType: string }>();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  stand.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return stand;
}
