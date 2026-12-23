/**
 * Owner dashboard F3 (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md): a document read under a trip's or an account's chain.
 *
 * Two things a bare runner cannot show. A stored reading is filed under the model that made it, so a chain saved for a trip does
 * not file its readings under the global model (and a changed chain is a new reading, not a cache hit). And a task that is
 * configured only for one trip is configured for that trip: the "no runner serves read_image" refusal reads the chain the call
 * will be served by, not the global one.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { extractRegisteredDocument, ingestDocument, intakeProcessingConfig, type IngestContext } from "../src/document-intake.js";
import { filesystemDocumentStore } from "../src/document-store.js";
import { visionProcessingConfig } from "../src/document-vision.js";
import { applyMigrations } from "../src/migrations.js";
import type { ScopedBindings } from "../src/model-bindings.js";
import { composeRunners, type RunnerResult, type StructuredModelRequest, type StructuredModelRunner } from "../src/model-runner.js";
import { switchableRunner, type TaskBinding } from "../src/model-task-settings.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const id = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;

/** A runner that names itself and answers every task with a reading of the booking below, recording who each call was for. */
function reader(provider: string, model: string, seen: unknown[] = []): StructuredModelRunner {
  return {
    describe: () => ({ provider, model }),
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      seen.push(req.attribution);
      const raw = req.task === "read_image"
        ? { legible: true, identity_document: false, lines: ["Hotel Kyoto Riverside Inn", "Check-in 14 October 2026"] }
        : { proposals: [], unclear: [] };
      const parsed = req.parse(raw);
      return parsed === null ? { ok: false, reason: "BAD_OUTPUT", attempts: 1, ms: 0 } : { ok: true, value: parsed, attempts: 1, ms: 0 };
    },
  };
}

const scoped = (parts: { trip?: Record<string, Record<string, TaskBinding>>; user?: Record<string, Record<string, TaskBinding>> }): ScopedBindings => {
  const toMap = (input: Record<string, Record<string, TaskBinding>> = {}) =>
    new Map(Object.entries(input).map(([key, tasks]) => [key, new Map(Object.entries(tasks))]));
  return { trip: toMap(parts.trip), user: toMap(parts.user) };
};
const build = (_task: string, entry: { runner: string; model: string }) => reader(entry.runner, entry.model);
const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(64)]);

async function withFixture(fn: (f: { pool: pg.Pool; a: string; b: string; ctx: (tripId: string, extra: Partial<IngestContext>) => IngestContext }) => Promise<void>): Promise<void> {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally { client.release(); }
  const root = await mkdtemp(path.join(tmpdir(), "scoped-docs-"));
  try {
    const seed = async () => {
      const tripId = id("trip");
      await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [tripId, tripId.replace(/_/g, "-")]);
      return tripId;
    };
    const store = filesystemDocumentStore(root);
    await fn({ pool, a: await seed(), b: await seed(), ctx: (tripId, extra) => ({ db: pool, store, tripId, provider: "telegram", reviewStatus: "approved", ...extra }) });
  } finally {
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
}

describe("a document read under a scoped chain", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("a reading is filed under the model of the chain that made it; the trip without a chain keeps the global model", async () => {
    await withFixture(async ({ pool, a, b, ctx }) => {
      const runner = switchableRunner(composeRunners({ read_image: reader("claude", "global-model"), extract_intake: reader("claude", "global-model") }), build);
      runner.applyScoped(scoped({ trip: { [a]: { read_image: { runner: "openrouter", model: "x/trip-model" } } } }));

      const forA = await ingestDocument(ctx(a, { vision: runner }), { bytes: PHOTO, mime: "image/jpeg", filename: "IMG_1.jpg", sourceRef: "telegram:1:1" });
      const forB = await ingestDocument(ctx(b, { vision: runner }), { bytes: PHOTO, mime: "image/jpeg", filename: "IMG_1.jpg", sourceRef: "telegram:1:2" });
      assert.equal(forA.kind, "registered");
      assert.equal(forB.kind, "registered");

      const rows = await pool.query<{ trip_id: string; provider: string; model: string }>(
        "SELECT trip_id, provider, model FROM control_plane.trip_document_extractions");
      const byTrip = new Map(rows.rows.map((r) => [r.trip_id, `${r.provider}:${r.model}`]));
      assert.equal(byTrip.get(a), "openrouter:x/trip-model", "filed under the trip chain's model");
      assert.equal(byTrip.get(b), "claude:global-model", "the other trip is untouched");
    });
  });

  test("a task configured only for one trip is configured for that trip, and for nobody else", async () => {
    await withFixture(async ({ pool, a, b, ctx }) => {
      // The environment serves no read_image at all.
      const runner = switchableRunner(composeRunners({ extract_intake: reader("claude", "global-model") }), build);
      runner.applyScoped(scoped({ trip: { [a]: { read_image: { runner: "openrouter", model: "x/trip-model" } } } }));
      const input = { bytes: PHOTO, mime: "image/jpeg", filename: "IMG_2.jpg", sourceRef: "telegram:1:3" };

      assert.equal(visionProcessingConfig(runner), null, "globally: not configured");
      assert.equal(visionProcessingConfig(runner, { tripId: a })?.model, "x/trip-model");

      const forA = await ingestDocument(ctx(a, { vision: runner }), input);
      const forB = await ingestDocument(ctx(b, { vision: runner }), { ...input, sourceRef: "telegram:1:4" });
      assert.equal(forA.kind, "registered", "the trip's own chain reads the photo");
      assert.equal(forB.kind, "unreadable", "another trip gets the answer it always did");
      assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_documents WHERE trip_id = $1", [b])).rowCount, 0);
    });
  });

  test("an account's chain is what an extraction is filed under, over the trip's, and the call carries the person", async () => {
    await withFixture(async ({ pool, a, ctx }) => {
      const seen: unknown[] = [];
      const runner = switchableRunner(composeRunners({ extract_intake: reader("claude", "global-model", seen) }), (_task, entry) => reader(entry.runner, entry.model, seen));
      const user = id("user");
      runner.applyScoped(scoped({
        trip: { [a]: { extract_intake: { runner: "openrouter", model: "x/trip-model" } } },
        user: { [user]: { extract_intake: { runner: "codex", model: "user-model" } } },
      }));

      const ingested = await ingestDocument(ctx(a, { userId: user }), {
        bytes: new TextEncoder().encode("Hotel Kyoto Riverside Inn\nCheck-in 14 October 2026\n"), mime: "text/plain", filename: "booking.txt", sourceRef: "telegram:1:9",
      });
      assert.equal(ingested.kind, "registered");
      if (ingested.kind !== "registered") return;

      const outcome = await extractRegisteredDocument({ db: pool, runner, tripId: a, userId: user, language: "en" }, ingested.document);
      assert.notEqual(outcome.kind, "failed");
      const filed = await pool.query<{ provider: string; model: string }>(
        "SELECT provider, model FROM control_plane.trip_document_extractions WHERE trip_id = $1", [a]);
      assert.deepEqual(filed.rows, [{ provider: "codex", model: "user-model" }], "filed under the account's chain");
      assert.ok(seen.length > 0 && seen.every((who) => JSON.stringify(who) === JSON.stringify({ tripId: a, userId: user })), "and every call carried both ids");

      // The same document read for someone with no chain of their own: the trip's chain, a different reading.
      await extractRegisteredDocument({ db: pool, runner, tripId: a, language: "en" }, ingested.document);
      const both = await pool.query<{ provider: string; model: string }>(
        "SELECT provider, model FROM control_plane.trip_document_extractions WHERE trip_id = $1 ORDER BY model", [a]);
      assert.deepEqual(both.rows.map((r) => `${r.provider}:${r.model}`), ["codex:user-model", "openrouter:x/trip-model"]);

      assert.equal(intakeProcessingConfig(runner, "en", undefined, { tripId: id("trip") })?.model, "global-model");
      assert.equal(intakeProcessingConfig(runner, "en")?.model, "global-model", "no who: the global answer, as before");
    });
  });
});
