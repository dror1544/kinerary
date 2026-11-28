/**
 * #699 L5: the group's once-only photo notice says where the photos also go (docs/specs/sprint-9/699-user-photo-library.md).
 * Pure text; no gateway, no database.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { autosaveNoticeWithLibrary, photoText } from "../src/relay/photo-copy.js";

describe("the notice with a photo library", () => {
  test("names the owner's library, in English and in Hebrew, and still says an organizer can turn it off", () => {
    assert.equal(
      autosaveNoticeWithLibrary("Dror", "en"),
      "I save photos posted here to the trip album, and they are also copied to Dror's photo library. An organizer can turn this off in the trip settings.",
    );
    const he = autosaveNoticeWithLibrary("דרור", "he");
    assert.match(he, /ספריית התמונות של דרור/);
    assert.match(he, /מארגן יכול לכבות את זה בהגדרות הטיול\.$/);
    assert.doesNotMatch(he, /[a-z]/i, "Hebrew copy carries no English words");
  });

  test("with no owner name (no library, or sync off) it is exactly today's notice, never a claim it cannot back", () => {
    for (const name of [undefined, null, "", "   ", "\u0000\u0007\n"]) {
      assert.equal(autosaveNoticeWithLibrary(name, "en"), photoText("autosaveNotice", "en"), JSON.stringify(name));
      assert.equal(autosaveNoticeWithLibrary(name, "he"), photoText("autosaveNotice", "he"), JSON.stringify(name));
    }
  });

  test("the name is one short line: control and direction characters go, long names are cut", () => {
    const messy = autosaveNoticeWithLibrary("Dr\u0000or\n‮Evil", "en");
    assert.doesNotMatch(messy, /[\u0000-\u001f‮]/);
    assert.match(messy, /Dr or Evil's photo library/);
    const long = autosaveNoticeWithLibrary("x".repeat(500), "en");
    assert.ok(long.length < 220, `${long.length}`);
  });
});
