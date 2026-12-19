/**
 * The one identity resolver (single-message-identity project, PR 2): `resolveIdentity`, the conflict-rule functions and the dual-read
 * diff helper in src/identity/resolve.ts. Nothing calls them yet; these tests are the whole of the feature.
 *
 * Two halves. The unit half needs no database (a stub `db` that counts its queries proves a malformed call or a switch that is off never
 * reaches the table). The database half runs on a scratch `cptest_<name>` schema with every migration, through the real feature-switch
 * function, and walks every state of the spec's section 4 resolution table on each channel, then sets the answer against the OLD
 * resolvers (`resolveTripPerson`, `resolveWhatsAppPerson`) so the divergences a later dual-read will see are pinned here.
 *
 * The contract shape with two producers (`phases[].planned` / `phases[].venues`) is not touched by this feature.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { resolveTripPerson } from "../src/chat-router.js";
import { resolveWhatsAppPerson } from "../src/chat-binding-codes.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { digestTelegramId } from "../src/identity.js";
import {
  SENDER_KEY_SHAPES, decisionRank, decisionSupersedes, diffIdentity, lineUsername, mayLiftIgnore, resolveIdentity, safeDisplayName,
  shadowCompare, shadowLogLine, type IdentityResult, type ResolvedIdentity,
} from "../src/identity/resolve.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { MIGRATIONS_DIR, freshDatabase, mkMember, mkTrip, mkUser, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const hex = (n = 16) => randomBytes(n).toString("hex");
const wa = () => `wa_${hex()}`;
const web = () => `webu_${hex()}`;
let tgCounter = 5550001000;
const tg = () => String(++tgCounter);

function stubDb(handler: (sql: string, params: unknown[]) => { rows: unknown[] } | Promise<{ rows: unknown[] }>) {
  const calls: string[] = [];
  const db = { query: async (sql: string, params: unknown[] = []) => { calls.push(sql); return handler(sql, params); } } as unknown as pg.Pool;
  return { db, calls };
}
const switchAnswer = (on: boolean) => (sql: string) => (sql.includes("feature_enabled") ? { rows: [{ enabled: on }] } : { rows: [] });

// ── unit: the shapes, the switch, the conflict rule, names, the diff ──────────────────────────────────────────────────────────

describe("sender key shapes", () => {
  test("pin the three patterns to the migration's own CHECK, so a hash can never be read under the wrong channel", async () => {
    const sql = await readFile(`${MIGRATIONS_DIR}20261216100000_trip_identities.sql`, "utf8");
    for (const shape of Object.values(SENDER_KEY_SHAPES)) assert.ok(sql.includes(`'${shape.source}'`), `migration lacks ${shape.source}`);
  });
});

describe("a malformed call is rejected before any query", () => {
  const cases: Array<[string, string, string, string, string]> = [
    ["empty trip", "", "telegram", "5550001", "trip"],
    ["unknown channel", "trip_x", "sms", "5550001", "channel"],
    ["empty channel", "trip_x", "", "5550001", "channel"],
    ["a case-variant channel", "trip_x", "Telegram", "5550001", "channel"],
    ["a wa_ hash under telegram", "trip_x", "telegram", `wa_${"a".repeat(32)}`, "sender_key"],
    ["a telegram id under whatsapp", "trip_x", "whatsapp", "5550001", "sender_key"],
    ["a webu_ hash under whatsapp", "trip_x", "whatsapp", `webu_${"a".repeat(32)}`, "sender_key"],
    ["a wa_ hash under web", "trip_x", "web", `wa_${"a".repeat(32)}`, "sender_key"],
    ["a negative (group) telegram id", "trip_x", "telegram", "-100123", "sender_key"],
    ["a 21-digit telegram id", "trip_x", "telegram", "1".repeat(21), "sender_key"],
    ["an empty key", "trip_x", "telegram", "", "sender_key"],
    ["a short wa_ hash", "trip_x", "whatsapp", `wa_${"a".repeat(31)}`, "sender_key"],
    ["an upper-case wa_ hash", "trip_x", "whatsapp", `wa_${"A".repeat(32)}`, "sender_key"],
    ["a phone number", "trip_x", "whatsapp", "+15551234567", "sender_key"],
    ["a trailing newline (anchor bypass)", "trip_x", "telegram", "5550001\n", "sender_key"],
    ["an SQL-looking key", "trip_x", "telegram", "1; DROP TABLE x", "sender_key"],
  ];
  for (const [name, trip, channel, key, reason] of cases) {
    test(name, async () => {
      const { db, calls } = stubDb(switchAnswer(true));
      assert.deepEqual(await resolveIdentity(db, trip, channel, key), { kind: "rejected", reason });
      assert.equal(calls.length, 0, "no query for a rejected call");
    });
  }
  test("non-string inputs", async () => {
    const { db, calls } = stubDb(switchAnswer(true));
    assert.deepEqual(await resolveIdentity(db, undefined as never, "telegram", "1"), { kind: "rejected", reason: "trip" });
    assert.deepEqual(await resolveIdentity(db, "trip_x", "telegram", 5550001 as never), { kind: "rejected", reason: "sender_key" });
    assert.deepEqual(await resolveIdentity(db, "trip_x", null as never, "1"), { kind: "rejected", reason: "channel" });
    assert.equal(calls.length, 0);
  });
});

describe("the per-trip switch", () => {
  test("off: reports 'disabled' after ONE switch read and never touches trip_identities", async () => {
    const { db, calls } = stubDb(switchAnswer(false));
    assert.deepEqual(await resolveIdentity(db, "trip_x", "whatsapp", wa()), { kind: "disabled" });
    assert.equal(calls.length, 1);
    assert.match(calls[0]!, /feature_enabled/);
  });
  test("an unreadable switch is off (fail safe), logged by name only", async () => {
    const { db, calls } = stubDb(() => { throw Object.assign(new Error("connection refused postgres://user:secret@host/db"), { code: "08006" }); });
    const lines: string[] = [];
    assert.deepEqual(await resolveIdentity(db, "trip_x", "telegram", "5550001", { log: (l) => lines.push(l) }), { kind: "disabled" });
    assert.equal(calls.length, 1);
    assert.ok(lines.every((l) => !l.includes("secret") && !l.includes("5550001")));
  });
  test("a switch answer that is not the boolean true is off", async () => {
    for (const bad of ["true", 1, null, undefined]) {
      const { db } = stubDb((sql) => (sql.includes("feature_enabled") ? { rows: [{ enabled: bad }] } : { rows: [] }));
      assert.deepEqual(await resolveIdentity(db, "trip_x", "telegram", "5550001"), { kind: "disabled" });
    }
  });
  test("a failure of the RECORD read is not turned into 'nobody': it propagates", async () => {
    const { db } = stubDb((sql) => { if (sql.includes("feature_enabled")) return { rows: [{ enabled: true }] }; throw new Error("table missing"); });
    await assert.rejects(resolveIdentity(db, "trip_x", "web", web()), /table missing/);
  });
});

describe("a row this code cannot rank names nobody (the second wall behind the table's CHECK)", () => {
  const row = (over: Record<string, unknown>) => ({
    participant_username: "zack", display_name: "Zack", verified_via: "organizer_confirmed", decided_by: "organizer", state: "seen",
    first_seen_at: new Date("2026-12-16T10:00:00Z"), last_seen_at: new Date("2026-12-16T10:00:00Z"), last_photo_at: null, account_user_id: null, membership_role: null, ...over,
  });
  const resolveWith = async (over: Record<string, unknown>) => {
    const { db } = stubDb((sql) => (sql.includes("feature_enabled") ? { rows: [{ enabled: true }] } : sql.includes("trip_identities") ? { rows: [row(over)] } : { rows: [] }));
    return resolveIdentity(db, "trip_x", "whatsapp", wa());
  };
  for (const over of [{ decided_by: null }, { decided_by: "admin" }, { decided_by: "ORGANIZER" }, { verified_via: null }, { state: "banished" }]) {
    test(JSON.stringify(over), async () => {
      const r = await resolveWith(over);
      assert.equal(r.kind, "found");
      assert.equal(r.kind === "found" ? r.identity.username : "x", null);
      assert.equal(r.kind === "found" ? r.identity.noPersonReason : "x", "unprovenanced");
    });
  }
  test("the control: a well-formed row resolves", async () => {
    const r = await resolveWith({});
    assert.equal(r.kind === "found" ? r.identity.username : null, "zack");
  });
});

describe("the conflict rule: organizer > self-claim > inference; later organizer decision wins", () => {
  test("ranks: organizer and site 3, self 2, system 1, anything else 0 (unknown ranks lowest)", () => {
    assert.deepEqual(["organizer", "site", "self", "system"].map(decisionRank), [3, 3, 2, 1]);
    for (const unknown of [null, undefined, "", "admin", "Organizer", 3, {}, "self ", "systems"]) assert.equal(decisionRank(unknown), 0);
  });
  const t = (n: number) => new Date(Date.UTC(2026, 11, 16, 10, n));
  const d = (decidedBy: unknown, n: number | null) => ({ decidedBy, decidedAt: n === null ? null : t(n) });
  test("higher rank wins whatever the time", () => {
    assert.equal(decisionSupersedes(d("organizer", 1), d("self", 59)), true);
    assert.equal(decisionSupersedes(d("self", 59), d("organizer", 1)), false);
    assert.equal(decisionSupersedes(d("self", 59), d("system", 1)), true);
    assert.equal(decisionSupersedes(d("system", 59), d("self", 1)), false);
    assert.equal(decisionSupersedes(d("system", 59), d("organizer", 1)), false);
  });
  test("a site decision ranks as an organizer's, in both directions", () => {
    assert.equal(decisionSupersedes(d("site", 5), d("organizer", 1)), true, "later site beats earlier organizer");
    assert.equal(decisionSupersedes(d("organizer", 5), d("site", 1)), true);
    assert.equal(decisionSupersedes(d("site", 1), d("organizer", 5)), false);
    assert.equal(decisionSupersedes(d("site", 5), d("self", 59)), true);
  });
  test("between two organizer decisions the later wins; equal times change nothing (a replay)", () => {
    assert.equal(decisionSupersedes(d("organizer", 10), d("organizer", 5)), true);
    assert.equal(decisionSupersedes(d("organizer", 5), d("organizer", 10)), false);
    assert.equal(decisionSupersedes(d("organizer", 5), d("organizer", 5)), false);
  });
  test("an unrankable incoming decision never wins; with nothing held a ranked one does", () => {
    assert.equal(decisionSupersedes(d("admin", 59), d("system", 1)), false);
    assert.equal(decisionSupersedes(d(null, 59), null), false);
    assert.equal(decisionSupersedes(d("system", 1), null), true);
    assert.equal(decisionSupersedes(d("system", 1), undefined), true);
  });
  test("an unrankable HELD decision loses to any ranked one (unknown ranks lowest, never highest)", () => {
    assert.equal(decisionSupersedes(d("system", 1), d("admin", 59)), true);
    assert.equal(decisionSupersedes(d("system", 1), d(null, 59)), true);
  });
  test("unreadable times: incoming without a time loses a tie; held without a time loses a tie", () => {
    assert.equal(decisionSupersedes(d("organizer", null), d("organizer", 5)), false);
    assert.equal(decisionSupersedes(d("organizer", 5), d("organizer", null)), true);
    assert.equal(decisionSupersedes({ decidedBy: "organizer", decidedAt: "not a date" }, d("organizer", 5)), false);
    assert.equal(decisionSupersedes({ decidedBy: "organizer", decidedAt: t(9).toISOString() }, d("organizer", 5)), true);
  });
  test("an ignore an organizer (or the site) set is lifted only by an organizer; any other ignore by any ranked decision", () => {
    assert.equal(mayLiftIgnore("organizer", "organizer"), true);
    assert.equal(mayLiftIgnore("organizer", "site"), true);
    assert.equal(mayLiftIgnore("site", "organizer"), true);
    assert.equal(mayLiftIgnore("organizer", "self"), false);
    assert.equal(mayLiftIgnore("organizer", "system"), false);
    assert.equal(mayLiftIgnore("site", "self"), false);
    assert.equal(mayLiftIgnore("organizer", "admin"), false);
    assert.equal(mayLiftIgnore("self", "self"), true);
    assert.equal(mayLiftIgnore("system", "system"), true);
    assert.equal(mayLiftIgnore("self", null), false);
    assert.equal(mayLiftIgnore(null, "system"), true);
  });
});

describe("display names", () => {
  const key = wa();
  test("a trip name or a channel name is returned, trimmed", () => {
    assert.equal(safeDisplayName("  Zack  ", key), "Zack");
    assert.equal(safeDisplayName("דנה לוי", key), "דנה לוי");
    assert.equal(safeDisplayName("Dana 2", key), "Dana 2");
  });
  test("withheld: empty, non-string, over 80, the sender's own key, a key-looking value, a phone number, a name containing the key", () => {
    for (const bad of [undefined, null, 5, "", "   ", "x".repeat(81), key, `wa_${"b".repeat(32)}`, `webu_${"c".repeat(32)}`, `tid_${"d".repeat(32)}`, "+1 (555) 123-4567",
      "0501234567", "972 50 123 4567", "Zack 0501234567", `my id is ${key}`, `${key}!`]) {
      assert.equal(safeDisplayName(bad, key), null, String(bad));
    }
    assert.equal(safeDisplayName("5550001", "5550001"), null, "a Telegram name equal to the numeric key");
    assert.equal(safeDisplayName("Agent 5550001", "5550001"), null, "a name containing the numeric key");
  });
});

describe("lineUsername", () => {
  const found = (over: Partial<ResolvedIdentity>): IdentityResult => ({ kind: "found", identity: { source: "identity", username: "zack", displayName: null, role: "participant", unlinked: false, noPersonReason: null, state: "seen", firstSeenAt: null, lastSeenAt: null, lastPhotoAt: null, decidedBy: "self", verifiedVia: "group_chat_claim", ...over } });
  test("a person has a line; an unlinked one, nobody and every non-answer have none", () => {
    assert.equal(lineUsername(found({})), "zack");
    assert.equal(lineUsername(found({ unlinked: true })), null);
    assert.equal(lineUsername(found({ username: null, noPersonReason: "undecided" })), null);
    for (const r of [{ kind: "none" }, { kind: "disabled" }, { kind: "rejected", reason: "channel" }] as IdentityResult[]) assert.equal(lineUsername(r), null);
  });
});

describe("diffIdentity (pure)", () => {
  const person = (over: Partial<ResolvedIdentity> = {}): IdentityResult => ({ kind: "found", identity: { source: "identity", username: "zack", displayName: "Zack", role: "participant", unlinked: false, noPersonReason: null, state: "seen", firstSeenAt: null, lastSeenAt: null, lastPhotoAt: null, decidedBy: "self", verifiedVia: "group_chat_claim", ...over } });
  const nobody = (reason: ResolvedIdentity["noPersonReason"]): IdentityResult => ({ kind: "found", identity: { source: "identity", username: null, displayName: null, role: null, unlinked: false, noPersonReason: reason, state: "seen", firstSeenAt: null, lastSeenAt: null, lastPhotoAt: null, decidedBy: null, verifiedVia: null } });
  const old = { username: "zack", displayName: "Zack", role: "participant" };

  test("the same answer matches", () => {
    assert.deepEqual(diffIdentity("telegram", old, person()), { channel: "telegram", outcome: "match", kinds: [], newReason: null });
    assert.equal(diffIdentity("web", null, { kind: "none" }).outcome, "match");
    assert.equal(diffIdentity("web", null, nobody("undecided")).outcome, "match", "old nobody, new an undecided row: both nobody");
  });
  test("old answered, new did not: kind and the reason the new one has no person", () => {
    for (const reason of ["ignored", "left", "removed", "undecided", "unprovenanced"] as const) {
      assert.deepEqual(diffIdentity("whatsapp", old, nobody(reason)), { channel: "whatsapp", outcome: "differs", kinds: ["person_missing_in_new"], newReason: reason });
    }
    assert.deepEqual(diffIdentity("whatsapp", old, { kind: "none" }).newReason, "no_record");
  });
  test("new answered, old did not", () => {
    assert.deepEqual(diffIdentity("web", null, person()).kinds, ["person_missing_in_old"]);
  });
  test("each field is its own kind, and kinds add up", () => {
    assert.deepEqual(diffIdentity("telegram", old, person({ username: "other" })).kinds, ["username_differs"]);
    assert.deepEqual(diffIdentity("telegram", old, person({ role: "organizer" })).kinds, ["role_differs"]);
    assert.deepEqual(diffIdentity("telegram", old, person({ displayName: "Zack Z" })).kinds, ["display_name_differs"]);
    assert.deepEqual(diffIdentity("telegram", old, person({ unlinked: true })).kinds, ["unlinked_differs"]);
    assert.deepEqual(diffIdentity("telegram", old, person({ username: "o", role: "organizer", unlinked: true })).kinds, ["username_differs", "role_differs", "unlinked_differs"]);
  });
  test("an empty old username (a secondary organizer with no participant row) is none, and an old display name of '' is none", () => {
    const secondary = { username: "", displayName: null, role: "secondary_organizer" };
    const newSecondary: IdentityResult = { kind: "found", identity: { ...(person() as { identity: ResolvedIdentity }).identity, source: "organizer_record", username: null, displayName: null, role: "secondary_organizer", noPersonReason: "undecided" } };
    assert.equal(diffIdentity("telegram", secondary, newSecondary).outcome, "match");
    assert.equal(diffIdentity("telegram", { ...old, displayName: "" }, person({ displayName: null })).outcome, "match");
  });
  test("switch off or a rejected call: not compared, nothing to log", () => {
    assert.deepEqual(diffIdentity("telegram", old, { kind: "disabled" }), { channel: "telegram", outcome: "not_compared", kinds: [], newReason: "disabled" });
    assert.deepEqual(diffIdentity("sms", old, { kind: "rejected", reason: "channel" }).outcome, "not_compared");
    assert.equal(shadowLogLine(diffIdentity("telegram", old, { kind: "disabled" })), null);
    assert.equal(shadowLogLine(diffIdentity("telegram", old, person())), null);
  });
  test("the log line is fixed words: no username, name, key or trip", () => {
    const line = shadowLogLine(diffIdentity("whatsapp", { username: "zackarias", displayName: "Zackarias Q", role: "participant" }, nobody("ignored")))!;
    assert.deepEqual(JSON.parse(line), { level: "warn", event: "identity.shadow_diff", channel: "whatsapp", kinds: ["person_missing_in_new"], reason: "ignored" });
    assert.ok(!/zackarias/i.test(line));
  });
});

// ── database: every state of the resolution table, on every channel ───────────────────────────────────────────────────────────

describe("resolveIdentity on a real schema", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool.end(); });

  const at = (min: number) => new Date(Date.UTC(2026, 11, 16, 10, min));

  async function trip(on = true): Promise<{ tripId: string; ownerId: string }> {
    // 'draft' is before ready_private, so a trip-scoped set needs no --live.
    const tripId = await mkTrip(pool, { lifecycle: "draft" });
    const ownerId = await mkUser(pool, "Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (on) assert.equal((await setFeatureSwitch(pool, { switch: "single_identity", enabled: true, scope: "trip", trip: tripId })).ok, true);
    return { tripId, ownerId };
  }

  async function put(tripId: string, channel: string, key: string, over: Record<string, unknown> = {}): Promise<void> {
    const row: Record<string, unknown> = {
      id: `tid_${hex()}`, trip_id: tripId, channel, sender_key: key, first_seen_at: at(0), last_seen_at: at(30), state: "seen", ...over,
    };
    const cols = Object.keys(row);
    await pool.query(`INSERT INTO control_plane.trip_identities(${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})`, cols.map((c) => row[c]));
  }
  const decided = (username: string, via: string, by: string, over: Record<string, unknown> = {}) =>
    ({ participant_username: username, verified_via: via, decided_by: by, decided_at: at(10), ...over });

  const identityOf = (r: IdentityResult): ResolvedIdentity => { assert.equal(r.kind, "found"); return (r as { identity: ResolvedIdentity }).identity; };

  async function orgLink(tripId: string, userId: string, telegramId: string, revoked = false): Promise<void> {
    await pool.query(
      `INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via,revoked_at,revoked_reason)
       VALUES ($1,$2,$3,$4,'enrollment_redemption',$5,$6)`,
      [uid("tl"), userId, tripId, digestTelegramId(telegramId), revoked ? new Date() : null, revoked ? "owner_unlinked" : null]);
  }
  async function secondary(tripId: string, ownerId: string, telegramId: string, name: string | null, revoked = false): Promise<void> {
    const userId = await mkUser(pool, "Second");
    await mkMember(pool, tripId, userId, "organizer");
    await pool.query(
      `INSERT INTO control_plane.trip_secondary_organizers(id,trip_id,user_id,telegram_subject_digest,telegram_first_name,added_by,revoked_at,revoked_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [uid("so"), tripId, userId, digestTelegramId(telegramId), name, ownerId, revoked ? new Date() : null, revoked ? "removed_by_organizer" : null]);
  }

  test("switch off: 'disabled' even though a row exists; the same row resolves once the switch is on", async () => {
    const { tripId } = await trip(false);
    const key = wa();
    await put(tripId, "whatsapp", key, decided("zack", "organizer_confirmed", "organizer"));
    assert.deepEqual(await resolveIdentity(pool, tripId, "whatsapp", key), { kind: "disabled" });
    await setFeatureSwitch(pool, { switch: "single_identity", enabled: true, scope: "trip", trip: tripId });
    assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key)).username, "zack");
    await setFeatureSwitch(pool, { switch: "single_identity", enabled: false, scope: "trip", trip: tripId });
    assert.deepEqual(await resolveIdentity(pool, tripId, "whatsapp", key), { kind: "disabled" });
  });

  test("the switch is per trip: another trip with it off is disabled; an unknown trip id is off", async () => {
    const on = await trip(true); const off = await trip(false);
    const key = wa();
    await put(off.tripId, "whatsapp", key, decided("zack", "organizer_confirmed", "organizer"));
    assert.equal((await resolveIdentity(pool, on.tripId, "whatsapp", key)).kind, "none");
    assert.equal((await resolveIdentity(pool, off.tripId, "whatsapp", key)).kind, "disabled");
    assert.equal((await resolveIdentity(pool, "trip_that_does_not_exist", "whatsapp", key)).kind, "disabled");
  });

  test("a row of ANOTHER trip, channel or sender never answers", async () => {
    const a = await trip(); const b = await trip();
    const key = wa();
    await put(a.tripId, "whatsapp", key, decided("zack", "organizer_confirmed", "organizer"));
    assert.equal((await resolveIdentity(pool, b.tripId, "whatsapp", key)).kind, "none");
    assert.equal((await resolveIdentity(pool, a.tripId, "whatsapp", wa())).kind, "none");
    assert.equal((await resolveIdentity(pool, a.tripId, "telegram", "5550009")).kind, "none");
  });

  describe("WhatsApp", () => {
    test("no row is nobody", async () => {
      const { tripId } = await trip();
      assert.deepEqual(await resolveIdentity(pool, tripId, "whatsapp", wa()), { kind: "none" });
    });

    test("undecided: no username, only the cleaned channel name, times reported", async () => {
      const { tripId } = await trip(); const key = wa();
      await put(tripId, "whatsapp", key, { display_name: "Zack's phone", last_photo_at: at(20) });
      assert.deepEqual(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key)), {
        source: "identity", username: null, displayName: "Zack's phone", role: null, unlinked: false, noPersonReason: "undecided", state: "seen",
        firstSeenAt: at(0).toISOString(), lastSeenAt: at(30).toISOString(), lastPhotoAt: at(20).toISOString(), decidedBy: null, verifiedVia: null,
      });
    });

    test("decided by an organizer, no account: a participant, with provenance and times", async () => {
      const { tripId } = await trip(); const key = wa();
      await put(tripId, "whatsapp", key, decided("zack", "organizer_confirmed", "organizer", { display_name: "Zack" }));
      assert.deepEqual(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key)), {
        source: "identity", username: "zack", displayName: "Zack", role: "participant", unlinked: false, noPersonReason: null, state: "seen",
        firstSeenAt: at(0).toISOString(), lastSeenAt: at(30).toISOString(), lastPhotoAt: null, decidedBy: "organizer", verifiedVia: "organizer_confirmed",
      });
    });

    test("the role is derived from the account's ACTIVE membership, never stored: owner, organizer, member, none", async () => {
      const { tripId, ownerId } = await trip();
      const orgUser = await mkUser(pool, "Org"); await mkMember(pool, tripId, orgUser, "organizer");
      const memberUser = await mkUser(pool, "Mem"); await mkMember(pool, tripId, memberUser, "member");
      const mk = async (user: string | null, username: string) => {
        const key = wa();
        await put(tripId, "whatsapp", key, decided(username, "dashboard_code", "self", { account_user_id: user }));
        return identityOf(await resolveIdentity(pool, tripId, "whatsapp", key)).role;
      };
      assert.equal(await mk(ownerId, "dana"), "organizer");
      assert.equal(await mk(orgUser, "ori"), "secondary_organizer");
      assert.equal(await mk(memberUser, "mia"), "participant");
      assert.equal(await mk(null, "noa"), "participant");
    });

    test("a member removed (membership no longer active) resolves to nobody, including a demoted organizer's account", async () => {
      const { tripId } = await trip();
      const user = await mkUser(pool, "Gone");
      const membership = await mkMember(pool, tripId, user, "member");
      const key = wa();
      await put(tripId, "whatsapp", key, decided("gil", "dashboard_code", "self", { account_user_id: user, display_name: "Gil" }));
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key)).username, "gil");
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE id = $1", [membership]);
      const gone = identityOf(await resolveIdentity(pool, tripId, "whatsapp", key));
      assert.equal(gone.username, null); assert.equal(gone.role, null); assert.equal(gone.noPersonReason, "removed");
    });

    test("a removed roster member (the caller's active roster does not list them) is nobody; listed, they resolve", async () => {
      const { tripId } = await trip(); const key = wa();
      await put(tripId, "whatsapp", key, decided("gil", "organizer_confirmed", "organizer"));
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key, { roster: new Set(["noa"]) })).noPersonReason, "removed");
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key, { roster: ["noa"] })).username, null);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key, { roster: new Set(["gil"]) })).username, "gil");
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key, { roster: null })).username, "gil");
    });

    test("ignored: no person, no name, no role; the times are still reported; an ignore keeps no display name", async () => {
      const { tripId } = await trip(); const key = wa();
      await put(tripId, "whatsapp", key, decided("zack", "organizer_confirmed", "organizer", { state: "ignored", last_photo_at: at(25) }));
      const r = identityOf(await resolveIdentity(pool, tripId, "whatsapp", key));
      assert.deepEqual({ ...r }, {
        source: "identity", username: null, displayName: null, role: null, unlinked: false, noPersonReason: "ignored", state: "ignored",
        firstSeenAt: at(0).toISOString(), lastSeenAt: at(30).toISOString(), lastPhotoAt: at(25).toISOString(), decidedBy: "organizer", verifiedVia: "organizer_confirmed",
      });
      assert.equal(lineUsername({ kind: "found", identity: r }), null);
    });

    test("left: no person, even though a username and name are stored; the next sighting (state seen) brings them back", async () => {
      const { tripId } = await trip(); const key = wa();
      await put(tripId, "whatsapp", key, decided("zack", "group_membership", "self", { state: "left", display_name: "Zack" }));
      const left = identityOf(await resolveIdentity(pool, tripId, "whatsapp", key));
      assert.equal(left.username, null); assert.equal(left.displayName, null); assert.equal(left.role, null); assert.equal(left.noPersonReason, "left"); assert.equal(left.state, "left");
      await pool.query("UPDATE control_plane.trip_identities SET state = 'seen' WHERE trip_id = $1 AND sender_key = $2", [tripId, key]);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key)).username, "zack");
    });
  });

  describe("Telegram", () => {
    test("no row, no organizer record: nobody", async () => {
      const { tripId } = await trip();
      assert.deepEqual(await resolveIdentity(pool, tripId, "telegram", tg()), { kind: "none" });
    });

    test("undecided, then a self-claim: a participant, via group_chat_claim", async () => {
      const { tripId } = await trip(); const id = tg();
      await put(tripId, "telegram", id, { display_name: "Zack T" });
      const undecided = identityOf(await resolveIdentity(pool, tripId, "telegram", id));
      assert.deepEqual([undecided.username, undecided.role, undecided.noPersonReason, undecided.displayName], [null, null, "undecided", "Zack T"]);
      await pool.query("UPDATE control_plane.trip_identities SET participant_username='zack', verified_via='group_chat_claim', decided_by='self', decided_at=$3 WHERE trip_id=$1 AND sender_key=$2", [tripId, id, at(5)]);
      const claimed = identityOf(await resolveIdentity(pool, tripId, "telegram", id));
      assert.deepEqual([claimed.username, claimed.role, claimed.decidedBy, claimed.verifiedVia, claimed.unlinked], ["zack", "participant", "self", "group_chat_claim", false]);
    });

    test("main organizer: a LIVE per-trip organizer link whose user holds an active owner membership", async () => {
      const { tripId, ownerId } = await trip(); const id = tg();
      await put(tripId, "telegram", id, decided("avi", "interview_chat", "organizer"));
      // Before the link exists the stored fact alone does not make an organizer.
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", id)).role, "participant");
      await orgLink(tripId, ownerId, id);
      const r = identityOf(await resolveIdentity(pool, tripId, "telegram", id));
      assert.deepEqual([r.username, r.role, r.unlinked], ["avi", "organizer", false]);
    });

    test("an organizer link of a user who is NOT an active owner (an organizer-role member, a removed owner) does not make a main organizer", async () => {
      const { tripId } = await trip(); const id = tg();
      const user = await mkUser(pool, "Org"); const m = await mkMember(pool, tripId, user, "organizer");
      await put(tripId, "telegram", id, decided("ori", "interview_chat", "organizer"));
      await orgLink(tripId, user, id);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", id)).role, "participant");
      await pool.query("UPDATE control_plane.trip_memberships SET role='owner' WHERE id=$1", [m]);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", id)).role, "organizer");
      await pool.query("UPDATE control_plane.trip_memberships SET status='revoked' WHERE id=$1", [m]);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", id)).role, "participant");
    });

    test("an organizer link with NO person (undecided row, or no row at all) is no organizer: the role rides on a person, as in the old resolver", async () => {
      const { tripId, ownerId } = await trip(); const withRow = tg(), bare = tg();
      await put(tripId, "telegram", withRow, {});
      await orgLink(tripId, ownerId, withRow);
      await orgLink(tripId, ownerId, bare);
      const r = identityOf(await resolveIdentity(pool, tripId, "telegram", withRow));
      assert.deepEqual([r.username, r.role, r.noPersonReason], [null, null, "undecided"]);
      assert.equal(await resolveTripPerson(pool, tripId, withRow), null);
      assert.deepEqual(await resolveIdentity(pool, tripId, "telegram", bare), { kind: "none" });
      assert.equal(await resolveTripPerson(pool, tripId, bare), null);
    });

    test("a demoted organizer (revoked link, no live one) is a participant with the unlinked flag and no line; a live relink lifts it", async () => {
      const { tripId, ownerId } = await trip(); const id = tg();
      await put(tripId, "telegram", id, decided("avi", "interview_chat", "organizer", { display_name: "Avi" }));
      await orgLink(tripId, ownerId, id, true);
      const demoted = identityOf(await resolveIdentity(pool, tripId, "telegram", id));
      assert.deepEqual([demoted.username, demoted.displayName, demoted.role, demoted.unlinked], ["avi", "Avi", "participant", true]);
      assert.equal(lineUsername({ kind: "found", identity: demoted }), null);
      await orgLink(tripId, ownerId, id);
      const relinked = identityOf(await resolveIdentity(pool, tripId, "telegram", id));
      assert.deepEqual([relinked.role, relinked.unlinked], ["organizer", false]);
      assert.equal(lineUsername({ kind: "found", identity: relinked }), "avi");
    });

    test("secondary organizer: with a decided row, with an undecided row, and with NO row (the old resolver answers that last one too)", async () => {
      const { tripId, ownerId } = await trip();
      const decidedId = tg(), undecidedId = tg(), bareId = tg();
      await put(tripId, "telegram", decidedId, decided("sami", "group_chat_claim", "self"));
      await put(tripId, "telegram", undecidedId, {});
      await secondary(tripId, ownerId, decidedId, "Sami");
      await secondary(tripId, ownerId, undecidedId, "Una");
      await secondary(tripId, ownerId, bareId, "Bare");
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", decidedId)).role, "secondary_organizer");
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", decidedId)).username, "sami");
      const undecided = identityOf(await resolveIdentity(pool, tripId, "telegram", undecidedId));
      assert.deepEqual([undecided.username, undecided.role, undecided.noPersonReason], [null, "secondary_organizer", "undecided"]);
      const bare = identityOf(await resolveIdentity(pool, tripId, "telegram", bareId));
      assert.deepEqual([bare.source, bare.username, bare.displayName, bare.role, bare.state, bare.firstSeenAt, bare.lastSeenAt], ["organizer_record", null, "Bare", "secondary_organizer", null, null, null]);
    });

    test("a revoked secondary organizer, and one whose membership ended, is nobody", async () => {
      const { tripId, ownerId } = await trip();
      const revoked = tg(), ended = tg();
      await secondary(tripId, ownerId, revoked, "Rev", true);
      assert.deepEqual(await resolveIdentity(pool, tripId, "telegram", revoked), { kind: "none" });
      await secondary(tripId, ownerId, ended, "End");
      await pool.query(`UPDATE control_plane.trip_memberships SET status='revoked' WHERE trip_id=$1 AND user_id=(SELECT user_id FROM control_plane.trip_secondary_organizers WHERE telegram_subject_digest=$2)`, [tripId, digestTelegramId(ended)]);
      assert.deepEqual(await resolveIdentity(pool, tripId, "telegram", ended), { kind: "none" });
    });

    test("ignored and left Telegram senders are no person, and an ignored one is not an organizer either", async () => {
      const { tripId, ownerId } = await trip();
      const ignored = tg(), left = tg();
      await put(tripId, "telegram", ignored, decided("zed", "group_chat_claim", "organizer", { state: "ignored" }));
      await put(tripId, "telegram", left, decided("lee", "group_chat_claim", "self", { state: "left" }));
      await orgLink(tripId, ownerId, ignored);
      const i = identityOf(await resolveIdentity(pool, tripId, "telegram", ignored));
      assert.deepEqual([i.username, i.role, i.noPersonReason], [null, null, "ignored"]);
      const l = identityOf(await resolveIdentity(pool, tripId, "telegram", left));
      assert.deepEqual([l.username, l.role, l.noPersonReason], [null, null, "left"]);
    });

    test("an organizer link on another trip does not make an organizer here", async () => {
      const here = await trip(); const there = await trip(); const id = tg();
      await put(here.tripId, "telegram", id, decided("avi", "interview_chat", "organizer"));
      await orgLink(there.tripId, there.ownerId, id);
      assert.equal(identityOf(await resolveIdentity(pool, here.tripId, "telegram", id)).role, "participant");
    });
  });

  describe("web chat", () => {
    test("derived from the login: a participant via site_login (system), or by the account's membership when the row has one", async () => {
      const { tripId, ownerId } = await trip(); const key = web(), ownerKey = web();
      await put(tripId, "web", key, decided("noa", "site_login", "system", { display_name: "Noa" }));
      await put(tripId, "web", ownerKey, decided("avi", "site_login", "system", { account_user_id: ownerId }));
      const r = identityOf(await resolveIdentity(pool, tripId, "web", key));
      assert.deepEqual([r.username, r.role, r.decidedBy, r.verifiedVia, r.displayName], ["noa", "participant", "system", "site_login", "Noa"]);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "web", ownerKey)).role, "organizer");
    });
    test("undecided, ignored: no person; no row: nobody", async () => {
      const { tripId } = await trip(); const a = web(), b = web();
      await put(tripId, "web", a, {});
      await put(tripId, "web", b, decided("noa", "site_login", "organizer", { state: "ignored" }));
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "web", a)).noPersonReason, "undecided");
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "web", b)).noPersonReason, "ignored");
      assert.deepEqual(await resolveIdentity(pool, tripId, "web", web()), { kind: "none" });
    });
    test("the same hash filed under another channel is not found: a key is only read under its own channel", async () => {
      const { tripId } = await trip(); const key = web();
      await put(tripId, "web", key, decided("noa", "site_login", "system"));
      assert.deepEqual(await resolveIdentity(pool, tripId, "whatsapp", key), { kind: "rejected", reason: "sender_key" });
    });
  });

  describe("provenance and the conflict rule, as stored", () => {
    test("the resolver reports who decided: site, organizer, self, system (a row names one decider; the writer, not the reader, arbitrates)", async () => {
      const { tripId } = await trip();
      for (const by of ["site", "organizer", "self", "system"]) {
        const key = wa();
        await put(tripId, "whatsapp", key, decided(`zack_${by}`, by === "site" ? "site_assignment" : "organizer_confirmed", by));
        assert.equal(identityOf(await resolveIdentity(pool, tripId, "whatsapp", key)).decidedBy, by);
      }
    });
  });

  describe("nothing it returns names the sender", () => {
    test("for every channel and every state, the serialised answer carries no sender key, no phone number, no wa_/webu_/tid_ value", async () => {
      const { tripId, ownerId } = await trip();
      const phone = "+15551234567";
      const senders: Array<{ channel: "telegram" | "whatsapp" | "web"; key: string }> = [];
      const fresh = (channel: "telegram" | "whatsapp" | "web") => { const key = channel === "telegram" ? tg() : channel === "whatsapp" ? wa() : web(); senders.push({ channel, key }); return key; };
      for (const channel of ["telegram", "whatsapp", "web"] as const) {
        const via = channel === "telegram" ? "group_chat_claim" : channel === "whatsapp" ? "organizer_confirmed" : "site_login";
        // Hostile names, as a sender can choose them: their own key, a phone number, an alias, a name with a number in it, a name with the key inside.
        for (const hostile of ["<KEY>", phone, `wa_${hex()}`, "Zack 0501234567", "Zack <KEY>", null, "Zack"]) {
          const name = (key: string) => (hostile === null ? null : hostile.replace("<KEY>", key));
          const undecided = fresh(channel); await put(tripId, channel, undecided, { display_name: name(undecided) });
          const named = fresh(channel); await put(tripId, channel, named, decided(`u${hex(4)}`, via, "organizer", { display_name: name(named) }));
          const left = fresh(channel); await put(tripId, channel, left, decided(`u${hex(4)}`, via, "organizer", { state: "left", display_name: name(left) }));
        }
      }
      // The hostile names were withheld and the harmless ones kept: of the 3 rows per name, "Zack" and nothing else survives as a name.
      for (const channel of ["telegram", "whatsapp", "web"] as const) {
        const names = new Set<string | null>();
        for (const s of senders.filter((x) => x.channel === channel)) {
          const r = await resolveIdentity(pool, tripId, channel, s.key);
          if (r.kind === "found") names.add(r.identity.displayName);
        }
        assert.deepEqual([...names].filter((n) => n !== null), ["Zack"], `${channel}: ${[...names]}`);
        assert.ok(names.has(null), "withheld names come back null");
      }
      const ignoredKey = wa(); senders.push({ channel: "whatsapp", key: ignoredKey });
      await put(tripId, "whatsapp", ignoredKey, decided("zed", "organizer_confirmed", "organizer", { state: "ignored" }));
      const bare = tg(); await secondary(tripId, ownerId, bare, `Bare ${bare}`); senders.push({ channel: "telegram", key: bare });
      let checked = 0;
      for (const { channel, key } of senders) {
        const text = JSON.stringify(await resolveIdentity(pool, tripId, channel, key));
        // Rows were only made for some of the keys above; every one is asked, and none may leak.
        assert.ok(!text.includes(key), `${channel} answer holds its own key`);
        assert.ok(!text.includes(phone) && !/wa_[0-9a-f]{32}|webu_[0-9a-f]{32}|tid_[0-9a-f]{32}/.test(text) && !/0501234567/.test(text), `${channel} answer holds an id or phone: ${text}`);
        for (const other of senders) if (other.key.length > 8) assert.ok(!text.includes(other.key), "another sender's key");
        checked += 1;
      }
      assert.ok(checked > 40, `only ${checked} senders checked`);
    });
  });

  describe("parity with the OLD resolvers, and the divergences a dual-read will report", () => {
    const personLink = (tripId: string, id: string, username: string, role: string, extra: { platform?: string; via?: string; account?: string | null } = {}) =>
      pool.query(
        `INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform,account_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [uid("tpl"), tripId, id, username, username.toUpperCase(), role, extra.via ?? "interview_chat", extra.platform ?? "telegram", extra.account ?? null]);

    test("Telegram participant: the same answer", async () => {
      const { tripId } = await trip(); const id = tg();
      await personLink(tripId, id, "zack", "participant", { via: "group_chat_claim" });
      await put(tripId, "telegram", id, decided("zack", "group_chat_claim", "self", { display_name: "ZACK" }));
      const diff = await shadowCompare(pool, tripId, "telegram", id, await resolveTripPerson(pool, tripId, id));
      assert.deepEqual(diff, { channel: "telegram", outcome: "match", kinds: [], newReason: null });
    });

    test("Telegram main organizer WITH a live per-trip link: the same answer", async () => {
      const { tripId, ownerId } = await trip(); const id = tg();
      await personLink(tripId, id, "avi", "organizer");
      await orgLink(tripId, ownerId, id);
      await put(tripId, "telegram", id, decided("avi", "interview_chat", "organizer", { display_name: "AVI" }));
      assert.equal((await shadowCompare(pool, tripId, "telegram", id, await resolveTripPerson(pool, tripId, id))).outcome, "match");
    });

    test("Telegram organizer by the stored person link ALONE (no live per-trip link): the old path says organizer, the new reads LOWER (role_differs), never higher", async () => {
      const { tripId } = await trip(); const id = tg();
      await personLink(tripId, id, "avi", "organizer");
      await put(tripId, "telegram", id, decided("avi", "interview_chat", "organizer", { display_name: "AVI" }));
      const old = await resolveTripPerson(pool, tripId, id);
      assert.equal(old?.role, "organizer");
      const diff = await shadowCompare(pool, tripId, "telegram", id, old);
      assert.deepEqual([diff.outcome, diff.kinds], ["differs", ["role_differs"]]);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", id)).role, "participant");
    });

    test("Telegram stored PARTICIPANT whose account also holds a live owner link: the new role reads HIGHER (organizer, as isMainTripOrganizer says); named as role_differs", async () => {
      const { tripId, ownerId } = await trip(); const id = tg();
      await personLink(tripId, id, "zack", "participant", { via: "group_chat_claim" });
      await orgLink(tripId, ownerId, id);
      await put(tripId, "telegram", id, decided("zack", "group_chat_claim", "self", { display_name: "ZACK" }));
      const old = await resolveTripPerson(pool, tripId, id);
      assert.equal(old?.role, "participant");
      const diff = await shadowCompare(pool, tripId, "telegram", id, old);
      assert.deepEqual([diff.outcome, diff.kinds], ["differs", ["role_differs"]]);
      assert.equal(identityOf(await resolveIdentity(pool, tripId, "telegram", id)).role, "organizer");
    });

    test("Telegram demoted organizer: both say participant with the unlinked flag", async () => {
      const { tripId, ownerId } = await trip(); const id = tg();
      await personLink(tripId, id, "avi", "organizer");
      await orgLink(tripId, ownerId, id, true);
      await put(tripId, "telegram", id, decided("avi", "interview_chat", "organizer", { display_name: "AVI" }));
      const old = await resolveTripPerson(pool, tripId, id);
      assert.deepEqual([old?.role, old?.unlinked], ["participant", true]);
      assert.equal((await shadowCompare(pool, tripId, "telegram", id, old)).outcome, "match");
    });

    test("Telegram secondary organizer with no person row: the same answer (no username, secondary role)", async () => {
      const { tripId, ownerId } = await trip(); const id = tg();
      await secondary(tripId, ownerId, id, "Sami");
      const old = await resolveTripPerson(pool, tripId, id);
      assert.equal(old?.role, "secondary_organizer");
      assert.equal((await shadowCompare(pool, tripId, "telegram", id, old)).outcome, "match");
    });

    test("WhatsApp: a group-made link, an account link (owner and member): the same answer", async () => {
      const { tripId, ownerId } = await trip();
      const memberUser = await mkUser(pool, "Mem"); await mkMember(pool, tripId, memberUser, "member");
      for (const [username, account] of [["noa", null], ["dana", ownerId], ["mia", memberUser]] as const) {
        const key = wa();
        await personLink(tripId, key, username, "participant", { platform: "whatsapp", via: account ? "dashboard_code" : "organizer_confirmed", account });
        await put(tripId, "whatsapp", key, decided(username, account ? "dashboard_code" : "organizer_confirmed", "organizer", { account_user_id: account, display_name: username.toUpperCase() }));
        assert.equal((await shadowCompare(pool, tripId, "whatsapp", key, await resolveWhatsAppPerson(pool, tripId, key))).outcome, "match", username);
      }
    });

    test("WhatsApp ignored, group-made link: old suspends it, new says no person: the same (nobody)", async () => {
      const { tripId } = await trip(); const key = wa();
      await personLink(tripId, key, "zack", "participant", { platform: "whatsapp", via: "organizer_confirmed" });
      await pool.query("INSERT INTO control_plane.whatsapp_chat_presence(id,trip_id,sender_id,first_seen_at,last_seen_at,state) VALUES ($1,$2,$3,now(),now(),'ignored')", [`wip_${hex()}`, tripId, key]);
      await put(tripId, "whatsapp", key, decided("zack", "organizer_confirmed", "organizer", { state: "ignored" }));
      assert.equal((await shadowCompare(pool, tripId, "whatsapp", key, await resolveWhatsAppPerson(pool, tripId, key))).outcome, "match");
    });

    test("WhatsApp ignored, link with an ACCOUNT: old never suspends it, new says no person (ignored): named, not hidden", async () => {
      const { tripId, ownerId } = await trip(); const key = wa();
      await personLink(tripId, key, "dana", "participant", { platform: "whatsapp", via: "dashboard_code", account: ownerId });
      await pool.query("INSERT INTO control_plane.whatsapp_chat_presence(id,trip_id,sender_id,first_seen_at,last_seen_at,state) VALUES ($1,$2,$3,now(),now(),'ignored')", [`wip_${hex()}`, tripId, key]);
      await put(tripId, "whatsapp", key, decided("dana", "dashboard_code", "self", { state: "ignored", account_user_id: ownerId }));
      const old = await resolveWhatsAppPerson(pool, tripId, key);
      assert.equal(old?.username, "dana");
      assert.deepEqual(await shadowCompare(pool, tripId, "whatsapp", key, old), { channel: "whatsapp", outcome: "differs", kinds: ["person_missing_in_new"], newReason: "ignored" });
    });

    test("WhatsApp account whose membership ENDED: old still resolves a participant, new says removed", async () => {
      const { tripId } = await trip(); const key = wa();
      const user = await mkUser(pool, "Gone"); const membership = await mkMember(pool, tripId, user, "member");
      await personLink(tripId, key, "gil", "participant", { platform: "whatsapp", via: "dashboard_code", account: user });
      await put(tripId, "whatsapp", key, decided("gil", "dashboard_code", "self", { account_user_id: user, display_name: "GIL" }));
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE id = $1", [membership]);
      const old = await resolveWhatsAppPerson(pool, tripId, key);
      assert.equal(old?.username, "gil");
      assert.deepEqual(await shadowCompare(pool, tripId, "whatsapp", key, old), { channel: "whatsapp", outcome: "differs", kinds: ["person_missing_in_new"], newReason: "removed" });
    });

    test("WhatsApp left: old still resolves the link, new says no person (left)", async () => {
      const { tripId } = await trip(); const key = wa();
      await personLink(tripId, key, "noa", "participant", { platform: "whatsapp", via: "group_membership" });
      await put(tripId, "whatsapp", key, decided("noa", "group_membership", "self", { state: "left" }));
      const diff = await shadowCompare(pool, tripId, "whatsapp", key, await resolveWhatsAppPerson(pool, tripId, key));
      assert.deepEqual([diff.outcome, diff.kinds, diff.newReason], ["differs", ["person_missing_in_new"], "left"]);
    });

    test("web: the old answer is always nobody, so a decided web row is person_missing_in_old", async () => {
      const { tripId } = await trip(); const key = web();
      await put(tripId, "web", key, decided("noa", "site_login", "system"));
      assert.deepEqual((await shadowCompare(pool, tripId, "web", key, null)).kinds, ["person_missing_in_old"]);
    });

    test("with the switch off the helper costs one switch read and does not compare", async () => {
      const { tripId } = await trip(false);
      assert.deepEqual(await shadowCompare(pool, tripId, "whatsapp", wa(), { username: "x", role: "participant" }), { channel: "whatsapp", outcome: "not_compared", kinds: [], newReason: "disabled" });
    });

    test("it is a pure read: nothing in the table changes across a run of every state", async () => {
      const { tripId } = await trip();
      const key = wa();
      await put(tripId, "whatsapp", key, decided("zack", "organizer_confirmed", "organizer"));
      const before = await pool.query("SELECT count(*)::int AS n, max(last_seen_at) AS seen FROM control_plane.trip_identities");
      await resolveIdentity(pool, tripId, "whatsapp", key); await shadowCompare(pool, tripId, "whatsapp", key, null);
      const after = await pool.query("SELECT count(*)::int AS n, max(last_seen_at) AS seen FROM control_plane.trip_identities");
      assert.deepEqual(after.rows, before.rows);
    });
  });
});
