/**
 * Owner dashboard F6, provider status: the pure parts (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 4 and 9).
 * No database. Test credentials are built at run time: a source literal that looks like a key is refused by the commit hook's secret scan.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { backupRateOf, readOpenRouterCredit, shownProviderId, startProviderCheckLoop, utcDayOf, utcDayStart } from "../src/owner-provider-status.js";

const VALUE = ["sk", "or", "v1", "PURE", "0123456789abcdef"].join("-");
const answer = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("F6 provider status: credit left (F6-4)", () => {
  test("OpenRouter's key endpoint: only limit_remaining is read, as a number; the request is the documented one", async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const spy = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response(JSON.stringify({ data: { label: "do-not-keep-this", limit: 20, limit_remaining: 12.4, usage: 7.6 } }), { status: 200 });
    }) as typeof fetch;
    assert.equal(await readOpenRouterCredit(VALUE, spy), 12.4);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, "https://openrouter.ai/api/v1/key");
    assert.equal(seen[0]!.init?.method, "GET");
    assert.equal(seen[0]!.init?.redirect, "error", "a redirect is never followed with the key in the header");
    assert.ok(seen[0]!.init?.signal, "a timeout is set");
  });

  test("an unlimited key, an error status, a redirect error, a timeout, a non-JSON body, a negative or absurd number and a string are all null", async () => {
    assert.equal(await readOpenRouterCredit(VALUE, answer(200, { data: { limit_remaining: null } })), null);
    assert.equal(await readOpenRouterCredit(VALUE, answer(200, { data: {} })), null);
    assert.equal(await readOpenRouterCredit(VALUE, answer(401, { data: { limit_remaining: 5 } })), null);
    assert.equal(await readOpenRouterCredit(VALUE, answer(200, "<html>not json</html>")), null);
    assert.equal(await readOpenRouterCredit(VALUE, answer(200, { data: { limit_remaining: -1 } })), null);
    assert.equal(await readOpenRouterCredit(VALUE, answer(200, { data: { limit_remaining: 1e12 } })), null);
    assert.equal(await readOpenRouterCredit(VALUE, answer(200, { data: { limit_remaining: "12.4" } })), null);
    assert.equal(await readOpenRouterCredit(VALUE, (async () => { throw new TypeError("redirect mode is set to error"); }) as unknown as typeof fetch), null);
    assert.equal(await readOpenRouterCredit(VALUE, answer(200, `{"data":{"limit_remaining":1,"pad":"${"x".repeat(70_000)}"}}`)), null, "an oversized answer is not parsed");
  });
});

describe("F6 provider status: names, rates, days", () => {
  test("the ledger names a runner and the page a credential; one table says how they meet, and what it does not know stays under its own name", () => {
    assert.equal(shownProviderId("claude"), "anthropic");
    assert.equal(shownProviderId("codex"), "codex_cli");
    assert.equal(shownProviderId("openrouter"), "openrouter");
    assert.equal(shownProviderId("hermes"), "hermes");
  });

  test("a backup rate is four places, and null with no calls", () => {
    assert.equal(backupRateOf(9, 412), 0.0218);
    assert.equal(backupRateOf(0, 5), 0);
    assert.equal(backupRateOf(0, 0), null);
  });

  test("the day is the UTC day, whatever the zone of the machine", () => {
    assert.equal(utcDayOf(Date.parse("2026-12-26T23:59:59.999Z")), "2026-12-26");
    assert.equal(utcDayOf(Date.parse("2026-12-27T00:00:00.000Z")), "2026-12-27");
    assert.equal(new Date(utcDayStart(Date.parse("2026-12-26T10:00:00Z"))).toISOString(), "2026-12-26T00:00:00.000Z");
  });
});

describe("F6 provider status: the daily check is off unless the switch is exactly 1 (AC-F6-3)", () => {
  const explode = new Proxy({}, { get() { throw new Error("touched"); } }) as never;
  for (const env of [{}, { OWNER_PROVIDER_CHECKS_ENABLED: "" }, { OWNER_PROVIDER_CHECKS_ENABLED: "0" }, { OWNER_PROVIDER_CHECKS_ENABLED: "true" }, { OWNER_PROVIDER_CHECKS_ENABLED: " 1" }]) {
    test(`env ${JSON.stringify(env)} starts nothing and touches neither the database nor the credentials`, () => {
      assert.equal(startProviderCheckLoop({ env, db: explode, credentials: explode, now: Date.now }), null);
    });
  }
});
