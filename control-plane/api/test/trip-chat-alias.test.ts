import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveTripChatAlias } from "../src/relay/trip-chat-alias.js";

const db = (ids: string[], tripOf: (id: string) => string = () => "t1") => ({
  query: async (_sql: string, params: unknown[]) => ({ rows: params[0] === "companion-colmar" ? ids.map((chat_id) => ({ chat_id, trip_id: tripOf(chat_id) })) : [] }),
}) as never;
const ROOM = `web_${"a".repeat(32)}@r`;

describe("resolveTripChatAlias", () => {
  test("the group word names the one Telegram group, the room word the one web room", async () => {
    const d = db(["12345", "-1001", ROOM, `wa_${"b".repeat(32)}@g`]);
    assert.equal(await resolveTripChatAlias(d, "companion-colmar", "trip-group"), "-1001");
    assert.equal(await resolveTripChatAlias(d, "companion-colmar", "trip-room"), ROOM);
  });
  test("the private chat and a WhatsApp group are never an answer", async () => {
    const d = db(["12345", `wa_${"b".repeat(32)}@g`]);
    assert.equal(await resolveTripChatAlias(d, "companion-colmar", "trip-group"), null);
    assert.equal(await resolveTripChatAlias(d, "companion-colmar", "trip-room"), null);
  });
  test("two groups is a guess, so null", async () => {
    assert.equal(await resolveTripChatAlias(db(["-1001", "-1002"]), "companion-colmar", "trip-group"), null);
  });
  test("a profile that serves two trips is a guess too: the word names nothing (review F2)", async () => {
    const d = db(["-1001", "5551"], (id) => (id === "-1001" ? "t1" : "t2"));
    assert.equal(await resolveTripChatAlias(d, "companion-colmar", "trip-group"), null);
  });
  test("another profile, an empty profile or an unknown word gets nothing", async () => {
    const d = db(["-1001"]);
    assert.equal(await resolveTripChatAlias(d, "companion-other", "trip-group"), null);
    assert.equal(await resolveTripChatAlias(d, "", "trip-group"), null);
    assert.equal(await resolveTripChatAlias(d, "companion-colmar", "trip-everyone"), null);
  });
});

import { resolvePrivateReminderFallback } from "../src/relay/trip-chat-alias.js";

type Row = { trip_id: string; open: boolean; closed_reason: string | null; platform?: string };
// The first query reads the chat's binding history; the second is the profile's own open bindings (the alias lookup's shape).
const fallbackDb = (history: Row[], own: Array<{ chat_id: string; trip_id: string }>) => ({
  query: async (sql: string, params: unknown[]) => {
    if (sql.includes("AS open")) return { rows: history.map((r) => ({ platform: "telegram", ...r })) };
    return { rows: params[0] === "companion-alsace" ? own : [] };
  },
}) as never;
const switched: Row[] = [{ trip_id: "t1", open: false, closed_reason: "organizer_switch" }, { trip_id: "t2", open: true, closed_reason: null }];
const mine = (ids: string[], trip = "t1") => ids.map((chat_id) => ({ chat_id, trip_id: trip }));

describe("resolvePrivateReminderFallback", () => {
  test("a private chat this profile was switched away from goes to the SAME trip's group, else its room", async () => {
    assert.deepEqual(await resolvePrivateReminderFallback(fallbackDb(switched, mine(["-1001", ROOM])), "companion-alsace", "4242"), { chatId: "-1001", sourcePlatform: "telegram" });
    assert.deepEqual(await resolvePrivateReminderFallback(fallbackDb(switched, mine([ROOM])), "companion-alsace", "4242"), { chatId: ROOM, sourcePlatform: "telegram" });
    const wa = switched.map((r) => ({ ...r, platform: "whatsapp" }));
    assert.deepEqual(await resolvePrivateReminderFallback(fallbackDb(wa, mine(["-1001"])), "companion-alsace", `wa_${"c".repeat(32)}@p`), { chatId: "-1001", sourcePlatform: "whatsapp" });
  });
  test("an unlink, a removal, a destroyed trip: the person said no, so nothing is rerouted (review F2)", async () => {
    for (const reason of ["telegram_unlinked", "secondary_organizer_removed", "membership_ended", "trip_destroyed", "operator_cleared", null]) {
      const history: Row[] = [{ trip_id: "t1", open: false, closed_reason: reason }, { trip_id: "t2", open: true, closed_reason: null }];
      assert.equal(await resolvePrivateReminderFallback(fallbackDb(history, mine(["-1001"])), "companion-alsace", "4242"), null, String(reason));
    }
  });
  test("the chat must be open for another trip now, and not for this one", async () => {
    assert.equal(await resolvePrivateReminderFallback(fallbackDb([switched[0]!], mine(["-1001"])), "companion-alsace", "4242"), null, "nobody owns it now");
    assert.equal(await resolvePrivateReminderFallback(fallbackDb([switched[0]!, { trip_id: "t1", open: true, closed_reason: null }], mine(["-1001"])), "companion-alsace", "4242"), null);
    assert.equal(await resolvePrivateReminderFallback(fallbackDb([switched[1]!], mine(["-1001"])), "companion-alsace", "4242"), null, "never owned it");
  });
  test("a profile shared by two live trips never sends one trip's reminder to the other trip's group (review F1)", async () => {
    const own = [...mine(["-1001"], "t1"), ...mine(["-2002"], "t3")];
    assert.equal(await resolvePrivateReminderFallback(fallbackDb(switched, own), "companion-alsace", "4242"), null);
    assert.equal(await resolvePrivateReminderFallback(fallbackDb(switched, mine(["-2002"], "t3")), "companion-alsace", "4242"), null, "the group is another trip's");
  });
  test("no chat of its own to go to, a group, a web room, a WhatsApp group or an empty profile gets nothing", async () => {
    assert.equal(await resolvePrivateReminderFallback(fallbackDb(switched, []), "companion-alsace", "4242"), null);
    for (const chat of ["-1001", ROOM, `wa_${"b".repeat(32)}@g`]) assert.equal(await resolvePrivateReminderFallback(fallbackDb(switched, mine(["-1001"])), "companion-alsace", chat), null, chat);
    assert.equal(await resolvePrivateReminderFallback(fallbackDb(switched, mine(["-1001"])), "", "4242"), null);
  });
});
