/**
 * Web chat S6, the room's turn queue (relay/web/rooms.ts). No database, no network: the gate, the push and the site are fakes, and
 * time is a number the test moves. Each test starts with the criterion it pins.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { WireMessageEvent } from "../src/relay/protocol.js";
import { WebRoom, WebRooms, type AckResult, type GateResult, type RoomRow } from "../src/relay/web/rooms.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label: string, ms = 1500): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${label}`);
    await wait(5);
  }
}

const row = (seq: number, over: Partial<RoomRow> = {}): RoomRow => ({ seq, author: "maya", displayName: "Maya", text: `m${seq}`, createdAtMs: 1_000_000, ...over });
const eventOf = (seq: number): WireMessageEvent => ({
  text: `m${seq}`, message_type: "text", message_id: String(seq),
  source: { platform: "telegram", chat_id: "web_x@r", chat_type: "group", chat_name: null, user_id: "webu_1", user_name: "Maya", thread_id: "room", chat_topic: null, profile: "gw" },
});

/** A room over fakes that record every step in one ordered journal. */
function fixture(options: { reachable?: boolean; pushOk?: () => boolean; gate?: (row: RoomRow) => GateResult; ack?: () => AckResult; holdMs?: number; maxAgeMs?: number; retryMs?: number } = {}) {
  const journal: string[] = [];
  const state = { reachable: options.reachable ?? true, pushOk: options.pushOk ?? (() => true), clock: 1_000_000, gateCalls: 0 };
  const room = new WebRoom({
    chatId: "web_x@r", tripId: "trip_1",
    canReach: () => state.reachable,
    gate: async (r) => { state.gateCalls += 1; journal.push(`gate:${r.seq}`); return options.gate ? options.gate(r) : { kind: "event", event: eventOf(r.seq), explicit: true }; },
    hold: (r) => { journal.push(`hold:${r.seq}`); },
    push: (event) => { const ok = state.pushOk(); journal.push(`push:${event.message_id}:${ok}`); return ok; },
    ack: async (seq) => { journal.push(`ack:${seq}`); return options.ack ? options.ack() : "delivered"; },
    mark: async (seq, s) => { journal.push(`mark:${seq}:${s}`); },
    log: () => {},
    now: () => state.clock,
    holdMs: options.holdMs ?? 60_000, maxAgeMs: options.maxAgeMs ?? 600_000, retryMs: options.retryMs ?? 10,
  });
  return { room, journal, state };
}

describe("AC-24a: at most one turn per room in flight; the next goes after the companion's send, in the order written", () => {
  test("three addressed rows: only the first is pushed; each companion send releases the next, in order", async () => {
    const { room, journal } = fixture();
    for (const seq of [1, 2, 3]) room.enqueue({ kind: "turn", row: row(seq) });
    await until(() => journal.includes("ack:1"), "turn 1 acked");
    await wait(30);
    assert.deepEqual(journal, ["gate:1", "push:1:true", "ack:1"], "turn 2 and 3 wait: the gate is not even spent on them");
    assert.equal(room.inFlightSeq, 1);
    room.replied();
    await until(() => journal.includes("ack:2"), "turn 2 acked");
    await wait(30);
    assert.deepEqual(journal.slice(3), ["mark:1:answered", "gate:2", "push:2:true", "ack:2"], "turn 1 is settled before turn 2 goes");
    room.replied();
    await until(() => journal.includes("ack:3"), "turn 3 acked");
    assert.deepEqual(journal.filter((entry) => entry.startsWith("push:")), ["push:1:true", "push:2:true", "push:3:true"]);
  });

  test("a turn nobody answers is marked unanswered after the hold, and the next goes then", async () => {
    const { room, journal } = fixture({ holdMs: 60 });
    room.enqueue({ kind: "turn", row: row(1) });
    room.enqueue({ kind: "turn", row: row(2) });
    await until(() => journal.includes("ack:2"), "turn 2 released by the timer");
    assert.ok(journal.indexOf("mark:1:unanswered") > journal.indexOf("ack:1"));
    assert.ok(journal.indexOf("mark:1:unanswered") < journal.indexOf("push:2:true"), "unanswered is set before the next goes");
  });

  test("the companion's send arriving during the ack still releases, but only after the ack has landed (answered is only reachable from delivered)", async () => {
    let finishAck: (() => void) | null = null;
    const journal: string[] = [];
    const room = new WebRoom({
      chatId: "c", tripId: "t", canReach: () => true,
      gate: async (r) => ({ kind: "event", event: eventOf(r.seq), explicit: true }),
      hold: () => {}, push: (e) => { journal.push(`push:${e.message_id}`); return true; },
      ack: (seq) => new Promise<AckResult>((resolve) => { journal.push(`ack-start:${seq}`); finishAck = () => { journal.push(`ack-end:${seq}`); resolve("delivered"); }; }),
      mark: async () => {}, log: () => {}, holdMs: 60_000, retryMs: 10,
    });
    room.enqueue({ kind: "turn", row: row(1, { createdAtMs: Date.now() }) });
    room.enqueue({ kind: "turn", row: row(2, { createdAtMs: Date.now() }) });
    await until(() => journal.includes("ack-start:1"), "ack started");
    room.replied();
    await wait(30);
    assert.ok(!journal.includes("push:2"), "turn 2 does not go while turn 1's ack is outstanding");
    finishAck!();
    await until(() => journal.includes("push:2"), "turn 2 after the ack");
  });

  test("a send for a room with nothing in flight does nothing (a proactive message is not a release)", async () => {
    const { room, journal } = fixture();
    room.replied();
    room.enqueue({ kind: "turn", row: row(1) });
    await until(() => journal.includes("ack:1"), "acked");
    assert.deepEqual(journal, ["gate:1", "push:1:true", "ack:1"]);
  });
});

describe("a released row is settled at the site, whatever the companion did", () => {
  test("a send settles the in-flight row as answered, after its ack (the site's own answered move needs a reply_to_seq on a DELIVERED row)", async () => {
    const { room, journal } = fixture();
    room.enqueue({ kind: "turn", row: row(1) });
    await until(() => journal.includes("ack:1"), "acked");
    room.replied("sent");
    await until(() => journal.includes("mark:1:answered"), "settled");
    assert.ok(journal.indexOf("mark:1:answered") > journal.indexOf("ack:1"));
  });

  test("silence (the sentinel, the leak filter, the moments guard) settles it as unanswered, so the member is not left on 'the companion is writing'", async () => {
    const { room, journal } = fixture();
    room.enqueue({ kind: "turn", row: row(1) });
    await until(() => journal.includes("ack:1"), "acked");
    room.replied("silent");
    await until(() => journal.includes("mark:1:unanswered"), "settled");
  });

  test("a send that overtakes a slow ack is still settled, and only after the ack", async () => {
    let finishAck: (() => void) | null = null;
    const journal: string[] = [];
    const room = new WebRoom({
      chatId: "c", tripId: "t", canReach: () => true,
      gate: async (r) => ({ kind: "event", event: eventOf(r.seq), explicit: true }),
      hold: () => {}, push: () => true,
      ack: (seq) => new Promise<AckResult>((resolve) => { finishAck = () => { journal.push(`ack-end:${seq}`); resolve("delivered"); }; }),
      mark: async (seq, s) => { journal.push(`mark:${seq}:${s}`); }, log: () => {}, holdMs: 60_000, retryMs: 10,
    });
    room.enqueue({ kind: "turn", row: row(1, { createdAtMs: Date.now() }) });
    await until(() => finishAck !== null, "ack started");
    room.replied("sent");
    await wait(30);
    assert.deepEqual(journal, [], "nothing is settled while the ack is outstanding");
    finishAck!();
    await until(() => journal.includes("mark:1:answered"), "settled after the ack");
    assert.deepEqual(journal, ["ack-end:1", "mark:1:answered"]);
  });

  test("a turn that was settled by the companion is not marked unanswered by the hold timer", async () => {
    const { room, journal } = fixture({ holdMs: 60 });
    room.enqueue({ kind: "turn", row: row(1) });
    await until(() => journal.includes("ack:1"), "acked");
    room.replied("sent");
    await wait(150);
    assert.ok(!journal.includes("mark:1:unanswered"));
  });
});

describe("AC-24: the switch is read before a turn is gated, not only at the trip-list refresh", () => {
  test("a switch turned off while rows wait delivers nothing and gates nothing; on again, they go", async () => {
    let on = false;
    const journal: string[] = [];
    const room = new WebRoom({
      chatId: "c", tripId: "t", canReach: () => true, enabled: async () => on,
      gate: async (r) => { journal.push(`gate:${r.seq}`); return { kind: "event", event: eventOf(r.seq), explicit: true }; },
      hold: () => {}, push: (e) => { journal.push(`push:${e.message_id}`); return true; },
      ack: async () => "delivered", mark: async () => {}, log: () => {}, holdMs: 60_000, retryMs: 10,
    });
    room.enqueue({ kind: "turn", row: row(1, { createdAtMs: Date.now() }) });
    await wait(80);
    assert.deepEqual(journal, []);
    on = true;
    await until(() => journal.includes("push:1"), "delivered once on");
    assert.deepEqual(journal, ["gate:1", "push:1"]);
  });
});

describe("AC-19, AC-21: no ack without a delivery; a row older than ten minutes is never pushed", () => {
  test("AC-19: pushInbound false -> no ack, the row stays, the SAME built event is retried and the gate is not run again", async () => {
    let allow = false;
    const { room, journal, state } = fixture({ pushOk: () => allow });
    room.enqueue({ kind: "turn", row: row(1) });
    await until(() => journal.filter((e) => e.startsWith("push:")).length >= 3, "three failed pushes");
    assert.ok(!journal.some((e) => e.startsWith("ack:")), "nothing acknowledged while the push fails");
    assert.equal(state.gateCalls, 1, "the gate ran once, however many times the push was retried");
    allow = true;
    await until(() => journal.includes("ack:1"), "acked once the push works");
    assert.equal(state.gateCalls, 1);
  });

  test("AC-19: a companion that is not connected is not even gated, and nothing is acknowledged or marked", async () => {
    const { room, journal, state } = fixture({ reachable: false });
    room.enqueue({ kind: "turn", row: row(1) });
    await wait(80);
    assert.deepEqual(journal, []);
    state.reachable = true;
    await until(() => journal.includes("ack:1"), "delivered when it connects");
    assert.deepEqual(journal, ["gate:1", "push:1:true", "ack:1"]);
  });

  test("AC-21: a row already older than ten minutes is never gated or pushed; it is marked expired", async () => {
    const { room, journal, state } = fixture();
    room.enqueue({ kind: "turn", row: row(1, { createdAtMs: state.clock - 600_001 }) });
    await until(() => journal.includes("mark:1:expired"), "expired");
    assert.deepEqual(journal, ["mark:1:expired"]);
  });

  test("AC-21: a row that ages out WHILE it waits behind the slot is never pushed", async () => {
    const { room, journal, state } = fixture({ maxAgeMs: 600_000 });
    room.enqueue({ kind: "turn", row: row(1, { createdAtMs: state.clock }) });
    room.enqueue({ kind: "turn", row: row(2, { createdAtMs: state.clock }) });
    await until(() => journal.includes("ack:1"), "turn 1 acked");
    state.clock += 601_000;
    room.replied();
    await until(() => journal.includes("mark:2:expired"), "turn 2 expired at push time");
    assert.ok(!journal.includes("push:2:true") && !journal.includes("gate:2"), "neither gated nor pushed");
  });

  test("an ack that answers 'late' (the site expired the row first) is not retried and does not block the room", async () => {
    const { room, journal } = fixture({ ack: () => "late" });
    room.enqueue({ kind: "turn", row: row(1) });
    room.enqueue({ kind: "turn", row: row(2) });
    await until(() => journal.includes("ack:1"), "acked");
    room.replied();
    await until(() => journal.includes("ack:2"), "turn 2 goes");
    assert.equal(journal.filter((e) => e === "ack:1").length, 1);
  });

  test("a gate that refuses (anything but an event) forwards nothing and marks the row expired, so the member is not left on 'sending'", async () => {
    const { room, journal } = fixture({ gate: () => ({ kind: "refused", reason: "ROUTE_MISMATCH" }) });
    room.enqueue({ kind: "turn", row: row(1) });
    await until(() => journal.includes("mark:1:expired"), "marked");
    assert.deepEqual(journal, ["gate:1", "mark:1:expired"]);
  });
});

describe("AC-22: context rows are held, never pushed, and applied in the order the site gave them", () => {
  test("a context row is held and never gated or pushed", async () => {
    const { room, journal } = fixture();
    room.enqueue({ kind: "context", row: row(1) });
    await until(() => journal.includes("hold:1"), "held");
    assert.deepEqual(journal, ["hold:1"]);
  });

  test("a context row written AFTER a queued turn does not lead that turn's overheard block", async () => {
    const { room, journal } = fixture();
    room.enqueue({ kind: "turn", row: row(1) });
    room.enqueue({ kind: "turn", row: row(2) });
    room.enqueue({ kind: "context", row: row(3) });
    await until(() => journal.includes("ack:1"), "turn 1");
    await wait(30);
    assert.ok(!journal.includes("hold:3"), "row 3 waits behind turn 2, as it was written after it");
    room.replied();
    await until(() => journal.includes("hold:3"), "held after turn 2 is gated");
    assert.ok(journal.indexOf("gate:2") < journal.indexOf("hold:3"));
  });

  test("a context row written BEFORE a turn is held first, so the turn's gate carries it", async () => {
    const { room, journal } = fixture();
    room.enqueue({ kind: "context", row: row(1) });
    room.enqueue({ kind: "turn", row: row(2) });
    await until(() => journal.includes("ack:2"), "turn");
    assert.deepEqual(journal.slice(0, 2), ["hold:1", "gate:2"]);
  });
});

describe("a stopped room does nothing, and the registry", () => {
  test("stop clears the queue and the timers: nothing is pushed afterwards", async () => {
    const { room, journal, state } = fixture({ reachable: false });
    room.enqueue({ kind: "turn", row: row(1) });
    room.stop();
    state.reachable = true;
    await wait(60);
    assert.deepEqual(journal, []);
    room.enqueue({ kind: "turn", row: row(2) });
    await wait(30);
    assert.deepEqual(journal, [], "a stopped room takes nothing");
  });

  test("WebRooms: replied reaches the room by chat id only; dropping a room stops it", async () => {
    const rooms = new WebRooms();
    const { room, journal } = fixture();
    rooms.set(room);
    room.enqueue({ kind: "turn", row: row(1) });
    room.enqueue({ kind: "turn", row: row(2) });
    await until(() => journal.includes("ack:1"), "turn 1");
    rooms.replied("web_other@r");
    await wait(30);
    assert.ok(!journal.includes("push:2:true"), "another room's send is not this room's release");
    rooms.replied("web_x@r");
    await until(() => journal.includes("ack:2"), "turn 2");
    rooms.drop("web_x@r");
    assert.equal(rooms.get("web_x@r"), undefined);
  });
});

// D11 / AC-53: a switch-off row the gate forwards (`local`) is promoted local -> delivered at the site, then settled like a turn.
describe("AC-53: a forwarded local row is promoted, then settled; one that is not forwarded is never touched", () => {
  function localFixture(options: { promote?: (seq: number) => Promise<boolean>; noPromote?: boolean; gate?: () => "event" | "held" | "passed"; holdMs?: number } = {}) {
    const journal: string[] = [];
    const room = new WebRoom({
      chatId: "web_x@r", tripId: "trip_1", canReach: () => true,
      gate: async (r) => ({ kind: "event", event: eventOf(r.seq), explicit: true }),
      gateLocal: async (r) => {
        const verdict = options.gate ? options.gate() : "event";
        journal.push(`gateLocal:${r.seq}:${verdict}`);
        return verdict === "event" ? { kind: "event", event: eventOf(r.seq), explicit: false } : verdict === "held" ? { kind: "held" } : { kind: "passed", reason: "NOT_ADDRESSED" };
      },
      hold: (r) => { journal.push(`hold:${r.seq}`); },
      push: (e) => { journal.push(`push:${e.message_id}`); return true; },
      ack: async (seq) => { journal.push(`ack:${seq}`); return "delivered"; },
      mark: async (seq, s) => { journal.push(`mark:${seq}:${s}`); },
      ...(options.noPromote ? {} : { promote: async (seq: number) => { journal.push(`promote:${seq}`); return options.promote ? options.promote(seq) : true; } }),
      log: () => {}, holdMs: options.holdMs ?? 60_000, retryMs: 10,
    });
    return { room, journal };
  }
  const local = (seq: number) => ({ kind: "local" as const, row: row(seq, { createdAtMs: Date.now() }), mode: "judge" as const });

  test("promote goes after the push and before anything else; the companion's reply then settles it answered, and only then does the next turn go", async () => {
    const { room, journal } = localFixture();
    room.enqueue(local(1));
    room.enqueue({ kind: "turn", row: row(2, { createdAtMs: Date.now() }) });
    await until(() => journal.includes("promote:1"), "promoted");
    await wait(30);
    assert.deepEqual(journal, ["gateLocal:1:event", "push:1", "promote:1"], "no ack for a local row, and the next turn waits for the slot");
    room.replied("sent");
    await until(() => journal.includes("ack:2"), "next turn acked");
    assert.deepEqual(journal.slice(3, 4), ["mark:1:answered"]);
    assert.ok(journal.indexOf("mark:1:answered") < journal.indexOf("push:2"));
    assert.ok(!journal.includes("ack:1"));
  });

  test("a reply that arrives while the promotion is outstanding is settled after it (answered is only reachable from delivered)", async () => {
    let land: (() => void) | null = null;
    const { room, journal } = localFixture({ promote: () => new Promise<boolean>((resolve) => { land = () => resolve(true); }) });
    room.enqueue(local(1));
    await until(() => journal.includes("promote:1"), "promotion started");
    room.replied("sent");
    await wait(30);
    assert.ok(!journal.some((j) => j.startsWith("mark:")), "nothing is settled before the promotion has landed");
    land!();
    await until(() => journal.includes("mark:1:answered"), "settled after the promotion");
  });

  test("a silence settles a promoted local row as unanswered and releases the slot; the hold does the same", async () => {
    const quiet = localFixture();
    quiet.room.enqueue(local(1));
    await until(() => quiet.journal.includes("promote:1"), "promoted");
    quiet.room.replied("silent");
    await until(() => quiet.journal.includes("mark:1:unanswered"), "a silence is unanswered");
    const held = localFixture({ holdMs: 60 });
    held.room.enqueue(local(1));
    held.room.enqueue({ kind: "turn", row: row(2, { createdAtMs: Date.now() }) });
    await until(() => held.journal.includes("ack:2"), "the hold released the slot", 3000);
    assert.ok(held.journal.indexOf("mark:1:unanswered") < held.journal.indexOf("push:2"));
  });

  test("a row the site refused to promote (an older site) is never settled: no move that could only be refused, and the slot still works", async () => {
    const { room, journal } = localFixture({ promote: async () => false });
    room.enqueue(local(1));
    room.enqueue({ kind: "turn", row: row(2, { createdAtMs: Date.now() }) });
    await until(() => journal.includes("promote:1"), "tried");
    room.replied("sent");
    await until(() => journal.includes("ack:2"), "slot released by the reply");
    assert.ok(!journal.some((j) => j.startsWith("mark:1")), "no move for a row that is still local at the site");
  });

  test("a relay wired without a promotion behaves as before D11: no state move for a local row at all", async () => {
    const { room, journal } = localFixture({ noPromote: true, holdMs: 60 });
    room.enqueue(local(1));
    room.enqueue({ kind: "turn", row: row(2, { createdAtMs: Date.now() }) });
    await until(() => journal.includes("ack:2"), "released by the hold", 3000);
    assert.ok(!journal.some((j) => j.startsWith("promote:") || j.startsWith("mark:1")));
  });

  test("a held row and a row the gate passes on are never promoted, and a promotion that throws costs the room nothing", async () => {
    for (const verdict of ["held", "passed"] as const) {
      const { room, journal } = localFixture({ gate: () => verdict });
      room.enqueue(local(1));
      await until(() => journal.some((j) => j.startsWith("gateLocal:")), verdict);
      await wait(30);
      assert.ok(!journal.some((j) => j.startsWith("promote:") || j.startsWith("push:") || j.startsWith("mark:")), verdict);
    }
    const { room, journal } = localFixture({ promote: async () => { throw new Error("boom"); } });
    room.enqueue(local(1));
    room.enqueue({ kind: "turn", row: row(2, { createdAtMs: Date.now() }) });
    await until(() => journal.includes("promote:1"), "tried");
    room.replied("sent");
    await until(() => journal.includes("ack:2"), "the room carries on");
  });
});
