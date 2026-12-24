"""The private-conversation guard plugin (.agents/hermes-plugins/private-conversation-guard/), #915 S3 follow-up.

A private conversation on the web chat is a companion session of its own, whose thread is `conv-<id>`
(control-plane/api/src/relay/web/private-scope.ts). The relay refuses an outbound send that is not an answer to
that conversation's turn, but it cannot see a tool that speaks elsewhere: a scheduled job, a message to the trip's
Telegram group, an update mirrored to the site. This plugin is the companion's own side of that rule: in a turn
whose session thread is `conv-<id>` it BLOCKS those tools, with a message the companion can relay in plain words.

Four things are asserted:

  1. The vendored files are the reviewed files (`PIN` digest, same algorithm as the installer's), the list the
     installer reads names the plugin, and the manifest declares one hook and no tools.
  2. A static read of the module: nothing but the stdlib and one Hermes lookup is imported; it makes no network, file
     or process call; it registers exactly one hook; no log call touches the tool's arguments (they hold the words
     of a private conversation).
  3. The decision, against a stand-in for Hermes' session context: block on `conv-N`, allow on the room, with no
     thread, on Telegram, on a thread this relay never makes; the read-only cron action passes; and nothing it
     cannot read ever raises (a guard that raises makes Hermes veto EVERY tool, plugins_dispatch.py).
  4. It works INSIDE Hermes: loaded the way the installer installs it (copied into a profile's plugins directory and
     enabled in its config), through Hermes' own `pre_tool_call` dispatch, with the session variables bound the way
     the gateway binds them. Part 4 needs a Hermes install on this machine and is skipped without one.
"""
from __future__ import annotations

import ast
import contextlib
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import textwrap
import types
import unittest
import importlib.util
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PLUGIN = REPO / ".agents" / "hermes-plugins" / "private-conversation-guard"
PLUGIN_NAME = "hermes-private-conversation-guard"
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
    def test_pin_digest_matches_what_the_installer_copies(self) -> None:
        self.assertEqual(
            read_pin()["files_sha256"], tree_digest(PLUGIN),
            "the plugin changed since it was reviewed: repeat the review (README.md), then update PIN's files_sha256",
        )

    def test_the_installers_own_digest_agrees(self) -> None:
        """scripts/companion-install-host.sh `plugin_digest` is a second implementation of the same digest."""
        text = (REPO / "scripts" / "companion-install-host.sh").read_text()
        self.assertIn('for n in ("__init__.py", "plugin.yaml", "LICENSE")', text, "the installer's file set changed")

    def test_the_install_list_names_it_and_the_manifest_matches(self) -> None:
        listed = [l.strip() for l in (REPO / "profile-templates/familytrip-companion/hermes-plugins.txt").read_text().splitlines()
                  if l.strip() and not l.lstrip().startswith("#")]
        self.assertIn(PLUGIN_NAME, listed)
        manifest = (PLUGIN / "plugin.yaml").read_text()
        self.assertIn(f"name: {PLUGIN_NAME}", manifest.split("\n"))
        self.assertIn("provides_hooks:\n  - pre_tool_call", manifest)
        self.assertNotIn("provides_tools", manifest)

    def test_a_licence_travels_with_the_code(self) -> None:
        self.assertIn("Permission is hereby granted, free of charge", (PLUGIN / "LICENSE").read_text())

    def test_pin_says_it_is_first_party(self) -> None:
        pin = read_pin()
        self.assertIn("first-party", pin["repo"])
        self.assertRegex(pin["sha"], r"^[0-9a-f]{40}$", "hermes-mirror.test.ts AC-6 wants a 40-hex sha in every PIN")


class TheSecurityReadIsHeldByAStaticCheck(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.source = (PLUGIN / "__init__.py").read_text()
        cls.tree = ast.parse(cls.source)

    def test_imports_are_stdlib_plus_the_one_session_lookup(self) -> None:
        mods: set[str] = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Import):
                mods.update(a.name for a in node.names)
            elif isinstance(node, ast.ImportFrom):
                mods.add(node.module or "")
        self.assertEqual(mods, {"__future__", "logging", "re", "typing", "gateway.session_context"},
                         "a new import is a new capability: review it")

    def test_no_file_process_or_network_call_is_made(self) -> None:
        called: set[str] = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call):
                f = node.func
                called.add(f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else "")
        for banned in ("open", "write_text", "write_bytes", "unlink", "mkdir", "system", "Popen", "run", "urlopen",
                       "connect", "post", "exec", "eval", "register_tool", "register_command", "register_cli_command"):
            self.assertNotIn(banned, called, f"the plugin calls {banned}()")

    def test_it_registers_exactly_one_hook(self) -> None:
        regs = [n.attr for n in ast.walk(self.tree) if isinstance(n, ast.Attribute) and n.attr.startswith("register_")]
        self.assertEqual(regs, ["register_hook"])
        self.assertIn('ctx.register_hook("pre_tool_call", _guard)', self.source)

    def test_no_log_call_touches_the_arguments(self) -> None:
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) \
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == "logger":
                rendered = ast.dump(node)
                for word in ("args", "text", "content", "body", "prompt"):
                    self.assertNotIn(f"id='{word}'", rendered, f"a log call passes {word}")


def load_plugin():
    """The module. It imports Hermes' session lookup only when a decision is made, so `session()` is what a test binds."""
    spec = importlib.util.spec_from_file_location("private_conversation_guard_under_test", PLUGIN / "__init__.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@contextlib.contextmanager
def session(env: dict | None, *, import_fails: bool = False):
    """A stand-in for `gateway.session_context` that answers from `env`, or one that cannot be imported."""
    saved = {k: sys.modules.get(k) for k in ("gateway", "gateway.session_context")}
    for k in saved:
        sys.modules.pop(k, None)
    if import_fails:
        sys.modules["gateway"] = None  # an import of gateway.* now raises ImportError
    else:
        pkg = types.ModuleType("gateway")
        mod = types.ModuleType("gateway.session_context")
        mod.get_session_env = lambda name, default="": (env or {}).get(name, default)
        pkg.session_context = mod
        sys.modules["gateway"], sys.modules["gateway.session_context"] = pkg, mod
    try:
        yield
    finally:
        for k, v in saved.items():
            sys.modules.pop(k, None)
            if v is not None:
                sys.modules[k] = v


CRON = "cronjob_manage"
TRIP = "mcp__trip_mcp__"


class TheDecision(unittest.TestCase):
    def guard(self, tool: str, args: dict | None, thread: str | None, **extra):
        env = {"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_ID": "-100123"}
        if thread is not None:
            env["HERMES_SESSION_THREAD_ID"] = thread
        env.update(extra)
        with session(env):
            return load_plugin()._guard(tool_name=tool, args=args, session_id="s", turn_id="t", tool_call_id="c")

    def assertBlocked(self, result) -> None:
        self.assertIsInstance(result, dict)
        self.assertEqual(result["action"], "block")
        message = result["message"]
        self.assertTrue(message and isinstance(message, str))
        # What the companion relays to a member: plain words, the way back, and no machinery.
        self.assertIn("private conversation", message)
        self.assertIn("Back to everyone", message)
        for jargon in ("cron", "tool", "mcp", "plugin", "hook", "relay", "conv-"):
            self.assertNotIn(jargon, message.lower(), f"the block message says '{jargon}'")

    def test_every_scheduling_change_is_blocked_in_a_private_conversation(self) -> None:
        for action in ("create", "update", "pause", "resume", "remove", "run"):
            with self.subTest(action=action):
                self.assertBlocked(self.guard(CRON, {"action": action, "schedule": "0 9 * * *", "prompt": "hi"}, "conv-7"))

    def test_listing_the_scheduled_jobs_passes(self) -> None:
        self.assertIsNone(self.guard(CRON, {"action": "list"}, "conv-7"))
        self.assertIsNone(self.guard(CRON, {"action": " List "}, "conv-7"))

    def test_a_cron_call_with_no_readable_action_is_blocked_not_passed(self) -> None:
        for args in ({}, None, {"action": None}, {"action": ["list"]}, {"action": ""}, "list"):
            with self.subTest(args=args):
                self.assertBlocked(self.guard(CRON, args, "conv-7"))

    def test_sending_and_publishing_are_blocked(self) -> None:
        self.assertBlocked(self.guard("send_message", {"action": "send", "target": "telegram:trip-group", "message": "x"}, "conv-12"))
        for tool in ("publish_companion_group_update", "publish_daily_message", "publish_companion_reply"):
            with self.subTest(tool=tool):
                self.assertBlocked(self.guard(TRIP + tool, {"text": "x"}, "conv-12"))
                # Whatever the connection is called on this trip.
                self.assertBlocked(self.guard("mcp__some_other_name__" + tool, {"text": "x"}, "conv-12"))

    def test_reading_the_trip_and_other_tools_are_untouched(self) -> None:
        for tool in ("get_config", "get_today", "get_phase_plan", "web_search", "memory", "skill_view", "add_plan_item"):
            with self.subTest(tool=tool):
                self.assertIsNone(self.guard(TRIP + tool, {}, "conv-7"))
                self.assertIsNone(self.guard(tool, {}, "conv-7"))
        # a tool that merely ends in similar letters is not the publishing tool
        self.assertIsNone(self.guard(TRIP + "not_publish_daily_message_at_all", {}, "conv-7"))

    def test_anything_that_is_not_a_private_conversation_is_allowed(self) -> None:
        for thread in ("room", None, "", "12345", "conv-0", "conv-", "conv-07", "conv-1x", "conversation-3", "xconv-3",
                       "conv-3\nroom", "conv-1234567890123456"):
            for tool, args in ((CRON, {"action": "create"}), ("send_message", {"action": "send"}), (TRIP + "publish_daily_message", {})):
                with self.subTest(thread=thread, tool=tool):
                    self.assertIsNone(self.guard(tool, args, thread))

    def test_the_session_key_is_a_second_way_to_read_the_thread(self) -> None:
        """No thread variable, but the session key ends in the thread: still a private conversation."""
        key = "familytrip:telegram:group:-100123:conv-9"
        self.assertBlocked(self.guard(CRON, {"action": "create"}, None, HERMES_SESSION_KEY=key))
        self.assertIsNone(self.guard(CRON, {"action": "create"}, None, HERMES_SESSION_KEY="familytrip:telegram:group:-100123:room"))
        self.assertIsNone(self.guard(CRON, {"action": "create"}, None, HERMES_SESSION_KEY="familytrip:telegram:dm:55"))
        # the thread variable, when it says room, is not overridden by a key that disagrees
        self.assertIsNone(self.guard(CRON, {"action": "create"}, "room", HERMES_SESSION_KEY=key))

    def test_a_telegram_chat_and_a_whatsapp_chat_with_a_numeric_topic_are_allowed(self) -> None:
        self.assertIsNone(self.guard(CRON, {"action": "create"}, "4521", HERMES_SESSION_PLATFORM="telegram"))
        self.assertIsNone(self.guard(CRON, {"action": "create"}, "", HERMES_SESSION_PLATFORM="whatsapp"))

    def test_nothing_it_cannot_read_raises(self) -> None:
        """Hermes vetoes EVERY tool when a pre_tool_call guard raises; the relay still refuses at delivery."""
        m = load_plugin()
        with session(None, import_fails=True):
            self.assertIsNone(m._guard(tool_name=CRON, args={"action": "create"}))
        with session({"HERMES_SESSION_THREAD_ID": "conv-3"}):
            for bad in (dict(), dict(tool_name=None), dict(tool_name=5, args=7), dict(tool_name=CRON, args=object()),
                        dict(tool_name="mcp__", args=None), dict(tool_name="mcp____", args=None)):
                with self.subTest(bad=bad):
                    m._guard(**bad)  # must not raise
            m._thread = lambda: (_ for _ in ()).throw(RuntimeError("no session"))
            self.assertIsNone(m._guard(tool_name=CRON, args={"action": "create"}))

    def test_register_hands_one_callback_to_pre_tool_call(self) -> None:
        m = load_plugin()
        seen = []
        m.register(types.SimpleNamespace(register_hook=lambda name, cb: seen.append((name, cb))))
        self.assertEqual([n for n, _ in seen], ["pre_tool_call"])
        self.assertIs(seen[0][1], m._guard)


# Runs INSIDE Hermes' interpreter: the plugin installed the way the installer installs it, then Hermes' real dispatch.
DRIVER = textwrap.dedent('''
    import json, sys
    sys.path.insert(0, sys.argv[1])
    from hermes_cli.plugins import discover_plugins, _dispatch_pre_tool_call_hooks
    from gateway.session_context import set_session_vars, clear_session_vars
    discover_plugins(force=True) if "force" in discover_plugins.__code__.co_varnames else discover_plugins()
    import contextvars, concurrent.futures

    def run(thread, tool, args, platform="telegram"):
        tokens = set_session_vars(platform=platform, chat_id="-100123", chat_type="group", thread_id=thread,
                                  session_key=f"familytrip:{platform}:group:-100123:{thread}" if thread else "")
        try:
            return _dispatch_pre_tool_call_hooks(tool, args, session_id="s", turn_id="t", tool_call_id="c")[0]
        finally:
            clear_session_vars(tokens)

    out = {}
    for name, (thread, tool, args) in json.loads(sys.argv[2]).items():
        out[name] = run(thread, tool, args)
    # The way Hermes runs a tool worker: a thread that carries the caller's context.
    tokens = set_session_vars(platform="telegram", chat_id="-100123", chat_type="group", thread_id="conv-5")
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        ctx = contextvars.copy_context()
        out["from_a_worker_thread"] = pool.submit(ctx.run, lambda: _dispatch_pre_tool_call_hooks("cronjob_manage", {"action": "create"}, session_id="s", turn_id="t", tool_call_id="c")[0]).result()
    clear_session_vars(tokens)
    from tools.mcp_tool_schema import mcp_prefixed_tool_name
    out["wire_names"] = {t: mcp_prefixed_tool_name("trip-mcp", t) for t in json.loads(sys.argv[3])}
    import model_tools
    from tools.registry import registry
    names = set(registry.get_all_tool_names())
    out["registered"] = {"cronjob_manage": "cronjob_manage" in names, "send_message": "send_message" in names}
    print("RESULT" + json.dumps(out))
''')

CASES = {
    "cron_create_in_private": ["conv-5", "cronjob_manage", {"action": "create", "schedule": "0 9 * * *", "prompt": "p"}],
    "cron_list_in_private": ["conv-5", "cronjob_manage", {"action": "list"}],
    "cron_create_in_room": ["room", "cronjob_manage", {"action": "create"}],
    "cron_create_no_thread": ["", "cronjob_manage", {"action": "create"}],
    "publish_in_private": ["conv-5", "mcp__trip_mcp__publish_daily_message", {"date": "2026-12-24"}],
    "publish_in_room": ["room", "mcp__trip_mcp__publish_daily_message", {}],
    "plan_read_in_private": ["conv-5", "mcp__trip_mcp__get_phase_plan", {}],
}
BLOCKED_MCP = ["publish_companion_group_update", "publish_daily_message", "publish_companion_reply"]


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class ItBlocksInsideHermes(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        home = Path(cls.tmp.name) / "profile"
        target = home / "plugins" / PLUGIN_NAME
        target.mkdir(parents=True)
        for n in INSTALLED_FILES:
            shutil.copy(PLUGIN / n, target / n)
        (home / "config.yaml").write_text(f"plugins:\n  enabled:\n    - {PLUGIN_NAME}\n")
        driver = Path(cls.tmp.name) / "driver.py"
        driver.write_text(DRIVER)
        env = {"PATH": "/usr/bin:/bin", "HOME": cls.tmp.name, "TMPDIR": cls.tmp.name, "HERMES_HOME": str(home)}
        done = subprocess.run(
            [str(HERMES_PY), "-I", str(driver), str(HERMES_ROOT), json.dumps(CASES), json.dumps(BLOCKED_MCP)],
            capture_output=True, text=True, env=env, timeout=180,
        )
        assert done.returncode == 0 and "RESULT" in done.stdout, (done.stdout + done.stderr)[-2500:]
        cls.out = json.loads(done.stdout.split("RESULT", 1)[1])

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp.cleanup()

    def test_a_scheduling_change_is_vetoed_in_a_private_conversation_and_the_message_comes_back(self) -> None:
        got = self.out["cron_create_in_private"]
        self.assertIsInstance(got, str)
        self.assertIn("private conversation", got)
        self.assertIn("Back to everyone", got)

    def test_publishing_is_vetoed_and_reading_is_not(self) -> None:
        self.assertIn("private conversation", self.out["publish_in_private"])
        self.assertIsNone(self.out["plan_read_in_private"])

    def test_listing_the_room_and_a_chat_with_no_thread_are_not_vetoed(self) -> None:
        for case in ("cron_list_in_private", "cron_create_in_room", "cron_create_no_thread", "publish_in_room"):
            with self.subTest(case=case):
                self.assertIsNone(self.out[case])

    def test_the_thread_is_readable_from_the_worker_thread_hermes_runs_a_tool_on(self) -> None:
        """If Hermes' hook thread did not carry the context the guard would allow everything and every unit test would still pass."""
        self.assertIsInstance(self.out["from_a_worker_thread"], str)
        self.assertIn("private conversation", self.out["from_a_worker_thread"])

    def test_the_scheduler_has_the_name_the_guard_vetoes_and_send_message_is_not_a_model_tool_here(self) -> None:
        """The guard matches the scheduler by name: a rename would silently turn it off. `send_message` is deliberately not
        an agent-callable tool at the pinned revision (tools/send_message_tool.py); if that changes, the guard already names it."""
        self.assertTrue(self.out["registered"]["cronjob_manage"], "Hermes renamed the scheduler tool: the guard no longer matches it")
        if self.out["registered"]["send_message"]:
            self.fail("Hermes now registers send_message as a model tool: the guard names it (list action passes); "
                      "check its `target` handling and update the spec's 'Tools that speak' note")

    def test_the_names_hermes_gives_the_publishing_tools_are_the_ones_the_guard_matches(self) -> None:
        for tool, wire in self.out["wire_names"].items():
            self.assertEqual(wire, f"mcp__trip_mcp__{tool}", "Hermes changed how it names a connection's tools: the guard matches by suffix")
            self.assertLessEqual(len(wire), 64)


sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_companion_install_plugins as installer_fixture  # noqa: E402  (the real installer, a sandboxed HOME, a fake hermes)


class TheInstallerPutsItInEveryCompanion(installer_fixture.Sandbox):
    """scripts/companion-install-host.sh, the REAL script, with the shipped plugin list: the guard is copied (and only
    what runs), recorded as enabled before the gateway starts, and Hermes' own listing says so."""

    def setUp(self) -> None:
        super().setUp()
        # The fixture's fake hermes knows one plugin name; this one is about the other. Same behaviour, other name.
        installer_fixture.exe(self.bin / "hermes", installer_fixture.FAKE_HERMES.replace("__PY__", sys.executable)
                              .replace("hermes-session-reset-policy", PLUGIN_NAME))
        shutil.copytree(PLUGIN, self.repo / ".agents/hermes-plugins/private-conversation-guard")

    def test_a_fresh_install_copies_enables_and_verifies_it_for_the_profile(self) -> None:
        # The sandbox's list names the guard alone (the session-reset plugin has its own file), so the verdict is about it.
        (self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt").write_text(PLUGIN_NAME + "\n")
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.stdout_lines(result), [f"INSTALLED {installer_fixture.NAME}"], "no warning: it was installed and listed as enabled")
        self.assertIn(PLUGIN_NAME, self.enabled_in_config())
        installed = self.profile / "plugins" / PLUGIN_NAME
        for name in INSTALLED_FILES:
            self.assertEqual((installed / name).read_bytes(), (PLUGIN / name).read_bytes())
        self.assertEqual(sorted(p.name for p in installed.iterdir()), sorted(INSTALLED_FILES), "only what runs is copied")
        self.assertEqual((self.home / "fake/enabled-at-start").read_text(), "1", "enabled before the gateway reads its plugin set")
        self.assert_resolver_never_ran()

    def test_a_changed_byte_is_refused_by_the_installer(self) -> None:
        (self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt").write_text(PLUGIN_NAME + "\n")
        init = self.repo / ".agents/hermes-plugins/private-conversation-guard/__init__.py"
        init.write_text(init.read_text() + "\n# tampered\n")
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"WARN SESSION_RESET_INACTIVE {installer_fixture.NAME} digest_mismatch", result.stdout)
        self.assertFalse((self.profile / "plugins" / PLUGIN_NAME).exists(), "a plugin that differs from its PIN is not installed")


if __name__ == "__main__":
    unittest.main()
