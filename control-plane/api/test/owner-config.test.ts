/** The `owner` profile block: absent is off, valid is read, invalid is SET ASIDE (owner surface off, control plane up), never a refusal. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ownerPortalSettings, validateArchitectureProfile } from "../src/config.js";

const base = {
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
};
const lines: string[] = [];
const log = (line: string) => { lines.push(line); };

test("no owner block: the surface is off and nothing is logged", () => {
  const profile = validateArchitectureProfile(base);
  assert.equal(ownerPortalSettings(profile, log), undefined);
  assert.deepEqual(lines, []);
});

test("a valid block is normalised to an origin; the host, cookie security and session length come from it", () => {
  const profile = validateArchitectureProfile({ ...base, owner: { origin: "https://Owner.Example.test/" } });
  assert.deepEqual(ownerPortalSettings(profile, log), { origin: "https://owner.example.test", host: "owner.example.test", secureCookies: true, sessionTtlSeconds: 7200 });
  const local = validateArchitectureProfile({ ...base, owner: { origin: "http://localhost:5173", session_ttl_seconds: 900 } });
  assert.deepEqual(ownerPortalSettings(local, log), { origin: "http://localhost:5173", host: "localhost:5173", secureCookies: false, sessionTtlSeconds: 900 });
});

test("an invalid block turns the owner surface off and leaves the profile loading, logging the field and a fixed rule, never the value", () => {
  const secretish = "https://user:pa55w0rd-leak@owner.example.test/path";
  for (const owner of [
    { origin: secretish }, { origin: "http://owner.example.test" }, { origin: "not a url" }, { origin: "https://owner.example.test", extra: 1 },
    { origin: "https://owner.example.test", session_ttl_seconds: 5 }, { origin: "https://owner.example.test", session_ttl_seconds: 10_000_000 }, "string", {},
  ]) {
    lines.length = 0;
    const profile = validateArchitectureProfile({ ...base, owner });
    assert.equal(profile.owner, undefined);
    assert.equal(ownerPortalSettings(profile, log), undefined);
    assert.equal(lines.length, 1, JSON.stringify(owner));
    assert.match(lines[0]!, /"event":"owner.disabled"/);
    assert.doesNotMatch(lines[0]!, /pa55w0rd|user:|example\.test\/path/);
  }
});

test("an owner origin equal to the organizer portal's is refused (off, one line): the two surfaces need different hosts", async () => {
  const web = JSON.parse(await readFile(new URL("../../config/architecture.web.example.json", import.meta.url), "utf8"));
  const publicOrigin = new URL(web.web.public_origin).origin;
  lines.length = 0;
  const same = validateArchitectureProfile({ ...web, owner: { origin: publicOrigin } });
  assert.equal(ownerPortalSettings(same, log), undefined);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /owner\.disabled/);
  assert.match(lines[0]!, /same origin as web\.public_origin/);
  lines.length = 0;
  const other = validateArchitectureProfile({ ...web, owner: { origin: "https://owner.example.test" } });
  assert.equal(ownerPortalSettings(other, log)?.host, "owner.example.test");
  assert.deepEqual(lines, []);
});

test("a profile that spells owner_invalid itself is refused: it is the loader's marker, not a key", () => {
  assert.throws(() => validateArchitectureProfile({ ...base, owner_invalid: { field: "owner.origin", reason: "x" } }));
});
