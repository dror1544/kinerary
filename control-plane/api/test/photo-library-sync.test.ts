/**
 * The Immich adapter's sync operations (#699 S2a, AC-12, AC-13, AC-21 to AC-23): album found-or-created, the upload with the
 * original bytes untouched and a duplicate answer taken as success, the description, the Best-of album and favourite, and the
 * share link with the #508 rules, against a stateful stand-in Immich that records every request.
 *
 * What it proves is as much what is NEVER sent: no DELETE of any kind (P1), no read of an album Kinerary did not make, no
 * share link on a private address. And that every call passes the address guard (a name that resolves private is refused
 * before any request).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { KINERARY_ALBUM_MARK, PhotoLibraryOpError, createImmichAdapter, type PhotoLibraryAdapter } from "../src/photo-library.js";
import { PhotoLibraryGuardError } from "../src/photo-library-guard.js";
import { startImmichStandIn, type ImmichStandIn } from "./photo-library-standin.js";

const KEY = `immich-sync-${randomBytes(16).toString("hex")}`;
let immich: ImmichStandIn;
const guard = { allowedPrivateHosts: ["127.0.0.1"], timeoutMs: 3000 };
const adapterFor = (over: { apiKey?: string; guard?: typeof guard } = {}): PhotoLibraryAdapter =>
  createImmichAdapter({ serverUrl: immich.url, apiKey: over.apiKey ?? KEY, guard: over.guard ?? guard });

// Bytes a re-encoder or a text-mode copy would damage: CR LF pairs, a boundary-looking line, every byte value.
const ORIGINAL = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("\r\n--not-a-boundary\r\n"), Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(2048)]);

before(async () => { immich = await startImmichStandIn(); });
after(async () => { await immich.close(); });
beforeEach(() => { immich.reset(); immich.validKeys.add(KEY); });

const methods = () => new Set(immich.hits.map((hit) => hit.method));

test("ensureAlbum creates an album with Kinerary's mark, then finds that same album by name", async () => {
  const adapter = adapterFor();
  const first = await adapter.ensureAlbum({ name: "Colmar" });
  const second = await adapter.ensureAlbum({ name: "Colmar" });
  assert.equal(first.albumRef, second.albumRef);
  assert.equal(immich.albums.size, 1);
  assert.equal(immich.albums.get(first.albumRef)!.description, KINERARY_ALBUM_MARK);
  assert.equal(immich.hits.filter((h) => h.method === "POST" && h.path === "/api/albums").length, 1, "created once");
});

test("ensureAlbum never uses, nor reads the contents of, an album the person made themselves with the same name", async () => {
  const theirs = immich.seedForeignAlbum("Colmar");
  const mine = await adapterFor().ensureAlbum({ name: "Colmar" });
  assert.notEqual(mine.albumRef, theirs.id, "a new album, not theirs");
  assert.equal(immich.albums.size, 2);
  assert.ok(!immich.hits.some((hit) => hit.path.includes(theirs.id)), "their album was not touched in any way");
});

test("upload sends the original bytes untouched, the stable device identity, and puts the asset in the album", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const result = await adapter.upload({ albumRef, deviceAssetId: "photo-1-abc", filename: "Où est mon café.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: "2026-12-03T10:00:00Z" });
  assert.equal(result.duplicate, false);
  assert.equal(result.ours, true);
  const asset = immich.assets.get(result.assetRef)!;
  assert.ok(asset.bytes.equals(ORIGINAL), "byte for byte (AC-22)");
  assert.equal(asset.deviceAssetId, "photo-1-abc");
  assert.equal(asset.deviceId, "kinerary");
  assert.equal(asset.fileCreatedAt, "2026-12-03T10:00:00.000Z");
  const post = immich.hits.find((h) => h.method === "POST" && h.path === "/api/assets")!;
  assert.equal(post.fields!.fileModifiedAt, "2026-12-03T10:00:00.000Z");
  assert.equal(post.fileType, "image/jpeg");
  assert.match(post.fileName!, /^[\x20-\x7e]+$/, "the file name header is plain ASCII, never raw bytes");
  assert.deepEqual(immich.albums.get(albumRef)!.assetIds, [result.assetRef]);
});

test("upload is idempotent: a second upload of the same photo is a duplicate answer, and is success", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const first = await adapter.upload({ albumRef, deviceAssetId: "photo-2", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  const again = await adapter.upload({ albumRef, deviceAssetId: "photo-2", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  assert.equal(again.assetRef, first.assetRef);
  assert.deepEqual([again.duplicate, again.ours], [true, true]);
  assert.equal(immich.assets.size, 1, "never two copies");
  assert.deepEqual(immich.albums.get(albumRef)!.assetIds, [first.assetRef], "and in the album once");
});

test("upload of bytes the person already had in their library joins the album but is NOT ours, so nothing else is changed on it", async () => {
  const theirs = immich.seedAsset({ bytes: ORIGINAL });
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const result = await adapter.upload({ albumRef, deviceAssetId: "photo-3", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  assert.deepEqual([result.assetRef, result.duplicate, result.ours], [theirs.id, true, false]);
  assert.equal(immich.assets.get(theirs.id)!.description, "their words");
  assert.equal(immich.assets.get(theirs.id)!.deviceId, "their-phone");
});

test("findAsset finds the asset Kinerary uploaded by its device asset id, in the album Kinerary made", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const up = await adapter.upload({ albumRef, deviceAssetId: "photo-4", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  assert.deepEqual(await adapter.findAsset({ albumRef, deviceAssetId: "photo-4" }), { assetRef: up.assetRef });
  assert.equal(await adapter.findAsset({ albumRef, deviceAssetId: "no-such-photo" }), null);
});

test("describe writes the site's text, unchanged, onto the asset", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const up = await adapter.upload({ albumRef, deviceAssetId: "photo-5", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  const text = "Sunset over the old town\nBy Noa · Colmar · 3 December 2026 — שקיעה";
  await adapter.describe({ assetRef: up.assetRef, description: text });
  assert.equal(immich.assets.get(up.assetRef)!.description, text);
  await adapter.describe({ assetRef: up.assetRef, description: "" });
  assert.equal(immich.assets.get(up.assetRef)!.description, "");
});

test("addToBest puts the asset in the Best-of album and marks it a favourite; a key that may not favourite still fills the album and says so", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const { albumRef: best } = await adapter.ensureAlbum({ name: "Best of Alsace" });
  const up = await adapter.upload({ albumRef, deviceAssetId: "photo-6", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  assert.deepEqual(await adapter.addToBest({ assetRef: up.assetRef, albumRef: best }), { favourite: true });
  assert.deepEqual(immich.albums.get(best)!.assetIds, [up.assetRef]);
  assert.equal(immich.assets.get(up.assetRef)!.isFavorite, true);
  assert.deepEqual(await adapter.addToBest({ assetRef: up.assetRef, albumRef: best }), { favourite: true }, "again: already there is fine");

  const second = await adapter.upload({ albumRef, deviceAssetId: "photo-7", filename: "b.jpg", contentType: "image/jpeg", bytes: randomBytes(64), takenAt: null });
  immich.override = (method, path) => (method === "PUT" && path === `/api/assets/${second.assetRef}` ? 403 : undefined);
  assert.deepEqual(await adapter.addToBest({ assetRef: second.assetRef, albumRef: best }), { favourite: false });
  assert.ok(immich.albums.get(best)!.assetIds.includes(second.assetRef));
});

test("shareLink creates the album's link once, with the #508 rules, on the connection's public https address", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const first = await adapter.shareLink({ albumRef, publicUrl: "https://photos.example.test/base" });
  assert.ok(first && first.created);
  const [link] = immich.links;
  assert.deepEqual([link!.type, link!.albumId, link!.allowDownload, link!.showMetadata, link!.allowUpload], ["ALBUM", albumRef, false, false, false]);
  assert.equal(first.url, `https://photos.example.test/base/share/${link!.key}`);
  const again = await adapter.shareLink({ albumRef, publicUrl: "https://photos.example.test/base" });
  assert.deepEqual(again, { url: first.url, created: false });
  assert.equal(immich.links.length, 1, "once");
});

test("shareLink does not reuse a link that allows download, and never builds one on a private or plain-http address", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  immich.links.push({ id: "old", key: "oldkey", type: "ALBUM", albumId: albumRef, allowDownload: true, showMetadata: true, allowUpload: false });
  const made = await adapter.shareLink({ albumRef, publicUrl: "https://photos.example.test" });
  assert.ok(made?.created, "a compliant link is made beside the one that does not follow the rules");
  const before = immich.hits.length;
  // No public address, and the server is on the allow-listed private host: no link is made, and nothing is even asked.
  assert.equal(await adapter.shareLink({ albumRef, publicUrl: null }), null);
  assert.equal(await adapter.shareLink({ albumRef, publicUrl: "http://photos.example.test" }), null);
  assert.equal(immich.hits.length, before, "no call at all");
  // A server that is not https is not a link address either, allow-listed or not.
  const plainServer = createImmichAdapter({ serverUrl: immich.url, apiKey: KEY, guard: { ...guard, allowedPrivateHosts: [] } });
  assert.equal(await plainServer.shareLink({ albumRef, publicUrl: null }), null);
  assert.equal(immich.hits.length, before);
});

test("a 401 or 403 is an 'unauthorized' error carrying a status and none of the library's words; a 500 is library_error", async () => {
  const adapter = adapterFor({ apiKey: "revoked-key-0123456789" });
  const rejected = await adapter.ensureAlbum({ name: "Colmar" }).catch((error: unknown) => error);
  assert.ok(rejected instanceof PhotoLibraryOpError);
  assert.deepEqual([rejected.code, rejected.status], ["unauthorized", 401]);
  assert.ok(!JSON.stringify(rejected).includes("revoked-key") && !rejected.message.includes("revoked-key") && !String(rejected.stack).includes("revoked-key"));
  immich.override = () => 403;
  const forbidden = await adapterFor().ensureAlbum({ name: "Colmar" }).catch((error: unknown) => error);
  assert.deepEqual([(forbidden as PhotoLibraryOpError).code, (forbidden as PhotoLibraryOpError).status], ["unauthorized", 403]);
  immich.override = () => 503;
  const down = await adapterFor().ensureAlbum({ name: "Colmar" }).catch((error: unknown) => error);
  assert.equal((down as PhotoLibraryOpError).code, "library_error");
});

test("every operation goes through the address guard: a name that resolves to a private address is refused before any request", async () => {
  const blocked = createImmichAdapter({ serverUrl: "http://immich.lan.test", apiKey: KEY, guard: { allowedPrivateHosts: [], resolve: async () => [{ address: "10.20.30.40", family: 4 }], timeoutMs: 1000 } });
  const calls: Array<() => Promise<unknown>> = [
    () => blocked.ensureAlbum({ name: "x" }),
    () => blocked.upload({ albumRef: "a", deviceAssetId: "d", filename: "f", contentType: "image/jpeg", bytes: Buffer.alloc(1), takenAt: null }),
    () => blocked.findAsset({ albumRef: "a", deviceAssetId: "d" }),
    () => blocked.describe({ assetRef: "a", description: "x" }),
    () => blocked.addToBest({ assetRef: "a", albumRef: "b" }),
    () => blocked.shareLink({ albumRef: "a", publicUrl: "https://photos.example.test" }),
  ];
  for (const call of calls) {
    const error = await call().catch((e: unknown) => e);
    assert.ok(error instanceof PhotoLibraryGuardError && error.code === "address_not_allowed");
  }
  assert.deepEqual(immich.hits, [], "the stand-in never heard from any of them");
  // And the guard is on every call, not only the first: the same adapter, a name that moves, is refused the second time.
  let answers: Array<{ address: string; family: 4 | 6 }> = [{ address: "127.0.0.1", family: 4 }];
  const moving = createImmichAdapter({ serverUrl: `http://rebind.example.test:${new URL(immich.url).port}`, apiKey: KEY, guard: { allowedPrivateHosts: ["rebind.example.test"], resolve: async () => answers, timeoutMs: 2000 } });
  await moving.ensureAlbum({ name: "ok" });
  answers = [{ address: "169.254.169.254", family: 4 }];
  const refused = await moving.ensureAlbum({ name: "ok" }).catch((e: unknown) => e);
  assert.ok(refused instanceof PhotoLibraryGuardError && refused.code === "address_not_allowed");
});

test("a whole sync of a photo makes no DELETE and no bulk-delete request, and only GET, POST and PUT are ever sent", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ name: "Colmar" });
  const { albumRef: best } = await adapter.ensureAlbum({ name: "Best of Alsace" });
  const up = await adapter.upload({ albumRef, deviceAssetId: "photo-8", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  await adapter.describe({ assetRef: up.assetRef, description: "x" });
  await adapter.addToBest({ assetRef: up.assetRef, albumRef: best });
  await adapter.shareLink({ albumRef, publicUrl: "https://photos.example.test" });
  await adapter.findAsset({ albumRef, deviceAssetId: "photo-8" });
  assert.ok(immich.hits.length > 8);
  assert.ok([...methods()].every((method) => ["GET", "POST", "PUT"].includes(method)), `methods seen: ${[...methods()].join(",")}`);
  assert.ok(!immich.hits.some((h) => /delete|bulk/i.test(h.path)), "no delete-shaped path");
  assert.equal(immich.assets.size, 1);
});
