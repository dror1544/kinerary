import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { currentSystemSendPolicy, DEFAULT_REPLY_WINDOW_SECONDS, InboundClock, setSystemSendPolicy, systemSendPolicy } from "../src/system-sends.js";

// Which message services may receive what the system starts (docs/specs/sprint-9/x-system-send-channels.md): the policy's reading (C-1) and the relay's
// refusal of a system-started send to a service that is off, with the answer to a person who just wrote still delivered (C-2, C-4).
describe("the policy (C-1)", () => {
  test("no block: Telegram and the web chat on, WhatsApp off", () => {
    const p = systemSendPolicy(undefined);
    assert.deepEqual([p.allows("telegram"), p.allows("web"), p.allows("whatsapp")], [true, true, false]);
    assert.equal(p.replyWindowMs, DEFAULT_REPLY_WINDOW_SECONDS * 1000);
  });

  test("a block says everything: a service it does not name is off, whatever the default would have been", () => {
    const p = systemSendPolicy({ whatsapp: true });
    assert.deepEqual([p.allows("telegram"), p.allows("web"), p.allows("whatsapp")], [false, false, true]);
    assert.deepEqual(systemSendPolicy({}).services, { telegram: false, web: false, whatsapp: false });
  });

  test("a value that is not exactly true is off; an unknown service is off and counted, never named", () => {
    for (const bad of ["true", 1, "yes", null, {}, [], 0, false]) assert.equal(systemSendPolicy({ telegram: bad }).allows("telegram"), false, JSON.stringify(bad));
    const p = systemSendPolicy({ telegram: true, signal: true, "../x": true });
    assert.equal(p.allows("signal"), false);
    assert.equal(p.unknownNames, 2);
    assert.equal(p.allows(undefined), false);
    assert.equal(p.allows("__proto__"), false);
    assert.equal(systemSendPolicy({ __proto__: { telegram: true } } as never).allows("telegram"), false, "an inherited value is not a value");
  });

  test("the reply window is a whole number of seconds from 60 to a day; anything else is 15 minutes", () => {
    assert.equal(systemSendPolicy(undefined, 120).replyWindowMs, 120_000);
    for (const bad of [59, 86_401, 1.5, "900", null, NaN]) assert.equal(systemSendPolicy(undefined, bad).replyWindowMs, 900_000, String(bad));
  });

  test("the process's policy is the default until it is set", () => {
    setSystemSendPolicy(systemSendPolicy({ telegram: true }));
    assert.equal(currentSystemSendPolicy().allows("web"), false);
    setSystemSendPolicy(systemSendPolicy(undefined));
  });
});

describe("the inbound clock", () => {
  test("a chat is recent for the window after a person wrote, and not before or after", () => {
    let now = 1_000_000;
    const clock = new InboundClock(() => now);
    assert.equal(clock.recent("c1", 900_000), false, "never written: system-started");
    clock.note("c1");
    now += 899_000;
    assert.equal(clock.recent("c1", 900_000), true);
    now += 2_000;
    assert.equal(clock.recent("c1", 900_000), false);
    assert.equal(clock.recent("c2", 900_000), false);
  });

  test("it is bounded: the oldest chat is forgotten first", () => {
    const clock = new InboundClock(() => 5, 3);
    for (const id of ["a", "b", "c", "d"]) clock.note(id);
    assert.equal(clock.recent("a", 1000), false);
    assert.equal(clock.recent("d", 1000), true);
  });
});

// ── relay.system_sends in the architecture profile ──
import { validateArchitectureProfile } from "../src/config.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const example = JSON.parse(await readFile(fileURLToPath(new URL("../../config/architecture.example.json", import.meta.url)), "utf8")) as Record<string, unknown>;

describe("relay.system_sends and relay.reply_window_seconds in the architecture profile", () => {
  const withRelay = (extra: Record<string, unknown>) => validateArchitectureProfile({
    ...example,
    relay: { bind_host: "127.0.0.1", port: 4318, gateway_secret_refs: ["env://RELAY_GATEWAY_SECRET"], telegram_bot_token_secret_ref: "env://TELEGRAM_BOT_TOKEN", ...extra },
  });

  test("absent: nothing to refuse, and the policy read from it is the default", () => {
    const parsed = withRelay({});
    assert.equal(parsed.relay?.system_sends, undefined);
    assert.equal(systemSendPolicy(parsed.relay?.system_sends, parsed.relay?.reply_window_seconds).allows("whatsapp"), false);
  });

  test("present: kept as written, and a malformed entry is off for that service, never a refusal of the whole profile", () => {
    const parsed = withRelay({ system_sends: { telegram: true, web: "yes", whatsapp: false, signal: true }, reply_window_seconds: 300 });
    const policy = systemSendPolicy(parsed.relay?.system_sends, parsed.relay?.reply_window_seconds);
    assert.deepEqual(policy.services, { telegram: true, web: false, whatsapp: false });
    assert.equal(policy.unknownNames, 1);
    assert.equal(policy.replyWindowMs, 300_000);
  });

  test("a reply window outside 60 to 86400 seconds is a refused profile (a typo must not silently change what the system may start)", () => {
    for (const bad of [10, 90_000, 1.5, "900"]) assert.throws(() => withRelay({ reply_window_seconds: bad }), undefined, String(bad));
  });
});
