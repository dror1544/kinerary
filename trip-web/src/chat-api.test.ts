import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { BOT_BEHAVIORS, deleteChatAttachment, getBotBehavior, getConversations, newNonce, openConversation, postChatMessage, putBotBehavior, readQuote, readRow, readStatus, resolveBotBehavior } from "./chat-api";
import { statusFrom } from "./chat-room";

afterEach(() => vi.unstubAllGlobals());

const base = { seq: 5, change_seq: 9, author_kind: "member", author: "avi", text: "hello", blocks: null, addressed: 1, relay_state: "pending", created_at: "2026-12-03T09:00:00Z" };

describe("readRow: what the server sent, as something the page can draw", () => {
  it("reads a well-formed row", () => {
    expect(readRow(base)).toEqual({ seq: 5, change_seq: 9, author_kind: "member", author: "avi", text: "hello", addressed: true, relay_state: "pending", created_at: "2026-12-03T09:00:00Z", blocks: [], attachments: [] });
  });

  it("drops what is not a row: no seq, a seq that is not a whole number, text that is not a string", () => {
    for (const bad of [null, undefined, "x", 3, [], {}, { ...base, seq: 0 }, { ...base, seq: -1 }, { ...base, seq: 1.5 }, { ...base, seq: "5" }, { ...base, text: 12 }, { ...base, text: null }]) {
      expect(readRow(bad)).toBeNull();
    }
  });

  it("fails safe: an unknown author kind is a system line, an unknown state promises nothing", () => {
    expect(readRow({ ...base, author_kind: "organizer-note" })?.author_kind).toBe("system");
    expect(readRow({ ...base, relay_state: "levitating" })?.relay_state).toBe("local");
  });

  it("addressed is the server's own reading: only a plain 0 (or false) means family-only", () => {
    expect(readRow({ ...base, addressed: 0 })?.addressed).toBe(false);
    expect(readRow({ ...base, addressed: false })?.addressed).toBe(false);
    expect(readRow({ ...base, addressed: 1 })?.addressed).toBe(true);
    expect(readRow({ ...base, addressed: undefined })?.addressed).toBe(true);
  });

  it("keeps the audience only as a string", () => {
    expect(readRow({ ...base, audience: "organizers" })!.audience).toBe("organizers");
    expect("audience" in readRow({ ...base, audience: 7 })!).toBe(false);
  });
});

describe("readRow: blocks (S8, AC-28/AC-29)", () => {
  const companion = { ...base, author_kind: "companion", author: null };
  const action = { type: "action", action: "navigate", id: "itm_a", target: { type: "item", id: "itm_a" } };

  it("a companion row keeps the blocks the registry knows, in order", () => {
    const row = readRow({ ...companion, blocks: [{ type: "item", id: "itm_a" }, action, { type: "day", id: "2026-12-03" }, { type: "booking", id: "17" }] })!;
    expect(row.blocks).toEqual([{ type: "item", id: "itm_a" }, action, { type: "day", id: "2026-12-03" }, { type: "booking", id: "17" }]);
  });

  it("a member row, a system row and an unknown kind never carry blocks, whatever the response says", () => {
    for (const kind of ["member", "system", "organizer-note"]) {
      expect(readRow({ ...base, author_kind: kind, blocks: [{ type: "item", id: "itm_a" }] })!.blocks).toEqual([]);
    }
  });

  it("anything outside the closed registry is dropped, and the rest still draws", () => {
    const blocks = [
      { type: "item", id: "<script>alert(1)</script>" }, { type: "item", id: "javascript:alert(1)" }, { type: "item", id: "a b" }, { type: "item", id: "x".repeat(65) },
      { type: "day", id: "2026-02-30" }, { type: "day", id: "2026-12-3" }, { type: "booking", id: "0" }, { type: "booking", id: "007" }, { type: "booking", id: 17 },
      { type: "link", id: "https://evil.test" }, { type: "html", id: "<b>" }, { type: "hasOwnProperty", id: "a" }, { type: "item" }, { id: "itm_a" }, null, "item:itm_a", 7,
      { type: "action", action: "format", id: "a", target: { type: "item", id: "a" } },
      { type: "action", action: "call", id: "a", target: { type: "day", id: "2026-12-03" } },
      { type: "action", action: "call", id: "a", target: { type: "item", id: "tel:+15551234567" } },
      { type: "action", action: "toString", id: "a", target: { type: "item", id: "a" } },
      { type: "action", action: "call", id: "a" },
      { type: "item", id: "itm_ok" },
    ];
    expect(readRow({ ...companion, blocks })!.blocks).toEqual([{ type: "item", id: "itm_ok" }]);
  });

  it("not an array, null and a string are no blocks; a repeat is one; at most eight", () => {
    for (const bad of [null, undefined, "x", 3, {}, { type: "item", id: "a" }]) expect(readRow({ ...companion, blocks: bad })!.blocks).toEqual([]);
    expect(readRow({ ...companion, blocks: [{ type: "item", id: "a" }, { type: "item", id: "a" }] })!.blocks).toHaveLength(1);
    const many = Array.from({ length: 12 }, (_, i) => ({ type: "booking", id: String(i + 1) }));
    expect(readRow({ ...companion, blocks: many })!.blocks).toHaveLength(8);
  });
});

describe("newNonce: the server's pattern, with or without crypto.randomUUID", () => {
  const pattern = /^[A-Za-z0-9_.:-]{1,64}$/;
  it("uses randomUUID when there is one", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "123e4567-e89b-12d3-a456-426614174000" });
    expect(newNonce()).toMatch(pattern);
  });
  it("falls back without it, and two nonces differ", () => {
    vi.stubGlobal("crypto", {});
    const a = newNonce();
    const b = newNonce();
    expect(a).toMatch(pattern);
    expect(b).toMatch(pattern);
    expect(a).not.toBe(b);
  });
});

describe("readStatus: the room's status line is a key from a closed set and a time left, or nothing", () => {
  it("reads the one key this build knows, with whole seconds capped at the server's own limit", () => {
    expect(readStatus({ key: "checking", seconds_left: 42 })).toEqual({ key: "checking", secondsLeft: 42 });
    expect(readStatus({ key: "checking", seconds_left: 41.9 })).toEqual({ key: "checking", secondsLeft: 41 });
    expect(readStatus({ key: "checking", seconds_left: 99999 })).toEqual({ key: "checking", secondsLeft: 180 });
  });
  it("fails safe: an unknown key, a missing or non-positive time, or a shape that is not a status is none (and words are never taken from it)", () => {
    for (const bad of [null, undefined, "checking", 3, [], {}, { key: "typing", seconds_left: 5 }, { key: "checking" }, { key: "checking", seconds_left: 0 },
      { key: "checking", seconds_left: -1 }, { key: "checking", seconds_left: "5" }, { key: "checking", seconds_left: NaN }, { key: ["checking"], seconds_left: 5 }]) {
      expect(readStatus(bad)).toBeNull();
    }
    expect(readStatus({ key: "checking", seconds_left: 5, text: "<script>" })).toEqual({ key: "checking", secondsLeft: 5 });
  });
  it("is counted down by the browser's own clock from the moment it was read", () => {
    expect(statusFrom({ key: "checking", secondsLeft: 30 }, 1_000)).toEqual({ key: "checking", until: 31_000 });
    expect(statusFrom(null, 1_000)).toBeNull();
  });
});

describe("the chat's own routes for photos that wait", () => {
  it("a 429 on a message carries the server's Retry-After, so a photo's message waits as long as it was told", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json", "Retry-After": "12" } })));
    const error = await postChatMessage({ text: "", addressed: true, client_nonce: "w-1", attachments: ["a".repeat(32)] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 429, message: "rate_limited", payload: { retry_after: 12 } });
  });

  it("an upload is let go with DELETE, and only a well-formed id ever becomes a request", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await deleteChatAttachment("../etc/passwd");
    expect(fetchMock).not.toHaveBeenCalled();
    await deleteChatAttachment("b".repeat(32));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/chat/attachments/${"b".repeat(32)}`);
    expect(init.method).toBe("DELETE");
  });
});

describe("the room's Bot behavior (spec D11): the browser's copy of the one rule", () => {
  const ok = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));

  it("absent is default; the three values are themselves; anything else that IS there is quiet, the most restrictive", () => {
    expect(resolveBotBehavior(undefined)).toBe("default");
    expect(resolveBotBehavior(null)).toBe("default");
    for (const value of BOT_BEHAVIORS) expect(resolveBotBehavior(value)).toBe(value);
    for (const odd of ["", "Judge", " judge", "loud", 0, 1, true, {}, [], ["judge"]]) expect(resolveBotBehavior(odd)).toBe("quiet");
  });

  it("reads the value from the one key the route serves, and nothing else it might carry", async () => {
    vi.stubGlobal("fetch", ok({ bot_behavior: "judge", status: { key: "checking" } }));
    expect(await getBotBehavior()).toBe("judge");
    vi.stubGlobal("fetch", ok({ bot_behavior: "chatty" }));
    expect(await getBotBehavior()).toBe("quiet");
    vi.stubGlobal("fetch", ok({}));
    expect(await getBotBehavior()).toBe("default");
  });

  it("a read that fails THROWS (a 404 from a site before the setting, a refusal, no network): it is never turned into `default`, so a failed refresh cannot move a quiet room to ON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>not found</html>", { status: 404 })));
    await expect(getBotBehavior()).rejects.toMatchObject({ status: 404 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "internal_error" }), { status: 500, headers: { "content-type": "application/json" } })));
    await expect(getBotBehavior()).rejects.toMatchObject({ status: 500 });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await expect(getBotBehavior()).rejects.toThrow();
  });

  it("a write is a PUT of exactly one key, and a value the page does not know is never sent", async () => {
    const fetchMock = ok({ bot_behavior: "judge" });
    vi.stubGlobal("fetch", fetchMock);
    expect(await putBotBehavior("judge")).toBe("judge");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/chat/settings");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ bot_behavior: "judge" });
    fetchMock.mockClear();
    await expect(putBotBehavior("loud" as never)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a refused write (a member, 403) throws, so the page can say it was not saved", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "organizer_only" }), { status: 403, headers: { "content-type": "application/json" } })));
    await expect(putBotBehavior("quiet")).rejects.toMatchObject({ status: 403, message: "organizer_only" });
  });
});

describe("D-7 reply: the quote a row carries", () => {
  const quote = { seq: 3, author_kind: "member", author: "bat", text: "Dinner at 8" };

  it("reads a quote of a readable original, and an unavailable one with nothing else", () => {
    expect(readRow({ ...base, reply_to: quote })?.replyTo).toEqual({ seq: 3, author_kind: "member", author: "bat", text: "Dinner at 8", attached: false });
    expect(readRow({ ...base, reply_to: { ...quote, author_kind: "companion", author: null, text: "", attached: true } })?.replyTo)
      .toEqual({ seq: 3, author_kind: "companion", author: null, text: "", attached: true });
    expect(readRow({ ...base, reply_to: { unavailable: true, seq: 99, text: "leaked" } })?.replyTo).toEqual({ unavailable: true }); // nothing but the marker is kept
  });

  it("fails safe: a value the page does not understand is no quote, and a row without one has no replyTo", () => {
    for (const bad of [null, "x", 3, [], {}, { ...quote, seq: 0 }, { ...quote, seq: "3" }, { ...quote, text: 4 }, { ...quote, author_kind: "organizer-note" }, { unavailable: "true" }]) {
      expect(readQuote(bad)).toBeNull();
      expect(readRow({ ...base, reply_to: bad })).not.toHaveProperty("replyTo");
    }
    expect(readRow(base)).not.toHaveProperty("replyTo");
  });

  it("keeps at most 200 characters of the line, whatever it was sent", () => {
    const long = readQuote({ ...quote, text: "x".repeat(900) });
    expect(long && !long.unavailable ? long.text.length : 0).toBe(200);
  });

  it("postChatMessage sends reply_to_seq only when there is one", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(base), { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await postChatMessage({ text: "a", addressed: true, client_nonce: "n1", reply_to_seq: 7 });
    await postChatMessage({ text: "b", addressed: true, client_nonce: "n2" });
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)));
    expect(bodies[0]).toMatchObject({ reply_to_seq: 7 });
    expect(bodies[1]).not.toHaveProperty("reply_to_seq");
  });
});

describe("private conversations (S2): what the browser takes from the site and what it sends", () => {
  const parties = [{ username: "avi", name: "אבי", name_en: "Avi" }, { username: "bat", name: null, name_en: "Bat" }];

  it("a room row carries nothing private; a private row carries exactly the conversation, its people and the companion flag the site served", () => {
    expect(readRow(base)).not.toHaveProperty("private");
    expect(readRow({ ...base, private: true, conversation_id: 7, parties, with_bot: true })?.private).toEqual({ conversationId: 7, parties, withBot: true });
  });

  it("fails safe: a row that names a conversation is private even without the flag; one with no usable id is private with no id (never the room's, never an audience)", () => {
    expect(readRow({ ...base, conversation_id: 7, parties })?.private?.conversationId).toBe(7);
    for (const id of [null, 0, -3, 1.5, "7", {}]) {
      const row = readRow({ ...base, private: true, conversation_id: id, parties: [], with_bot: false });
      expect(row?.private, `id ${JSON.stringify(id)}`).toEqual({ conversationId: null, parties: [], withBot: false });
    }
  });

  it("people that are not well-formed are dropped, never guessed", () => {
    const row = readRow({ ...base, private: true, conversation_id: 7, parties: [null, "x", { username: "" }, { username: 5 }, { username: "bat", name: 3 }] });
    expect(row?.private?.parties).toEqual([{ username: "bat", name: null, name_en: null }]);
  });

  it("a send names the conversation id it was given, and a room send names none", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ...base, private: true, conversation_id: 7, parties }), { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await postChatMessage({ text: "hi", addressed: false, client_nonce: "w-1", conversation_id: 7 });
    await postChatMessage({ text: "hi", addressed: false, client_nonce: "w-2" });
    const sent = fetchMock.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)));
    expect(sent[0]).toMatchObject({ conversation_id: 7 });
    expect(sent[1]).not.toHaveProperty("conversation_id");
  });

  it("opening sends the others and the companion flag, and returns the site's conversation; an answer with no id is refused", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 12, parties, with_bot: false, started_at: "a", last_used_at: "b" }), { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const conversation = await openConversation(["bat"], false);
    expect(conversation).toMatchObject({ id: 12, with_bot: false });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ parties: ["bat"], with_bot: false });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ parties }), { status: 200, headers: { "content-type": "application/json" } })));
    await expect(openConversation(["bat"], false)).rejects.toThrow();
  });

  it("the list keeps the site's order and drops an entry with no usable id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ conversations: [{ id: 9, parties, with_bot: false }, { id: "x", parties }, { id: 4, parties, with_bot: true }] }), { status: 200, headers: { "content-type": "application/json" } })));
    expect((await getConversations()).map((c) => c.id)).toEqual([9, 4]);
  });
});
