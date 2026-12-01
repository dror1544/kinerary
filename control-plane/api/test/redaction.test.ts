import assert from "node:assert/strict";
import { test } from "node:test";
import { structuredLog } from "../src/redaction.js";

test("structured logs recursively redact credentials and messaging identities", () => {
  const line = structuredLog("info", "adapter.call", {
    authorization: "Bearer secret-value",
    nested: { telegram_id: 123456, ok: "visible" },
    message: "PVEAPIToken=operator=secret",
  });
  assert.doesNotMatch(line, /secret-value|123456|operator=secret/);
  assert.match(line, /visible/);
});

test("structured logs redact connection-string userinfo", () => {
  const line = structuredLog("error", "database.connect_failed", {
    detail: "could not connect to postgresql://kinerary:SUPERSECRET@db.internal:5432/kinerary",
  });
  assert.doesNotMatch(line, /SUPERSECRET/);
  assert.match(line, /postgresql:\/\/\[REDACTED\]@db\.internal/);
});

test("caller fields cannot forge the level or event of a line", () => {
  const line = structuredLog("error", "adapter.failed", {
    level: "info",
    event: "adapter.succeeded",
    detail: "visible",
  });
  assert.deepEqual(JSON.parse(line), {
    level: "error",
    event: "adapter.failed",
    detail: "visible",
  });
});

test("structured logs redact keys regardless of case style", () => {
  const line = structuredLog("info", "adapter.call", {
    accessToken: "ghp_RAWSECRET123",
    userCredential: "RAWVALUE",
    passphrase: "RAWVALUE2",
    keep: "visible",
  });
  assert.doesNotMatch(line, /RAWSECRET123|RAWVALUE/);
  assert.match(line, /visible/);
});

test("the Google Photos OAuth `code` and `state` are redacted in free text: form body, query string, JSON-ish text and a pasted URL", () => {
  const code = "4/0AVeryRealLookingCode_-123";
  const state = "S".repeat(43);
  const texts = [
    `grant_type=authorization_code&code=${code}&redirect_uri=https%3A%2F%2Fx.test%2Fcb&code_verifier=VERIFIER`,
    `GET /v1/photo-connections/google/callback?code=${code}&state=${state} failed`,
    `request failed: {"code":"${code}","state":"${state}"}`,
    `request failed: {'code': '${code}', 'state': '${state}'}`,
    `could not open https://portal.example.test/cb?state=${state}&code=${code}#frag`,
    `Code=${code}; STATE=${state}`,
  ];
  for (const text of texts) {
    const line = structuredLog("error", "photo_library.failed", { detail: text });
    assert.doesNotMatch(line, /VeryRealLooking|S{43}/, text);
    assert.match(line, /\[REDACTED\]/, text);
  }
});

test("redacting `code` and `state` in text does not blank look-alikes: safe_error_code, lifecycle_state, a bare word, other `...code=` names", () => {
  const line = structuredLog("warn", "photo_library.google_exchange_failed", {
    safe_error_code: "client_rejected", lifecycle_state: "ready_private",
    detail: "the zipcode=12345 and the lifecycle_state=draft and statecode=7 were fine; error code and state of mind", reason: "unknown_or_spent",
  });
  const parsed = JSON.parse(line) as Record<string, string>;
  assert.equal(parsed.safe_error_code, "client_rejected");
  assert.equal(parsed.lifecycle_state, "ready_private");
  assert.equal(parsed.reason, "unknown_or_spent");
  assert.match(parsed.detail!, /zipcode=12345 and the lifecycle_state=draft and statecode=7/);
  assert.match(parsed.detail!, /error code and state of mind/);
});
