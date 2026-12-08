/**
 * What the live view's tests share (owner dashboard S4): a migrated database of the suite's own, an owner with a read key, an act key and a
 * session, the real app listening on a loopback port (a server-sent stream cannot be read through `inject`), and a reader for a stream's
 * frames. The host and vhost headers are what the owner server block of web/nginx.owner.conf adds.
 */
import { randomBytes } from "node:crypto";
import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { buildApp } from "../../src/app.js";
import type { FlightServiceSetup } from "../../src/owner-flight-service.js";
import { validateArchitectureProfile } from "../../src/config.js";
import { createOwnerAccount, createOwnerKey, createOwnerSession } from "../../src/owner-auth.js";
import type { LiveDeps } from "../../src/owner-live.js";
import type { OwnerDependencies } from "../../src/owner-routes.js";
import { freshDatabase } from "./whatsapp-fixture.js";

export const OWNER_HOST = "owner.example.test";
export const ownerHeaders = (extra: Record<string, string> = {}) => ({ host: OWNER_HOST, "x-kinerary-owner-vhost": "1", ...extra });

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

export interface SseFrame { id: string | null; event: string; data: unknown; raw: string }

export interface OpenStream {
  status: number;
  headers: IncomingMessage["headers"];
  /** Every byte received so far, as text. */
  bytes(): string;
  frames(): SseFrame[];
  of(event: string): SseFrame[];
  /** Resolves with the first frame matching, or rejects after `ms`. */
  next(match: (frame: SseFrame) => boolean, ms?: number): Promise<SseFrame>;
  ended(): boolean;
  close(): void;
}

export function parseFrames(text: string): SseFrame[] {
  return text.split("\n\n").flatMap((block) => {
    const lines = block.split("\n").filter((l) => l && !l.startsWith(":") && !l.startsWith("retry:"));
    const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
    if (!event) return [];
    const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
    return [{ id: lines.find((l) => l.startsWith("id: "))?.slice(4) ?? null, event, data: data === undefined ? null : JSON.parse(data), raw: block }];
  });
}

export function openStream(port: number, path: string, headers: Record<string, string>): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let text = "";
      let ended = false;
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => { ended = true; });
      res.on("close", () => { ended = true; });
      const frames = () => parseFrames(text.endsWith("\n\n") ? text : text.slice(0, text.lastIndexOf("\n\n") + 2));
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        bytes: () => text,
        frames,
        of: (event) => frames().filter((f) => f.event === event),
        async next(match, ms = 5000) {
          const deadline = Date.now() + ms;
          for (;;) {
            const found = frames().find(match);
            if (found) return found;
            if (Date.now() > deadline) throw new Error(`no matching frame within ${ms} ms; received: ${text.slice(0, 600)}`);
            await new Promise((r) => setTimeout(r, 15));
          }
        },
        ended: () => ended,
        close: () => { req.destroy(); },
      });
    });
    req.on("error", reject);
    req.end();
  });
}

export interface LiveHarness {
  pool: pg.Pool;
  port: number;
  ownerId: string;
  readKey: { id: string; secret: string };
  actKey: { id: string; secret: string };
  session: { cookie: string; id: string };
  /** `Authorization` headers on the owner host. */
  asReadKey: Record<string, string>;
  asSession: Record<string, string>;
  stream(path?: string, headers?: Record<string, string>): Promise<OpenStream>;
  get(path: string, headers: Record<string, string>): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>;
  close(): Promise<void>;
}

export function httpGet(port: number, path: string, headers: Record<string, string>, method = "GET"): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A fresh database, an owner, and the real app on a loopback port. `live: undefined` mounts the owner routes without the live view. */
export async function startLiveHarness(options: { live?: LiveDeps | null; pool?: pg.Pool; flightService?: FlightServiceSetup } = {}): Promise<LiveHarness> {
  // A pool handed in is the caller's: the relay under test writes to it, and the caller ends it.
  const pool = options.pool ?? await freshDatabase();
  const created = await createOwnerAccount(pool, `owner${randomBytes(3).toString("hex")}`, "correct horse battery staple");
  if (!created.ok) throw new Error("owner not created");
  // Enrolled without the interactive steps: the credentials below are what a signed-in owner holds.
  await pool.query("UPDATE control_plane.owner_accounts SET totp_secret = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', totp_enrolled_at = now() WHERE id = $1", [created.ownerId]);
  const read = await createOwnerKey(pool, created.ownerId, "read key", "read");
  const act = await createOwnerKey(pool, created.ownerId, "act key", "act");
  const session = await createOwnerSession(pool, created.ownerId, 3600);
  const sessionRow = await pool.query<{ id: string }>("SELECT id FROM control_plane.owner_sessions WHERE owner_id = $1 AND revoked_at IS NULL", [created.ownerId]);
  const lines: string[] = [];
  const owner: OwnerDependencies = {
    db: pool, origin: `https://${OWNER_HOST}`, host: OWNER_HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (l) => { lines.push(l); },
    ...(options.live === null ? {} : { live: options.live ?? { pollMs: 100, heartbeatMs: 200 } }),
    ...(options.flightService ? { flightService: options.flightService } : {}),
  };
  const app = buildApp(profile, { owner });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  const cookie = `kit_owner_session=${encodeURIComponent(session.token)}; kit_owner_csrf=${encodeURIComponent(session.csrf)}`;
  const streams: OpenStream[] = [];
  return {
    pool, port, ownerId: created.ownerId,
    readKey: { id: read.key.id, secret: read.secret }, actKey: { id: act.key.id, secret: act.secret },
    session: { cookie, id: sessionRow.rows[0]!.id },
    asReadKey: ownerHeaders({ authorization: `Bearer ${read.secret}` }),
    asSession: ownerHeaders({ cookie }),
    async stream(path = "/v1/owner/live", headers) {
      const s = await openStream(port, path, headers ?? ownerHeaders({ authorization: `Bearer ${read.secret}` }));
      streams.push(s);
      return s;
    },
    get: (path, headers) => httpGet(port, path, headers),
    async close() {
      for (const s of streams) s.close();
      await app.close();
      if (!options.pool) await pool.end();
    },
  };
}
