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
import { KINERARY_ALBUM_MARK, PhotoLibraryOpError, albumMark, createImmichAdapter, type PhotoLibraryAdapter } from "../src/photo-library.js";
import { PhotoLibraryGuardError, guardedFetch, parseLibraryAddress } from "../src/photo-library-guard.js";
import { startImmichStandIn, type ImmichStandIn } from "./photo-library-standin.js";

const TRIP = "trip_abcdef0123456789";
const OTHER_TRIP = "trip_9876543210fedcba";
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
  const first = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  const second = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  assert.equal(first.albumRef, second.albumRef);
  assert.equal(immich.albums.size, 1);
  assert.equal(immich.albums.get(first.albumRef)!.description, albumMark(TRIP));
  assert.equal(albumMark(TRIP), `${KINERARY_ALBUM_MARK} for ${TRIP}`);
  assert.equal(immich.hits.filter((h) => h.method === "POST" && h.path === "/api/albums").length, 1, "created once");
});

test("check: a key that lists what it may do is refused, by name, when it lacks what copying needs; 'all', a full list and an Immich that does not answer are accepted", async () => {
  const adapter = adapterFor();
  const full = ["asset.upload", "album.read", "album.create", "albumAsset.create", "asset.update", "sharedLink.create", "sharedLink.read"];
  immich.keyPermissions.set(KEY, full);
  assert.deepEqual(await adapter.check(), { ok: true });
  // The shape of the real gap found on the first run against a real Immich: no asset.update (the story could never be written).
  immich.keyPermissions.set(KEY, full.filter((name) => name !== "asset.update"));
  assert.deepEqual(await adapter.check(), { ok: false, code: "key_lacks_permission", permission: "asset.update" });
  immich.keyPermissions.set(KEY, ["album.read"]);
  assert.deepEqual(await adapter.check(), { ok: false, code: "key_lacks_permission", permission: "asset.upload" });
  // Share links only add the album link: a key without them is accepted.
  immich.keyPermissions.set(KEY, full.filter((name) => !name.startsWith("sharedLink")));
  assert.deepEqual(await adapter.check(), { ok: true });
  immich.keyPermissions.set(KEY, ["all"]);
  assert.deepEqual(await adapter.check(), { ok: true });
  immich.keyPermissions.delete(KEY); // 404: an Immich that does not answer it is trusted as before
  assert.deepEqual(await adapter.check(), { ok: true });
});

test("ensureAlbum never uses, nor reads the contents of, an album the person made themselves with the same name", async () => {
  const theirs = immich.seedForeignAlbum("Colmar");
  const mine = await adapterFor().ensureAlbum({ tripId: TRIP, name: "Colmar" });
  assert.notEqual(mine.albumRef, theirs.id, "a new album, not theirs");
  assert.equal(immich.albums.size, 2);
  assert.ok(!immich.hits.some((hit) => hit.path.includes(theirs.id)), "their album was not touched in any way");
});

test("F1: two trips of one owner with the same album names get two albums, two share links and no cross-contents", async () => {
  const adapter = adapterFor();
  const a = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  const b = await adapter.ensureAlbum({ tripId: OTHER_TRIP, name: "Colmar" });
  assert.notEqual(a.albumRef, b.albumRef, "one album per trip, whatever the name");
  assert.equal(immich.albums.get(a.albumRef)!.albumName, "Colmar", "the visible name is exactly the site's");
  assert.equal(immich.albums.get(b.albumRef)!.albumName, "Colmar");
  assert.deepEqual([immich.albums.get(a.albumRef)!.description, immich.albums.get(b.albumRef)!.description], [albumMark(TRIP), albumMark(OTHER_TRIP)]);
  assert.equal((await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" })).albumRef, a.albumRef, "each trip finds its own again");
  assert.equal((await adapter.ensureAlbum({ tripId: OTHER_TRIP, name: "Colmar" })).albumRef, b.albumRef);
  const bestA = await adapter.ensureAlbum({ tripId: TRIP, name: "Best of Alsace" });
  const bestB = await adapter.ensureAlbum({ tripId: OTHER_TRIP, name: "Best of Alsace" });
  assert.notEqual(bestA.albumRef, bestB.albumRef, "the Best-of album is per trip too");
  const one = await adapter.upload({ albumRef: a.albumRef, deviceAssetId: `kinerary:${TRIP}:p1`, filename: "a.jpg", contentType: "image/jpeg", bytes: randomBytes(64), takenAt: null });
  const two = await adapter.upload({ albumRef: b.albumRef, deviceAssetId: `kinerary:${OTHER_TRIP}:p1`, filename: "b.jpg", contentType: "image/jpeg", bytes: randomBytes(64), takenAt: null });
  assert.deepEqual(immich.albums.get(a.albumRef)!.assetIds, [one.assetRef]);
  assert.deepEqual(immich.albums.get(b.albumRef)!.assetIds, [two.assetRef]);
  const linkA = await adapter.shareLink({ albumRef: a.albumRef, publicUrl: "https://photos.example.test" });
  const linkB = await adapter.shareLink({ albumRef: b.albumRef, publicUrl: "https://photos.example.test" });
  assert.ok(linkA?.created && linkB?.created, "each trip's album got its own link");
  assert.notEqual(linkA.url, linkB.url);
  assert.deepEqual(immich.links.map((l) => l.albumId).sort(), [a.albumRef, b.albumRef].sort());
});

test("F1: an album with only Kinerary's old bare mark, one marked for another trip, and a person's own of the same name are never used", async () => {
  const bare = immich.seedForeignAlbum("Colmar", KINERARY_ALBUM_MARK);
  const other = immich.seedForeignAlbum("Colmar", albumMark(OTHER_TRIP));
  const theirs = immich.seedForeignAlbum("Colmar", albumMark(TRIP).toUpperCase());
  const mine = await adapterFor().ensureAlbum({ tripId: TRIP, name: "Colmar" });
  assert.ok(![bare.id, other.id, theirs.id].includes(mine.albumRef), "a new album, marked for this trip");
  assert.equal(immich.albums.get(mine.albumRef)!.description, albumMark(TRIP));
  assert.ok(![bare.id, other.id, theirs.id].some((id) => immich.hits.some((hit) => hit.path.includes(id))), "none of them was touched in any way");
});

test("upload sends the original bytes untouched, the stable device identity, and puts the asset in the album", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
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
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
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
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  const result = await adapter.upload({ albumRef, deviceAssetId: "photo-3", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  assert.deepEqual([result.assetRef, result.duplicate, result.ours], [theirs.id, true, false]);
  assert.equal(immich.assets.get(theirs.id)!.description, "their words");
  assert.equal(immich.assets.get(theirs.id)!.deviceId, "their-phone");
});

test("findAsset finds the asset Kinerary uploaded by its device asset id, in the album Kinerary made", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  const up = await adapter.upload({ albumRef, deviceAssetId: "photo-4", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  assert.deepEqual(await adapter.findAsset({ albumRef, deviceAssetId: "photo-4" }), { assetRef: up.assetRef });
  assert.equal(await adapter.findAsset({ albumRef, deviceAssetId: "no-such-photo" }), null);
});

test("describe writes the site's text, unchanged, onto the asset", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  const up = await adapter.upload({ albumRef, deviceAssetId: "photo-5", filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
  const text = "Sunset over the old town\nBy Noa · Colmar · 3 December 2026 — שקיעה";
  await adapter.describe({ assetRef: up.assetRef, description: text });
  assert.equal(immich.assets.get(up.assetRef)!.description, text);
  await adapter.describe({ assetRef: up.assetRef, description: "" });
  assert.equal(immich.assets.get(up.assetRef)!.description, "");
});

test("addToBest puts the asset in the Best-of album and marks it a favourite; a key that may not favourite still fills the album and says so", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  const { albumRef: best } = await adapter.ensureAlbum({ tripId: TRIP, name: "Best of Alsace" });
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
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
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
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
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

test("F5: the share link's address is the connection's public address ONLY: a public https server with no public address gets no link, and nothing is asked", async () => {
  const resolved: string[] = [];
  const publicServer = createImmichAdapter({
    serverUrl: "https://photos.example.test", apiKey: KEY,
    guard: { allowedPrivateHosts: [], resolve: async (host) => { resolved.push(host); return [{ address: "93.184.216.34", family: 4 }]; }, timeoutMs: 1000 },
  });
  assert.equal(await publicServer.shareLink({ albumRef: "alb-1", publicUrl: null }), null);
  assert.deepEqual(resolved, [], "no call was even attempted");
  assert.deepEqual(immich.hits, []);
});

test("F7: a method other than GET, POST or PUT is refused before any lookup or network call, in any spelling", async () => {
  const resolved: string[] = [];
  const url = parseLibraryAddress(immich.url);
  for (const method of ["DELETE", "delete", "Delete", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT", ""]) {
    const error = await guardedFetch(url, { method: method as "GET" }, { allowedPrivateHosts: ["127.0.0.1"], resolve: async (host) => { resolved.push(host); return [{ address: "127.0.0.1", family: 4 }]; } }).catch((e: unknown) => e);
    assert.ok(error instanceof PhotoLibraryGuardError && error.code === "method_not_allowed", `${JSON.stringify(method)} is refused`);
  }
  assert.deepEqual(resolved, [], "refused before the name is looked up");
  assert.deepEqual(immich.hits, [], "the stand-in saw nothing");
  for (const method of ["GET", "POST", "PUT"] as const) {
    assert.equal((await guardedFetch(url, { method, headers: { "x-api-key": KEY } }, guard)).status > 0, true, `${method} still goes through`);
  }
  assert.deepEqual([...methods()].sort(), ["GET", "POST", "PUT"]);
});

test("a 401 or 403 is an 'unauthorized' error carrying a status and none of the library's words; a 500 is library_error", async () => {
  const adapter = adapterFor({ apiKey: "revoked-key-0123456789" });
  const rejected = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" }).catch((error: unknown) => error);
  assert.ok(rejected instanceof PhotoLibraryOpError);
  assert.deepEqual([rejected.code, rejected.status], ["unauthorized", 401]);
  assert.ok(!JSON.stringify(rejected).includes("revoked-key") && !rejected.message.includes("revoked-key") && !String(rejected.stack).includes("revoked-key"));
  immich.override = () => 403;
  const forbidden = await adapterFor().ensureAlbum({ tripId: TRIP, name: "Colmar" }).catch((error: unknown) => error);
  assert.deepEqual([(forbidden as PhotoLibraryOpError).code, (forbidden as PhotoLibraryOpError).status], ["unauthorized", 403]);
  immich.override = () => 503;
  const down = await adapterFor().ensureAlbum({ tripId: TRIP, name: "Colmar" }).catch((error: unknown) => error);
  assert.equal((down as PhotoLibraryOpError).code, "library_error");
});

test("every operation goes through the address guard: a name that resolves to a private address is refused before any request", async () => {
  const blocked = createImmichAdapter({ serverUrl: "http://immich.lan.test", apiKey: KEY, guard: { allowedPrivateHosts: [], resolve: async () => [{ address: "10.20.30.40", family: 4 }], timeoutMs: 1000 } });
  const calls: Array<() => Promise<unknown>> = [
    () => blocked.ensureAlbum({ tripId: TRIP, name: "x" }),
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
  await moving.ensureAlbum({ tripId: TRIP, name: "ok" });
  answers = [{ address: "169.254.169.254", family: 4 }];
  const refused = await moving.ensureAlbum({ tripId: TRIP, name: "ok" }).catch((e: unknown) => e);
  assert.ok(refused instanceof PhotoLibraryGuardError && refused.code === "address_not_allowed");
});

test("a whole sync of a photo makes no DELETE and no bulk-delete request, and only GET, POST and PUT are ever sent", async () => {
  const adapter = adapterFor();
  const { albumRef } = await adapter.ensureAlbum({ tripId: TRIP, name: "Colmar" });
  const { albumRef: best } = await adapter.ensureAlbum({ tripId: TRIP, name: "Best of Alsace" });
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
