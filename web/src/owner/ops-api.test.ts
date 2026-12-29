import { describe, expect, it } from "vitest";
import { OwnerApiError } from "./owner-api";
import {
  describeOpsError, documentStoreLine, readFailures, readReleases, readSignups, readTripOps, resumeSentence, sendRefusalsLine,
  rolloutPhrase, sourceWords, tripNeedsLive,
} from "./ops-api";

/** The readers are tolerant on purpose: the server half is built at the same time, and a missing field must read as "nothing", never throw. */

describe("readSignups", () => {
  it("reads pending requests newest first, with the two fields the approval message shows, and the funnel as steps in the chain's order", () => {
    const body = readSignups({
      pending: [
        { id: "sreq_a", requestedAt: "2026-12-25T10:00:00Z", displayName: "Maya Cohen", tripNameRequest: "Alsace in winter" },
        { id: "sreq_b", requestedAt: "2026-12-26T08:00:00Z", displayName: "", tripNameRequest: "Japan" },
      ],
      funnel: {
        counts: { landing_cta: 40, google_auth: 20, draft_created: 9, invitation_redeemed: 2 },
        conversions: [
          { from: "landing_cta", to: "google_auth", fromCount: 40, toCount: 20, rate: 0.5 },
          { from: "google_auth", to: "draft_created", fromCount: 20, toCount: 9, rate: 0.45 },
        ],
      },
      decided: [{ id: "sreq_c", state: "approved", decidedAt: "2026-12-24T09:00:00Z", by: "dror" }],
    });
    expect(body.pending.map((p) => p.id)).toEqual(["sreq_b", "sreq_a"]);
    expect(body.pending[0]).toMatchObject({ displayName: null, tripName: "Japan" });
    expect(body.funnel.map((s) => [s.label, s.count])).toEqual([["Visited", 40], ["Signed in", 20], ["Draft started", 9], ["Invitations used", 2]]);
    expect(body.decided).toEqual([{ id: "sreq_c", state: "approved", decidedAt: "2026-12-24T09:00:00Z", by: "dror" }]);
  });

  it("reads an empty or malformed body as nothing", () => {
    for (const raw of [{}, null, "nope", { pending: "x", funnel: 3, decided: {} }]) {
      expect(readSignups(raw)).toEqual({ pending: [], funnel: [], decided: [] });
    }
  });

  it("says a funnel step this file does not know in plain words", () => {
    const body = readSignups({ funnel: { counts: { brand_new_step: 3 }, conversions: [] } });
    expect(body.funnel).toEqual([{ key: "brand_new_step", label: "Brand new step", count: 3 }]);
  });
});

describe("readFailures", () => {
  const row = { id: "job_1", tripId: "trip_abc12345", tripSlug: "alsace", jobType: "provision_trip", attempt: 2, safeErrorCode: "STEP_FAILED", createdAt: "2026-12-25T10:00:00Z", updatedAt: "2026-12-26T10:00:00Z", result: { secret: "x" } };
  it("reads the route's { failures, limit } and never carries a job's result", () => {
    const rows = readFailures({ failures: { failures: [row], limit: 50 }, jobs: [] });
    expect(rows).toEqual([{ id: "job_1", tripId: "trip_abc12345", tripSlug: "alsace", jobType: "provision_trip", code: "STEP_FAILED", at: "2026-12-26T10:00:00Z" }]);
    expect(JSON.stringify(rows)).not.toContain("secret");
  });
  it("also reads a plain array", () => {
    expect(readFailures({ failures: [row] })).toHaveLength(1);
    expect(readFailures({})).toEqual([]);
  });
  it("shows no code as null, not as the word undefined", () => {
    expect(readFailures({ failures: [{ ...row, safeErrorCode: null }] })[0]!.code).toBeNull();
  });
});

describe("readReleases", () => {
  it("reads the commit, the releases with a short revision, and the trips", () => {
    const body = readReleases({
      controlPlane: { commit: "0123456789abcdef0123456789abcdef01234567" },
      releases: [{ id: "rel_1", sourceRevision: "aaaaaaaabbbbbbbb", status: "available", promotedToAvailableAt: "2026-12-20T00:00:00Z", sanitationPassed: true }],
      trips: [{ tripId: "trip_1", slug: "alsace", releaseId: "rel_1", previousReleaseId: null, lastRollout: { at: "2026-12-21T10:00:00Z", result: "ok" } }, { tripId: "trip_2", slug: "japan", releaseId: null }],
    });
    expect(body.commit).toBe("0123456");
    expect(body.releases[0]).toMatchObject({ id: "rel_1", revision: "aaaaaaa", status: "available" });
    expect(body.trips.map((t) => [t.slug, t.releaseId])).toEqual([["alsace", "rel_1"], ["japan", null]]);
  });
  it("reads a missing commit as null and a missing list as empty", () => {
    expect(readReleases({})).toEqual({ commit: null, releases: [], trips: [] });
  });
});

describe("readTripOps", () => {
  const raw = {
    tripId: "trip_1", state: "provisioning_failed", suspended: false, suspension: null,
    release: { id: "rel_1", revision: "abcdef0123", status: "available" }, companion: { state: "running" },
    can: { retry: true, suspend: true, resume: false },
    switches: [
      { name: "web_chat", summary: "Chat on the site", surfaces: ["site"], memberVisible: true, enabled: true, source: "trip" },
      { name: "whatsapp", summary: "WhatsApp", enabled: false, source: "default" },
      { name: "weird", summary: "", enabled: "yes", source: "elsewhere" },
    ],
  };
  it("reads the state, the permissions and one row per switch; only a literal true is on", () => {
    const view = readTripOps(raw);
    expect(view).toMatchObject({ tripId: "trip_1", state: "provisioning_failed", suspended: false, can: { retry: true, suspend: true, resume: false } });
    expect(view.switches.map((s) => [s.name, s.enabled, s.source])).toEqual([["web_chat", true, "trip"], ["whatsapp", false, "default"], ["weird", false, "default"]]);
    expect(view.releaseText).toBe("abcdef0 (available)");
    expect(view.companionText).toBe("running");
  });
  it("allows nothing when the permissions are missing: no button is shown on a guess", () => {
    expect(readTripOps({ ...raw, can: undefined }).can).toEqual({ retry: false, suspend: false, resume: false });
  });
  it("reads a suspension, and a release or companion given as plain words", () => {
    const view = readTripOps({ ...raw, suspended: true, suspension: { reason: "Paused for the weekend", at: "2026-12-25T10:00:00Z" }, release: "rel_9", companion: "stopped" });
    expect(view.suspension).toEqual({ reason: "Paused for the weekend", at: "2026-12-25T10:00:00Z" });
    expect(view.releaseText).toBe("rel_9");
    expect(view.companionText).toBe("stopped");
  });
  it("treats a view that says the trip is in use as in use", () => {
    expect(readTripOps({ ...raw, state: "draft", inUse: true }).inUse).toBe(true);
    expect(readTripOps({ ...raw, state: "draft" }).inUse).toBe(false);
    expect(readTripOps({ ...raw, state: "ready_private" }).inUse).toBe(true);
  });
});

describe("tripNeedsLive mirrors the server's allow-list and asks on anything it does not know", () => {
  it("is false only before ready_private", () => {
    for (const state of ["draft", "intake_in_progress", "planned", "provisioning"]) expect(tripNeedsLive(state)).toBe(false);
    for (const state of ["ready_private", "active", "completed", "a_state_added_tomorrow", "", null]) expect(tripNeedsLive(state)).toBe(true);
  });
});

describe("words", () => {
  it("says where a switch's value comes from", () => {
    expect(sourceWords("trip")).toBe("set for this trip");
    expect(sourceWords("all_trips")).toBe("set for every trip");
    expect(sourceWords("new_trips")).toBe("set for new trips");
    expect(sourceWords("default")).toBe("default");
    expect(sourceWords("something else")).toBe("default");
  });
  it("gives resume's reapprovalNeeded its own sentence", () => {
    expect(resumeSentence({ reapprovalNeeded: false })).toBe("Resumed.");
    expect(resumeSentence({ reapprovalNeeded: true })).toMatch(/approval expired while it was suspended/);
  });
  it("words the document store, and says nothing for a store that has not been recorded", () => {
    const at = "2026-12-26T10:00:00Z";
    expect(documentStoreLine(null)).toBeNull();
    expect(documentStoreLine(undefined)).toBeNull();
    expect(documentStoreLine({ state: "ready", reason: null, at })).toBe("Document store: ready");
    expect(documentStoreLine({ state: "not_ready", reason: "NO_MARKER", at })).toBe("Document store: not ready, the volume's marker file is missing");
    expect(documentStoreLine({ state: "not_ready", reason: "SOMETHING_NEW", at })).toBe("Document store: not ready");
    expect(documentStoreLine({ state: "weird", reason: null, at })).toBe("Document store: not reported as ready");
  });
  it("words refused system sends, and says nothing when both counts are zero", () => {
    expect(sendRefusalsLine(null)).toBeNull();
    expect(sendRefusalsLine(undefined)).toBeNull();
    expect(sendRefusalsLine({ today: 0, last7Days: 0, byChannel: [] })).toBeNull();
    expect(sendRefusalsLine({ today: 2, last7Days: 9, byChannel: [] })).toEqual({ text: "System sends refused: 2 today, 9 this week", detail: "" });
    expect(sendRefusalsLine({ today: 0, last7Days: 3, byChannel: [{ channel: "whatsapp", today: 0, last7Days: 3 }, { channel: "telegram", today: 0, last7Days: 0 }] })).toEqual({ text: "System sends refused: 0 today, 3 this week", detail: "WhatsApp 3" });
  });
});

describe("describeOpsError", () => {
  const err = (code: string, status = 409, reason: string | null = null) => new OwnerApiError(code, status, reason);
  const KNOWN = [
    "TRIP_NOT_FOUND", "NOT_RETRYABLE_STATE", "PLAN_ALREADY_PENDING", "PROVISION_IN_PROGRESS", "TRIP_RETIRED", "TRIP_DELETION_REQUESTED", "NO_COMPATIBLE_RELEASE",
    "ORGANIZER_NOT_ON_ROSTER", "PLANNER_NOT_CONFIGURED", "ALREADY_SUSPENDED", "NOT_SUSPENDED", "UNKNOWN_SWITCH", "TRIP_IN_USE", "LIVE_REQUIRED", "ALREADY_DECIDED",
  ];
  it("has a sentence for every code the brief names, and none of them echoes the code", () => {
    for (const code of KNOWN) {
      const text = describeOpsError(err(code));
      expect(text, code).not.toContain(code);
      expect(text, code).toMatch(/^[A-Z].*\.$/);
      expect(text, code).not.toContain("!");
    }
  });
  it("covers the other refusals these routes give", () => {
    for (const code of ["TRIP_NOT_CONFIRMED", "NO_INTAKE_VERSION", "REASON_REQUIRED", "REASON_TOO_LONG", "REASON_INVALID", "INVALID_REQUEST", "INSUFFICIENT_SCOPE"]) {
      expect(describeOpsError(err(code, 400)), code).not.toMatch(/That did not work/);
    }
  });
  it("reads the server's validation word from the reason as well as the code", () => {
    expect(describeOpsError(err("INVALID_REQUEST", 400, "REASON_REQUIRED"))).toBe(describeOpsError(err("REASON_REQUIRED", 400)));
  });
  it("names an unknown code in the general sentence", () => {
    expect(describeOpsError(err("BRAND_NEW_CODE"))).toBe("That did not work (BRAND_NEW_CODE).");
  });
  it("says a refused sign-in in words, whatever the code", () => {
    expect(describeOpsError(err("AUTHENTICATION_REQUIRED", 401))).toBe("Your sign-in has run out. Sign in again.");
    expect(describeOpsError(err("unavailable", 500))).toBe("That did not work. Try again in a moment.");
    expect(describeOpsError(err("REQUEST_NOT_FOUND", 404))).toBe("This request is gone. Reload the page.");
    expect(describeOpsError(err("FORBIDDEN", 403))).toBe("This sign-in can look but not change anything.");
  });
  it("says a failure that is not an owner refusal without a code", () => {
    expect(describeOpsError(new Error("network"))).toBe("That did not work. Try again in a moment.");
  });
});

describe("the shapes the server really sends", () => {
  it("reads a pending request with no trip name and its expired flag", () => {
    const body = readSignups({ pending: [{ id: "sreq_1", requestedAt: "2026-12-26T10:00:00.000Z", displayName: "Noam", expiresAt: "2026-12-25T10:00:00.000Z", expired: true }], funnel: {}, decided: [] });
    expect(body.pending[0]).toMatchObject({ id: "sreq_1", displayName: "Noam", tripName: null, expired: true });
  });
  it("reads the trip's release from currentReleaseId and the companion's own sentence", () => {
    const trip = readTripOps({ tripId: "trip_1", state: "active", suspended: false, suspension: null, release: { currentReleaseId: "rel_abc", previousReleaseId: null, lastRollout: null }, companion: { state: "unknown", line: "Status unavailable", asOf: null, rows: [] }, can: {}, switches: [] });
    expect(JSON.stringify(trip)).toContain("rel_abc");
    expect(JSON.stringify(trip)).toContain("Status unavailable");
  });
});

describe("the last rollout of a trip", () => {
  const rollout = (over: Record<string, unknown>) => readReleases({
    trips: [{ tripId: "trip_1", slug: "alsace", releaseId: "rel_1", lastRollout: { id: "rollout_abcdefgh", fromReleaseId: null, toReleaseId: "rel_1", result: "ok", failedStep: null, startedAt: "2026-12-24T10:00:00Z", finishedAt: "2026-12-24T10:05:00Z", ...over } }],
  }).trips[0]!.lastRollout;

  it("is read the way the server sends it", () => {
    expect(rollout({})).toEqual({ result: "ok", failedStep: null, at: "2026-12-24T10:05:00Z" });
    expect(rollout({ result: "failed", failedStep: "site_build" })).toMatchObject({ result: "failed", failedStep: "site_build" });
    expect(rollout({ result: "running", finishedAt: null })).toEqual({ result: "running", failedStep: null, at: "2026-12-24T10:00:00Z" });
  });

  it("says nothing when it succeeded or there was none, and one short phrase when it did not", () => {
    expect(rolloutPhrase(rollout({}))).toBeNull();
    expect(rolloutPhrase(null)).toBeNull();
    expect(rolloutPhrase(rollout({ result: "failed", failedStep: "site_build" }))).toMatchObject({ text: "last rollout failed at site build", failed: true });
    expect(rolloutPhrase(rollout({ result: "failed", failedStep: null }))).toMatchObject({ text: "last rollout failed", failed: true });
    expect(rolloutPhrase(rollout({ result: "running", finishedAt: null }))).toMatchObject({ text: "rolling out", failed: false });
  });
});
