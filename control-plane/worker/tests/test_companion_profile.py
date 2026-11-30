"""Unit tests for companion_profile.py's pure mapping logic and adapters.
No database needed — build_companion_handoff reads from transform_intake()'s
OUTPUT shape (a plain dict), not from the database or raw answers.
"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

import yaml
from types import SimpleNamespace
from unittest import mock
from unittest.mock import patch

from control_plane_worker.companion_profile import (
    NullCompanionProfileAdapter,
    RenderProfileAdapter,
    _slugify_profile_name,
    build_companion_handoff,
)

BASE_CONFIG_NO_AGENT: dict = {
    "meta": {"title": "Tokyo Family Trip", "defaultLang": "en"},
    "theme": {"palette": "blue", "font": "inter", "rtlDefault": False},
    "participants": [
        {"username": "noa", "name": "Noa", "name_en": "Noa"},
    ],
}

FULL_CONFIG: dict = {
    "meta": {"title": "Tokyo Family Trip", "defaultLang": "he"},
    "theme": {"palette": "blue", "font": "inter", "rtlDefault": False},
    "participants": [
        {
            "username": "noa",
            "name": "נועה",
            "name_en": "Noa",
            "needs": [
                {"type": "dietary", "severity": "firm", "text": {"he": "צמחונית", "en": "Vegetarian"}},
            ],
        },
        {"username": "eitan", "name": "איתן", "name_en": "Eitan"},
    ],
    "agent": {
        "organizers": ["noa"],
        "name": "טל",
        "name_en": "Tal",
        "gender": "neutral",
        "tone": "warm",
        "timezone": "Asia/Tokyo",
        "proactive": {"morning_briefing": "07:30"},
        "standing_instructions": [
            {"visibility": "organizer", "text": {"he": "קצב רגוע", "en": "Easygoing pace"}},
        ],
    },
}


class BuildCompanionHandoffTests(unittest.TestCase):
    def test_returns_none_without_an_agent_block(self) -> None:
        result = build_companion_handoff(
            trip_id="trip_abc", slug="tokyo-2026", config=BASE_CONFIG_NO_AGENT,
            intake_version_id="intk_abc", intake_schema_version=2,
            intake_digest="sha256:" + "a" * 64, confirmed_at="2026-01-01T00:00:00+00:00",
            canonical_site_url="https://tokyo-2026.example",
        )
        self.assertIsNone(result)

    def test_returns_none_when_organizer_does_not_resolve_to_a_participant(self) -> None:
        config = {**FULL_CONFIG, "agent": {**FULL_CONFIG["agent"], "organizers": []}}
        result = build_companion_handoff(
            trip_id="trip_abc", slug="tokyo-2026", config=config,
            intake_version_id="intk_abc", intake_schema_version=2,
            intake_digest="sha256:" + "a" * 64, confirmed_at="2026-01-01T00:00:00+00:00",
            canonical_site_url="https://tokyo-2026.example",
        )
        self.assertIsNone(result)

    def test_builds_a_valid_handoff_for_a_full_config(self) -> None:
        result = build_companion_handoff(
            trip_id="trip_abc", slug="tokyo-kyoto-2026", config=FULL_CONFIG,
            intake_version_id="intk_abc", intake_schema_version=2,
            intake_digest="sha256:" + "a" * 64, confirmed_at="2026-01-01T00:00:00+00:00",
            canonical_site_url="https://tokyo-2026.example",
        )
        self.assertIsNotNone(result)
        assert result is not None  # narrows for the type checker
        self.assertEqual(result["schema_version"], 1)
        self.assertEqual(result["record_type"], "trip_assistant_profile_input")
        self.assertRegex(result["profile"]["name"], r"^[a-z][a-z0-9]{2,31}$")
        self.assertEqual(result["trip"]["title"], "Tokyo Family Trip")
        self.assertEqual(result["trip"]["default_language"], "he")
        self.assertEqual(result["trip"]["canonical_site_url"], "https://tokyo-2026.example")
        self.assertEqual(result["assistant"]["name"], "טל")
        self.assertEqual(result["assistant"]["gender"], "neutral")
        self.assertEqual(result["organizer"]["person_ref"], "participant:noa")
        self.assertEqual(result["organizer"]["display_name"], "נועה")
        self.assertEqual(result["source"]["intake_version_ref"], "intk_abc")
        self.assertEqual(result["source"]["intake_digest"], "sha256:" + "a" * 64)

        needs = result["interview"]["participant_needs"]
        self.assertEqual(len(needs), 1)
        self.assertEqual(needs[0]["person_ref"], "participant:noa")
        self.assertEqual(needs[0]["type"], "dietary")
        self.assertEqual(needs[0]["severity"], "firm")
        # This fixture's need carries no visibility, so it fails safe.
        self.assertEqual(needs[0]["visibility"], "organizer")
        self.assertEqual(needs[0]["status"], "confirmed")
        self.assertEqual(needs[0]["text"], {"he": "צמחונית", "en": "Vegetarian"})

    def test_needs_carry_the_organizers_sharing_choice(self) -> None:
        def handoff_visibility(value):
            need = {"type": "allergy", "severity": "critical", "text": {"he": "אגוזים", "en": "Nut allergy"}}
            if value is not None:
                need["visibility"] = value
            participants = [{**FULL_CONFIG["participants"][0], "needs": [need]}, FULL_CONFIG["participants"][1]]
            result = build_companion_handoff(
                trip_id="trip_abc", slug="tokyo-2026", config={**FULL_CONFIG, "participants": participants},
                intake_version_id="intk_abc", intake_schema_version=2,
                intake_digest="sha256:" + "a" * 64, confirmed_at="2026-01-01T00:00:00+00:00",
                canonical_site_url="https://tokyo-2026.example",
            )
            assert result is not None
            return result["interview"]["participant_needs"][0]["visibility"]

        self.assertEqual(handoff_visibility("group"), "group")
        self.assertEqual(handoff_visibility("organizer"), "organizer")
        self.assertEqual(handoff_visibility("porcupine"), "organizer")
        self.assertEqual(handoff_visibility(None), "organizer")

    def test_never_emits_a_secret_shaped_key(self) -> None:
        # profile-templates' render_profile.py already scans for this, but a
        # unit test here catches a regression before it ever reaches that
        # subprocess boundary.
        result = build_companion_handoff(
            trip_id="trip_abc", slug="tokyo-2026", config=FULL_CONFIG,
            intake_version_id="intk_abc", intake_schema_version=2,
            intake_digest="sha256:" + "a" * 64, confirmed_at="2026-01-01T00:00:00+00:00",
            canonical_site_url="https://tokyo-2026.example",
        )
        blob = json.dumps(result)
        for forbidden in ("token", "password", "secret", "api_key", "bot_token", "confirmation_code"):
            self.assertNotIn(forbidden, blob.lower())


class UnresolvedTripTypeReachesTheCompanionTests(unittest.TestCase):
    """The organizer typed a trip type that matched no option. The transformer
    marks it as an open question; this is the render the companion reads."""

    TEMPLATE = Path(__file__).resolve().parents[3] / "profile-templates" / "familytrip-companion"

    def _rendered_private_context(self, trip_type: dict) -> dict:
        import subprocess
        import sys
        import tempfile

        from control_plane_worker.transformer import transform_intake

        intake = {
            "trip_type": trip_type,
            "destination": {"kind": "text", "schema_version": 1, "text": "Japan"},
            "trip_duration": {"kind": "choice", "option_id": "two_weeks", "schema_version": 1, "other_text": None},
        }
        produced = (transform_intake(intake).get("agent") or {}).get("standing_instructions", [])
        config = {**FULL_CONFIG, "agent": {**FULL_CONFIG["agent"], "standing_instructions": produced}}
        handoff = build_companion_handoff(
            trip_id="trip_abc", slug="tokyo-2026", config=config,
            intake_version_id="intk_abc", intake_schema_version=2,
            intake_digest="sha256:" + "a" * 64, confirmed_at="2026-01-01T00:00:00+00:00",
            canonical_site_url="https://tokyo-2026.example",
        )
        assert handoff is not None
        with tempfile.TemporaryDirectory() as tmp:
            src, out = Path(tmp) / "in.json", Path(tmp) / "bundle"
            src.write_text(json.dumps(handoff))
            done = subprocess.run(
                [sys.executable, str(self.TEMPLATE / "render_profile.py"), "--input", str(src), "--output", str(out)],
                text=True, capture_output=True,
            )
            self.assertEqual(done.returncode, 0, done.stderr)
            return json.loads((out / "references" / "interview-context.private.json").read_text())

    def test_a_typed_trip_type_is_an_open_question_in_the_rendered_private_context(self) -> None:
        private = self._rendered_private_context(
            {"kind": "choice_other", "option_id": None, "schema_version": 1, "other_text": "two couples, no kids"}
        )
        asked = [i for i in private["organizer_private"]["standing_instructions"]
                 if i.get("open_question") == "trip_type"]
        self.assertEqual(len(asked), 1)
        self.assertIn("two couples, no kids", asked[0]["text"]["en"])
        self.assertEqual(asked[0]["visibility"], "organizer")

    def test_a_chosen_trip_type_renders_no_open_question(self) -> None:
        private = self._rendered_private_context(
            {"kind": "choice", "option_id": "couple", "schema_version": 1, "other_text": None}
        )
        instructions = private["organizer_private"].get("standing_instructions", [])
        self.assertEqual([i for i in instructions if i.get("open_question")], [])


class SlugifyProfileNameTests(unittest.TestCase):
    def test_strips_hyphens_and_stays_in_bounds(self) -> None:
        self.assertRegex(_slugify_profile_name("tokyo-kyoto-2026"), r"^[a-z][a-z0-9]{2,31}$")

    def test_prefixes_when_the_slug_starts_with_a_digit(self) -> None:
        name = _slugify_profile_name("2026-tokyo")
        self.assertTrue(name[0].isalpha())


class NullCompanionProfileAdapterTests(unittest.TestCase):
    def test_install_always_returns_none(self) -> None:
        self.assertIsNone(NullCompanionProfileAdapter().install({"profile": {"name": "x"}}))


class RenderProfileAdapterTests(unittest.TestCase):
    def test_install_invokes_render_profile_and_returns_the_profile_name(self) -> None:
        adapter = RenderProfileAdapter(templates_dir="/fake/templates")
        with patch("control_plane_worker.companion_profile.subprocess.run") as mock_run:
            mock_run.return_value.returncode = 0
            mock_run.return_value.stderr = ""
            mock_run.return_value.stdout = ""
            name = adapter.install({"profile": {"name": "tokyo2026"}})
        self.assertEqual(name, "tokyo2026")
        args = mock_run.call_args.args[0]
        self.assertIn("--install-profile", args)
        self.assertIn("tokyo2026", args)

    def test_install_raises_on_a_nonzero_exit(self) -> None:
        adapter = RenderProfileAdapter(templates_dir="/fake/templates")
        with patch("control_plane_worker.companion_profile.subprocess.run") as mock_run:
            mock_run.return_value.returncode = 2
            mock_run.return_value.stderr = "ERROR: refusing to overwrite existing profile"
            mock_run.return_value.stdout = ""
            with self.assertRaises(RuntimeError):
                adapter.install({"profile": {"name": "tokyo2026"}})


if __name__ == "__main__":
    unittest.main()


class SshCompanionProfileAdapterTests(unittest.TestCase):
    """The transport, and the properties that keep it a bridge rather than a
    foundation."""

    def _no_warnings(self):
        """assertNoLogs is 3.10+; the worker's CI and this Mac do not share an interpreter."""
        import contextlib
        import logging

        @contextlib.contextmanager
        def watch():
            seen = []

            class Collect(logging.Handler):
                def emit(self, record):
                    seen.append(record.getMessage())

            handler = Collect(level=logging.WARNING)
            logger = logging.getLogger("control_plane_worker.companion_profile")
            logger.addHandler(handler)
            try:
                yield
            finally:
                logger.removeHandler(handler)
            self.assertEqual(seen, [], "the adapter logged a warning it should not have")

        return watch()

    def _adapter(self, **kw):
        from control_plane_worker.companion_profile import SshCompanionProfileAdapter
        return SshCompanionProfileAdapter(
            host="host.example", user="deploy", key_path="/keys/companion", **kw
        )

    def test_it_passes_no_remote_command_at_all(self) -> None:
        # The single most important property. The key's forced command decides
        # what runs; if this argv ever grew a trailing command, a compromised
        # worker would have general host execution instead of one wrapper.
        captured = {}

        def fake_run(argv, **kwargs):
            captured["argv"] = argv
            captured["input"] = kwargs.get("input")
            return SimpleNamespace(returncode=0, stdout="INSTALLED trip-japan-2026\n", stderr="")

        with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
            self._adapter().install({"profile": {"name": "trip-japan-2026"}})

        argv = captured["argv"]
        self.assertEqual(argv[0], "ssh")
        self.assertEqual(argv[-1], "deploy@host.example",
                         "the destination must be the LAST argument — nothing after it to execute")

    def test_the_handoff_travels_on_stdin_not_in_the_command_line(self) -> None:
        # Content on argv would be visible in `ps` on the host and would invite
        # quoting bugs; the wrapper reads stdin precisely so it never has to
        # trust an argument.
        captured = {}

        def fake_run(argv, **kwargs):
            captured["argv"] = argv
            captured["input"] = kwargs.get("input")
            return SimpleNamespace(returncode=0, stdout="INSTALLED trip-x\n", stderr="")

        handoff = {"profile": {"name": "trip-x"}, "organizer": {"display_name": "ניר"}}
        with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
            self._adapter().install(handoff)

        self.assertIn("ניר", captured["input"])
        self.assertFalse(any("ניר" in part for part in captured["argv"]))

    def test_an_already_present_profile_is_a_success_not_a_failure(self) -> None:
        # A retried job after a partial success must not fail the run: the
        # profile from the earlier attempt is there and is correct.
        def fake_run(argv, **kwargs):
            return SimpleNamespace(returncode=0, stdout="ALREADY_PRESENT trip-y\n", stderr="")

        with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
            self.assertEqual(self._adapter().install({"profile": {"name": "trip-y"}}), "trip-y")

    def test_warn_lines_before_the_verdict_are_logged_and_the_outcome_is_unchanged(self) -> None:
        # #493 (AC-3): the install reports a companion that works but will not reset its conversations as
        # `WARN <CODE> <profile> <detail>` lines BEFORE the verdict. The worker logs each as a structured warning
        # and the step finishes as it did: this is the same stance as a bridge failure, the trip finishes with the
        # fact visible.
        stdout = ("WARN SESSION_RESET_INACTIVE trip-w enable_failed\n"
                  "WARN CONFIG_KEY_IGNORED trip-w session_reset.mode\n"
                  "INSTALLED trip-w\n")

        def fake_run(argv, **kwargs):
            return SimpleNamespace(returncode=0, stdout=stdout, stderr="")

        with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
            with self.assertLogs("control_plane_worker.companion_profile", level="WARNING") as logged:
                result = self._adapter().install({"profile": {"name": "trip-w"}})
        self.assertEqual(result, "trip-w")
        self.assertEqual(logged.output, [
            "WARNING:control_plane_worker.companion_profile:companion_install.warning code=SESSION_RESET_INACTIVE profile=trip-w detail=enable_failed",
            "WARNING:control_plane_worker.companion_profile:companion_install.warning code=CONFIG_KEY_IGNORED profile=trip-w detail=session_reset.mode",
        ])

    def test_a_warn_line_that_is_not_the_closed_shape_is_not_logged_and_does_not_fail_the_step(self) -> None:
        # The output is another program's: a forged or malformed line must neither reach the log as free text nor
        # change the verdict. Only a closed code, THIS profile's name and a short token pass.
        hostile = ("WARN lower_case trip-w x\n"
                   "WARN SESSION_RESET_INACTIVE someone-else enable_failed\n"
                   "WARN SESSION_RESET_INACTIVE trip-w two words\n"
                   "WARN SESSION_RESET_INACTIVE trip-w " + "a" * 200 + "\n"
                   "warn SESSION_RESET_INACTIVE trip-w enable_failed\n"
                   "INSTALLED trip-w\n")

        def fake_run(argv, **kwargs):
            return SimpleNamespace(returncode=0, stdout=hostile, stderr="")

        with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
            with self._no_warnings():
                self.assertEqual(self._adapter().install({"profile": {"name": "trip-w"}}), "trip-w")

    def test_a_clean_install_logs_nothing(self) -> None:
        def fake_run(argv, **kwargs):
            return SimpleNamespace(returncode=0, stdout="ALREADY_PRESENT trip-w\n", stderr="")

        with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
            with self._no_warnings():
                self._adapter().install({"profile": {"name": "trip-w"}})

    def test_a_failing_remote_raises_a_plain_error(self) -> None:
        # Nothing above the adapter should learn that SSH was involved — the
        # provisioner records COMPANION_INSTALL_FAILED either way, and under
        # K3s this same failure will arrive from an orchestrator.
        def fake_run(argv, **kwargs):
            return SimpleNamespace(returncode=255, stdout="", stderr="Permission denied (publickey).")

        with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
            with self.assertRaises(RuntimeError):
                self._adapter().install({"profile": {"name": "trip-z"}})

    def test_unrecognized_output_is_refused_rather_than_guessed(self) -> None:
        for stdout in ("", "ok\n", "INSTALLED\n", "SOMETHING_ELSE trip-a\n"):
            def fake_run(argv, _stdout=stdout, **kwargs):
                return SimpleNamespace(returncode=0, stdout=_stdout, stderr="")
            with self.subTest(stdout=stdout):
                with mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run):
                    with self.assertRaises(RuntimeError):
                        self._adapter().install({"profile": {"name": "trip-a"}})

    # -- #718: a companion the host could not enrol in a configured relay is a failed install -----------------------

    def _run_returning(self, returncode: int, stdout: str, stderr: str = ""):
        def fake_run(argv, **kwargs):
            return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)
        return mock.patch("control_plane_worker.companion_profile.subprocess.run", fake_run)

    def test_a_companion_left_unenrolled_with_a_relay_configured_is_a_failed_install_with_a_safe_code(self) -> None:
        # AC-1. The host exits 3 and ends RELAY_UNENROLLED <profile> <token>. The error carries the closed code and
        # the token and nothing of the host's prose, which names paths of the deployment (stderr, below).
        from control_plane_worker.companion_profile import CompanionRelayUnenrolled
        stderr = "companion-install-host: RELAY UNENROLLED trip-r: relay secret /srv/deploy/secrets/relay.key is empty\n"
        with self._run_returning(3, "WARN SESSION_RESET_INACTIVE trip-r enable_failed\nRELAY_UNENROLLED trip-r secret_empty\n", stderr):
            with self.assertRaises(CompanionRelayUnenrolled) as caught:
                self._adapter().install({"profile": {"name": "trip-r"}})
        error = caught.exception
        self.assertEqual(error.error_code, "relay_unenrolled")
        self.assertEqual((error.profile, error.reason), ("trip-r", "secret_empty"))
        self.assertIn("relay_unenrolled", str(error))
        self.assertNotIn("/srv/deploy", str(error))
        self.assertIsInstance(error, RuntimeError, "the provisioner's except Exception, and an older worker, see the same kind of failure")

    def test_the_verdict_is_believed_whatever_the_exit_code_says(self) -> None:
        # A host that prints the verdict and exits 0 (or any other code) is still telling us the companion is not enrolled.
        from control_plane_worker.companion_profile import CompanionRelayUnenrolled
        for code in (0, 1, 3):
            with self.subTest(exit=code), self._run_returning(code, "RELAY_UNENROLLED trip-r key_hook_failed\n"):
                with self.assertRaises(CompanionRelayUnenrolled):
                    self._adapter().install({"profile": {"name": "trip-r"}})

    def test_a_verdict_about_another_profile_or_in_another_shape_is_not_taken_for_this_ones(self) -> None:
        # The output is another program's. Only the closed shape for THIS request's profile is the verdict; anything
        # else is whatever it was before: a plain failure on a non-zero exit, an unrecognised result on a zero one.
        from control_plane_worker.companion_profile import CompanionRelayUnenrolled
        hostile = (
            "RELAY_UNENROLLED someone-else secret_empty",
            "RELAY_UNENROLLED trip-r Secret_Empty",
            "RELAY_UNENROLLED trip-r two words",
            "RELAY_UNENROLLED trip-r " + "a" * 80,
            "RELAY_UNENROLLED trip-r",
            "relay_unenrolled trip-r secret_empty",
        )
        for line in hostile:
            for code in (3, 0):
                with self.subTest(line=line[:40], exit=code), self._run_returning(code, line + "\n"):
                    with self.assertRaises(RuntimeError) as caught:
                        self._adapter().install({"profile": {"name": "trip-r"}})
                    self.assertNotIsInstance(caught.exception, CompanionRelayUnenrolled)

    def test_a_host_that_predates_the_verdict_is_still_a_success(self) -> None:
        # Compatibility, old host and new worker: the old script exits 0 and ends INSTALLED / ALREADY_PRESENT even when it
        # printed RELAY UNENROLLED on stderr, and the worker does not guess from that prose (a deployment with no relay at
        # all prints the same words and is correct). Case (a), a host with no relay configured, is this shape too.
        line = "companion-install-host: RELAY UNENROLLED trip-r: no relay in architecture.json (this deployment has none)\n"
        for verdict in ("INSTALLED trip-r", "ALREADY_PRESENT trip-r"):
            with self.subTest(verdict=verdict), self._run_returning(0, verdict + "\n", line):
                with self._no_warnings():
                    self.assertEqual(self._adapter().install({"profile": {"name": "trip-r"}}), "trip-r")

    def test_a_non_zero_exit_without_the_verdict_is_still_the_generic_failure(self) -> None:
        # What an OLD worker does with a NEW host's exit 3 (it knows no verdict, only "non-zero is a failed install"),
        # and what this worker does with an exit it has no verdict for: the same plain RuntimeError.
        with self._run_returning(3, "something this worker never heard of\n", "stderr text"):
            with self.assertRaisesRegex(RuntimeError, "exited 3"):
                self._adapter().install({"profile": {"name": "trip-r"}})

    def test_preflight_fails_at_startup_when_the_key_is_absent(self) -> None:
        with self.assertRaises(RuntimeError):
            self._adapter().preflight()

    def test_it_satisfies_the_same_contract_as_the_other_adapters(self) -> None:
        # The abstraction is the durable part. If this stops being substitutable
        # for RenderProfileAdapter / NullCompanionProfileAdapter, the K3s
        # implementation cannot simply replace it either.
        import inspect
        from control_plane_worker.companion_profile import (
            CompanionProfileAdapter, NullCompanionProfileAdapter, RenderProfileAdapter,
        )
        # `CompanionProfileAdapter` is a plain Protocol (not runtime_checkable),
        # so substitutability is checked structurally: same method, same
        # call shape.
        expected = inspect.signature(CompanionProfileAdapter.install)
        for cls in (NullCompanionProfileAdapter, RenderProfileAdapter, type(self._adapter())):
            with self.subTest(cls=cls.__name__):
                self.assertTrue(callable(getattr(cls, "install", None)))
                self.assertEqual(
                    list(inspect.signature(cls.install).parameters),
                    list(expected.parameters),
                    "adapters must stay interchangeable — the K3s implementation replaces this one",
                )


class CompanionOverlayTemplateTests(unittest.TestCase):
    """The rendered profile must not re-enable Hermes's own onboarding.

    Kept here rather than in the template directory because the trap is a YAML
    one and nothing else would catch it: `profile_build: off` is a YAML 1.1
    BOOLEAN, and the reader (agent/onboarding.py) accepts only the string —
    `isinstance(mode, str) and mode.lower() == "off"`. Unquoted, the setting
    parses cleanly, reads as False, falls back to the default "ask", and the
    family's first message is answered with an offer to build a user profile.
    That is what happened on 2026-09-12, and a config that looks right while
    doing nothing is exactly the failure a test is for.
    """

    OVERLAY = (
        Path(__file__).resolve().parents[3]
        / "profile-templates/familytrip-companion/templates/config.overlay.yaml.tpl"
    )

    def test_hermes_onboarding_is_off_as_a_string(self) -> None:
        overlay = yaml.safe_load(self.OVERLAY.read_text(encoding="utf-8"))
        onboarding = overlay["onboarding"]
        self.assertEqual(onboarding["profile_build"], "off")
        self.assertIsInstance(
            onboarding["profile_build"], str,
            "a bare `off` is the boolean False here, which the reader ignores",
        )
        # And the one-shot flag is spent before the profile ever speaks.
        self.assertIs(onboarding["seen"]["profile_build_offered"], True)

    def test_the_companion_is_its_own_gateway(self) -> None:
        """Hermes 0.21 serves every profile from one combined gateway unless the
        profile sets gateway.standalone; the VM's combined gateway has no relay
        settings, so a companion without the key is silently never connected
        (2026-11-13). A real boolean: a string "true" is not what Hermes reads."""
        overlay = yaml.safe_load(self.OVERLAY.read_text(encoding="utf-8"))
        self.assertIs(overlay["gateway"]["standalone"], True)

    def test_skill_manage_writes_are_staged_and_toolsets_are_unchanged(self) -> None:
        """companion-write-confinement (2026-09-29): production usage showed
        write_file/patch (zero calls, ever) and skill_manage (one call, ever —
        the companion writing itself an undesired workaround skill) have no
        legitimate use on a trip companion. `skills.write_approval: true`
        makes Hermes's own gate (tools/write_approval.py) STAGE every
        skill_manage create/edit/patch/delete/write_file/remove_file instead
        of applying it — nothing auto-approves a staged write.

        This must NOT touch disabled_toolsets: `file`, `memory`, `cronjob`
        and `skills` stay enabled so read_file/search_files/skill_view/memory
        keep working — only the WRITE actions are gated, and write_file/patch
        are a separate code path this config key does not reach (confined
        instead by HERMES_WRITE_SAFE_ROOT, set at enrollment — see
        scripts/companion-install-host.sh, not this template).
        """
        overlay = yaml.safe_load(self.OVERLAY.read_text(encoding="utf-8"))
        self.assertIs(overlay["skills"]["write_approval"], True)
        disabled = overlay["agent"]["disabled_toolsets"]
        for needed in ("file", "memory", "cronjob", "skills", "web"):
            self.assertNotIn(
                needed, disabled,
                "the gate stages skill writes; it must not disable the toolsets "
                "the companion reads through",
            )
        # #547 adds desktop/browser control and connector install to the deny list; 2026-11-28 adds
        # `delegation` (its async result never reaches a chat behind the relay). Nothing else.
        self.assertEqual(
            disabled,
            ["terminal", "code_execution", "computer_use", "browser", "connections", "delegation"],
        )

