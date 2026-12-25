"""scripts/companion-install-host.sh — merge_overlay fills in MCP servers a profile lacks, one server at a time.

`merge_overlay` used to be a shallow merge: `merged = dict(overlay); merged.update(existing)`. An existing profile's
whole `mcp_servers` block therefore won as one piece, so a companion that had only the trip-site server (`trip-mcp`)
never got the overlay's `trip-control` (the companion-control line to the control plane, authenticated by the
COMPANION_CONTROL_TOKEN reference that Hermes expands from the profile's own .env). Its tools (render_map, renaming
the assistant) were unreachable although the server was up.

The rule these tests pin: `mcp_servers` is merged per server. A server the overlay carries and the profile lacks is
added (a copy, not the overlay's own object); a server the profile already has is never touched, down to its key
order; every other top-level key still lets the existing profile win. The merge runs through the real script (the
`ALREADY_PRESENT` path, which merges the overlay file that sits in the profile) with the overlay the real renderer
writes, in a sandboxed HOME. Names here are invented.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trusted_python  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "companion-install-host.sh"
FAMILYTRIP = REPO / "profile-templates" / "familytrip-companion"
NAME = "demo-trip"
# What stands in for the profile's .env token. It must never be read into, or appear in, the merged config.
SENTINEL_TOKEN = "sentinel-token-value-9f3c1d"
TRIP_MCP = {"transport": "sse", "url": "http://trip-site.invalid:8080/mcp/sse"}


def dump(node: object) -> str:
    return yaml.safe_dump(node, sort_keys=False, allow_unicode=True)


class OverlayMcpServers(unittest.TestCase):
    overlay_text: str

    @classmethod
    def setUpClass(cls) -> None:
        cls._render = tempfile.TemporaryDirectory()
        out = Path(cls._render.name) / "out"
        done = subprocess.run([sys.executable, str(FAMILYTRIP / "render_profile.py"), "--input",
                               str(FAMILYTRIP / "example.handoff.json"), "--output", str(out)],
                              capture_output=True, text=True)
        assert done.returncode == 0, done.stderr
        cls.overlay_text = (out / "config.overlay.yaml").read_text()
        cls.overlay = yaml.safe_load(cls.overlay_text)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._render.cleanup()

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.home = root / "home"
        self.home.mkdir()
        self.trust_env = trusted_python.install(self.home)
        self.bin = root / "bin"
        self.bin.mkdir()
        for tool, body in (("hermes", '#!/bin/sh\n[ "$3 $4" = "plugins list" ] && { echo "enabled      user     0.2.0    '
                                      'hermes-session-reset-policy"; echo "enabled      user     1.0.0    '
                                      'hermes-private-conversation-guard"; }\nexit 0\n'),
                           ("launchctl", "#!/bin/sh\nexit 0\n")):
            (self.bin / tool).write_text(body)
            (self.bin / tool).chmod(0o755)
        (self.bin / "python3").symlink_to(sys.executable)
        self.profile = self.home / ".hermes" / "profiles" / NAME
        self.profile.mkdir(parents=True)
        (self.profile / "config.overlay.yaml").write_text(self.overlay_text)
        (self.profile / ".env").write_text(f"COMPANION_CONTROL_TOKEN={SENTINEL_TOKEN}\n")

    def write_config(self, cfg: object) -> None:
        (self.profile / "config.yaml").write_text(cfg if isinstance(cfg, str) else dump(cfg))

    def run_install(self) -> subprocess.CompletedProcess:
        env = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin",
               "KINERARY_ARCHITECTURE_PROFILE": str(self.home / "none.json")}
        done = subprocess.run(["bash", str(SCRIPT)], input=json.dumps({"profile": {"name": NAME}}),
                              capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual(0, done.returncode, done.stderr)
        self.assertEqual(f"ALREADY_PRESENT {NAME}", done.stdout.strip(), done.stderr)
        return done

    def config(self) -> dict:
        return yaml.safe_load((self.profile / "config.yaml").read_text())

    def overlay_server(self, name: str) -> dict:
        return self.overlay["mcp_servers"][name]


class TheOverlayCarriesTheControlServer(OverlayMcpServers):
    def test_the_overlay_has_trip_control_and_refers_to_the_token_by_name(self) -> None:
        server = self.overlay_server("trip-control")
        self.assertEqual("Bearer ${COMPANION_CONTROL_TOKEN}", server["headers"]["Authorization"])


class ServersAreMergedOneByOne(OverlayMcpServers):
    def test_a_profile_with_only_trip_mcp_gains_trip_control_and_keeps_trip_mcp_byte_for_byte(self) -> None:
        self.write_config({"model": {"default": "own-model"}, "mcp_servers": {"trip-mcp": dict(TRIP_MCP)}})
        self.run_install()
        servers = self.config()["mcp_servers"]
        self.assertEqual(["trip-mcp", "trip-control"], list(servers), "added after what the profile already had")
        self.assertEqual(self.overlay_server("trip-control"), servers["trip-control"])
        self.assertEqual(dump(TRIP_MCP), dump(servers["trip-mcp"]))

    def test_a_trip_control_the_profile_already_has_is_not_touched(self) -> None:
        own = {"url": "http://elsewhere.invalid:9/sse", "transport": "sse",
               "headers": {"X-Own": "kept", "Authorization": "Bearer ${MY_OWN_TOKEN}"},
               "tools": {"include": ["rename_assistant"]}, "timeout": 7}
        self.write_config({"mcp_servers": {"trip-control": dict(own), "trip-mcp": dict(TRIP_MCP)}})
        self.run_install()
        servers = self.config()["mcp_servers"]
        self.assertEqual(["trip-control", "trip-mcp"], list(servers))
        self.assertEqual(dump(own), dump(servers["trip-control"]), "URL, headers, filters, key order: all the profile's")

    def test_a_customised_trip_mcp_is_kept_whole(self) -> None:
        custom = {"transport": "sse", "url": "http://trip-site.invalid:8080/mcp/sse",
                  "headers": {"Authorization": "Bearer ${TRIP_SITE_KEY}"}, "env": {"A": "1"},
                  "tools": {"exclude": ["delete_everything"]}}
        self.write_config({"mcp_servers": {"trip-mcp": dict(custom)}})
        self.run_install()
        servers = self.config()["mcp_servers"]
        self.assertEqual(dump(custom), dump(servers["trip-mcp"]))
        self.assertIn("trip-control", servers)

    def test_a_server_only_the_profile_has_stays(self) -> None:
        self.write_config({"mcp_servers": {"their-own": {"command": "their-tool", "args": ["--x"]}}})
        self.run_install()
        servers = self.config()["mcp_servers"]
        self.assertEqual({"command": "their-tool", "args": ["--x"]}, servers["their-own"])
        self.assertIn("trip-control", servers)

    def test_the_overlays_placeholder_server_is_still_never_written(self) -> None:
        self.write_config({"mcp_servers": {"their-own": {"command": "x"}}})
        self.run_install()
        self.assertNotIn("SET_VIA_SECURE_CONFIG", (self.profile / "config.yaml").read_text())
        self.assertNotIn("trip-mcp", self.config()["mcp_servers"], "the bridge writes that one, with a real URL")

    def test_a_profile_that_dropped_trip_control_gets_it_back(self) -> None:
        """Said plainly, not endorsed: there is no opt-out. A server the overlay carries is one every companion has."""
        self.write_config({"mcp_servers": {"trip-mcp": dict(TRIP_MCP)}})
        self.run_install()
        cfg = self.config()
        del cfg["mcp_servers"]["trip-control"]
        self.write_config(cfg)
        self.run_install()
        self.assertIn("trip-control", self.config()["mcp_servers"])


class AnMcpServersBlockThatIsNotAFullMapping(OverlayMcpServers):
    def test_a_missing_block_is_filled_from_the_overlay(self) -> None:
        self.write_config({"model": {"default": "own-model"}})
        self.run_install()
        self.assertEqual(["trip-control"], list(self.config()["mcp_servers"]))

    def test_a_null_block_counts_as_empty_and_is_filled(self) -> None:
        # `mcp_servers:` with every entry commented out parses to null.
        self.write_config("model:\n  default: own-model\nmcp_servers:\n  # trip-mcp: later\n")
        self.assertIsNone(self.config()["mcp_servers"])
        self.run_install()
        self.assertEqual(["trip-control"], list(self.config()["mcp_servers"]))
        self.assertEqual("own-model", self.config()["model"]["default"])

    def test_an_empty_mapping_is_filled(self) -> None:
        self.write_config({"mcp_servers": {}})
        self.run_install()
        self.assertEqual(["trip-control"], list(self.config()["mcp_servers"]))

    def test_a_block_that_is_not_a_mapping_is_left_alone_and_said_so(self) -> None:
        for odd in (["trip-mcp"], "trip-mcp", 3):
            with self.subTest(odd=odd):
                self.write_config({"model": {"default": "own-model"}, "mcp_servers": odd})
                done = self.run_install()
                self.assertEqual(odd, self.config()["mcp_servers"], "a shape nobody can reason about is not rewritten")
                self.assertEqual("own-model", self.config()["model"]["default"])
                self.assertIn("mcp_servers", done.stderr)
                self.assertIn("not a mapping", done.stderr)
                self.assertNotIn("Traceback", done.stderr)


class EverythingElseStillLetsTheProfileWin(OverlayMcpServers):
    def test_other_top_level_keys_are_not_merged_into(self) -> None:
        own = {"model": {"default": "own-model", "provider": "own-provider"},
               "agent": {"max_turns": 3},
               "mcp_servers": {"trip-mcp": dict(TRIP_MCP)}}
        self.write_config(own)
        self.run_install()
        cfg = self.config()
        self.assertEqual(own["model"], cfg["model"])
        self.assertEqual({"max_turns": 3}, cfg["agent"], "a block the profile has is its own: no key is added to it")
        # and a key the profile lacks is filled from the overlay, as before
        self.assertEqual(self.overlay["fallback_providers"], cfg["fallback_providers"])

    def test_no_config_at_all_gets_the_overlay_as_before(self) -> None:
        self.run_install()
        cfg = self.config()
        self.assertEqual(self.overlay["model"], cfg["model"])
        self.assertEqual(["trip-control"], list(cfg["mcp_servers"]))


class TheMergeIsSafeToRepeatAndKeepsSecretsOut(OverlayMcpServers):
    def test_a_second_run_changes_nothing_and_adds_nothing(self) -> None:
        self.write_config({"mcp_servers": {"trip-mcp": dict(TRIP_MCP)}})
        first = self.run_install()
        after_first = (self.profile / "config.yaml").read_bytes()
        self.assertIn("trip-control", first.stderr, "the run that adds a server names it")
        second = self.run_install()
        self.assertEqual(after_first, (self.profile / "config.yaml").read_bytes())
        self.assertNotIn("added mcp_servers", second.stderr)

    def test_the_added_server_is_a_copy_not_the_overlays_own_object(self) -> None:
        # One object reachable twice would be written as a YAML anchor and alias.
        self.write_config({"mcp_servers": {"trip-mcp": dict(TRIP_MCP)}})
        self.run_install()
        text = (self.profile / "config.yaml").read_text()
        self.assertIsNone(re.search(r"[&*]id\d+", text), text)

    def test_no_token_value_is_in_the_config_or_on_any_output(self) -> None:
        self.write_config({"mcp_servers": {"trip-mcp": dict(TRIP_MCP)}})
        done = self.run_install()
        text = (self.profile / "config.yaml").read_text()
        self.assertNotIn(SENTINEL_TOKEN, text + done.stdout + done.stderr)
        self.assertIn("Bearer ${COMPANION_CONTROL_TOKEN}", yaml.safe_load(text)["mcp_servers"]["trip-control"]["headers"]["Authorization"])
        for header in re.findall(r"Bearer (\S+)", text):
            self.assertRegex(header, r"^\$\{[A-Z_]+\}$", "an Authorization value is a reference, never a literal")
        self.assertEqual(f"COMPANION_CONTROL_TOKEN={SENTINEL_TOKEN}\n", (self.profile / ".env").read_text(),
                         ".env is the profile's own and is not read or rewritten by the merge")


if __name__ == "__main__":
    unittest.main()
