// AC-9: the Go link comes ONLY from a destination the trip stores (the item's own link, else its booking's),
// Waze second, no chip for items that are not places or that store nothing, and every link passes safeExternalUrl.
// Nothing here is ever built from an item's title or its phase's name.
import { describe, expect, it } from "vitest";
import { hasDestination, hasGoChip, mapUrlFor, navUrlFor, normalizeNavApp, wazeUrlFor } from "./nav-links";

describe("mapUrlFor — the Google Maps target", () => {
  it("opens the item's own location_url first", () => {
    expect(mapUrlFor({ location_url: "https://maps.example/item", booking: { location_url: "https://maps.example/booking" } })).toBe("https://maps.example/item");
  });
  it("falls back to the attached booking's location_url", () => {
    expect(mapUrlFor({ location_url: null, booking: { location_url: "https://maps.example/booking" } })).toBe("https://maps.example/booking");
  });
  it("is null when the trip stores no link: there is no search on the title or the phase", () => {
    expect(mapUrlFor({})).toBeNull();
    expect(mapUrlFor({ item_type: "meal", location_url: null, waze_url: null, booking: null })).toBeNull();
    expect(mapUrlFor({ waze_url: "https://waze.com/ul?q=x" })).toBeNull(); // a Waze link alone is not a Google link
  });
  it("never trusts a stored link that is not http(s): it moves on to the next source, then to nothing", () => {
    expect(mapUrlFor({ location_url: "javascript:alert(1)", booking: { location_url: "data:text/html,x" } })).toBeNull();
    expect(mapUrlFor({ location_url: "javascript:alert(1)", booking: { location_url: "https://maps.example/b" } })).toBe("https://maps.example/b");
  });
});

describe("wazeUrlFor — the second option", () => {
  it("gives the item's Waze link, else the booking place's, else nothing", () => {
    expect(wazeUrlFor({ waze_url: "https://waze.com/ul?q=x" })).toBe("https://waze.com/ul?q=x");
    expect(wazeUrlFor({ booking: { place: { waze_url: "https://waze.com/ul?q=hotel" } } })).toBe("https://waze.com/ul?q=hotel");
    expect(wazeUrlFor({})).toBeNull();
  });
  it("drops a Waze link that is not http(s)", () => {
    expect(wazeUrlFor({ waze_url: "javascript:alert(1)" })).toBeNull();
    expect(wazeUrlFor({ waze_url: "waze://?q=x" })).toBeNull();
  });
});

describe("hasDestination — what the trip itself stores", () => {
  it("is true for the item's maps link, its Waze link, its booking's link or its booking place's Waze link", () => {
    expect(hasDestination({ location_url: "https://maps.example/a" })).toBe(true);
    expect(hasDestination({ waze_url: "https://waze.com/ul?q=a" })).toBe(true);
    expect(hasDestination({ booking: { location_url: "https://maps.example/b" } })).toBe(true);
    expect(hasDestination({ booking: { place: { waze_url: "https://waze.com/ul?q=b" } } })).toBe(true);
  });
  it("is false for an item with nothing stored, and for links that are not http(s)", () => {
    expect(hasDestination({})).toBe(false);
    expect(hasDestination({ location_url: "", waze_url: null, booking: { location_url: null, place: null } })).toBe(false);
    expect(hasDestination({ location_url: "javascript:alert(1)", waze_url: "waze://?q=x", booking: { location_url: "data:text/html,x" } })).toBe(false);
  });
});

describe("hasGoChip", () => {
  const stored = { location_url: "https://maps.example/a" };
  it("is false for free_time, task and note even when they carry a link, true for places that store one", () => {
    for (const type of ["free_time", "task", "note"]) expect(hasGoChip({ item_type: type, ...stored }), type).toBe(false);
    for (const type of ["activity", "meal", "travel", "lodging", "booking"]) expect(hasGoChip({ item_type: type, ...stored }), type).toBe(true);
  });
  it("is false for a place that stores nothing: a caption is not a destination", () => {
    for (const type of ["activity", "meal", "travel", "lodging", "booking"]) expect(hasGoChip({ item_type: type }), type).toBe(false);
    expect(hasGoChip({ item_type: "activity", location_url: null, waze_url: null, booking: { location_url: null } })).toBe(false);
  });
});

describe("navUrlFor — the trip's navigation app decides, from what the trip stores", () => {
  const winery = { waze_url: "https://waze.com/ul?q=winery", location_url: "https://maps.example/winery" };
  it("google (the default) is exactly mapUrlFor", () => {
    expect(navUrlFor(winery, "google")).toBe("https://maps.example/winery");
    expect(navUrlFor({ booking: { location_url: "https://maps.example/b" } }, "google")).toBe("https://maps.example/b");
  });
  it("google with only a Waze link opens that Waze link (the item has a destination), never something made up", () => {
    expect(navUrlFor({ waze_url: "https://waze.com/ul?q=x" }, "google")).toBe("https://waze.com/ul?q=x");
    expect(navUrlFor({ booking: { place: { waze_url: "https://waze.com/ul?q=hotel" } } }, "google")).toBe("https://waze.com/ul?q=hotel");
    expect(navUrlFor({}, "google")).toBeNull();
  });
  it("navUrlFor is non-null exactly when hasDestination, in both apps", () => {
    const cases = [{}, { location_url: "https://maps.example/a" }, { waze_url: "https://waze.com/ul?q=a" }, { booking: { location_url: "https://maps.example/b" } },
      { booking: { place: { waze_url: "https://waze.com/ul?q=b" } } }, { location_url: "javascript:alert(1)", waze_url: "waze://x" }];
    for (const entry of cases) for (const app of ["google", "waze"] as const) expect(navUrlFor(entry, app) !== null, `${JSON.stringify(entry)} ${app}`).toBe(hasDestination(entry));
  });
  it("waze opens the item's waze_url, else its booking place's", () => {
    expect(navUrlFor(winery, "waze")).toBe("https://waze.com/ul?q=winery");
    expect(navUrlFor({ booking: { place: { waze_url: "https://waze.com/ul?q=hotel" } } }, "waze")).toBe("https://waze.com/ul?q=hotel");
  });
  it("waze with only a Google link takes its coordinates (path or query) and starts navigation", () => {
    expect(navUrlFor({ location_url: "https://www.google.com/maps/place/Winery/@48.1,7.4,17z" }, "waze")).toBe("https://waze.com/ul?ll=48.1,7.4&navigate=yes");
    expect(navUrlFor({ location_url: "https://www.google.com/maps/search/?api=1&query=48.0794,7.3585" }, "waze")).toBe("https://waze.com/ul?ll=48.0794,7.3585&navigate=yes");
    expect(navUrlFor({ booking: { location_url: "https://www.google.com/maps/@48.07,7.36,17z" } }, "waze")).toBe("https://waze.com/ul?ll=48.07,7.36&navigate=yes");
  });
  it("waze with a Google link that has only an explicit query= address uses that text, encoded", () => {
    expect(navUrlFor({ location_url: "https://www.google.com/maps/search/?api=1&query=Rue%20du%20Vin%2012%20Colmar" }, "waze"))
      .toBe("https://waze.com/ul?q=Rue%20du%20Vin%2012%20Colmar&navigate=yes");
    expect(navUrlFor({ location_url: "https://www.google.com/maps/search/?api=1&query=a%26b%3Dc%23d" }, "waze")).toBe("https://waze.com/ul?q=a%26b%3Dc%23d&navigate=yes");
  });
  it("waze with a Google link that names no coordinates and no address opens that link itself", () => {
    expect(navUrlFor({ location_url: "https://maps.example/winery" }, "waze")).toBe("https://maps.example/winery");
    expect(navUrlFor({ location_url: "https://maps.app.goo.gl/abc123" }, "waze")).toBe("https://maps.app.goo.gl/abc123");
  });
  it("waze never builds a destination from the title or the phase: nothing stored is null", () => {
    expect(navUrlFor({}, "waze")).toBeNull();
    expect(navUrlFor({ item_type: "meal", location_url: null, waze_url: null, booking: null }, "waze")).toBeNull();
  });
  it("an unsafe waze_url is dropped; the stored Google link then decides, and with none there is nothing", () => {
    expect(navUrlFor({ waze_url: "javascript:alert(1)" }, "waze")).toBeNull();
    expect(navUrlFor({ waze_url: "javascript:alert(1)", location_url: "https://www.google.com/maps/@1.5,2.5,17z" }, "waze")).toBe("https://waze.com/ul?ll=1.5,2.5&navigate=yes");
  });
  it("anything unrecognised normalises to google", () => {
    for (const value of [undefined, null, "", "Waze", "apple", 1, {}]) expect(normalizeNavApp(value)).toBe("google");
    expect(normalizeNavApp("waze")).toBe("waze");
  });
});

describe("what a stored link says about where (the chat's ride action, S8)", () => {
  it("coordinates: /@lat,lng in the path, ll= / q= / query= holding exactly a pair; anything else is none", async () => {
    const { coordinatesFromLocationUrl } = await import("./nav-links");
    expect(coordinatesFromLocationUrl("https://www.google.com/maps/place/X/@48.1,7.4,17z")).toEqual({ lat: 48.1, lng: 7.4 });
    expect(coordinatesFromLocationUrl("https://waze.com/ul?ll=48.2,7.5&navigate=yes")).toEqual({ lat: 48.2, lng: 7.5 });
    expect(coordinatesFromLocationUrl("https://www.google.com/maps/search/?api=1&query=48.0794,7.3585")).toEqual({ lat: 48.0794, lng: 7.3585 });
    for (const none of ["https://www.google.com/maps/search/?api=1&query=Colmar", "https://x.test/?ll=91,7", "https://x.test/?ll=1,181", "not a url", "", null, undefined]) {
      expect(coordinatesFromLocationUrl(none as string)).toBeNull();
    }
  });

  it("an address: the text of a stored link's query=; never a coordinate pair, a bad scheme, an over-long or empty query", async () => {
    const { addressFromLocationUrl } = await import("./nav-links");
    expect(addressFromLocationUrl("https://www.google.com/maps/search/?api=1&query=Rue%20du%20Vin%2012%20Colmar")).toBe("Rue du Vin 12 Colmar");
    expect(addressFromLocationUrl("https://waze.com/ul?q=Place+Rapp%0A&navigate=yes")).toBe("Place Rapp");
    for (const none of ["https://x.test/?query=48.1,7.4", "javascript:alert(1)?query=x", "https://x.test/", `https://x.test/?query=${"a".repeat(201)}`, "https://x.test/?query=", null, undefined]) {
      expect(addressFromLocationUrl(none as string)).toBeNull();
    }
  });
});
