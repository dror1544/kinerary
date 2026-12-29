/**
 * THE SITE'S MIRROR OF THE IDENTITY RECORD, PUSHED FROM HERE (single-message-identity project, PR 5 of 8; spec section 5).
 *
 * The trip site keeps a read-only copy of `trip_identities` (its `identity_mirror` table) so that the photo route and the Photo senders page can
 * read "who is this sender" without a round trip (its one reader so far is the site's photo route, PR 6a, only with `single_identity_read` on). The control plane is the only writer: it
 * PUSHES the whole set for a trip through the runtime gateway (`PUT /internal/t/<trip>/identities`, the exchange key; the site replaces its copy in
 * one transaction, so a replay changes nothing).
 *
 * WHEN. (1) After an identity write has committed: `shadow.ts` calls `scheduleIdentityMirrorPush` when a background write changed a row, and
 * `removeMember` calls it after its commit (a removal ends rows without going through a writer, so only a push, or the sweep, changes the copy).
 * It is DEBOUNCED per trip (a burst of writes is one push), spaced (one push per trip per `MIRROR_MIN_GAP_MS`), bounded (at most
 * `MIRROR_MAX_CONCURRENT` pushes at once and `MIRROR_MAX_PENDING` trips waiting; a trip dropped here is repaired by the sweep) and run OUTSIDE the
 * trip's identity lock, after the writer's own COMMIT. (2) The 5-minute presence sweep (`presence-sweep.ts`) pushes every trip whose switch is on:
 * the repair for a push that failed, a site that restarted, and a row cleared without a writer.
 *
 * BEST EFFORT, AND NEVER THE PERSON'S PROBLEM. A push never throws, is never awaited by the action that caused it, and a failure is ONE fixed-word
 * log line (`identity.mirror_push_failed`, an outcome word; never a trip, sender, name or driver message). The sweep tries again.
 *
 * SWITCH OFF: nothing is read from `trip_identities`, nothing is sent. `pushIdentityMirror` asks the switch first (`disabled`), and a push is only
 * ever scheduled by a write that the switch let through (or by `removeMember`, whose scheduled push finds the switch off and does nothing).
 *
 * THE BOUND. The site accepts at most `MIRROR_MAX_ROWS` rows and REPLACES its copy: sending the first 500 of 600 would delete the other 100 from
 * the site. A trip with more rows than the bound is therefore NOT pushed (`too_many`, one fixed log line) rather than truncated.
 *
 * WHAT A ROW SAYS: the resolver's answer, not the raw column (PR 6a, review F6). A row that names a traveller is pushed WITH the name only where
 * `resolveIdentity` would answer it: a row whose account holds no active membership any more, or that names a traveller with no provenance, is pushed
 * nameless (still decided, so the site's photo route has a decision to answer from and does not fall back to its own list).
 *
 * PRIVACY. The rows carry the sender key (the site stores it; it is never in a response), the roster username and times. No phone number, no
 * name, no message text. Nothing here logs a value.
 */
import type pg from "pg";
import { featureEnabled } from "../feature-switches.js";
import { structuredLog } from "../redaction.js";
import { SENDER_KEY_SHAPES, SINGLE_IDENTITY_SWITCH, SITE_USERNAME, type IdentityChannel } from "./resolve.js";

type Queryable = Pick<pg.Pool, "query">;

/** The site's own bound on one push (`MAX_IDENTITY_ROWS` in server/server.js, `IDENTITIES_MAX_ROWS` in the gateway). */
export const MIRROR_MAX_ROWS = 500;
export const MIRROR_DEBOUNCE_MS = 2_000;
export const MIRROR_MIN_GAP_MS = 30_000;
export const MIRROR_MAX_CONCURRENT = 2;
export const MIRROR_MAX_PENDING = 200;
const SITE_TIMEOUT_MS = 8_000;
const ANSWER_MAX_BYTES = 4096;

export interface MirrorRow {
  channel: string;
  senderKey: string;
  username: string | null;
  state: string;
  firstSeen: string;
  lastSeen: string;
  lastPhotoAt: string | null;
  decidedBy: string | null;
}

/** What the site said to a push. Never carries a key, a name or a time. */
export type MirrorPut =
  | { kind: "ok"; stored: number; refused: number }
  /** The site's own `single_identity` is not on (yet): the control plane's switch is pushed to it, and it may not have arrived. */
  | { kind: "feature_off" }
  /** An older site or gateway has no such route (404). */
  | { kind: "unavailable" }
  /** 400 / 401 / 403 / 413: the request was refused, nothing was stored. */
  | { kind: "refused" }
  /** A network failure, a timeout, a 5xx. */
  | { kind: "unreachable" };

export interface MirrorSite {
  put(tripId: string, rows: readonly MirrorRow[]): Promise<MirrorPut>;
}

/** The production port: one gateway route, on the exchange key. A redirect is never followed; the answer is read as two counts or not at all. */
export function httpMirrorSite(deps: { runtimeOrigin: string; exchangeKey: string; fetchImpl?: typeof fetch }): MirrorSite {
  const doFetch = deps.fetchImpl ?? fetch;
  return {
    async put(tripId, rows) {
      try {
        const response = await doFetch(`${deps.runtimeOrigin}/internal/t/${encodeURIComponent(tripId)}/identities`, {
          method: "PUT", redirect: "manual", signal: AbortSignal.timeout(SITE_TIMEOUT_MS),
          headers: { "x-api-key": deps.exchangeKey, accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ identities: rows }),
        });
        if (response.status >= 300 && response.status < 400) { await response.body?.cancel().catch(() => {}); return { kind: "unreachable" }; }
        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > ANSWER_MAX_BYTES) { await response.body?.cancel().catch(() => {}); return { kind: "unreachable" }; }
        const text = await readCapped(response, ANSWER_MAX_BYTES);
        if (text === null) return { kind: "unreachable" };
        let body: unknown = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        const answer = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
        if (response.status === 200 && answer.ok === true && Number.isInteger(answer.stored) && Number.isInteger(answer.refused)) {
          return { kind: "ok", stored: answer.stored as number, refused: answer.refused as number };
        }
        if (response.status === 409 && answer.error === "feature_off") return { kind: "feature_off" };
        if (response.status === 404) return { kind: "unavailable" };
        if ([400, 401, 403, 413].includes(response.status)) return { kind: "refused" };
        return { kind: "unreachable" };
      } catch {
        return { kind: "unreachable" };
      }
    },
  };
}

/** The answer's text, read at most `limit` bytes: a longer body is not read to its end (null). */
async function readCapped(response: Response, limit: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type MirrorOutcome =
  | { kind: "disabled" }
  | { kind: "too_many" }
  | { kind: "pushed"; stored: number; refused: number }
  | { kind: "site"; site: Exclude<MirrorPut["kind"], "ok"> };

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const STATES = new Set(["seen", "left", "ignored"]);
const DECIDERS = new Set(["organizer", "self", "system", "site"]);
/**
 * Whether a row is one the site's strict validator would take. The site refuses the WHOLE set for one row it cannot read, so a single badly shaped row
 * (a username longer than the site's pattern, say) would wedge every push for the trip: such a row is left out and counted, never sent.
 */
export function mirrorRowValid(row: MirrorRow): boolean {
  const shape = (SENDER_KEY_SHAPES as Record<string, RegExp | undefined>)[row.channel as IdentityChannel];
  return Boolean(shape && shape.test(row.senderKey))
    && (row.username === null || SITE_USERNAME.test(row.username))
    && STATES.has(row.state) && ISO.test(row.firstSeen) && ISO.test(row.lastSeen) && (row.lastPhotoAt === null || ISO.test(row.lastPhotoAt))
    && (row.decidedBy === null || DECIDERS.has(row.decidedBy));
}

const iso = (value: unknown): string | null => (value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null);

/** The trip's rows as the site takes them, at most one over the bound (so a trip past it is seen, not truncated). */
export async function readMirrorRows(db: Queryable, tripId: string): Promise<MirrorRow[]> {
  const found = await db.query<{
    channel: string; sender_key: string; participant_username: string | null; state: string;
    first_seen_at: Date; last_seen_at: Date; last_photo_at: Date | null; decided_by: string | null;
  }>(
    // The name is pushed only where the RESOLVER would answer it (resolve.ts): a row whose account holds no active membership any more answers nobody ("removed"),
    // and a row that names a traveller with no provenance answers nobody too. Such a row is still pushed, nameless, so the site's photo route has a decision
    // to answer from and does not fall back to its own list.
    `SELECT i.channel, i.sender_key,
            CASE WHEN i.participant_username IS NOT NULL
                  AND (i.verified_via IS NULL OR i.decided_by IS NULL
                       OR (i.account_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM control_plane.trip_memberships m
                                                                          WHERE m.trip_id = i.trip_id AND m.user_id = i.account_user_id AND m.status = 'active')))
                 THEN NULL ELSE i.participant_username END AS participant_username,
            i.state, i.first_seen_at, i.last_seen_at, i.last_photo_at, i.decided_by
       FROM control_plane.trip_identities i WHERE i.trip_id = $1 ORDER BY i.channel, i.sender_key LIMIT $2`,
    [tripId, MIRROR_MAX_ROWS + 1],
  );
  const rows: MirrorRow[] = [];
  for (const row of found.rows) {
    const firstSeen = iso(row.first_seen_at), lastSeen = iso(row.last_seen_at);
    if (!firstSeen || !lastSeen) continue;
    rows.push({
      channel: row.channel, senderKey: row.sender_key, username: row.participant_username, state: row.state,
      firstSeen, lastSeen, lastPhotoAt: iso(row.last_photo_at), decidedBy: row.decided_by,
    });
  }
  return rows;
}

/** Pushes one trip's whole set, if its `single_identity` switch is on. Never throws. */
export async function pushIdentityMirror(
  db: Queryable, tripId: string, site: MirrorSite, options: { log?: (line: string) => void } = {},
): Promise<MirrorOutcome> {
  const say = (line: string) => { try { options.log?.(line); } catch { /* the log is not the push's to repair */ } };
  try {
    if (!(await featureEnabled(db, tripId, SINGLE_IDENTITY_SWITCH, options.log))) return { kind: "disabled" };
    const rows = await readMirrorRows(db, tripId);
    if (rows.length > MIRROR_MAX_ROWS) {
      say(structuredLog("warn", "identity.mirror_push_skipped", { reason: "too_many", effect: "the site's copy is not updated: it replaces whole and cannot take a partial set" }));
      return { kind: "too_many" };
    }
    // A row the site would refuse is left out and counted, so it cannot stop the rest from arriving. The count of what is left out is the log's only number.
    const sendable = rows.filter(mirrorRowValid);
    if (sendable.length !== rows.length) say(structuredLog("warn", "identity.mirror_push_filtered", { filtered: rows.length - sendable.length, effect: "rows the site cannot take were left out of the push" }));
    const answer = await site.put(tripId, sendable);
    if (answer.kind === "ok") {
      if (answer.refused > 0) say(structuredLog("warn", "identity.mirror_push_partial", { refused: answer.refused, stored: answer.stored, effect: "a username the site's roster does not list was not stored" }));
      return { kind: "pushed", stored: answer.stored, refused: answer.refused };
    }
    say(structuredLog("warn", "identity.mirror_push_failed", { outcome: answer.kind }));
    return { kind: "site", site: answer.kind };
  } catch (error) {
    say(structuredLog("warn", "identity.mirror_push_failed", { outcome: "error", safe_error_code: errorCode(error) }));
    return { kind: "site", site: "unreachable" };
  }
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
};

// ── The push after a write: debounced, spaced, bounded ───────────────────────────────────────────────────────────────

interface Pusher {
  site: MirrorSite;
  log: (line: string) => void;
  now: () => number;
  debounceMs: number;
  minGapMs: number;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  lastAt: Map<string, number>;
  running: Set<string>;
  dirty: Set<string>;
  waiting: string[];
  active: number;
  settled: Set<Promise<void>>;
  dropped: number;
  droppedLoggedAt: number;
}
const pushers = new WeakMap<object, Pusher>();

export interface MirrorConfig {
  site: MirrorSite;
  log?: (line: string) => void;
  now?: () => number;
  debounceMs?: number;
  minGapMs?: number;
}

/** Starts the after-a-write pushes for a pool and returns the function that stops them (a timer still waiting is cleared). */
export function configureIdentityMirror(db: object, config: MirrorConfig): () => void {
  const pusher: Pusher = {
    site: config.site, log: config.log ?? (() => {}), now: config.now ?? Date.now,
    debounceMs: config.debounceMs ?? MIRROR_DEBOUNCE_MS, minGapMs: config.minGapMs ?? MIRROR_MIN_GAP_MS,
    timers: new Map(), lastAt: new Map(), running: new Set(), dirty: new Set(), waiting: [], active: 0, settled: new Set(), dropped: 0, droppedLoggedAt: Number.NEGATIVE_INFINITY,
  };
  pushers.set(db, pusher);
  return () => {
    for (const timer of pusher.timers.values()) clearTimeout(timer);
    pusher.timers.clear();
    pusher.waiting.length = 0;
    if (pushers.get(db) === pusher) pushers.delete(db);
  };
}

/** Waits for every push started so far (tests; the relay never waits). */
export async function identityMirrorSettled(db: object): Promise<void> {
  const pusher = pushers.get(db);
  while (pusher && pusher.settled.size > 0) await Promise.allSettled([...pusher.settled]);
}

/**
 * Asks for the trip's mirror to be pushed soon. A no-op when this pool has no mirror configured (no trip site, or a test). Never throws, never
 * waits, never reads the database; the switch is asked when the push runs.
 */
export function scheduleIdentityMirrorPush(db: object, tripId: string): void {
  try {
    const pusher = pushers.get(db);
    if (!pusher || typeof tripId !== "string" || tripId.length === 0) return;
    if (pusher.running.has(tripId)) { pusher.dirty.add(tripId); return; }
    if (pusher.timers.has(tripId)) return;
    if (pusher.timers.size + pusher.waiting.length >= MIRROR_MAX_PENDING) {
      // One line per minute with the count, not one per drop (a burst of writes past the bound would otherwise flood the log).
      pusher.dropped += 1;
      const at = pusher.now();
      if (at - pusher.droppedLoggedAt >= 60_000) {
        pusher.log(structuredLog("warn", "identity.mirror_push_dropped", { dropped: pusher.dropped, effect: "too many trips waiting; the five-minute sweep pushes them" }));
        pusher.dropped = 0;
        pusher.droppedLoggedAt = at;
      }
      return;
    }
    const sinceLast = pusher.now() - (pusher.lastAt.get(tripId) ?? Number.NEGATIVE_INFINITY);
    const wait = Math.max(pusher.debounceMs, pusher.minGapMs - sinceLast);
    const timer = setTimeout(() => { pusher.timers.delete(tripId); pusher.waiting.push(tripId); pump(db, pusher); }, wait);
    timer.unref?.();
    pusher.timers.set(tripId, timer);
  } catch {
    // The caller's action is not this module's to fail.
  }
}

function pump(db: object, pusher: Pusher): void {
  while (pusher.active < MIRROR_MAX_CONCURRENT && pusher.waiting.length > 0) {
    const tripId = pusher.waiting.shift()!;
    pusher.active += 1;
    pusher.running.add(tripId);
    pusher.lastAt.set(tripId, pusher.now());
    while (pusher.lastAt.size > 5000) pusher.lastAt.delete(pusher.lastAt.keys().next().value as string);
    const task = pushIdentityMirror(db as Queryable, tripId, pusher.site, { log: pusher.log }).catch(() => undefined).then(() => undefined);
    const tracked = task.finally(() => {
      pusher.active -= 1;
      pusher.running.delete(tripId);
      pusher.settled.delete(tracked);
      if (pusher.dirty.delete(tripId)) scheduleIdentityMirrorPush(db, tripId);
      pump(db, pusher);
    });
    pusher.settled.add(tracked);
  }
}
