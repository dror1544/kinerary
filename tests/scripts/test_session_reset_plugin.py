"""The vendored session-reset plugin (.agents/hermes-plugins/session-reset-policy/), #493.

Three things are asserted here, and each exists because the plugin can fail
SILENTLY: every Hermes call inside it is wrapped in a `try/except` that returns
None, and Hermes itself stops warning about a retired `session_reset` block the
moment the plugin is merely *enabled*. A plugin that is enabled and does nothing
looks exactly like a plugin that works.

  1. The vendored files are the reviewed files: `PIN` records a digest of what
     the install copies, and a changed byte fails here until the PIN is updated
     (which is the moment to repeat the source review).
  2. The security read the spec requires (no network, no writes outside the
     session store, no tool registration, no message text in a log) is held by
     a static check of the module, so a later edit cannot quietly break it.
  3. It RESETS, against Hermes' real SessionStore, in the topology this
     deployment runs: one gateway process per companion (HERMES_HOME is the
     profile's own directory) with the relay stamping `source.profile` on every
     event. Unpatched upstream resets in the multiplexed shape and never in this
     one (the profile's config is looked up at `<home>/profiles/<name>`, which
     does not exist when the home already IS the profile). Part 3 needs a Hermes
     install on this machine and is skipped without one; parts 1 and 2 always run.
"""
from __future__ import annotations

import ast
import hashlib
import json
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PLUGIN = REPO / ".agents" / "hermes-plugins" / "session-reset-policy"
INSTALLED_FILES = ("__init__.py", "plugin.yaml", "LICENSE")
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"


def tree_digest(directory: Path) -> str:
    """The digest `PIN` records and the installer checks: names and bytes of the installed files."""
    h = hashlib.sha256()
    for name in INSTALLED_FILES:
        h.update(name.encode() + b"\0")
        h.update((directory / name).read_bytes() + b"\0")
    return h.hexdigest()


def read_pin() -> dict:
    out = {}
    for line in (PLUGIN / "PIN").read_text().splitlines():
        if line.strip() and not line.lstrip().startswith("#") and "=" in line:
            k, _, v = line.partition("=")
            out[k.strip()] = v.strip()
    return out


class VendoredFilesAreTheReviewedFiles(unittest.TestCase):
    def test_pin_names_the_upstream_commit_and_the_files_digest(self) -> None:
        pin = read_pin()
        self.assertEqual(pin["repo"], "https://github.com/fastfinge/hermes-session-reset-policy")
        self.assertEqual(pin["sha"], "bb618e082318fef69d388ae2ceae29e914ea36b8")
        self.assertEqual(pin["version"], "0.2.0")
        self.assertEqual(
            pin["files_sha256"], tree_digest(PLUGIN),
            "the vendored plugin changed since it was reviewed: repeat the source review "
            "(spec 493, Security and boundary notes), then update PIN's files_sha256",
        )

    def test_the_licence_travels_with_the_code(self) -> None:
        self.assertIn("Permission is hereby granted, free of charge", (PLUGIN / "LICENSE").read_text())

    def test_the_manifest_declares_one_hook_and_no_tools(self) -> None:
        manifest = (PLUGIN / "plugin.yaml").read_text()
        self.assertIn("name: hermes-session-reset-policy", manifest)
        self.assertIn("provides_hooks:\n  - pre_gateway_dispatch", manifest)
        self.assertNotIn("provides_tools", manifest)


class TheSecurityReadIsHeldByAStaticCheck(unittest.TestCase):
    """Spec 493: no network, no writes outside the session store, no tool registration, no message text in a log."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.source = (PLUGIN / "__init__.py").read_text()
        cls.tree = ast.parse(cls.source)

    def imported_modules(self) -> set[str]:
        mods: set[str] = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Import):
                mods.update(a.name for a in node.names)
            elif isinstance(node, ast.ImportFrom):
                mods.add(node.module or "")
        return mods

    def test_imports_are_stdlib_time_and_typing_plus_two_hermes_lookups(self) -> None:
        self.assertEqual(
            self.imported_modules(),
            {"__future__", "logging", "datetime", "pathlib", "typing", "hermes_constants", "hermes_cli.config"},
            "a new import is a new capability: no socket/http/subprocess/os is allowed, so review it",
        )

    def test_no_file_or_process_or_network_call_is_made_by_name(self) -> None:
        called: set[str] = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call):
                f = node.func
                called.add(f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else "")
        for banned in ("open", "write_text", "write_bytes", "unlink", "mkdir", "rename", "system",
                       "Popen", "run", "urlopen", "connect", "post", "exec", "eval",
                       "register_tool", "register_command", "register_cli_command", "register_platform"):
            self.assertNotIn(banned, called, f"the plugin calls {banned}()")

    def test_it_registers_exactly_one_hook(self) -> None:
        registrations = [n for n in ast.walk(self.tree) if isinstance(n, ast.Attribute) and n.attr.startswith("register_")]
        self.assertEqual([r.attr for r in registrations], ["register_hook"])
        self.assertIn('ctx.register_hook("pre_gateway_dispatch", _maybe_reset)', self.source)

    def test_the_only_stores_it_writes_through_are_the_session_stores_own(self) -> None:
        writes = sorted({n.func.attr for n in ast.walk(self.tree)
                         if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
                         and n.func.attr in ("set_session_metadata", "reset_session")})
        self.assertEqual(writes, ["reset_session", "set_session_metadata"])

    def test_no_log_call_mentions_the_message_text(self) -> None:
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) \
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == "logger":
                rendered = ast.dump(node)
                for word in ("text", "content", "message", "body"):
                    self.assertNotIn(f"attr='{word}'", rendered, f"a log call touches .{word}")
                    self.assertNotIn(f"id='{word}'", rendered, f"a log call passes {word}")


# A driver that runs INSIDE Hermes' interpreter, against Hermes' real SessionStore. Each case gets a fresh store.
DRIVER = textwrap.dedent('''
    import json, sys, tempfile, types, importlib.util
    from datetime import datetime, timedelta
    from pathlib import Path
    sys.path.insert(0, sys.argv[1])
    spec = importlib.util.spec_from_file_location("srp", sys.argv[2])
    srp = importlib.util.module_from_spec(spec); spec.loader.exec_module(srp)
    from gateway.config import GatewayConfig, Platform
    from gateway.session import SessionStore, SessionSource

    def case(profile, hours_since_user, in_flight=False):
        store = SessionStore(sessions_dir=Path(tempfile.mkdtemp()), config=GatewayConfig())
        store._db = None
        source = SessionSource(platform=Platform.TELEGRAM, chat_id="c1", chat_type="group", user_id="u1", profile=profile)
        store.get_or_create_session(source)
        key = store._generate_session_key(source)
        stamp = (datetime.now() - timedelta(hours=hours_since_user)).isoformat()
        store.set_session_metadata(key, srp._META_KEY, stamp)
        if in_flight:
            store._update_entry(key, lambda e: setattr(e, "active_turn_token", "turn-1"))
        before = store.lookup_by_session_key(key).session_id
        gateway = types.SimpleNamespace(_session_key_for_source=store._generate_session_key)
        result = srp._maybe_reset(types.SimpleNamespace(source=source), gateway, store)
        after = store.lookup_by_session_key(key).session_id
        return {"reset": before != after, "dispatch_untouched": result is None}

    out = {name: case(*args) for name, args in json.loads(sys.argv[3]).items()}
    print("RESULT" + json.dumps(out))
''')


def run_driver(mode: str, config_yaml: str, cases: dict, extra_env: dict | None = None) -> dict:
    """`mode`: "standalone" = HERMES_HOME is the profile's own directory; "multiplexed" = HERMES_HOME is the root."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "root"
        profile_home = root / "profiles" / "p1"
        profile_home.mkdir(parents=True)
        (profile_home / "config.yaml").write_text(config_yaml)
        home = profile_home if mode == "standalone" else root
        driver = Path(tmp) / "driver.py"
        driver.write_text(DRIVER)
        env = {"PATH": "/usr/bin:/bin", "HOME": tmp, "TMPDIR": tmp, "HERMES_HOME": str(home), **(extra_env or {})}
        done = subprocess.run(
            [str(HERMES_PY), "-I", str(driver), str(HERMES_ROOT), str(PLUGIN / "__init__.py"), json.dumps(cases)],
            capture_output=True, text=True, env=env, timeout=120,
        )
        assert done.returncode == 0, done.stderr[-1500:]
        return json.loads(done.stdout.split("RESULT", 1)[1])


BOTH = "session_reset:\n  mode: both\n  at_hour: 4\n  idle_minutes: 1440\n  notify: false\n"


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the static checks above still run")
class ItResetsInTheTopologyThisDeploymentRuns(unittest.TestCase):
    def test_a_companion_gateway_resets_a_conversation_idle_past_the_window(self) -> None:
        """One gateway per companion: HERMES_HOME is the profile's own directory and the relay stamps source.profile."""
        got = run_driver("standalone", BOTH, {
            "stamped_profile_idle_30h": ["p1", 30],
            "unstamped_profile_idle_30h": [None, 30],
            "stamped_profile_idle_1h": ["p1", 1],
        })
        self.assertTrue(got["stamped_profile_idle_30h"]["reset"],
                        "the plugin is enabled and silent: this is the unpatched upstream behaviour in this topology")
        self.assertTrue(got["unstamped_profile_idle_30h"]["reset"])
        self.assertFalse(got["stamped_profile_idle_1h"]["reset"], "a conversation still inside the window must continue")

    def test_a_multiplexed_gateway_still_resets_per_profile(self) -> None:
        """The upstream shape (HERMES_HOME is the root, the profile is named by the event) must keep working."""
        got = run_driver("multiplexed", BOTH, {"stamped_profile_idle_30h": ["p1", 30]})
        self.assertTrue(got["stamped_profile_idle_30h"]["reset"])

    def test_a_turn_in_flight_is_never_cut(self) -> None:
        got = run_driver("standalone", BOTH, {"in_flight": ["p1", 30, True]})
        self.assertFalse(got["in_flight"]["reset"])

    def test_mode_none_and_a_missing_block_do_nothing(self) -> None:
        self.assertFalse(run_driver("standalone", "session_reset:\n  mode: none\n", {"c": ["p1", 30]})["c"]["reset"])
        self.assertFalse(run_driver("standalone", "model:\n  default: x\n", {"c": ["p1", 30]})["c"]["reset"])

    def test_dispatch_is_never_altered_so_nothing_is_announced_in_the_chat(self) -> None:
        """notify: false is read by nobody; the plugin returns None, so the gateway sends no line of its own."""
        got = run_driver("standalone", BOTH, {"c": ["p1", 30]})
        self.assertTrue(got["c"]["reset"])
        self.assertTrue(got["c"]["dispatch_untouched"])

    def test_the_daily_boundary_resets_a_conversation_started_before_it(self) -> None:
        daily = "session_reset:\n  mode: daily\n  at_hour: {h}\n"
        from datetime import datetime
        hour = (datetime.now().hour + 1) % 24  # the most recent occurrence is within the last 24 h
        got = run_driver("standalone", daily.format(h=hour), {"c": ["p1", 30]})
        self.assertTrue(got["c"]["reset"])


if __name__ == "__main__":
    unittest.main()
