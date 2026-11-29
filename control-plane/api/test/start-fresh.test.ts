import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { asksToStartFresh, couldAskToStartFresh, SESSION_RESET_WIRE_TEXT } from "../src/relay/start-fresh.js";

const ctx = { assistantNames: ["Rio", "ריו"], botUsername: "Kinerary_bot" };

describe("asksToStartFresh - the command", () => {
  test("/new and /reset, with or without an argument, are the command", () => {
    for (const text of ["/new", "/NEW", "/reset", " /new ", "/new my title", "/reset now"]) {
      assert.deepEqual(asksToStartFresh(text, ctx), { via: "command", namedAssistant: false }, text);
    }
  });

  test("an @suffix is accepted only when it is this bot's own", () => {
    assert.equal(asksToStartFresh("/new@Kinerary_bot", ctx)?.via, "command");
    assert.equal(asksToStartFresh("/new@kinerary_bot", ctx)?.via, "command", "usernames are not case-sensitive");
    assert.equal(asksToStartFresh("/new@SomeOtherBot", ctx), null, "another bot's command is not ours");
    assert.equal(asksToStartFresh("/reset@SomeOtherBot now", ctx), null);
    // Without a known handle a suffixed command cannot be shown to be ours.
    assert.equal(asksToStartFresh("/new@Kinerary_bot", { assistantNames: ["Rio"] }), null);
  });

  test("a different command, or a longer word, is not it", () => {
    for (const text of ["/newish", "/help", "/renew", "/app", "/news", "/new_trip", "new", "reset"]) {
      assert.equal(asksToStartFresh(text, ctx), null, text);
    }
  });

  test("a name or @mention in front of the command counts as naming the assistant", () => {
    assert.deepEqual(asksToStartFresh("Rio /new", ctx), { via: "command", namedAssistant: true });
    assert.deepEqual(asksToStartFresh("@Kinerary_bot /reset", ctx), { via: "command", namedAssistant: true });
    assert.equal(asksToStartFresh("Rio /new and also tell me the weather", ctx), null);
  });
});

describe("asksToStartFresh - the plain words, a closed list", () => {
  test("English phrases, with polite glue and the assistant's name", () => {
    for (const text of [
      "start fresh", "Start over", "forget this conversation", "please forget our conversation", "new conversation",
      "can you start a new conversation?", "let's start fresh", "reset the chat", "Rio, start over please", "start from scratch",
    ]) {
      assert.equal(asksToStartFresh(text, ctx)?.via, "words", text);
    }
  });

  test("Hebrew phrases", () => {
    for (const text of [
      "שיחה חדשה", "נתחיל שיחה חדשה", "תתחיל שיחה חדשה בבקשה", "תשכח את השיחה הזאת", "תשכחי מהשיחה", "אפס את השיחה",
      "ריו, שיחה חדשה", "התחלה חדשה",
    ]) {
      assert.equal(asksToStartFresh(text, ctx)?.via, "words", text);
    }
  });

  test("near misses are NOT a request - a sentence that contains the words, or a bare 'from the beginning'", () => {
    for (const text of [
      "מההתחלה", "נתחיל מההתחלה", "go through the plan from the beginning", "start over the itinerary for day two",
      "I want to start a new conversation with the hotel", "what is a fresh start in Hebrew", "forget it", "forget",
      "הוא ביקש שיחה חדשה עם המלון", "תשכח מהמסעדה", "new", "fresh", "שיחה", "start", "clear", "the conversation was long",
      "forget the conversation we had about the hotel",
    ]) {
      assert.equal(asksToStartFresh(text, ctx), null, text);
    }
  });

  test("another person's name in front is not the assistant's", () => {
    assert.equal(asksToStartFresh("Dana start fresh", ctx), null);
  });

  test("the wire text is exactly /new", () => {
    assert.equal(SESSION_RESET_WIRE_TEXT, "/new");
  });
});

describe("couldAskToStartFresh - the cheap pre-check", () => {
  test("lets an ordinary sentence through to nothing, and a candidate through to the full check", () => {
    assert.equal(couldAskToStartFresh("what time is our flight?"), false);
    assert.equal(couldAskToStartFresh("start fresh"), true);
    assert.equal(couldAskToStartFresh("תתחיל שיחה חדשה"), true);
    assert.equal(couldAskToStartFresh(""), false);
    assert.equal(couldAskToStartFresh("a very long message ".repeat(10) + "start fresh"), false);
  });
});
