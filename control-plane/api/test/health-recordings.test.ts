/**
 * The relay's two health recordings for the owner's pages (x-owner-f7-operations.md, section 6), without a database: a recording is
 * fire-and-forget and never changes what the relay does (AC-F7-3, "a failed count never changes what the sender is told").
 * The same recordings against a real database, and as the Live page reads them, are in owner-live-f7-recordings-db.test.ts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { DocumentStoreError, type DocumentBlobStore } from "../src/document-store.js";
import { HealthRecordings, RETRY_AFTER_MISSING_MS, channelOf, recordedDocumentStore, reportSystemSendRefusal, safeErrorCode } from "../src/relay/health-recordings.js";
import { RelayConnector } from "../src/relay/connector.js";
import { makeUpgradeToken } from "../src/relay/protocol.js";
import type { ChatRoute } from "../src/relay/outbound-scope.js";
import { systemSendPolicy } from "../src/system-sends.js";
import { RecordingTelegram } from "./support/whatsapp-relay-harness.js";

interface Call { sql: string; params: unknown[] }
/** A pool whose connections record what they are asked and answer as the test says. */
function fakePool(onQuery: (sql: string, params: unknown[]) => { rowCount?: number } | Error | undefined = () => undefined, connectError?: () => Error) {
  const calls: Call[] = [];
  let connects = 0;
  const pool = {
    async connect() {
      connects += 1;
      if (connectError) throw connectError();
      await new Promise((r) => setImmediate(r)); // a real connection takes a turn: a burst can pile up behind it
      return {
        async query(sql: string, params: unknown[] = []) {
          calls.push({ sql, params });
          if (/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql)) return { rowCount: 0, rows: [] };
          const answer = onQuery(sql, params);
          if (answer instanceof Error) throw answer;
          return { rowCount: answer?.rowCount ?? 1, rows: [] };
        },
        release() {},
      };
    },
  };
  return { pool: pool as never, calls, connects: () => connects };
}
const pgError = (code: string, message = "boom") => Object.assign(new Error(message), { code });
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
const writes = (calls: Call[]) => calls.filter((c) => /INSERT INTO control_plane.system_send_refusals/.test(c.sql));

describe("refused system sends are counted by UTC day and channel, in codes", () => {
  test("one upsert per channel, the database's own UTC day, and an unknown channel is `other`", async () => {
    const f = fakePool();
    const recordings = new HealthRecordings(f.pool, () => {});
    recordings.systemSendRefused("whatsapp");
    await settle();
    recordings.systemSendRefused("a-service-nobody-named");
    await settle();
    const [first, second] = writes(f.calls);
    assert.match(first!.sql, /ON CONFLICT \(day, channel\) DO UPDATE SET count = control_plane\.system_send_refusals\.count \+ EXCLUDED\.count/);
    assert.match(first!.sql, /\(now\(\) AT TIME ZONE 'utc'\)::date/);
    assert.deepEqual(first!.params, ["whatsapp", 1]);
    assert.deepEqual(second!.params, ["other", 1]);
    assert.equal(channelOf("telegram"), "telegram");
    assert.equal(channelOf("web"), "web");
    assert.equal(channelOf("other"), "other");
    assert.equal(channelOf(""), "other");
  });

  test("a burst is one write in flight, not a queue on the pool, and no count is lost", async () => {
    const f = fakePool();
    const recordings = new HealthRecordings(f.pool, () => {});
    for (let i = 0; i < 50; i += 1) recordings.systemSendRefused("whatsapp");
    await settle();
    const total = writes(f.calls).reduce((n, c) => n + (c.params[1] as number), 0);
    assert.equal(total, 50);
    assert.ok(f.connects() <= 2, `a burst of 50 used ${f.connects()} connections`);
  });

  test("a write that fails is logged once with a code, never the error's text, and never throws", async () => {
    const lines: string[] = [];
    const f = fakePool(() => pgError("57P01", "terminating connection to postgres://relay:hunter2@db.internal:5432/control_plane"));
    const recordings = new HealthRecordings(f.pool, (l) => lines.push(l));
    for (let i = 0; i < 5; i += 1) { recordings.systemSendRefused("telegram"); await settle(); }
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0]!, /"safe_error_code":"57P01"/);
    assert.equal(/hunter2|postgres:\/\/|db\.internal/.test(lines[0]!), false);
  });

  test("a refused connection (no pool slot, no database) is the same: caught, one coded line", async () => {
    const lines: string[] = [];
    const recordings = new HealthRecordings(fakePool(undefined, () => Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:5432"), { code: "ECONNREFUSED" })).pool, (l) => lines.push(l));
    recordings.systemSendRefused("web");
    await settle();
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /ECONNREFUSED/);
    assert.equal(lines[0]!.includes("10.0.0.9"), false);
  });

  test("before the migration (42P01): ONE line per process however many refusals, then it asks again after the pause", async () => {
    let now = 1_000_000;
    const lines: string[] = [];
    const f = fakePool(() => pgError("42P01"));
    const recordings = new HealthRecordings(f.pool, (l) => lines.push(l), { now: () => now });
    for (let i = 0; i < 20; i += 1) { recordings.systemSendRefused("whatsapp"); await settle(); }
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0]!, /relay\.health_recording_schema_missing/);
    assert.equal(writes(f.calls).length, 1, "after the first miss it does not ask again for a while");
    now += RETRY_AFTER_MISSING_MS + 1;
    recordings.systemSendRefused("whatsapp");
    await settle();
    assert.equal(writes(f.calls).length, 2, "after the pause it tries again (the migration may have been applied)");
    assert.equal(lines.length, 1, "and says nothing more");
  });

  test("a missing column (42703) is the same quiet miss for the store state", async () => {
    const lines: string[] = [];
    const f = fakePool(() => pgError("42703"));
    const recordings = new HealthRecordings(f.pool, (l) => lines.push(l));
    recordings.noteDocumentStore({ ok: false, reason: "MISSING", detail: "/mnt/secret-share does not exist" });
    for (let i = 0; i < 4; i += 1) await recordings.flushDocumentStore();
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes("secret-share"), false);
  });

  test("reportSystemSendRefusal swallows a sink that throws and one that rejects", async () => {
    const seen: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    try {
      reportSystemSendRefusal("whatsapp", () => { seen.push("threw"); throw new Error("sync"); });
      reportSystemSendRefusal("whatsapp", () => { seen.push("rejected"); return Promise.reject(new Error("async")); });
      reportSystemSendRefusal("whatsapp", null);
      await settle();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(seen, ["threw", "rejected"]);
    assert.deepEqual(unhandled, []);
  });

  test("an error's code for the log is a closed shape, never its message", () => {
    assert.equal(safeErrorCode(pgError("42P01", "relation x does not exist")), "42P01");
    assert.equal(safeErrorCode(new TypeError("password=hunter2")), "TypeError");
    assert.equal(safeErrorCode(Object.assign(new Error("x"), { code: "has spaces and /paths" })), "Error");
    assert.equal(safeErrorCode(null), "UNKNOWN");
  });
});

describe("the document store's state is written on a change, once per beat at most, and only as codes", () => {
  const missing = { ok: false as const, reason: "NO_MARKER" as const, detail: "/srv/volume/.kinerary-document-store is missing — the persistent volume is not mounted here" };

  test("a change is written to the relay's own row; the same result again, and a flush with nothing new, write nothing", async () => {
    const f = fakePool();
    const recordings = new HealthRecordings(f.pool, () => {});
    recordings.noteDocumentStore(missing);
    recordings.noteDocumentStore(missing);
    recordings.noteDocumentStore(missing);
    await recordings.flushDocumentStore();
    await recordings.flushDocumentStore();
    const updates = f.calls.filter((c) => /UPDATE control_plane\.relay_health/.test(c.sql));
    assert.equal(updates.length, 1, "three notes of one result, two beats, one write");
    assert.match(updates[0]!.sql, /WHERE component = 'relay'/);
    assert.deepEqual(updates[0]!.params.slice(0, 2), ["not_ready", "NO_MARKER"]);
    assert.ok(updates[0]!.params[2] instanceof Date);
    assert.equal(JSON.stringify(updates).includes("/srv/volume"), false, "the detail names a path and is never stored");
    recordings.noteDocumentStore({ ok: true, root: "/srv/volume" });
    await recordings.flushDocumentStore();
    const after = f.calls.filter((c) => /UPDATE control_plane\.relay_health/.test(c.sql));
    assert.deepEqual(after[1]!.params.slice(0, 2), ["ready", null]);
    assert.equal(JSON.stringify(after).includes("/srv/volume"), false, "nor the root");
  });

  test("no heartbeat row yet (nothing updated): the result is kept and written at the next beat; a failed write is kept too", async () => {
    let rows = 0;
    let fail = true;
    const f = fakePool((sql) => (/^UPDATE/.test(sql) ? (fail ? pgError("57014") : { rowCount: rows }) : undefined));
    const recordings = new HealthRecordings(f.pool, () => {});
    recordings.noteDocumentStore(missing);
    await recordings.flushDocumentStore(); // the write fails
    fail = false;
    await recordings.flushDocumentStore(); // no row yet
    rows = 1;
    await recordings.flushDocumentStore(); // lands
    await recordings.flushDocumentStore(); // nothing left
    assert.equal(f.calls.filter((c) => /^\s*UPDATE/.test(c.sql)).length, 3);
  });

  test("the store as the relay uses it: results and errors are the inner store's own, and only a readiness result is noted", async () => {
    const f = fakePool();
    const recordings = new HealthRecordings(f.pool, () => {});
    const notReady = new DocumentStoreError("STORE_NOT_READY", "NOT_A_MOUNT: /data is on the container's own filesystem, not a mounted volume");
    const other = new DocumentStoreError("STORE_WRITE_FAILED" as never, "disk quota");
    let mode: "ok" | "notReady" | "other" = "ok";
    const inner = {
      async put() {
        if (mode === "notReady") throw notReady;
        if (mode === "other") throw other;
        return { created: true };
      },
    } as unknown as DocumentBlobStore;
    const wrapped = recordedDocumentStore(inner, recordings);
    assert.deepEqual(await wrapped.put("k", new Uint8Array(1)), { created: true });
    mode = "notReady";
    await assert.rejects(wrapped.put("k", new Uint8Array(1)), (e) => e === notReady, "the very same error");
    mode = "other";
    await assert.rejects(wrapped.put("k", new Uint8Array(1)), (e) => e === other);
    await recordings.flushDocumentStore();
    await recordings.flushDocumentStore();
    const updates = f.calls.filter((c) => /^\s*UPDATE/.test(c.sql));
    assert.deepEqual(updates.map((u) => u.params.slice(0, 2)), [["not_ready", "NOT_A_MOUNT"]], "the last readiness result stands; the other failure was not noted");
  });
});

// ── AC-F7-3, on the real connector: a failed count never changes what the sender is told ──
describe("a refused system send: the same answer, log and counter whether the count is taken, fails or throws", () => {
  const GW = "companion-colmar";
  const SECRET = "test-gateway-secret";
  const WA_GROUP = `wa_${"a".repeat(32)}@g`;
  const route: ChatRoute = { kind: "companion", tripId: "t-colmar", hermesProfile: GW, assistantNames: [], platform: "whatsapp" };

  async function ask(record: ((channel: string) => unknown) | undefined) {
    const lines: string[] = [];
    const whatsappCalls: unknown[] = [];
    const connector = new RelayConnector({
      gatewaySecrets: [SECRET], telegram: new RecordingTelegram(), port: 0, log: (l) => lines.push(l),
      resolveRoute: async (chatId) => (chatId === WA_GROUP ? route : { kind: "unbound" }),
      systemSends: systemSendPolicy({ telegram: true, web: true, whatsapp: false }),
      whatsapp: new Proxy({}, { get: (_t, op) => async () => { whatsappCalls.push(op); return { ok: true, value: { messageId: "x" } }; } }) as never,
      whatsappAddressOf: async () => "100000000000001@lid",
      ...(record ? { recordSystemSendRefusal: record } : {}),
    });
    await connector.listen();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${connector.address}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(GW, SECRET, 300)}` } });
      const frames: Record<string, unknown>[] = [];
      ws.on("message", (raw) => { for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line)); });
      await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
      ws.send(JSON.stringify({ type: "outbound", requestId: "r1", action: { op: "send", chat_id: WA_GROUP, content: "good morning, today's plan" } }) + "\n");
      let reply: Record<string, unknown> | undefined;
      for (let i = 0; i < 300 && !reply; i += 1) { reply = frames.find((f) => f.type === "outbound_result"); await new Promise((r) => setTimeout(r, 10)); }
      ws.close();
      return { reply: reply?.result, line: lines.find((l) => l.includes("relay.system_send_refused")), counter: { ...connector.systemSendRefusals }, whatsappCalls };
    } finally {
      await connector.close();
    }
  }

  test("a counting sink, no sink, a sink that throws and one that rejects: identical reply, log line, counter and no transport call", async () => {
    const counted: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const none = await ask(undefined);
      const counting = await ask((c) => { counted.push(c); });
      const throwing = await ask(() => { throw new Error("recording exploded"); });
      const rejecting = await ask(() => Promise.reject(new Error("recording rejected")));
      await settle();
      assert.deepEqual(none.reply, { success: false, error: "SYSTEM_SEND_NOT_ALLOWED" });
      for (const run of [counting, throwing, rejecting]) {
        assert.deepEqual(run.reply, none.reply, "what the sender is told");
        assert.equal(run.line, none.line, "the log line, byte for byte");
        assert.deepEqual(run.counter, { whatsapp: 1 }, "the in-memory counter");
        assert.deepEqual(run.whatsappCalls, [], "no transport was reached");
      }
      assert.deepEqual(counted, ["whatsapp"], "the sink is told the service's name and nothing else");

      // The real recording, with its write failing three ways: the query errors, no connection can be had, the table is not there.
      const lines: string[] = [];
      const failures: Array<[string, ReturnType<typeof fakePool>]> = [
        ["a query that errors", fakePool(() => pgError("57P01", "terminating connection to postgres://relay:hunter2@db.internal"))],
        ["no connection", fakePool(undefined, () => pgError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.9:5432"))],
        ["a missing table (42P01)", fakePool(() => pgError("42P01"))],
      ];
      for (const [label, failing] of failures) {
        const recordings = new HealthRecordings(failing.pool, (l) => lines.push(l));
        const run = await ask((channel) => recordings.systemSendRefused(channel));
        await settle();
        assert.deepEqual(run.reply, none.reply, `${label}: what the sender is told`);
        assert.equal(run.line, none.line, `${label}: the log line`);
        assert.deepEqual(run.counter, { whatsapp: 1 }, `${label}: the in-memory counter`);
        assert.deepEqual(run.whatsappCalls, [], `${label}: no transport`);
        assert.ok(failing.connects() >= 1, `${label}: the write was attempted`);
      }
      assert.equal(lines.length, 3, "one coded line each");
      assert.equal(/hunter2|db\.internal|10\.0\.0\.9/.test(lines.join("\n")), false, "no error text in the log");
      assert.equal(none.line!.includes("good morning"), false);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
