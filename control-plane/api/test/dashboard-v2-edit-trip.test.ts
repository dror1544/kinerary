/**
 * Edit trip, first slice (docs/specs/sprint-9/x-dashboard-user-pages.md, S4): PATCH /v1/trips/:id { name?, destination?, type? }.
 *
 * Gates (each one a test below): the trip's OWNER on a full session, ten a minute, the per-trip switch `dashboard_v2` on; every other
 * caller, another trip, a switch that is off, and a Telegram-minted session get a 404 or a refusal BEFORE anything is read or written.
 * The name goes to the trip's site first (a site that cannot take it changes nothing here), then the trip row, which is marked edited.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { checkTripText, sha256, type PortalDependencies, type RuntimeAccountAdapter } from "../src/portal.js";
import { PORTAL_SCOPE_POLICY } from "../src/portal-scope.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const ORIGIN = "http://portal.example.test";
const hex = () => randomBytes(8).toString("hex");

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

describe("checkTripText: one plain sentence per refusal", () => {
  test("accepts ordinary names in any script, trims and folds spaces; refuses short, long, markup and hidden characters", () => {
    assert.deepEqual(checkTripText("  Alsace   Christmas ", "name"), { ok: true, value: "Alsace Christmas" });
    assert.deepEqual(checkTripText("Alsace\nChristmas", "name"), { ok: true, value: "Alsace Christmas" }, "a line break is a space");
    assert.deepEqual(checkTripText("אלזס בחגים", "name"), { ok: true, value: "אלזס בחגים" });
    for (const bad of [5, null, undefined, "", " ", "x", "x".repeat(81), "<b>Hi</b>", "a​b", "a‮b", "a\u0000b"]) {
      const checked = checkTripText(bad, "name");
      assert.equal(checked.ok, false, JSON.stringify(bad));
      if (!checked.ok) assert.match(checked.sentence, /^The name /);
    }
    assert.equal(checkTripText("x".repeat(120), "destination").ok, true);
    assert.equal(checkTripText("x".repeat(121), "destination").ok, false);
  });
});

describe("dashboard_v2: Edit trip (name, destination, type)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  const siteCalls: Array<{ tripId: string; title: string; updatedBy: string }> = [];
  const site: { fail: boolean; absent: boolean; stores: ((title: string) => string) | null } = { fail: false, absent: false, stores: null };
  const logLines: string[] = [];
  const runtimeAccounts: RuntimeAccountAdapter = {
    participantExists: async () => true,
    provisionParticipant: async () => {},
    setTripName: async (input) => {
      if (site.fail) throw new Error("RUNTIME_TRIP_DETAILS_FAILED_502");
      siteCalls.push(input);
      // The site cleans text its own way and answers with what it stored; a test can make it differ.
      return site.stores ? site.stores(input.title) : input.title;
    },
  };
  const makeApp = () => buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts: site.absent ? { participantExists: async () => true, provisionParticipant: async () => {} } : runtimeAccounts,
      publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: (line: string) => { logLines.push(line); },
    } as PortalDependencies,
  });
  let app: ReturnType<typeof makeApp>;
  before(async () => { pool = await freshDatabase(); app = makeApp(); });
  after(async () => { await app.close(); await pool.end(); });

  type Sess = { cookie: string; csrf: string };
  async function fullSession(userId: string): Promise<Sess> {
    const raw = `sess-${hex()}`, csrf = `csrf-${hex()}`;
    await pool.query(
      "INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at) VALUES ($1,$2,$3,$4,now() + interval '1 hour')",
      [uid("wsess"), userId, sha256(raw), sha256(csrf)]);
    return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
  }
  const call = (session: Sess | null, payload: unknown, tripId: string) => app.inject({
    method: "PATCH", url: `/v1/trips/${tripId}`,
    headers: { ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}), origin: ORIGIN, "content-type": "application/json" },
    payload: JSON.stringify(payload),
  });
  const notFound = (r: { statusCode: number; body: string }) => { assert.equal(r.statusCode, 404, r.body); assert.deepEqual(JSON.parse(r.body), { error: "NOT_FOUND" }); };
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const row = async (tripId: string) => (await pool.query<{ title: string | null; destination_label: string | null; trip_type: string | null; details_edited_at: Date | null; details_edited_fields: string[] }>(
    "SELECT title, destination_label, trip_type, details_edited_at, details_edited_fields FROM control_plane.trips WHERE id = $1", [tripId])).rows[0]!;

  const fixture = async (opts: { switchOn?: boolean; siteReady?: boolean } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    if (opts.siteReady !== false) {
      await pool.query("INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state) VALUES ($1, $2, 'ready')", [tripId, `route_${hex()}`]);
    }
    await pool.query("UPDATE control_plane.trips SET destination_label = 'Colmar', trip_type = 'family' WHERE id = $1", [tripId]);
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    const otherTrip = await mkTrip(pool, { title: "Elsewhere" });
    const otherOwnerId = await mkUser(pool, "Other Owner"); await mkMember(pool, otherTrip, otherOwnerId, "owner");
    if (opts.switchOn !== false) await setSwitch(tripId, true);
    return { tripId, owner: await fullSession(ownerId), organizer: await fullSession(organizerId), member: await fullSession(memberId), otherOwner: await fullSession(otherOwnerId), ownerId };
  };

  test("the policy row: changing a trip is an 'account' route, so a Telegram-minted session may not", () => {
    assert.equal(PORTAL_SCOPE_POLICY["PATCH /v1/trips/:id"], "account");
  });

  test("the owner changes the name, destination and type: the site is told the name first, the row follows and is marked edited, the answer is read back", async () => {
    const f = await fixture();
    siteCalls.length = 0;
    const r = await call(f.owner, { name: "  Alsace   Christmas ", destination: "Colmar, France", type: "couple" }, f.tripId);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(JSON.parse(r.body), { id: f.tripId, title: "Alsace Christmas", destination: "Colmar, France", tripType: "couple", startDate: null, endDate: null });
    assert.deepEqual(siteCalls, [{ tripId: f.tripId, title: "Alsace Christmas", updatedBy: f.ownerId }]);
    const stored = await row(f.tripId);
    assert.deepEqual({ title: stored.title, destination: stored.destination_label, type: stored.trip_type }, { title: "Alsace Christmas", destination: "Colmar, France", type: "couple" });
    assert.ok(stored.details_edited_at, "marked edited");
    assert.deepEqual(stored.details_edited_fields, ["destination", "name", "type"], "and which fields, so an interview confirmed again leaves exactly those alone");
    assert.ok(logLines.some((line) => line.includes("trip_details.edited") && line.includes("name,destination,type")), "the fields are logged");
    assert.ok(!logLines.join("\n").includes("Alsace Christmas"), "no value is logged");
  });

  test("one field alone leaves the others; destination and type never reach the site", async () => {
    const f = await fixture();
    siteCalls.length = 0;
    const r = await call(f.owner, { type: "group" }, f.tripId);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(JSON.parse(r.body), { id: f.tripId, title: "Alsace", destination: "Colmar", tripType: "group", startDate: null, endDate: null });
    assert.deepEqual(siteCalls, []);
    await call(f.owner, { destination: "Strasbourg" }, f.tripId);
    assert.deepEqual(siteCalls, []);
  });

  test("everyone else is a 404 before anything is read or written: an organizer, a member, another trip's owner, no session; a switch that is off", async () => {
    const f = await fixture();
    siteCalls.length = 0;
    for (const who of [f.organizer, f.member, f.otherOwner]) notFound(await call(who, { name: "Hijacked" }, f.tripId));
    const noSession = await call(null, { name: "Hijacked" }, f.tripId);
    assert.ok([401, 403].includes(noSession.statusCode), noSession.body);
    assert.deepEqual(await row(f.tripId).then((r) => [r.title, r.details_edited_at]), ["Alsace", null]);
    assert.deepEqual(siteCalls, []);
    const off = await fixture({ switchOn: false });
    notFound(await call(off.owner, { name: "Switched off" }, off.tripId));
    notFound(await call(f.owner, { name: "Not mine" }, "trip_does_not_exist"));
    assert.equal((await row(off.tripId)).title, "Alsace");
  });

  test("a bad body is refused with a plain sentence and nothing is written or sent", async () => {
    siteCalls.length = 0;
    const bad: Array<[unknown, string]> = [
      [{}, "INVALID_REQUEST"], [[], "INVALID_REQUEST"], [{ name: "ok name", colour: "red" }, "INVALID_REQUEST"],
      [{ name: 5 }, "INVALID_TRIP_NAME"], [{ name: "x" }, "INVALID_TRIP_NAME"], [{ name: "<b>Hi</b>" }, "INVALID_TRIP_NAME"], [{ name: "x".repeat(81) }, "INVALID_TRIP_NAME"],
      [{ destination: "a‮b" }, "INVALID_TRIP_DESTINATION"], [{ destination: "x" }, "INVALID_TRIP_DESTINATION"],
      [{ type: "holiday" }, "INVALID_TRIP_TYPE"], [{ type: null }, "INVALID_TRIP_TYPE"], [{ name: "Fine name", type: "holiday" }, "INVALID_TRIP_TYPE"],
    ];
    // Ten a minute for one person (the limiter counts refusals too): a fresh owner for every eight.
    let f = await fixture();
    const first = f;
    for (const [index, [payload, code]] of bad.entries()) {
      if (index > 0 && index % 8 === 0) f = await fixture();
      const r = await call(f.owner, payload, f.tripId);
      assert.equal(r.statusCode, 400, JSON.stringify(payload));
      assert.equal(JSON.parse(r.body).error, code, JSON.stringify(payload));
    }
    assert.deepEqual(await row(first.tripId).then((r) => [r.title, r.destination_label, r.trip_type, r.details_edited_at]), ["Alsace", "Colmar", "family", null]);
    assert.deepEqual(siteCalls, [], "a refused request never reaches the site, even when its name was fine");
  });

  test("a site that cannot take the name changes nothing here, and says so; an adapter with no such call refuses too", async () => {
    const f = await fixture();
    site.fail = true;
    const r = await call(f.owner, { name: "New name", type: "group" }, f.tripId);
    site.fail = false;
    assert.equal(r.statusCode, 502, r.body);
    assert.equal(JSON.parse(r.body).error, "SITE_UNREACHABLE");
    assert.deepEqual(await row(f.tripId).then((x) => [x.title, x.trip_type, x.details_edited_at]), ["Alsace", "family", null], "the row is untouched, the type too");

    const g = await fixture();
    site.absent = true;
    const other = makeApp();
    try {
      const response = await other.inject({
        method: "PATCH", url: `/v1/trips/${g.tripId}`,
        headers: { cookie: g.owner.cookie, "x-csrf-token": g.owner.csrf, origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({ name: "No site call" }),
      });
      assert.equal(response.statusCode, 503, response.body);
      assert.equal((await row(g.tripId)).title, "Alsace");
    } finally { site.absent = false; await other.close(); }
  });

  test("ten edits a minute for one person: the eleventh is 429", async () => {
    const f = await fixture();
    const results: number[] = [];
    for (let i = 0; i < 11; i += 1) results.push((await call(f.owner, { type: i % 2 ? "group" : "family" }, f.tripId)).statusCode);
    assert.deepEqual(results.slice(0, 10).every((code) => code === 200), true, results.join(","));
    assert.equal(results[10], 429);
  });

  test("the row keeps the name as the SITE stored it, so the two never differ", async () => {
    const f = await fixture();
    site.stores = (title) => title.replace(/ Christmas/, "");
    try {
      const r = await call(f.owner, { name: "Alsace Christmas" }, f.tripId);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(JSON.parse(r.body).title, "Alsace");
      assert.equal((await row(f.tripId)).title, "Alsace");
    } finally { site.stores = null; }
  });

  test("a trip whose site is not ready cannot be edited (409, nothing sent or written); the fields marked edited only accumulate", async () => {
    const f = await fixture({ siteReady: false });
    siteCalls.length = 0;
    const r = await call(f.owner, { name: "Too early" }, f.tripId);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(JSON.parse(r.body).error, "SITE_NOT_READY");
    assert.deepEqual(siteCalls, []);
    assert.equal((await row(f.tripId)).details_edited_at, null);

    const g = await fixture();
    await call(g.owner, { type: "group" }, g.tripId);
    assert.deepEqual((await row(g.tripId)).details_edited_fields, ["type"], "a type-only edit marks only the type");
    await call(g.owner, { destination: "Basel" }, g.tripId);
    assert.deepEqual((await row(g.tripId)).details_edited_fields, ["destination", "type"]);
  });

  test("a failure writing the row after the site took the name answers a plain sentence, never the database's own words", async () => {
    const f = await fixture();
    await pool.query("CREATE OR REPLACE FUNCTION control_plane.probe_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'secret database detail'; END $$");
    await pool.query("CREATE TRIGGER probe_fail BEFORE UPDATE ON control_plane.trips FOR EACH ROW WHEN (NEW.id = " + `'${f.tripId}'` + ") EXECUTE FUNCTION control_plane.probe_fail()");
    try {
      const r = await call(f.owner, { name: "Half done" }, f.tripId);
      assert.equal(r.statusCode, 500, r.body);
      assert.equal(JSON.parse(r.body).error, "SAVE_FAILED");
      assert.ok(!r.body.includes("secret database detail"), r.body);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS probe_fail ON control_plane.trips");
    }
  });

  test("text the site would strip (a soft hyphen, a Hangul filler, a tag character) is refused here too; the marks people type with are kept", () => {
    for (const bad of ["a\u00adb", "a\u3164b", "a\u{e0041}b", "a\u034fb", "a\ufff9b", "a\u180eb"]) assert.equal(checkTripText(bad, "destination").ok, false, JSON.stringify(bad));
    for (const good of ["שלום Alsace\u200f", "family \u{1F468}\u200d\u{1F469}\u200d\u{1F467}", "a\u200cb", "heart \u2764\ufe0f"]) assert.equal(checkTripText(good, "destination").ok, true, JSON.stringify(good));
  });
});
