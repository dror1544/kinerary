/**
 * Shared fixture for the trip-delete tests (docs/specs/sprint-10/x-trip-delete.md, S1): an app on a fresh schema, sessions with a CHOSEN
 * sign-in method, and the cast every boundary case needs: an owner, a co-organizer, a member, a stranger, the owner of another trip, and a
 * session a Telegram launch minted.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { buildApp } from "../../src/app.js";
import { validateArchitectureProfile } from "../../src/config.js";
import { setFeatureSwitch } from "../../src/feature-switches.js";
import { digestTelegramId } from "../../src/identity.js";
import { sha256, type PortalDependencies } from "../../src/portal.js";
import type { SignInMethod } from "../../src/sign-in-method.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./mini-app-init-data.js";
import { mkMember, mkTrip, mkUser, uid } from "./whatsapp-fixture.js";

export const ORIGIN = "http://portal.example.test";
const hex = () => randomBytes(8).toString("hex");

export const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

export interface Sess { cookie: string; csrf: string }

/** The app, with an injectable clock (`PortalDependencies.clock`) so "running now" is deterministic. */
export function makeApp(pool: pg.Pool, clock: { now: Date } = { now: new Date() },
  runtimeAccounts: PortalDependencies["runtimeAccounts"] = { participantExists: async () => true, provisionParticipant: async () => {} }) {
  const logs: string[] = [];
  const app = buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts,
      publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: (line: string) => { logs.push(line); },
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
      clock: () => clock.now,
    } as PortalDependencies,
  });
  return { app, logs, clock };
}
export type TestApp = ReturnType<typeof makeApp>["app"];

/** A session of `userId` whose `sign_in_method` is exactly `method` (null: a session from before the column). */
export async function sessionWith(pool: pg.Pool, userId: string, method: SignInMethod | null): Promise<Sess> {
  const raw = `sess-${hex()}`, csrf = `csrf-${hex()}`;
  await pool.query(
    "INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at,sign_in_method) VALUES ($1,$2,$3,$4,now() + interval '1 hour',$5)",
    [uid("wsess"), userId, sha256(raw), sha256(csrf), method]);
  return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
}

/** A real Telegram Mini App launch: the session the route mints, scoped to the trips the Telegram account is linked to. */
export async function telegramMintedSession(pool: pg.Pool, app: TestApp, userId: string, tripId: string): Promise<Sess> {
  const telegramId = 8_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
  await pool.query(
    "INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'enrollment_redemption')",
    [`otl_${randomBytes(16).toString("hex")}`, userId, tripId, digestTelegramId(String(telegramId))]);
  const initData = signedInitData(launchFields(telegramId, Date.now(), { query_id: `AA${hex()}`, start_param: tripId }));
  const response = await app.inject({ method: "POST", url: "/v1/auth/telegram-mini-app", headers: { "content-type": "application/json", origin: ORIGIN }, payload: JSON.stringify({ initData }) });
  assert.equal(response.statusCode, 200, response.body);
  const cookies = ([] as string[]).concat(response.headers["set-cookie"] as string[]);
  const pick = (name: string) => decodeURIComponent(cookies.find((c) => c.startsWith(`${name}=`))!.split(";")[0]!.slice(name.length + 1));
  const csrf = pick("kit_csrf");
  return { cookie: `kit_session=${pick("kit_session")}; kit_csrf=${csrf}`, csrf };
}

export function call(app: TestApp, session: Sess | null, method: string, url: string, payload?: unknown, extraHeaders: Record<string, string> = {}) {
  return app.inject({
    method: method as "GET", url,
    headers: {
      ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}), origin: ORIGIN,
      ...(payload !== undefined ? { "content-type": "application/json" } : {}), ...extraHeaders,
    },
    ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
  });
}

/** Every response that matters to the boundary review is printed as an EVIDENCE line (status, cache header, body). */
export const evidence = (label: string, r: { statusCode: number; headers: Record<string, unknown>; body: string }) =>
  console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} cache-control=${String(r.headers["cache-control"])} body=${r.body}`);

export async function switchOn(pool: pg.Pool, tripId: string, name = "trip_delete", enabled = true): Promise<void> {
  const result = await setFeatureSwitch(pool, { switch: name, enabled, scope: "trip", trip: tripId, live: true, by: "test" });
  if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
}

export interface Cast {
  tripId: string;
  ownerId: string; coId: string; memberId: string; strangerId: string; otherOwnerId: string; otherTripId: string;
}

/** A trip and everybody who might call a route on it. `lifecycle` decides whether it counts as built (ready_private: yes; draft: no). */
export async function mkCast(pool: pg.Pool, options: { lifecycle?: string; title?: string } = {}): Promise<Cast> {
  const tripId = await mkTrip(pool, { title: options.title ?? "Alsace Christmas", lifecycle: options.lifecycle ?? "ready_private" });
  const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
  const coId = await mkUser(pool, "Cory Coorganizer"); await mkMember(pool, tripId, coId, "organizer");
  const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
  const strangerId = await mkUser(pool, "Stranger");
  const otherTripId = await mkTrip(pool, { title: "Elsewhere" });
  const otherOwnerId = await mkUser(pool, "Other Owner"); await mkMember(pool, otherTripId, otherOwnerId, "owner");
  return { tripId, ownerId, coId, memberId, strangerId, otherOwnerId, otherTripId };
}
