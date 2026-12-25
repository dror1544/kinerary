"""Integration tests for the provisioner worker.

These tests hit a real PostgreSQL database (CONTROL_PLANE_TEST_DATABASE_URL)
and exercise the full claim → transform → deploy → complete/fail flow.
They are skipped when the env var is absent (e.g., unit-only CI runs).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import unittest
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row

from control_plane_worker.provisioner import (
    BindingRefused,
    DeployAdapter,
    ProvisionerWorker,
    TripRetired,
    bind_chat_to_trip,
    retry_backoff_seconds,
    normalize_portal_origin,
    _record_trip_companion,
    attach_profile_to_orphan_bindings,
)
from control_plane_worker.release_source import ReleaseSourceError

from tests.support.test_database import test_database_url

# Refuses a database whose name does not mark it as scratch — these tests
# write into whatever they are given. See tests/support/test_database.py.
DB_URL = test_database_url()
SKIP = not DB_URL


# ── Fake deploy adapter ───────────────────────────────────────────────────────

class FakeDeployAdapter:
    def __init__(
        self,
        fail: bool = False,
        error_code: str = "FAKE_DEPLOY_FAILURE",
        health_ok: bool = True,
        roster_participants: list[dict[str, Any]] | None = None,
    ) -> None:
        self.deployed: list[dict[str, Any]] = []
        self._fail = fail
        self._error_code = error_code
        # Backs this adapter's own `http_get` below — lets a test simulate
        # the deployed site failing its own /api/health or serving an empty
        # roster, without a real network call. Defaults are the happy path.
        self._health_ok = health_ok
        self._roster_participants = roster_participants

    def deploy(
        self,
        slug: str,
        config: dict[str, Any],
        *,
        first_provision: bool = False,
        sidecars: dict[str, Any] | None = None,
        source_dir: str | None = None,
        documents: Any = None,
        trip_id: str | None = None,
        release_digest: str | None = None,
    ) -> str:
        if self._fail:
            exc = RuntimeError("simulated deploy failure")
            exc.safe_error_code = self._error_code  # type: ignore[attr-defined]
            raise exc
        self.deployed.append({
            "slug": slug, "config": config, "first_provision": first_provision,
            "sidecars": sidecars or {}, "source_dir": source_dir,
            "documents": list(documents or []), "trip_id": trip_id, "release_digest": release_digest,
        })
        return f"https://{slug}.test.example"

    def http_get(self, url: str) -> tuple[int, str]:
        """Doubles as the verification aggregator's HTTP transport for the
        fake URL `deploy()` just invented. `ProvisionerWorker.__init__`
        prefers the deploy adapter's own `http_get` (when present) over a
        real network call — exactly so every one of this file's existing
        call sites, which never heard of verification, keeps exercising the
        happy path without being touched one by one."""
        if not self._health_ok:
            return 503, '{"ok": false}'
        if url.endswith("/api/health"):
            return 200, '{"ok": true}'
        if url.endswith("/api/config/roster"):
            participants = self._roster_participants
            if participants is None:
                config = self.deployed[-1]["config"] if self.deployed else {}
                participants = [
                    {"username": p.get("username"), "name": p.get("name")}
                    for p in (config.get("participants") or [])
                ] or [{"username": "organizer", "name": "Organizer"}]
            return 200, json.dumps({"participants": participants})
        if url.endswith("/api/config/deployment-identity"):
            # #review 2026-10-03 [P2], round 2 (updated #review 2026-10-06
            # [N1]): mirrors the real server/server.js route this
            # verification check now also probes, reading the same deployed
            # config's meta the way the roster branch above reads its
            # participants. The real route now serves an opaque
            # deploymentNonce rather than raw dates; this fake does too.
            config = self.deployed[-1]["config"] if self.deployed else {}
            meta = config.get("meta") or {}
            return 200, json.dumps({"deploymentNonce": meta.get("deploymentNonce")})
        return 404, "not found"


# ── Fixture helpers ───────────────────────────────────────────────────────────

def rnd(n: int = 16) -> str:
    return secrets.token_hex(n)


def sha256(s: str) -> str:
    return "sha256:" + hashlib.sha256(s.encode()).hexdigest()


JAPAN_INTAKE = {
    "trip_type": {"kind": "choice", "option_id": "family", "schema_version": 1, "other_text": None},
    "destination": {"kind": "text", "schema_version": 1, "text": "Japan"},
    "group_size": {"kind": "choice", "option_id": "2", "schema_version": 1, "other_text": None},
    "trip_duration": {"kind": "choice", "option_id": "two_weeks", "schema_version": 1, "other_text": None},
}


def setup_fixture(
    conn: psycopg.Connection, slug: str | None = None, intake: dict | None = None,
    first_provision: bool | None = None, desired_extra: dict | None = None,
) -> dict:
    """Create a trip with an approved provision job ready to claim.

    *slug* defaults to a non-draft `prov-test-*` value, so slug promotion stays
    out of the way unless a test explicitly seeds a `draft-` placeholder.
    *intake* defaults to JAPAN_INTAKE (no assistant/travelers questions —
    exercises the "no companion profile" path); pass a richer dict (see
    ChatIdRecipientTests/CompanionProfileTests) to exercise the companion path.
    """
    tag = rnd(6)

    user_id = f"user_{rnd()}"
    trip_id = f"trip_{rnd()}"
    release_id = f"rls_{rnd()}"
    intake_id = f"intk_{rnd()}"
    plan_id = f"plan_{rnd()}"
    job_id = f"job_{rnd()}"
    appr_id = f"appr_{rnd()}"
    corr_id = f"corr_{rnd(8)}"

    intake_data = json.dumps(intake if intake is not None else JAPAN_INTAKE)
    intake_digest = sha256(intake_data)
    desired: dict[str, Any] = {
        "release_id": release_id,
        "intake_version_id": intake_id,
        "intake_digest": intake_digest,
        "resource_intent": [{"logical_type": "trip_runtime", "isolation_tier": "shared_test"}],
    }
    if first_provision is not None:
        desired["first_provision"] = first_provision
    if desired_extra:
        desired.update(desired_extra)
    plan_desired = json.dumps(desired)
    plan_digest = sha256(plan_desired)
    token_digest = sha256(f"raw-token-{tag}")

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO control_plane.users(id, status, display_name) VALUES (%s, 'active', 'Owner')",
                (user_id,),
            )
            cur.execute(
                "INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES (%s, %s, 'provisioning_approved')",
                (trip_id, slug or f"prov-test-{tag}"),
            )
            cur.execute(
                "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES (%s, %s, %s, 'owner', 'active')",
                (f"memb_{rnd()}", trip_id, user_id),
            )
            cur.execute(
                # Direct insert (not via promoteRelease), so it must carry the
                # promotion bookkeeping migration 0027's
                # releases_available_requires_promotion demands of any
                # 'available' row — same as migration 0016's seed and the
                # planner.test.ts fixture.
                """INSERT INTO control_plane.releases(id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status, promoted_to_available_at, promoted_by)
                   VALUES (%s, %s, %s, 1, 1, 1, 'available', now(), 'test:fixture')""",
                (release_id, rnd(20), sha256(f"artifact-{tag}")),
            )
            # artifact_ref is a back-reference to the session, but for the
            # provisioner test we populate data directly so the ref isn't used.
            cur.execute(
                """INSERT INTO control_plane.intake_versions(id, trip_id, version, artifact_ref, digest, confirmed_at, schema_version, data)
                   VALUES (%s, %s, 1, %s, %s, now(), 1, %s::jsonb)""",
                (intake_id, trip_id, f"intake:sessions:sess_{tag}:v1", intake_digest, intake_data),
            )
            cur.execute(
                """INSERT INTO control_plane.plans(id, trip_id, release_id, kind, digest, status, desired, updated_at)
                   VALUES (%s, %s, %s, 'provision', %s, 'approved', %s::jsonb, now())""",
                (plan_id, trip_id, release_id, plan_digest, plan_desired),
            )
            cur.execute(
                """INSERT INTO control_plane.jobs(id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state, max_attempts)
                   VALUES (%s, %s, %s, 'provision', %s, %s, 'queued', 3)""",
                (job_id, trip_id, plan_id, f"prov-{tag}", corr_id),
            )
            cur.execute(
                """INSERT INTO control_plane.plan_approvals(id, plan_id, plan_digest, token_digest, issued_by, expires_at)
                   VALUES (%s, %s, %s, %s, 'test:organizer', now() + interval '1 hour')""",
                (appr_id, plan_id, plan_digest, token_digest),
            )

    return {
        "user_id": user_id, "trip_id": trip_id, "release_id": release_id,
        "intake_id": intake_id, "plan_id": plan_id, "job_id": job_id, "appr_id": appr_id,
    }


def teardown_fixture(conn: psycopg.Connection, fix: dict) -> None:
    # Assertions use the shared connection and may leave a read transaction
    # open. Roll it back before starting cleanup so the worker's separate
    # connection can see the next fixture.
    conn.rollback()
    trip_id = fix["trip_id"]
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("DELETE FROM control_plane.notification_outbox WHERE trip_id = %s", (trip_id,))
            cur.execute("DELETE FROM control_plane.plan_approvals WHERE plan_id IN (SELECT id FROM control_plane.plans WHERE trip_id = %s)", (trip_id,))
            cur.execute("DELETE FROM control_plane.job_steps WHERE job_id IN (SELECT id FROM control_plane.jobs WHERE trip_id = %s)", (trip_id,))
            cur.execute("DELETE FROM control_plane.jobs WHERE trip_id = %s", (trip_id,))
            cur.execute("DELETE FROM control_plane.plans WHERE trip_id = %s", (trip_id,))
            cur.execute("DELETE FROM control_plane.intake_versions WHERE trip_id = %s", (trip_id,))
            cur.execute("DELETE FROM control_plane.runtime_routes WHERE trip_id = %s", (trip_id,))
            cur.execute("DELETE FROM control_plane.trip_memberships WHERE trip_id = %s", (trip_id,))
            # The verification aggregator (Sprint 6) now writes one row per
            # check on every happy-path run_once(), which FK-references trips —
            # so every fixture that ever reached _complete leaves rows here.
            cur.execute("DELETE FROM control_plane.verification_evidence WHERE trip_id = %s", (trip_id,))
            cur.execute("DELETE FROM control_plane.trips WHERE id = %s", (trip_id,))
            cur.execute("DELETE FROM control_plane.releases WHERE id = %s", (fix["release_id"],))
            cur.execute("DELETE FROM control_plane.users WHERE id = %s", (fix["user_id"],))


# ── Tests ─────────────────────────────────────────────────────────────────────

def run_test_migrations() -> None:
    from pathlib import Path
    conn = psycopg.connect(DB_URL, autocommit=True)
    migrations_dir = Path(__file__).parent.parent.parent / "db" / "migrations"
    conn.autocommit = False
    conn.execute("CREATE TABLE IF NOT EXISTS public.control_plane_schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
    conn.commit()
    for sql_file in sorted(migrations_dir.glob("*.sql")):
        version = sql_file.name
        row = conn.execute("SELECT 1 FROM public.control_plane_schema_migrations WHERE version = %s", (version,)).fetchone()
        if row:
            continue
        conn.execute(sql_file.read_text(encoding="utf-8"))
        conn.execute("INSERT INTO public.control_plane_schema_migrations(version) VALUES (%s)", (version,))
        conn.commit()
    conn.close()


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ProvisionerHappyPathTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn)
        self.fake_deploy = FakeDeployAdapter()
        self.worker = ProvisionerWorker(
            db_url=DB_URL,
            deploy=self.fake_deploy,
            worker_id="test-provisioner",
        )

    def tearDown(self) -> None:
        teardown_fixture(self.conn, self.fix)

    def test_happy_path_returns_true(self) -> None:
        self.assertTrue(self.worker.run_once())

    def test_happy_path_marks_job_succeeded(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT state FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(row["state"], "succeeded")

    def test_happy_path_records_private_url_in_result(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT result FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        result = row["result"]
        self.assertIn("private_url", result)
        self.assertIn("prov-test-", result["private_url"])

    def test_happy_path_sets_trip_to_ready_private(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT lifecycle_state FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["lifecycle_state"], "ready_private")

    def test_happy_path_registers_a_ready_runtime_route(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT route_ref, state FROM control_plane.runtime_routes WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertRegex(row["route_ref"], r"^route_[A-Za-z0-9]{8,64}$")
        self.assertEqual(row["state"], "ready")

    def test_happy_path_consumes_approval(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT used_at FROM control_plane.plan_approvals WHERE id = %s",
            (self.fix["appr_id"],),
        ).fetchone()
        self.assertIsNotNone(row["used_at"])

    def test_happy_path_enqueues_organizer_notification(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT kind, recipient, payload FROM control_plane.notification_outbox WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["kind"], "provisioning_complete")
        # setup_fixture's owner has no telegram identity on file — recipient
        # is NULL, not the old literal 'organizer' string, which was never a
        # deliverable address. See ChatIdRecipientTests for the found case.
        self.assertIsNone(row["recipient"])
        self.assertIn("private_url", row["payload"])

    def test_happy_path_retires_the_plan_as_executed(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT status FROM control_plane.plans WHERE id = %s",
            (self.fix["plan_id"],),
        ).fetchone()
        # Terminal success must also clear plans_trip_active_idx, otherwise a
        # later correction cannot produce a replacement plan for the trip.
        self.assertEqual(row["status"], "executed")

    def test_happy_path_stores_the_deployed_plan_for_the_review_pass(self) -> None:
        # The post-deploy plan review (control-plane/api/src/plan-review.ts)
        # runs on its own loop, long after this job, and needs the config that
        # was actually deployed. This function is the only place it exists.
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT plan_snapshot, plan_snapshot_at FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row["plan_snapshot_at"])
        self.assertEqual(
            row["plan_snapshot"]["meta"]["title"],
            self.fake_deploy.deployed[0]["config"]["meta"]["title"],
        )

    def test_a_worker_newer_than_the_schema_still_finishes_the_deploy(self) -> None:
        # The exact failure this guard is for: a worker that knows about
        # plan_snapshot talking to a database that has not run migration 0050.
        # The snapshot is lost, which costs a review; the job must still be
        # marked succeeded, which is only true because the write happens
        # outside the transaction that succeeds it.
        self.conn.execute("ALTER TABLE control_plane.trips DROP COLUMN plan_snapshot")
        self.conn.commit()
        try:
            self.worker.run_once()
            row = self.conn.execute(
                "SELECT state FROM control_plane.jobs WHERE id = %s", (self.fix["job_id"],),
            ).fetchone()
            self.assertEqual("succeeded", row["state"])
        finally:
            self.conn.execute("ALTER TABLE control_plane.trips ADD COLUMN plan_snapshot jsonb")
            self.conn.commit()

    def test_happy_path_records_the_release_the_trip_now_runs(self) -> None:
        # #568: nothing said which version a trip runs. A successful provision
        # is the first place that is known, so the record is true from day one.
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT current_release_id, previous_release_id FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(self.fix["release_id"], row["current_release_id"])
        self.assertIsNone(row["previous_release_id"])

    def test_a_reprovision_onto_another_release_keeps_the_old_one_as_the_way_back(self) -> None:
        other = f"rls_{rnd()}"
        self.conn.execute(
            """INSERT INTO control_plane.releases(id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status, promoted_to_available_at, promoted_by)
               VALUES (%s, %s, %s, 1, 1, 1, 'available', now(), 'test:fixture')""",
            (other, rnd(20), sha256(f"artifact-{other}")),
        )
        self.conn.commit()
        try:
            self.worker.run_once()
            # The same trip, planned again against a different release.
            plan_id, job_id = f"plan_{rnd()}", f"job_{rnd()}"
            self.conn.execute(
                """INSERT INTO control_plane.plans(id, trip_id, release_id, kind, digest, status, desired, updated_at)
                   SELECT %s, trip_id, %s, 'provision', %s, 'approved', desired, now()
                     FROM control_plane.plans WHERE id = %s""",
                (plan_id, other, sha256(plan_id), self.fix["plan_id"]),
            )
            self.conn.execute(
                """INSERT INTO control_plane.jobs(id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state, max_attempts)
                   VALUES (%s, %s, %s, 'provision', %s, %s, 'queued', 3)""",
                (job_id, self.fix["trip_id"], plan_id, f"prov-{rnd(6)}", f"corr_{rnd(8)}"),
            )
            self.conn.execute(
                """INSERT INTO control_plane.plan_approvals(id, plan_id, plan_digest, token_digest, issued_by, expires_at)
                   VALUES (%s, %s, %s, %s, 'test:organizer', now() + interval '1 hour')""",
                (f"appr_{rnd()}", plan_id, sha256(plan_id), sha256(f"tok-{plan_id}")),
            )
            self.conn.commit()
            self.assertTrue(self.worker.run_once())
            row = self.conn.execute(
                "SELECT current_release_id, previous_release_id FROM control_plane.trips WHERE id = %s",
                (self.fix["trip_id"],),
            ).fetchone()
            self.assertEqual(other, row["current_release_id"])
            self.assertEqual(self.fix["release_id"], row["previous_release_id"])
        finally:
            self.conn.rollback()
            self.conn.execute("UPDATE control_plane.trips SET current_release_id = NULL, previous_release_id = NULL WHERE id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.plan_approvals WHERE plan_id IN (SELECT id FROM control_plane.plans WHERE trip_id = %s)", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.job_steps WHERE job_id IN (SELECT id FROM control_plane.jobs WHERE trip_id = %s)", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.jobs WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.plans WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.releases WHERE id = %s", (other,))
            self.conn.commit()

    def test_a_worker_newer_than_the_schema_still_finishes_the_deploy_and_says_the_record_was_lost(self) -> None:
        # The same posture as the plan snapshot: the record is written outside
        # the transaction that succeeds the job, so a database that has not
        # run 20261114130000 costs the record, not the deploy — and the loss
        # is logged, because a record that silently does not land is the
        # failure this column exists to end.
        self.conn.execute("ALTER TABLE control_plane.trips DROP COLUMN current_release_id")
        self.conn.commit()
        try:
            with self.assertLogs("control_plane_worker.provisioner", level="WARNING") as logs:
                self.assertTrue(self.worker.run_once())
            row = self.conn.execute(
                "SELECT state FROM control_plane.jobs WHERE id = %s", (self.fix["job_id"],),
            ).fetchone()
            self.assertEqual("succeeded", row["state"])
            self.assertTrue(
                any("provisioner.release_record_failed" in line for line in logs.output),
                logs.output,
            )
        finally:
            self.conn.rollback()
            self.conn.execute(
                "ALTER TABLE control_plane.trips ADD COLUMN current_release_id text REFERENCES control_plane.releases(id)"
            )
            self.conn.commit()

    def test_happy_path_calls_deploy_adapter_with_slug_and_config(self) -> None:
        self.worker.run_once()
        self.assertEqual(len(self.fake_deploy.deployed), 1)
        deployed = self.fake_deploy.deployed[0]
        self.assertIn("prov-test-", deployed["slug"])
        self.assertEqual(self.fix["trip_id"], deployed["trip_id"])
        config = deployed["config"]
        self.assertIn("meta", config)
        # Year is derived from the (real) departure date, so check the parts
        # that don't move rather than a full string that would go stale.
        self.assertIn("Japan", config["meta"]["title"])
        self.assertIn("Family", config["meta"]["title"])

    def test_first_provision_from_plan_desired_reaches_the_deploy_adapter(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.plans SET desired = jsonb_set(desired, '{first_provision}', 'true') WHERE id = %s",
            (self.fix["plan_id"],),
        )
        self.conn.commit()
        self.worker.run_once()
        self.assertTrue(self.fake_deploy.deployed[0]["first_provision"])

    def test_first_provision_defaults_false_when_desired_omits_it(self) -> None:
        # The default fixture writes no first_provision key.
        self.worker.run_once()
        self.assertFalse(self.fake_deploy.deployed[0]["first_provision"])

    def test_deploy_always_gets_an_empty_trivia_sidecar(self) -> None:
        # Control-plane trips ship without trivia (documented descope in the
        # sprint plan); writing an empty file stops the trip server logging a
        # missing-file error on every boot.
        self.worker.run_once()
        sidecars = self.fake_deploy.deployed[0]["sidecars"]
        self.assertEqual([], sidecars["trivia_questions.json"])
        identity = sidecars["control-plane.identity.json"]
        self.assertEqual(self.fix["trip_id"], identity["tripId"])
        self.assertIsNone(identity["owner"], "an unresolved organizer must not be guessed")

    def _identity_sidecar_with(self, **worker_kwargs: Any) -> dict[str, Any]:
        worker = ProvisionerWorker(db_url=DB_URL, deploy=self.fake_deploy, worker_id="test-provisioner", **worker_kwargs)
        worker.run_once()
        return self.fake_deploy.deployed[-1]["sidecars"]["control-plane.identity.json"]

    def test_identity_sidecar_tells_the_trip_where_its_dashboard_lives(self) -> None:
        # So an organizer who opens the trip on its own hostname still has a way back.
        identity = self._identity_sidecar_with(portal_origin="https://portal.example.test/")
        self.assertEqual("https://portal.example.test", identity["portalOrigin"], "a plain origin, slash dropped")
        self.assertEqual(self.fix["trip_id"], identity["tripId"])
        # Never in the public trip config, which the site serves.
        self.assertNotIn("portal.example.test", json.dumps(self.fake_deploy.deployed[-1]["config"]))

    def test_identity_sidecar_has_no_portal_origin_when_unset_and_the_worker_says_so(self) -> None:
        with self.assertLogs("control_plane_worker.provisioner", level="INFO") as logs:
            identity = self._identity_sidecar_with(portal_origin="")
        self.assertNotIn("portalOrigin", identity)
        self.assertTrue(any("provisioner.portal_origin_unset" in line for line in logs.output))

    def test_a_malformed_portal_origin_is_dropped_loudly_not_written(self) -> None:
        for bad in ("javascript:alert(1)", "http://portal.example.test", "https://u:p@portal.example.test", "https://portal.example.test/x",
                    "https://evil.example\\portal.example.test", "https://portal.example.test."):
            with self.subTest(bad=bad):
                with self.assertLogs("control_plane_worker.provisioner", level="WARNING") as logs:
                    identity = self._identity_sidecar_with(portal_origin=bad)
                self.assertNotIn("portalOrigin", identity)
                self.assertTrue(any("provisioner.portal_origin_invalid" in line for line in logs.output))
                self.assertFalse(any(bad in line for line in logs.output), "the value itself is not echoed")

    def test_portal_origin_defaults_from_the_environment_variable_the_compose_files_pass(self) -> None:
        previous = os.environ.get("CONTROL_PLANE_PORTAL_ORIGIN")
        os.environ["CONTROL_PLANE_PORTAL_ORIGIN"] = "https://portal.example.test"
        try:
            identity = self._identity_sidecar_with()
        finally:
            if previous is None:
                del os.environ["CONTROL_PLANE_PORTAL_ORIGIN"]
            else:
                os.environ["CONTROL_PLANE_PORTAL_ORIGIN"] = previous
        self.assertEqual("https://portal.example.test", identity["portalOrigin"])

    def test_owner_identity_is_bound_to_the_resolved_local_organizer(self) -> None:
        teardown_fixture(self.conn, self.fix)
        self.fix = setup_fixture(self.conn, intake={
            **JAPAN_INTAKE,
            "travelers": {"kind": "structured", "schema_version": 2,
                          "data": [{"name": "Alice", "name_en": "Alice", "age": 35}]},
            "organizer_identity": {"kind": "text", "schema_version": 1, "text": "Alice"},
        })
        self.worker.run_once()
        deployed = self.fake_deploy.deployed[0]
        identity = deployed["sidecars"]["control-plane.identity.json"]
        self.assertEqual(self.fix["user_id"], identity["owner"]["userId"])
        self.assertIn(identity["owner"]["username"], deployed["config"]["agent"]["organizers"])
        self.assertNotIn("control_plane_user_id", json.dumps(deployed["config"]))

    def test_bookings_sidecar_is_derived_from_phases_and_anchors(self) -> None:
        teardown_fixture(self.conn, self.fix)
        self.fix = setup_fixture(self.conn, intake={
            **JAPAN_INTAKE,
            "phases": {"kind": "structured", "schema_version": 2, "data": [
                {"name": "Tokyo", "start": "2026-09-19", "end": "2026-09-23",
                 "accommodation": {"name": "OMO3 Asakusa"}},
            ]},
            "travel_anchors": {"kind": "structured", "schema_version": 2, "data": [
                {"type": "activity", "detail": "Tokyo Skytree — 20 Sep 2026 10:00"},
            ]},
        })
        self.worker.run_once()
        bookings = self.fake_deploy.deployed[0]["sidecars"]["bookings.json"]
        kinds = sorted(b["type"] for b in bookings)
        self.assertEqual(["attraction", "hotel"], kinds)
        self.assertTrue(all(b["seed_key"] for b in bookings))

    def test_no_bookings_means_no_bookings_sidecar(self) -> None:
        # Default fixture intake has no phases and no anchors.
        self.worker.run_once()
        self.assertNotIn("bookings.json", self.fake_deploy.deployed[0]["sidecars"])
        self.assertEqual([], self.fake_deploy.deployed[0]["documents"])
        self.assertNotIn("documents.json", self.fake_deploy.deployed[0]["sidecars"])

    def _seed_voucher(self, store: str, *, storage_trip: str | None = None) -> tuple[str, str]:
        """A stored voucher for the fixture trip, and the manifest that names it."""
        trip_id = self.fix["trip_id"]
        content = b"%PDF-1.4 Gracery voucher"
        hexdigest = hashlib.sha256(content).hexdigest()
        document_id = f"doc_{rnd()}"
        key_trip = storage_trip or trip_id
        os.makedirs(os.path.join(store, key_trip), exist_ok=True)
        with open(os.path.join(store, key_trip, f"{hexdigest}.pdf"), "wb") as fh:
            fh.write(content)
        manifest = {
            "documents": [{
                "documentId": document_id, "digest": f"sha256:{hexdigest}", "filename": "Gracery voucher.pdf",
                "byteSize": len(content), "mime": "application/pdf", "stored": True,
            }],
            "sources": [{
                "questionId": "phases", "index": 0, "documentId": document_id,
                "disposition": "filled", "paths": ["accommodation"],
            }],
        }
        with self.conn.transaction():
            with self.conn.cursor() as cur:
                cur.execute(
                    """INSERT INTO control_plane.trip_documents
                         (id, trip_id, content_digest, byte_size, mime, storage_key, ingest_state, stored_at)
                       VALUES (%s, %s, %s, %s, 'application/pdf', %s, 'stored', now())""",
                    (document_id, trip_id, f"sha256:{hexdigest}", len(content), f"{key_trip}/{hexdigest}.pdf"),
                )
                cur.execute(
                    "UPDATE control_plane.intake_versions SET source_document = %s::jsonb WHERE id = %s",
                    (json.dumps(manifest), self.fix["intake_id"]),
                )
        return document_id, f"{hexdigest}.pdf"

    def _with_a_stay(self) -> None:
        teardown_fixture(self.conn, self.fix)
        self.fix = setup_fixture(self.conn, intake={
            **JAPAN_INTAKE,
            "phases": {"kind": "structured", "schema_version": 3, "data": [
                {"name": "Tokyo", "start": "2026-09-19", "end": "2026-09-23",
                 "accommodation": {"name": "Hotel Gracery Shinjuku", "confirmation": "GR-4471"}},
            ]},
        })

    def test_source_documents_are_published_and_linked_to_what_they_support(self) -> None:
        import tempfile
        self._with_a_stay()
        with tempfile.TemporaryDirectory() as store:
            _, file_name = self._seed_voucher(store)
            worker = ProvisionerWorker(
                db_url=DB_URL, deploy=self.fake_deploy, worker_id="test-provisioner", document_store_dir=store,
            )
            worker.run_once()

        deployed = self.fake_deploy.deployed[0]
        self.assertEqual([file_name], [doc.file_name for doc in deployed["documents"]])
        tokyo = next(p for p in deployed["config"]["phases"] if p["id"] == "tokyo")
        self.assertEqual(file_name, tokyo["accommodation"]["pdf"], "the hotel card opens its voucher")
        hotel = next(b for b in deployed["sidecars"]["bookings.json"] if b["type"] == "hotel")
        self.assertEqual(file_name, hotel["conf_file"])
        sidecar = deployed["sidecars"]["documents.json"]
        self.assertEqual("Gracery voucher.pdf", sidecar[0]["filename"])
        self.assertIn({"kind": "booking", "seed_key": "hotel_tokyo"}, sidecar[0]["links"])
        self.assertIn({"kind": "phase", "id": "tokyo"}, sidecar[0]["links"])

    def test_a_storage_key_naming_another_trip_is_never_published(self) -> None:
        import tempfile
        self._with_a_stay()
        with tempfile.TemporaryDirectory() as store:
            # The row is this trip's, but its key points into another trip's
            # directory — a corrupt or tampered row. It must not be followed.
            self._seed_voucher(store, storage_trip=f"trip_{rnd()}")
            worker = ProvisionerWorker(
                db_url=DB_URL, deploy=self.fake_deploy, worker_id="test-provisioner", document_store_dir=store,
            )
            worker.run_once()

        deployed = self.fake_deploy.deployed[0]
        self.assertEqual([], deployed["documents"])
        self.assertNotIn("pdf", next(p for p in deployed["config"]["phases"] if p["id"] == "tokyo")["accommodation"])
        self.assertNotIn("documents.json", deployed["sidecars"])

    def test_enrich_hook_receives_the_config_and_destination(self) -> None:
        seen: dict[str, Any] = {}

        def fake_enrich(config: dict, destination: str) -> dict:
            seen["destination"] = destination
            return {**config, "travel_info": {"countries": {"Japan": {"flag": "🇯🇵"}}}}

        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=self.fake_deploy, worker_id="test-enrich",
            enrich=fake_enrich,
        )
        worker.run_once()
        self.assertEqual("Japan", seen["destination"])
        self.assertEqual(
            "🇯🇵",
            self.fake_deploy.deployed[0]["config"]["travel_info"]["countries"]["Japan"]["flag"],
        )

    def test_a_trip_that_ends_up_with_no_timezone_is_logged_with_its_trip_id(self) -> None:
        # Loud-gap contract of trip_timezone: a config with no usable zone runs
        # on UTC and looks complete, so the provision says so, naming the trip.
        def strip_zone(config: dict, destination: str) -> dict:
            config["meta"].pop("timezone", None)
            (config.get("agent") or {}).pop("timezone", None)
            return config

        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=self.fake_deploy, worker_id="test-tz-unresolved",
            enrich=strip_zone,
        )
        with self.assertLogs("control_plane_worker.trip_timezone", level="WARNING") as logs:
            worker.run_once()
        record = next(r for r in logs.records if r.getMessage() == "timezone.unresolved")
        self.assertEqual(str(self.fix["trip_id"]), record.trip_id)
        self.assertNotIn("timezone", self.fake_deploy.deployed[0]["config"]["meta"])

    def test_a_raising_enrich_hook_does_not_fail_the_job(self) -> None:
        def boom(config: dict, destination: str) -> dict:
            raise RuntimeError("enrichment exploded")

        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=self.fake_deploy, worker_id="test-enrich-boom",
            enrich=boom,
        )
        worker.run_once()
        row = self.conn.execute(
            "SELECT state FROM control_plane.jobs WHERE id = %s", (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual("succeeded", row["state"])

    def test_lease_heartbeat_renews_while_a_slow_job_runs(self) -> None:
        # A deploy that blocks long enough for several heartbeat intervals.
        import time as _time

        class SlowDeploy(FakeDeployAdapter):
            def deploy(self, *args: Any, **kwargs: Any) -> str:
                _time.sleep(0.5)
                return super().deploy(*args, **kwargs)

        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=SlowDeploy(), worker_id="hb-test",
        )
        worker.LEASE_SECONDS = 4
        worker.HEARTBEAT_INTERVAL_SECONDS = 0.15

        t0 = self.conn.execute("SELECT now() AS n").fetchone()["n"]
        worker.run_once()

        row = self.conn.execute(
            "SELECT state, last_heartbeat_at FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(row["state"], "succeeded")
        # _claim stamps last_heartbeat_at at ~t0; a beat during the 0.5s deploy
        # pushes it at least one interval past that.
        self.assertGreater(
            (row["last_heartbeat_at"] - t0).total_seconds(),
            worker.HEARTBEAT_INTERVAL_SECONDS,
        )

    def test_empty_queue_returns_false(self) -> None:
        # Consume the job first.
        self.worker.run_once()
        # Second call: queue is empty.
        result = self.worker.run_once()
        self.assertFalse(result)

    def test_no_claimable_job_when_approval_expired(self) -> None:
        # Expire the approval.
        self.conn.execute(
            "UPDATE control_plane.plan_approvals SET expires_at = now() - interval '1 second' WHERE id = %s",
            (self.fix["appr_id"],),
        )
        self.conn.commit()
        result = self.worker.run_once()
        self.assertFalse(result)
        # Job should still be queued.
        row = self.conn.execute(
            "SELECT state FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(row["state"], "queued")

    def test_no_claimable_job_when_trip_suspended(self) -> None:
        # Sprint 6 slice 2 admin dashboard (migration 20261003060350):
        # _claim() mirrors job-queue.ts's claimJob() in excluding a
        # suspended trip's jobs. Approval is untouched and valid — suspend is
        # what alone must stop the claim.
        self.conn.execute(
            "UPDATE control_plane.trips SET suspended_at = now(), suspended_reason = 'test pause' WHERE id = %s",
            (self.fix["trip_id"],),
        )
        self.conn.commit()
        result = self.worker.run_once()
        self.assertFalse(result)
        row = self.conn.execute(
            "SELECT state FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(row["state"], "queued")

        # Resuming (clearing both columns together, same pairing the
        # migration's CHECK enforces) makes the job claimable again.
        self.conn.execute(
            "UPDATE control_plane.trips SET suspended_at = NULL, suspended_reason = NULL WHERE id = %s",
            (self.fix["trip_id"],),
        )
        self.conn.commit()
        result = self.worker.run_once()
        self.assertTrue(result)

    def test_claim_cannot_win_a_race_against_a_suspend_still_mid_transaction(self) -> None:
        # The race the boundary review proved live (2026-10-03) against this
        # exact production path. Tested against _claim() directly (not
        # run_once(), which also WORKS a claimed job afterward — a later step
        # in that pipeline touches the trips row too, so once _claim() wins
        # the race it then genuinely blocks on holder's own lock for the rest
        # of the job, which is a real but separate behaviour from the race
        # this test is pinning).
        #
        # holder mirrors suspendTrip's TS equivalent's opening move exactly:
        # BEGIN, then the same `SELECT ... FOR UPDATE` on the trips row, held
        # open. Before the fix (_claim's own FOR UPDATE OF j, pa only), a
        # concurrent _claim() call claimed the job in ~0.05s with no regard
        # for that lock. After the fix (FOR UPDATE OF j, pa, t), it must skip
        # the row instead.
        holder = psycopg.connect(DB_URL, row_factory=dict_row)
        try:
            holder.execute(
                "SELECT suspended_at FROM control_plane.trips WHERE id = %s FOR UPDATE",
                (self.fix["trip_id"],),
            )

            with psycopg.connect(DB_URL, row_factory=dict_row) as claim_conn:
                claimed = self.worker._claim(claim_conn)
            self.assertIsNone(claimed, "a claim must not win while the trip row is locked by an in-flight suspend")

            row = self.conn.execute(
                "SELECT state FROM control_plane.jobs WHERE id = %s",
                (self.fix["job_id"],),
            ).fetchone()
            self.assertEqual(row["state"], "queued")
        finally:
            # Release the held lock without ever actually suspending the
            # trip — this test only needs to prove the lock window matters.
            holder.rollback()
            holder.close()

        # With the lock released and the trip never actually suspended, a
        # normal claim now succeeds — proving the fix doesn't over-block.
        result = self.worker.run_once()
        self.assertTrue(result)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ReleaseMaterializationTests(unittest.TestCase):
    """The provisioner must deploy the promoted release's source_revision, not
    whatever is in the worker's checkout (Sprint 4.7 review P1)."""

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fake_deploy = FakeDeployAdapter()
        self.materialize_calls: list[tuple[str, str | None]] = []
        self.made_dirs: list[str] = []

    def tearDown(self) -> None:
        teardown_fixture(self.conn, self.fix)

    def _fake_materialize(self, revision: str, digest: str | None) -> str:
        import tempfile
        self.materialize_calls.append((revision, digest))
        path = tempfile.mkdtemp(prefix="fake-release-")
        self.made_dirs.append(path)
        return path

    def _worker(self, **kw: Any) -> ProvisionerWorker:
        kw.setdefault("materialize", self._fake_materialize)
        return ProvisionerWorker(
            db_url=DB_URL, deploy=self.fake_deploy, worker_id="test-release-mat", **kw,
        )

    def test_verified_release_is_materialized_and_deployed_from_that_checkout(self) -> None:
        rev = "a" * 40
        self.fix = setup_fixture(self.conn, desired_extra={
            "release_verified": True,
            "release_source_revision": rev,
            "release_artifact_digest": sha256("tree"),
        })
        self._worker().run_once()

        self.assertEqual(self.materialize_calls, [(rev, sha256("tree"))])
        deployed = self.fake_deploy.deployed[0]
        self.assertEqual(deployed["source_dir"], self.made_dirs[0])
        # The checkout is a throwaway — cleaned up after the deploy returns.
        self.assertFalse(os.path.exists(self.made_dirs[0]))

    def test_unverified_dev_seed_release_deploys_repo_root_with_a_warning(self) -> None:
        self.fix = setup_fixture(self.conn, desired_extra={
            "release_source_revision": "b" * 40,  # present, but no release_verified
        })
        with self.assertLogs("control_plane_worker.provisioner", level="WARNING") as logs:
            self._worker().run_once()
        self.assertEqual(self.materialize_calls, [])
        self.assertIsNone(self.fake_deploy.deployed[0]["source_dir"])
        self.assertTrue(any("release_unverified" in line for line in logs.output))

    def test_a_materialize_failure_fails_the_job_and_never_deploys(self) -> None:
        self.fix = setup_fixture(self.conn, desired_extra={
            "release_verified": True,
            "release_source_revision": "c" * 40,
            "release_artifact_digest": sha256("expected"),
        })

        def boom(revision: str, digest: str | None) -> str:
            raise ReleaseSourceError("digest mismatch", "RELEASE_ARTIFACT_DIGEST_MISMATCH")

        # Exhaust retries so the failure is terminal, not re-queued.
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()

        self._worker(materialize=boom).run_once()

        self.assertEqual(len(self.fake_deploy.deployed), 0)
        row = self.conn.execute(
            "SELECT state, safe_error_code FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(row["state"], "failed")
        self.assertEqual(row["safe_error_code"], "RELEASE_ARTIFACT_DIGEST_MISMATCH")


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ChatIdRecipientTests(unittest.TestCase):
    """_complete/_fail must resolve the trip owner's real Telegram chat id
    (user_identities.provider_subject_id, migration 0017) into the outbox
    row's recipient — that's what makes the notification actually
    deliverable, unlike the old hardcoded 'organizer' role string."""

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn)
        self.identity_id = f"idnt_{rnd()}"
        self.chat_id = "700000" + rnd(3)

    def tearDown(self) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            # A4: a binding is opened whenever an organizer chat id is known,
            # companion or not, so these fixtures now leave one behind.
            self.conn.execute("DELETE FROM control_plane.trip_person_links WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.user_identities WHERE id = %s", (self.identity_id,))
        teardown_fixture(self.conn, self.fix)

    def _add_owner_telegram_identity(self) -> None:
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.user_identities
                     (id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at)
                   VALUES (%s, %s, 'telegram', %s, %s, now())""",
                (self.identity_id, self.fix["user_id"], sha256(self.chat_id), self.chat_id),
            )

    def test_complete_writes_the_owner_real_chat_id_as_recipient(self) -> None:
        self._add_owner_telegram_identity()
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-chatid")
        worker.run_once()
        row = self.conn.execute(
            "SELECT recipient FROM control_plane.notification_outbox WHERE trip_id = %s AND kind = 'provisioning_complete'",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["recipient"], self.chat_id)

    def test_fail_writes_the_owner_real_chat_id_as_recipient(self) -> None:
        self._add_owner_telegram_identity()
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(fail=True), worker_id="test-chatid")
        worker.run_once()
        row = self.conn.execute(
            "SELECT recipient FROM control_plane.notification_outbox WHERE trip_id = %s AND kind = 'provisioning_failed'",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["recipient"], self.chat_id)

    def test_complete_falls_back_to_the_interview_chat_id_hint_when_no_verified_identity(self) -> None:
        # No _add_owner_telegram_identity() call — the owner has no verified
        # Telegram identity on file (e.g. today's password-signup stopgap),
        # only migration 0022's best-effort hint captured at interview start.
        self.conn.execute(
            "UPDATE control_plane.trips SET notification_chat_id_hint = %s WHERE id = %s",
            (self.chat_id, self.fix["trip_id"]),
        )
        self.conn.commit()
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-chatid-hint")
        worker.run_once()
        row = self.conn.execute(
            "SELECT recipient FROM control_plane.notification_outbox WHERE trip_id = %s AND kind = 'provisioning_complete'",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["recipient"], self.chat_id)

    def test_complete_prefers_verified_identity_over_the_hint(self) -> None:
        self._add_owner_telegram_identity()
        self.conn.execute(
            "UPDATE control_plane.trips SET notification_chat_id_hint = %s WHERE id = %s",
            ("999999999", self.fix["trip_id"]),
        )
        self.conn.commit()
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-chatid-pref")
        worker.run_once()
        row = self.conn.execute(
            "SELECT recipient FROM control_plane.notification_outbox WHERE trip_id = %s AND kind = 'provisioning_complete'",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["recipient"], self.chat_id)


# Answers organizer_identity/bot_name/bot_gender/bot_tone/dietary — enough for
# transform_intake() to produce an `agent` block, so build_companion_handoff()
# doesn't return None.
COMPANION_INTAKE = {
    **JAPAN_INTAKE,
    "travelers": {"kind": "structured", "schema_version": 1, "data": [
        {"name": "Noa", "age": 34, "family": "Sagi"},
        {"name": "Eitan", "age": 36, "family": "Sagi"},
    ]},
    "organizer_identity": {"kind": "text", "schema_version": 1, "text": "Noa"},
    "bot_name": {"kind": "text", "schema_version": 1, "text": "Tal"},
    "bot_gender": {"kind": "choice", "option_id": "neutral", "schema_version": 1, "other_text": None},
    "bot_tone": {"kind": "choice", "option_id": "warm", "schema_version": 1, "other_text": None},
    "dietary": {"kind": "multi_choice", "schema_version": 1, "option_ids": ["vegetarian"]},
    "dietary_scope": {"kind": "structured", "schema_version": 1, "data": {"vegetarian": ["Noa"]}},
}


# The same intake, answered the way run 13's organizer actually answered it:
# a full name, given + family. COMPANION_INTAKE above says "Noa" — a bare first
# name, the one form that already resolved — so it could not have caught this.
FULL_NAME_ORGANIZER_INTAKE = {
    **COMPANION_INTAKE,
    "travelers": {"kind": "structured", "schema_version": 1, "data": [
        {"name": "רון", "name_en": "Ron", "age": 47, "family": "מרגולין", "family_en": "Margolin"},
        {"name": "יעל", "name_en": "Yael", "age": 21, "family": "מרגולין", "family_en": "Margolin"},
    ]},
    "organizer_identity": {"kind": "text", "schema_version": 1, "text": "רון מרגולין"},
    "dietary_scope": {"kind": "structured", "schema_version": 1, "data": {"vegetarian": ["יעל"]}},
}


class FakeCompanionProfileAdapter:
    def __init__(self) -> None:
        self.installed: list[dict] = []

    def install(self, handoff: dict) -> str | None:
        self.installed.append(handoff)
        return handoff["profile"]["name"]


class FakeMcpBridgeAdapter:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []

    def setup(self, slug: str, profile_name: str) -> bool:
        self.calls.append((slug, profile_name))
        return True


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class CompanionProfileTests(unittest.TestCase):
    """End-to-end: a confirmed intake with assistant answers produces a
    companion-profile install call and a telegram_chat_bindings row, using
    the organizer's real chat id from migration 0017 — same lookup Phase E's
    ChatIdRecipientTests already exercises for notification recipient."""

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn, intake=COMPANION_INTAKE)
        self.identity_id = f"idnt_{rnd()}"
        # DIGITS. A Telegram private chat id is a number, and both the schema
        # and the writer of trip_person_links refuse anything else — a group id
        # is not a person. The old fixture was hex, which no chat id ever is.
        self.chat_id = "8" + str(secrets.randbelow(10**9)).zfill(9)
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.user_identities
                     (id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at)
                   VALUES (%s, %s, 'telegram', %s, %s, now())""",
                (self.identity_id, self.fix["user_id"], sha256(self.chat_id), self.chat_id),
            )

    def tearDown(self) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute("DELETE FROM control_plane.trip_person_links WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.user_identities WHERE id = %s", (self.identity_id,))
        teardown_fixture(self.conn, self.fix)

    def test_companion_profile_installed_and_bound_to_the_organizer_chat_id(self) -> None:
        companion = FakeCompanionProfileAdapter()
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-companion",
            companion=companion,
        )
        worker.run_once()

        self.assertEqual(len(companion.installed), 1)
        handoff = companion.installed[0]
        self.assertEqual(handoff["organizer"]["display_name"], "Noa")
        self.assertEqual(handoff["assistant"]["name"], "Tal")

        row = self.conn.execute(
            "SELECT trip_id, hermes_profile FROM control_plane.telegram_chat_bindings WHERE chat_id = %s",
            (self.chat_id,),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["trip_id"], self.fix["trip_id"])
        self.assertEqual(row["hermes_profile"], handoff["profile"]["name"])

    def test_the_group_introduction_facts_are_kept_on_the_trip(self) -> None:
        """The GROUP arrival message is composed days later, out of this column.

        Every line of it is a fact — the assistant's name, the site, the shared
        login and who to use it as — and the dispatcher refuses to invent any of
        them: with no `assistant_name` stored it falls through to a bare "this
        group is connected to the trip" and pins nothing.

        So "the column is non-null" is not the property worth asserting. It held
        valid JSON all along. What it did not hold, until 2026-09-12, was
        anything the message is made of: the write was handed `notif_payload`
        (the site-ready line, `private_url` alone) where it meant `intro_facts`.
        Every trip provisioned since migration 0044 got an uncomposable
        introduction, and the first group to notice was a live family's.
        """
        deploy = FakeDeployAdapter()
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=deploy, worker_id="test-companion-intro",
            companion=FakeCompanionProfileAdapter(),
        )
        worker.run_once()

        intro = self.conn.execute(
            "SELECT companion_intro FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()["companion_intro"]

        self.assertEqual(intro["assistant_name"], "Tal")
        self.assertEqual(
            intro["private_url"], f"https://{deploy.deployed[0]['slug']}.test.example"
        )
        self.assertIn("trip_title", intro)
        self.assertIn("language", intro)
        # Who to log in AS — the seed password is shared, so the username is
        # the only thing telling two travellers apart.
        self.assertEqual(
            sorted(p["name"] for p in intro["login_usernames"]),
            ["Eitan", "Noa"],
        )

    def test_the_organizer_is_told_the_password_this_trips_site_was_built_with(self) -> None:
        """Per-trip login (2026-10-15, was one deployment-wide value).

        The password in the introduction is read back from the deploy adapter
        AFTER the site is up — the value the container's own .env holds — not
        taken from the worker's environment. Delivery is the existing private
        channel: `companion_ready`, addressed to the organizer's verified chat
        and nowhere else; `provisioning_complete` (the site-ready line) carries
        the URL only.
        """
        class PasswordedDeploy(FakeDeployAdapter):
            def site_login_password(self, slug: str) -> str | None:
                return f"pw-for-{slug}"

        deploy = PasswordedDeploy()
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=deploy, worker_id="test-site-password",
            companion=FakeCompanionProfileAdapter(),
        )
        worker.run_once()

        slug = deploy.deployed[0]["slug"]
        intro = self.conn.execute(
            "SELECT companion_intro FROM control_plane.trips WHERE id = %s", (self.fix["trip_id"],),
        ).fetchone()["companion_intro"]
        self.assertEqual(f"pw-for-{slug}", intro["login_password"])

        rows = self.conn.execute(
            "SELECT notification_type, recipient, payload FROM control_plane.notification_outbox "
            "WHERE trip_id = %s", (self.fix["trip_id"],),
        ).fetchall()
        by_type = {row["notification_type"]: row for row in rows}
        # The password rides only the organizer's private introduction.
        self.assertEqual(f"pw-for-{slug}", by_type["companion_ready"]["payload"]["login_password"])
        self.assertEqual(self.chat_id, by_type["companion_ready"]["recipient"])
        self.assertNotIn("login_password", by_type["provisioning_complete"]["payload"])
        for row in rows:
            if row["notification_type"].startswith("operator_"):
                self.assertNotIn(f"pw-for-{slug}", json.dumps(row["payload"]))

    def test_a_deploy_that_reports_no_password_leaves_the_line_out_not_invented(self) -> None:
        deploy = FakeDeployAdapter()  # no site_login_password at all
        ProvisionerWorker(
            db_url=DB_URL, deploy=deploy, worker_id="test-site-password-none",
            companion=FakeCompanionProfileAdapter(),
        ).run_once()
        intro = self.conn.execute(
            "SELECT companion_intro FROM control_plane.trips WHERE id = %s", (self.fix["trip_id"],),
        ).fetchone()["companion_intro"]
        self.assertIsNone(intro["login_password"])

    def test_the_worker_no_longer_accepts_a_deployment_wide_seed_password(self) -> None:
        with self.assertRaises(TypeError):
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), seed_password="shared",  # type: ignore[call-arg]
            )

    def test_provisioning_logs_no_site_password(self) -> None:
        import logging

        seen: list[str] = []

        class Capture(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                seen.append(record.getMessage() + " " + repr(record.__dict__))

        class PasswordedDeploy(FakeDeployAdapter):
            def site_login_password(self, slug: str) -> str | None:
                return "canary-site-pass-1234"

        root = logging.getLogger()
        handler, previous = Capture(logging.DEBUG), root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        try:
            ProvisionerWorker(
                db_url=DB_URL, deploy=PasswordedDeploy(), worker_id="test-site-password-log",
                companion=FakeCompanionProfileAdapter(),
            ).run_once()
        finally:
            root.removeHandler(handler)
            root.setLevel(previous)
        self.assertTrue(seen, "the capture saw nothing - the test is vacuous")
        self.assertEqual([], [line for line in seen if "canary-site-pass" in line])

    def test_the_organizer_is_recorded_as_a_person_not_only_as_a_route(self) -> None:
        """The chat binding says WHERE a message routes. This says WHO sent it.

        Both facts exist in the same transaction — `_resolve_organizers` has
        already turned the organizer_identity answer into a participant, and the
        chat about to be bound is that organizer's own interview chat — and
        until 2026-09-12 only the first was written. A companion could route a
        message perfectly and still have nothing to call the person who sent it,
        which is fine in a DM (the only private chat bound is the organizer's)
        and useless in a family group, where every sender is anonymous.
        """
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-person-link",
            companion=FakeCompanionProfileAdapter(),
        )
        worker.run_once()

        row = self.conn.execute(
            "SELECT telegram_user_id, participant_username, display_name, role, verified_via "
            "FROM control_plane.trip_person_links WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row, "the organizer's chat was bound but nobody was recorded as owning it")
        self.assertEqual(row["telegram_user_id"], self.chat_id)
        # COMPANION_INTAKE's organizer_identity is "Noa", which _resolve_organizers
        # matches to the traveller of that name — the same resolution that writes
        # agent.organizers, now reaching the router as well.
        self.assertEqual(row["participant_username"], "noa")
        self.assertEqual(row["display_name"], "Noa")
        self.assertEqual((row["role"], row["verified_via"]), ("organizer", "interview_chat"))

    def test_a_group_chat_id_is_never_recorded_as_a_person(self) -> None:
        """A group id is not a person — the one mistake this table must refuse.

        Nothing calls it that way today, which is precisely when a guard is
        worth having: the next writer is a family member binding themselves,
        and "whoever spoke in the group" is the shape that would be reached for.
        """
        from control_plane_worker.provisioner import link_organizer_person

        self.conn.rollback()
        self.assertFalse(
            link_organizer_person(self.conn, self.fix["trip_id"], "-1002000777", "noa", "Noa")
        )
        row = self.conn.execute(
            "SELECT 1 FROM control_plane.trip_person_links WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNone(row)

    def test_no_binding_written_when_the_companion_adapter_declines(self) -> None:
        class DecliningAdapter:
            def install(self, handoff: dict) -> str | None:
                return None

        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-companion-decline",
            companion=DecliningAdapter(),
        )
        worker.run_once()
        # A4 inverted this assertion deliberately. It used to demand NO
        # binding when the companion declined — the coupling that, on
        # 2026-09-06, let one failed component take routing down with it. The
        # binding is now opened with a NULL profile: the chat belongs to this
        # trip either way, and the companion can be retried without first
        # reconstructing routing.
        row = self.conn.execute(
            "SELECT hermes_profile FROM control_plane.telegram_chat_bindings "
            "WHERE trip_id = %s AND closed_at IS NULL",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row, "routing should not wait on the assistant")
        self.assertIsNone(row["hermes_profile"], "bound, but with no assistant behind it")
        # And the binding must NOT be mistaken for health.
        state = self.conn.execute(
            "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(
            (state["reachability"], state["unreachable_reason"]),
            ("unreachable", "COMPANION_TEMPLATES_ABSENT"),
        )

    def test_default_null_adapter_binds_the_chat_but_claims_no_health(self) -> None:
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-companion-default")
        result = worker.run_once()
        self.assertTrue(result)
        row = self.conn.execute(
            "SELECT hermes_profile FROM control_plane.telegram_chat_bindings "
            "WHERE trip_id = %s AND closed_at IS NULL",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertIsNone(row["hermes_profile"])
        state = self.conn.execute(
            "SELECT reachability FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(state["reachability"], "unreachable")

    def test_mcp_bridge_is_called_with_the_slug_and_installed_profile_name(self) -> None:
        companion = FakeCompanionProfileAdapter()
        bridge = FakeMcpBridgeAdapter()
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-bridge",
            companion=companion, mcp_bridge=bridge,
        )
        worker.run_once()

        self.assertEqual(len(bridge.calls), 1)
        slug, profile_name = bridge.calls[0]
        trip_row = self.conn.execute(
            "SELECT slug FROM control_plane.trips WHERE id = %s", (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(slug, trip_row["slug"])
        self.assertEqual(profile_name, companion.installed[0]["profile"]["name"])
        # The binding still gets written even though a real bridge run
        # happened — bridge success/failure must not gate it either way.
        row = self.conn.execute(
            "SELECT 1 FROM control_plane.telegram_chat_bindings WHERE chat_id = %s",
            (self.chat_id,),
        ).fetchone()
        self.assertIsNotNone(row)

    def test_the_bridge_log_line_names_the_checkout_that_built_it_in_the_message(self) -> None:
        """#127/#201: the worker's LOG_FORMAT drops `extra=`, so `built_from`
        has to be in the rendered message or nothing shows which checkout built
        a companion."""
        class StampedBridge(FakeMcpBridgeAdapter):
            built_from = "checkout-under-test"
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-bridge-log",
            companion=FakeCompanionProfileAdapter(), mcp_bridge=StampedBridge(),
        )
        with self.assertLogs("control_plane_worker.provisioner", level="INFO") as logs:
            worker.run_once()
        wired = [r.getMessage() for r in logs.records if "mcp_bridge_wired" in r.getMessage()]
        self.assertEqual(1, len(wired), [r.getMessage() for r in logs.records])
        self.assertIn("built_from=checkout-under-test", wired[0])

    def test_the_bridge_is_re_run_after_every_deploy_never_before_it(self) -> None:
        """Issue #119, design (d): no stored copy of the trip's agent key. The
        bridge re-reads the container's CURRENT key each time its setup runs,
        so what keeps it fresh is ORDER: a deploy (which may bootstrap, and
        so mint a key) is always followed by exactly one bridge setup, in the
        same run, and never preceded by one that would then go stale."""
        events: list[str] = []

        class OrderedDeploy(FakeDeployAdapter):
            def deploy(self, slug, config, **kw):
                events.append("deploy")
                return super().deploy(slug, config, **kw)

        class OrderedBridge(FakeMcpBridgeAdapter):
            def setup(self, slug, profile_name):
                events.append("bridge")
                return super().setup(slug, profile_name)

        bridge = OrderedBridge()
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=OrderedDeploy(), worker_id="test-bridge-order",
            companion=FakeCompanionProfileAdapter(), mcp_bridge=bridge,
        )
        self.assertTrue(worker.run_once())
        self.assertEqual(events, ["deploy", "bridge"])
        self.assertEqual(len(bridge.calls), 1)

    def test_no_bridge_run_when_the_deploy_did_not_complete(self) -> None:
        bridge = FakeMcpBridgeAdapter()
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(fail=True), worker_id="test-bridge-nodeploy",
            companion=FakeCompanionProfileAdapter(), mcp_bridge=bridge,
        )
        worker.run_once()
        self.assertEqual(bridge.calls, [])

    def test_a_bridge_failure_is_not_logged_with_a_key(self) -> None:
        key = "ab" * 32

        class LeakyBridge:
            def setup(self, slug, profile_name):
                # What the adapter raises is the bridge's own stderr tail; the
                # worker must record a reason, not repeat detail.
                raise RuntimeError("trip-mcp bridge over ssh exited 1: boom")

        with self.assertLogs("control_plane_worker.provisioner", level="WARNING") as cm:
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-bridge-nokey",
                companion=FakeCompanionProfileAdapter(), mcp_bridge=LeakyBridge(),
            ).run_once()
        self.assertNotIn(key, "\n".join(cm.output))
        state = self.conn.execute(
            "SELECT unreachable_reason FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(state["unreachable_reason"], "TRIP_MCP_BRIDGE_FAILED")

    def test_a_failing_bridge_does_not_block_the_chat_binding_or_the_job(self) -> None:
        companion = FakeCompanionProfileAdapter()

        class RaisingBridge:
            def setup(self, slug: str, profile_name: str) -> bool:
                raise RuntimeError("setup-mcp.sh exited 1: boom")

        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-bridge-fail",
            companion=companion, mcp_bridge=RaisingBridge(),
        )
        result = worker.run_once()

        self.assertTrue(result)
        row = self.conn.execute(
            "SELECT 1 FROM control_plane.telegram_chat_bindings WHERE chat_id = %s",
            (self.chat_id,),
        ).fetchone()
        self.assertIsNotNone(row)
        job_state = self.conn.execute(
            "SELECT state FROM control_plane.jobs WHERE trip_id = %s", (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(job_state["state"], "succeeded")
        # A FACT, and it survives the binding that succeeded after it: the
        # 'reachable' write beside the binding used to erase it (issue #119).
        state = self.conn.execute(
            "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(
            (state["reachability"], state["unreachable_reason"]),
            ("unreachable", "TRIP_MCP_BRIDGE_FAILED"),
        )

    def test_a_chat_already_serving_another_trip_is_not_taken(self) -> None:
        """The provisioner must not retarget a chat that is in force for another
        trip, and must not fail the provision over it either.

        Before this, the binding write was `ON CONFLICT (chat_id) DO UPDATE`
        inside a broad `except Exception: logger.warning` — so the group got
        silently moved to the new trip AND nothing said so. Now the provision
        still succeeds (a companion install is a best-effort side effect and
        must not roll back a deployed trip), the existing binding survives
        untouched, and the new trip is left with no open binding, which is the
        durable, queryable evidence that it is unroutable.
        """
        other = setup_fixture(self.conn)
        try:
            with self.conn.transaction():
                self.conn.execute(
                    """INSERT INTO control_plane.telegram_chat_bindings
                         (id, chat_id, trip_id, hermes_profile)
                       VALUES (%s, %s, %s, %s)""",
                    (f"tcb_{rnd()}", self.chat_id, other["trip_id"], "companion-incumbent"),
                )

            worker = ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-binding-refused",
                companion=FakeCompanionProfileAdapter(),
            )
            self.assertTrue(worker.run_once(), "the provision itself still succeeds")

            job_state = self.conn.execute(
                "SELECT state FROM control_plane.jobs WHERE trip_id = %s", (self.fix["trip_id"],),
            ).fetchone()
            self.assertEqual(job_state["state"], "succeeded")

            # The incumbent binding is untouched — not closed, not retargeted.
            open_rows = self.conn.execute(
                """SELECT trip_id, hermes_profile FROM control_plane.telegram_chat_bindings
                   WHERE chat_id = %s AND closed_at IS NULL""",
                (self.chat_id,),
            ).fetchall()
            self.assertEqual(len(open_rows), 1)
            self.assertEqual(open_rows[0]["trip_id"], other["trip_id"])
            self.assertEqual(open_rows[0]["hermes_profile"], "companion-incumbent")

            # And the new trip is detectably unroutable rather than silently so.
            self.assertIsNone(
                self.conn.execute(
                    """SELECT 1 FROM control_plane.telegram_chat_bindings
                       WHERE trip_id = %s AND closed_at IS NULL""",
                    (self.fix["trip_id"],),
                ).fetchone()
            )
        finally:
            self.conn.rollback()
            with self.conn.transaction():
                self.conn.execute(
                    "DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s",
                    (other["trip_id"],),
                )
            teardown_fixture(self.conn, other)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class SlugPromotionTests(unittest.TestCase):
    """The slug assigned at signup approval is a placeholder; once the intake is
    confirmed the provisioner promotes it to one derived from the destination.

    This is what keeps `draft-sreq-acbfb02b84e46cd5...` out of the URL the
    family receives, and what let deploy.sh's TRIP_DIR guard reject the trip.
    """

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def _worker(self, deploy: FakeDeployAdapter) -> ProvisionerWorker:
        return ProvisionerWorker(db_url=DB_URL, deploy=deploy, worker_id="test-provisioner")

    def _slug_of(self, trip_id: str) -> str:
        row = self.conn.execute(
            "SELECT slug FROM control_plane.trips WHERE id = %s", (trip_id,)
        ).fetchone()
        return row["slug"]

    def test_draft_slug_is_promoted_from_the_intake(self) -> None:
        fix = setup_fixture(self.conn, slug=f"draft-sreq-{rnd(16)}")
        try:
            deploy = FakeDeployAdapter()
            self._worker(deploy).run_once()

            deployed_slug = deploy.deployed[0]["slug"]
            self.assertFalse(deployed_slug.startswith("draft-"))
            self.assertTrue(deployed_slug.startswith("japan-"), deployed_slug)
            # The database is updated too, not just the value handed to deploy.
            self.assertEqual(self._slug_of(fix["trip_id"]), deployed_slug)
        finally:
            teardown_fixture(self.conn, fix)

    def test_non_draft_slug_is_left_alone(self) -> None:
        fix = setup_fixture(self.conn)
        try:
            original = self._slug_of(fix["trip_id"])
            deploy = FakeDeployAdapter()
            self._worker(deploy).run_once()

            self.assertEqual(deploy.deployed[0]["slug"], original)
            self.assertEqual(self._slug_of(fix["trip_id"]), original)
        finally:
            teardown_fixture(self.conn, fix)

    def test_collision_with_an_existing_trip_gets_a_suffix(self) -> None:
        taken = setup_fixture(self.conn, slug=f"draft-sreq-{rnd(16)}")
        second = setup_fixture(self.conn, slug=f"draft-sreq-{rnd(16)}")
        try:
            first_deploy = FakeDeployAdapter()
            self._worker(first_deploy).run_once()
            second_deploy = FakeDeployAdapter()
            self._worker(second_deploy).run_once()

            slugs = {self._slug_of(taken["trip_id"]), self._slug_of(second["trip_id"])}
            self.assertEqual(len(slugs), 2, f"slugs collided: {slugs}")
            # Both derive from the same Japan intake, so at least one takes a
            # numeric suffix. Which number is NOT asserted: this database is
            # shared with real trips, and the first real provisioning run
            # (2026-09-06) took `japan-2026-2`, after which this test demanded
            # a suffix that was no longer available and failed on data rather
            # than behaviour. The property is "collisions are suffixed", not
            # "the suffix is 2".
            #
            # #342: the YEAR was hardcoded here too (`japan-2026-\d+`), which
            # is the same class of date bomb one level up. JAPAN_INTAKE names
            # no explicit date, so derive_trip_slug's own fallback
            # (`_resolve_dates`: departure = today + 90 days) decides the
            # year — found live on 2026-10-03, when today + 90 days first
            # crossed into January and every slug this test produces became
            # `japan-2027*`, not `japan-2026*`. The property is "some year",
            # not "2026" specifically — same reasoning as the suffix number,
            # one component over.
            self.assertTrue(
                any(re.fullmatch(r"japan-\d{4}-\d+", s) for s in slugs),
                f"expected a numeric-suffixed slug among {slugs}",
            )
        finally:
            teardown_fixture(self.conn, second)
            teardown_fixture(self.conn, taken)

    def test_promoted_slug_survives_a_deploy_failure(self) -> None:
        fix = setup_fixture(self.conn, slug=f"draft-sreq-{rnd(16)}")
        try:
            self._worker(FakeDeployAdapter(fail=True)).run_once()
            # Committed in its own transaction, so a retry reuses this slug
            # instead of allocating a fresh one on every attempt.
            promoted = self._slug_of(fix["trip_id"])
            self.assertFalse(promoted.startswith("draft-"))
            self.assertTrue(promoted.startswith("japan-"), promoted)
        finally:
            teardown_fixture(self.conn, fix)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ProvisionerFailureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn)
        self.fake_deploy = FakeDeployAdapter(fail=True, error_code="FAKE_DEPLOY_FAILURE")
        self.worker = ProvisionerWorker(
            db_url=DB_URL,
            deploy=self.fake_deploy,
            worker_id="test-provisioner-fail",
        )

    def tearDown(self) -> None:
        teardown_fixture(self.conn, self.fix)

    def test_deploy_failure_returns_true(self) -> None:
        self.assertTrue(self.worker.run_once())

    def test_deploy_failure_re_queues_job_when_retries_remain(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT state, attempt FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(row["state"], "queued")
        self.assertEqual(row["attempt"], 1)

    def _wait_seconds(self) -> float:
        row = self.conn.execute(
            "SELECT extract(epoch FROM lease_expires_at - now())::float8 AS s "
            "FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        return row["s"]

    def _elapse_backoff(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.jobs SET lease_expires_at = now() - interval '1 second' WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()

    def test_a_failed_attempt_is_not_claimable_until_its_backoff_has_passed(self) -> None:
        """The 2026-11-08 failure: all three attempts inside three seconds."""
        self.assertTrue(self.worker.run_once())  # attempt 1 fails, requeued
        self.conn.commit()
        wait = self._wait_seconds()
        self.assertTrue(25 < wait <= 30, f"first backoff is ~30s, got {wait}")

        # Polled again at once: nothing to claim, attempt not spent.
        self.assertFalse(self.worker.run_once())
        row = self.conn.execute(
            "SELECT state, attempt FROM control_plane.jobs WHERE id = %s", (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual((row["state"], row["attempt"]), ("queued", 1))

        # Once the backoff has passed it is claimed and tried (and backs off longer).
        self._elapse_backoff()
        self.assertTrue(self.worker.run_once())
        self.conn.commit()
        row = self.conn.execute(
            "SELECT state, attempt FROM control_plane.jobs WHERE id = %s", (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual((row["state"], row["attempt"]), ("queued", 2))
        wait = self._wait_seconds()
        self.assertTrue(115 < wait <= 120, f"second backoff is ~120s, got {wait}")
        self.assertFalse(self.worker.run_once())

    def test_the_last_attempt_leaves_no_backoff_on_the_failed_job(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT state, lease_expires_at FROM control_plane.jobs WHERE id = %s", (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(row["state"], "failed")
        self.assertIsNone(row["lease_expires_at"])

    def test_backoff_schedule_matches_the_typescript_twin(self) -> None:
        # job-queue.ts retryBackoffSeconds: 30, 120, 480, then the 600s cap.
        self.assertEqual([retry_backoff_seconds(n) for n in (0, 1, 2, 3, 4)], [30, 30, 120, 480, 600])

    def test_exhausted_failure_notification_carries_the_interview_language(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.intake_versions SET language = 'he' WHERE id = %s",
            (self.fix["intake_id"],),
        )
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT payload FROM control_plane.notification_outbox WHERE trip_id = %s AND kind = 'provisioning_failed'",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["payload"]["language"], "he")
        self.assertEqual(row["payload"]["safe_error_code"], "FAKE_DEPLOY_FAILURE")

    def test_deploy_failure_does_not_consume_approval_when_retriable(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT used_at FROM control_plane.plan_approvals WHERE id = %s",
            (self.fix["appr_id"],),
        ).fetchone()
        self.assertIsNone(row["used_at"])

    def test_deploy_failure_does_not_change_trip_state(self) -> None:
        self.worker.run_once()
        row = self.conn.execute(
            "SELECT lifecycle_state FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["lifecycle_state"], "provisioning_approved")

    def test_exhausted_failure_marks_job_failed_and_consumes_approval(self) -> None:
        # Exhaust retries: set attempt = max_attempts - 1.
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()

        self.worker.run_once()

        job_row = self.conn.execute(
            "SELECT state, safe_error_code FROM control_plane.jobs WHERE id = %s",
            (self.fix["job_id"],),
        ).fetchone()
        self.assertEqual(job_row["state"], "failed")
        self.assertEqual(job_row["safe_error_code"], "FAKE_DEPLOY_FAILURE")

        appr_row = self.conn.execute(
            "SELECT used_at FROM control_plane.plan_approvals WHERE id = %s",
            (self.fix["appr_id"],),
        ).fetchone()
        self.assertIsNotNone(appr_row["used_at"])

    def test_exhausted_failure_retires_the_plan(self) -> None:
        """A terminal failure must move the plan out of 'approved'.

        plans_trip_active_idx is UNIQUE on trip_id WHERE status IN
        ('pending_approval', 'approved'). A plan left approved after its job
        died wedges the trip: the job is unclaimable, the approval is spent,
        and no replacement plan can even be inserted.
        """
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()

        self.worker.run_once()

        plan_row = self.conn.execute(
            "SELECT status FROM control_plane.plans WHERE id = %s",
            (self.fix["plan_id"],),
        ).fetchone()
        self.assertEqual(plan_row["status"], "superseded")

    def test_exhausted_failure_leaves_room_for_a_replacement_plan(self) -> None:
        """The point of retiring the plan: re-planning has to become possible."""
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()
        self.worker.run_once()
        self.conn.rollback()

        # Insert a replacement plan exactly as the planner would. Before the
        # lifecycle fix this raised UniqueViolation on plans_trip_active_idx.
        replacement_id = f"plan_{rnd()}"
        self.conn.execute(
            """INSERT INTO control_plane.plans(id, trip_id, release_id, kind, digest, status, desired, updated_at)
               VALUES (%s, %s, %s, 'provision', %s, 'approved', %s::jsonb, now())""",
            (
                replacement_id,
                self.fix["trip_id"],
                self.fix["release_id"],
                sha256(f"replacement-{replacement_id}"),
                json.dumps({"release_id": self.fix["release_id"], "intake_version_id": self.fix["intake_id"]}),
            ),
        )
        self.conn.commit()

        row = self.conn.execute(
            "SELECT count(*) AS n FROM control_plane.plans WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(row["n"], 2)

    def test_retriable_failure_leaves_the_plan_approved(self) -> None:
        """Only *terminal* failure retires the plan — a retry still needs it."""
        self.worker.run_once()  # attempt 1 of 3, retriable

        plan_row = self.conn.execute(
            "SELECT status FROM control_plane.plans WHERE id = %s",
            (self.fix["plan_id"],),
        ).fetchone()
        self.assertEqual(plan_row["status"], "approved")

    def test_exhausted_failure_enqueues_failure_notification(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()
        self.worker.run_once()

        row = self.conn.execute(
            "SELECT kind, payload FROM control_plane.notification_outbox WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["kind"], "provisioning_failed")
        self.assertIn("safe_error_code", row["payload"])


if __name__ == "__main__":
    unittest.main()


class ShellDeployAdapterErrorReportingTests(unittest.TestCase):
    """deploy.sh writes its progress and its failure diagnostics to stdout, and
    only SSH's own "Permanently added ... to the list of known hosts" warnings
    to stderr. The original `stderr or stdout` fallback therefore reported
    nothing but those warnings on every real failure — a health-check failure
    on 2026-08-28 printed 6 identical warning lines and not one word about the
    cause, which was `npm install` dying several stages earlier.
    """

    def _run_failing_deploy(self, stdout: str, stderr: str) -> str:
        from unittest import mock

        from control_plane_worker.provisioner import ShellDeployAdapter

        adapter = ShellDeployAdapter(
            deploy_root="/deploy-root", vmid_map={"japan-2026": "101"}, repo_root="/repo",
        )
        completed = mock.Mock(returncode=1, stdout=stdout, stderr=stderr)
        with mock.patch("control_plane_worker.provisioner.subprocess.run", return_value=completed), \
             mock.patch("control_plane_worker.provisioner.os.makedirs"), \
             mock.patch("builtins.open", mock.mock_open()), \
             mock.patch("control_plane_worker.provisioner.json.dump"):
            with self.assertRaises(RuntimeError) as caught:
                adapter.deploy("japan-2026", {"trip": {}})
        return str(caught.exception)

    def test_stdout_is_reported_even_when_stderr_is_non_empty(self) -> None:
        message = self._run_failing_deploy(
            stdout="Installing server dependencies...\ngyp ERR! find Python\n",
            stderr="Warning: Permanently added '192.168.0.40' (ED25519) to the list of known hosts.\n",
        )

        self.assertIn("gyp ERR!", message)

    def test_stderr_is_still_reported(self) -> None:
        message = self._run_failing_deploy(stdout="", stderr="ssh: connect to host: Connection refused\n")

        self.assertIn("Connection refused", message)


class ShellDeployAdapterSidecarTests(unittest.TestCase):
    """The transformer's bookings.json / trivia_questions.json land next to
    trip.config.json in the trip dir, which deploy.sh tars wholesale onto the
    container — so they only need to be written to disk, not passed to
    deploy.sh explicitly.
    """

    def test_sidecar_files_are_written_next_to_the_config(self) -> None:
        import tempfile
        from unittest import mock

        from control_plane_worker.provisioner import ShellDeployAdapter

        with tempfile.TemporaryDirectory() as deploy_root:
            adapter = ShellDeployAdapter(
                deploy_root=deploy_root, vmid_map={"japan-2026": "101"}, repo_root="/repo",
            )
            completed = mock.Mock(returncode=0, stdout="", stderr="")
            with mock.patch("control_plane_worker.provisioner.subprocess.run", return_value=completed), \
                 mock.patch.object(ShellDeployAdapter, "_private_url", return_value="https://japan-2026.example"):
                adapter.deploy(
                    "japan-2026", {"meta": {"title": "Japan"}},
                    sidecars={"bookings.json": [{"seed_key": "hotel_tokyo"}], "trivia_questions.json": []},
                )

            trip_dir = os.path.join(deploy_root, "trips", "japan-2026")
            with open(os.path.join(trip_dir, "bookings.json"), encoding="utf-8") as fh:
                self.assertEqual([{"seed_key": "hotel_tokyo"}], json.load(fh))
            with open(os.path.join(trip_dir, "trivia_questions.json"), encoding="utf-8") as fh:
                self.assertEqual([], json.load(fh))


class ShellDeployAdapterDocumentPlacementTests(unittest.TestCase):
    """An original goes to the trip's own NFS directory as a hard link — one
    physical copy shared with the control plane's store — and beside the config
    only when the trip's NFS directory cannot take it."""

    def _document(self, store_dir: str, text: bytes = b"Hotel Artemide - confirmation HTL-99117"):
        import hashlib

        from control_plane_worker.document_handoff import TripDocumentFile

        digest = hashlib.sha256(text).hexdigest()
        source = os.path.join(store_dir, f"{digest}.txt")
        with open(source, "wb") as fh:
            fh.write(text)
        return TripDocumentFile(
            document_id="doc_" + "a" * 32, file_name=f"{digest}.txt", source_path=source,
            content_digest=f"sha256:{digest}", filename="Artemide.txt", mime="text/plain",
        )

    def _deploy(self, adapter, documents) -> None:
        from unittest import mock

        from control_plane_worker.provisioner import ShellDeployAdapter

        completed = mock.Mock(returncode=0, stdout="", stderr="")
        with mock.patch("control_plane_worker.provisioner.subprocess.run", return_value=completed), \
             mock.patch.object(ShellDeployAdapter, "_private_url", return_value="https://italy-2026.example"):
            adapter.deploy("italy-2026", {"meta": {"title": "Italy"}}, documents=documents)

    def test_hard_linked_into_the_trip_nfs_directory_with_no_second_copy(self) -> None:
        import tempfile

        from control_plane_worker.provisioner import ShellDeployAdapter

        with tempfile.TemporaryDirectory() as root:
            deploy_root = os.path.join(root, "deploy")
            nfs = os.path.join(root, "nfs")
            store = os.path.join(nfs, ".kinerary-document-store", "trip_" + "b" * 32)
            os.makedirs(deploy_root)
            os.makedirs(os.path.join(nfs, "italy-2026"))
            os.makedirs(store)
            document = self._document(store)
            adapter = ShellDeployAdapter(
                deploy_root=deploy_root, vmid_map={"italy-2026": "101"}, repo_root="/repo",
                trip_nfs_local_base=nfs,
            )
            self._deploy(adapter, [document])

            published = os.path.join(nfs, "italy-2026", "documents", document.file_name)
            self.assertTrue(os.path.isfile(published))
            self.assertEqual(os.stat(published).st_ino, os.stat(document.source_path).st_ino, "one physical copy")
            self.assertFalse(
                os.path.exists(os.path.join(deploy_root, "trips", "italy-2026", "documents", document.file_name)),
                "no second copy travels with the deploy",
            )

    def test_publishes_to_the_trip_id_directory_when_that_is_what_topology_recorded(self) -> None:
        # A trip provisioned after NFS directories moved to trip id has a
        # topology.yaml naming its directory `trip_<hex>`, not its slug —
        # documents must follow that file, not assume the slug.
        import tempfile

        from control_plane_worker.provisioner import ShellDeployAdapter

        with tempfile.TemporaryDirectory() as root:
            deploy_root = os.path.join(root, "deploy")
            nfs = os.path.join(root, "nfs")
            store = os.path.join(root, "store")
            trip_dir = os.path.join(deploy_root, "trips", "italy-2026")
            os.makedirs(trip_dir)
            os.makedirs(os.path.join(nfs, "trip_9f2c11aa4d"))
            os.makedirs(store)
            with open(os.path.join(trip_dir, "topology.yaml"), "w", encoding="utf-8") as fh:
                fh.write(
                    "version: 1\nname: italy-2026\nproxmox:\n  node: pve\n  lxc:\n"
                    "    name: trip-italy-2026\n    nfs_host_dir: /mnt/pve/truenas-nfs/trip_9f2c11aa4d\n"
                    "    nfs_mount_path: /nfs/trip_9f2c11aa4d\n"
                )
            document = self._document(store)
            adapter = ShellDeployAdapter(
                deploy_root=deploy_root, vmid_map={"italy-2026": "101"}, repo_root="/repo",
                trip_nfs_local_base=nfs,
            )
            self._deploy(adapter, [document])

            published = os.path.join(nfs, "trip_9f2c11aa4d", "documents", document.file_name)
            self.assertTrue(os.path.isfile(published), "followed topology.yaml's trip-id directory")
            self.assertFalse(
                os.path.exists(os.path.join(nfs, "italy-2026")),
                "never guessed the slug once a topology.yaml said otherwise",
            )

    def test_falls_back_beside_the_config_when_the_trip_nfs_directory_is_not_visible(self) -> None:
        import tempfile

        from control_plane_worker.provisioner import ShellDeployAdapter

        with tempfile.TemporaryDirectory() as root:
            deploy_root = os.path.join(root, "deploy")
            nfs = os.path.join(root, "nfs")
            store = os.path.join(root, "store")
            os.makedirs(deploy_root)
            os.makedirs(nfs)  # the export, but no italy-2026 directory in it
            os.makedirs(store)
            document = self._document(store)
            adapter = ShellDeployAdapter(
                deploy_root=deploy_root, vmid_map={"italy-2026": "101"}, repo_root="/repo",
                trip_nfs_local_base=nfs,
            )
            self._deploy(adapter, [document])

            beside_config = os.path.join(deploy_root, "trips", "italy-2026", "documents", document.file_name)
            self.assertTrue(os.path.isfile(beside_config))
            self.assertFalse(os.path.exists(os.path.join(nfs, "italy-2026")), "never a look-alike trip directory")


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ChatBindingLifecycleTests(unittest.TestCase):
    """A reassignment must CLOSE the old binding rather than overwrite it, and
    must never silently retarget a chat that is actively serving another trip.

    Before migration 0029 the provisioner did `ON CONFLICT (chat_id) DO UPDATE
    SET trip_id = ...`, so a chat bound to trip A became bound to trip B with
    no trace it had ever meant anything else — the exact behaviour the sprint
    plan forbids.
    """

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix_a = setup_fixture(self.conn)
        self.fix_b = setup_fixture(self.conn)
        self.chat_id = "800900" + rnd(3)

    def tearDown(self) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute(
                "DELETE FROM control_plane.telegram_chat_bindings WHERE chat_id = %s",
                (self.chat_id,),
            )
        teardown_fixture(self.conn, self.fix_a)
        teardown_fixture(self.conn, self.fix_b)

    def _rows(self) -> list[dict[str, Any]]:
        return self.conn.execute(
            """SELECT trip_id, hermes_profile, closed_at, closed_reason
               FROM control_plane.telegram_chat_bindings
               WHERE chat_id = %s
               ORDER BY created_at, closed_at NULLS LAST""",
            (self.chat_id,),
        ).fetchall()

    def _open_row(self) -> dict[str, Any] | None:
        return self.conn.execute(
            """SELECT trip_id, hermes_profile FROM control_plane.telegram_chat_bindings
               WHERE chat_id = %s AND closed_at IS NULL""",
            (self.chat_id,),
        ).fetchone()

    def test_first_binding_opens(self) -> None:
        outcome = bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        self.assertEqual(outcome, "created")
        row = self._open_row()
        self.assertEqual(row["trip_id"], self.fix_a["trip_id"])
        self.assertEqual(row["hermes_profile"], "companion-a")

    def test_reprovisioning_the_same_trip_is_a_no_op(self) -> None:
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        outcome = bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        self.assertEqual(outcome, "unchanged")
        # No history churn from simply re-provisioning an unchanged trip.
        self.assertEqual(len(self._rows()), 1)

    def test_a_changed_profile_on_the_same_trip_still_leaves_a_trail(self) -> None:
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        outcome = bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a-v2")
        self.assertEqual(outcome, "profile_rebound")

        rows = self._rows()
        self.assertEqual(len(rows), 2, "the old row is closed, not overwritten")
        closed = [r for r in rows if r["closed_at"] is not None]
        self.assertEqual(len(closed), 1)
        self.assertEqual(closed[0]["hermes_profile"], "companion-a")
        self.assertEqual(closed[0]["closed_reason"], "profile_rebound")
        self.assertEqual(self._open_row()["hermes_profile"], "companion-a-v2")

    def test_retargeting_to_another_trip_is_refused(self) -> None:
        # The case the plan calls out: this chat is actively serving trip A.
        # A provisioning job for trip B has no signed organizer action, so it
        # must not take the chat.
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")

        with self.assertRaises(BindingRefused) as caught:
            bind_chat_to_trip(self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b")
        self.assertEqual(caught.exception.existing_trip_id, self.fix_a["trip_id"])
        self.assertEqual(caught.exception.requested_trip_id, self.fix_b["trip_id"])

        # And the existing binding is untouched — the refusal must not be a
        # partial write that leaves the chat pointing nowhere.
        self.assertEqual(len(self._rows()), 1)
        self.assertEqual(self._open_row()["trip_id"], self.fix_a["trip_id"])
        self.assertEqual(self._open_row()["hermes_profile"], "companion-a")

    def test_binding_a_new_chat_to_a_retired_trip_is_refused_and_logged(self) -> None:
        # Issue #105, production 2026-09-18: a chat with NO open binding at
        # all got one against a trip `teardown-trip.py` had already renamed
        # `retired-<slug>-<yyyymmdd>` eight minutes earlier. This is the
        # fourth case in the docstring, checked before the other three
        # because it does not depend on whether a binding already exists.
        retired_slug = f"retired-italy-2026-{rnd(4)}"
        retired = setup_fixture(self.conn, slug=retired_slug)
        with self.assertLogs("control_plane_worker.provisioner", level="ERROR") as logs:
            with self.assertRaises(TripRetired) as caught:
                bind_chat_to_trip(self.conn, self.chat_id, retired["trip_id"], "companion-x")
        self.assertEqual(caught.exception.chat_id, self.chat_id)
        self.assertEqual(caught.exception.trip_id, retired["trip_id"])
        self.assertEqual(caught.exception.slug, retired_slug)
        # Logged, not silent — the issue's own suggested fix says this.
        self.assertTrue(any("binding_refused_trip_retired" in line for line in logs.output))

        # Nothing was written at all.
        self.assertEqual(len(self._rows()), 0)
        teardown_fixture(self.conn, retired)

    def test_retargeting_to_a_retired_trip_is_refused_even_with_allow_retarget(self) -> None:
        # A retired trip is never a valid target, even for the one flag that
        # exists specifically to let a chat move to a genuinely newer trip.
        # The organizer's own chat must not be handed to a trip that no
        # longer has a deploy directory, a container or a companion.
        retired = setup_fixture(self.conn, slug=f"retired-france-2026-{rnd(4)}")
        self._age_trip(self.fix_a["trip_id"], 3)
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")

        with self.assertRaises(TripRetired):
            bind_chat_to_trip(
                self.conn, self.chat_id, retired["trip_id"], "companion-x",
                allow_retarget=True,
            )
        # The existing binding is untouched.
        self.assertEqual(len(self._rows()), 1)
        self.assertEqual(self._open_row()["trip_id"], self.fix_a["trip_id"])
        teardown_fixture(self.conn, retired)

    def _age_trip(self, trip_id: str, hours: int) -> None:
        """Put a trip's creation that many hours in the past, so "newer" is a
        fact the test states rather than one it hopes two inserts produced."""
        with self.conn.transaction():
            self.conn.execute(
                "UPDATE control_plane.trips SET created_at = now() - make_interval(hours => %s) WHERE id = %s",
                (hours, trip_id),
            )

    def test_the_organizers_own_chat_moves_to_the_trip_they_just_interviewed(self) -> None:
        # Dror, 2026-09-18: a second trip run from one chat got the site link
        # and nothing else — no assistant name, no login, no group token —
        # because the binding was refused and the introduction rides on the
        # binding. The newest trip is the one they just spent an interview on.
        self._age_trip(self.fix_a["trip_id"], 3)
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")

        outcome = bind_chat_to_trip(
            self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b",
            allow_retarget=True,
        )
        self.assertEqual(outcome, "retargeted")
        self.assertEqual(self._open_row()["trip_id"], self.fix_b["trip_id"])
        self.assertEqual(self._open_row()["hermes_profile"], "companion-b")

        # Closed, never overwritten, and it says why: another trip lost this
        # chat, and on this branch there is no /switch to take it back.
        closed = [r for r in self._rows() if r["closed_at"] is not None]
        self.assertEqual(len(closed), 1)
        self.assertEqual(closed[0]["trip_id"], self.fix_a["trip_id"])
        self.assertEqual(closed[0]["closed_reason"], "retargeted_to_newer_trip")

    def test_a_retarget_never_runs_backwards(self) -> None:
        # The safety rail. A repair or a re-provision of an OLDER trip runs
        # with the same flag, and must not take the chat back from the trip the
        # organizer has since moved on to.
        self._age_trip(self.fix_a["trip_id"], 3)
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b")

        with self.assertRaises(BindingRefused) as caught:
            bind_chat_to_trip(
                self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a",
                allow_retarget=True,
            )
        self.assertEqual(caught.exception.existing_trip_id, self.fix_b["trip_id"])
        self.assertEqual(len(self._rows()), 1, "and nothing was written")
        self.assertEqual(self._open_row()["trip_id"], self.fix_b["trip_id"])

    def test_retargeting_is_off_unless_asked_for(self) -> None:
        # Everything that is not the organizer's own chat — a family group
        # bound by token, above all — keeps the refusal. The flag is passed at
        # exactly one call site.
        self._age_trip(self.fix_a["trip_id"], 3)
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        with self.assertRaises(BindingRefused):
            bind_chat_to_trip(self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b")
        self.assertEqual(self._open_row()["trip_id"], self.fix_a["trip_id"])

    def test_a_closed_binding_frees_the_chat_for_another_trip(self) -> None:
        # Reassignment is not forbidden, only silent reassignment. Once the old
        # binding is deliberately closed, the chat is available again — and the
        # history of what it used to serve survives.
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        with self.conn.transaction():
            self.conn.execute(
                """UPDATE control_plane.telegram_chat_bindings
                   SET closed_at = now(), closed_reason = 'organizer_reassigned'
                   WHERE chat_id = %s AND closed_at IS NULL""",
                (self.chat_id,),
            )

        outcome = bind_chat_to_trip(self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b")
        self.assertEqual(outcome, "created")
        self.assertEqual(self._open_row()["trip_id"], self.fix_b["trip_id"])

        history = [r for r in self._rows() if r["closed_at"] is not None]
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["trip_id"], self.fix_a["trip_id"])
        self.assertEqual(history[0]["closed_reason"], "organizer_reassigned")

    def _make_b_the_newer_trip(self) -> None:
        """The order the retarget rail turns on: B created after A."""
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute(
                "UPDATE control_plane.trips SET created_at = now() - interval '1 day' WHERE id = %s",
                (self.fix_a["trip_id"],),
            )
            self.conn.execute(
                "UPDATE control_plane.trips SET created_at = now() WHERE id = %s",
                (self.fix_b["trip_id"],),
            )

    def test_the_organizers_own_chat_follows_them_to_their_next_trip(self) -> None:
        # The case a second trip always produces: their DM is bound to trip A
        # when trip B is built, and they have just finished answering an
        # interview for trip B. Refusing here is what left a returning
        # organizer with a site link and no introduction at all.
        self._make_b_the_newer_trip()
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")

        outcome = bind_chat_to_trip(
            self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b", allow_retarget=True,
        )
        self.assertEqual(outcome, "retargeted")

        open_row = self._open_row()
        self.assertEqual(open_row["trip_id"], self.fix_b["trip_id"])
        self.assertEqual(open_row["hermes_profile"], "companion-b")

        # The first trip keeps its history and its reason, so a switch back has
        # something to read and nothing about trip A is silently erased.
        closed = [r for r in self._rows() if r["closed_at"] is not None]
        self.assertEqual(len(closed), 1)
        self.assertEqual(closed[0]["trip_id"], self.fix_a["trip_id"])
        self.assertEqual(closed[0]["closed_reason"], "retargeted_to_newer_trip")

    def test_an_older_trip_can_never_take_the_chat_back(self) -> None:
        # A repair or a re-provision of the trip they moved on FROM must not
        # steal the chat from the trip they moved on TO, even though it reaches
        # the same call site with the same flag.
        self._make_b_the_newer_trip()
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b")

        with self.assertRaises(BindingRefused):
            bind_chat_to_trip(
                self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a", allow_retarget=True,
            )
        self.assertEqual(self._open_row()["trip_id"], self.fix_b["trip_id"])

    def test_without_the_flag_a_second_trip_is_still_refused(self) -> None:
        # Every other caller — a family group above all — keeps the refusal.
        self._make_b_the_newer_trip()
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        with self.assertRaises(BindingRefused):
            bind_chat_to_trip(self.conn, self.chat_id, self.fix_b["trip_id"], "companion-b")

    def test_a_trip_records_the_companion_it_was_built_with(self) -> None:
        # Written whatever happens to a binding: a refused binding used to mean
        # the profile's name existed nowhere in this database, and /switch had
        # nothing to bind the chat to.
        _record_trip_companion(self.conn, self.fix_a["trip_id"], "companion-a")
        row = self.conn.execute(
            "SELECT hermes_profile FROM control_plane.trips WHERE id = %s",
            (self.fix_a["trip_id"],),
        ).fetchone()
        self.assertEqual(row["hermes_profile"], "companion-a")

    def test_only_one_binding_per_chat_can_be_open(self) -> None:
        # Migration 0029's partial unique index is the backstop under a race
        # the FOR UPDATE lock would normally serialise.
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        with self.assertRaises(psycopg.errors.UniqueViolation):
            with self.conn.transaction():
                self.conn.execute(
                    """INSERT INTO control_plane.telegram_chat_bindings
                         (id, chat_id, trip_id, hermes_profile)
                       VALUES (%s, %s, %s, %s)""",
                    (f"tcb_{rnd()}", self.chat_id, self.fix_b["trip_id"], "companion-b"),
                )

    def test_closed_at_and_closed_reason_cannot_disagree(self) -> None:
        # A half-closed row would be read as open by one filter and closed by
        # another — the constraint keeps "closed" a single fact.
        bind_chat_to_trip(self.conn, self.chat_id, self.fix_a["trip_id"], "companion-a")
        with self.assertRaises(psycopg.errors.CheckViolation):
            with self.conn.transaction():
                self.conn.execute(
                    """UPDATE control_plane.telegram_chat_bindings
                       SET closed_at = now()
                       WHERE chat_id = %s""",
                    (self.chat_id,),
                )


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class OperatorNotificationTests(unittest.TestCase):
    """The operator's own copy of a provisioning outcome.

    Observability, never a gate: these rows are written in the same transaction
    as the outcome they report, are addressed to the operator rather than the
    organizer, and are simply absent when no operator chat id is configured.
    """

    OPERATOR_CHAT = "operator-chat-9"

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn)

    def tearDown(self) -> None:
        teardown_fixture(self.conn, self.fix)

    def _worker(self, *, operator_chat_id, fail=False):
        return ProvisionerWorker(
            db_url=DB_URL,
            deploy=FakeDeployAdapter(fail=fail, error_code="FAKE_DEPLOY_FAILURE"),
            worker_id="test-provisioner-operator",
            operator_chat_id=operator_chat_id,
        )

    def _rows(self, notification_type):
        self.conn.rollback()
        return self.conn.execute(
            "SELECT recipient, payload, state FROM control_plane.notification_outbox "
            "WHERE trip_id = %s AND notification_type = %s",
            (self.fix["trip_id"], notification_type),
        ).fetchall()

    def test_success_writes_an_operator_copy_alongside_the_organizer_one(self) -> None:
        self._worker(operator_chat_id=self.OPERATOR_CHAT).run_once()

        operator = self._rows("operator_provisioning_complete")
        self.assertEqual(len(operator), 1)
        self.assertEqual(operator[0]["recipient"], self.OPERATOR_CHAT)
        self.assertEqual(operator[0]["state"], "pending")
        self.assertIn("private_url", operator[0]["payload"])
        self.assertEqual(operator[0]["payload"]["trip_id"], self.fix["trip_id"])

        # The organizer's row is untouched and still addressed elsewhere.
        organizer = self._rows("provisioning_complete")
        self.assertEqual(len(organizer), 1)
        self.assertNotEqual(organizer[0]["recipient"], self.OPERATOR_CHAT)

    def test_no_operator_chat_id_writes_no_operator_row(self) -> None:
        self._worker(operator_chat_id=None).run_once()
        self.assertEqual(self._rows("operator_provisioning_complete"), [])
        # The organizer still gets theirs — the two are independent.
        self.assertEqual(len(self._rows("provisioning_complete")), 1)

    def test_empty_operator_chat_id_is_treated_as_unset(self) -> None:
        # __main__ passes os.environ.get(..., "") — an unset env var must not
        # produce a row addressed to the empty string.
        self._worker(operator_chat_id="").run_once()
        self.assertEqual(self._rows("operator_provisioning_complete"), [])

    def test_exhausted_failure_writes_an_operator_copy_with_the_error_code(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.jobs SET attempt = max_attempts - 1 WHERE id = %s",
            (self.fix["job_id"],),
        )
        self.conn.commit()

        self._worker(operator_chat_id=self.OPERATOR_CHAT, fail=True).run_once()

        operator = self._rows("operator_provisioning_failed")
        self.assertEqual(len(operator), 1)
        self.assertEqual(operator[0]["recipient"], self.OPERATOR_CHAT)
        self.assertEqual(operator[0]["payload"]["safe_error_code"], "FAKE_DEPLOY_FAILURE")

    def test_retriable_failure_writes_no_operator_row(self) -> None:
        # Still has retries left, so it is not an outcome worth reporting yet.
        self._worker(operator_chat_id=self.OPERATOR_CHAT, fail=True).run_once()
        self.assertEqual(self._rows("operator_provisioning_failed"), [])


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class OrganizerFullNameReachesCompanionTests(unittest.TestCase):
    """Proves the A1 fix carries all the way to companion invocation.

    The unit tests in test_transformer.py prove `_resolve_organizers` returns
    a username. That is necessary and not sufficient: what broke on
    2026-09-06 was the chain BEHIND it — no organizer, so `_derive_agent`
    writes no `agent.organizers`, so `build_companion_handoff` returns None,
    so `install()` is never called and no chat binding is written. This
    asserts the call actually happens, which is the only thing that makes the
    trip reachable.
    """

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        self.identity_id = f"idnt_{rnd()}"
        self.chat_id = "810000" + rnd(3)
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.user_identities
                     (id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at)
                   VALUES (%s, %s, 'telegram', %s, %s, now())""",
                (self.identity_id, self.fix["user_id"], sha256(self.chat_id), self.chat_id),
            )

    def tearDown(self) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute("DELETE FROM control_plane.trip_person_links WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.user_identities WHERE id = %s", (self.identity_id,))
        teardown_fixture(self.conn, self.fix)

    def test_a_full_name_answer_reaches_install_and_binds_the_chat(self) -> None:
        companion = FakeCompanionProfileAdapter()
        worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-fullname",
            companion=companion,
        )
        worker.run_once()

        self.assertEqual(
            len(companion.installed), 1,
            "the companion was never invoked — organizer resolution stopped the chain again",
        )
        self.assertEqual(companion.installed[0]["organizer"]["display_name"], "רון")

        row = self.conn.execute(
            "SELECT chat_id FROM control_plane.telegram_chat_bindings "
            "WHERE trip_id = %s AND closed_at IS NULL",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row, "provisioned but unroutable — no open chat binding")
        self.assertEqual(row["chat_id"], self.chat_id)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ReachabilityTests(unittest.TestCase):
    """A2: a trip that cannot be reached must say so, and say why.

    The failure this exists to end: on 2026-09-06 a provisioning run reported
    success at every level the system records — job 'succeeded', lifecycle
    'ready_private', site answering 200 — while the organizer messaging the
    bot got "I don't have a trip for this chat". Nothing disagreed with
    "ready", because nothing recorded reachability. The whole run emitted one
    log line.
    """

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def _reachability(self, trip_id: str) -> tuple[str, str | None]:
        row = self.conn.execute(
            "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = %s",
            (trip_id,),
        ).fetchone()
        return row["reachability"], row["unreachable_reason"]

    def _with_chat(self, fix: dict) -> str:
        chat_id = "820000" + rnd(3)
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.user_identities
                     (id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at)
                   VALUES (%s, %s, 'telegram', %s, %s, now())""",
                (f"idnt_{rnd()}", fix["user_id"], sha256(chat_id), chat_id),
            )
        return chat_id

    def _cleanup(self, fix: dict) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (fix["trip_id"],))
            self.conn.execute(
                "DELETE FROM control_plane.user_identities WHERE user_id = %s AND provider = 'telegram'",
                (fix["user_id"],),
            )
        teardown_fixture(self.conn, fix)

    def test_a_trip_starts_unknown_rather_than_healthy(self) -> None:
        # The fail-safe default. A trip nobody has checked must not claim to
        # be reachable, and 'unknown' is distinguishable from 'unreachable' —
        # one means nobody asked, the other means we asked and the answer was
        # no.
        fix = setup_fixture(self.conn, intake=COMPANION_INTAKE)
        try:
            self.assertEqual(self._reachability(fix["trip_id"]), ("unknown", None))
        finally:
            self._cleanup(fix)

    def test_a_bound_companion_records_reachable_with_no_reason(self) -> None:
        fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        chat_id = self._with_chat(fix)
        try:
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-reach-ok",
                companion=FakeCompanionProfileAdapter(),
            ).run_once()
            self.assertEqual(self._reachability(fix["trip_id"]), ("reachable", None))
            row = self.conn.execute(
                "SELECT chat_id FROM control_plane.telegram_chat_bindings "
                "WHERE trip_id = %s AND closed_at IS NULL", (fix["trip_id"],),
            ).fetchone()
            self.assertEqual(row["chat_id"], chat_id)
        finally:
            self._cleanup(fix)

    def test_an_unresolved_organizer_is_named_as_the_reason(self) -> None:
        # The 2026-09-06 failure exactly: assistant answers present, so there
        # IS a companion to build, but organizer_identity resolves to nobody.
        intake = {
            **FULL_NAME_ORGANIZER_INTAKE,
            "organizer_identity": {"kind": "text", "schema_version": 1, "text": "Someone Not On This Trip"},
        }
        fix = setup_fixture(self.conn, intake=intake)
        self._with_chat(fix)
        try:
            companion = FakeCompanionProfileAdapter()
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-reach-org",
                companion=companion,
            ).run_once()
            self.assertEqual(companion.installed, [], "no organizer, so nothing to install")
            self.assertEqual(
                self._reachability(fix["trip_id"]),
                ("unreachable", "ORGANIZER_UNRESOLVED"),
            )
        finally:
            self._cleanup(fix)

    def test_a_failing_companion_install_is_named_as_the_reason(self) -> None:
        # How B1 (no hermes/node in the worker image) presents.
        class ExplodingAdapter:
            def install(self, handoff: dict) -> str | None:
                raise RuntimeError("render_profile.py exited 127: hermes: not found")

        fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        self._with_chat(fix)
        try:
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-reach-b1",
                companion=ExplodingAdapter(),
            ).run_once()
            self.assertEqual(
                self._reachability(fix["trip_id"]),
                ("unreachable", "COMPANION_INSTALL_FAILED"),
            )
        finally:
            self._cleanup(fix)

    def test_no_companion_adapter_is_named_rather_than_passed_over(self) -> None:
        fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        self._with_chat(fix)
        try:
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-reach-null",
            ).run_once()
            self.assertEqual(
                self._reachability(fix["trip_id"]),
                ("unreachable", "COMPANION_TEMPLATES_ABSENT"),
            )
        finally:
            self._cleanup(fix)

    def test_a_companion_with_nobody_to_bind_to_is_named(self) -> None:
        # No telegram identity for the owner: a companion exists and cannot be
        # reached. A different retry from every other reason here — nothing is
        # broken, an organizer chat id is simply not known yet.
        fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        try:
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-reach-nochat",
                companion=FakeCompanionProfileAdapter(),
            ).run_once()
            self.assertEqual(
                self._reachability(fix["trip_id"]),
                ("unreachable", "NO_ORGANIZER_CHAT"),
            )
        finally:
            self._cleanup(fix)

    def test_a_retired_trip_is_named_distinctly_from_a_binding_failure(self) -> None:
        # Issue #105, code review follow-up: TripRetired must not fall into
        # the generic BINDING_FAILED bucket. BINDING_FAILED implies a
        # technical, retriable fault; a torn-down trip is never retriable —
        # trip-fleet-monitor's triage reads `unreachable_reason` and would
        # treat a permanently gone trip as a glitch worth re-provisioning.
        fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE, slug=f"retired-japan-2026-{rnd(4)}")
        self._with_chat(fix)
        try:
            with self.assertLogs("control_plane_worker.provisioner", level="ERROR") as logs:
                ProvisionerWorker(
                    db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-reach-retired",
                    companion=FakeCompanionProfileAdapter(),
                ).run_once()
            self.assertEqual(
                self._reachability(fix["trip_id"]),
                ("unreachable", "TRIP_RETIRED"),
            )
            self.assertTrue(any("binding_refused_trip_retired" in line for line in logs.output))
            self.assertTrue(any("companion_binding_trip_retired" in line for line in logs.output))
        finally:
            self._cleanup(fix)

    def test_the_database_refuses_an_unreachable_trip_with_no_reason(self) -> None:
        # The invariant, enforced where it cannot be forgotten: "unreachable"
        # without a reason is the silent failure this whole change exists to
        # end, and "reachable, but here is why it is not" is incoherent.
        fix = setup_fixture(self.conn, intake=COMPANION_INTAKE)
        try:
            for reachability, reason in (("unreachable", None), ("reachable", "BINDING_FAILED")):
                with self.subTest(reachability=reachability, reason=reason):
                    with self.assertRaises(psycopg.errors.CheckViolation):
                        with self.conn.transaction():
                            self.conn.execute(
                                "UPDATE control_plane.trips SET reachability = %s, unreachable_reason = %s WHERE id = %s",
                                (reachability, reason, fix["trip_id"]),
                            )
        finally:
            self._cleanup(fix)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class InterviewChatIsTheOrganizerChatTests(unittest.TestCase):
    """An organizer with no Telegram identity is still reachable.

    The password signup stopgap creates no telegram `user_identities` row, and
    the deep-link path deliberately does NOT write the verified chat into
    `trips.notification_chat_id_hint` (that column is for UNVERIFIED hints).
    So on 2026-09-06 a trip whose entire interview happened in chat 391627336
    finished provisioning with "no organizer chat id", an installed companion
    nobody was bound to, and reachability NO_ORGANIZER_CHAT.

    The chat was never unknown. It was in `intake_sessions.telegram_chat_id`,
    verified, the whole time.
    """

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        self.chat_id = "830000" + str(secrets.randbelow(1000000)).zfill(6)
        # An interview conducted in a known, verified chat — and an owner with
        # NO telegram identity, which is what the password stopgap produces.
        # `enrollment_id` is required but nothing here reads it; the session
        # exists only to carry the chat the interview happened in.
        self.session_id = f"sess_{rnd()}"
        self.enrollment_id = f"ienr_{rnd()}"
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.interview_enrollments
                     (id, trip_id, user_id, token_digest, state, expires_at, consumed_at)
                   VALUES (%s, %s, %s, %s, 'consumed', now() + interval '1 day', now())""",
                (self.enrollment_id, self.fix["trip_id"], self.fix["user_id"], sha256(rnd(32))),
            )
            self.conn.execute(
                """INSERT INTO control_plane.intake_sessions
                     (id, trip_id, user_id, enrollment_id, state, telegram_chat_id)
                   VALUES (%s, %s, %s, %s, 'confirmed', %s)""",
                (self.session_id, self.fix["trip_id"], self.fix["user_id"],
                 self.enrollment_id, self.chat_id),
            )

    def tearDown(self) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute("DELETE FROM control_plane.trip_person_links WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.intake_sessions WHERE id = %s", (self.session_id,))
            self.conn.execute("DELETE FROM control_plane.interview_enrollments WHERE id = %s", (self.enrollment_id,))
            self.conn.execute(
                "DELETE FROM control_plane.user_identities WHERE user_id = %s", (self.fix["user_id"],),
            )
        teardown_fixture(self.conn, self.fix)

    def test_the_interview_chat_binds_the_companion(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.trips SET notification_chat_id_hint = '999999999' WHERE id = %s",
            (self.fix["trip_id"],),
        )
        self.conn.commit()
        companion = FakeCompanionProfileAdapter()
        ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-interview-chat",
            companion=companion,
        ).run_once()

        row = self.conn.execute(
            "SELECT chat_id, hermes_profile FROM control_plane.telegram_chat_bindings "
            "WHERE trip_id = %s AND closed_at IS NULL",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertIsNotNone(row, "the interview's own chat should have bound the companion")
        self.assertEqual(row["chat_id"], self.chat_id)
        self.assertIsNotNone(row["hermes_profile"])

        state = self.conn.execute(
            "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual((state["reachability"], state["unreachable_reason"]), ("reachable", None))

        person = self.conn.execute(
            "SELECT telegram_user_id FROM control_plane.trip_person_links WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual(person["telegram_user_id"], self.chat_id)

    def test_unverified_hint_cannot_bind_or_identify_an_organizer(self) -> None:
        self.conn.execute(
            "UPDATE control_plane.intake_sessions SET telegram_chat_id = NULL WHERE id = %s",
            (self.session_id,),
        )
        self.conn.execute(
            "UPDATE control_plane.trips SET notification_chat_id_hint = %s WHERE id = %s",
            (self.chat_id, self.fix["trip_id"]),
        )
        self.conn.commit()
        ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-unverified-hint",
            companion=FakeCompanionProfileAdapter(),
        ).run_once()

        for table in ("telegram_chat_bindings", "trip_person_links"):
            rows = self.conn.execute(
                f"SELECT id FROM control_plane.{table} WHERE trip_id = %s",
                (self.fix["trip_id"],),
            ).fetchall()
            self.assertEqual(rows, [], f"unverified hint must not create {table}")
        state = self.conn.execute(
            "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = %s",
            (self.fix["trip_id"],),
        ).fetchone()
        self.assertEqual((state["reachability"], state["unreachable_reason"]),
                         ("unreachable", "NO_ORGANIZER_CHAT"))
        notifications = self.conn.execute(
            "SELECT kind, recipient FROM control_plane.notification_outbox WHERE trip_id = %s",
            (self.fix["trip_id"],),
        ).fetchall()
        self.assertEqual(notifications, [{"kind": "provisioning_complete", "recipient": self.chat_id}])

    def test_a_verified_telegram_identity_still_wins(self) -> None:
        # Provenance order, not convenience: an identity on the account is a
        # stronger claim about WHO the organizer is than the chat a link was
        # opened in, so it must not be displaced by this fix.
        identity_chat = "840000" + rnd(3)
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.user_identities
                     (id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at)
                   VALUES (%s, %s, 'telegram', %s, %s, now())""",
                (f"idnt_{rnd()}", self.fix["user_id"], sha256(identity_chat), identity_chat),
            )
        try:
            ProvisionerWorker(
                db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-identity-wins",
                companion=FakeCompanionProfileAdapter(),
            ).run_once()
            row = self.conn.execute(
                "SELECT chat_id FROM control_plane.telegram_chat_bindings "
                "WHERE trip_id = %s AND closed_at IS NULL",
                (self.fix["trip_id"],),
            ).fetchone()
            self.assertEqual(row["chat_id"], identity_chat)
        finally:
            pass  # tearDown removes the identity; see its comment.


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class OrphanBindingAdoptionTests(unittest.TestCase):
    """A chat bound before the companion existed must not wait forever."""

    def setUp(self) -> None:
        self.conn = psycopg.connect(DB_URL, autocommit=True)
        self.trip_id = f"trip_{secrets.token_hex(16)}"
        self.other_trip_id = f"trip_{secrets.token_hex(16)}"
        with self.conn.cursor() as cur:
            for tid in (self.trip_id, self.other_trip_id):
                cur.execute(
                    "INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES (%s, %s, 'ready_private')",
                    (tid, tid.replace("_", "-")),
                )

    def tearDown(self) -> None:
        with self.conn.cursor() as cur:
            for tid in (self.trip_id, self.other_trip_id):
                cur.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (tid,))
                cur.execute("DELETE FROM control_plane.trips WHERE id = %s", (tid,))
        self.conn.close()

    def _bind(self, chat_id: str, trip_id: str, profile: str | None) -> None:
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile)"
                " VALUES (%s, %s, %s, %s)",
                (f"tcb_{secrets.token_hex(16)}", chat_id, trip_id, profile),
            )

    def _profile_of(self, chat_id: str) -> str | None:
        with self.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT hermes_profile FROM control_plane.telegram_chat_bindings"
                " WHERE chat_id = %s AND closed_at IS NULL",
                (chat_id,),
            )
            row = cur.fetchone()
            return row["hermes_profile"] if row else None

    def test_a_group_bound_before_the_companion_gets_it_afterwards(self) -> None:
        # 2026-09-07, live: the organizer bound their family group with a token
        # while the companion did not yet exist, so the row stored NULL. The
        # companion arrived twenty minutes later on a retry and bound only the
        # organizer's DM. The group answered "I'm still finishing your
        # assistant" permanently, because nothing was going to finish it there.
        self._bind("-1004305582269", self.trip_id, None)
        adopted = attach_profile_to_orphan_bindings(self.conn, self.trip_id, "companion-japan")
        self.assertEqual(adopted, 1)
        self.assertEqual(self._profile_of("-1004305582269"), "companion-japan")

    def test_a_binding_that_already_has_a_profile_is_left_alone(self) -> None:
        # Pointing at another profile is a decision, not a gap.
        self._bind("391627336", self.trip_id, "companion-existing")
        attach_profile_to_orphan_bindings(self.conn, self.trip_id, "companion-new")
        self.assertEqual(self._profile_of("391627336"), "companion-existing")

    def test_another_trip_s_orphan_is_not_adopted(self) -> None:
        # The one that would be a real leak: handing this trip's companion to a
        # chat belonging to somebody else's trip.
        self._bind("-100999", self.other_trip_id, None)
        adopted = attach_profile_to_orphan_bindings(self.conn, self.trip_id, "companion-japan")
        self.assertEqual(adopted, 0)
        self.assertIsNone(self._profile_of("-100999"))

    def test_a_closed_binding_is_not_revived(self) -> None:
        self._bind("-100888", self.trip_id, None)
        with self.conn.cursor() as cur:
            # closed_reason travels with closed_at — "closed" is a single fact,
            # and telegram_chat_bindings_closed_reason_ck enforces it (see
            # test_closed_at_and_closed_reason_cannot_disagree, which asserts
            # that a bare closed_at is rejected). Closing the row illegally here
            # raised CheckViolation before this test could assert anything.
            cur.execute(
                "UPDATE control_plane.telegram_chat_bindings "
                "SET closed_at = now(), closed_reason = 'profile_rebound' WHERE chat_id = %s",
                ("-100888",),
            )
        self.assertEqual(attach_profile_to_orphan_bindings(self.conn, self.trip_id, "companion-japan"), 0)

    def test_every_waiting_chat_is_adopted_at_once(self) -> None:
        for chat in ("-100111", "-100222", "391627336"):
            self._bind(chat, self.trip_id, None)
        self.assertEqual(attach_profile_to_orphan_bindings(self.conn, self.trip_id, "companion-japan"), 3)


# The trip of 2026-09-15: an organizer answer that names nobody on the roster.
UNRESOLVED_ORGANIZER_INTAKE = {
    **COMPANION_INTAKE,
    "organizer_identity": {"kind": "text", "schema_version": 1, "text": "Grandma Ruth"},
}


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ReconcileCompanionTests(unittest.TestCase):
    """A live trip provisioned without its companion, repaired after the fact.

    2026-09-15: the organizer answer matched nobody on the roster, so the run
    built the site, bound the organizer's chat to nothing, and marked the trip
    unreachable. Once the intake names a real traveller, `reconcile_companion`
    must give the trip exactly what a normal run would have — and running it
    again must create nothing a second time.
    """

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn, intake=UNRESOLVED_ORGANIZER_INTAKE)
        self.identity_id = f"idnt_{rnd()}"
        self.chat_id = "8" + str(secrets.randbelow(10**9)).zfill(9)
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.user_identities
                     (id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at)
                   VALUES (%s, %s, 'telegram', %s, %s, now())""",
                (self.identity_id, self.fix["user_id"], sha256(self.chat_id), self.chat_id),
            )
        self.companion = FakeCompanionProfileAdapter()
        self.worker = ProvisionerWorker(
            db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-reconcile", companion=self.companion,
        )
        self.worker.run_once()

    def tearDown(self) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute("DELETE FROM control_plane.trip_person_links WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (self.fix["trip_id"],))
            self.conn.execute("DELETE FROM control_plane.user_identities WHERE id = %s", (self.identity_id,))
        teardown_fixture(self.conn, self.fix)

    def _correct_organizer(self, text: str) -> None:
        data = json.dumps({**UNRESOLVED_ORGANIZER_INTAKE, "organizer_identity": {"kind": "text", "schema_version": 1, "text": text}})
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.intake_versions(id, trip_id, version, artifact_ref, digest, confirmed_at, schema_version, data)
                   VALUES (%s, %s, 2, 'intake:correction:test:v2', %s, now(), 1, %s::jsonb)""",
                (f"intk_{rnd()}", self.fix["trip_id"], sha256(data), data),
            )

    def _state(self) -> dict:
        self.conn.rollback()
        trip_id = self.fix["trip_id"]

        def rows(sql: str) -> list[dict]:
            return self.conn.execute(sql, (trip_id,)).fetchall()

        return {
            "open_bindings": [r["hermes_profile"] for r in rows(
                "SELECT hermes_profile FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND closed_at IS NULL")],
            "all_bindings": len(rows("SELECT 1 FROM control_plane.telegram_chat_bindings WHERE trip_id = %s")),
            "introductions": len(rows(
                "SELECT 1 FROM control_plane.notification_outbox WHERE trip_id = %s AND notification_type = 'companion_ready'")),
            "site_ready_messages": len(rows(
                "SELECT 1 FROM control_plane.notification_outbox WHERE trip_id = %s AND notification_type = 'provisioning_complete'")),
            "organizer_links": len(rows(
                "SELECT 1 FROM control_plane.trip_person_links WHERE trip_id = %s AND role = 'organizer'")),
            "reachability": rows("SELECT reachability FROM control_plane.trips WHERE id = %s")[0]["reachability"],
        }

    def test_the_provisioning_run_left_the_trip_without_a_companion(self) -> None:
        state = self._state()
        self.assertEqual(self.companion.installed, [])
        self.assertEqual(state["open_bindings"], [None], "the chat is routed, with no assistant behind it")
        self.assertEqual(state["reachability"], "unreachable")

    def test_reconciling_gives_the_live_trip_its_companion_without_saying_trip_ready_again(self) -> None:
        self._correct_organizer("Noa")
        result = self.worker.reconcile_companion(self.fix["trip_id"])
        state = self._state()

        self.assertTrue(result["hermes_profile"])
        self.assertEqual(len(self.companion.installed), 1)
        self.assertEqual(state["open_bindings"], [result["hermes_profile"]], "one open binding, now to the companion")
        self.assertEqual(state["reachability"], "reachable")
        self.assertEqual(state["introductions"], 1)
        self.assertEqual(state["site_ready_messages"], 1, "the site-ready message is not sent again")
        self.assertEqual(state["organizer_links"], 1)

    def test_reconciling_twice_creates_nothing_twice(self) -> None:
        self._correct_organizer("Noa")
        self.worker.reconcile_companion(self.fix["trip_id"])
        first = self._state()
        self.worker.reconcile_companion(self.fix["trip_id"])
        self.assertEqual(self._state(), first, "no second binding, introduction, token or organizer link")

    def test_an_intake_that_still_names_nobody_is_refused_and_changes_nothing(self) -> None:
        before = self._state()
        with self.assertRaises(ValueError):
            self.worker.reconcile_companion(self.fix["trip_id"])
        self.assertEqual(self._state(), before)
        self.assertEqual(self.companion.installed, [])


# AC-16a of docs/specs/sprint-10/x-backpacker-open-end.md: an open config provisions end to end.
OPEN_END_INTAKE = {
    "trip_type": {"kind": "choice", "option_id": "solo", "schema_version": 1, "other_text": None},
    "destination": {"kind": "text", "schema_version": 1, "text": "Vietnam"},
    "departure_date": {"kind": "text", "schema_version": 1, "text": "2027-03-05"},
    "return_date": {"kind": "choice", "option_id": "open", "schema_version": 1, "other_text": None},
    "travelers": {"kind": "structured", "schema_version": 1, "data": [{"name": "Dana", "name_en": "Dana", "age": 31}]},
    "phases": {"kind": "structured", "schema_version": 1, "data": [
        {"name": "Hanoi", "name_en": "Hanoi", "start": "2027-03-05", "end": "2027-03-12"},
    ]},
}


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class OpenEndedProvisionTests(unittest.TestCase):
    """The verification gate compares the deployment nonce, not the dates, so a config with no `returnDate` and no
    `totalDays` passes it. The built config is what the gateway later reads (`plan_snapshot`)."""

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.fix = setup_fixture(self.conn, intake=OPEN_END_INTAKE)
        self.deploy = FakeDeployAdapter()
        ProvisionerWorker(db_url=DB_URL, deploy=self.deploy, worker_id="test-open-end").run_once()

    def tearDown(self) -> None:
        teardown_fixture(self.conn, self.fix)

    def test_the_job_succeeds_and_the_trip_passes_the_verification_gate(self) -> None:
        job = self.conn.execute("SELECT state FROM control_plane.jobs WHERE id = %s", (self.fix["job_id"],)).fetchone()
        trip = self.conn.execute(
            "SELECT lifecycle_state FROM control_plane.trips WHERE id = %s", (self.fix["trip_id"],)).fetchone()
        self.assertEqual("succeeded", job["state"])
        self.assertEqual("ready_private", trip["lifecycle_state"], "the gate that guards ready_private let it through")

    def test_the_deployed_config_keeps_the_departure_and_has_no_end(self) -> None:
        meta = self.deploy.deployed[-1]["config"]["meta"]
        self.assertEqual("2027-03-05", meta["departure"][:10])
        self.assertIs(True, meta["openEnded"])
        self.assertNotIn("returnDate", meta)
        self.assertNotIn("totalDays", meta)
        self.assertTrue(meta["deploymentNonce"], "the gate's one identity check still has its nonce")

    def test_the_snapshot_the_gateway_reads_says_open(self) -> None:
        row = self.conn.execute(
            "SELECT plan_snapshot #> '{meta,openEnded}' AS open, plan_snapshot #>> '{meta,returnDate}' AS ret "
            "FROM control_plane.trips WHERE id = %s", (self.fix["trip_id"],)).fetchone()
        self.assertIs(True, row["open"])
        self.assertIsNone(row["ret"])


class NormalizePortalOriginTests(unittest.TestCase):
    """One list for both validators: the trip site's safePortalOrigin reads the
    same tests/fixtures/portal-origin-cases.json, so a case cannot be accepted by
    one side and refused by the other without a test going red."""

    CASES = json.loads(
        (Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "portal-origin-cases.json").read_text(encoding="utf-8")
    )["cases"]

    def test_the_shared_list_is_not_empty_either_way(self) -> None:
        self.assertGreater(len(self.CASES), 60)
        self.assertTrue(any(c["accepted"] for c in self.CASES))
        self.assertTrue(any(not c["accepted"] for c in self.CASES))

    def test_accepts_and_refuses_exactly_what_the_shared_list_says(self) -> None:
        for case in self.CASES:
            expected = case["canonical"] if case["accepted"] else None
            self.assertEqual(expected, normalize_portal_origin(case["input"]), repr(case["input"])[:60])  # type: ignore[arg-type]
