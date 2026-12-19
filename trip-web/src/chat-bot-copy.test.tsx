/**
 * The trip chat speaks of the bot by its NAME and in its grammatical GENDER (Dror, 2026-12-09; docs/specs/sprint-9/x-web-group-chat.md, D11).
 *
 * Two layers. The words are derived in render from `agent.name` / `agent.name_en` / `agent.gender` of the public config (the server
 * already serves `gender`, tests/server.test.js "grammatical gender must survive"), so a test changes what the stand-in serves and
 * refetches the config, with no remount: the labels must follow. Hebrew is flagged for native review; these tests pin the wording as drafted.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askLabel, botWho, enName, heBot, heFrom, heName, heTo, normalizeBotGender } from "./chat-bot-copy";
import { behaviorCopy } from "./chat-settings";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

vi.mock("./event-stream", () => ({ startEventStream: () => () => {} }));

type Agent = Record<string, unknown> | undefined;

/** What the stand-in serves; a test reassigns `served.agent` and refetches. */
function room(opts: { agent?: Agent; hermesName?: string; behavior?: string; organizer?: boolean; companion?: string; items?: unknown[]; rows?: unknown[] } = {}) {
  const served = { rows: opts.rows ?? [], agent: opts.agent, behavior: opts.behavior ?? "judge", companion: opts.companion ?? "connected", items: opts.items ?? [] };
  const all = stubTripFetch(() => ({
    config: { ...config({ web_chat: true }), ...(served.agent ? { agent: served.agent } : {}) },
    today: todayContext(dayItems()), items: dayItems(),
    user: { username: "avi", name: "אבי", name_en: "Avi", is_organizer: opts.organizer !== false },
  }));
  const base = all.getMockImplementation()!;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (url.pathname === "/api/hermes/status") {
      return json({ identity: { name: opts.hermesName ?? "Victor" }, available: true, ask_in_telegram: false, telegram_username: null, verification_freshness: { open_issues: 0, checked_at: "" } });
    }
    if (!url.pathname.startsWith("/api/chat/")) return base(input);
    if (url.pathname === "/api/chat/messages") return json({ messages: served.rows, has_more: false, cursor: served.rows.length, unread: 0, status: null });
    if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: 0, unread: 0 });
    if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
    if (url.pathname === "/api/chat/settings") return json({ bot_behavior: served.behavior });
    if (url.pathname === "/api/chat/organizer") return json({ items: served.items, companion: { status: served.companion, last_pull_at: null } });
    return json({ error: "not stubbed" }, 404);
  }));
  return served;
}

beforeEach(() => {
  useJsdomBasics();
  // The location switch is drawn only in a browser that has geolocation; nothing here asks it for a position.
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: () => {}, watchPosition: () => 0, clearWatch: () => {} } });
});
afterEach(() => { Reflect.deleteProperty(navigator, "geolocation"); cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

async function openDock() {
  fireEvent.click(await screen.findByRole("button", { name: /^(Trip chat|צ'אט הטיול)/ }));
  return screen.getByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ });
}
const openPrefs = (dock: HTMLElement) => { fireEvent.click(within(dock).getByRole("button", { name: /^(Preferences|העדפות)$/ })); return within(dock).getByRole("region", { name: /^(Preferences|העדפות)$/ }); };
const settled = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

describe("chat-bot-copy: the helpers", () => {
  it("only 'female' is feminine: male, neutral, an unknown word, a number and nothing are all masculine", () => {
    expect(normalizeBotGender("female")).toBe("female");
    for (const value of ["male", "neutral", "robot", "FEMALE", 7, null, undefined, {}]) expect(normalizeBotGender(value)).toBe("male");
  });

  it("a bot with no name is 'הבוט', a masculine noun: feminine gender does not inflect it", () => {
    expect(botWho("", "female").gender).toBe("male");
    expect(botWho("  ", "female").name).toBe("");
    expect(botWho("Dana", "female").gender).toBe("female");
    expect(heBot(botWho("", "female"), "מחובר", "מחוברת")).toBe("מחובר");
    expect(heBot(botWho("Dana", "female"), "מחובר", "מחוברת")).toBe("מחוברת");
  });

  it("the name where there is one, the old generic words where there is not", () => {
    const named = botWho("Dana", "female");
    const unnamed = botWho(undefined);
    expect([askLabel("en", named), askLabel("he", named)]).toEqual(["Ask Dana", "שאל את Dana"]);
    expect([askLabel("en", unnamed), askLabel("he", unnamed)]).toEqual(["Ask the companion", "שאל את הבוט"]);
    expect([enName(unnamed), enName(unnamed, true), heName(unnamed)]).toEqual(["the companion", "The companion", "הבוט"]);
    expect([heTo(unnamed), heTo(named), heTo(botWho("דנה"))]).toEqual(["לבוט", "ל-Dana", "לדנה"]);
    expect([heFrom(unnamed), heFrom(named), heFrom(botWho("דנה"))]).toEqual(["מהבוט", "מ-Dana", "מדנה"]);
  });
});

describe("Bot behavior copy (chat-settings.tsx behaviorCopy): the judge line says 'sees', never 'reads'", () => {
  it("English, named: sees messages sent with the switch off, and joins in when one is meant for them", () => {
    const text = behaviorCopy("en", "judge", botWho("Dana", "female")).hint;
    expect(text).toBe("“Ask Dana” starts off. Dana also sees messages sent with the switch off, and joins in when one is meant for them.");
    expect(text).not.toMatch(/\breads?\b/);
  });

  it("English, no name: the old generic wording", () => {
    expect(behaviorCopy("en", "judge", botWho("")).hint).toBe("“Ask the companion” starts off. The companion also sees messages sent with the switch off, and joins in when one is meant for it.");
    expect(behaviorCopy("en", "quiet", botWho("")).hint).toContain("“Ask the companion” starts off. The companion answers only");
    expect(behaviorCopy("en", "default", botWho("")).hint).toContain("“Ask the companion” starts on.");
  });

  it("Hebrew masculine and feminine: the name leads, the switch (not the bot) is 'כבוי', and every verb about the bot is inflected", () => {
    const he = behaviorCopy("he", "judge", botWho("Dana", "male"));
    const she = behaviorCopy("he", "judge", botWho("Dana", "female"));
    expect(he.title).toBe("מצטרף לשיחה");
    expect(he.hint).toBe("‏„שאל את Dana” כבוי מראש. Dana רואה גם הודעות שנשלחו כשהמתג כבוי, ומצטרף כשהודעה מיועדת לו.");
    expect(she.title).toBe("מצטרפת לשיחה");
    expect(she.hint).toBe("‏„שאל את Dana” כבוי מראש. Dana רואה גם הודעות שנשלחו כשהמתג כבוי, ומצטרפת כשהודעה מיועדת לה.");
    expect(behaviorCopy("he", "quiet", botWho("Dana", "male")).title).toBe("רק כשקוראים לו");
    expect(behaviorCopy("he", "quiet", botWho("Dana", "female")).title).toBe("רק כשקוראים לה");
    expect(behaviorCopy("he", "quiet", botWho("Dana", "female")).hint).toBe("‏„שאל את Dana” כבוי מראש. Dana עונה רק כשמפעילים את המתג להודעה, או כשפונים אליה בשם.");
    expect(behaviorCopy("he", "default", botWho("Dana", "female")).hint).toBe("‏„שאל את Dana” מופעל מראש. הודעה שנשלחת כשהמתג פעיל מקבלת מענה; כשהמתג כבוי היא למשפחה בלבד.");
  });

  it("Hebrew, no name: 'הבוט', masculine, even when the gender on file is female", () => {
    expect(behaviorCopy("he", "judge", botWho("", "female")).hint).toBe("‏„שאל את הבוט” כבוי מראש. הבוט רואה גם הודעות שנשלחו כשהמתג כבוי, ומצטרף כשהודעה מיועדת לו.");
  });
});

describe("the name in the chat, from the public config", () => {
  it("English: the switch, its tooltip and the location switch carry the configured name (name_en), not the status name", async () => {
    room({ agent: { name: "דנה", name_en: "Dana", gender: "female" }, behavior: "default" });
    renderTrip();
    const dock = await openDock();
    const ask = within(dock).getByRole("switch", { name: "Ask Dana" });
    expect(ask).toHaveAttribute("title", "Dana answers this message");
    expect(within(dock).getByRole("switch", { name: "Let Dana use my location" })).toBeInTheDocument();
    expect(within(dock).queryByRole("switch", { name: /Victor|companion/ })).toBeNull();
  });

  it("Hebrew: 'שאל את דנה', the switch's tooltip, the location switch and the 'Bot behavior' section, with the name from `name`", async () => {
    localStorage.setItem("tripLang", "he");
    room({ agent: { name: "דנה", name_en: "Dana", gender: "female" }, behavior: "default" });
    renderTrip();
    const dock = await openDock();
    const ask = within(dock).getByRole("switch", { name: "שאל את דנה" });
    expect(ask).toHaveAttribute("title", "דנה תענה להודעה");
    expect(within(dock).getByRole("switch", { name: "לאפשר לדנה להשתמש במיקום שלי" })).toBeInTheDocument();
    const prefs = openPrefs(dock);
    await settled();
    expect(within(prefs).getByRole("heading", { name: "התנהגות הבוט" })).toBeInTheDocument();
    expect(within(prefs).queryByText(/העוזר/)).toBeNull();
  });

  it("the name follows the config live: a new name in the config changes the labels with no remount", async () => {
    const served = room({ agent: { name: "דנה", name_en: "Dana", gender: "female" } });
    const { client } = renderTrip();
    const dock = await openDock();
    expect(within(dock).getByRole("switch", { name: "Ask Dana" })).toBeInTheDocument();
    served.agent = { name: "אלי", name_en: "Eli", gender: "male" };
    await act(async () => { await client.invalidateQueries({ queryKey: ["config"] }); });
    await waitFor(() => expect(within(dock).getByRole("switch", { name: "Ask Eli" })).toBeInTheDocument());
    expect(within(dock).queryByRole("switch", { name: "Ask Dana" })).toBeNull();
    expect(within(dock).getByRole("switch", { name: "Let Eli use my location" })).toBeInTheDocument();
  });

  it("the gender follows the config live too: the Hebrew forms flip with it", async () => {
    localStorage.setItem("tripLang", "he");
    const served = room({ agent: { name: "דנה", gender: "male" }, behavior: "quiet", organizer: false });
    const { client } = renderTrip();
    const dock = await openDock();
    const prefs = openPrefs(dock);
    await settled();
    expect(within(prefs).getByText("רק כשקוראים לו")).toBeInTheDocument();
    served.agent = { name: "דנה", gender: "female" };
    await act(async () => { await client.invalidateQueries({ queryKey: ["config"] }); });
    await waitFor(() => expect(within(prefs).getByText("רק כשקוראים לה")).toBeInTheDocument());
    expect(within(prefs).queryByText("רק כשקוראים לו")).toBeNull();
  });

  it("no configured name (the status says 'hermes' and the config has none): the old generic wording, in both languages", async () => {
    room({ hermesName: "hermes" });
    renderTrip();
    let dock = await openDock();
    expect(within(dock).getByRole("switch", { name: "Ask the companion" })).toBeInTheDocument();
    expect(within(dock).getByRole("switch", { name: "Let the companion use my location" })).toBeInTheDocument();
    cleanup();
    localStorage.setItem("tripLang", "he");
    renderTrip();
    dock = await openDock();
    expect(within(dock).getByRole("switch", { name: "שאל את הבוט" })).toBeInTheDocument();
    expect(within(dock).getByRole("switch", { name: "לאפשר לבוט להשתמש במיקום שלי" })).toBeInTheDocument();
  });

  it("with no config name the status name still counts as the bot's name (the page already used it for the author label)", async () => {
    room({ hermesName: "Victor" });
    renderTrip();
    const dock = await openDock();
    expect(within(dock).getByRole("switch", { name: "Ask Victor" })).toBeInTheDocument();
  });
});

describe("Bot behavior in the preferences panel, Hebrew", () => {
  it("'התנהגות הבוט' (not 'העוזר') heads the section, and a member is told 'רק מארגנים יכולים לשנות זאת.'", async () => {
    localStorage.setItem("tripLang", "he");
    room({ agent: { name: "דנה", gender: "female" }, organizer: false });
    renderTrip();
    const dock = await openDock();
    const prefs = openPrefs(dock);
    await settled();
    expect(within(prefs).getByRole("heading", { name: "התנהגות הבוט" })).toBeInTheDocument();
    expect(within(prefs).getByText("רק מארגנים יכולים לשנות זאת.")).toBeInTheDocument();
    expect(within(prefs).queryByText(/לשנות את זה/)).toBeNull();
    expect(prefs.textContent).not.toContain("העוזר");
  });

  it("an organizer's three options read in the bot's gender, and the English panel carries the name", async () => {
    localStorage.setItem("tripLang", "he");
    room({ agent: { name: "דנה", gender: "female" } });
    renderTrip();
    let dock = await openDock();
    let prefs = openPrefs(dock);
    await settled();
    for (const name of [/^ברירת מחדל/, /^מצטרפת לשיחה/, /^רק כשקוראים לה/]) expect(within(prefs).getByRole("radio", { name })).toBeInTheDocument();
    expect(within(prefs).getByText("‏„שאל את דנה” כבוי מראש. דנה רואה גם הודעות שנשלחו כשהמתג כבוי, ומצטרפת כשהודעה מיועדת לה.")).toBeInTheDocument();
    cleanup();
    localStorage.removeItem("tripLang");
    room({ agent: { name: "דנה", name_en: "Dana", gender: "female" } });
    renderTrip();
    dock = await openDock();
    prefs = openPrefs(dock);
    await settled();
    expect(within(prefs).getByText("“Ask Dana” starts off. Dana also sees messages sent with the switch off, and joins in when one is meant for them.")).toBeInTheDocument();
  });
});

const mine = (seq: number, relay_state: string, addressed = 1) => ({
  seq, change_seq: seq, author_kind: "member", author: "avi", text: `question ${seq}`, blocks: null, addressed, relay_state,
  created_at: new Date(Date.now() - 20_000).toISOString(),
});

describe("the state line under my own message speaks of the bot by name and gender", () => {
  it("Hebrew feminine: writing, did not get it, and the three 'not asked' lines of the Bot behavior", async () => {
    localStorage.setItem("tripLang", "he");
    room({ agent: { name: "דנה", gender: "female" }, behavior: "judge", rows: [mine(1, "delivered"), mine(2, "expired"), mine(3, "pending"), mine(4, "local", 0)] });
    renderTrip();
    const dock = await openDock();
    expect(await within(dock).findByText("דנה כותבת…")).toBeInTheDocument();
    expect(within(dock).getByText("דנה לא קיבלה את ההודעה")).toBeInTheDocument();
    expect(within(dock).getByText("ממתין לדנה…")).toBeInTheDocument();
    expect(within(dock).queryByText(/היא עשויה להצטרף/)).toBeNull(); // D14: no line under a switch-off message
  });

  it("Hebrew masculine and neutral: the masculine forms", async () => {
    localStorage.setItem("tripLang", "he");
    room({ agent: { name: "אלי", gender: "neutral" }, rows: [mine(1, "delivered"), mine(2, "expired"), mine(4, "local", 0)], behavior: "default" });
    renderTrip();
    const dock = await openDock();
    expect(await within(dock).findByText("אלי כותב…")).toBeInTheDocument();
    expect(within(dock).getByText("אלי לא קיבל את ההודעה")).toBeInTheDocument();
    expect(within(dock).queryByText(/למשפחה בלבד ·/)).toBeNull(); // D14: no line under a family-only message
  });

  it("English, named and unnamed", async () => {
    room({ agent: { name_en: "Dana", gender: "female" }, rows: [mine(1, "delivered"), mine(2, "pending")] });
    renderTrip();
    let dock = await openDock();
    expect(await within(dock).findByText("Dana is writing…")).toBeInTheDocument();
    expect(within(dock).getByText("Waiting for Dana…")).toBeInTheDocument();
    cleanup();
    room({ hermesName: "hermes", rows: [mine(1, "delivered"), mine(2, "pending")] });
    renderTrip();
    dock = await openDock();
    expect(await within(dock).findByText("The companion is writing…")).toBeInTheDocument();
    expect(within(dock).getByText("Waiting for the companion…")).toBeInTheDocument();
  });
});

describe("the organizer strip inflects by the bot's gender", () => {
  const ITEMS = [
    { kind: "unanswered", seq: 41, author: "bat", text: "Is the museum open?", state: "unanswered", created_at: "2026-12-03T09:00:00Z" },
    { kind: "unanswered", seq: 42, author: "bat", text: "And on Monday?", state: "expired", created_at: "2026-12-03T09:05:00Z" },
  ];
  const cases: Array<[string, Record<string, unknown>, string[]]> = [
    ["female", { name: "דנה", gender: "female" }, ["דנה לא ענתה", "דנה לא קיבלה את ההודעה", "דנה מחוברת"]],
    ["male", { name: "אלי", gender: "male" }, ["אלי לא ענה", "אלי לא קיבל את ההודעה", "אלי מחובר"]],
    ["neutral", { name: "אלי", gender: "neutral" }, ["אלי לא ענה", "אלי לא קיבל את ההודעה", "אלי מחובר"]],
    ["unknown value", { name: "אלי", gender: "robot" }, ["אלי לא ענה", "אלי לא קיבל את ההודעה", "אלי מחובר"]],
    ["not a string (the config must still parse)", { name: "אלי", gender: 7 }, ["אלי לא ענה", "אלי לא קיבל את ההודעה", "אלי מחובר"]],
    ["null", { name: "אלי", gender: null }, ["אלי לא ענה", "אלי לא קיבל את ההודעה", "אלי מחובר"]],
    ["missing", { name: "אלי" }, ["אלי לא ענה", "אלי לא קיבל את ההודעה", "אלי מחובר"]],
  ];
  it.each(cases)("gender %s", async (_label, agent, expected) => {
    localStorage.setItem("tripLang", "he");
    room({ agent, items: ITEMS });
    renderTrip();
    const dock = await openDock();
    for (const text of expected.slice(0, 2)) expect(await within(dock).findByText(text)).toBeInTheDocument();
    // The status is in the strip's header only once it is open: a connected companion with things waiting is drawn enlarged.
    expect(within(dock).getAllByText(expected[2]!, { exact: false }).length).toBeGreaterThan(0);
  });

  it("not connected, Hebrew feminine and masculine; checking is impersonal (the app checks, the bot does not)", async () => {
    localStorage.setItem("tripLang", "he");
    room({ agent: { name: "דנה", gender: "female" }, companion: "disconnected" });
    renderTrip();
    let dock = await openDock();
    expect(await within(dock).findByText("דנה לא מחוברת: ההודעות ממתינות")).toBeInTheDocument();
    cleanup();
    room({ agent: { name: "אלי", gender: "male" }, companion: "unknown" });
    renderTrip();
    dock = await openDock();
    // Nothing waits, so the strip is the small chip, and the status is its tooltip.
    expect(await within(dock).findByTitle("בודקים את אלי…")).toBeInTheDocument();
  });

  it("English and no name: 'The companion did not answer'", async () => {
    room({ hermesName: "hermes", items: ITEMS });
    renderTrip();
    const dock = await openDock();
    expect(await within(dock).findByText("The companion did not answer")).toBeInTheDocument();
    expect(within(dock).getByText("The companion never got this message")).toBeInTheDocument();
  });
});
