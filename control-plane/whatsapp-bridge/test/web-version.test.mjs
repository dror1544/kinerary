import test from "node:test";
import assert from "node:assert/strict";
import { resolveWebVersion, parseClientRevision } from "../src/web-version.js";

const fetchOf = (body, { ok = true, status = 200 } = {}) => async () => ({ ok, status, text: async () => body });

test("the library's own answer is used when it succeeded", async () => {
  const lib = { fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 11], isLatest: true }) };
  const out = await resolveWebVersion(lib, { fetchImpl: async () => { throw new Error("must not be called"); } });
  assert.deepEqual(out, { version: [2, 3000, 11] });
});

test("when the library's lookup failed (its file moved, answer carries an error) the web client's own revision is used", async () => {
  const lib = { fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1035194821], isLatest: false, error: { message: "404" } }) };
  const out = await resolveWebVersion(lib, { fetchImpl: fetchOf('x "client_revision":1057597896,"y"') });
  assert.deepEqual(out, { version: [2, 3000, 1057597896] });
});

test("a library lookup that throws falls back the same way", async () => {
  const lib = { fetchLatestBaileysVersion: async () => { throw new Error("offline"); } };
  const out = await resolveWebVersion(lib, { fetchImpl: fetchOf('"client_revision":1057597896') });
  assert.deepEqual(out.version, [2, 3000, 1057597896]);
});

test("with no usable answer anywhere it throws, so the caller logs version_fetch_failed and goes on without a version", async () => {
  const lib = { fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1], isLatest: false, error: {} }) };
  await assert.rejects(resolveWebVersion(lib, { fetchImpl: fetchOf("no revision here") }), /version/);
  await assert.rejects(resolveWebVersion(lib, { fetchImpl: fetchOf("", { ok: false, status: 503 }) }), /version/);
  await assert.rejects(resolveWebVersion(lib, { fetchImpl: async () => { throw new Error("net"); } }), /version/);
});

test("only a plausible revision is accepted: digits, sane size, never a pattern from page text", () => {
  assert.equal(parseClientRevision('"client_revision":1057597896'), 1057597896);
  assert.equal(parseClientRevision('client_revision\\":1057597896'), 1057597896);
  assert.equal(parseClientRevision('"client_revision":12'), null);
  assert.equal(parseClientRevision('"client_revision":99999999999999999999'), null);
  assert.equal(parseClientRevision('"client_revision":"abc"'), null);
  assert.equal(parseClientRevision(""), null);
});

test("the request goes to the WhatsApp web host only, with a timeout", async () => {
  let seen;
  const lib = { fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1], isLatest: false, error: {} }) };
  await resolveWebVersion(lib, { fetchImpl: async (url, init) => { seen = { url, hasSignal: !!init?.signal }; return { ok: true, status: 200, text: async () => '"client_revision":1057597896' }; } });
  assert.equal(seen.url, "https://web.whatsapp.com/sw.js");
  assert.equal(seen.hasSignal, true);
});
