/**
 * The web room's "Bot behavior" value (docs/specs/sprint-9/x-web-group-chat.md, D11), the relay's copy of the one rule the site and the
 * browser apply as well: absent is `default` (existing trips are unchanged), a known value is itself, and a value that is present and not
 * known is `quiet` (CLAUDE.md: an unrecognised value resolves to the most restrictive option). No database: the loop's behaviour per
 * mode is pinned in web-chat-relay.test.ts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BOT_BEHAVIORS, resolveBotBehavior } from "../src/relay/web/behavior.js";

describe("resolveBotBehavior", () => {
  test("absent (undefined or null) is default: a site from before the setting, a trip nobody has set", () => {
    assert.equal(resolveBotBehavior(undefined), "default");
    assert.equal(resolveBotBehavior(null), "default");
  });

  test("each known value is itself", () => {
    assert.deepEqual([...BOT_BEHAVIORS], ["default", "judge", "quiet"]);
    for (const value of BOT_BEHAVIORS) assert.equal(resolveBotBehavior(value), value);
  });

  test("anything else that IS present is quiet, the most restrictive: never default, never judge", () => {
    for (const value of ["", " ", "Judge", "JUDGE", "default ", "loud", "judge,quiet", "0", 0, 1, false, true, {}, [], ["judge"], "__proto__"]) {
      assert.equal(resolveBotBehavior(value), "quiet", JSON.stringify(value));
    }
  });
});
