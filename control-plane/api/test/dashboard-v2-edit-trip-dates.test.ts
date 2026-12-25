/**
 * Edit trip, the dates (docs/specs/sprint-9/x-dashboard-user-pages.md, S4: D2, AC-13 to AC-16): PATCH /v1/trips/:id
 * { startDate?, endDate?, preview?, confirmRunning? }.
 *
 * Three kinds of trip: one with no site yet and no interview (the dates go to the card a new interview is seeded from), one whose
 * interview is running (seeded when it holds no date answer; REFUSED, nothing written, when it does: nobody's answer is rewritten), and
 * a built one (the site is sent the TARGET days, the row follows, the fields are marked edited, a retry moves nothing twice).
 * AC-16: only the owner on a full session; everybody else, and a Telegram-scoped session, is refused before anything is read or written.
 * The empty return date is stored as NULL.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { digestTelegramId } from "../src/identity.js";
import { sha256, type PortalDependencies, type RuntimeAccountAdapter } from "../src/portal.js";
import { parseDatesChange, SiteTooOldForDatesError, type SiteDatesOutcome, type TripDatesSummary } from "../src/trip-dates.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./support/mini-app-init-data.js";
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

describe("parseDatesChange: what the owner may ask", () => {
  const row = { start_date: "2026-12-02", end_date: "2026-12-06" };
  test("a start and an end that follow it; the end alone; an empty end (null or \"\") is accepted; unchanged is not a change", () => {
    assert.deepEqual(parseDatesChange({ startDate: "2026-12-05", endDate: "2026-12-09" }, row), { ok: true, value: { startDate: "2026-12-05", endDate: "2026-12-09", changed: true } });
    assert.deepEqual(parseDatesChange({ endDate: "2026-12-09" }, row), { ok: true, value: { startDate: "2026-12-02", endDate: "2026-12-09", changed: true } });
    assert.deepEqual(parseDatesChange({ endDate: null }, row), { ok: true, value: { startDate: "2026-12-02", endDate: null, changed: true } });
    assert.deepEqual(parseDatesChange({ endDate: "" }, row), { ok: true, value: { startDate: "2026-12-02", endDate: null, changed: true } });
    assert.deepEqual(parseDatesChange({ startDate: "2026-12-02", endDate: "2026-12-06" }, row), { ok: true, value: { startDate: "2026-12-02", endDate: "2026-12-06", changed: false } });
  });
  test("a start that is not a real day or is cleared, an end that is not a day, an end before the start, and no start to follow are refused with a sentence", () => {
    for (const bad of [{ startDate: null }, { startDate: "" }, { startDate: "soon" }, { startDate: "2026-02-30" }, { startDate: 5 }, { endDate: "later" }, { endDate: 5 }, { endDate: "2026-12-01" }, { startDate: "2026-12-08" }]) {
      const checked = parseDatesChange(bad as Record<string, unknown>, row);
      assert.equal(checked.ok, false, JSON.stringify(bad));
      if (!checked.ok) assert.ok(checked.sentence.length > 10 && !/[A-Z_]{6,}/.test(checked.sentence), checked.sentence);
    }
    assert.equal(parseDatesChange({ endDate: "2026-12-09" }, { start_date: null, end_date: null }).ok, false, "a return date with no departure date");
  });
});

const summary = (over: Partial<TripDatesSummary> = {}): TripDatesSummary => ({
  offsetDays: 0, running: false, today: "2026-11-01", oldRange: { start: null, end: null }, newRange: { start: null, end: null },
  daysMoved: 0, itemsMoved: 0, itemsUnscheduled: 0, headlinesRemoved: 0, daysKeptAsTheyAre: 0, newEmptyDays: 0, flagged: [], ...over,
});

describe("dashboard_v2: Edit trip, the dates", { skip: SKIP }, () => {
  let pool: pg.Pool;
  type SiteCall = { tripId: string; updatedBy: string; startDate: string; endDate: string | null; preview: boolean; confirmRunning: boolean };
  const siteCalls: SiteCall[] = [];
  const nameCalls: string[] = [];
  const logLines: string[] = [];
  // A stand-in site that keeps ITS OWN dates and works the offset out against them, as the real one does.
  const site = { start: "2026-12-02" as string | null, end: "2026-12-06" as string | null, running: false, fail: false, tooOld: false, flagged: [] as TripDatesSummary["flagged"], absent: false };
  const runtimeAccounts: RuntimeAccountAdapter = {
    participantExists: async () => true,
    provisionParticipant: async () => {},
    setTripName: async (input) => { nameCalls.push(input.title); return input.title; },
    changeTripDates: async (input): Promise<SiteDatesOutcome> => {
      siteCalls.push(input);
      if (site.tooOld) throw new SiteTooOldForDatesError();
      if (site.fail) throw new Error("RUNTIME_TRIP_DATES_FAILED_502");
      const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
      const offset = site.start ? day(input.startDate) - day(site.start) : 0;
      const dates = summary({ offsetDays: offset, running: site.running, itemsMoved: offset === 0 ? 0 : 4, flagged: site.flagged, oldRange: { start: site.start, end: site.end }, newRange: { start: input.startDate, end: input.endDate } });
      if (input.preview) return { kind: "ok", dates };
      if (site.running && !input.confirmRunning) return { kind: "running", dates };
      site.start = input.startDate; site.end = input.endDate;
      return { kind: "ok", dates };
    },
  };
  const makeApp = () => buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts: site.absent ? { participantExists: async () => true, provisionParticipant: async () => {} } : runtimeAccounts,
      publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: (line: string) => { logLines.push(line); },
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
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
  async function telegramSession(userId: string, tripId: string): Promise<Sess> {
    const telegramId = 8_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
    await pool.query(
      "INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'enrollment_redemption')",
      [`otl_${randomBytes(16).toString("hex")}`, userId, tripId, digestTelegramId(String(telegramId))]);
    const initData = signedInitData(launchFields(telegramId, Date.now(), { query_id: `AA${hex()}`, start_param: tripId }));
    const response = await app.inject({ method: "POST", url: "/v1/auth/telegram-mini-app", headers: { "content-type": "application/json", origin: ORIGIN }, payload: JSON.stringify({ initData }) });
    assert.equal(response.statusCode, 200, response.body);
    const cookies = ([] as string[]).concat(response.headers["set-cookie"] as string[]);
    const pick = (name: string) => decodeURIComponent(cookies.find((c) => c.startsWith(`${name}=`))!.split(";")[0]!.slice(name.length + 1));
    return { cookie: `kit_session=${pick("kit_session")}; kit_csrf=${pick("kit_csrf")}`, csrf: pick("kit_csrf") };
  }
  const asked = new WeakMap<object, string>();
  const call = async (session: Sess | null, payload: unknown, tripId: string, extra: Record<string, string> = {}) => {
    const r = await app.inject({
      method: "PATCH", url: `/v1/trips/${tripId}`,
      headers: { ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}), origin: ORIGIN, "content-type": "application/json", ...extra },
      payload: JSON.stringify(payload),
    });
    asked.set(r, `PATCH /v1/trips/${tripId}${session ? "" : " (no session)"} ${JSON.stringify(payload)}`);
    return r;
  };
  const evidence = (label: string, r: { statusCode: number; body: string }) => console.log(`EVIDENCE ${label}: REQUEST ${asked.get(r) ?? "?"} -> HTTP ${r.statusCode} body=${r.body}`);
  const notFound = (r: { statusCode: number; body: string }) => { assert.equal(r.statusCode, 404, r.body); assert.deepEqual(JSON.parse(r.body), { error: "NOT_FOUND" }); };
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const row = async (tripId: string) => (await pool.query<{ start_date: string | null; end_date: string | null; details_edited_at: Date | null; details_edited_fields: string[]; title: string | null }>(
    "SELECT start_date::text AS start_date, end_date::text AS end_date, details_edited_at, details_edited_fields, title FROM control_plane.trips WHERE id = $1", [tripId])).rows[0]!;

  const fixture = async (opts: { lifecycle?: string; siteReady?: boolean; start?: string | null; end?: string | null } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace", lifecycle: opts.lifecycle ?? "ready_private" });
    if (opts.siteReady !== false) await pool.query("INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state) VALUES ($1, $2, 'ready')", [tripId, `route_${hex()}`]);
    await pool.query("UPDATE control_plane.trips SET destination_label = 'Colmar', trip_type = 'family', start_date = $2::date, end_date = $3::date WHERE id = $1",
      [tripId, opts.start === undefined ? "2026-12-02" : opts.start, opts.end === undefined ? "2026-12-06" : opts.end]);
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    const otherTrip = await mkTrip(pool, { title: "Elsewhere" });
    const otherOwnerId = await mkUser(pool, "Other Owner"); await mkMember(pool, otherTrip, otherOwnerId, "owner");
    await setSwitch(tripId, true);
    return { tripId, owner: await fullSession(ownerId), organizer: await fullSession(organizerId), member: await fullSession(memberId), otherOwner: await fullSession(otherOwnerId), ownerId };
  };
  const resetSite = () => { Object.assign(site, { start: "2026-12-02", end: "2026-12-06", running: false, fail: false, tooOld: false, flagged: [], absent: false }); siteCalls.length = 0; nameCalls.length = 0; };

  test("AC-13 (control-plane half): the owner moves the dates of a built trip; the site is sent the TARGET days, the row follows, 'dates' is marked edited, the answer says what moved", async () => {
    resetSite();
    const f = await fixture();
    const r = await call(f.owner, { startDate: "2026-12-05", endDate: "2026-12-09" }, f.tripId);
    assert.equal(r.statusCode, 200, r.body);
    const body = JSON.parse(r.body);
    assert.deepEqual([body.startDate, body.endDate, body.dates.offsetDays, body.dates.itemsMoved], ["2026-12-05", "2026-12-09", 3, 4]);
    assert.deepEqual(siteCalls, [
      { tripId: f.tripId, updatedBy: f.ownerId, startDate: "2026-12-05", endDate: "2026-12-09", preview: true, confirmRunning: false },
      { tripId: f.tripId, updatedBy: f.ownerId, startDate: "2026-12-05", endDate: "2026-12-09", preview: false, confirmRunning: false },
    ], "the site is asked what it would do, then told the target days: never an offset");
    const stored = await row(f.tripId);
    assert.deepEqual([stored.start_date, stored.end_date], ["2026-12-05", "2026-12-09"]);
    assert.deepEqual(stored.details_edited_fields, ["dates"]);
    assert.ok(logLines.some((line) => line.includes("trip_details.edited") && line.includes("dates")));
    assert.ok(!logLines.join("\n").includes("2026-12-09"), "no date value is logged");
  });

  test("the preview writes nothing and tells the panel what would move and which reservations no longer fit (AC-14, before Save)", async () => {
    resetSite();
    site.flagged = [{ bookingId: 7, name: "Hotel Colmar", type: "hotel", from: "2026-12-02", to: "2026-12-06", reason: "outside_trip_dates" }];
    const f = await fixture();
    const r = await call(f.owner, { startDate: "2026-12-10", endDate: "2026-12-14", preview: true }, f.tripId);
    assert.equal(r.statusCode, 200, r.body);
    const body = JSON.parse(r.body);
    assert.equal(body.preview, true);
    assert.deepEqual(body.dates.flagged, site.flagged);
    assert.deepEqual([body.startDate, body.endDate], ["2026-12-02", "2026-12-06"], "the row still says what it said");
    assert.deepEqual(siteCalls.map((c) => c.preview), [true]);
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.details_edited_at]), ["2026-12-02", null]);
    // Thirty previews a minute are allowed; they do not use up the ten changes.
    const codes: number[] = [];
    for (let i = 0; i < 12; i += 1) codes.push((await call(f.owner, { startDate: "2026-12-10", endDate: "2026-12-14", preview: true }, f.tripId)).statusCode);
    assert.ok(codes.every((c) => c === 200), codes.join(","));
    assert.equal((await call(f.owner, { startDate: "2026-12-03" }, f.tripId)).statusCode, 200, "a change is still allowed");
  });

  test("an empty return date is accepted and stored NULL; the departure alone moves; a return date with no change is a no-op that never reaches the site", async () => {
    resetSite();
    const f = await fixture();
    const r = await call(f.owner, { endDate: null }, f.tripId);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(JSON.parse(r.body).endDate, null);
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date]), ["2026-12-02", null], "stored as NULL, not an empty string");
    assert.deepEqual(siteCalls.at(-1), { tripId: f.tripId, updatedBy: f.ownerId, startDate: "2026-12-02", endDate: null, preview: false, confirmRunning: false });
    siteCalls.length = 0;
    const same = await call(f.owner, { endDate: "" }, f.tripId);
    assert.equal(same.statusCode, 200, same.body);
    assert.deepEqual(siteCalls, [], "nothing changed: nothing sent");
    const g = await fixture({ end: null });
    assert.equal((await call(g.owner, { startDate: "2026-12-04" }, g.tripId)).statusCode, 200, "a trip with no return date can still move its departure");
    assert.equal((await row(g.tripId)).end_date, null);
  });

  test("a name and dates in one save: the site gets the name and the dates, the row gets both marked, and either failing leaves the row untouched", async () => {
    resetSite();
    const f = await fixture();
    site.fail = true;
    const failed = await call(f.owner, { name: "Alsace Christmas", startDate: "2026-12-05" }, f.tripId);
    site.fail = false;
    assert.equal(failed.statusCode, 502, failed.body);
    assert.deepEqual(await row(f.tripId).then((x) => [x.title, x.start_date, x.details_edited_at]), ["Alsace", "2026-12-02", null]);
    assert.deepEqual(nameCalls, [], "the dates are checked with the site BEFORE the name is sent: nothing half-applied");
    const ok = await call(f.owner, { name: "Alsace Christmas", startDate: "2026-12-05" }, f.tripId);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(await row(f.tripId).then((x) => [x.title, x.start_date, x.details_edited_fields]), ["Alsace Christmas", "2026-12-05", ["dates", "name"]]);
  });

  test("a retry after the site took the change but the row write failed puts the row right and moves nothing twice", async () => {
    resetSite();
    const f = await fixture();
    await pool.query("CREATE OR REPLACE FUNCTION control_plane.probe_fail_dates() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'secret database detail'; END $$");
    await pool.query(`CREATE TRIGGER probe_fail_dates BEFORE UPDATE ON control_plane.trips FOR EACH ROW WHEN (NEW.id = '${f.tripId}') EXECUTE FUNCTION control_plane.probe_fail_dates()`);
    try {
      const half = await call(f.owner, { startDate: "2026-12-05", endDate: "2026-12-09" }, f.tripId);
      assert.equal(half.statusCode, 500, half.body);
      assert.equal(JSON.parse(half.body).error, "SAVE_FAILED");
      assert.ok(!half.body.includes("secret database detail"));
      assert.deepEqual([site.start, site.end], ["2026-12-05", "2026-12-09"], "the site did take it");
      assert.equal((await row(f.tripId)).start_date, "2026-12-02");
    } finally { await pool.query("DROP TRIGGER IF EXISTS probe_fail_dates ON control_plane.trips"); }
    siteCalls.length = 0;
    const retry = await call(f.owner, { startDate: "2026-12-05", endDate: "2026-12-09" }, f.tripId);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(JSON.parse(retry.body).dates.offsetDays, 0, "the site found itself already there: nothing moved a second time");
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date]), ["2026-12-05", "2026-12-09"]);
  });

  test("a running trip is refused until the owner confirms; the refusal carries the figures and nothing is written; the confirmed save goes through", async () => {
    resetSite();
    site.running = true;
    const f = await fixture();
    const refused = await call(f.owner, { startDate: "2026-12-08", endDate: "2026-12-12" }, f.tripId);
    assert.equal(refused.statusCode, 409, refused.body);
    const body = JSON.parse(refused.body);
    assert.equal(body.error, "RUNNING_NEEDS_CONFIRM");
    assert.equal(body.dates.running, true);
    assert.equal(body.dates.offsetDays, 6);
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.details_edited_at]), ["2026-12-02", null]);
    assert.deepEqual([site.start, site.end], ["2026-12-02", "2026-12-06"], "the site did not move");
    const sure = await call(f.owner, { startDate: "2026-12-08", endDate: "2026-12-12", confirmRunning: true }, f.tripId);
    assert.equal(sure.statusCode, 200, sure.body);
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date]), ["2026-12-08", "2026-12-12"]);
  });

  test("a site that is too old to know dates, or down, is a sentence and changes nothing; an adapter without the call is 503", async () => {
    resetSite();
    const f = await fixture();
    site.tooOld = true;
    const old = await call(f.owner, { startDate: "2026-12-05" }, f.tripId);
    assert.equal(old.statusCode, 409, old.body);
    assert.equal(JSON.parse(old.body).error, "SITE_NOT_UPDATED");
    site.tooOld = false; site.fail = true;
    const down = await call(f.owner, { startDate: "2026-12-05" }, f.tripId);
    assert.equal(down.statusCode, 502, down.body);
    assert.equal(JSON.parse(down.body).error, "SITE_UNREACHABLE");
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.details_edited_at]), ["2026-12-02", null]);
    site.fail = false; site.absent = true;
    const other = makeApp();
    try {
      const g = await fixture();
      const r = await other.inject({ method: "PATCH", url: `/v1/trips/${g.tripId}`, headers: { cookie: g.owner.cookie, "x-csrf-token": g.owner.csrf, origin: ORIGIN, "content-type": "application/json" }, payload: JSON.stringify({ startDate: "2026-12-05" }) });
      assert.equal(r.statusCode, 503, r.body);
    } finally { site.absent = false; await other.close(); }
  });

  test("a bad body is refused with a plain sentence and nothing is written or sent", async () => {
    resetSite();
    const f = await fixture();
    const bad: Array<[unknown, string]> = [
      [{ startDate: null }, "INVALID_TRIP_DATES"], [{ startDate: "soon" }, "INVALID_TRIP_DATES"], [{ endDate: "2026-12-01" }, "INVALID_TRIP_DATES"], [{ endDate: 7 }, "INVALID_TRIP_DATES"],
      [{ startDate: "2026-12-08" }, "INVALID_TRIP_DATES"], [{ preview: true }, "INVALID_REQUEST"], [{ preview: true, name: "Fine name", startDate: "2026-12-03" }, "INVALID_REQUEST"],
      [{ startDate: "2026-12-03", preview: "yes" }, "INVALID_REQUEST"], [{ startDate: "2026-12-03", confirmRunning: 1 }, "INVALID_REQUEST"], [{ startDate: "2026-12-03", colour: "red" }, "INVALID_REQUEST"],
    ];
    for (const [payload, code] of bad) {
      const r = await call(f.owner, payload, f.tripId);
      assert.equal(r.statusCode, 400, JSON.stringify(payload));
      assert.equal(JSON.parse(r.body).error, code, JSON.stringify(payload));
    }
    assert.deepEqual(siteCalls, []);
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date, x.details_edited_at]), ["2026-12-02", "2026-12-06", null]);
  });

  test("AC-16: the owner on a full session only. An organizer, a member, another trip's owner, no session, an API key with no session, a switch that is off, a Telegram-scoped session: refused, and the site is never asked", async () => {
    resetSite();
    const f = await fixture();
    const payload = { startDate: "2026-12-05", endDate: "2026-12-09" };
    for (const [label, who] of [["organizer", f.organizer], ["member", f.member], ["another trip's owner", f.otherOwner]] as const) {
      const r = await call(who, payload, f.tripId);
      evidence(`AC-16 ${label}`, r);
      notFound(r);
      notFound(await call(who, { ...payload, preview: true }, f.tripId));
    }
    for (const extra of [{}, { "x-api-key": "hermes-agent-key" }, { authorization: "Bearer not-a-session" }]) {
      const none = await call(null, payload, f.tripId, extra);
      evidence(`AC-16 no session ${JSON.stringify(Object.keys(extra))}`, none);
      assert.ok([401, 403].includes(none.statusCode), none.body);
    }
    const off = await fixture();
    await setSwitch(off.tripId, false);
    notFound(await call(off.owner, payload, off.tripId));
    notFound(await call(f.owner, payload, "trip_does_not_exist"));
    const scoped = await telegramSession(f.ownerId, f.tripId);
    const sc = await call(scoped, payload, f.tripId);
    evidence("AC-16 Telegram-scoped session", sc);
    assert.equal(sc.statusCode, 403);
    assert.equal(JSON.parse(sc.body).error, "ACCOUNT_SIGN_IN_REQUIRED");
    assert.deepEqual(siteCalls, [], "no refused caller ever reaches the site");
    assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date, x.details_edited_at]), ["2026-12-02", "2026-12-06", null]);
    const ok = await call(f.owner, payload, f.tripId);
    evidence("AC-16 the owner on a full session", ok);
    assert.equal(ok.statusCode, 200);
  });

  describe("a trip with no site yet", () => {
    const startInterview = async (tripId: string, userId: string, answers: Record<string, unknown>, opts: { expired?: boolean } = {}) => {
      const enrollmentId = uid("enrl");
      await pool.query(
        "INSERT INTO control_plane.interview_enrollments(id, trip_id, user_id, token_digest, state, expires_at) VALUES ($1,$2,$3,$4,'consumed', now() + interval '1 hour')",
        [enrollmentId, tripId, userId, `sha256:${randomBytes(32).toString("hex")}`]);
      const sessionId = uid("sess");
      await pool.query(
        `INSERT INTO control_plane.intake_sessions(id, trip_id, user_id, enrollment_id, session_token_digest, state, answers, ui_state, phase, expired_at)
         VALUES ($1,$2,$3,$4,$5,'interviewing',$6::jsonb,'{}'::jsonb,'essentials', CASE WHEN $7::boolean THEN now() ELSE NULL END)`,
        [sessionId, tripId, userId, enrollmentId, `sha256:${randomBytes(32).toString("hex")}`, JSON.stringify(answers), Boolean(opts.expired)]);
      return sessionId;
    };
    const answersOf = async (sessionId: string) => (await pool.query<{ answers: Record<string, { kind: string; text?: string }> }>("SELECT answers FROM control_plane.intake_sessions WHERE id = $1", [sessionId])).rows[0]!.answers;

    test("no interview yet: the dates go to the card (and an empty return is NULL), the site is never asked, and 'dates' is NOT marked edited so the interview still owns them", async () => {
      resetSite();
      const f = await fixture({ siteReady: false, lifecycle: "draft", start: null, end: null });
      const r = await call(f.owner, { startDate: "2027-01-10", endDate: null }, f.tripId);
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual([JSON.parse(r.body).startDate, JSON.parse(r.body).endDate], ["2027-01-10", null]);
      assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date, x.details_edited_fields]), ["2027-01-10", null, []]);
      assert.deepEqual(siteCalls, []);
      const both = await call(f.owner, { startDate: "2027-01-12", endDate: "2027-01-20" }, f.tripId);
      assert.equal(both.statusCode, 200, both.body);
      assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date]), ["2027-01-12", "2027-01-20"]);
      const peek = await call(f.owner, { startDate: "2027-02-01", endDate: "2027-02-08", preview: true }, f.tripId);
      assert.equal(peek.statusCode, 200, peek.body);
      assert.deepEqual(await row(f.tripId).then((x) => x.start_date), "2027-01-12", "a preview writes nothing");
    });

    test("a new interview started afterwards is seeded with the new dates (the card is what it reads)", async () => {
      resetSite();
      const f = await fixture({ siteReady: false, lifecycle: "draft", start: null, end: null });
      assert.equal((await call(f.owner, { startDate: "2027-01-10", endDate: "2027-01-17" }, f.tripId)).statusCode, 200);
      const { seedAnswersFromCard } = await import("../src/interview.js");
      const card = (await pool.query<{ start_date: string; end_date: string }>("SELECT start_date::text, end_date::text FROM control_plane.trips WHERE id = $1", [f.tripId])).rows[0]!;
      const seed = seedAnswersFromCard({ destination: null, startDate: card.start_date, endDate: card.end_date, tripType: null });
      assert.deepEqual([seed.departure_date?.kind === "text" && seed.departure_date.text, seed.return_date?.kind === "text" && seed.return_date.text], ["2027-01-10", "2027-01-17"]);
    });

    test("a running interview that holds NO date answer is seeded with the new dates (the answers hold them, what the person said is untouched)", async () => {
      resetSite();
      const f = await fixture({ siteReady: false, lifecycle: "intake_in_progress", start: null, end: null });
      const sessionId = await startInterview(f.tripId, f.ownerId, { destination: { kind: "text", text: "Colmar" } });
      const r = await call(f.owner, { startDate: "2027-01-10", endDate: "2027-01-17" }, f.tripId);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(JSON.parse(r.body).interview, "seeded");
      const answers = await answersOf(sessionId);
      assert.deepEqual([answers.departure_date?.text, answers.return_date?.text], ["2027-01-10", "2027-01-17"]);
      assert.equal(answers.destination?.text, "Colmar", "what the person said is untouched");
    });

    test("an interview that already HOLDS a date answer (live or paused) is not touched: 409 with a sentence, and neither the answers nor the card change", async () => {
      resetSite();
      for (const expired of [false, true]) {
        const f = await fixture({ siteReady: false, lifecycle: "intake_in_progress", start: "2027-01-01", end: "2027-01-08" });
        const held = { departure_date: { kind: "text", text: "2027-01-01" }, destination: { kind: "text", text: "Colmar" } };
        const sessionId = await startInterview(f.tripId, f.ownerId, held, { expired });
        const r = await call(f.owner, { startDate: "2027-02-01", endDate: "2027-02-08" }, f.tripId);
        assert.equal(r.statusCode, 409, r.body);
        assert.equal(JSON.parse(r.body).error, "INTERVIEW_HOLDS_DATES");
        assert.match(JSON.parse(r.body).message, /interview already has dates/i);
        assert.deepEqual(await answersOf(sessionId), held);
        assert.deepEqual(await row(f.tripId).then((x) => [x.start_date, x.end_date]), ["2027-01-01", "2027-01-08"]);
        const peek = await call(f.owner, { startDate: "2027-02-01", endDate: "2027-02-08", preview: true }, f.tripId);
        assert.equal(peek.statusCode, 409, "the panel hears it BEFORE Save too");
      }
    });

    test("the name, destination and type still need a site (409), and a trip being built or later without a ready site is refused for dates too", async () => {
      resetSite();
      const f = await fixture({ siteReady: false, lifecycle: "draft" });
      const r = await call(f.owner, { name: "Too early" }, f.tripId);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(JSON.parse(r.body).error, "SITE_NOT_READY");
      const building = await fixture({ siteReady: false, lifecycle: "provisioning" });
      const b = await call(building.owner, { startDate: "2027-05-01", endDate: "2027-05-08" }, building.tripId);
      assert.equal(b.statusCode, 409, b.body);
      assert.equal(JSON.parse(b.body).error, "SITE_NOT_READY");
      assert.deepEqual(await row(building.tripId).then((x) => x.start_date), "2026-12-02");
    });
  });
});
