import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { flightProviderSettings } from "../src/flight-provider-config.js";

// What the API reads from its environment for the shared flight service: one key and one budget per provider, an order, defaults, no surprises.
describe("flight provider settings", () => {
  test("nothing set: no provider is started, and every provider is listed as having no key", () => {
    const s = flightProviderSettings({});
    assert.deepEqual(s.providers, []);
    assert.deepEqual(s.order, ["aerodatabox", "aviationstack"]);
    assert.deepEqual(s.summary.map((p) => [p.id, p.configured, p.available, p.insecureBase]), [["aerodatabox", false, true, false], ["aviationstack", false, true, false]]);
  });

  test("an AeroDataBox key starts it with its own defaults; the older FLIGHT_PROVIDER_* names still mean it", () => {
    const s = flightProviderSettings({ AERODATABOX_API_KEY: "k", AERODATABOX_API_BASE_URL: "https://aerodatabox.p.rapidapi.com", AERODATABOX_AUTH_HEADER: "X-RapidAPI-Key" });
    assert.equal(s.providers.length, 1);
    assert.deepEqual([s.providers[0]!.monthlyCalls, s.providers[0]!.tripCalls, s.providers[0]!.baseUrl, s.providers[0]!.authHeader], [180, 45, "https://aerodatabox.p.rapidapi.com", "X-RapidAPI-Key"]);
    const old = flightProviderSettings({ AERODATABOX_API_KEY: "k", FLIGHT_PROVIDER_MONTHLY_CALLS: "100", FLIGHT_PROVIDER_TRIP_CALLS: "10" });
    assert.deepEqual([old.providers[0]!.monthlyCalls, old.providers[0]!.tripCalls], [100, 10]);
    const own = flightProviderSettings({ AERODATABOX_API_KEY: "k", FLIGHT_PROVIDER_MONTHLY_CALLS: "100", AERODATABOX_MONTHLY_CALLS: "50" });
    assert.equal(own.providers[0]!.monthlyCalls, 50, "the provider's own name wins");
  });

  test("a number that is not a positive whole number is the default", () => {
    for (const bad of ["0", "-3", "1.5", "abc", "", " "]) {
      const s = flightProviderSettings({ AERODATABOX_API_KEY: "k", AERODATABOX_MONTHLY_CALLS: bad, AERODATABOX_TRIP_CALLS: bad });
      assert.deepEqual([s.providers[0]!.monthlyCalls, s.providers[0]!.tripCalls], [180, 45], JSON.stringify(bad));
    }
  });

  test("a budget larger than a database integer holds is the default; an insecure base URL is listed and not started", () => {
    const big = flightProviderSettings({ AERODATABOX_API_KEY: "k", AERODATABOX_MONTHLY_CALLS: "1e19", AERODATABOX_TRIP_CALLS: "3000000000", FLIGHT_PROVIDER_MONTHLY_CALLS: "99999999999" });
    assert.deepEqual([big.providers[0]!.monthlyCalls, big.providers[0]!.tripCalls], [180, 45]);
    const insecure = flightProviderSettings({ AERODATABOX_API_KEY: "k", AERODATABOX_API_BASE_URL: "http://api.aerodatabox.example" });
    assert.deepEqual(insecure.providers, []);
    assert.equal(insecure.summary.find((p) => p.id === "aerodatabox")!.insecureBase, true);
    assert.equal(flightProviderSettings({ AERODATABOX_API_KEY: "k", AERODATABOX_API_BASE_URL: "https://aerodatabox.p.rapidapi.com" }).providers.length, 1);
  });

  test("the order is a list of provider ids: named ones first, the rest after; anything else is ignored and counted", () => {
    assert.deepEqual(flightProviderSettings({ FLIGHT_PROVIDER_ORDER: "aviationstack, aerodatabox" }).order, ["aviationstack", "aerodatabox"]);
    assert.deepEqual(flightProviderSettings({ FLIGHT_PROVIDER_ORDER: "aviationstack" }).order, ["aviationstack", "aerodatabox"]);
    const s = flightProviderSettings({ FLIGHT_PROVIDER_ORDER: "nonsense,AeroDataBox,../x" });
    assert.deepEqual(s.order, ["aerodatabox", "aviationstack"]);
    assert.equal(s.unknownInOrder, 2);
  });

  test("an Aviationstack key starts it, with its own budget and the APILayer address by default; an http address is not started", () => {
    const s = flightProviderSettings({ AVIATIONSTACK_API_KEY: "k" });
    assert.deepEqual(s.providers.map((p) => [p.adapter.id, p.monthlyCalls, p.tripCalls, p.baseUrl]), [["aviationstack", 90, 22, undefined]]);
    assert.equal(s.providers[0]!.adapter.defaultBaseUrl, "https://api.apilayer.net/aviationstack/v1");
    assert.deepEqual(s.summary.find((p) => p.id === "aviationstack"), { id: "aviationstack", configured: true, available: true, insecureBase: false, monthlyCalls: 90, tripCalls: 22 });
    const both = flightProviderSettings({ AERODATABOX_API_KEY: "a", AVIATIONSTACK_API_KEY: "b" });
    assert.deepEqual(both.providers.map((p) => p.adapter.id), ["aerodatabox", "aviationstack"], "AeroDataBox stays the primary");
    assert.deepEqual(flightProviderSettings({ AVIATIONSTACK_API_KEY: "k", AVIATIONSTACK_API_BASE_URL: "http://api.aviationstack.com/v1" }).providers, []);
  });
});
