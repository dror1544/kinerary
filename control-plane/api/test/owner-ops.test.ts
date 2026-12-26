/**
 * Owner dashboard F7, operations: the parts that need no database (owner-ops.ts). The routes over a real database, with each acceptance
 * criterion by name, are in owner-ops-db.test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FEATURE_SWITCH_STATUS, RETRY_ADVICE_STATES, announceOwnerOperations, ownerOperationsSetting, resumeRefusalStatus, retryRefusalStatus, retrySuccessBody, suspendRefusalStatus } from "../src/owner-ops.js";

test("OWNER_OPERATIONS_ENABLED is on only when it is exactly 1: every other value, and unset, is off", () => {
  assert.equal(ownerOperationsSetting({ OWNER_OPERATIONS_ENABLED: "1" }).enabled, true);
  for (const value of [undefined, "", "0", "true", "yes", "on", " 1", "1 ", "01", "1\n", "TRUE"]) {
    assert.equal(ownerOperationsSetting({ OWNER_OPERATIONS_ENABLED: value }).enabled, false, JSON.stringify(value));
  }
});

test("the boot line says it either way, and names a set-but-unrecognised value; an unset variable is silent", () => {
  const lines = (env: Record<string, string | undefined>, surface = true) => { const out: string[] = []; const on = announceOwnerOperations(env, (l) => out.push(l), surface); return { on, out }; };
  assert.deepEqual(lines({ OWNER_OPERATIONS_ENABLED: "1" }).out.map((l) => JSON.parse(l).event), ["owner_ops.enabled"]);
  assert.equal(lines({ OWNER_OPERATIONS_ENABLED: "1" }).on, true);
  const odd = lines({ OWNER_OPERATIONS_ENABLED: "true" });
  assert.equal(odd.on, false);
  assert.deepEqual(odd.out.map((l) => JSON.parse(l).event), ["owner_ops.not_enabled"]);
  assert.deepEqual(lines({}).out, []);
  const noSurface = lines({ OWNER_OPERATIONS_ENABLED: "1" }, false);
  assert.equal(noSurface.on, false, "no owner block, no owner surface to mount on");
  assert.deepEqual(noSurface.out.map((l) => JSON.parse(l).event), ["owner_ops.no_owner_block"]);
});

test("the status of each refusal code is the admin routes' own", () => {
  assert.deepEqual(["TRIP_NOT_FOUND", "NO_COMPATIBLE_RELEASE", "ORGANIZER_NOT_ON_ROSTER", "NOT_RETRYABLE_STATE", "TRIP_RETIRED", "ANYTHING_ELSE"].map(retryRefusalStatus), [404, 422, 422, 409, 409, 409]);
  assert.deepEqual(["TRIP_NOT_FOUND", "ALREADY_SUSPENDED"].map(suspendRefusalStatus), [404, 409]);
  assert.deepEqual(["TRIP_NOT_FOUND", "NOT_SUSPENDED"].map(resumeRefusalStatus), [404, 409]);
  assert.deepEqual(FEATURE_SWITCH_STATUS, { UNKNOWN_SWITCH: 422, INVALID_REQUEST: 400, TRIP_REQUIRED: 400, TRIP_NOT_FOUND: 404, TRIP_IN_USE: 409, LIVE_REQUIRED: 409 });
});

test("the retry success body has the five fields the admin route sends and no others", () => {
  const body = retrySuccessBody({ planId: "p", planDigest: "d", releaseId: "r", jobId: "j", supersededPlanId: null, extra: "never" } as never);
  assert.deepEqual(Object.keys(body).sort(), ["jobId", "planDigest", "planId", "releaseId", "supersededPlanId"]);
});

test("the retry advice list is the lifecycle states before and including ready_private that a plan can be rebuilt from", () => {
  assert.deepEqual([...RETRY_ADVICE_STATES], ["intake_confirmed", "planned", "provisioning_approved", "provisioning", "ready_private"]);
});
