import { describe, expect, it } from "vitest";
import { firstSentence, isBuiltTripState, plural, switchTitle, tripStateWords, whenOrNever } from "./words";

describe("plural", () => {
  it("says one, none and many", () => {
    expect(plural(1, "trip")).toBe("1 trip");
    expect(plural(0, "trip")).toBe("0 trips");
    expect(plural(2, "call")).toBe("2 calls");
    expect(plural(1, "person", "people")).toBe("1 person");
    expect(plural(1200, "call")).toBe("1,200 calls");
  });
});

describe("tripStateWords", () => {
  it("turns the stored words into words", () => {
    expect(tripStateWords("ready_private")).toBe("Ready, private");
    expect(tripStateWords("provisioning_approved")).toBe("Build approved");
    expect(tripStateWords("draft")).toBe("Draft");
  });
  it("falls back to the raw word with spaces, for a state it does not know", () => {
    expect(tripStateWords("brand_new_state")).toBe("Brand new state");
    expect(tripStateWords(null)).toBe("Unknown");
  });
  it("knows which states are built", () => {
    expect(isBuiltTripState("ready_private")).toBe(true);
    expect(isBuiltTripState("provisioning_failed")).toBe(false);
    expect(isBuiltTripState("intake_confirmed")).toBe(false);
  });
});

describe("whenOrNever", () => {
  const now = new Date("2026-12-26T12:00:00");
  it("says today with the time, and another day with its date", () => {
    expect(whenOrNever("2026-12-26T09:41:00", now)).toBe("today 09:41");
    expect(whenOrNever("2026-12-24T09:41:00", now)).toBe("24 Dec 09:41");
  });
  it("says never for nothing", () => {
    expect(whenOrNever(null, now)).toBe("never");
  });
});

describe("switchTitle", () => {
  it("makes words of a registry name", () => {
    expect(switchTitle("web_chat")).toBe("Web chat");
    expect(switchTitle("trip_logo")).toBe("Trip logo");
    expect(switchTitle("whatsapp")).toBe("WhatsApp");
    expect(switchTitle("whatsapp_identity_link")).toBe("WhatsApp identity link");
    expect(switchTitle("telegram_identity_link")).toBe("Telegram identity link");
    expect(switchTitle("single_identity_telegram_seen")).toBe("Single identity Telegram seen");
  });
});

describe("firstSentence", () => {
  it("keeps the first sentence", () => {
    expect(firstSentence("Renders nothing. Exists so the switch path can be proved end to end on staging.")).toBe("Renders nothing.");
  });
  it("removes a spec reference and keeps real parentheses", () => {
    expect(firstSentence("The organizer dashboard's new trip page layout (x-dashboard-user-pages)")).toBe("The organizer dashboard's new trip page layout");
    expect(firstSentence("The trip chat's own dictation on the website (off: the keyboard's own dictation is used)")).toContain("(off: the keyboard's own dictation is used)");
  });
  it("returns a sentence without a full stop as it is", () => {
    expect(firstSentence('Plan items carry recent_change; Updated/New badges and "Updated for everyone" on the site')).toBe('Plan items carry recent_change; Updated/New badges and "Updated for everyone" on the site');
  });
  it("does not stop inside a name", () => {
    expect(firstSentence("Claude/ChatGPT and e.g. the site work. Then more.")).toBe("Claude/ChatGPT and e.g. the site work.");
  });
});
