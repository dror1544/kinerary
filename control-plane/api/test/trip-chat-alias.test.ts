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
