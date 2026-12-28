// The Operations client and its words (docs/specs/sprint-10/x-owner-f7-operations.md, sections 5 and 7). It calls `/v1/owner/ops/*` and
// nothing else, through owner-api.ts's `call`, so it carries the owner's own session cookie and CSRF header.
//
// EVERY SERVER SHAPE IS READ HERE AND NOWHERE ELSE, through a tolerant reader: a field that is missing or of another type reads as
// "nothing" (null, an empty list, no permission), never as a throw and never as a guess. The embedded shapes are the existing functions'
// own return values (`getFunnelSummary`, `listRedactedFailures`, `listReleasesForAdmin`, `describeFeatureSwitches`, the retry, suspend
// and resume results). A job's result is not on the wire and no reader here has a place for one.
import { call, OwnerApiError } from "./owner-api";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const asNumber = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const spaced = (text: string) => text.replace(/_/g, " ");

// ── Sign-ups ─────────────────────────────────────────────────────────────────

export interface OpsSignup { id: string; requestedAt: string | null; displayName: string | null; tripName: string | null; expired: boolean }
export interface OpsDecided { id: string; state: string; decidedAt: string | null; by: string | null }
export interface OpsFunnelStep { key: string; label: string; count: number }
export interface OpsSignups { pending: OpsSignup[]; funnel: OpsFunnelStep[]; decided: OpsDecided[] }

const FUNNEL_WORDS: Record<string, string> = {
  landing_cta: "Visited", google_auth: "Signed in", draft_created: "Draft started", interview_launched: "Interview started",
  interview_confirmed: "Interview confirmed", provisioning_requested: "Build requested", provisioning_approved: "Build approved",
  provisioning_completed: "Built", runtime_launched: "Running", invitation_redeemed: "Invitations used",
};
const funnelLabel = (key: string) => FUNNEL_WORDS[key] ?? upper(spaced(key));

/** The funnel's steps in the order of its conversions (the chain), then any other counted step (an invitation is an entry of its own). */
function readFunnel(raw: unknown): OpsFunnelStep[] {
  if (!isRecord(raw)) return [];
  const counts = isRecord(raw.counts) ? raw.counts : {};
  const steps: OpsFunnelStep[] = [];
  const seen = new Set<string>();
  const add = (key: string, count: number) => { if (!seen.has(key)) { seen.add(key); steps.push({ key, label: funnelLabel(key), count }); } };
  for (const conversion of asArray(raw.conversions)) {
    if (!isRecord(conversion)) continue;
    const from = asText(conversion.from);
    const to = asText(conversion.to);
    if (from) add(from, asNumber(conversion.fromCount ?? counts[from]));
    if (to) add(to, asNumber(conversion.toCount ?? counts[to]));
  }
  for (const key of Object.keys(counts)) add(key, asNumber(counts[key]));
  return steps;
}

const time = (value: string | null) => (value ? Date.parse(value) || 0 : 0);

export function readSignups(raw: unknown): OpsSignups {
  const body = isRecord(raw) ? raw : {};
  const pending = asArray(body.pending).flatMap((item): OpsSignup[] => {
    if (!isRecord(item)) return [];
    const id = asText(item.id);
    if (!id) return [];
    return [{ id, requestedAt: asText(item.requestedAt), displayName: asText(item.displayName), tripName: asText(item.tripNameRequest) ?? asText(item.tripName), expired: item.expired === true }];
  }).sort((a, b) => time(b.requestedAt) - time(a.requestedAt));
  const decided = asArray(body.decided).flatMap((item): OpsDecided[] => {
    if (!isRecord(item)) return [];
    const id = asText(item.id);
    if (!id) return [];
    return [{ id, state: asText(item.state) ?? "", decidedAt: asText(item.decidedAt), by: asText(item.by) }];
  });
  return { pending, funnel: readFunnel(body.funnel), decided };
}

// ── Failures ─────────────────────────────────────────────────────────────────

/** One failed job: when, which trip, which job and the safe code. There is no field for what the job returned. */
export interface OpsFailure { id: string; tripId: string; tripSlug: string; jobType: string; code: string | null; at: string }

export function readFailures(raw: unknown): OpsFailure[] {
  const body = isRecord(raw) ? raw : {};
  // `listRedactedFailures` answers { failures, limit }, and the owner route embeds that answer: accept the list itself or that object.
  const list = Array.isArray(body.failures) ? body.failures : isRecord(body.failures) ? asArray(body.failures.failures) : [];
  return list.flatMap((item): OpsFailure[] => {
    if (!isRecord(item)) return [];
    const id = asText(item.id);
    const tripId = asText(item.tripId);
    if (!id || !tripId) return [];
    return [{ id, tripId, tripSlug: asText(item.tripSlug) ?? tripId, jobType: asText(item.jobType) ?? "job", code: asText(item.safeErrorCode), at: asText(item.updatedAt) ?? asText(item.createdAt) ?? "" }];
  });
}

export type FailurePeriod = "1d" | "7d" | "30d";
export const FAILURE_PERIODS: Array<{ id: FailurePeriod; label: string; days: number }> = [
  { id: "1d", label: "Last 24 hours", days: 1 }, { id: "7d", label: "Last 7 days", days: 7 }, { id: "30d", label: "Last 30 days", days: 30 },
];
export const DEFAULT_FAILURE_PERIOD: FailurePeriod = "7d";

// ── Releases ─────────────────────────────────────────────────────────────────

export interface OpsRelease { id: string; revision: string; status: string; promotedAt: string | null; sanitationFailed: boolean }
/** The trip's newest rollout, as `rolloutOf` (control-plane/api/src/owner-ops.ts) sends it: `result` is "running", "ok" or "failed". */
export interface OpsRollout { result: string; failedStep: string | null; at: string | null }
export interface OpsReleaseTrip { tripId: string; slug: string; releaseId: string | null; lastRollout: OpsRollout | null }
export interface OpsReleases { commit: string | null; releases: OpsRelease[]; trips: OpsReleaseTrip[] }

export const shortHash = (value: string) => value.slice(0, 7);

function readRollout(raw: unknown): OpsRollout | null {
  if (typeof raw === "string") { const result = asText(raw); return result ? { result, failedStep: null, at: null } : null; }
  if (!isRecord(raw)) return null;
  const result = asText(raw.result) ?? asText(raw.status);
  if (!result) return null;
  return { result, failedStep: asText(raw.failedStep), at: asText(raw.finishedAt) ?? asText(raw.at) ?? asText(raw.startedAt) };
}

/** One short phrase for a rollout that did not succeed ("last rollout failed at site build"); nothing (null) for one that did, or none. */
export function rolloutPhrase(rollout: OpsRollout | null): { text: string; failed: boolean; dateJoiner: string } | null {
  if (!rollout || rollout.result === "ok") return null;
  if (rollout.result === "running") return { text: "rolling out", failed: false, dateJoiner: " since " };
  const step = rollout.failedStep ? ` at ${spaced(rollout.failedStep)}` : "";
  return { text: `last rollout ${rollout.result === "failed" ? "failed" : spaced(rollout.result)}${step}`, failed: true, dateJoiner: ", " };
}

export function readReleases(raw: unknown): OpsReleases {
  const body = isRecord(raw) ? raw : {};
  const controlPlane = isRecord(body.controlPlane) ? body.controlPlane : {};
  const commit = asText(controlPlane.commit);
  const releases = asArray(body.releases).flatMap((item): OpsRelease[] => {
    if (!isRecord(item)) return [];
    const id = asText(item.id);
    if (!id) return [];
    const revision = asText(item.sourceRevision) ?? asText(item.revision) ?? id;
    return [{ id, revision: shortHash(revision), status: asText(item.status) ?? "unknown", promotedAt: asText(item.promotedToAvailableAt), sanitationFailed: item.sanitationPassed === false }];
  });
  const trips = asArray(body.trips).flatMap((item): OpsReleaseTrip[] => {
    if (!isRecord(item)) return [];
    const tripId = asText(item.tripId);
    if (!tripId) return [];
    return [{ tripId, slug: asText(item.slug) ?? tripId, releaseId: asText(item.releaseId), lastRollout: readRollout(item.lastRollout) }];
  });
  return { commit: commit ? shortHash(commit) : null, releases, trips };
}

// ── One trip ─────────────────────────────────────────────────────────────────

export type SwitchSource = "trip" | "all_trips" | "new_trips" | "default";
export interface OpsSwitch { name: string; summary: string; enabled: boolean; source: SwitchSource }
export interface OpsTrip {
  tripId: string; state: string; suspended: boolean; suspension: { reason: string | null; at: string | null } | null;
  releaseText: string | null; companionText: string | null; inUse: boolean;
  can: { retry: boolean; suspend: boolean; resume: boolean };
  switches: OpsSwitch[];
}

/**
 * The lifecycle states strictly before `ready_private`, copied from `SAFE_WITHOUT_LIVE_TRIP_STATES` (control-plane/api/src/feature-switches.ts).
 * It is only advice, to ask before sending; the server decides again. Anything not listed is in use, so a state added tomorrow asks.
 */
const SAFE_WITHOUT_LIVE = ["pending_signup_approval", "draft", "intake_in_progress", "intake_confirmed", "planned", "provisioning_approved", "provisioning"];
export const tripNeedsLive = (state: unknown): boolean => !(typeof state === "string" && SAFE_WITHOUT_LIVE.includes(state));

const SOURCES: SwitchSource[] = ["trip", "all_trips", "new_trips", "default"];
const SOURCE_WORDS: Record<SwitchSource, string> = { trip: "set for this trip", all_trips: "set for every trip", new_trips: "set for new trips", default: "default" };
/** Where a value comes from, in words. A source this file does not know is the default: it does not claim a setting. */
export const sourceWords = (source: string): string => SOURCE_WORDS[(SOURCES as string[]).includes(source) ? (source as SwitchSource) : "default"];

function describeRelease(raw: unknown): string | null {
  if (typeof raw === "string") return asText(raw);
  if (!isRecord(raw)) return null;
  const revision = asText(raw.revision) ?? asText(raw.sourceRevision) ?? asText(raw.currentReleaseId) ?? asText(raw.id);
  if (!revision) return null;
  const status = asText(raw.status);
  return `${shortHash(revision)}${status ? ` (${status})` : ""}`;
}
function describeCompanion(raw: unknown): string | null {
  if (typeof raw === "string") return asText(raw) ? spaced(raw) : null;
  if (!isRecord(raw)) return null;
  // The server words the companion's state itself (`line`); the state word alone is the fallback.
  const line = asText(raw.line);
  if (line) return line;
  const state = asText(raw.state) ?? asText(raw.status);
  return state ? spaced(state) : null;
}

export function readTripOps(raw: unknown): OpsTrip {
  const body = isRecord(raw) ? raw : {};
  const can = isRecord(body.can) ? body.can : {};
  const state = asText(body.state) ?? "unknown";
  const suspension = isRecord(body.suspension) ? { reason: asText(body.suspension.reason), at: asText(body.suspension.at) } : null;
  const switches = asArray(body.switches).flatMap((item): OpsSwitch[] => {
    if (!isRecord(item)) return [];
    const name = asText(item.name);
    if (!name) return [];
    const source = typeof item.source === "string" && (SOURCES as string[]).includes(item.source) ? (item.source as SwitchSource) : "default";
    return [{ name, summary: asText(item.summary) ?? "", enabled: item.enabled === true, source }];
  });
  return {
    tripId: asText(body.tripId) ?? "", state, suspended: body.suspended === true, suspension,
    releaseText: describeRelease(body.release), companionText: describeCompanion(body.companion),
    inUse: body.inUse === true || tripNeedsLive(state),
    // Nothing is allowed on a guess: a missing permission is "no".
    can: { retry: can.retry === true, suspend: can.suspend === true, resume: can.resume === true },
    switches,
  };
}

// ── Calls ────────────────────────────────────────────────────────────────────

export const OPS_KEY = ["owner-ops"];
const trip = (id: string) => `/v1/owner/ops/trips/${encodeURIComponent(id)}`;

export interface SwitchInput { switch: string; on: boolean; live?: true }

export const opsApi = {
  signups: async () => readSignups(await call<unknown>("GET", "/v1/owner/ops/signups")),
  decide: (id: string, decision: "approve" | "reject") => call<{ id: string; state: string }>("POST", `/v1/owner/ops/signups/${encodeURIComponent(id)}/decide`, { decision }),
  /** `since` is an ISO time, as the admin route reads it. */
  failures: async (since: Date) => readFailures(await call<unknown>("GET", `/v1/owner/ops/failures?since=${encodeURIComponent(since.toISOString())}`)),
  releases: async () => readReleases(await call<unknown>("GET", "/v1/owner/ops/releases")),
  trip: async (id: string) => readTripOps(await call<unknown>("GET", trip(id))),
  retry: (id: string) => call<unknown>("POST", `${trip(id)}/retry`, {}),
  suspend: (id: string, reason: string) => call<unknown>("POST", `${trip(id)}/suspend`, { reason }),
  resume: (id: string) => call<{ reapprovalNeeded?: boolean }>("POST", `${trip(id)}/resume`, {}),
  /** Always this trip, and never a scope: the server takes the trip from the address. `live` is sent only after the owner confirmed. */
  setSwitch: (id: string, input: SwitchInput) => call<unknown>("POST", `${trip(id)}/switches`, input),
};

/** The server says operations are off in the way it says any unknown owner path: 404. */
export const isOpsOff = (error: unknown): boolean => error instanceof OwnerApiError && error.status === 404;

// ── Words ────────────────────────────────────────────────────────────────────

/** Switches that need the owner to say "this trip is in use" first: a refusal with either of these codes opens that question. */
export const isInUseRefusal = (error: unknown): boolean => error instanceof OwnerApiError && (error.code === "TRIP_IN_USE" || error.code === "LIVE_REQUIRED");

const SENTENCES: Record<string, string> = {
  TRIP_NOT_FOUND: "That trip no longer exists.",
  NOT_RETRYABLE_STATE: "This trip is not in a state that can be retried.",
  PLAN_ALREADY_PENDING: "A plan for this trip is already waiting for approval.",
  PROVISION_IN_PROGRESS: "This trip is being built right now. Wait for it to finish.",
  TRIP_RETIRED: "This trip is retired and cannot be changed.",
  TRIP_DELETION_REQUESTED: "This trip is being deleted and cannot be changed.",
  NO_COMPATIBLE_RELEASE: "No available release fits this trip's data.",
  ORGANIZER_NOT_ON_ROSTER: "The organizer is not on this trip's roster.",
  PLANNER_NOT_CONFIGURED: "Planning is not set up on this server, so a retry cannot start.",
  ALREADY_SUSPENDED: "This trip is already suspended.",
  NOT_SUSPENDED: "This trip is not suspended.",
  UNKNOWN_SWITCH: "That switch is not known to this server.",
  TRIP_IN_USE: "This trip is in use, so the change needs your confirmation.",
  LIVE_REQUIRED: "This trip is in use, so the change needs your confirmation.",
  ALREADY_DECIDED: "Someone already decided this one.",
  REQUEST_NOT_FOUND: "This request is gone. Reload the page.",
  REQUEST_EXPIRED: "This request has run out, so it can only be rejected. The person can ask again.",
  ACCOUNT_NOT_ACTIVE: "This person's account is no longer active, so the request can only be rejected.",
  SCOPE_NOT_ALLOWED: "A switch can be changed here for this trip only.",
  // Refusals the same routes give that the brief does not list.
  TRIP_NOT_CONFIRMED: "This trip has no confirmed answers yet, so there is nothing to retry.",
  NO_INTAKE_VERSION: "This trip has no confirmed answers yet, so there is nothing to retry.",
  REASON_REQUIRED: "A reason is required.",
  REASON_TOO_LONG: "The reason is too long. Keep it under 500 characters.",
  REASON_INVALID: "The reason has a character that is not allowed.",
  INVALID_REQUEST: "The request was not valid.",
  ORIGIN_INVALID: "The page was out of date. Reload it and try again.",
  CSRF_INVALID: "The page was out of date. Reload it and try again.",
};
const NO_CHANGES = "This sign-in can look but not change anything.";

/** One plain sentence for a refusal. A code this table does not hold is named in the general sentence, once. */
export function describeOpsError(error: unknown): string {
  if (!(error instanceof OwnerApiError)) return "That did not work. Try again in a moment.";
  // A stale page also answers 403; that one has its own sentence.
  if (error.code === "ORIGIN_INVALID" || error.code === "CSRF_INVALID") return SENTENCES[error.code]!;
  if (error.status === 401) return "Your sign-in has run out. Sign in again.";
  if (error.status === 403 || error.code === "INSUFFICIENT_SCOPE") return NO_CHANGES;
  if (error.code === "unavailable" || error.status >= 500) return "That did not work. Try again in a moment.";
  // The server may send its validation word as the reason of a general refusal.
  const sentence = SENTENCES[error.code === "INVALID_REQUEST" && error.reason && SENTENCES[error.reason] ? error.reason : error.code];
  return sentence ?? `That did not work (${error.code}).`;
}

/** Resume's answer: when the approval ran out while the trip was suspended, the plan needs a fresh one, and the owner is told. */
export const resumeSentence = (result: { reapprovalNeeded?: boolean } | null | undefined): string =>
  result?.reapprovalNeeded === true ? "Resumed, but its approval expired while it was suspended. The plan needs a fresh approval before it can run again." : "Resumed.";

export const RETRY_SENTENCE = "Retry started.";
export const SUSPEND_SENTENCE = "Suspended. Its jobs are paused until you resume it.";

/** "provisioning failed" for the stored `provisioning_failed`. */
export const stateWords = (state: string) => spaced(state);

// ── The Live page's two health facts ─────────────────────────────────────────

export interface DocumentStoreFact { state: string; reason: string | null; at: string | null }
export interface SystemSendRefusals { today: number; last7Days: number; byChannel: Array<{ channel: string; today: number; last7Days: number }> }

const STORE_REASONS: Record<string, string> = {
  NOT_CONFIGURED: "no folder is set", MISSING: "the folder is missing", NOT_A_DIRECTORY: "it is not a folder",
  NO_MARKER: "the volume's marker file is missing", NOT_WRITABLE: "it cannot be written", NOT_A_MOUNT: "it is not on a volume of its own",
};

/** "Document store: ready"; for any other state, in words, with the reason when it is one this file knows. Nothing (null) when not recorded. */
export function documentStoreLine(fact: DocumentStoreFact | null | undefined): string | null {
  if (!fact || typeof fact.state !== "string") return null;
  const state = fact.state.toLowerCase();
  if (state === "ready") return "Document store: ready";
  if (state === "not_ready" || state === "unavailable" || state === "failed") {
    const reason = fact.reason ? STORE_REASONS[fact.reason.toUpperCase()] : undefined;
    return `Document store: not ready${reason ? `, ${reason}` : ""}`;
  }
  return "Document store: not reported as ready";
}

const CHANNEL_WORDS: Record<string, string> = { telegram: "Telegram", whatsapp: "WhatsApp", web: "Web chat" };

/** One line, only when something was refused; `detail` is the week's count by channel. */
export function sendRefusalsLine(fact: SystemSendRefusals | null | undefined): { text: string; detail: string } | null {
  if (!fact || (asNumber(fact.today) === 0 && asNumber(fact.last7Days) === 0)) return null;
  const detail = asArray(fact.byChannel).flatMap((item) => {
    if (!isRecord(item) || asNumber(item.last7Days) === 0) return [];
    const channel = asText(item.channel) ?? "unknown";
    return [`${CHANNEL_WORDS[channel] ?? channel} ${asNumber(item.last7Days)}`];
  }).join(", ");
  return { text: `System sends refused: ${asNumber(fact.today)} today, ${asNumber(fact.last7Days)} this week`, detail };
}
