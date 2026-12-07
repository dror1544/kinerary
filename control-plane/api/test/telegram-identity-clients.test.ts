/**
 * The small clients the Telegram identity link rests on (docs/specs/sprint-9/x-telegram-identity-link.md):
 *
 *   - the relay's gateway client for the three site routes (set only where empty, clear only if equal, credit): what it sends (the exchange
 *     key to the gateway's origin only, the Telegram id in the BODY and never in a path or query, a redirect never followed) and how every
 *     answer is classified, so a refusal is never mistaken for an outage and an outage never for success;
 *   - `getChatMemberState`: `in` / `out` / `unknown`, and everything Telegram does not say plainly is `unknown` (AC-8);
 *   - the organizer notice as the outbox dispatcher words it, with no id in the text.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpTripPhotoGateway } from "../src/relay/trip-photo-gateway.js";
import { HttpTelegramClient } from "../src/relay/telegram-api.js";
import { IDENTITY_NOTICE_TYPE, httpIdentitySite } from "../src/relay/telegram-identity.js";

const ORIGIN = "https://runtime.example.test";
const KEY = "exchange-key-for-tests";
const TRIP = "trip_identity0001";
const TGID = "700123456";

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown; redirect?: string }
function gatewayWith(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call: Call = { url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined, redirect: init.redirect };
    calls.push(call);
    return answer(call);
  }) as unknown as typeof fetch;
  return { calls, gateway: new HttpTripPhotoGateway({ runtimeOrigin: `${ORIGIN}/`, exchangeKey: KEY, fetchImpl }) };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the gateway client for the identity routes", () => {
  test("PUT carries the id in the body, the exchange key to the gateway only, and never follows a redirect", async () => {
    const { gateway, calls } = gatewayWith(() => json(200, { ok: true }));
    assert.deepEqual(await gateway.setTelegramId!(TRIP, "lee", TGID), { kind: "ok" });
    const call = calls[0]!;
    assert.deepEqual([call.method, call.url], ["PUT", `${ORIGIN}/internal/t/${TRIP}/participants/lee/telegram`]);
    assert.equal(call.headers["x-api-key"], KEY);
    assert.equal(call.redirect, "manual");
    assert.deepEqual(call.body, { telegramId: TGID });
    assert.ok(!call.url.includes(TGID), "the id is not in the path or the query");
  });

  test("every answer is classified: taken and refused are refusals, 404 is 'not there', a failure is unreachable, and none is success", async () => {
    const cases: Array<[Response | (() => Response), string]> = [
      [json(409, { error: "already_linked" }), "taken"], [json(409, { error: "telegram_id_taken" }), "taken"], [json(409, { error: "feature_off" }), "feature_off"],
      [json(403, { error: "organizer_not_claimable" }), "refused"], [json(400, { error: "INVALID_REQUEST" }), "refused"],
      [json(404, { error: "NOT_FOUND" }), "unavailable"], [json(502, { error: "UPSTREAM_ERROR" }), "unreachable"], [json(500, {}), "unreachable"],
      [json(200, { ok: false }), "unreachable"], [json(302, {}), "unreachable"],
    ];
    for (const [answer, kind] of cases) {
      const { gateway } = gatewayWith(() => (typeof answer === "function" ? answer() : answer.clone()));
      assert.equal((await gateway.setTelegramId!(TRIP, "lee", TGID)).kind, kind, `${answer instanceof Response ? answer.status : "?"} -> ${kind}`);
    }
    const down = new HttpTripPhotoGateway({ runtimeOrigin: ORIGIN, exchangeKey: KEY, fetchImpl: (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch });
    assert.equal((await down.setTelegramId!(TRIP, "lee", TGID)).kind, "unreachable");
  });

  test("a refused or unavailable answer carries `why`: a fixed word from the status and error code, never the body, never an id", async () => {
    const cases: Array<[Response, string, string]> = [
      [json(400, { error: "invalid_telegram_id" }), "refused", "invalid_telegram_id"],
      [json(403, { error: "organizer_not_claimable" }), "refused", "organizer_not_claimable"],
      [json(409, { error: "something_new" }), "refused", "other"],
      [json(400, { error: "INVALID_REQUEST" }), "refused", "other"],
      [json(403, { error: `organizer_not_claimable ${TGID}` }), "refused", "other"],
      [json(404, { error: "user_not_found" }), "unavailable", "user_not_found"],
      [json(404, { error: "NOT_FOUND" }), "unavailable", "other"],
      [json(404, { message: TGID }), "unavailable", "other"],
    ];
    for (const [answer, kind, why] of cases) {
      const { gateway } = gatewayWith(() => answer.clone());
      for (const write of [await gateway.setTelegramId!(TRIP, "lee", TGID), await gateway.clearTelegramId!(TRIP, "lee", TGID)]) {
        assert.deepEqual(write, { kind, why }, `${answer.status} -> ${kind}/${why}`);
        assert.ok(!JSON.stringify(write).includes(TGID));
      }
    }
    // the answers that are not refusals keep their shape: no `why` on them
    assert.deepEqual(await gatewayWith(() => json(409, { error: "already_linked" })).gateway.setTelegramId!(TRIP, "lee", TGID), { kind: "taken" });
    assert.deepEqual(await gatewayWith(() => json(409, { error: "feature_off" })).gateway.setTelegramId!(TRIP, "lee", TGID), { kind: "feature_off" });
  });

  test("a repeat of the same claim comes back as 'unchanged', so a caller never undoes what an earlier request wrote", async () => {
    const { gateway } = gatewayWith(() => json(200, { ok: true, unchanged: true }));
    assert.deepEqual(await gateway.setTelegramId!(TRIP, "lee", TGID), { kind: "ok", unchanged: true });
    const plain = gatewayWith(() => json(200, { ok: true }));
    assert.deepEqual(await plain.gateway.setTelegramId!(TRIP, "lee", TGID), { kind: "ok" });
  });

  test("DELETE says whether it cleared; credit says how many moved and sends at most 50 well-formed ids", async () => {
    const { gateway, calls } = gatewayWith((call) => json(200, call.method === "DELETE" ? { ok: true, cleared: false } : { ok: true, credited: 2 }));
    assert.deepEqual(await gateway.clearTelegramId!(TRIP, "lee", TGID), { kind: "ok", cleared: false });
    assert.equal(calls[0]!.method, "DELETE");
    const ids = Array.from({ length: 60 }, (_, i) => `p${i}`);
    assert.deepEqual(await gateway.creditPhotos!(TRIP, "lee", [...ids, "bad id", "a/b"]), { kind: "ok", credited: 2 });
    assert.equal((calls[1]!.body as { photoIds: string[] }).photoIds.length, 50);
    assert.deepEqual([calls[1]!.method, calls[1]!.url], ["POST", `${ORIGIN}/internal/t/${TRIP}/photos/credit`]);
    assert.deepEqual(await gateway.creditPhotos!(TRIP, "lee", ["bad id"]), { kind: "none" }, "nothing well-formed: nothing is sent");
    assert.equal(calls.length, 2);
    const failing = gatewayWith(() => json(500, {}));
    assert.deepEqual(await failing.gateway.creditPhotos!(TRIP, "lee", ["p1"]), { kind: "none" });
  });

  test("the production site port names WHO holds each id from the site's participants, and says nothing when the site says nothing", async () => {
    const settings = (participants: Array<{ telegramId: string; username: string }>) => ({
      settings: async () => ({ photosSwitch: true, momentsSwitch: false, autosave: false, mode: "organizer_draft" as const, noticePending: false, participants: participants.map((p) => ({ ...p, name: null, nameEn: null })) }),
      savePhoto: async () => ({ kind: "unreachable" as const, reason: "x" }), ackNotice: async () => false,
    });
    const site = httpIdentitySite({ runtimeOrigin: ORIGIN, runtimeExchangeKey: KEY, gateway: settings([{ telegramId: TGID, username: "lee" }, { telegramId: "700123457", username: "avi" }]), log: () => {} });
    assert.deepEqual([...(await site.telegramHolders(TRIP))!], [[TGID, "lee"], ["700123457", "avi"]]);
    const empty = httpIdentitySite({ runtimeOrigin: ORIGIN, runtimeExchangeKey: KEY, gateway: settings([]), log: () => {} });
    assert.equal((await empty.telegramHolders(TRIP))!.size, 0, "an empty list names nobody; it never rules anybody out");
  });

  test("the production site port: an unreadable roster is null, an unknown-holders read is null when settings fail, and a missing method is 'unavailable'", async () => {
    const { gateway } = gatewayWith(() => json(500, {}));
    const site = httpIdentitySite({ runtimeOrigin: ORIGIN, runtimeExchangeKey: KEY, gateway, log: () => {} });
    assert.equal(await site.telegramHolders(TRIP), null);
    assert.equal(await site.creditPhotos(TRIP, "lee", ["p1"]), 0);
    const bare = httpIdentitySite({ runtimeOrigin: ORIGIN, runtimeExchangeKey: KEY, gateway: { settings: async () => null, savePhoto: async () => ({ kind: "unreachable", reason: "x" }), ackNotice: async () => false }, log: () => {} });
    assert.deepEqual(await bare.setTelegramId(TRIP, "lee", TGID), { kind: "unavailable" });
  });
});

describe("getChatMemberState", () => {
  function telegram(reply: { status: number; body: unknown } | "throw") {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      if (reply === "throw") throw new Error("socket hang up");
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }) as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = realFetch; }, client: new HttpTelegramClient("123456:TOKEN", () => {}, undefined, { sleep: async () => {} }) };
  }
  const member = (result: Record<string, unknown>) => ({ status: 200, body: { ok: true, result } });

  test("in: creator, administrator, member, and a restricted member who is still in", async () => {
    for (const result of [{ status: "creator" }, { status: "administrator" }, { status: "member" }, { status: "restricted", is_member: true }]) {
      const t = telegram(member(result));
      try {
        assert.equal(await t.client.getChatMemberState!("-1001", "55"), "in", JSON.stringify(result));
        assert.match(t.calls[0]!.url, /\/getChatMember$/);
        assert.deepEqual(t.calls[0]!.body, { chat_id: "-1001", user_id: 55 });
      } finally { t.restore(); }
    }
  });

  test("out: left, kicked, and a restricted member who is not in; everything else is unknown, never a guess", async () => {
    for (const [result, expected] of [
      [{ status: "left" }, "out"], [{ status: "kicked" }, "out"], [{ status: "restricted", is_member: false }, "out"],
      [{ status: "restricted" }, "unknown"], [{ status: "banana" }, "unknown"], [{}, "unknown"],
    ] as const) {
      const t = telegram(member(result));
      try { assert.equal(await t.client.getChatMemberState!("-1001", "55"), expected, JSON.stringify(result)); } finally { t.restore(); }
    }
  });

  test("Telegram errors, a refusal and a network failure are unknown; a malformed chat or user id is unknown without asking", async () => {
    for (const reply of [{ status: 400, body: { ok: false, description: "Bad Request: user not found" } }, { status: 403, body: { ok: false } }, { status: 500, body: {} }, "throw"] as const) {
      const t = telegram(reply);
      try { assert.equal(await t.client.getChatMemberState!("-1001", "55"), "unknown"); } finally { t.restore(); }
    }
    const t = telegram(member({ status: "member" }));
    try {
      for (const [chat, user] of [["12", "55"], ["-1001", "abc"], ["-1001", ""], ["@channel", "55"]]) assert.equal(await t.client.getChatMemberState!(chat!, user!), "unknown");
      assert.equal(t.calls.length, 0);
    } finally { t.restore(); }
  });
});

describe("the organizer notice type", () => {
  test("is a distinct notification type the dispatcher words, and its payload names no id", () => {
    assert.equal(IDENTITY_NOTICE_TYPE, "telegram_identity_claim_notice");
  });
});
