/**
 * Documents through the REAL interview path, end to end, with only the edges
 * faked: Telegram (a recorder), the relay's media store (the same bytes it would
 * have re-hosted), and the model (a scripted runner that answers per document).
 *
 * Everything between is production code: `applyDecision`, the settled-burst
 * claim, the interpretation row, `ingestDocument` into the registry and the
 * content-addressed store, per-document extraction with its stored readings,
 * the gate across documents, `submitAnswerForChat`, and the message the
 * organizer is sent. A test that called the new modules directly would prove
 * the modules work; this one proves the interview uses them.
 *
 * The scripted runner answers by WHICH DOCUMENT is in the prompt, not by call
 * order. Documents are read two at a time, and a fake that replied in queue
 * order would hand one document's answer to another — which the evidence gate
 * would then, correctly, refuse.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { issueEnrollment } from "../src/enrollment.js";
import { startFromDeepLink } from "../src/chat-router.js";
import {
  answersForChat,
  confirmIntakeForChat,
  getSessionForChat,
  INTAKE_QUESTIONS,
  INTAKE_SCHEMA_VERSION,
  submitAnswerForChat,
} from "../src/interview.js";
import { dispatchUpdate } from "../src/relay/dispatch.js";
import { setInterpretPath } from "../src/interpret.js";
import { advanceRouterOwnedQuestions, applyDecision, flushSettledInboundBursts } from "../src/relay/poller.js";
import { DEFAULT_STRINGS } from "../src/relay/dispatch.js";
import { DOCUMENT_STORE_MARKER, documentStoreFromEnv, filesystemDocumentStore, guardedDocumentStore, type DocumentBlobStore } from "../src/document-store.js";
import { uiString, type Language } from "../src/intake-copy.js";
import type { RunnerResult, StructuredModelRequest, StructuredModelRunner } from "../src/model-runner.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const CHAT = "880000001";

function testId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

// ── The documents, and what a model reads out of each ────────────────────────

interface Upload {
  name: string;
  body: string;
  messageId: string;
  /** Defaults to text/plain. An image type makes it a photo, read by looking. */
  mime?: string;
}

const PLAN: Upload = {
  name: "Yapan Tours itinerary.txt",
  body: "Yapan Tours itinerary\nTokyo 2026-09-19 to 2026-09-23\nKyoto 2026-09-23 to 2026-09-26\n",
  messageId: "501",
};

const HOTEL: Upload = {
  name: "Gracery confirmation.txt",
  body: "Booking confirmation\nHotel Gracery Shinjuku\nCheck-in 2026-09-19\nConfirmation GR-4471\n",
  messageId: "502",
};

const PASSPORT: Upload = {
  name: "scan.txt",
  body: "PASSPORT\nP<ISRCOHEN<<DANA<<<<<<<<<<<<<<<<<<<<<<<<<<<<\n",
  messageId: "503",
};

const VOUCHER: Upload = {
  name: "Gracery voucher.txt",
  body: "Gracery accommodation voucher\nTokyo 2026-09-19 to 2026-09-23\nHotel Gracery Shinjuku\nConfirmation GR-4471\n",
  messageId: "601",
};

/** One page of the same booking: nothing in it that the plan did not already give. */
const EXCERPT: Upload = {
  name: "Yapan Tours excerpt.txt",
  body: "Yapan Tours itinerary excerpt\nTokyo 2026-09-19 to 2026-09-23\n",
  messageId: "603",
};

/** The voucher, photographed: the same words, reaching a model only as a picture. */
const PHOTO_VOUCHER: Upload = { name: "IMG_0231.jpg", body: VOUCHER.body, messageId: "701", mime: "image/jpeg" };

const REVISED: Upload = {
  name: "Revised itinerary.txt",
  body: "Revised Yapan itinerary\nTokyo 2026-09-19 to 2026-09-24\n",
  messageId: "602",
};

/** Side effects to run while a given document is being "read" — an organizer acting mid-read. */
const DURING_READ = new Map<string, () => Promise<void>>();

// More specific needles first: the voucher also names the hotel the HOTEL
// document is found by.
const SCRIPT = [
  {
    needle: "Gracery accommodation voucher",
    reply: {
      proposals: [{
        questionId: "phases",
        confidence: 0.92,
        value: {
          kind: "structured",
          dataJson: JSON.stringify([{
            name: "Tokyo", start: "2026-09-19", end: "2026-09-23",
            accommodation: { name: "Hotel Gracery Shinjuku", confirmation: "GR-4471" },
          }]),
        },
        evidence: "Tokyo 2026-09-19 to 2026-09-23\nHotel Gracery Shinjuku\nConfirmation GR-4471",
      }],
      unclear: [],
    },
  },
  {
    needle: "Revised Yapan itinerary",
    reply: {
      proposals: [{
        questionId: "phases",
        confidence: 0.9,
        value: { kind: "structured", dataJson: JSON.stringify([{ name: "Tokyo", start: "2026-09-19", end: "2026-09-24" }]) },
        evidence: "Tokyo 2026-09-19 to 2026-09-24",
      }],
      unclear: [],
    },
  },
  {
    // Before the plain itinerary needle: this body contains that one too.
    needle: "Yapan Tours itinerary excerpt",
    reply: {
      proposals: [{
        questionId: "phases",
        confidence: 0.95,
        value: { kind: "structured", dataJson: JSON.stringify([{ name: "Tokyo", start: "2026-09-19", end: "2026-09-23" }]) },
        evidence: "Tokyo 2026-09-19 to 2026-09-23",
      }],
      unclear: [],
    },
  },
  {
    needle: "Yapan Tours itinerary",
    reply: {
      proposals: [{
        questionId: "phases",
        confidence: 0.95,
        value: {
          kind: "structured",
          dataJson: JSON.stringify([
            { name: "Tokyo", start: "2026-09-19", end: "2026-09-23" },
            { name: "Kyoto", start: "2026-09-23", end: "2026-09-26" },
          ]),
        },
        evidence: "Tokyo 2026-09-19 to 2026-09-23\nKyoto 2026-09-23 to 2026-09-26",
      }],
      unclear: [],
    },
  },
  {
    needle: "Hotel Gracery Shinjuku",
    reply: {
      proposals: [{
        questionId: "travel_anchors",
        confidence: 0.93,
        value: {
          kind: "structured",
          dataJson: JSON.stringify([{ type: "hotel", name: "Hotel Gracery Shinjuku", date: "2026-09-19", confirmation: "GR-4471" }]),
        },
        evidence: "Hotel Gracery Shinjuku\nConfirmation GR-4471",
      }],
      unclear: [],
    },
  },
] as const;

// ── Two tickets for two parties (#412): recorded readings, invented names ───

const TICKET_DIR = new URL("./fixtures/two-parties-same-flight/", import.meta.url);
const TICKET_READINGS = JSON.parse(readFileSync(new URL("readings.json", TICKET_DIR), "utf8")) as Record<
  string, { confidence: number; evidence: string; data: unknown[] }
>;
const ticketUpload = (file: "ticket-1.txt" | "ticket-2.txt", messageId: string): Upload =>
  ({ name: file, body: readFileSync(new URL(file, TICKET_DIR), "utf8"), messageId });
const TICKET_1 = ticketUpload("ticket-1.txt", "801");
const TICKET_2 = ticketUpload("ticket-2.txt", "802");

/** Which recorded reading the model gives for the SECOND ticket. */
let SECOND_TICKET: "ticket-2-sure" | "ticket-2-unsure" | "ticket-2-hebrew-evidence" = "ticket-2-sure";

function ticketReply(prompt: string): { label: string; reply: unknown } | null {
  // The second ticket first: a prompt may carry what is already held.
  const key = prompt.includes("Booking reference: ZT3K9D") ? SECOND_TICKET : prompt.includes("Booking reference: QX7P2M") ? "ticket-1" : null;
  if (!key) return null;
  const r = TICKET_READINGS[key]!;
  return {
    label: key,
    reply: {
      proposals: [{
        questionId: "travelers",
        confidence: r.confidence,
        value: { kind: "structured", dataJson: JSON.stringify(r.data) },
        evidence: r.evidence,
      }],
      unclear: [],
    },
  };
}

// ── Fakes at the edges ───────────────────────────────────────────────────────

class FakeMediaStore {
  private readonly items = new Map<string, { bytes: Buffer; mime: string; filename?: string }>();
  put(input: { bytes: Buffer; mime: string; filename?: string }): string {
    const key = randomBytes(8).toString("hex");
    this.items.set(key, input);
    return key;
  }
  get(key: string) {
    return this.items.get(key) ?? null;
  }
}

class Recorder {
  readonly sent: string[] = [];
  /** The callback data of every button sent, per message. */
  readonly buttons: string[][] = [];
  async sendMessage(p: { text: string; replyMarkup?: { inline_keyboard: { callback_data: string }[][] } }) {
    this.sent.push(p.text);
    this.buttons.push((p.replyMarkup?.inline_keyboard ?? []).flat().map((b) => b.callback_data));
    return { ok: true as const, messageId: String(this.sent.length) };
  }
  readonly edited: { messageId?: string; text: string; hasButtons: boolean }[] = [];
  async editMessageText(p: { messageId?: string; text: string; replyMarkup?: { inline_keyboard: unknown[][] } }) {
    this.edited.push({ messageId: p.messageId, text: p.text, hasButtons: (p.replyMarkup?.inline_keyboard.flat().length ?? 0) > 0 });
    return { ok: true as const };
  }
  async sendChatAction() {}
  async answerCallbackQuery() {}
  async getChatInfo() { return null; }
  async getMe() { return { id: "7000000001", username: "KineraryTestBot" }; }
  async getUpdates() { return []; }
  async deleteWebhookIfPresent() {}
}

/** Answers by which document is in the prompt; records every call it gets. */
function scriptedRunner(): { runner: StructuredModelRunner; calls: string[]; attributions: { task: string; attribution: unknown }[] } {
  const calls: string[] = [];
  /** The attribution each request carried: it decides which saved model chain serves the call (F3). */
  const attributions: { task: string; attribution: unknown }[] = [];
  const runner: StructuredModelRunner = {
    describe: () => ({ provider: "scripted", model: "fixture-1" }),
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      attributions.push({ task: req.task, attribution: req.attribution });
      if (req.task === "read_image") {
        // A "photo" here is its words as bytes, so looking at it reads them back.
        calls.push("read_image");
        const lines = (req.attachments ?? []).flatMap((file) =>
          Buffer.from(file.bytes).toString("utf8").split("\n").filter(Boolean));
        const parsed = req.parse({ legible: lines.length > 0, identity_document: false, lines });
        if (parsed === null) return { ok: false, reason: "BAD_OUTPUT", attempts: 1, ms: 0 };
        return { ok: true, value: parsed, attempts: 1, ms: 0 };
      }
      const ticket = ticketReply(req.prompt);
      if (ticket) {
        calls.push(ticket.label);
        const parsed = req.parse(JSON.parse(JSON.stringify(ticket.reply)));
        if (parsed === null) return { ok: false, reason: "BAD_OUTPUT", attempts: 1, ms: 0 };
        return { ok: true, value: parsed, attempts: 1, ms: 0 };
      }
      const hit = SCRIPT.find((s) => req.prompt.includes(s.needle));
      calls.push(hit ? hit.needle : "(unscripted)");
      if (!hit) return { ok: false, reason: "FAILED", detail: "no scripted reply", attempts: 1, ms: 0 };
      await DURING_READ.get(hit.needle)?.();
      const parsed = req.parse(JSON.parse(JSON.stringify(hit.reply)));
      if (parsed === null) return { ok: false, reason: "BAD_OUTPUT", attempts: 1, ms: 0 };
      return { ok: true, value: parsed, attempts: 1, ms: 0 };
    },
  };
  return { runner, calls, attributions };
}

// ── A real session on a real database ────────────────────────────────────────

interface Flow {
  pool: pg.Pool;
  tripId: string;
  sessionId: string;
  media: FakeMediaStore;
  telegram: Recorder;
  calls: string[];
  attributions: { task: string; attribution: unknown }[];
  userId: string;
  store: DocumentBlobStore | undefined;
  storeRoot: string;
  logs: string[];
  deps: never;
}

/**
 * `store: "unmounted"` is the relay as the VM runs it (#733): a configured store
 * whose directory is empty - what Docker binds when the share was not mounted -
 * behind the same write guard `documentStoreFromEnv` builds.
 */
async function withFlow(options: { store: boolean | "unmounted" }, fn: (flow: Flow) => Promise<void>): Promise<void> {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally {
    client.release();
  }
  const root = await mkdtemp(path.join(tmpdir(), "doc-intake-flow-"));
  try {
    const userId = testId("user");
    const tripId = testId("trip");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [
      tripId,
      tripId.replace(/_/g, "-"),
    ]);
    await pool.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
      [testId("memb"), tripId, userId],
    );
    const enrollment = await issueEnrollment(pool, userId, tripId, { enrollmentTtlSeconds: 3600 });
    assert.ok(enrollment.ok);
    const started = await startFromDeepLink(pool, CHAT, enrollment.token);
    assert.equal(started.kind, "started");
    await setInterpretPath(pool, CHAT, true);

    const media = new FakeMediaStore();
    const telegram = new Recorder();
    const { runner, calls, attributions } = scriptedRunner();
    const store = options.store === "unmounted"
      // The write guard checks the store sits on its own mount (/proc/self/mountinfo). A test temp dir is on the
      // CI runner's root disk, so the probe is told there is no mountinfo: the marker and writability checks still run.
      ? guardedDocumentStore(filesystemDocumentStore(path.resolve(root)), { DOCUMENT_STORE_DIR: root }, { mountinfo: async () => null })
      : options.store ? filesystemDocumentStore(root) : undefined;
    const logs: string[] = [];
    const deps = {
      db: pool,
      telegram,
      connector: { pushInbound: () => true },
      modelRunner: runner,
      documentStore: store,
      media: { telegram, store: media, baseUrl: "http://127.0.0.1:4312", log: () => {} },
      // The day-by-day pass is its own model call with its own tests; here it
      // stays out of the way.
      extractItinerary: async () => ({ ok: false as const, reason: "EXTRACT_NOT_CONFIGURED" as const }),
      log: (line: string) => logs.push(line),
    } as never;

    await fn({
      pool,
      tripId,
      sessionId: started.kind === "started" ? started.sessionId : "",
      media,
      telegram,
      calls,
      attributions,
      userId,
      store,
      storeRoot: root,
      logs,
      deps,
    });
  } finally {
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
}

/** Sends files the way Telegram does — one message each — then lets the burst settle. */
async function upload(flow: Flow, files: readonly Upload[]): Promise<void> {
  for (const file of files) {
    const mime = file.mime ?? "text/plain";
    const kind = mime.startsWith("image/") ? "image" : "document";
    const key = flow.media.put({ bytes: Buffer.from(file.body, "utf8"), mime, filename: file.name });
    await applyDecision(
      {
        kind: "interview_to_gateway",
        chatId: CHAT,
        sessionId: flow.sessionId,
        hadAttachment: true,
        event: {
          text: "",
          message_id: file.messageId,
          message_type: kind,
          source: { chat_id: CHAT },
          media_urls: [`http://127.0.0.1:4312/relay/media/${key}`],
          media: [{ kind, mime, size: Buffer.byteLength(file.body), filename: file.name }],
        },
      } as never,
      flow.deps,
    );
  }
  const log = (line: string) => flow.logs.push(line);
  await flushSettledInboundBursts(flow.deps, log, 0);
  // The rest of one real poll tick. The document path holds the router silent
  // for the length of the read, so what comes after it — the next question, or
  // a disagreement to settle — is said by the tick that follows, as it is live.
  await advanceRouterOwnedQuestions(flow.deps, DEFAULT_STRINGS, log);
}

async function scalar(pool: pg.Pool, sql: string, params: unknown[]): Promise<number> {
  const res = await pool.query<{ n: number }>(sql, params);
  return Number(res.rows[0]?.n ?? 0);
}

async function languageOf(pool: pg.Pool): Promise<Language> {
  const view = await getSessionForChat(pool, CHAT);
  return view.ok ? view.view.language : "en";
}

function structured(answers: Record<string, unknown> | undefined, questionId: string): unknown[] {
  const answer = answers?.[questionId] as { kind?: string; data?: unknown } | undefined;
  return answer?.kind === "structured" && Array.isArray(answer.data) ? answer.data : [];
}

// ── The flow ─────────────────────────────────────────────────────────────────

describe("document intake through the interview", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("two files in one upload become two kept documents, each read once, and both answers land", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN, HOTEL]);

      assert.deepEqual([...flow.calls].sort(), ["Hotel Gracery Shinjuku", "Yapan Tours itinerary"], "one model call per document");

      const documents = await flow.pool.query(
        "SELECT ingest_state, storage_key FROM control_plane.trip_documents WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.equal(documents.rowCount, 2);
      assert.ok(documents.rows.every((d) => d.ingest_state === "stored" && d.storage_key), "both originals kept");
      assert.equal((await flow.store!.list(flow.tripId)).length, 2, "and the bytes are really on disk");

      const deliveries = await flow.pool.query(
        "SELECT source_ref FROM control_plane.source_artifacts WHERE trip_id = $1 ORDER BY source_ref",
        [flow.tripId],
      );
      assert.deepEqual(deliveries.rows.map((r) => r.source_ref), [`chat:${CHAT}:msg:501`, `chat:${CHAT}:msg:502`]);

      const readings = await flow.pool.query(
        "SELECT provider, model, status FROM control_plane.trip_document_extractions WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.equal(readings.rowCount, 2);
      assert.ok(readings.rows.every((r) => r.provider === "scripted" && r.model === "fixture-1" && r.status === "ok"));

      const store = await answersForChat(flow.pool, CHAT);
      assert.equal(structured(store?.answers, "phases").length, 2, "the plan answered phases");
      assert.equal(
        (structured(store?.answers, "travel_anchors")[0] as { confirmation?: string } | undefined)?.confirmation,
        "GR-4471",
        "the confirmation answered travel_anchors",
      );

      assert.equal(
        await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.interview_interpretations WHERE committed_at IS NULL", []),
        0,
        "the document burst's interpretation row is closed",
      );
      const language = await languageOf(flow.pool);
      assert.ok(flow.telegram.sent.some((m) => m.startsWith(uiString("documentRead", language))), "the organizer is shown what was taken");
    });
  });

  // F3 (x-owner-f3-scoped-bindings.md section 4): the trip and the person that pick a saved model chain come from the session row.
  test("F3: a document's extraction and a photo's reading carry the interview session's own trip and person", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN, PHOTO_VOUCHER]);

      const session = await flow.pool.query<{ trip_id: string; user_id: string }>(
        "SELECT trip_id, user_id FROM control_plane.intake_sessions WHERE id = $1", [flow.sessionId]);
      const expected = { tripId: session.rows[0]!.trip_id, userId: session.rows[0]!.user_id };
      assert.deepEqual(expected, { tripId: flow.tripId, userId: flow.userId }, "the session row names the enrolled organizer");

      const extractions = flow.attributions.filter((a) => a.task === "extract_intake");
      const readings = flow.attributions.filter((a) => a.task === "read_image");
      assert.ok(extractions.length >= 2, `a typed document and a read photo were both extracted (${flow.attributions.length} calls)`);
      assert.equal(readings.length, 1, "the photo was looked at once");
      for (const call of [...extractions, ...readings]) assert.deepEqual(call.attribution, expected, `${call.task} carries the session's ids`);
    });
  });

  test("a redelivered upload costs nothing and says nothing new", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN, HOTEL]);
      const sentBefore = flow.telegram.sent.length;

      await upload(flow, [PLAN, HOTEL]);

      assert.equal(flow.calls.length, 2, "no second model call for either document");
      assert.equal(await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.trip_documents WHERE trip_id = $1", [flow.tripId]), 2);
      assert.equal(await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.source_artifacts WHERE trip_id = $1", [flow.tripId]), 2);
      const language = await languageOf(flow.pool);
      assert.ok(
        !flow.telegram.sent.slice(sentBefore).includes(uiString("documentAlreadyRead", language)),
        "a redelivery the organizer did not send is not answered as if they had",
      );
    });
  });

  test("the same file sent again in a new message is one document with a second delivery, and the organizer is told", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN, HOTEL]);
      await upload(flow, [{ ...PLAN, name: "Yapan Tours itinerary (1).txt", messageId: "777" }]);

      assert.equal(flow.calls.length, 2, "read from the stored reading, not the model");
      assert.equal(await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.trip_documents WHERE trip_id = $1", [flow.tripId]), 2);
      assert.equal(await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.source_artifacts WHERE trip_id = $1", [flow.tripId]), 3);
      const language = await languageOf(flow.pool);
      assert.ok(flow.telegram.sent.includes(uiString("documentAlreadyRead", language)));
      assert.ok(!flow.telegram.sent.includes(uiString("documentNothing", language)), "never 'nothing about the trip in it'");
    });
  });

  // #514. Found on staging: two ticket photos sent in an interview while image
  // reading was off were recorded as a failure; the same photos sent in a NEW
  // interview in the same chat were read, then dropped as `interpret_replayed`.
  test("AC-1: the same file in a LATER interview in the chat is read again, and its answers land there", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN]);
      assert.equal(flow.calls.length, 1);

      // The first interview closes; a fresh link for a new trip starts another in the same chat.
      await flow.pool.query("UPDATE control_plane.intake_sessions SET expired_at = now() WHERE id = $1", [flow.sessionId]);
      const userId = testId("user");
      const tripId = testId("trip");
      await flow.pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
      await flow.pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [tripId, tripId.replace(/_/g, "-")]);
      await flow.pool.query(
        "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
        [testId("memb"), tripId, userId],
      );
      const enrollment = await issueEnrollment(flow.pool, userId, tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(enrollment.ok);
      const started = await startFromDeepLink(flow.pool, CHAT, enrollment.token);
      assert.equal(started.kind, "started");
      await setInterpretPath(flow.pool, CHAT, true);
      const second: Flow = { ...flow, tripId, sessionId: started.kind === "started" ? started.sessionId : "" };

      await upload(second, [{ ...PLAN, messageId: "901" }]);

      assert.ok(
        !flow.logs.some((l) => l.includes("interview.interpret_replayed")),
        "the earlier interview's reading is not replayed into this one",
      );
      assert.equal(flow.calls.length, 2, "the file was read for the new trip");
      const answers = await answersForChat(flow.pool, CHAT);
      assert.equal(structured(answers?.answers, "phases").length, 2, "and the answers landed in the new interview");
    });
  });

  test("AC-2: a file that could not be read is read when it is sent again", async () => {
    await withFlow({ store: true }, async (flow) => {
      // No model configured: the burst is recorded as NOT_CONFIGURED.
      const unconfigured: Flow = { ...flow, deps: { ...(flow.deps as object), modelRunner: undefined } as never };
      await upload(unconfigured, [PLAN]);
      assert.equal(flow.calls.length, 0, "nothing was read");
      const failed = await flow.pool.query(
        "SELECT failure_reason, committed_at FROM control_plane.interview_interpretations WHERE session_id = $1",
        [flow.sessionId],
      );
      assert.equal(failed.rows[0]?.failure_reason, "NOT_CONFIGURED");
      assert.ok(failed.rows[0]?.committed_at);

      // The model is there now. The same file, again, in the same interview.
      await upload(flow, [{ ...PLAN, messageId: "902" }]);

      assert.ok(!flow.logs.some((l) => l.includes("interview.interpret_replayed")), "a failure is not replayed");
      assert.equal(flow.calls.length, 1, "it was read this time");
      const answers = await answersForChat(flow.pool, CHAT);
      assert.equal(structured(answers?.answers, "phases").length, 2);
      const row = await flow.pool.query(
        "SELECT failure_reason, committed_at FROM control_plane.interview_interpretations WHERE session_id = $1",
        [flow.sessionId],
      );
      assert.equal(row.rows[0]?.failure_reason, null, "and the record now says it worked");
    });
  });

  test("a photographed voucher is read by looking, kept as the photo, and its answer lands", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PHOTO_VOUCHER]);

      assert.deepEqual(flow.calls, ["read_image", "Gracery accommodation voucher"], "looked at once, then read like any document");
      const documents = await flow.pool.query(
        "SELECT ingest_state, storage_key FROM control_plane.trip_documents WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.equal(documents.rowCount, 1);
      assert.equal(documents.rows[0]?.ingest_state, "stored");
      assert.match(String(documents.rows[0]?.storage_key), /\.jpg$/, "kept as the photo it was");

      const readings = await flow.pool.query(
        "SELECT reader_version, status FROM control_plane.trip_document_extractions WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.equal(readings.rowCount, 2, "the transcript, and what was read out of it");
      assert.ok(readings.rows.every((r) => String(r.reader_version).startsWith("vision-") && r.status === "ok"));

      const store = await answersForChat(flow.pool, CHAT);
      const tokyo = structured(store?.answers, "phases")[0] as { accommodation?: { confirmation?: string } } | undefined;
      assert.equal(tokyo?.accommodation?.confirmation, "GR-4471", "the photo's answer landed");

      // The same photo in a new message: no second look, no second reading.
      await upload(flow, [{ ...PHOTO_VOUCHER, messageId: "702" }]);
      assert.equal(flow.calls.length, 2);
    });
  });

  test("a document that only repeats what is held says so, not that it found nothing", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN]);
      const sentBefore = flow.telegram.sent.length;
      await upload(flow, [EXCERPT]);

      const language = await languageOf(flow.pool);
      const after = flow.telegram.sent.slice(sentBefore);
      assert.ok(after.includes(uiString("documentNothingNew", language)), `got: ${JSON.stringify(after)}`);
      assert.ok(!after.includes(uiString("documentNothing", language)), "never 'nothing about the trip' about a booking that agrees");
    });
  });

  test("a passport is refused and nothing of it is kept", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PASSPORT]);

      assert.equal(flow.calls.length, 0, "its text reaches no model");
      assert.equal(await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.trip_documents WHERE trip_id = $1", [flow.tripId]), 0);
      assert.equal(await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.source_artifacts WHERE trip_id = $1", [flow.tripId]), 0);
      assert.deepEqual(await flow.store!.list(flow.tripId), [], "and no bytes were written");
      const language = await languageOf(flow.pool);
      assert.ok(flow.telegram.sent.includes(uiString("documentIdentity", language)));
    });
  });

  test("#733: a store whose share is not mounted refuses the write, writes nothing, and the person is told", async () => {
    await withFlow({ store: "unmounted" }, async (flow) => {
      await upload(flow, [HOTEL]);

      const documents = await flow.pool.query(
        "SELECT ingest_state, storage_key FROM control_plane.trip_documents WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.deepEqual(documents.rows, [{ ingest_state: "unstored", storage_key: null }]);
      assert.deepEqual(await flow.store!.list(flow.tripId), [], "no file was written");
      const failed = flow.logs.find((l) => l.includes("document.store_failed"));
      assert.ok(failed, "the refusal is logged");
      const parsed = JSON.parse(failed) as { level: string; reason: string; detail: string };
      assert.equal(parsed.level, "warn");
      assert.equal(parsed.reason, "STORE_NOT_READY");
      assert.match(parsed.detail, /NO_MARKER/);
      const language = await languageOf(flow.pool);
      assert.ok(flow.telegram.sent.includes(uiString("documentNotKept", language)), `got: ${JSON.stringify(flow.telegram.sent)}`);
      // The chat itself is unaffected: the file was still read and answered from.
      const store = await answersForChat(flow.pool, CHAT);
      assert.equal(structured(store?.answers, "travel_anchors").length, 1);
    });
  });

  test("#733: once the share is back, sending the same file again is kept (the message promises it)", async () => {
    await withFlow({ store: "unmounted" }, async (flow) => {
      await upload(flow, [HOTEL]);
      assert.deepEqual(await flow.store!.list(flow.tripId), []);
      await writeFile(path.join(flow.storeRoot, DOCUMENT_STORE_MARKER), "");
      await upload(flow, [HOTEL]);
      const documents = await flow.pool.query(
        "SELECT ingest_state, storage_key FROM control_plane.trip_documents WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.equal(documents.rows.length, 1, "the same document, not a second one");
      assert.equal(documents.rows[0]?.ingest_state, "stored");
      assert.equal((await flow.store!.list(flow.tripId)).length, 1, "and its bytes are on disk");
    });
  });

  test("#733: with no store configured at all the person is not told anything about storage", async () => {
    await withFlow({ store: false }, async (flow) => {
      await upload(flow, [HOTEL]);
      const language = await languageOf(flow.pool);
      assert.ok(!flow.telegram.sent.includes(uiString("documentNotKept", language)));
    });
  });

  test("with no store configured, a document is still read and answers, and its row says the bytes were not kept", async () => {
    await withFlow({ store: false }, async (flow) => {
      await upload(flow, [HOTEL]);

      const documents = await flow.pool.query(
        "SELECT ingest_state, storage_key FROM control_plane.trip_documents WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.deepEqual(documents.rows, [{ ingest_state: "unstored", storage_key: null }]);
      const store = await answersForChat(flow.pool, CHAT);
      assert.equal(structured(store?.answers, "travel_anchors").length, 1);
    });
  });

  test("a crash between reading and committing resumes from the stored reading", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN]);
      assert.equal(flow.calls.length, 1);

      // The crash: the reading was kept, the answers never landed, and the
      // interpretation row was left open.
      await flow.pool.query("UPDATE control_plane.interview_interpretations SET committed_at = NULL");
      await flow.pool.query("UPDATE control_plane.intake_sessions SET answers = answers - 'phases' WHERE telegram_chat_id = $1", [CHAT]);

      await upload(flow, [PLAN]);

      assert.equal(flow.calls.length, 1, "resumed without paying for the reading again");
      const store = await answersForChat(flow.pool, CHAT);
      assert.equal(structured(store?.answers, "phases").length, 2, "and the answers it holds were written");
      assert.equal(
        await scalar(flow.pool, "SELECT count(*)::int AS n FROM control_plane.interview_interpretations WHERE committed_at IS NULL", []),
        0,
      );
    });
  });

  test("confirming records which documents the version was built from, and none of their text", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN, HOTEL]);

      // Confirmation needs every required question answered. The rest of the
      // interview is not what this test is about, so the gaps are filled
      // directly rather than walked.
      const current = await answersForChat(flow.pool, CHAT);
      const answers: Record<string, unknown> = { ...(current?.answers ?? {}) };
      // organizer_identity is satisfied only by a name that resolves to
      // exactly one traveler — plain filler text resolves to nobody.
      answers.travelers ??= { kind: "structured", schema_version: INTAKE_SCHEMA_VERSION, data: [{ name: "Dana" }] };
      for (const question of INTAKE_QUESTIONS.filter((q) => q.required)) {
        answers[question.id] ??= { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: "filler" };
      }
      answers.organizer_identity = { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: "Dana" };
      await flow.pool.query(
        "UPDATE control_plane.intake_sessions SET answers = $2::jsonb WHERE telegram_chat_id = $1",
        [CHAT, JSON.stringify(answers)],
      );

      const confirmed = await confirmIntakeForChat(flow.pool, CHAT);
      assert.ok(confirmed.ok, JSON.stringify(confirmed));

      const version = await flow.pool.query(
        "SELECT source_document FROM control_plane.intake_versions WHERE trip_id = $1",
        [flow.tripId],
      );
      const manifest = version.rows[0]?.source_document as
        | { documents?: { filename: string | null; stored: boolean; digest: string }[] }
        | null;
      assert.deepEqual(
        manifest?.documents?.map((d) => d.filename).sort(),
        [HOTEL.name, PLAN.name].sort(),
        "every document, not the last one read",
      );
      assert.ok(manifest?.documents?.every((d) => d.stored && /^sha256:[a-f0-9]{64}$/.test(d.digest)));
      assert.ok(!JSON.stringify(manifest).includes("GR-4471"), "a manifest names documents; their text stays on the reading rows");
    });
  });
});

// ── Across documents ─────────────────────────────────────────────────────────

/** A tap on a button, through the same dispatch a real callback query takes. */
async function tap(flow: Flow, data: string): Promise<void> {
  const decision = await dispatchUpdate(flow.pool, {
    update_id: 9,
    callback_query: {
      id: `cbq_${randomBytes(4).toString("hex")}`,
      data,
      from: { id: 777 },
      message: { message_id: 77, chat: { id: CHAT, type: "private" } },
    },
  } as never);
  await applyDecision(decision, flow.deps);
}

function conflictButtons(flow: Flow, choice: "k" | "r"): string[] {
  return flow.telegram.buttons.flat().filter((d) => d.startsWith("x:") && d.endsWith(`:${choice}`));
}

function stops(answers: Record<string, unknown> | undefined): Record<string, unknown>[] {
  return structured(answers, "phases") as Record<string, unknown>[];
}

async function openConflicts(pool: pg.Pool, tripId: string): Promise<number> {
  return scalar(pool, "SELECT count(*)::int AS n FROM control_plane.trip_answer_conflicts WHERE trip_id = $1 AND status = 'open'", [tripId]);
}

describe("documents that build on each other", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("a voucher sent after the plan fills the stay the plan named, and is recorded as its source", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN]);
      await upload(flow, [VOUCHER]);

      const phases = stops((await answersForChat(flow.pool, CHAT))?.answers);
      assert.equal(phases.length, 2, "Kyoto is still there; nothing was replaced");
      assert.deepEqual(phases[0]?.accommodation, { name: "Hotel Gracery Shinjuku", confirmation: "GR-4471" });
      assert.equal(await openConflicts(flow.pool, flow.tripId), 0, "filling a gap is not a disagreement");

      const sources = await flow.pool.query(
        `SELECT s.disposition, s.paths FROM control_plane.trip_answer_sources s
           JOIN control_plane.source_artifacts a ON a.document_id = s.document_id
          WHERE s.trip_id = $1 AND s.question_id = 'phases' AND a.filename = $2`,
        [flow.tripId, VOUCHER.name],
      );
      assert.deepEqual(sources.rows, [{ disposition: "filled", paths: ["accommodation"] }]);
    });
  });

  test("a document that disagrees opens one question, and 'use the document's' changes that field alone", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN]);
      await upload(flow, [REVISED]);

      assert.equal(await openConflicts(flow.pool, flow.tripId), 1);
      assert.equal(stops((await answersForChat(flow.pool, CHAT))?.answers)[0]?.end, "2026-09-23", "held until the organizer decides");
      const [replace] = conflictButtons(flow, "r");
      assert.ok(replace, "the question was asked, with buttons");

      await tap(flow, replace);
      const phases = stops((await answersForChat(flow.pool, CHAT))?.answers);
      assert.equal(phases[0]?.end, "2026-09-24");
      assert.deepEqual(phases[1], { name: "Kyoto", start: "2026-09-23", end: "2026-09-26" }, "the rest of the answer is untouched");
      assert.equal(await openConflicts(flow.pool, flow.tripId), 0);

      await tap(flow, replace);
      assert.equal(stops((await answersForChat(flow.pool, CHAT))?.answers)[0]?.end, "2026-09-24", "a double tap applies once");
    });
  });

  test("keeping what is held settles it, and re-sending the document does not ask again", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN]);
      await upload(flow, [REVISED]);
      const [keep] = conflictButtons(flow, "k");
      assert.ok(keep);

      await tap(flow, keep);
      assert.equal(stops((await answersForChat(flow.pool, CHAT))?.answers)[0]?.end, "2026-09-23");
      const asked = conflictButtons(flow, "k").length;

      await upload(flow, [{ ...REVISED, messageId: "700" }]);
      assert.equal(await openConflicts(flow.pool, flow.tripId), 0, "a settled disagreement stays settled");
      assert.equal(conflictButtons(flow, "k").length, asked, "and is not put to the organizer again");
    });
  });

  test("a write computed against an answer that has since changed is refused", async () => {
    await withFlow({ store: true }, async (flow) => {
      const first = [{ name: "Tokyo", start: "2026-09-19", end: "2026-09-23" }];
      assert.ok((await submitAnswerForChat(flow.pool, CHAT, "phases", null, undefined, first)).ok);
      const readBefore = (await answersForChat(flow.pool, CHAT))?.answers.phases;

      // The organizer corrects it by hand.
      assert.ok((await submitAnswerForChat(flow.pool, CHAT, "phases", null, undefined, [{ ...first[0], end: "2026-09-25" }])).ok);

      const late = await submitAnswerForChat(
        flow.pool, CHAT, "phases", null, undefined, [{ ...first[0], accommodation: { name: "OMO3" } }], undefined,
        { held: readBefore },
      );
      assert.equal(late.ok ? "ok" : late.reason, "STALE_ANSWER");
      assert.equal(stops((await answersForChat(flow.pool, CHAT))?.answers)[0]?.end, "2026-09-25", "the correction survives");
    });
  });

  test("a correction made while a document is being read is what the document is merged into", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [PLAN]);
      DURING_READ.set(VOUCHER.body.split("\n")[0]!, async () => {
        await submitAnswerForChat(flow.pool, CHAT, "phases", null, undefined, [
          { name: "Tokyo", start: "2026-09-19", end: "2026-09-25" },
          { name: "Kyoto", start: "2026-09-25", end: "2026-09-28" },
        ]);
      });
      try {
        await upload(flow, [VOUCHER]);
      } finally {
        DURING_READ.clear();
      }

      const phases = stops((await answersForChat(flow.pool, CHAT))?.answers);
      assert.equal(phases[0]?.end, "2026-09-25", "the organizer's dates stand");
      assert.equal(phases[1]?.start, "2026-09-25");
      assert.deepEqual(phases[0]?.accommodation, { name: "Hotel Gracery Shinjuku", confirmation: "GR-4471" }, "and the voucher still filled the stay");
      assert.equal(await openConflicts(flow.pool, flow.tripId), 1, "the voucher's own dates disagree, so that is a question — not an overwrite");
    });
  });
});

// ── #412: a second party's travellers are read, or offered ───────────────────

describe("two tickets for two parties through the interview (#412)", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  const names = (answers: Record<string, unknown> | undefined) =>
    (structured(answers, "travelers") as { name_en?: string }[]).map((p) => p.name_en).sort();
  const FIRST = ["ARLO VESPER", "LENA VESPER"];
  const BOTH = ["ARLO VESPER", "BRIA TALLIS", "COLE TALLIS", "LENA VESPER"];
  /** The message that puts the people to the organizer: a Yes / No on `travelers`. */
  const offerIn = (flow: Flow) => {
    const at = flow.telegram.buttons.findIndex((b) => b.includes("y:travelers") && b.includes("x:travelers"));
    return at < 0 ? undefined : { text: flow.telegram.sent[at]!, buttons: flow.telegram.buttons[at]! };
  };
  const committedLog = (flow: Flow) =>
    flow.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.event === "interview.document_committed").at(-1);
  const withSecond = async (variant: typeof SECOND_TICKET, fn: () => Promise<void>) => {
    SECOND_TICKET = variant;
    try { await fn(); } finally { SECOND_TICKET = "ticket-2-sure"; }
  };

  test("both tickets in one upload, both sure: all four travellers, both documents named, nothing to ask", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [TICKET_1, TICKET_2]);
      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), BOTH);
      assert.equal(offerIn(flow), undefined);
      assert.deepEqual(committedLog(flow)?.sources, ["travelers:2"], "the answer names both tickets");
    });
  });

  test("the second ticket unsure: the first couple is written, and the reply itself offers the second with Yes / No", async () => {
    await withSecond("ticket-2-unsure", () => withFlow({ store: true }, async (flow) => {
      await upload(flow, [TICKET_1, TICKET_2]);

      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), FIRST, "only the sure ticket is written");
      const offer = offerIn(flow);
      assert.ok(offer, `the organizer is asked — sent: ${JSON.stringify(flow.telegram.sent)}`);
      assert.deepEqual(offer.buttons, ["y:travelers", "x:travelers"]);
      assert.ok(offer.text.includes("בריה טאליס") && offer.text.includes("קול טאליס"), `it names the new people — got: ${offer.text}`);
      assert.ok(!offer.text.includes("ארלו וספר"), "and only the new people");
      assert.deepEqual(committedLog(flow)?.suggested, ["travelers"]);

      await tap(flow, "y:travelers");
      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), BOTH, "Yes adds the second couple and keeps the first");
      const view = await getSessionForChat(flow.pool, CHAT);
      assert.deepEqual(view.ok && view.view.suggestions, {});
    }));
  });

  test("No leaves the travellers as they were, drops the offer, and does not ask the question again", async () => {
    await withSecond("ticket-2-unsure", () => withFlow({ store: true }, async (flow) => {
      await upload(flow, [TICKET_1, TICKET_2]);
      const askedBefore = flow.telegram.sent.length;
      await tap(flow, "x:travelers");

      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), FIRST);
      const view = await getSessionForChat(flow.pool, CHAT);
      assert.deepEqual(view.ok && view.view.suggestions, {});
      assert.notEqual(view.ok && view.view.nextQuestion?.id, "travelers", "travellers stay answered");
      assert.equal(flow.telegram.edited.at(-1)?.text, uiString("documentMoreTravelersDeclined", "en"), "the offer says what happened");
      assert.equal(flow.telegram.edited.at(-1)?.hasButtons, false);
      assert.equal(flow.telegram.sent.length, askedBefore, "and nothing is put to the organizer on top of it");
    }));
  });

  test("a later upload's unsure couple is shown, not only stored (AC-4)", async () => {
    await withSecond("ticket-2-unsure", () => withFlow({ store: true }, async (flow) => {
      await upload(flow, [TICKET_1]);
      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), FIRST);
      assert.equal(offerIn(flow), undefined);

      await upload(flow, [TICKET_2]);
      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), FIRST, "couple 1 is unchanged");
      const offer = offerIn(flow);
      assert.ok(offer, `the second couple is shown — sent: ${JSON.stringify(flow.telegram.sent)}`);
      assert.ok(offer.text.includes("בריה טאליס") && !offer.text.includes("ארלו וספר"));
      assert.ok(
        !flow.telegram.sent.includes(uiString("documentNothing", "en")) && !flow.telegram.sent.includes(uiString("documentUnsure", "en")),
        "and the offer is the reply — not 'nothing found', not a promise to ask later",
      );

      await tap(flow, "y:travelers");
      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), BOTH);
    }));
  });

  test("a second ticket quoted in the interview's script is accepted when its Latin names are printed", async () => {
    await withSecond("ticket-2-hebrew-evidence", () => withFlow({ store: true }, async (flow) => {
      await upload(flow, [TICKET_1, TICKET_2]);
      assert.deepEqual(names((await answersForChat(flow.pool, CHAT))?.answers), BOTH);
      assert.equal(offerIn(flow), undefined);
      assert.ok(!(committedLog(flow)?.rejected_questions as string[]).some((r) => r.endsWith("EVIDENCE_NOT_IN_SOURCE")));
    }));
  });
});

// ── #543 / #544: one reply per upload burst, and a photo is kept like a PDF ──

/** A ticket sent as a photo: its words as the bytes, so looking at it reads them back. */
const photoOf = (upload: Upload, name: string): Upload => ({ ...upload, name, mime: "image/jpeg" });

describe("an album of ticket photos (#543, #544)", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("#543: two photos sent as one album are acknowledged once, not once per photo", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [photoOf(TICKET_1, "IMG_5001.jpg"), photoOf(TICKET_2, "IMG_5002.jpg")]);

      const language = await languageOf(flow.pool);
      const reading = uiString("documentReading", language);
      assert.equal(
        flow.telegram.sent.filter((text) => text === reading).length,
        1,
        `the 'reading it now' line is sent once for the album — sent: ${JSON.stringify(flow.telegram.sent)}`,
      );
      assert.equal(flow.calls.filter((c) => c === "read_image").length, 2, "and both photos were still looked at");
    });
  });

  test("#543: no message is sent twice by one album, whatever its text", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [photoOf(TICKET_1, "IMG_5001.jpg"), photoOf(TICKET_2, "IMG_5002.jpg")]);

      const repeated = flow.telegram.sent.filter((text, i, all) => all.indexOf(text) !== i);
      assert.deepEqual(repeated, [], "every message the organizer got from the album is distinct");
    });
  });

  test("#543: a later upload, after the album's burst was read, is acknowledged again", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [photoOf(TICKET_1, "IMG_5001.jpg")]);
      await upload(flow, [photoOf(TICKET_2, "IMG_5002.jpg")]);

      const language = await languageOf(flow.pool);
      assert.equal(
        flow.telegram.sent.filter((text) => text === uiString("documentReading", language)).length,
        2,
        "two separate uploads are two acknowledgements: the dedupe is per burst, not per chat",
      );
    });
  });

  test("#544: each photo is kept as an original, named in the confirmed version, and tied to what it supplied", async () => {
    await withFlow({ store: true }, async (flow) => {
      await upload(flow, [photoOf(HOTEL, "IMG_6001.jpg"), photoOf(VOUCHER, "IMG_6002.jpg")]);

      const documents = await flow.pool.query<{ id: string; ingest_state: string; storage_key: string; mime: string }>(
        "SELECT id, ingest_state, storage_key, mime FROM control_plane.trip_documents WHERE trip_id = $1 ORDER BY storage_key",
        [flow.tripId],
      );
      assert.equal(documents.rowCount, 2);
      assert.ok(documents.rows.every((d) => d.ingest_state === "stored" && /\.jpg$/.test(d.storage_key) && d.mime === "image/jpeg"));
      assert.equal((await flow.store!.list(flow.tripId)).length, 2, "the photos' bytes are on disk, not only their transcripts");
      assert.ok(
        !flow.logs.some((line) => line.includes("interview.originals_not_kept")),
        "with a store configured nothing says the originals were dropped",
      );

      // Confirm, exactly as the PDF test does.
      const current = await answersForChat(flow.pool, CHAT);
      const answers: Record<string, unknown> = { ...(current?.answers ?? {}) };
      answers.travelers ??= { kind: "structured", schema_version: INTAKE_SCHEMA_VERSION, data: [{ name: "Dana" }] };
      for (const question of INTAKE_QUESTIONS.filter((q) => q.required)) {
        answers[question.id] ??= { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: "filler" };
      }
      answers.organizer_identity = { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: "Dana" };
      await flow.pool.query("UPDATE control_plane.intake_sessions SET answers = $2::jsonb WHERE telegram_chat_id = $1", [CHAT, JSON.stringify(answers)]);
      const confirmed = await confirmIntakeForChat(flow.pool, CHAT);
      assert.ok(confirmed.ok, JSON.stringify(confirmed));

      const version = await flow.pool.query(
        "SELECT source_document FROM control_plane.intake_versions WHERE trip_id = $1",
        [flow.tripId],
      );
      const manifest = version.rows[0]?.source_document as {
        documents: { documentId: string; stored: boolean; mime: string }[];
        sources: { questionId: string; documentId: string }[];
      };
      assert.equal(manifest.documents.length, 2);
      assert.ok(manifest.documents.every((d) => d.stored && d.mime === "image/jpeg"), "the version says both photos are kept");
      assert.ok(manifest.sources.some((s) => s.questionId === "travel_anchors"), "a photographed booking is tied to the entry it produced");
      for (const doc of manifest.documents) {
        assert.ok(manifest.sources.some((s) => s.documentId === doc.documentId), `${doc.documentId} supports at least one answer`);
      }
    });
  });

  test("#544: with no document store, a photo is still read — and the relay says out loud that it was not kept", async () => {
    await withFlow({ store: false }, async (flow) => {
      await upload(flow, [photoOf(HOTEL, "IMG_6001.jpg")]);

      const documents = await flow.pool.query(
        "SELECT ingest_state, storage_key FROM control_plane.trip_documents WHERE trip_id = $1",
        [flow.tripId],
      );
      assert.deepEqual(documents.rows, [{ ingest_state: "unstored", storage_key: null }]);
      const line = flow.logs.find((l) => l.includes("interview.originals_not_kept"));
      assert.ok(line, `a warning names the dropped originals — logs: ${flow.logs.length}`);
      const parsed = JSON.parse(line) as { level: string; documents: number; reason: string };
      assert.equal(parsed.level, "warn");
      assert.equal(parsed.documents, 1);
      assert.equal(parsed.reason, "NO_DOCUMENT_STORE");
    });
  });
});
