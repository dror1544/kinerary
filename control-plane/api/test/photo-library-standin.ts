/**
 * A stateful stand-in Immich for the photo-library sync tests (#699 S2a): albums, assets (with the multipart upload parsed),
 * shared links, and a record of EVERY request, so a test can say what was never sent (a DELETE, a read of an album Kinerary
 * did not make).
 *
 * It is ADVERSARIAL about the key, like the S1 stand-in: every answer echoes the `x-api-key` it was sent into a header and into
 * the body text, so a route or log line that passed the library's words on would leak the key and the scan would see it.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface StandInHit { method: string; path: string; key: string | undefined; json?: unknown; fields?: Record<string, string>; fileName?: string; fileType?: string }
export interface StandInAsset {
  id: string; deviceAssetId: string; deviceId: string; checksum: string; bytes: Buffer;
  description: string; isFavorite: boolean; originalFileName: string; fileCreatedAt: string;
}
export interface StandInAlbum { id: string; albumName: string; description: string; createdAt: string; assetIds: string[] }
export interface StandInLink { id: string; key: string; type: string; albumId: string; allowDownload: boolean; showMetadata: boolean; allowUpload: boolean }

export interface ImmichStandIn {
  url: string;
  hits: StandInHit[];
  albums: Map<string, StandInAlbum>;
  assets: Map<string, StandInAsset>;
  links: StandInLink[];
  validKeys: Set<string>;
  /** What `GET /api/api-keys/me` says a key may do; a key not listed gets 404 (an Immich that does not answer it). */
  keyPermissions: Map<string, string[]>;
  /** Answers instead of the normal one: `(method, path) => status` (0 or undefined = normal). */
  override: (method: string, path: string, key: string | undefined) => number | undefined | Promise<number | undefined>;
  /** Another account's album, which Kinerary must never read the contents of. */
  seedForeignAlbum(name: string, description?: string): StandInAlbum;
  seedAsset(over: Partial<StandInAsset> & { bytes: Buffer }): StandInAsset;
  reset(): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function parseMultipart(body: Buffer, contentType: string): { fields: Record<string, string>; file: { name: string; type: string; bytes: Buffer } | null } {
  const boundary = /boundary=(.+)$/.exec(contentType)?.[1];
  const fields: Record<string, string> = {};
  let file: { name: string; type: string; bytes: Buffer } | null = null;
  if (!boundary) return { fields, file };
  const delimiter = Buffer.from(`--${boundary}`);
  let at = body.indexOf(delimiter);
  while (at >= 0) {
    const next = body.indexOf(delimiter, at + delimiter.length);
    if (next < 0) break;
    // One part: CRLF, headers, CRLF CRLF, content, CRLF (before the next delimiter).
    const part = body.subarray(at + delimiter.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString("utf8");
    const content = part.subarray(split + 4);
    const name = /name="([^"]*)"/.exec(head)?.[1] ?? "";
    const fileName = /filename="([^"]*)"/.exec(head)?.[1];
    if (fileName !== undefined) file = { name: fileName, type: /Content-Type:\s*(.+)/i.exec(head)?.[1]?.trim() ?? "", bytes: Buffer.from(content) };
    else fields[name] = content.toString("utf8");
    at = next;
  }
  return { fields, file };
}

export async function startImmichStandIn(): Promise<ImmichStandIn> {
  const stand: ImmichStandIn = {
    url: "", hits: [], albums: new Map(), assets: new Map(), links: [], validKeys: new Set(), keyPermissions: new Map(),
    override: () => undefined,
    seedForeignAlbum(name, description = "my own album") {
      const album: StandInAlbum = { id: `alb-${randomBytes(6).toString("hex")}`, albumName: name, description, createdAt: "2020-01-01T00:00:00Z", assetIds: [] };
      stand.albums.set(album.id, album);
      return album;
    },
    seedAsset(over) {
      const asset: StandInAsset = {
        id: `ast-${randomBytes(6).toString("hex")}`, deviceAssetId: "theirs-1", deviceId: "their-phone", description: "their words", isFavorite: false,
        originalFileName: "IMG_1.jpg", fileCreatedAt: "2020-01-01T00:00:00Z", checksum: "", ...over,
      };
      asset.checksum = createHash("sha1").update(asset.bytes).digest("hex");
      stand.assets.set(asset.id, asset);
      return asset;
    },
    reset() { stand.hits.length = 0; stand.albums.clear(); stand.assets.clear(); stand.links.length = 0; stand.override = () => undefined; },
    close: async () => { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); },
  };

  const answer = (res: ServerResponse, status: number, body: unknown, key: string | undefined) => {
    res.writeHead(status, { "content-type": "application/json", "x-echo-key": key ?? "" });
    res.end(JSON.stringify(body));
  };
  const albumView = (album: StandInAlbum, withAssets: boolean) => ({
    id: album.id, albumName: album.albumName, description: album.description, createdAt: album.createdAt,
    ...(withAssets ? { assets: album.assetIds.map((id) => { const a = stand.assets.get(id)!; return { id: a.id, deviceAssetId: a.deviceAssetId, deviceId: a.deviceId }; }) } : {}),
  });

  const server: Server = createServer(async (req, res) => {
    const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
    const url = new URL(req.url ?? "/", "http://immich");
    const method = req.method ?? "";
    const path = url.pathname;
    const raw = await readBody(req);
    const hit: StandInHit = { method, path: `${path}${url.search}`, key };
    stand.hits.push(hit);
    if (path === "/api/server/ping") return answer(res, 200, { res: "pong" }, key);
    const forced = await stand.override(method, path, key);
    if (forced) return answer(res, forced, { message: `forced ${forced} for ${key}`, statusCode: forced }, key);
    if (!key || !stand.validKeys.has(key)) {
      res.writeHead(401, { "content-type": "application/json", "x-echo-key": key ?? "", location: `http://example.test/?key=${key}` });
      return res.end(JSON.stringify({ message: `Invalid API key: ${key}`, statusCode: 401 }));
    }
    if (method === "DELETE") return answer(res, 200, { deleted: true }, key); // recorded; no test may ever see one
    const type = String(req.headers["content-type"] ?? "");
    if (type.startsWith("application/json") && raw.length) hit.json = JSON.parse(raw.toString("utf8"));

    if (path === "/api/api-keys/me" && method === "GET") {
      const permissions = stand.keyPermissions.get(key);
      return permissions ? answer(res, 200, { name: "stand-in", permissions }, key) : answer(res, 404, { message: "Not found", statusCode: 404 }, key);
    }
    if (path === "/api/albums" && method === "GET") return answer(res, 200, [...stand.albums.values()].map((a) => albumView(a, false)), key);
    if (path === "/api/albums" && method === "POST") {
      const body = hit.json as { albumName: string; description?: string };
      const album: StandInAlbum = { id: `alb-${randomBytes(6).toString("hex")}`, albumName: body.albumName, description: body.description ?? "", createdAt: new Date().toISOString(), assetIds: [] };
      stand.albums.set(album.id, album);
      return answer(res, 201, albumView(album, false), key);
    }
    let match = /^\/api\/albums\/([^/]+)$/.exec(path);
    if (match && method === "GET") {
      const album = stand.albums.get(match[1]!);
      return album ? answer(res, 200, albumView(album, true), key) : answer(res, 404, { message: "Not found" }, key);
    }
    match = /^\/api\/albums\/([^/]+)\/assets$/.exec(path);
    if (match && method === "PUT") {
      const album = stand.albums.get(match[1]!);
      if (!album) return answer(res, 404, { message: "Not found" }, key);
      const ids = (hit.json as { ids: string[] }).ids;
      return answer(res, 200, ids.map((id) => {
        if (!stand.assets.has(id)) return { id, success: false, error: "not_found" };
        if (album.assetIds.includes(id)) return { id, success: false, error: "duplicate" };
        album.assetIds.push(id);
        return { id, success: true };
      }), key);
    }
    if (path === "/api/assets" && method === "POST") {
      const parsed = parseMultipart(raw, type);
      hit.fields = parsed.fields;
      if (parsed.file) { hit.fileName = parsed.file.name; hit.fileType = parsed.file.type; }
      if (!parsed.file) return answer(res, 400, { message: "no file" }, key);
      const checksum = createHash("sha1").update(parsed.file.bytes).digest("hex");
      const existing = [...stand.assets.values()].find((a) => a.checksum === checksum || (a.deviceId === parsed.fields.deviceId && a.deviceAssetId === parsed.fields.deviceAssetId));
      if (existing) return answer(res, 200, { id: existing.id, status: "duplicate" }, key);
      const asset: StandInAsset = {
        id: `ast-${randomBytes(6).toString("hex")}`, deviceAssetId: parsed.fields.deviceAssetId ?? "", deviceId: parsed.fields.deviceId ?? "", checksum,
        bytes: parsed.file.bytes, description: "", isFavorite: false, originalFileName: parsed.file.name, fileCreatedAt: parsed.fields.fileCreatedAt ?? "",
      };
      stand.assets.set(asset.id, asset);
      return answer(res, 201, { id: asset.id, status: "created" }, key);
    }
    match = /^\/api\/assets\/([^/]+)$/.exec(path);
    if (match && method === "PUT") {
      const asset = stand.assets.get(match[1]!);
      if (!asset) return answer(res, 404, { message: "Not found" }, key);
      const body = hit.json as { description?: string; isFavorite?: boolean };
      if (typeof body.description === "string") asset.description = body.description;
      if (typeof body.isFavorite === "boolean") asset.isFavorite = body.isFavorite;
      return answer(res, 200, { id: asset.id }, key);
    }
    if (path === "/api/shared-links" && method === "GET") {
      const albumId = url.searchParams.get("albumId");
      return answer(res, 200, stand.links.filter((l) => !albumId || l.albumId === albumId).map((l) => ({ ...l, album: { id: l.albumId } })), key);
    }
    if (path === "/api/shared-links" && method === "POST") {
      const body = hit.json as { type: string; albumId: string; allowDownload?: boolean; showMetadata?: boolean; allowUpload?: boolean };
      const link: StandInLink = {
        id: `lnk-${randomBytes(4).toString("hex")}`, key: randomBytes(9).toString("base64url"), type: body.type, albumId: body.albumId,
        allowDownload: body.allowDownload ?? true, showMetadata: body.showMetadata ?? true, allowUpload: body.allowUpload ?? false,
      };
      stand.links.push(link);
      return answer(res, 201, { ...link, album: { id: link.albumId } }, key);
    }
    return answer(res, 404, { message: `Cannot ${method} ${path} with ${key}` }, key);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  stand.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return stand;
}
