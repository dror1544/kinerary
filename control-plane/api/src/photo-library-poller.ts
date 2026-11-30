import type pg from "pg";
import { z } from "zod";
import { findSwitch } from "../../../shared/feature-switches.js";
import { PhotoCredentialError, decryptCredential, loadCredentialKey, type CredentialKey } from "./photo-credentials.js";
import { PhotoLibraryGuardError, type GuardOptions } from "./photo-library-guard.js";
import {
  PHOTO_LIBRARY_SWITCH, PhotoLibraryOpError, createImmichAdapter, type OpErrorCode, type PhotoLibraryAdapter, type PhotoLibrarySettings,
  type PhotoService,
} from "./photo-library.js";
import { openGoogleAdapter } from "./photo-google-connect.js";
import { readCapped } from "./plan-change-poller.js";
import { structuredLog } from "./redaction.js";
import { runtimeUpstreamFor } from "./runtime-upstream.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

/**
 * The trigger for "a trip's photos are copied to its owner's photo library"
 * (docs/specs/sprint-9/699-user-photo-library.md, S2a). Modelled on group-photo-poller.ts; the contract with the trip site
 * is `photo-library` claim and result, through the runtime gateway, and nothing else.
 *
 * Once a minute, for each trip whose switch `photo_library` is on, that has a ready route, whose setting `sync_enabled`
 * is true (a trip with no row syncs: the setting is on by default) and whose owner has a default connection in state
 * `active` (AC-7), it CLAIMS the trip's oldest pending job through the gateway, runs it against the library, and reports
 * the result. Everything that decides whether to ask is checked BEFORE the claim: a claim spends one of the site's three
 * attempts at a job, so a trip that cannot be served is never claimed from.
 *
 *   - ONE job at a time per trip, in the order the site hands them out. A failed job ends the trip's turn: the site decides
 *     when to hand it out again (AC-14), and an unreachable library is not asked ten more times in a minute.
 *   - The credential is decrypted here, for one trip's turn, held in the adapter's closure, and never logged. The site
 *     never sees it; nothing reported back carries it, nor any text the library sent (a result `reason` is a fixed code).
 *   - A 401 or 403 from the library makes the connection `needs_reconnect` (AC-6) with the same guard `testConnection`
 *     uses, reports `failed` once, and the trip drops out of the next tick: nothing here loops on it.
 *   - Nothing is ever deleted in the library (P1): the adapter has no such call.
 *   - The connection's provider picks the adapter: Immich (an address the person typed) or Google Photos (S3a: fixed Google addresses,
 *     one album per trip named like the trip, a mapping table for albums and media items, no album link). A Google connection while
 *     Google is dark (the profile's values removed) is skipped BEFORE any claim, loudly.
 *
 * It does not use the relay and keeps no cursor table: the site's job row is the state.
 */

export { PHOTO_LIBRARY_SWITCH };
export const PHOTO_LIBRARY_POLL_INTERVAL_MS = 60_000;
/** Jobs one trip may run in one tick. A big upload batch takes a few ticks; the library is never hammered. */
const MAX_JOBS_PER_TRIP_PER_TICK = 10;
/** The gateway waits up to 30 s on the site for a claim that carries a photo; this waits longer. */
const CLAIM_TIMEOUT_MS = 45_000;
const RESULT_TIMEOUT_MS = 10_000;
/** A 20 MiB photo is ~26.7 MiB of base64; the gateway's cap on a claim answer is 28 MiB. */
export const MAX_CLAIM_BYTES = 30 * 1024 * 1024;
const MAX_PHOTO_BASE64 = 29 * 1024 * 1024;

const isoOrNull = z.string().max(64).refine((value) => !Number.isNaN(Date.parse(value)), "not a time").nullable();

const jobSchema = z.object({
  id: z.number().int().min(1),
  attempt: z.number().int().min(1).max(10),
  claim_token: z.string().regex(/^[0-9a-f]{24}$/),
  op: z.enum(["upload", "update", "best"]),
  photo_id: z.number().int(),
  device_asset_id: z.string().min(1).max(128),
  album_name: z.string().min(1).max(200),
  best_album_name: z.string().min(1).max(200),
  description: z.string().max(4000),
  filename: z.string().max(200),
  taken_at: isoOrNull,
  best: z.boolean(),
  /** OPTIONAL, asked of the site (S2b) to honour AC-9: when the job was queued. Absent, a job is never held back as too old. */
  created_at: isoOrNull.optional(),
});

export const claimSchema = z.union([
  z.object({ job: z.null() }),
  z.object({
    job: jobSchema,
    photo: z.object({ content_type: z.string().min(1).max(100), base64: z.string().min(4).max(MAX_PHOTO_BASE64) }).optional(),
  }),
]);

export type PhotoLibraryJob = z.infer<typeof jobSchema>;
export type PhotoLibraryClaim = z.infer<typeof claimSchema>;

export interface PhotoLibraryResult {
  job_id: number;
  claim_token: string;
  status: "done" | "failed" | "skipped";
  library_ref: string | null;
  album_ref: string | null;
  share_url: string | null;
  reason: string | null;
}

export type PhotoLibraryReporter = (tripId: string, result: PhotoLibraryResult) => Promise<void>;

/**
 * Posts a result to the gateway, which hands it to the trip's site with that trip's key. 404 and 409 mean the site will not
 * take it (the claim was overtaken or the job is gone): there is nothing more to do, and the job comes back to be claimed
 * again. A network failure is tried three times, because a result that never arrives loses the share link it carries.
 */
export function createPhotoLibraryReporter(options: {
  exchangeKey: string;
  runtimeOrigin: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): PhotoLibraryReporter {
  const doFetch = options.fetchImpl ?? fetch;
  const origin = options.runtimeOrigin.replace(/\/$/, "");
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? (() => {});
  return async (tripId, result) => {
    let last = "PHOTO_LIBRARY_REPORT_UNREACHABLE";
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) await sleep(500 * attempt);
      let response: Response;
      try {
        response = await doFetch(`${origin}/internal/t/${encodeURIComponent(tripId)}/photo-library/result`, {
          method: "POST",
          headers: { "x-api-key": options.exchangeKey, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            job_id: result.job_id, claim_token: result.claim_token, status: result.status,
            library_ref: result.library_ref, album_ref: result.album_ref, share_url: result.share_url, reason: result.reason,
          }),
          // The control-plane key rides this request: it is never forwarded to wherever a redirect points.
          redirect: "manual",
          signal: AbortSignal.timeout(RESULT_TIMEOUT_MS),
        });
      } catch {
        last = "PHOTO_LIBRARY_REPORT_UNREACHABLE";
        continue;
      }
      await response.body?.cancel().catch(() => {});
      if (response.ok) return;
      if (response.status === 404 || response.status === 409) {
        log(structuredLog("info", "photo_library.report_not_taken", { trip_id: tripId, job_id: result.job_id, status: response.status }));
        return;
      }
      last = `PHOTO_LIBRARY_REPORT_HTTP_${response.status}`;
      if (response.status < 500) break; // a refusal (a closed body, a stale key) is not helped by asking again
    }
    throw new Error(last);
  };
}

export interface PhotoLibraryPollerDeps {
  db: pg.Pool;
  /** `photo_library` from the profile plus what tests inject (a stand-in resolver, shorter limits, a secret resolver). */
  settings: PhotoLibrarySettings;
  /** The control-plane exchange key: sent to `runtimeOrigin` and to nothing else. */
  exchangeKey: string;
  runtimeOrigin: string;
  /** Only the readiness check: is there a ready route for this trip? The address it finds is never used. */
  upstreamHostSuffixes: readonly string[];
  upstreamAllowedHosts?: readonly string[];
  report: PhotoLibraryReporter;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Overrides the switch read (tests). Absent: control_plane.feature_enabled, anything but a literal true is off. */
  switchOn?: (tripId: string) => Promise<boolean>;
}

export interface PhotoLibraryPollSummary {
  /** Trips that passed every check and were asked for a job. */
  polled: number;
  done: number;
  skipped: number;
  failed: number;
}

interface Library {
  tripId: string;
  connectionId: string;
  userId: string;
  provider: PhotoService;
  /** Immich only: a Google Photos connection has no address (Google's are fixed constants). */
  serverUrl: string | null;
  publicUrl: string | null;
  /** The trip's own title, which names a Google Photos trip's one album (L2). */
  tripTitle: string | null;
  credentialCt: string;
  credentialKeyId: string;
  /**
   * The instant from which this trip's photos sync (AC-9): the later of the connection's creation and the moment the
   * organizer last turned the setting on. A job queued before it is `skipped`, never copied. Null: no bound.
   */
  syncSince: Date | null;
}

type ClaimResult = { ok: true; body: PhotoLibraryClaim; noRoad?: true } | { ok: false; code: string };

async function claim(deps: PhotoLibraryPollerDeps, tripId: string): Promise<ClaimResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${deps.runtimeOrigin.replace(/\/$/, "")}/internal/t/${encodeURIComponent(tripId)}/photo-library/claim`, {
      method: "POST",
      headers: { "x-api-key": deps.exchangeKey, "content-type": "application/json", accept: "application/json" },
      body: "{}",
      // The key rides this request: it is never forwarded to wherever a redirect points.
      redirect: "manual",
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, code: "SITE_UNREACHABLE" };
  }
  if (response.status === 404) {
    // A site built before the photo-library road has no such route. That is "no jobs", not a failure to retry every minute.
    await response.body?.cancel().catch(() => {});
    return { ok: true, body: { job: null }, noRoad: true };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, code: `SITE_HTTP_${response.status}` };
  }
  const raw = await readCapped(response, MAX_CLAIM_BYTES);
  if (raw === "unreachable") return { ok: false, code: "SITE_UNREACHABLE" };
  if (raw === "too_large") return { ok: false, code: "SITE_BODY_INVALID" };
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return { ok: false, code: "SITE_BODY_INVALID" }; }
  const parsed = claimSchema.safeParse(json);
  if (!parsed.success) return { ok: false, code: "SITE_BODY_INVALID" };
  return { ok: true, body: parsed.data };
}

async function readSwitch(deps: PhotoLibraryPollerDeps, tripId: string, log: (line: string) => void): Promise<boolean> {
  try {
    if (deps.switchOn) return (await deps.switchOn(tripId)) === true;
    if (!findSwitch(PHOTO_LIBRARY_SWITCH)) return false;
    const result = await deps.db.query<{ enabled: unknown }>("SELECT control_plane.feature_enabled($1, $2) AS enabled", [tripId, PHOTO_LIBRARY_SWITCH]);
    return result.rows[0]?.enabled === true;
  } catch (error) {
    log(structuredLog("warn", "feature_switch.read_failed", { switch: PHOTO_LIBRARY_SWITCH, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return false; // uncertain is off
  }
}

/** Fixed words for the site (a `reason` is a code, at most 64 characters, never the library's own text). */
const REASON: Record<OpErrorCode, string> = {
  unauthorized: "library_needs_reconnect",
  unreachable: "library_unreachable",
  timeout: "library_timeout",
  address_not_allowed: "library_address_refused",
  invalid_address: "library_address_refused",
  redirect_refused: "library_redirect",
  method_not_allowed: "library_method_refused",
  response_too_large: "library_response_too_large",
  not_found: "library_not_found",
  rejected: "library_rejected",
  client_rejected: "library_client_rejected",
  library_error: "library_error",
  bad_answer: "library_bad_answer",
};

interface Outcome {
  status: "done" | "failed" | "skipped";
  library_ref: string | null;
  album_ref: string | null;
  share_url: string | null;
  reason: string | null;
}

const DEVICE_ASSET_MISMATCH = "device_asset_mismatch";

/**
 * Does this device asset id belong to this trip? The site builds it as `kinerary:<the trip's id>:<the photo's id>` (the trip id
 * is the one the gateway puts in the claim, which is the id polled here), so the poller asks for exactly that prefix and a
 * photo part. The form the site falls back to for an id over 128 characters, `kinerary:<64 hex>`, names no trip and cannot
 * be recomputed here (this side never sees the site's own photo id): it is refused, like any id that is not this trip's. With
 * a trip id of at most 69 characters and the site's 22-character photo ids that form is not reachable.
 */
function deviceAssetOf(tripId: string, deviceAssetId: string): boolean {
  const prefix = `kinerary:${tripId}:`;
  return deviceAssetId.length > prefix.length && deviceAssetId.startsWith(prefix);
}

const failed = (reason: string): Outcome => ({ status: "failed", library_ref: null, album_ref: null, share_url: null, reason });

/** `needs_reconnect`, but only for the credential this run used: a reconnect that landed meanwhile re-sealed the row and is not undone. */
async function markNeedsReconnect(db: pg.Pool, library: Library, code: string): Promise<void> {
  await db.query(
    `UPDATE control_plane.photo_connections
        SET status = 'needs_reconnect', last_error_code = $3, last_checked_at = now()
      WHERE id = $1 AND credential_ct = $2 AND status = 'active'`,
    [library.connectionId, library.credentialCt, code],
  );
}

/** A note on an `active` connection that something Kinerary does with it is refused, shown on the dashboard as its last error. */
async function noteConnection(db: pg.Pool, library: Library, code: string): Promise<void> {
  await db.query(
    "UPDATE control_plane.photo_connections SET last_error_code = $3 WHERE id = $1 AND credential_ct = $2 AND status = 'active'",
    [library.connectionId, library.credentialCt, code],
  );
}

function decodePhoto(base64: string): Buffer | null {
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const bytes = Buffer.from(base64, "base64");
  return bytes.length > 0 ? bytes : null;
}

async function runJob(
  deps: PhotoLibraryPollerDeps, library: Library, adapter: PhotoLibraryAdapter,
  job: PhotoLibraryJob, photo: { content_type: string; base64: string } | undefined, log: (line: string) => void,
): Promise<Outcome> {
  const context = { trip_id: library.tripId, job_id: job.id, op: job.op };
  try {
    // A `best` job for a photo that is no longer best needs nothing. Taking a photo OUT of the "Best of" album would be a
    // delete call, which Kinerary never makes (P1): the library keeps it, and the person removes it themselves.
    if (job.op === "best" && !job.best) return { status: "skipped", library_ref: null, album_ref: null, share_url: null, reason: "not_best" };
    if (job.op === "upload" && !photo) return failed("no_photo");
    const albumRef = (await adapter.ensureAlbum({ tripId: library.tripId, name: job.album_name, kind: "trip" })).albumRef;
    let assetRef: string;
    let ours = true;
    if (job.op === "upload") {
      const bytes = decodePhoto(photo!.base64);
      if (!bytes) return failed("bad_photo");
      const uploaded = await adapter.upload({
        albumRef, deviceAssetId: job.device_asset_id, filename: job.filename, contentType: photo!.content_type, bytes, takenAt: job.taken_at,
      });
      assetRef = uploaded.assetRef;
      ours = uploaded.ours;
      if (!ours) log(structuredLog("info", "photo_library.asset_not_ours", context));
    } else {
      const found = await adapter.findAsset({ albumRef, deviceAssetId: job.device_asset_id });
      if (!found) return { ...failed("asset_not_found"), album_ref: albumRef };
      assetRef = found.assetRef;
    }
    // The description is the site's text, passed through unchanged, and only onto an asset Kinerary uploaded.
    if (ours && (job.op === "update" || (job.op === "upload" && job.description !== ""))) {
      await adapter.describe({ assetRef, description: job.description });
    }
    if (ours && job.best && (job.op === "upload" || job.op === "best")) {
      const bestAlbum = await adapter.ensureAlbum({ tripId: library.tripId, name: job.best_album_name, kind: "best" });
      const marked = await adapter.addToBest({ assetRef, albumRef: bestAlbum.albumRef });
      // Google has no favourite call at all, so there is no key to blame there.
      if (!marked.favourite && library.provider === "immich") {
        log(structuredLog("warn", "photo_library.favourite_denied", { ...context, effect: "the photo is in the Best of album but is not marked a favourite: the key lacks that permission" }));
      }
    }
    let shareUrl: string | null = null;
    if (job.op === "upload") {
      try {
        const link = await adapter.shareLink({ albumRef, publicUrl: library.publicUrl });
        // The phase's link is reported on every upload, made now or found: the site keeps the first it is told (COALESCE), so a
        // repeat is harmless, and a result lost with the link in it cannot leave the site without one (seam test, finding 2).
        if (link && link.url.length <= 500 && /^https:\/\//.test(link.url)) shareUrl = link.url;
        if (!link && library.provider === "google_photos") {
          // Google has no way to make a link (AC-18): the photo is in the album and the dashboard offers "Open in Google Photos".
          log(structuredLog("info", "photo_library.share_link_unavailable", { ...context, effect: "Google Photos offers no album link: the dashboard offers Open in Google Photos" }));
        } else if (!link) {
          // A library with no public address has no public album link; the server's own address is never used. Said in the log
          // and on the connection, as a missing permission is, so the dashboard can ask for the address.
          log(structuredLog("warn", "photo_library.share_link_unavailable", { ...context, effect: "the connection has no public https address: no album link is made" }));
          await noteConnection(deps.db, library, "no_public_address").catch(() => {});
        }
      } catch (error) {
        // The photo is in the album; a link that could not be made must not fail it, and must not go unsaid.
        const code = error instanceof PhotoLibraryOpError || error instanceof PhotoLibraryGuardError ? error.code : "UNKNOWN";
        log(structuredLog("warn", "photo_library.share_link_failed", { ...context, safe_error_code: code, effect: "no album link for this phase until a later upload makes one" }));
        if (code === "unauthorized") await noteConnection(deps.db, library, "key_lacks_share_permission").catch(() => {});
      }
    }
    return { status: "done", library_ref: assetRef, album_ref: albumRef, share_url: shareUrl, reason: null };
  } catch (error) {
    const code: OpErrorCode | null = error instanceof PhotoLibraryOpError || error instanceof PhotoLibraryGuardError ? error.code : null;
    log(structuredLog("warn", "photo_library.job_failed", { ...context, safe_error_code: code ?? (error instanceof Error ? error.name : "UNKNOWN") }));
    if (code === "unauthorized") {
      const status = error instanceof PhotoLibraryOpError ? error.status : undefined;
      // Google: a refresh token that no longer works (or a 401 on a call) is a revoked grant.
      const noted = library.provider === "google_photos" ? "invalid_grant" : status === 403 ? "key_lacks_permission" : "invalid_key";
      await markNeedsReconnect(deps.db, library, noted).catch(() => {});
    }
    if (code === "client_rejected") {
      // Our own client settings, not the user's: the connection is left as it is, and the operator is told loudly.
      log(structuredLog("error", "photo_library.google_client_rejected", { ...context, effect: "Google refused this Kinerary's client or project settings; no connection is changed" }));
    }
    return failed(code ? REASON[code] : "library_failed");
  }
}

async function pollTrip(
  deps: PhotoLibraryPollerDeps, library: Library, key: CredentialKey, log: (line: string) => void, summary: PhotoLibraryPollSummary,
): Promise<void> {
  const tripId = library.tripId;
  const ready = await runtimeUpstreamFor(deps.db, tripId, deps.upstreamHostSuffixes, deps.upstreamAllowedHosts);
  if (!ready.ok) { log(structuredLog("warn", "photo_library_poll.failed", { trip_id: tripId, safe_error_code: ready.error })); return; }

  // Opened here, for this trip's turn only. A credential that no longer opens needs the person (a reconnect), not a retry.
  let adapter: PhotoLibraryAdapter;
  try {
    const secret = decryptCredential(key, { ciphertext: library.credentialCt, keyId: library.credentialKeyId }, { connectionId: library.connectionId, userId: library.userId });
    const guard: GuardOptions = {
      allowedPrivateHosts: deps.settings.allowedPrivateHosts,
      ...(deps.settings.resolveHost ? { resolve: deps.settings.resolveHost } : {}),
      ...(deps.settings.timeoutMs !== undefined ? { timeoutMs: deps.settings.timeoutMs } : {}),
      ...(deps.settings.maxBytes !== undefined ? { maxBytes: deps.settings.maxBytes } : {}),
    };
    if (library.provider === "google_photos") {
      const opened = await openGoogleAdapter(deps.db, deps.settings, { id: library.connectionId }, secret, library.tripTitle);
      if (!("check" in opened)) {
        // Google is dark (the profile's values were removed) or its client secret does not resolve: nothing is claimed, and it is said.
        log(structuredLog("error", "photo_library_poll.google_unavailable", {
          trip_id: tripId, safe_error_code: opened.body.error,
          effect: "this trip's owner has a Google Photos library but this control plane cannot serve it: no photo is claimed",
        }));
        return;
      }
      adapter = opened;
    } else {
      adapter = createImmichAdapter({ serverUrl: library.serverUrl ?? "", apiKey: secret, guard });
    }
  } catch (error) {
    const code = error instanceof PhotoCredentialError ? error.code : "credential_unreadable";
    log(structuredLog("warn", "photo_library.credential_unreadable", { connection_id: library.connectionId, safe_error_code: code }));
    await markNeedsReconnect(deps.db, library, code).catch(() => {});
    return;
  }

  summary.polled++;
  for (let n = 0; n < MAX_JOBS_PER_TRIP_PER_TICK; n++) {
    const claimed = await claim(deps, tripId);
    if (!claimed.ok) {
      summary.failed++;
      log(structuredLog("warn", "photo_library_poll.failed", { trip_id: tripId, safe_error_code: claimed.code }));
      return;
    }
    if (claimed.body.job === null) {
      if (claimed.noRoad) log(structuredLog("info", "photo_library_poll.site_has_no_road", { trip_id: tripId, effect: "the trip's site answered 404 on claim: it predates the photo-library road, so it has no jobs" }));
      return;
    }
    const job = claimed.body.job;
    const photo = "photo" in claimed.body ? claimed.body.photo : undefined;
    // AC-9: a photo saved before sync was turned on (or before a library existed) is not copied then, only a later one is.
    // The site stamps a job to the whole second, so the comparison is to the whole second too: a photo saved in the very second sync
    // was turned on is copied, not lost (seam test, finding 3). One queued earlier in that same second is copied as well.
    const held = job.created_at && library.syncSince && Date.parse(job.created_at) < Math.floor(library.syncSince.getTime() / 1000) * 1000;
    let outcome: Outcome;
    if (!deviceAssetOf(tripId, job.device_asset_id)) {
      // A site that names another trip's photo (or none) is not served: nothing of this library is read or written for it.
      // The id is not logged: it is the site's own text.
      outcome = failed(DEVICE_ASSET_MISMATCH);
      log(structuredLog("warn", "photo_library.device_asset_mismatch", {
        trip_id: tripId, job_id: job.id, op: job.op,
        effect: "the job was refused before the library was touched: its device_asset_id does not belong to this trip",
      }));
    } else if (held) {
      outcome = { status: "skipped", library_ref: null, album_ref: null, share_url: null, reason: "before_sync_on" };
    } else {
      outcome = await runJob(deps, library, adapter, job, photo, log);
    }
    try {
      await deps.report(tripId, { job_id: job.id, claim_token: job.claim_token, ...outcome });
      log(structuredLog("info", "photo_library.reported", { trip_id: tripId, job_id: job.id, op: job.op, status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) }));
    } catch (error) {
      // The site hands the job out again after ten minutes, at most three times in all.
      log(structuredLog("warn", "photo_library_poll.failed", { trip_id: tripId, safe_error_code: error instanceof Error ? error.message : "REPORT_FAILED" }));
    }
    summary[outcome.status === "done" ? "done" : outcome.status === "skipped" ? "skipped" : "failed"]++;
    if (outcome.status === "failed") return; // the site decides when it comes round again
  }
}

/**
 * One tick over every trip that could have a job. Never throws: a failure is a log line and the trip is tried again next tick.
 */
export async function pollPhotoLibrariesOnce(deps: PhotoLibraryPollerDeps): Promise<PhotoLibraryPollSummary> {
  const log = deps.log ?? (() => {});
  const summary: PhotoLibraryPollSummary = { polled: 0, done: 0, skipped: 0, failed: 0 };
  const eligible: Library[] = [];
  try {
    // A ready route; a live trip; the setting not turned off (no row = on); the OWNER's default connection, active (AC-7).
    // Immich (an address) and Google Photos (none: its addresses are constants) are both served; the connection's provider picks the adapter.
    const candidates = await deps.db.query<{
      trip_id: string; connection_id: string; user_id: string; provider: PhotoService; server_url: string | null; public_url: string | null;
      credential_ct: string; credential_key_id: string; sync_since: Date | null; trip_title: string | null;
    }>(
      `SELECT DISTINCT ON (r.trip_id) r.trip_id, c.id AS connection_id, c.user_id, c.provider, c.server_url, c.public_url, c.credential_ct, c.credential_key_id,
              GREATEST(c.created_at, l.updated_at) AS sync_since, COALESCE(NULLIF(btrim(t.title), ''), NULLIF(btrim(t.destination_label), '')) AS trip_title
         FROM control_plane.runtime_routes r
         JOIN control_plane.trips t ON t.id = r.trip_id AND ${NOT_RETIRED_SQL}
         JOIN control_plane.trip_memberships m ON m.trip_id = r.trip_id AND m.role = 'owner' AND m.status = 'active'
         JOIN control_plane.photo_connections c ON c.user_id = m.user_id AND c.is_default AND c.status = 'active'
              AND ((c.provider = 'immich' AND c.server_url IS NOT NULL) OR c.provider = 'google_photos')
         LEFT JOIN control_plane.trip_photo_library l ON l.trip_id = r.trip_id
        WHERE r.state = 'ready' AND COALESCE(l.sync_enabled, true)
        ORDER BY r.trip_id, m.created_at, m.id`,
    );
    for (const row of candidates.rows) {
      if (!(await readSwitch(deps, row.trip_id, log))) continue;
      eligible.push({
        tripId: row.trip_id, connectionId: row.connection_id, userId: row.user_id, provider: row.provider, serverUrl: row.server_url, publicUrl: row.public_url,
        tripTitle: row.trip_title,
        credentialCt: row.credential_ct, credentialKeyId: row.credential_key_id, syncSince: row.sync_since,
      });
    }
  } catch (error) {
    log(structuredLog("error", "photo_library_poll.tick_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return summary;
  }
  if (eligible.length === 0) return summary;
  let key: CredentialKey;
  try {
    key = await loadCredentialKey(deps.settings.credentialKeySecretRef, deps.settings.resolveSecret);
  } catch (error) {
    // Loud, and no job is claimed: nothing can be opened without it.
    log(structuredLog("error", "photo_library_poll.key_unavailable", {
      safe_error_code: error instanceof PhotoCredentialError ? error.code : "UNKNOWN",
      effect: "no photo is copied to a library until the credential key resolves",
    }));
    return summary;
  }
  for (const library of eligible) {
    try {
      await pollTrip(deps, library, key, log, summary);
    } catch (error) {
      summary.failed++;
      log(structuredLog("warn", "photo_library_poll.failed", { trip_id: library.tripId, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    }
  }
  return summary;
}

/** Starts the loop: one tick at a time, `unref`'d. Returns the function that stops it. */
export function startPhotoLibraryPoller(deps: PhotoLibraryPollerDeps, intervalMs = PHOTO_LIBRARY_POLL_INTERVAL_MS): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    pollPhotoLibrariesOnce(deps)
      .catch(() => { /* pollPhotoLibrariesOnce never throws; this is the last line of defence for the loop */ })
      .finally(() => { running = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
