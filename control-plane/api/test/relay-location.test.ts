import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatLocationText } from "../src/relay/location.js";

describe("formatLocationText", () => {
  test("a bare pin reads as coordinates the companion can act on", () => {
    const text = formatLocationText({ latitude: 48.0794, longitude: 7.3585 });
    assert.match(text, /Shared a location: 48\.07940, 7\.35850\./);
  });

  test("a venue keeps its name and address", () => {
    const text = formatLocationText({ latitude: 48.1, longitude: 7.4, name: "Hotel Colmar", address: "1 Rue X" });
    assert.match(text, /Hotel Colmar, 1 Rue X \(48\.10000, 7\.40000\)/);
  });

  test("a live location says so", () => {
    assert.match(formatLocationText({ latitude: 1, longitude: 2, live: true }), /live location/);
  });
});
