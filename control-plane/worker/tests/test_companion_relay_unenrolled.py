"""#718, worker side, end to end: a companion the install host could not enrol in a configured relay is a failed step.

`SshCompanionProfileAdapter.install()` is the REAL adapter here, with only the ssh subprocess replaced by the host's
answer, and the provisioner is the real one on a real database. What it proves: a host that says
`RELAY_UNENROLLED <profile> <token>` (exit 3) leaves the trip `unreachable` with the existing reason
COMPANION_INSTALL_FAILED (the step's failure path; no new channel), carries the closed code `relay_unenrolled` in the
log record, and never carries the host's prose (which names paths of the deployment). And the old shape, INSTALLED with
exit 0 (a host that predates the verdict, or a deployment with no relay), is still a success.
"""
from __future__ import annotations

import unittest
from types import SimpleNamespace
from unittest import mock

import psycopg
from psycopg.rows import dict_row

from control_plane_worker.companion_profile import SshCompanionProfileAdapter
from control_plane_worker.provisioner import ProvisionerWorker
from tests.test_provisioner import (
    DB_URL, FULL_NAME_ORGANIZER_INTAKE, SKIP, FakeDeployAdapter, rnd, run_test_migrations, setup_fixture,
    sha256, teardown_fixture,
)

HOST_PROSE = "companion-install-host: RELAY UNENROLLED %s: relay secret file /srv/deploy/secrets/relay.key is empty\n"


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class RelayUnenrolledStep(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def _reachability(self, trip_id: str) -> tuple[str, str | None]:
        row = self.conn.execute(
            "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = %s", (trip_id,)
        ).fetchone()
        return row["reachability"], row["unreachable_reason"]

    def _with_chat(self, fix: dict) -> None:
        chat_id = "830000" + rnd(3)
        with self.conn.transaction():
            self.conn.execute(
                """INSERT INTO control_plane.user_identities
                     (id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at)
                   VALUES (%s, %s, 'telegram', %s, %s, now())""",
                (f"idnt_{rnd()}", fix["user_id"], sha256(chat_id), chat_id),
            )

    def _cleanup(self, fix: dict) -> None:
        self.conn.rollback()
        with self.conn.transaction():
            self.conn.execute("DELETE FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", (fix["trip_id"],))
            self.conn.execute(
                "DELETE FROM control_plane.user_identities WHERE user_id = %s AND provider = 'telegram'", (fix["user_id"],)
            )
        teardown_fixture(self.conn, fix)

    def test_a_companion_the_host_could_not_enrol_fails_the_step_through_the_existing_path(self) -> None:
        def verdict_for(name: str) -> str:
            return f"RELAY_UNENROLLED {name} secret_empty\n"

        fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        self._with_chat(fix)
        seen: dict = {}

        def host(argv, **kwargs):
            import json
            name = json.loads(kwargs["input"])["profile"]["name"]
            seen["name"] = name
            return SimpleNamespace(returncode=3, stdout=verdict_for(name), stderr=HOST_PROSE % name)

        adapter = SshCompanionProfileAdapter(host="host.example", user="deploy", key_path="/keys/companion")
        try:
            with mock.patch("control_plane_worker.companion_profile.subprocess.run", host):
                with self.assertLogs("control_plane_worker.provisioner", level="WARNING") as logged:
                    ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-718-fail", companion=adapter).run_once()
            self.assertEqual(self._reachability(fix["trip_id"]), ("unreachable", "COMPANION_INSTALL_FAILED"))
            text = "\n".join(logged.output)
            self.assertIn("provisioner.companion_profile_failed", text)
            self.assertIn("relay_unenrolled", text, "the safe code reaches the record an operator reads")
            self.assertIn("secret_empty", text)
            self.assertNotIn("/srv/deploy", text, "the host's prose names paths of the deployment and never reaches the record")
        finally:
            self._cleanup(fix)

    def test_a_host_that_still_ends_installed_is_still_a_success(self) -> None:
        # No relay configured (case a), or a host that predates the verdict: exit 0, INSTALLED, the stderr line is informational.
        fix = setup_fixture(self.conn, intake=FULL_NAME_ORGANIZER_INTAKE)
        self._with_chat(fix)

        def host(argv, **kwargs):
            import json
            name = json.loads(kwargs["input"])["profile"]["name"]
            return SimpleNamespace(returncode=0, stdout=f"INSTALLED {name}\n", stderr=HOST_PROSE % name)

        adapter = SshCompanionProfileAdapter(host="host.example", user="deploy", key_path="/keys/companion")
        try:
            with mock.patch("control_plane_worker.companion_profile.subprocess.run", host):
                ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-718-ok", companion=adapter).run_once()
            reachability, reason = self._reachability(fix["trip_id"])
            self.assertNotEqual(reason, "COMPANION_INSTALL_FAILED")
        finally:
            self._cleanup(fix)


if __name__ == "__main__":
    unittest.main()
