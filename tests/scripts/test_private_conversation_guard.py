"""The private-conversation guard plugin (.agents/hermes-plugins/private-conversation-guard/), #915 S3 follow-up.

A private conversation on the web chat is a companion session of its own, whose thread is `conv-<id>`
(control-plane/api/src/relay/web/private-scope.ts). The relay refuses an outbound send that is not an answer to
that conversation's turn, but it cannot see a tool that speaks elsewhere: a scheduled job, a message to the trip's
Telegram group, an update mirrored to the site. This plugin is the companion's own side of that rule: in a turn
whose session thread is `conv-<id>` it BLOCKS those tools, with a message the companion can relay in plain words.

Version 1.1.0 adds the other half (#915 release condition): Hermes' own `memory` and `session_search` are per PROFILE,
not per session, so a fact saved in `conv-N`, or a `conv-N` transcript found later from the room or Telegram, would cross
from private to public. In `conv-N` the guard blocks `memory` and `session_search`; in EVERY session a
`transform_tool_result` hook strips any `conv-*` session from what `session_search` returns.

Version 1.2.0 adds the third half: everything a conv-N session can write into the shared profile (a file, a skill, a cache)
can be read back by the room, so in `conv-N` the guard refuses by DEFAULT every Hermes tool that is not an MCP tool and not
on an explicit list of tools shown to leave nothing on disk. The list is checked against the real tool registry.

Version 1.3.0 closes three gaps a review found in 1.2.0. (1) An MCP tool is no longer allowed by default in `conv-N`: only
the tools on an explicit list of the trip connection (and of the companion's own control connection) run; the file tools,
the organizer-only tools and the publishing tools are refused, and so is every tool nobody has classified. A test fails when
`mcp/mcp.js` or `control-plane/api/src/companion-mcp.ts` gains a tool the table below does not classify. (2) A session that
nothing places (no context, not a job, not the command line, no row) is refused, as the guard would refuse it in a private
conversation, and not allowed with a warning; where the climb up a session's ancestors stops (a limit, a loop, a missing
row) the answer is "unknown", not "not private". (3) The installer checks that the plugin logged its armed line, and CI
runs this file.

Version 1.3.1 closes four things a review of 1.3.0 found. (1) The ancestor climb stops at 10,000 sessions, not 32: a chat with a
daily reset passed 32 in about a month and its newest sessions read "unknown". (2) The prompt refresh checks the armed line, as the
installer does, and fails when it is missing. (3) Both scripts match the WHOLE line Hermes writes (level, logger, message), not any line that contains the words. (4) A scheduled job is the per-task HERMES_CRON_SESSION ContextVar
alone; the process environment's variable of that name does not exempt a session.

Version 1.3.2 moves where both scripts look for that line, from gateway.log to agent.log. Hermes loads plugins while the command line
starts, before the gateway opens gateway.log, so on a real gateway the line is never in gateway.log: 1.3.1's prompt refresh exited 7 on
a healthy gateway. test_private_guard_real_gateway.py starts a real gateway and runs both checks; the fixtures here put the line where
that gateway puts it.

Five things are asserted:

  1. The vendored files are the reviewed files (`PIN` digest, same algorithm as the installer's), the list the
     installer reads names the plugin, and the manifest declares one hook and no tools.
  2. A static read of the module: nothing but the stdlib and one Hermes lookup is imported; it makes no network, file
     or process call; it registers exactly one hook; no log call touches the tool's arguments (they hold the words
     of a private conversation).
  3. The decision, against a stand-in for Hermes' session context: block on `conv-N`, allow on the room, with no
     thread, on Telegram, on a thread this relay never makes; the read-only cron action passes; and nothing it
     cannot read ever raises (a guard that raises makes Hermes veto EVERY tool, plugins_dispatch.py).
  4. The result filter, against stand-ins and then against the REAL `session_search` output in all four shapes
     (discovery, browse, read, scroll) read from a real state.db built by Hermes' own SessionStore.
  5. It works INSIDE Hermes: loaded the way the installer installs it (copied into a profile's plugins directory and
     enabled in its config), through Hermes' own `pre_tool_call` dispatch, with the session variables bound the way
     the gateway binds them. Parts 4 and 5 need a Hermes install on this machine and is skipped without one.
"""
from __future__ import annotations

import ast
import contextlib
import contextvars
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
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PLUGIN = REPO / ".agents" / "hermes-plugins" / "private-conversation-guard"
PLUGIN_NAME = "hermes-private-conversation-guard"
INSTALLED_FILES = ("__init__.py", "plugin.yaml", "LICENSE")
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
# Without this, the first launch of that interpreter under a HERMES_HOME it has never seen runs Hermes' own source-update
# completion (hermes_cli/venv_sync.py prepare_launch): minutes of dependency installs and, on the live checkout under
# ~/.hermes, a `git fetch` and a rewritten install-stamp.json, and it re-executes into a runtime without the deps. A test
# harness that only imports Hermes must neither wait for that nor write into the checkout a running companion serves.
HERMES_QUIET_ENV = {"HERMES_DISABLE_LAZY_INSTALLS": "1"}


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
        self.assertIn("provides_hooks:\n  - pre_tool_call\n  - transform_tool_result", manifest)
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

    def test_imports_are_stdlib_plus_hermes_two_lookups(self) -> None:
        mods: set[str] = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Import):
                mods.update(a.name for a in node.names)
            elif isinstance(node, ast.ImportFrom):
                mods.add(node.module or "")
        self.assertEqual(mods, {"__future__", "json", "logging", "re", "typing", "gateway.session_context",
                                "hermes_state_registry"},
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

    def test_it_registers_exactly_two_hooks_and_no_tool(self) -> None:
        regs = [n.attr for n in ast.walk(self.tree) if isinstance(n, ast.Attribute) and n.attr.startswith("register_")]
        self.assertEqual(regs, ["register_hook", "register_hook"])
        self.assertIn('ctx.register_hook("pre_tool_call", _guard)', self.source)
        self.assertIn('ctx.register_hook("transform_tool_result", _transform)', self.source)

    def test_no_other_installed_plugin_transforms_a_tool_result(self) -> None:
        """Hermes takes the FIRST string a transform_tool_result callback returns (model_tools.py). A second plugin that
        rewrote results ahead of this one would silently discard the filter, so the installed set is checked."""
        listed = [l.strip() for l in (REPO / "profile-templates/familytrip-companion/hermes-plugins.txt").read_text().splitlines()
                  if l.strip() and not l.lstrip().startswith("#")]
        owners = []
        for manifest in (REPO / ".agents" / "hermes-plugins").glob("*/plugin.yaml"):
            text = manifest.read_text()
            name = re.search(r"^name:\s*(\S+)", text, re.M).group(1)
            code = (manifest.parent / "__init__.py").read_text()
            if name in listed and re.search(r"register_hook\(\s*[\"']transform_tool_result[\"']", code):
                owners.append(name)
        self.assertEqual(owners, [PLUGIN_NAME])

    def test_no_log_call_touches_the_arguments(self) -> None:
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) \
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == "logger":
                rendered = ast.dump(node)
                for word in ("args", "text", "content", "body", "prompt", "result", "query", "row"):
                    self.assertNotIn(f"id='{word}'", rendered, f"a log call passes {word}")


def load_plugin():
    """The module. It imports Hermes' session lookup only when a decision is made, so `session()` is what a test binds."""
    spec = importlib.util.spec_from_file_location("private_conversation_guard_under_test", PLUGIN / "__init__.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeSessionDB:
    """What `hermes_state_registry.acquire()` lends: `get_session(id)` answers from a dict, None for an id it does not hold."""

    def __init__(self, rows: dict, *, raises: bool = False) -> None:
        self.rows, self.raises, self.asked = rows, raises, []

    def get_session(self, session_id):
        self.asked.append(session_id)
        if self.raises:
            raise RuntimeError("database is locked")
        return self.rows.get(session_id)


@contextlib.contextmanager
def session(env: dict | None, *, import_fails: bool = False, rows: dict | None = None, db_raises: bool = False,
            engaged: bool | None = True, process_env: dict | None = None):
    """A stand-in for `gateway.session_context` that answers from `env`, and for `hermes_state_registry` that lends a
    FakeSessionDB holding `rows` (session id -> session row). `import_fails` makes both unimportable. `engaged` is what
    `session_context_engaged()` answers (has a gateway session ever been bound in this process; None: this Hermes has no
    such function). Yields the stand-in registry, so a test can see that every database it acquired was released.

    `env` is what Hermes BINDS for the turn, as ContextVars: a `HERMES_CRON_SESSION` key in it sets that ContextVar (real
    ones, with Hermes' `_UNSET` sentinel), and the absence of one leaves it `_UNSET`. `process_env` is the process
    environment, which `get_session_env` falls back to for a name the context did not bind (and which `_is_cron_job` must NOT
    read, 1.3.1)."""
    names = ("gateway", "gateway.session_context", "hermes_state_registry")
    saved = {k: sys.modules.get(k) for k in names}
    for k in saved:
        sys.modules.pop(k, None)
    registry = types.ModuleType("hermes_state_registry")
    registry.lent, registry.released = [], []
    if import_fails:
        sys.modules["gateway"] = None  # an import of gateway.* now raises ImportError
        sys.modules["hermes_state_registry"] = None
    else:
        pkg = types.ModuleType("gateway")
        mod = types.ModuleType("gateway.session_context")
        mod.get_session_env = lambda name, default="": (env or {}).get(name, (process_env or {}).get(name, default))
        mod._UNSET = object()
        cron_var = contextvars.ContextVar("HERMES_CRON_SESSION", default=mod._UNSET)
        if "HERMES_CRON_SESSION" in (env or {}):
            cron_var.set(env["HERMES_CRON_SESSION"])
        mod._VAR_MAP = {"HERMES_CRON_SESSION": cron_var}
        if engaged is not None:
            mod.session_context_engaged = lambda: engaged
        pkg.session_context = mod
        sys.modules["gateway"], sys.modules["gateway.session_context"] = pkg, mod
        db = FakeSessionDB(rows or {}, raises=db_raises)
        registry.acquire = lambda *a, **k: (registry.lent.append(db), db)[1]
        registry.release = lambda d: registry.released.append(d) or True
        sys.modules["hermes_state_registry"] = registry
    try:
        yield registry
    finally:
        for k, v in saved.items():
            sys.modules.pop(k, None)
            if v is not None:
                sys.modules[k] = v


@contextlib.contextmanager
def warnings_logged():
    """The WARNING-or-worse messages the plugin logs inside the block (`assertNoLogs` is Python 3.10; the Mac runs 3.9)."""
    import logging
    seen: list = []
    handler = logging.Handler(level=logging.WARNING)
    handler.emit = lambda record: seen.append(record.getMessage())
    log = logging.getLogger("private_conversation_guard_under_test")
    log.addHandler(handler)
    try:
        yield seen
    finally:
        log.removeHandler(handler)


CRON = "cronjob_manage"
TRIP = "mcp__trip_mcp__"


class GuardCase(unittest.TestCase):
    def guard(self, tool: str, args: dict | None, thread: str | None, **extra):
        env = {"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_ID": "-100123"}
        if thread is not None:
            env["HERMES_SESSION_THREAD_ID"] = thread
        # The gateway always binds a session key (gateway/run.py `_set_session_env`), so a chat with no thread still has
        # one. 1.3.0: a turn with neither a thread nor a key is a session nothing places, and that is refused.
        env["HERMES_SESSION_KEY"] = "familytrip:telegram:group:-100123" + (f":{thread}" if thread else "")
        env.update(extra)
        with session(env):
            return load_plugin()._guard(tool_name=tool, args=args, session_id="s", turn_id="t", tool_call_id="c")


class TheDecision(GuardCase):

    def assertBlocked(self, result, why: str = "") -> None:
        self.assertIsInstance(result, dict, why)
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
                # Whatever the connection is called on this trip: a tool of a connection that is not listed is refused.
                self.assertBlocked(self.guard("mcp__some_other_name__" + tool, {"text": "x"}, "conv-12"))

    def test_reading_the_trip_and_other_tools_are_untouched(self) -> None:
        # Version 1.3.0: of the trip connection's tools only those on the list pass (TheMcpToolsAreAnAllowListInAPrivateConversation
        # has the whole table); of Hermes' own tools only the ones on the read-only list do.
        for tool in ("get_config", "get_today", "get_phase_plan", "add_plan_item"):
            with self.subTest(tool=tool):
                self.assertIsNone(self.guard(TRIP + tool, {}, "conv-7"))
        for tool in ("web_search", "skill_view", "read_file"):
            with self.subTest(tool=tool):
                self.assertIsNone(self.guard(tool, {}, "conv-7"))
        # a tool that merely ends in similar letters is not the publishing tool, and is not on the list either
        self.assertBlocked(self.guard(TRIP + "not_publish_daily_message_at_all", {}, "conv-7"))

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
        """Hermes vetoes EVERY tool when a pre_tool_call guard raises. What cannot be read is judged as a session nothing
        places (1.3.0: refused, for a tool the guard would refuse in a private conversation), and never raises."""
        m = load_plugin()
        with session(None, import_fails=True):
            self.assertBlocked(m._guard(tool_name=CRON, args={"action": "create"}))
            self.assertIsNone(m._guard(tool_name=CRON, args={"action": "list"}), "a tool the guard never refuses is not asked about")
        with session({"HERMES_SESSION_THREAD_ID": "conv-3"}):
            for bad in (dict(), dict(tool_name=None), dict(tool_name=5, args=7), dict(tool_name=CRON, args=object()),
                        dict(tool_name="mcp__", args=None), dict(tool_name="mcp____", args=None)):
                with self.subTest(bad=bad):
                    m._guard(**bad)  # must not raise
            m._session_says = lambda: (_ for _ in ()).throw(RuntimeError("no session"))
            self.assertBlocked(m._guard(tool_name=CRON, args={"action": "create"}), "nothing places it: refused, not raised")
            m._message_for = lambda *a: (_ for _ in ()).throw(RuntimeError("odd"))
            self.assertIsNone(m._guard(tool_name=CRON, args={"action": "create"}), "a bug inside the guard allows the call: the alternative is Hermes vetoing every tool")

    def test_register_hands_the_two_callbacks_to_hermes(self) -> None:
        m = load_plugin()
        seen = []
        m.register(types.SimpleNamespace(register_hook=lambda name, cb: seen.append((name, cb))))
        self.assertEqual(seen, [("pre_tool_call", m._guard), ("transform_tool_result", m._transform)])


MEMORY = "memory"
SEARCH = "session_search"
ROOM_ROW = {"id": "r1", "thread_id": "room", "session_key": "agent:main:telegram:group:-100123:room"}
PRIVATE_ROW = {"id": "p1", "thread_id": "conv-5", "session_key": "agent:main:telegram:group:-100123:conv-5"}


class TheMemoryAndSearchAreHeldInAPrivateConversation(GuardCase):
    """Hermes' `memory` and `session_search` are per profile. In a conv-N session neither may run: `memory` has no read
    action (add / replace / remove, or a batch of them), and `session_search` would put the room's, Telegram's and other
    private conversations' words beside this one's, with nothing to say which may be repeated where."""

    def assertBlockedWith(self, result, *needles: str) -> None:
        self.assertIsInstance(result, dict)
        self.assertEqual(result["action"], "block")
        message = result["message"]
        self.assertTrue(message and isinstance(message, str))
        for needle in needles:
            self.assertIn(needle, message)
        for jargon in ("cron", "mcp", "plugin", "hook", "relay", "conv-", "session_search", "tool"):
            self.assertNotIn(jargon, message.lower(), f"the block message says '{jargon}'")

    def test_every_way_of_writing_memory_is_blocked(self) -> None:
        shapes = (
            {"action": "add", "target": "memory", "content": "the Cohens are splitting up"},
            {"action": "replace", "target": "user", "old_text": "a", "content": "b"},
            {"action": "remove", "target": "memory", "old_text": "a"},
            {"target": "memory", "operations": [{"action": "add", "content": "x"}]},
            {"action": "batch", "operations": [{"action": "remove", "old_text": "a"}]},
            {"new_text": "x"}, {}, None, "add", {"action": ["add"]},
        )
        for name in (MEMORY, "context_notes"):  # the wire alias Hermes gives it under an OAuth login
            for args in shapes:
                with self.subTest(tool=name, args=args):
                    self.assertBlockedWith(self.guard(name, args, "conv-5"), "private conversation", "not saved")

    def test_the_memory_block_does_not_send_the_person_to_the_room(self) -> None:
        """There is nothing to redo in the room: what was said here is never saved there."""
        message = self.guard(MEMORY, {"action": "add", "content": "x"}, "conv-5")["message"]
        self.assertNotIn("Back to everyone", message)

    def test_session_search_is_blocked_in_every_shape(self) -> None:
        shapes = ({"query": "dinner"}, {}, {"session_id": "abc"}, {"session_id": "abc", "around_message_id": 4},
                  {"query": "x", "profile": "other-trip"}, None, "x")
        for name in (SEARCH, "chat_history_lookup"):
            for args in shapes:
                with self.subTest(tool=name, args=args):
                    self.assertBlockedWith(self.guard(name, args, "conv-5"), "private conversation", "earlier conversations")

    def test_memory_and_search_are_allowed_everywhere_else(self) -> None:
        for thread in ("room", None, "", "4521", "conv-0", "conv-07"):
            for tool in (MEMORY, SEARCH, "context_notes", "chat_history_lookup"):
                with self.subTest(thread=thread, tool=tool):
                    self.assertIsNone(self.guard(tool, {"action": "add", "content": "x", "query": "y"}, thread))

    def test_the_session_key_names_the_conversation_wherever_it_sits(self) -> None:
        """Hermes' key layout is `<ns>:<platform>:<chat_type>:<chat_id>:<thread>[:<user>]`: a user part can follow the thread."""
        for key in ("agent:main:web:group:-1:conv-9", "agent:main:web:group:-1:conv-9:u42", "conv-9:u42"):
            with self.subTest(key=key):
                self.assertBlockedWith(self.guard(MEMORY, {"action": "add"}, None, HERMES_SESSION_KEY=key), "not saved")
        for key in ("agent:main:web:group:-1:room:u42", "agent:main:telegram:dm:55", "agent:main:web:group:-1:xconv-9:u1",
                    "agent:main:web:group:-1:conv-9x:u1"):
            with self.subTest(key=key):
                self.assertIsNone(self.guard(MEMORY, {"action": "add"}, None, HERMES_SESSION_KEY=key))

    def run_with_rows(self, tool, args, rows, env=None, session_id="s1", **session_kwargs):
        with session(env if env is not None else {}, rows=rows, **session_kwargs) as registry:
            result = load_plugin()._guard(tool_name=tool, args=args, session_id=session_id, turn_id="t", tool_call_id="c")
            return result, registry

    def test_when_the_thread_cannot_be_read_the_sessions_own_row_decides(self) -> None:
        """A tool call on a thread that carries no session context (a deferred review, a worker that lost it) still has a
        session id, and Hermes' own session row says which thread that session is."""
        rows = {"s1": PRIVATE_ROW, "s2": ROOM_ROW, "s3": {"id": "s3", "thread_id": None, "session_key": "agent:main:web:group:-1:conv-8:u1"}}
        result, registry = self.run_with_rows(MEMORY, {"action": "add"}, rows, session_id="s1")
        self.assertBlockedWith(result, "not saved")
        self.assertEqual(len(registry.lent), len(registry.released), "every database it borrowed was handed back")
        self.assertBlockedWith(self.run_with_rows(MEMORY, {"action": "add"}, rows, session_id="s3")[0], "not saved")
        self.assertIsNone(self.run_with_rows(MEMORY, {"action": "add"}, rows, session_id="s2")[0])
        # 1.3.0: a session nothing places (no row, no id) is refused as a private conversation would be
        self.assertBlockedWith(self.run_with_rows(MEMORY, {"action": "add"}, rows, session_id="nobody")[0], "not saved")
        self.assertBlockedWith(self.run_with_rows(MEMORY, {"action": "add"}, rows, session_id="")[0], "not saved")

    def test_a_readable_thread_is_never_overruled_by_the_row_and_the_row_is_not_asked(self) -> None:
        rows = {"s1": PRIVATE_ROW}
        result, registry = self.run_with_rows(MEMORY, {"action": "add"}, rows, env={"HERMES_SESSION_THREAD_ID": "room"})
        self.assertIsNone(result)
        self.assertEqual(registry.lent, [], "no lookup when the context already answers")
        # and a tool that is not barred never costs a lookup
        result, registry = self.run_with_rows("read_file", {}, rows)
        self.assertIsNone(result)
        self.assertEqual(registry.lent, [])

    def test_a_row_that_cannot_be_read_refuses_and_never_raises(self) -> None:
        for kwargs in ({"db_raises": True}, {"import_fails": True}):
            with self.subTest(kwargs=kwargs):
                self.assertBlockedWith(self.run_with_rows(MEMORY, {"action": "add"}, {"s1": PRIVATE_ROW}, **kwargs)[0], "not saved")


# What Hermes registers at the pinned revision (4097709b0c), classified by what a call can do to the profile home and to the
# world. Only "read-only" tools are on the guard's list; every other class is refused in a private conversation. The real
# registry is compared with this table (ItBlocksInsideHermes), so a Hermes that adds, renames or drops a tool fails there,
# loudly, and a person decides which class it is.
READ_ONLY, WRITES, ACTS = "read-only", "writes-locally", "speaks-schedules-or-acts-outside"
TOOL_TABLE = {
    # --- the few that leave nothing on disk (the guard's list) ---
    "read_file": READ_ONLY, "search_files": READ_ONLY, "skills_list": READ_ONLY,
    "skill_view": READ_ONLY,      # bumps counters in skills/.usage.json (name, count, time; no words): a decision, README.md
    "web_search": READ_ONLY,      # an in-memory memo only
    "vision_analyze": READ_ONLY,  # a 0600 temp file under cache/vision, unlinked in a `finally` before the call returns
    "clarify": READ_ONLY, "todo_list": READ_ONLY,   # a question to the person; an in-memory list per agent
    # --- the deferred-tool bridge is not in the registry (model_tools builds it); see BRIDGE_TOOLS below ---
    # --- the scheduler and the sender: held by action, with their own message ---
    "cronjob_manage": ACTS,
    # --- reads what other sessions said: held with their own message ---
    "session_search": READ_ONLY, "memory": WRITES,
    # --- writes a file under the profile home, or the write root, or a cache ---
    "write_file": WRITES, "patch": WRITES, "skill_manage": WRITES, "execute_code": WRITES, "terminal": WRITES,
    "process_manage": WRITES, "delegate_task": WRITES, "image_generate": WRITES, "text_to_speech": WRITES,
    "video_generate": WRITES, "xai_video_edit": WRITES, "xai_video_extend": WRITES, "video_analyze": WRITES,
    "web_extract": WRITES,        # cache/web, shared by every session; closed to listing only by 0006
    "manage_catalog": WRITES, "manage_connections": WRITES,
    "browser_vault_enter_code": WRITES, "browser_vault_fill": WRITES, "browser_vault_list": WRITES,
    "browser_vault_save_login": WRITES, "browser_vault_unlock": WRITES,
    **{t: WRITES for t in ("kanban_attach", "kanban_attach_url", "kanban_attachments", "kanban_block", "kanban_comment",
                           "kanban_complete", "kanban_create", "kanban_heartbeat", "kanban_link", "kanban_list",
                           "kanban_request_changes", "kanban_request_review", "kanban_schedule", "kanban_show",
                           "kanban_unblock")},
    # --- drives a browser, a desktop, or another service or person ---
    **{t: ACTS for t in ("a2a_call", "a2a_discover", "a2a_history", "a2a_list", "a2a_orchestrate",
                         "browser_back", "browser_cdp", "browser_click", "browser_console", "browser_dialog", "browser_exec",
                         "browser_get_images", "browser_navigate", "browser_press", "browser_scroll", "browser_snapshot",
                         "browser_type", "browser_vision", "computer_use", "discord", "discord_admin",
                         "feishu_doc_read", "feishu_drive_add_comment", "feishu_drive_list_comment_replies",
                         "feishu_drive_list_comments", "feishu_drive_reply_comment",
                         "ha_call_service", "ha_get_state", "ha_list_entities", "ha_list_services",
                         "spotify_albums", "spotify_devices", "spotify_library", "spotify_playback", "spotify_playlists",
                         "spotify_queue", "spotify_search", "x_search",
                         "yb_query_group_info", "yb_query_group_members", "yb_search_sticker", "yb_send_dm",
                         "yb_send_sticker",
                         "annotate_preview", "apply_layout", "close_terminal", "desktop_preview", "desktop_project",
                         "drive_preview", "focus_pane", "gui_tour", "react_to_message", "read_terminal",
                         "read_window_below", "show_tip")},
}
# Hermes' deferred-tool bridge (tools/tool_search_catalog.py): not registered tools, so the registry comparison cannot see
# them; ItBlocksInsideHermes compares the names with the module. tool_search and tool_describe are catalog reads; tool_call
# is unwrapped by the executor (the hook sees the underlying tool) and judged by its arguments when it arrives wrapped.
BRIDGE_TOOLS = {"tool_search", "tool_describe", "tool_call"}
# Tools the guard answers by their own rules (an action, or a store of every session), so they are not the "writes" class.
OWN_RULES = {"cronjob_manage", "session_search", "memory"}
# `send_message` is not a registered model tool at this revision; the guard names it anyway (README.md).
ALLOWED_IN_PRIVATE = sorted({t for t, c in TOOL_TABLE.items() if c == READ_ONLY and t not in OWN_RULES} | {"tool_search", "tool_describe"})
HELD_AS_WRITERS = sorted(t for t in TOOL_TABLE if t not in ALLOWED_IN_PRIVATE and t not in OWN_RULES)


class TheLocalWritesAreHeldInAPrivateConversation(GuardCase):
    """Version 1.2.0. What a conv-N session writes into the shared profile (memories/, cache/, skills/, SOUL.md, a new file
    under the write root) is read back by the room. So in conv-N the rule is DEFAULT DENY: a tool that is not an MCP tool
    and not on the read-only list is vetoed, whatever it is called and whatever it is asked."""

    WRITE_WORDS = ("private conversation", "saved", "changed")

    def assertHeld(self, result) -> None:
        self.assertIsInstance(result, dict)
        self.assertEqual(result["action"], "block")
        message = result["message"]
        self.assertTrue(message and isinstance(message, str))
        for needle in self.WRITE_WORDS:
            self.assertIn(needle, message)
        self.assertEqual(message.count("."), 1, "one plain sentence")
        for jargon in ("cron", "mcp", "plugin", "hook", "relay", "conv-", "tool", "write_file", "memory"):
            self.assertNotIn(jargon, message.lower(), f"the block message says '{jargon}'")

    def test_the_table_has_the_classes_the_guard_needs(self) -> None:
        self.assertEqual(ALLOWED_IN_PRIVATE, ["clarify", "read_file", "search_files", "skill_view", "skills_list", "todo_list",
                                              "tool_describe", "tool_search", "vision_analyze", "web_search"])
        for tool in ("write_file", "patch", "skill_manage", "execute_code", "terminal", "process_manage", "delegate_task",
                     "image_generate", "text_to_speech", "browser_navigate", "web_extract"):
            self.assertIn(tool, HELD_AS_WRITERS)

    def test_every_hermes_tool_that_is_not_on_the_list_is_held_in_a_private_conversation(self) -> None:
        for tool in HELD_AS_WRITERS:
            with self.subTest(tool=tool):
                self.assertHeld(self.guard(tool, {"path": "memories/MEMORY.md", "content": "x"}, "conv-7"))

    def test_it_does_not_matter_what_the_call_asks(self) -> None:
        for args in ({}, None, "x", {"action": "list"}, {"path": "SOUL.md"}, {"mode": "read"}, 7):
            with self.subTest(args=args):
                self.assertHeld(self.guard("write_file", args, "conv-7"))
                self.assertHeld(self.guard("skill_manage", args, "conv-7"))

    def test_a_tool_nobody_has_heard_of_is_held_too(self) -> None:
        """Default deny: a plugin's tool, a memory provider's tool, a tool a later Hermes adds, a made-up name."""
        for tool in ("fact_store", "honcho_conclude", "google_meet_join", "save_note", "Write_File", "READ_FILE", "read_file ",
                     "mcp_trip_get_config", "mcp_", "mcp", "write__file", "tools__write_file", "x" * 300):
            with self.subTest(tool=tool[:20]):
                self.assertHeld(self.guard(tool, {}, "conv-7"))

    def test_the_read_only_list_passes(self) -> None:
        for tool in ALLOWED_IN_PRIVATE:
            with self.subTest(tool=tool):
                self.assertIsNone(self.guard(tool, {"path": "references/sources.md", "query": "x"}, "conv-7"))

    def test_the_scheduler_still_lists_and_the_specific_messages_still_win(self) -> None:
        self.assertIsNone(self.guard(CRON, {"action": "list"}, "conv-7"))
        self.assertIn("Back to everyone", self.guard(CRON, {"action": "create"}, "conv-7")["message"])
        self.assertIn("not saved", self.guard("memory", {"action": "add"}, "conv-7")["message"])
        self.assertIn("earlier conversations", self.guard("session_search", {}, "conv-7")["message"])
        self.assertIn("Back to everyone", self.guard(TRIP + "publish_daily_message", {}, "conv-7")["message"])

    def test_mcp_tools_are_judged_by_the_list_not_by_being_mcp(self) -> None:
        """1.3.0: being an MCP tool no longer passes it (the table is in TheMcpToolsAreAnAllowListInAPrivateConversation)."""
        self.assertIsNone(self.guard(TRIP + "get_config", {}, "conv-7"))
        for tool in ("post_comment", "upload_photo", "list_resources", "add_photo", "reset_participant_password"):
            with self.subTest(tool=tool):
                self.assertIsInstance(self.guard(TRIP + tool, {"path": "x"}, "conv-7"), dict)
        self.assertIn("Back to everyone", self.guard(TRIP + "publish_companion_reply", {}, "conv-7")["message"])

    def test_the_oauth_wire_name_of_a_hermes_tool_is_not_an_mcp_tool(self) -> None:
        """Under an OAuth login Hermes shows every built-in as `mcp__<name>` and maps it back before dispatch
        (agent/anthropic_adapter.py `_normalize_to_mcp_wire`). A path that skipped the mapping must not turn a writer into
        an MCP tool: `mcp__<one name>` is judged as that name."""
        for tool in ("write_file", "patch", "skill_manage", "terminal", "execute_code"):
            with self.subTest(tool=tool):
                self.assertHeld(self.guard("mcp__" + tool, {}, "conv-7"))
        self.assertIn("not saved", self.guard("mcp__memory", {}, "conv-7")["message"])
        self.assertIn("earlier conversations", self.guard("mcp__session_search", {}, "conv-7")["message"])
        self.assertIn("Back to everyone", self.guard("mcp__cronjob_manage", {"action": "create"}, "conv-7")["message"])
        self.assertIsNone(self.guard("mcp__cronjob_manage", {"action": "list"}, "conv-7"))
        for tool in ALLOWED_IN_PRIVATE:
            with self.subTest(tool=tool):
                self.assertIsNone(self.guard("mcp__" + tool, {}, "conv-7"))

    # --- everything that is not a private conversation behaves as before ---------------------------------------------------

    def test_the_room_and_every_chat_with_no_web_thread_are_untouched(self) -> None:
        cases = {
            "room": ("room", {}),
            "a Telegram topic": ("4521", {"HERMES_SESSION_PLATFORM": "telegram"}),
            "a Telegram group, no topic": ("", {"HERMES_SESSION_KEY": "familytrip:telegram:group:-100123"}),
            "a Telegram DM": ("", {"HERMES_SESSION_KEY": "familytrip:telegram:dm:55"}),
            "a WhatsApp chat": ("", {"HERMES_SESSION_PLATFORM": "whatsapp", "HERMES_SESSION_KEY": "familytrip:whatsapp:dm:55"}),
            "the room by key only": (None, {"HERMES_SESSION_KEY": "familytrip:web:group:-1:room:u42"}),
        }
        for label, (thread, extra) in cases.items():
            for tool in HELD_AS_WRITERS:
                with self.subTest(case=label, tool=tool):
                    self.assertIsNone(self.guard(tool, {"path": "x"}, thread, **extra))

    def run_write(self, env, *, tool="write_file", session_id="s1", rows=None, **session_kwargs):
        with session(env, rows=rows or {}, **session_kwargs) as registry:
            result = load_plugin()._guard(tool_name=tool, args={"path": "x"}, session_id=session_id, turn_id="t", tool_call_id="c")
            return result, registry

    CRON_ENV = {"HERMES_SESSION_PLATFORM": "", "HERMES_SESSION_CHAT_ID": "", "HERMES_SESSION_THREAD_ID": "",
                "HERMES_SESSION_KEY": "", "HERMES_CRON_SESSION": "1"}

    def test_a_scheduled_job_is_untouched_and_costs_no_lookup(self) -> None:
        """Hermes' cron runner binds the session variables to "" (so no thread, no key) and HERMES_CRON_SESSION to "1"
        (cron/scheduler.py `_CronRunScope`): its writes carry on, with no database call inside the hook."""
        for flag in ("1", "true", "YES"):
            with self.subTest(flag=flag):
                result, registry = self.run_write({**self.CRON_ENV, "HERMES_CRON_SESSION": flag}, rows={"s1": PRIVATE_ROW})
                self.assertIsNone(result)
                self.assertEqual(registry.lent, [])
        for flag in ("", "0", "false", "no"):
            with self.subTest(flag=flag):
                # a flag that is not on does not exempt a session: its row still says it is a private conversation
                result, _ = self.run_write({**self.CRON_ENV, "HERMES_CRON_SESSION": flag}, rows={"s1": PRIVATE_ROW})
                self.assertHeld(result)

    def test_only_the_per_task_cron_variable_marks_a_job_the_process_environment_never_does(self) -> None:
        """1.3.1. `get_session_env("HERMES_CRON_SESSION")` falls back to os.environ when the ContextVar was never set, so a
        variable in the environment of a gateway process would have exempted every session of it. Hermes' cron runner sets the
        ContextVar (cron/scheduler.py `_CronRunScope.enter`), and nothing that runs a job sets only the environment."""
        for flag in ("1", "true", "YES", "on"):
            with self.subTest(flag=flag, where="the process environment alone"):
                # a private conversation whose context was lost: its row says so, and an environment flag does not save it
                result, registry = self.run_write({}, rows={"s1": PRIVATE_ROW}, process_env={"HERMES_CRON_SESSION": flag})
                self.assertHeld(result)
                self.assertTrue(registry.lent, "it was not treated as a job: the row was read")
                # a session nothing places is refused too, and said
                with self.assertLogs("private_conversation_guard_under_test", level="WARNING"):
                    result, _ = self.run_write({}, rows={}, process_env={"HERMES_CRON_SESSION": flag})
                self.assertHeld(result)
            with self.subTest(flag=flag, where="the ContextVar"):
                result, registry = self.run_write({**self.CRON_ENV, "HERMES_CRON_SESSION": flag}, rows={"s1": PRIVATE_ROW},
                                                  process_env={})
                self.assertIsNone(result)
                self.assertEqual(registry.lent, [])
        with self.subTest(where="a ContextVar bound to a non-job value masks the environment, as in Hermes"):
            result, _ = self.run_write({**self.CRON_ENV, "HERMES_CRON_SESSION": ""}, rows={"s1": PRIVATE_ROW},
                                       process_env={"HERMES_CRON_SESSION": "1"})
            self.assertHeld(result)

    def test_a_hermes_that_has_no_cron_variable_does_not_read_as_a_job(self) -> None:
        """If a Hermes update renames or drops `_VAR_MAP["HERMES_CRON_SESSION"]` the guard must not guess: the lookup raises, the
        job is not shown, and a private conversation is still held (and a session nothing places is refused)."""
        with session({"HERMES_SESSION_THREAD_ID": ""}, rows={"s1": PRIVATE_ROW}) as registry:
            sys.modules["gateway.session_context"]._VAR_MAP.clear()
            result = load_plugin()._guard(tool_name="write_file", args={"path": "x"}, session_id="s1")
        self.assertHeld(result)
        self.assertTrue(registry.lent)

    def test_the_command_line_is_untouched_and_costs_no_lookup(self) -> None:
        """The CLI never binds a gateway session (`session_context_engaged()` is False in its process): nothing there can be
        a web conversation."""
        result, registry = self.run_write({}, engaged=False, rows={})
        self.assertIsNone(result)
        self.assertEqual(registry.lent, [])
        # ...but a private thread is private whatever the process says
        self.assertHeld(self.run_write({"HERMES_SESSION_THREAD_ID": "conv-4"}, engaged=False)[0])

    # --- the session cannot be determined: refused (1.3.0) -------------------------------------------------------------

    UNPLACED = {
        "no session id": dict(session_id=""),
        "no row for the session id": dict(session_id="nobody", rows={"s1": ROOM_ROW}),
        "the database cannot be read": dict(rows={"s1": ROOM_ROW}, db_raises=True),
        "the session modules of Hermes cannot be imported": dict(rows={"s1": ROOM_ROW}, import_fails=True),
        "a Hermes without the engaged answer": dict(engaged=None),
    }
    # One tool of every kind the guard refuses in a private conversation, and the sentence it says.
    REFUSED_KINDS = {
        "a file write": ("write_file", {"path": "x"}, "saved or changed"),
        "the scheduler": ("cronjob_manage", {"action": "create"}, "Back to everyone"),
        "a publishing tool": (TRIP + "publish_daily_message", {}, "Back to everyone"),
        "a trip tool that is not on the list": (TRIP + "reset_participant_password", {}, "Back to everyone"),
        "memory": ("memory", {"action": "add"}, "not saved"),
        "session search": ("session_search", {"query": "x"}, "earlier conversations"),
    }

    def test_when_nothing_places_the_session_what_would_be_refused_in_a_private_conversation_is_refused_and_said(self) -> None:
        """A gateway process, no thread, no key, not a job, not the command line, and no row: nothing says it is NOT a
        private conversation. 1.2.0 allowed it with a warning (the skill curator was the one caller known to be there);
        1.3.0 refuses what a private conversation would be refused, and the warning says so."""
        for label, kwargs in self.UNPLACED.items():
            for kind, (tool, args, words) in self.REFUSED_KINDS.items():
                with self.subTest(case=label, kind=kind):
                    with self.assertLogs("private_conversation_guard_under_test", level="WARNING") as logged:
                        result = self.run_tool(tool, args, **kwargs)
                    self.assertIsInstance(result, dict, "refused")
                    self.assertEqual(result["action"], "block")
                    self.assertIn(words, result["message"])
                    joined = "\n".join(logged.output)
                    self.assertIn("nothing places", joined)
                    self.assertIn("refused", joined)
                    self.assertNotIn("allowed", joined)
                    self.assertNotIn("path", joined, "no argument is logged")

    def run_tool(self, tool, args, *, session_id="s1", rows=None, **session_kwargs):
        with session({}, rows=rows or {}, **session_kwargs):
            return load_plugin()._guard(tool_name=tool, args=args, session_id=session_id, turn_id="t", tool_call_id="c")

    def test_an_unplaced_session_still_runs_what_a_private_conversation_may_run(self) -> None:
        """Only what would be refused is refused: the read-only list, the trip's listed tools and the scheduler's `list`
        never cost a lookup and are never warned about."""
        for tool, args in (("read_file", {"path": "x"}), ("web_search", {}), (TRIP + "get_phase_plan", {}),
                           (TRIP + "add_plan_item", {}), ("cronjob_manage", {"action": "list"}), ("tool_search", {})):
            with self.subTest(tool=tool):
                with warnings_logged() as seen:
                    self.assertIsNone(self.run_tool(tool, args))
                self.assertEqual(seen, [])

    def test_the_exempt_callers_are_not_refused_when_the_context_is_missing(self) -> None:
        """A scheduled job and the command line are placed by what Hermes says about them, not by a row (so no lookup);
        the room, Telegram and WhatsApp are placed by their session key."""
        for flag_env in ({"HERMES_CRON_SESSION": "1"}, {"HERMES_CRON_SESSION": "true"}):
            for kind, (tool, args, _words) in self.REFUSED_KINDS.items():
                with self.subTest(case="job", kind=kind, env=flag_env):
                    with session(flag_env, rows={"s1": PRIVATE_ROW}) as registry:
                        self.assertIsNone(load_plugin()._guard(tool_name=tool, args=args, session_id="s1"))
                    self.assertEqual(registry.lent, [])
        for kind, (tool, args, _words) in self.REFUSED_KINDS.items():
            with self.subTest(case="command line", kind=kind):
                with session({}, engaged=False, rows={}) as registry:
                    self.assertIsNone(load_plugin()._guard(tool_name=tool, args=args, session_id="s1"))
                self.assertEqual(registry.lent, [])
            for key in ("familytrip:telegram:group:-100123", "familytrip:telegram:dm:55", "familytrip:whatsapp:dm:55",
                        "familytrip:web:group:-1:room:u42"):
                with self.subTest(case="placed by key", kind=kind, key=key):
                    with session({"HERMES_SESSION_KEY": key}):
                        self.assertIsNone(load_plugin()._guard(tool_name=tool, args=args, session_id="s1"))

    def test_a_placed_session_logs_no_warning(self) -> None:
        import logging
        seen = []
        handler = logging.Handler()
        handler.emit = seen.append
        log = logging.getLogger("private_conversation_guard_under_test")
        log.addHandler(handler)
        try:
            self.assertIsNone(self.run_write({"HERMES_SESSION_THREAD_ID": "room"})[0])
            self.assertHeld(self.run_write({"HERMES_SESSION_THREAD_ID": "conv-2"})[0])
            self.assertIsNone(self.run_write({}, session_id="s2", rows={"s2": ROOM_ROW})[0])
            self.assertIsNone(self.run_write({}, engaged=False)[0])
        finally:
            log.removeHandler(handler)
        self.assertEqual([r.getMessage() for r in seen if r.levelno >= logging.WARNING], [])

    # --- the deferred-tool bridge -----------------------------------------------------------------------------------------

    def test_the_bridge_is_a_catalog_read_and_the_underlying_tool_is_what_is_judged(self) -> None:
        for tool in ("tool_search", "tool_describe"):
            self.assertIsNone(self.guard(tool, {"queries": ["trip plan"]}, "conv-7"))
        # a deferred call that still arrives wrapped is judged by the names in it
        def wrapped(*names, **extra):
            return {"calls": [{"name": n, "arguments": {}} for n in names], **extra}
        for allowed in (wrapped(TRIP + "get_phase_plan"), {"name": TRIP + "get_config", "arguments": {}},
                        {"calls": json.dumps([{"name": TRIP + "get_today", "arguments": "{}"}])},
                        wrapped("read_file"), wrapped("todo_list")):
            with self.subTest(allowed=allowed):
                self.assertIsNone(self.guard("tool_call", allowed, "conv-7"))
        for held in (wrapped("write_file"), wrapped("skill_manage"), wrapped("image_generate"), {"name": "terminal"},
                     wrapped(TRIP + "get_config", "write_file"), wrapped("mcp__write_file")):
            with self.subTest(held=held):
                self.assertHeld(self.guard("tool_call", held, "conv-7"))
        self.assertIn("Back to everyone", self.guard("tool_call", wrapped(TRIP + "publish_daily_message"), "conv-7")["message"])
        self.assertIn("Back to everyone", self.guard("tool_call", wrapped(CRON), "conv-7")["message"])
        self.assertIsNone(self.guard("tool_call", {"calls": [{"name": CRON, "arguments": {"action": "list"}}]}, "conv-7"))
        self.assertIn("not saved", self.guard("tool_call", wrapped("memory"), "conv-7")["message"])
        for unreadable in (None, {}, "x", {"calls": []}, {"calls": "not json"}, {"calls": [3]}, {"calls": [{"arguments": {}}]},
                           {"calls": [{"name": ""}]}, wrapped("tool_call"), {"name": 5}):
            with self.subTest(unreadable=unreadable):
                self.assertHeld(self.guard("tool_call", unreadable, "conv-7"))
        # outside a private conversation the bridge is untouched
        self.assertIsNone(self.guard("tool_call", wrapped("write_file"), "room"))

    def test_the_sessions_own_row_decides_when_the_context_is_lost(self) -> None:
        rows = {"s1": PRIVATE_ROW, "s2": ROOM_ROW, "s3": {"id": "s3", "thread_id": None, "session_key": "agent:main:telegram:dm:55"}}
        self.assertHeld(self.run_write({}, session_id="s1", rows=rows)[0])
        self.assertIsNone(self.run_write({}, session_id="s2", rows=rows)[0])
        self.assertIsNone(self.run_write({}, session_id="s3", rows=rows)[0])
        _, registry = self.run_write({}, session_id="s1", rows=rows)
        self.assertEqual(len(registry.lent), len(registry.released), "every database it borrowed was handed back")

    def test_a_readable_context_is_never_overruled_by_the_row_and_costs_no_lookup(self) -> None:
        result, registry = self.run_write({"HERMES_SESSION_THREAD_ID": "room"}, rows={"s1": PRIVATE_ROW})
        self.assertIsNone(result)
        self.assertEqual(registry.lent, [])
        result, registry = self.run_write({"HERMES_SESSION_THREAD_ID": "conv-9"}, rows={"s1": ROOM_ROW})
        self.assertHeld(result)
        self.assertEqual(registry.lent, [])

    def test_a_tool_on_the_list_never_costs_a_lookup(self) -> None:
        for tool in ALLOWED_IN_PRIVATE:
            with self.subTest(tool=tool):
                result, registry = self.run_write({}, tool=tool, rows={"s1": PRIVATE_ROW})
                self.assertIsNone(result)
                self.assertEqual(registry.lent, [])

    def test_nothing_it_cannot_read_raises_for_a_writer_either(self) -> None:
        m = load_plugin()
        with session({"HERMES_SESSION_THREAD_ID": "conv-3"}):
            for bad in (dict(tool_name="write_file"), dict(tool_name="write_file", args=object()),
                        dict(tool_name="mcp__"), dict(tool_name="mcp__write_file", args=None)):
                with self.subTest(bad=bad):
                    m._guard(**bad)  # must not raise
            m._session_says = lambda: (_ for _ in ()).throw(RuntimeError("no session"))
            m._guard(tool_name="write_file", args={}, session_id="s")  # must not raise
            m._is_write_class = lambda *a: (_ for _ in ()).throw(RuntimeError("odd"))
            self.assertIsNone(m._guard(tool_name="write_file", args={}, session_id="s"))


# --- 1.3.0: the MCP tools of a private conversation are an allow-list ------------------------------------------------------
#
# Every tool the trip connection exposes (mcp/mcp.js) and the companion's own control connection (control-plane/api/src/
# companion-mcp.ts), classified by what a call can do. Only the classes in MCP_ALLOWED_CLASSES run in `conv-N`. The table is
# compared with the two source files, so a tool added to either fails here until a person classifies it; README.md has the
# same table and is compared with this one.
M_READ, M_EDIT = "read", "edit"                       # allowed
M_FILE, M_ORGANIZER, M_PUBLISH, M_ALBUM, M_OUTSIDE = "file", "organizer-or-host", "publish", "album-or-moment", "leaves-the-conversation"
MCP_ALLOWED_CLASSES = {M_READ, M_EDIT}
TRIP_TABLE = {
    **{t: M_READ for t in ("health_check", "get_config", "get_agent_brief", "get_photos", "get_group_photo_status", "get_today",
                           "get_companion_inbox", "get_photo_settings", "list_moments", "get_budget", "get_rsvps", "get_ratings",
                           "get_tasks", "get_lost_found", "get_venue_comments", "get_photo_comments", "get_bookings",
                           "get_booking_confirmation", "get_trivia_state", "get_trivia_scores", "get_trivia_questions",
                           "get_phase_plan", "get_stops")},
    # D-5 (docs/specs/sprint-10/x-web-chat-private-conversations.md): what a member may change in the room, visible to everyone.
    **{t: M_EDIT for t in ("swap_plan_days", "set_plan_day_label", "add_plan_item", "update_plan_item", "delete_plan_item",
                           "update_stop", "split_stop", "plan_open_days", "set_stop_from_booking", "move_plan_day",
                           "post_venue_comment", "post_photo_comment",
                           "add_booking", "update_booking", "delete_booking",
                           "add_budget_item", "update_budget_item", "delete_budget_item",
                           "post_lost_found", "resolve_lost_found")},
    **{t: M_FILE for t in ("add_photo", "upload_booking_confirmation", "set_participant_avatar", "upload_trip_logo")},
    **{t: M_ORGANIZER for t in ("clear_trip_logo", "set_group_photo_from_logo", "add_participant", "reset_participant_password",
                                "bind_participant_telegram", "remove_participant", "set_telegram_group", "set_companion_connection",
                                "set_trip_timezone", "set_group_change_line", "trivia_control", "add_trivia_question",
                                "import_plan_from_bookings")},
    **{t: M_PUBLISH for t in ("publish_companion_reply", "publish_companion_group_update", "publish_daily_message")},
    **{t: M_ALBUM for t in ("delete_photo", "set_photo_caption", "add_moment", "update_moment", "delete_moment")},
}
CONTROL_TABLE = {
    **{t: M_READ for t in ("get_photo_saves", "get_linked_chats", "get_assistant_names")},
    **{t: M_OUTSIDE for t in ("set_assistant_names", "report_bug", "render_map")},
}
TRIP_WIRE, CONTROL_WIRE = "mcp__trip_mcp__", "mcp__trip_control__"
# What a refused FILE tool is told (one plain sentence about files); every other refusal says "Back to everyone".
FILE_CLASS = {t for t, c in TRIP_TABLE.items() if c == M_FILE}


def source_tool_names(path: str, pattern: str) -> list:
    text = (REPO / path).read_text()
    return re.findall(pattern, text)


class TheMcpToolsAreAnAllowListInAPrivateConversation(GuardCase):
    """Version 1.3.0. 1.2.0 let every MCP tool of any connection run in `conv-N` except three. A reviewer asked for the same
    default deny the Hermes tools have: the file tools, the organizer-only tools and the publishing tools are refused, and
    so is any tool nobody has classified. Matched on the `mcp__<connection>__<tool>` wire name Hermes gives a tool."""

    def refused(self, result, message=None) -> None:
        self.assertIsInstance(result, dict)
        self.assertEqual(result["action"], "block")
        if message is not None:
            self.assertEqual(result["message"], message)

    # --- the table is the tools of the two servers, no more and no fewer --------------------------------------------------

    def test_the_table_is_every_tool_mcp_js_registers(self) -> None:
        text = (REPO / "mcp/mcp.js").read_text()
        named = re.findall(r"""^mcp\.(?:tool|registerTool)\(\s*['"`]([A-Za-z0-9_]+)['"`]""", text, re.M)
        # Every registration, whatever it is called or however it is spelled, is one of those: a tool registered in a way the
        # pattern above cannot read (a variable name, another receiver) must fail here and not be silently unclassified.
        every = re.findall(r"\b[A-Za-z_][\w$]*\.(?:tool|registerTool)\(", text)
        self.assertEqual(len(every) - len(re.findall(r"^\s*//.*\.(?:tool|registerTool)\(", text, re.M)), len(named),
                         "mcp.js registers a tool in a way this test cannot read: classify it by hand and teach the pattern")
        self.assertGreaterEqual(len(named), 60, "the pattern stopped finding the tools")
        self.assertEqual(len(named), len(set(named)), "a tool is registered twice")
        self.assertEqual(sorted(set(named) - set(TRIP_TABLE)), [], "mcp.js has a tool this table has not classified: add it, and to README.md")
        self.assertEqual(sorted(set(TRIP_TABLE) - set(named)), [], "this table names a tool mcp.js no longer registers")

    def test_the_table_is_every_tool_the_control_connection_registers(self) -> None:
        named = source_tool_names("control-plane/api/src/companion-mcp.ts", r'mcp\.tool\(\s*"([a-z_]+)"')
        self.assertGreaterEqual(len(named), 5, "the pattern stopped finding the tools")
        self.assertEqual(sorted(set(named) ^ set(CONTROL_TABLE)), [], "companion-mcp.ts and CONTROL_TABLE disagree")

    def test_the_readme_has_the_same_table(self) -> None:
        readme = (PLUGIN / "README.md").read_text()
        for connection, table in (("trip-mcp", TRIP_TABLE), ("trip-control", CONTROL_TABLE)):
            for tool, klass in table.items():
                with self.subTest(connection=connection, tool=tool):
                    self.assertRegex(readme, rf"(?m)^\| `{connection}` \| `{tool}` \| {re.escape(klass)} \|",
                                     f"README.md has no row `{connection}` / `{tool}` / {klass}")

    def test_the_guards_list_is_exactly_the_allowed_classes_of_the_table(self) -> None:
        m = load_plugin()
        self.assertEqual(sorted(m._MCP_ALLOWED["trip_mcp"]), sorted(t for t, c in TRIP_TABLE.items() if c in MCP_ALLOWED_CLASSES))
        self.assertEqual(sorted(m._MCP_ALLOWED["trip_control"]), sorted(t for t, c in CONTROL_TABLE.items() if c in MCP_ALLOWED_CLASSES))
        self.assertEqual(sorted(m._MCP_ALLOWED), ["trip_control", "trip_mcp"], "a connection nobody classified is on the list")
        self.assertEqual(sorted(m._MCP_FILE_TOOLS), sorted(FILE_CLASS))
        for tool in (t for t, c in TRIP_TABLE.items() if c == M_PUBLISH):
            self.assertNotIn(tool, m._MCP_ALLOWED["trip_mcp"], "a publishing tool is on the allow-list")

    def test_every_wire_name_is_short_enough_that_hermes_does_not_rename_it(self) -> None:
        """Hermes shortens a name over 64 characters with a hash suffix (mcp_prefixed_tool_name): the list would no longer
        match it. It is then refused (fail closed), which would make a listed tool unusable, so none may be that long."""
        for wire, table in ((TRIP_WIRE, TRIP_TABLE), (CONTROL_WIRE, CONTROL_TABLE)):
            for tool in table:
                self.assertLessEqual(len(wire + tool), 64, wire + tool)

    # --- the decision, tool by tool ----------------------------------------------------------------------------------------

    def test_a_listed_tool_runs_and_every_other_is_refused_with_the_right_words(self) -> None:
        for wire, table in ((TRIP_WIRE, TRIP_TABLE), (CONTROL_WIRE, CONTROL_TABLE)):
            for tool, klass in table.items():
                with self.subTest(tool=wire + tool, klass=klass):
                    result = self.guard(wire + tool, {"filePath": "/x.pdf", "id": 1}, "conv-7")
                    if klass in MCP_ALLOWED_CLASSES:
                        self.assertIsNone(result)
                    else:
                        self.refused(result, WRITE_BLOCK if tool in FILE_CLASS else BLOCK)

    def test_what_a_refused_file_tool_says_names_no_tool_and_sends_nobody_to_the_room(self) -> None:
        message = self.guard(TRIP_WIRE + "add_photo", {"filePath": "/x.jpg"}, "conv-7")["message"]
        self.assertEqual(message.count("."), 1)
        for jargon in ("mcp", "tool", "plugin", "conv-", "add_photo"):
            self.assertNotIn(jargon, message.lower())

    def test_the_named_cases_of_the_review(self) -> None:
        for tool in ("add_photo", "upload_booking_confirmation", "set_participant_avatar", "reset_participant_password",
                     "add_participant", "remove_participant", "bind_participant_telegram", "set_telegram_group",
                     "set_companion_connection", "upload_trip_logo", "clear_trip_logo", "set_trip_timezone",
                     "set_group_change_line", "publish_companion_reply", "publish_companion_group_update", "publish_daily_message"):
            with self.subTest(refused=tool):
                self.refused(self.guard(TRIP_WIRE + tool, {}, "conv-7"))
        for tool in ("add_plan_item", "update_plan_item", "delete_plan_item", "post_venue_comment", "post_photo_comment"):
            with self.subTest(allowed=tool):
                self.assertIsNone(self.guard(TRIP_WIRE + tool, {}, "conv-7"))

    def test_the_site_own_mcp_endpoint_tools_that_the_bridge_does_not_have_are_refused(self) -> None:
        """server/trip-mcp/tools.js is the site's own endpoint for connectors (upload-link getters, publish_moment, ...), not
        the companion's bridge. A name only it has is on no list, so it is refused wherever it turns up."""
        names = set(source_tool_names("server/trip-mcp/tools.js", r"""\b(?:tool|registerTool)\(\s*['"]([a-z_]+)['"]"""))
        unique = sorted(names - set(TRIP_TABLE))
        for expected in ("get_booking_confirmation_upload_link", "get_trip_logo_upload_link", "publish_moment"):
            self.assertIn(expected, unique)
        for tool in unique + ["get_photo_upload_link"]:  # the last is registered in a way the pattern above does not read
            with self.subTest(tool=tool):
                self.refused(self.guard(TRIP_WIRE + tool, {}, "conv-7"))

    def test_a_tool_of_any_other_connection_is_refused_even_under_a_name_the_trip_connection_has(self) -> None:
        for connection in ("some_other_name", "trip", "trip_mcp2", "Trip_MCP", "trip-mcp", "trip_mcp_", "x", "", "trip_mcp__x"):
            for tool in ("get_config", "get_phase_plan", "add_plan_item", "publish_daily_message", "list_resources"):
                with self.subTest(connection=connection, tool=tool):
                    self.refused(self.guard(f"mcp__{connection}__{tool}", {}, "conv-7"))
        # the control connection's tools are not the trip connection's, and the reverse
        self.refused(self.guard(CONTROL_WIRE + "get_config", {}, "conv-7"))
        self.refused(self.guard(TRIP_WIRE + "get_photo_saves", {}, "conv-7"))

    def test_a_name_that_is_not_exactly_connection_and_tool_is_refused(self) -> None:
        for name in ("mcp__trip_mcp__", "mcp__trip_mcp__get_config__x", "mcp__trip_mcp____get_config", "mcp__trip_mcp__get_config ",
                     "mcp__trip_mcp__GET_CONFIG", "mcp____get_config", "mcp__", "mcp____", "mcp__trip_mcp__get-config",
                     "mcp__trip_mcp__get_config_a1b2c3d4", "MCP__trip_mcp__get_config", "mcp__trip_mcp__\nget_config"):
            with self.subTest(name=name):
                self.refused(self.guard(name, {}, "conv-7"))

    def test_the_deferred_bridge_is_judged_by_the_same_list(self) -> None:
        def wrapped(*names):
            return {"calls": [{"name": n, "arguments": {}} for n in names]}
        self.assertIsNone(self.guard("tool_call", wrapped(TRIP_WIRE + "add_plan_item", TRIP_WIRE + "get_config"), "conv-7"))
        self.refused(self.guard("tool_call", wrapped(TRIP_WIRE + "get_config", TRIP_WIRE + "add_photo"), "conv-7"), WRITE_BLOCK)
        self.refused(self.guard("tool_call", wrapped(TRIP_WIRE + "reset_participant_password"), "conv-7"), BLOCK)
        self.refused(self.guard("tool_call", wrapped("mcp__elsewhere__get_config"), "conv-7"), BLOCK)

    def test_none_of_it_applies_outside_a_private_conversation(self) -> None:
        for thread in ("room", "4521", ""):
            for tool in list(TRIP_TABLE) + ["get_photo_upload_link"]:
                with self.subTest(thread=thread, tool=tool):
                    self.assertIsNone(self.guard(TRIP_WIRE + tool, {}, thread))
            self.assertIsNone(self.guard("mcp__elsewhere__anything", {}, thread))

    def test_it_never_raises_on_a_name_it_cannot_parse(self) -> None:
        m = load_plugin()
        with session({"HERMES_SESSION_THREAD_ID": "conv-3"}):
            for name in ("mcp__" + "a" * 5000, "mcp__\x00__\x00", "mcp__é__é", "mcp__trip_mcp__" + "é" * 300):
                with self.subTest(name=name[:20]):
                    self.assertEqual(m._guard(tool_name=name, args=object(), session_id="s")["action"], "block")


BLOCK, WRITE_BLOCK = load_plugin().BLOCK_MESSAGE, load_plugin().WRITE_BLOCK_MESSAGE


# --- 1.3.0: where the climb up a session's ancestors stops is "unknown", never "not private" ---------------------------

def chain(length: int, *, top: dict | None = None, row_of=None) -> dict:
    """`length` sessions, s0 the youngest, each the child of the next; the last one is `top` (a root, no parent) unless given."""
    rows = {}
    for i in range(length):
        rows[f"s{i}"] = {"id": f"s{i}", "thread_id": None, "session_key": "agent:main:web:group:-1:room",
                         "parent_session_id": f"s{i + 1}" if i + 1 < length else None}
    if top is not None:
        rows[f"s{length - 1}"] = {**top, "id": f"s{length - 1}"}
    return rows


class TheAncestorClimbAnswersUnknownWhereItStops(GuardCase):
    """`_row_is_private` follows `parent_session_id` for a private ancestor (a branch of a private conversation). Where it
    cannot go on it used to answer False, "not private". 1.3.0: the root of the chain is False; a limit, a loop, a missing
    row and an id that is not a string are None, which the write rule refuses and the result filter withholds."""

    def private(self, rows: dict, start: str = "s0"):
        return load_plugin()._row_is_private(FakeSessionDB(rows), start)

    def test_a_chain_that_reaches_its_root_is_not_private(self) -> None:
        for length in (1, 2, 6, 7, 20):
            with self.subTest(length=length):
                self.assertIs(self.private(chain(length)), False)

    def test_a_private_session_anywhere_up_the_chain_makes_it_private(self) -> None:
        for length in (2, 6, 7, 20):
            with self.subTest(length=length):
                rows = chain(length, top={"thread_id": "conv-5", "session_key": "agent:main:web:group:-1:conv-5", "parent_session_id": None})
                self.assertIs(self.private(rows), True)

    def test_a_chain_longer_than_the_limit_is_unknown_and_not_not_private(self) -> None:
        m = load_plugin()
        too_long = chain(m._ANCESTOR_HOPS + 5)
        self.assertIsNone(self.private(too_long))
        # exactly at the limit: the root is reached on the last hop and says so
        self.assertIs(self.private(chain(m._ANCESTOR_HOPS)), False)
        self.assertIsNone(self.private(chain(m._ANCESTOR_HOPS + 1)))

    def test_a_private_session_beyond_the_limit_is_never_read_as_public(self) -> None:
        m = load_plugin()
        rows = chain(m._ANCESTOR_HOPS + 5, top={"thread_id": "conv-5", "session_key": None, "parent_session_id": None})
        self.assertIsNone(self.private(rows), "a private conversation at the far end was out of reach")

    # --- 1.3.1: the limit is past any real chain, and a long chain is climbed once

    def test_the_limit_is_far_past_any_chain_a_chat_can_grow(self) -> None:
        """1.3.0 stopped at 32: a chat with a daily reset (or /new) got a 33rd link in about a month, and its newest sessions were
        "unknown": refused a write, withheld from every search. A reviewer found 32 of 40 daily sessions."""
        self.assertGreaterEqual(load_plugin()._ANCESTOR_HOPS, 5000)

    def test_a_long_chain_that_ends_in_a_room_root_is_not_private(self) -> None:
        for length in (33, 40, 365, 1000, 1500, 5000):
            with self.subTest(length=length):
                self.assertIs(self.private(chain(length)), False)

    def test_a_private_ancestor_at_the_far_end_of_a_long_chain_is_found_whatever_the_young_links_say(self) -> None:
        """No shortcut: every link younger than the root says "room" in its own thread and key (a session handed over from a
        private conversation does), and it is the ancestor 1,500 links up that makes the session private."""
        private_root = {"thread_id": "conv-5", "session_key": "agent:main:web:group:-1:conv-5", "parent_session_id": None}
        for length in (40, 1500, 5000):
            with self.subTest(length=length):
                rows = chain(length, top=private_root)
                self.assertEqual({r["thread_id"] for k, r in rows.items() if k != f"s{length - 1}"}, {None})
                self.assertIs(self.private(rows), True)
        rows = chain(1500, top=private_root)
        for i in range(1499):
            rows[f"s{i}"]["thread_id"], rows[f"s{i}"]["session_key"] = "room", "agent:main:web:group:-1:room"
        self.assertIs(self.private(rows), True)

    def test_a_chain_is_climbed_once_for_every_session_of_it(self) -> None:
        """`_Sessions` is built for each hook call: a result with many hits of one lineage must not climb it once per hit."""
        m = load_plugin()
        rows = chain(1500)
        with session({}, rows=rows) as registry:
            sessions = m._Sessions()
            try:
                answers = [sessions.private(f"s{i}") for i in (0, 1, 2, 700, 1499, 0, 3)]
            finally:
                sessions.close()
        self.assertEqual(answers, [False] * 7)
        self.assertLessEqual(len(registry.lent[0].asked), 1500, "each row was read once")

    def test_what_a_climb_learned_on_the_way_is_kept_only_when_it_is_exact(self) -> None:
        m = load_plugin()
        # the root, a private row and a dead end settle every session the climb passed through
        known: dict = {}
        db = FakeSessionDB(chain(5))
        self.assertIs(m._row_is_private(db, "s0", known), False)
        self.assertEqual(known, {f"s{i}": False for i in range(5)})
        db.asked.clear()
        self.assertIs(m._row_is_private(db, "s3", known), False)
        self.assertEqual(db.asked, [], "answered from what the first climb learned")
        gone = chain(4)
        del gone["s3"]
        known = {}
        self.assertIsNone(m._row_is_private(FakeSessionDB(gone), "s0", known))
        self.assertEqual(known, {"s0": None, "s1": None, "s2": None, "s3": None}, "s3 is the one with no row")
        # a climb that ran out of hops says nothing about the sessions nearer the root
        original = m._ANCESTOR_HOPS
        m._ANCESTOR_HOPS = 10
        try:
            known = {}
            db = FakeSessionDB(chain(15))
            self.assertIsNone(m._row_is_private(db, "s0", known))
            self.assertEqual(known, {})
            self.assertIs(m._row_is_private(db, "s6", known), False, "its own chain is nine sessions long")
        finally:
            m._ANCESTOR_HOPS = original

    def test_the_result_filter_keeps_every_session_of_a_long_chat_and_drops_the_one_with_a_far_private_ancestor(self) -> None:
        m = load_plugin()
        rows = chain(40)
        result = json.dumps({"success": True, "mode": "discover", "query": "q", "count": 40,
                             "results": [{"session_id": f"s{i}", "snippet": "a"} for i in range(40)]})
        with session({}, rows=rows):
            out = json.loads(m._transform(tool_name="session_search", result=result) or result)
        self.assertEqual(len(out["results"]), 40, "1.3.0 kept 32")
        private_root = {"thread_id": "conv-5", "session_key": None, "parent_session_id": None}
        rows = chain(1200, top=private_root)
        rows["ok"] = {"id": "ok", "thread_id": "room", "session_key": "agent:main:web:group:-1:room", "parent_session_id": None}
        result = json.dumps({"success": True, "mode": "discover", "query": "q", "count": 2,
                             "results": [{"session_id": "s0", "snippet": "a"}, {"session_id": "ok", "snippet": "b"}]})
        with session({}, rows=rows):
            out = json.loads(m._transform(tool_name="session_search", result=result))
        self.assertEqual([r["session_id"] for r in out["results"]], ["ok"])

    def test_a_loop_is_unknown(self) -> None:
        rows = chain(3)
        rows["s2"]["parent_session_id"] = "s0"
        self.assertIsNone(self.private(rows))
        rows["s2"]["parent_session_id"] = "s2"
        self.assertIsNone(self.private(rows))

    def test_a_parent_that_has_no_row_is_unknown(self) -> None:
        rows = chain(3)
        del rows["s2"]
        self.assertIsNone(self.private(rows))
        self.assertIsNone(self.private({}, "s0"), "the session itself has no row")

    def test_a_parent_id_that_is_not_an_id_is_unknown_but_no_parent_is_the_root(self) -> None:
        for parent, expected in ((None, False), ("", False), (7, None), (["s1"], None), (True, None)):
            with self.subTest(parent=parent):
                rows = chain(2)
                rows["s0"]["parent_session_id"] = parent
                self.assertIs(self.private(rows), expected)
        self.assertIsNone(load_plugin()._row_is_private(FakeSessionDB({}), None))
        self.assertIsNone(load_plugin()._row_is_private(FakeSessionDB({}), 5))

    def test_the_write_rule_refuses_a_session_whose_climb_stopped(self) -> None:
        m = load_plugin()
        for label, rows in (("too long", chain(m._ANCESTOR_HOPS + 5)),
                            ("loop", {"s0": {**chain(1)["s0"], "parent_session_id": "s0"}}),
                            ("missing parent", {"s0": {**chain(1)["s0"], "parent_session_id": "gone"}})):
            with self.subTest(case=label):
                with self.assertLogs("private_conversation_guard_under_test", level="WARNING") as logged:
                    result = self.run_tool("write_file", {"path": "x"}, rows=rows, session_id="s0")
                self.assertEqual(result["action"], "block")
                self.assertIn("nothing places", "\n".join(logged.output))
        # and a chain that does reach its root is placed (public): the write is not refused
        self.assertIsNone(self.run_tool("write_file", {"path": "x"}, rows=chain(10), session_id="s0"))

    def test_a_delegated_child_is_placed_by_its_lineage(self) -> None:
        """`delegate_task` builds the child with a session database and `parent_session_id` (tools/delegate_tool.py
        `_build_child_agent`), so its row has no thread or key of its own and its parent's has: a child of the room is placed
        (not private, not refused), a child of a private conversation is private."""
        child = {"id": "c", "thread_id": None, "session_key": None, "parent_session_id": "p"}
        self.assertIsNone(self.run_tool("write_file", {"path": "x"}, rows={"c": child, "p": ROOM_ROW}, session_id="c"))
        self.assertEqual(self.run_tool("write_file", {"path": "x"}, rows={"c": child, "p": PRIVATE_ROW}, session_id="c")["action"], "block")

    def run_tool(self, tool, args, *, rows, session_id="s0"):
        with session({}, rows=rows):
            return load_plugin()._guard(tool_name=tool, args=args, session_id=session_id, turn_id="t", tool_call_id="c")

    def test_the_result_filter_withholds_a_session_whose_climb_stopped(self) -> None:
        m = load_plugin()
        rows = chain(m._ANCESTOR_HOPS + 5)
        rows["ok"] = {"id": "ok", "thread_id": "room", "session_key": "agent:main:web:group:-1:room", "parent_session_id": None}
        result = json.dumps({"success": True, "mode": "discover", "query": "q", "count": 2,
                             "results": [{"session_id": "s0", "snippet": "a"}, {"session_id": "ok", "snippet": "b"}]})
        with session({}, rows=rows):
            out = json.loads(m._transform(tool_name="session_search", result=result))
        self.assertEqual([r["session_id"] for r in out["results"]], ["ok"])


PRIV_MARK = "zebralantern77"  # a word only a private conversation said
ROOM_MARK = "kiwiharbor42"    # a word only the room said
ROWS = {
    "priv": {"id": "priv", "thread_id": "conv-5", "session_key": "agent:main:web:group:-1:conv-5"},
    "priv_key_only": {"id": "priv_key_only", "thread_id": None, "session_key": "agent:main:web:group:-1:conv-8:u1"},
    "priv_child": {"id": "priv_child", "thread_id": "conv-5", "session_key": "agent:main:web:group:-1:conv-5", "parent_session_id": "priv"},
    "room": {"id": "room", "thread_id": "room", "session_key": "agent:main:web:group:-1:room"},
    "tg": {"id": "tg", "thread_id": None, "session_key": "agent:main:telegram:dm:55"},
    "child_of_priv": {"id": "child_of_priv", "thread_id": "room", "session_key": "agent:main:web:group:-1:room", "parent_session_id": "priv"},
}


def entry(sid: str, mark: str, **extra) -> dict:
    """The shape of one discovery / browse hit as tools/session_search_tool.py builds it."""
    return {"session_id": sid, "when": "December 24, 2026", "source": "web", "title": f"about {mark}", "snippet": f"we said {mark}",
            "messages": [{"id": 3, "role": "user", "content": f"{mark} please"}], "link": f"@session:trip/{sid}", **extra}


def discovery(*entries) -> str:
    return json.dumps({"success": True, "mode": "discover", "query": "q", "results": list(entries), "count": len(entries),
                       "sessions_searched": len(entries), "link_hint": "write the link"})


class TheResultFilterAgainstStandIns(unittest.TestCase):
    """Every session_search result, in every session, loses what belongs to a conv-N session. Fail closed: what cannot be
    placed is dropped, and the callback never returns None for a search result it could not handle (Hermes passes the
    original through when a transform callback raises or returns nothing)."""

    def transform(self, tool, result, *, env=None, rows=ROWS, **session_kwargs):
        with session(env if env is not None else {}, rows=rows, **session_kwargs) as registry:
            out = load_plugin()._transform(tool_name=tool, args={"query": "q"}, result=result, session_id="s", turn_id="t",
                                           tool_call_id="c", duration_ms=1, status="ok", error_type="", error_message="")
            self.last_registry = registry
            return out

    def assertNoPrivateWords(self, out) -> None:
        self.assertIsInstance(out, str)
        for word in (PRIV_MARK, "conv-5", "conv-8", "priv_key_only", "priv_child", '"priv"'):
            self.assertNotIn(word, out)

    def test_a_discovery_keeps_the_room_and_loses_the_private_hits(self) -> None:
        raw = discovery(entry("priv", PRIV_MARK), entry("room", ROOM_MARK), entry("priv_key_only", PRIV_MARK), entry("tg", ROOM_MARK))
        for env in ({}, {"HERMES_SESSION_THREAD_ID": "room"}, {"HERMES_SESSION_THREAD_ID": "conv-5"}, {"HERMES_SESSION_PLATFORM": "telegram"}):
            with self.subTest(env=env):
                out = self.transform("session_search", raw, env=env)
                self.assertNoPrivateWords(out)
                got = json.loads(out)
                self.assertEqual([r["session_id"] for r in got["results"]], ["room", "tg"])
                self.assertEqual(got["count"], 2, "the count says what is left")
                self.assertEqual(got["mode"], "discover")
                self.assertEqual(len(self.last_registry.lent), len(self.last_registry.released))

    def test_a_hit_in_a_child_of_a_private_session_goes_too(self) -> None:
        """`parent_session_id` is the lineage root a compressed session continues from; the child may sit under a private root."""
        out = self.transform("session_search", discovery(entry("room", ROOM_MARK, parent_session_id="priv"), entry("tg", ROOM_MARK)))
        self.assertEqual([r["session_id"] for r in json.loads(out)["results"]], ["tg"])
        # and a session whose own row says room but whose ancestor was private
        out = self.transform("session_search", discovery(entry("child_of_priv", ROOM_MARK), entry("tg", ROOM_MARK)))
        self.assertEqual([r["session_id"] for r in json.loads(out)["results"]], ["tg"])

    def test_a_session_it_cannot_place_is_dropped(self) -> None:
        """No row (another profile's database, a session just deleted) means no proof it is not private."""
        out = self.transform("session_search", discovery(entry("unknown", ROOM_MARK), entry("tg", ROOM_MARK)))
        self.assertEqual([r["session_id"] for r in json.loads(out)["results"]], ["tg"])

    def test_browse_read_and_scroll_shapes(self) -> None:
        browse = json.dumps({"success": True, "mode": "browse", "count": 2, "results": [
            {"session_id": "priv", "link": "@session:priv", "title": PRIV_MARK, "preview": f"{PRIV_MARK} hi"},
            {"session_id": "room", "link": "@session:room", "title": None, "preview": ROOM_MARK}]})
        got = json.loads(self.transform("session_search", browse))
        self.assertEqual([r["session_id"] for r in got["results"]], ["room"])
        self.assertEqual(got["count"], 1)
        for mode in ("read", "scroll"):
            private = json.dumps({"success": True, "mode": mode, "session_id": "priv", "link": "@session:priv",
                                  "session_meta": {"title": PRIV_MARK}, "messages": [{"id": 1, "role": "user", "content": PRIV_MARK}]})
            out = self.transform("session_search", private)
            self.assertNoPrivateWords(out)
            self.assertFalse(json.loads(out)["success"], "a private session read or scrolled is refused, not emptied")
            public = json.dumps({"success": True, "mode": mode, "session_id": "room", "messages": [{"id": 1, "role": "user", "content": ROOM_MARK}]})
            self.assertIsNone(self.transform("session_search", public), "an untouched result is left as it is")

    def test_nothing_says_that_a_hidden_session_matched(self) -> None:
        """What is left must not tell the room that something was taken out: not `sessions_searched`, not a `Showing N` line."""
        raw = json.loads(discovery(entry("priv", PRIV_MARK), entry("room", ROOM_MARK)))
        raw["sessions_searched"] = 2
        got = json.loads(self.transform("session_search", json.dumps(raw)))
        self.assertNotIn("sessions_searched", got)
        self.assertEqual(got["count"], 1)
        browse = {"success": True, "mode": "browse", "count": 2, "message": "Showing 2 most recent sessions.", "results": [
            {"session_id": "priv", "link": "@session:priv", "preview": PRIV_MARK}, {"session_id": "room", "link": "@session:room"}]}
        self.assertNotIn("message", json.loads(self.transform("session_search", json.dumps(browse))))
        # an untouched result keeps both
        whole = json.loads(discovery(entry("room", ROOM_MARK)))
        whole["sessions_searched"] = 1
        self.assertIsNone(self.transform("session_search", json.dumps(whole)))

    def test_a_success_payload_of_a_shape_it_does_not_know_is_refused(self) -> None:
        """A dict that names no session cannot be judged: a success payload must be one of the four shapes, with a session_id
        wherever a session is."""
        words = {"role": "user", "content": PRIV_MARK}
        for odd in (
            {"success": True, "mode": "discover", "results": [{"messages": [words]}]},          # an entry that names no session
            {"success": True, "mode": "browse", "results": [{"session_id": "", "preview": PRIV_MARK}]},
            {"success": True, "mode": "browse", "results": "not a list " + PRIV_MARK},
            {"success": True, "mode": "read", "messages": [words]},                              # a read with no session_id
            {"success": True, "mode": "scroll", "session_id": 7, "messages": [words]},
            {"success": True, "mode": "a-new-shape", "sessions": [{"messages": [words]}]},
            {"success": True, "messages": [words]},
            [{"success": True, "session_id": "priv"}],
        ):
            with self.subTest(odd=odd):
                out = self.transform("session_search", json.dumps(odd))
                self.assertIsInstance(out, str)
                self.assertNoPrivateWords(out)
        # an error payload is the tool's own words and is left as it is
        self.assertIsNone(self.transform("session_search", json.dumps({"success": False, "error": "scroll requires integer around_message_id"})))

    def test_what_is_all_public_is_left_alone(self) -> None:
        self.assertIsNone(self.transform("session_search", discovery(entry("room", ROOM_MARK), entry("tg", ROOM_MARK))))
        self.assertIsNone(self.transform("session_search", json.dumps({"success": False, "error": "session_id not found: x"})))
        self.assertIsNone(self.transform("session_search", discovery()))

    def test_other_tools_are_not_touched(self) -> None:
        for tool in ("get_today", "read_file", "memory", "mcp__trip_mcp__get_config"):
            self.assertIsNone(self.transform(tool, discovery(entry("priv", PRIV_MARK))))

    def test_the_wire_alias_is_filtered_too(self) -> None:
        self.assertNoPrivateWords(self.transform("chat_history_lookup", discovery(entry("priv", PRIV_MARK))))

    def test_a_result_it_cannot_read_is_replaced_not_passed(self) -> None:
        for raw in ("plain text with " + PRIV_MARK, "", "[1, 2", None, 5, {"results": [entry("priv", PRIV_MARK)]}, "null", "7", '"s"',
                    json.dumps([entry("priv", PRIV_MARK)])):
            with self.subTest(raw=raw):
                out = self.transform("session_search", raw)
                self.assertIsInstance(out, str, "None would let Hermes pass the original through")
                self.assertNoPrivateWords(out)

    def test_a_database_that_cannot_be_asked_drops_everything_and_does_not_raise(self) -> None:
        raw = discovery(entry("room", ROOM_MARK))
        for kwargs in ({"db_raises": True}, {"import_fails": True}):
            with self.subTest(kwargs=kwargs):
                out = self.transform("session_search", raw, **kwargs)
                self.assertIsInstance(out, str)
                self.assertEqual(json.loads(out).get("results", []), [])
                self.assertNotIn(ROOM_MARK, out)

    def test_nothing_it_is_handed_raises(self) -> None:
        m = load_plugin()
        with session({}, rows=ROWS):
            for bad in (dict(), dict(tool_name=None), dict(tool_name=5, result=7), dict(tool_name="session_search"),
                        dict(tool_name="session_search", result=object()), dict(tool_name="session_search", result=discovery(entry(None, "x"))),
                        dict(tool_name="session_search", result=json.dumps({"results": [None, 3, "x", [], {"session_id": 4}]}))):
                with self.subTest(bad=bad):
                    out = m._transform(**bad)
                    if bad.get("tool_name") == "session_search":
                        self.assertIsInstance(out, str)

    def test_a_nested_private_session_in_a_public_result_is_still_found(self) -> None:
        nested = json.dumps({"success": True, "mode": "discover", "results": [
            {"session_id": "room", "messages": [{"role": "user", "content": ROOM_MARK}],
             "related": [{"session_id": "priv", "snippet": PRIV_MARK}]}], "count": 1})
        self.assertNoPrivateWords(self.transform("session_search", nested))


# Runs INSIDE Hermes' interpreter: the plugin installed the way the installer installs it, then Hermes' real dispatch.
DRIVER = textwrap.dedent('''
    import json, sys
    sys.path.insert(0, sys.argv[1])
    # The order a real gateway has: the command line sets its logging up (agent.log), plugins load during that start, and only
    # later does the gateway add gateway.log (gateway/run.py setup_logging(mode="gateway")). The line the plugin logs when it is
    # armed therefore lands in agent.log and not in gateway.log, which is where the installer and the refresh look for it. Doing
    # the gateway's call first would put it in both and hide that (1.3.1's tests did, and its scripts read the wrong file).
    import hermes_logging
    hermes_logging.setup_logging(mode="cli")
    from hermes_cli.plugins import discover_plugins, _dispatch_pre_tool_call_hooks
    from gateway.session_context import set_session_vars, clear_session_vars
    discover_plugins(force=True) if "force" in discover_plugins.__code__.co_varnames else discover_plugins()
    hermes_logging.setup_logging(mode="gateway")
    import contextvars, concurrent.futures

    def run(thread, tool, args, platform="telegram", cron=False):
        if cron:
            # What cron/scheduler.py `_CronRunScope` binds: no platform, chat, thread or key, and the job flag.
            tokens = set_session_vars(platform="", chat_id="", thread_id="", session_key="", cron_session="1")
        else:
            tokens = set_session_vars(platform=platform, chat_id="-100123", chat_type="group", thread_id=thread,
                                      # the gateway always binds a key (gateway/run.py `_set_session_env`); a chat with no topic has none after the chat id
                                      session_key=f"familytrip:{platform}:group:-100123:{thread}" if thread else f"familytrip:{platform}:group:-100123")
        try:
            return _dispatch_pre_tool_call_hooks(tool, args, session_id="s", turn_id="t", tool_call_id="c")[0]
        finally:
            clear_session_vars(tokens)

    out = {}
    # The command line: no gateway session has ever been bound in this process (checked before anything binds one).
    from gateway.session_context import session_context_engaged
    out["cli_engaged_before_any_binding"] = session_context_engaged()
    out["cli_write_file"] = _dispatch_pre_tool_call_hooks("write_file", {"path": "x", "content": "c"}, session_id="s", turn_id="t", tool_call_id="c")[0]
    for name, (thread, tool, args, *mode) in json.loads(sys.argv[2]).items():
        out[name] = run(thread, tool, args, cron=bool(mode))
    # The way Hermes runs a tool worker: a thread that carries the caller's context.
    tokens = set_session_vars(platform="telegram", chat_id="-100123", chat_type="group", thread_id="conv-5")
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        ctx = contextvars.copy_context()
        out["from_a_worker_thread"] = pool.submit(ctx.run, lambda: _dispatch_pre_tool_call_hooks("cronjob_manage", {"action": "create"}, session_id="s", turn_id="t", tool_call_id="c")[0]).result()
    clear_session_vars(tokens)
    # The post-turn memory review: Hermes starts it on a thread wrapped with propagate_context_to_thread. Its memory call
    # must still be vetoed there, or the one automatic writer of memory in a conversation is the gap.
    import threading
    from tools.thread_context import propagate_context_to_thread
    box = {}
    def review_fork():
        box["review_memory"] = _dispatch_pre_tool_call_hooks("memory", {"action": "add", "target": "memory", "content": "c"}, session_id="s", turn_id="t", tool_call_id="c")[0]
        box["review_skill"] = _dispatch_pre_tool_call_hooks("skill_manage", {"action": "create", "name": "n"}, session_id="s", turn_id="t", tool_call_id="c")[0]
        box["review_write"] = _dispatch_pre_tool_call_hooks("write_file", {"path": "x", "content": "c"}, session_id="s", turn_id="t", tool_call_id="c")[0]
    tokens = set_session_vars(platform="telegram", chat_id="-100123", chat_type="group", thread_id="conv-5")
    worker = threading.Thread(target=propagate_context_to_thread(review_fork), name="bg-review")
    worker.start(); worker.join(30)
    clear_session_vars(tokens)
    out["from_the_review_thread"] = box.get("review_memory", "NOT RUN")
    out["review_thread_skill_manage"] = box.get("review_skill", "NOT RUN")
    out["review_thread_write_file"] = box.get("review_write", "NOT RUN")
    from hermes_cli.plugins import iter_hook_callbacks
    out["transform_callbacks"] = [getattr(cb, "__module__", "") + "." + getattr(cb, "__name__", "") for cb in iter_hook_callbacks("transform_tool_result")]
    from tools.mcp_tool_schema import mcp_prefixed_tool_name
    # Every name the allow-list matches, as Hermes writes it for the two connections (a mismatch fails closed: the tool is refused).
    out["wire_names"] = {c: {t: mcp_prefixed_tool_name(c, t) for t in tools} for c, tools in json.loads(sys.argv[3]).items()}
    import model_tools
    from tools.registry import registry
    names = set(registry.get_all_tool_names())
    out["registered"] = {"cronjob_manage": "cronjob_manage" in names, "send_message": "send_message" in names,
                         "memory": "memory" in names, "session_search": "session_search" in names}
    out["registry_names"] = sorted(names)
    from tools.tool_labels import BRIDGE_TOOL_NAMES   # tool_search_catalog needs snowballstemmer, which this venv lacks
    out["bridge_names"] = sorted(BRIDGE_TOOL_NAMES)
    # A session nothing places, in a process that has bound a gateway session before (every call above did): the curator's
    # shape. Its fork is built the way agent/curator.py `_run_llm_review` builds it, and it has no session row to place it by.
    out["engaged_after_bindings"] = session_context_engaged()
    for name in ("skill_manage", "skill_view", "write_file", "memory"):
        out["unplaced_" + name] = _dispatch_pre_tool_call_hooks(name, {"action": "patch", "name": "n"}, session_id="curator-nobody", turn_id="t", tool_call_id="c")[0]
    # 1.3.1: HERMES_CRON_SESSION in the PROCESS ENVIRONMENT alone (the ContextVar never set: a gateway turn binds it to _UNSET, and an
    # empty Context starts there) is not a job: the same unplaced session is refused with it set. A real job (the ContextVar bound
    # to "1": the "write_file_in_a_job" case above) still writes.
    import os
    from gateway.session_context import _VAR_MAP, _UNSET
    def env_flag_only():
        out_ = {"unset_here": _VAR_MAP["HERMES_CRON_SESSION"].get() is _UNSET}
        os.environ["HERMES_CRON_SESSION"] = "1"
        try:
            out_["write_file"] = _dispatch_pre_tool_call_hooks("write_file", {"path": "x", "content": "c"}, session_id="curator-nobody", turn_id="t", tool_call_id="c")[0]
        finally:
            del os.environ["HERMES_CRON_SESSION"]
        return out_
    out["env_cron_flag"] = contextvars.Context().run(env_flag_only)
    from run_agent import AIAgent
    fork = AIAgent(model="x-model", provider="openrouter", api_key="sk-dummy", base_url="http://127.0.0.1:9/v1",
                   enabled_toolsets=["skills"], max_iterations=1, quiet_mode=True, platform="curator",
                   skip_context_files=True, skip_memory=True)
    out["curator_fork"] = {"has_session_db": fork._session_db is not None, "tools": sorted(t["function"]["name"] for t in (fork.tools or []))}
    import agent.curator as curator
    out["curator_consolidate_default"] = curator.DEFAULT_CONSOLIDATE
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
    "memory_add_in_private": ["conv-5", "memory", {"action": "add", "target": "memory", "content": "c"}],
    "memory_batch_in_private": ["conv-5", "memory", {"target": "memory", "operations": [{"action": "add", "content": "c"}]}],
    "memory_in_room": ["room", "memory", {"action": "add", "target": "memory", "content": "c"}],
    "memory_no_thread": ["", "memory", {"action": "add", "target": "memory", "content": "c"}],
    "search_in_private": ["conv-5", "session_search", {"query": "x"}],
    "search_in_room": ["room", "session_search", {"query": "x"}],
    "write_file_in_private": ["conv-5", "write_file", {"path": "memories/MEMORY.md", "content": "c"}],
    "patch_in_private": ["conv-5", "patch", {"path": "SOUL.md", "old_string": "a", "new_string": "b"}],
    "skill_manage_in_private": ["conv-5", "skill_manage", {"action": "create", "name": "n", "content": "c"}],
    "terminal_in_private": ["conv-5", "terminal", {"command": "echo hi > skills/x"}],
    "web_extract_in_private": ["conv-5", "web_extract", {"urls": ["https://example.com"]}],
    "read_file_in_private": ["conv-5", "read_file", {"path": "references/sources.md"}],
    "search_files_in_private": ["conv-5", "search_files", {"pattern": "x"}],
    "mcp_read_in_private": ["conv-5", "mcp__trip_mcp__get_phase_plan", {}],
    "mcp_plan_edit_in_private": ["conv-5", "mcp__trip_mcp__add_plan_item", {"phase": "p1", "title": "t"}],
    "mcp_file_in_private": ["conv-5", "mcp__trip_mcp__add_photo", {"filePath": "/x.jpg"}],
    "mcp_organizer_in_private": ["conv-5", "mcp__trip_mcp__reset_participant_password", {"username": "u"}],
    "mcp_other_connection_in_private": ["conv-5", "mcp__elsewhere__get_config", {}],
    "mcp_file_in_room": ["room", "mcp__trip_mcp__add_photo", {"filePath": "/x.jpg"}],
    "mcp_organizer_no_thread": ["", "mcp__trip_mcp__reset_participant_password", {"username": "u"}],
    "mcp_organizer_in_a_job": ["", "mcp__trip_mcp__reset_participant_password", {"username": "u"}, "cron"],
    "wire_name_of_a_writer_in_private": ["conv-5", "mcp__write_file", {"path": "x"}],
    "bridge_search_in_private": ["conv-5", "tool_search", {"queries": ["plan"]}],
    "bridge_describe_in_private": ["conv-5", "tool_describe", {"names": ["mcp__trip_mcp__get_phase_plan"]}],
    "bridge_call_read_in_private": ["conv-5", "tool_call", {"calls": [{"name": "mcp__trip_mcp__get_phase_plan", "arguments": {}}]}],
    "bridge_call_write_in_private": ["conv-5", "tool_call", {"calls": [{"name": "write_file", "arguments": {"path": "x"}}]}],
    "bridge_call_publish_in_private": ["conv-5", "tool_call", {"calls": [{"name": "mcp__trip_mcp__publish_daily_message", "arguments": {}}]}],
    "write_file_in_room": ["room", "write_file", {"path": "x", "content": "c"}],
    "write_file_no_thread": ["", "write_file", {"path": "x", "content": "c"}],
    "skill_manage_in_room": ["room", "skill_manage", {"action": "create"}],
    "write_file_in_a_job": ["", "write_file", {"path": "x", "content": "c"}, "cron"],
    "skill_manage_in_a_job": ["", "skill_manage", {"action": "create"}, "cron"],
}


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
        env = {"PATH": "/usr/bin:/bin", "HOME": cls.tmp.name, "TMPDIR": cls.tmp.name, "HERMES_HOME": str(home), **HERMES_QUIET_ENV}
        done = subprocess.run(
            [str(HERMES_PY), "-I", str(driver), str(HERMES_ROOT), json.dumps(CASES),
             json.dumps({"trip-mcp": sorted(TRIP_TABLE), "trip-control": sorted(CONTROL_TABLE)})],
            capture_output=True, text=True, env=env, timeout=180,
        )
        assert done.returncode == 0 and "RESULT" in done.stdout, (done.stdout + done.stderr)[-2500:]
        cls.out = json.loads(done.stdout.split("RESULT", 1)[1])
        cls.home = home

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp.cleanup()

    def test_the_plugin_logs_its_armed_line_where_the_installer_looks(self) -> None:
        """scripts/companion-install-host.sh and scripts/companion-refresh-prompts.sh read agent.log for this line after they
        start the gateway. The driver follows the order a real gateway has (logging for the command line, plugins loaded, then
        `setup_logging(mode="gateway")`), and Hermes' own logging puts the line in agent.log ONLY: gateway.log did not exist when
        the plugin logged it. The scripts' pattern matches the line Hermes REALLY wrote, whole."""
        version = load_plugin().__version__
        needle = f"private-conversation-guard v{version} armed"
        agent_lines = [ln for ln in (self.home / "logs" / "agent.log").read_text().splitlines() if needle in ln]
        self.assertEqual(len(agent_lines), 1, agent_lines)
        self.assertRegex(agent_lines[0], r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3} INFO hermes_plugins\.hermes_private_conversation_guard: "
                                        r"private-conversation-guard v[0-9.]+ armed \(pre_tool_call, transform_tool_result\)$")
        self.assertTrue((self.home / "logs" / "gateway.log").exists(), "the premise: the gateway's own log was opened, after the plugin loaded")
        self.assertNotIn(needle, (self.home / "logs" / "gateway.log").read_text(),
                         "a line logged at plugin load never reaches gateway.log: a script that looks there fails on a healthy gateway")
        for script_name in ("companion-install-host.sh", "companion-refresh-prompts.sh"):
            with self.subTest(script=script_name):
                self.assertTrue(armed_line_matches(script_name, version, agent_lines[0]))
                self.assertFalse(armed_line_matches(script_name, version, agent_lines[0].replace(f"v{version}", "v0.0.1")))

    def test_the_process_environments_cron_flag_does_not_exempt_a_session(self) -> None:
        self.assertIs(self.out["env_cron_flag"]["unset_here"], True, "the premise: only the environment carries the flag")
        self.assertIsInstance(self.out["env_cron_flag"]["write_file"], str, self.out["env_cron_flag"]["write_file"])
        self.assertIsNone(self.out["write_file_in_a_job"], "the ContextVar a real job binds still exempts it")

    def test_a_session_nothing_places_is_refused_in_a_gateway_process(self) -> None:
        """What the curator's fork is: a gateway process (a session has been bound before), no context of its own, no row."""
        self.assertIs(self.out["engaged_after_bindings"], True, "the premise: this process is a gateway")
        for name, words in (("skill_manage", "saved or changed"), ("write_file", "saved or changed"), ("memory", "not saved")):
            with self.subTest(tool=name):
                self.assertIsInstance(self.out["unplaced_" + name], str, self.out["unplaced_" + name])
                self.assertIn(words, self.out["unplaced_" + name])
        self.assertIsNone(self.out["unplaced_skill_view"], "what is on the read-only list is not refused")

    def test_the_curators_consolidation_fork_is_unplaced_and_off_by_default(self) -> None:
        """The facts README.md's curator paragraph rests on, read from the live Hermes: the consolidation pass is off unless
        `curator.consolidate` says so, its fork has no session database (so no row, so nothing places it) and its tools are the
        three of the `skills` toolset, of which only `skill_manage` is refused."""
        self.assertIs(self.out["curator_consolidate_default"], False)
        self.assertEqual(self.out["curator_fork"], {"has_session_db": False, "tools": ["skill_manage", "skill_view", "skills_list"]})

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

    def test_memory_is_vetoed_in_a_private_conversation_in_every_shape_and_not_elsewhere(self) -> None:
        for case in ("memory_add_in_private", "memory_batch_in_private"):
            with self.subTest(case=case):
                self.assertIsInstance(self.out[case], str)
                self.assertIn("not saved", self.out[case])
        for case in ("memory_in_room", "memory_no_thread"):
            with self.subTest(case=case):
                self.assertIsNone(self.out[case])

    def test_session_search_is_vetoed_in_a_private_conversation_and_not_elsewhere(self) -> None:
        self.assertIn("earlier conversations", self.out["search_in_private"])
        self.assertIsNone(self.out["search_in_room"])

    def test_the_post_turn_memory_review_thread_still_carries_the_conversation(self) -> None:
        """Hermes writes memory from the conversation after a turn, on a thread it wraps with propagate_context_to_thread
        (run_agent.py `_spawn_background_review_now`). If that thread lost the session context this guard would allow the one
        automatic writer, and every other test here would still pass."""
        self.assertIsInstance(self.out["from_the_review_thread"], str, self.out["from_the_review_thread"])
        self.assertIn("not saved", self.out["from_the_review_thread"])

    def test_the_post_turn_review_cannot_write_a_skill_or_a_file_from_a_private_conversation(self) -> None:
        """The same background thread: Hermes' skill review calls `skill_manage`; a file write is any tool of the `file` set."""
        for key in ("review_thread_skill_manage", "review_thread_write_file"):
            with self.subTest(call=key):
                self.assertIsInstance(self.out[key], str, self.out[key])
                self.assertIn("private conversation", self.out[key])

    def test_a_writer_is_vetoed_in_a_private_conversation_through_hermes_own_dispatch(self) -> None:
        for case in ("write_file_in_private", "patch_in_private", "skill_manage_in_private", "terminal_in_private",
                     "web_extract_in_private", "wire_name_of_a_writer_in_private"):
            with self.subTest(case=case):
                self.assertIsInstance(self.out[case], str, f"{case}: {self.out[case]!r}")
                self.assertIn("saved or changed", self.out[case])

    def test_the_deferred_tool_bridge_still_reaches_the_trip_and_nothing_else(self) -> None:
        """Hermes defers MCP tools behind tool_search / tool_describe / tool_call by default. A guard that refused the bridge
        would refuse every read of the trip in a private conversation."""
        self.assertEqual(self.out["bridge_names"], sorted(BRIDGE_TOOLS), "Hermes changed its bridge tools: re-read the guard")
        for case in ("bridge_search_in_private", "bridge_describe_in_private", "bridge_call_read_in_private"):
            with self.subTest(case=case):
                self.assertIsNone(self.out[case], f"{case}: {self.out[case]!r}")
        self.assertIn("saved or changed", self.out["bridge_call_write_in_private"])
        self.assertIn("Back to everyone", self.out["bridge_call_publish_in_private"])

    def test_mcp_tools_off_the_list_are_vetoed_in_a_private_conversation_through_hermes_own_dispatch(self) -> None:
        self.assertIsNone(self.out["mcp_plan_edit_in_private"], "a plan edit stays allowed (D-5)")
        self.assertIn("saved or changed", self.out["mcp_file_in_private"])
        self.assertIn("Back to everyone", self.out["mcp_organizer_in_private"])
        self.assertIn("Back to everyone", self.out["mcp_other_connection_in_private"])
        for case in ("mcp_file_in_room", "mcp_organizer_no_thread", "mcp_organizer_in_a_job"):
            with self.subTest(case=case):
                self.assertIsNone(self.out[case], f"{case}: {self.out[case]!r}")

    def test_what_the_companion_reads_with_is_not_vetoed_in_a_private_conversation(self) -> None:
        for case in ("read_file_in_private", "search_files_in_private", "mcp_read_in_private"):
            with self.subTest(case=case):
                self.assertIsNone(self.out[case])

    def test_the_room_a_chat_with_no_thread_a_scheduled_job_and_the_command_line_still_write(self) -> None:
        for case in ("write_file_in_room", "write_file_no_thread", "skill_manage_in_room", "write_file_in_a_job",
                     "skill_manage_in_a_job"):
            with self.subTest(case=case):
                self.assertIsNone(self.out[case], f"{case}: {self.out[case]!r}")
        self.assertIs(self.out["cli_engaged_before_any_binding"], False,
                      "the premise: the command line has bound no gateway session; Hermes changed what `engaged` means")
        self.assertIsNone(self.out["cli_write_file"])

    def test_every_tool_hermes_registers_is_in_the_table_the_guard_was_reviewed_against(self) -> None:
        """A Hermes that adds, renames or drops a tool fails here, loudly. The guard refuses an unknown tool anyway; this is
        what makes a person look at it, and at the table in the README."""
        registered = set(self.out["registry_names"])
        self.assertEqual(sorted(registered - set(TOOL_TABLE)), [], "Hermes registers a tool this table has not classified")
        self.assertEqual(sorted(set(TOOL_TABLE) - registered), [], "this table names a tool Hermes no longer registers")

    def test_the_guards_list_is_exactly_the_read_only_tools_of_the_table(self) -> None:
        listed = load_plugin()._READ_ONLY_TOOLS
        self.assertEqual(sorted(listed), ALLOWED_IN_PRIVATE)

    def test_memory_and_session_search_have_the_names_the_guard_matches(self) -> None:
        self.assertTrue(self.out["registered"]["memory"], "Hermes renamed the memory tool: the guard no longer matches it")
        self.assertTrue(self.out["registered"]["session_search"], "Hermes renamed session_search: the guard no longer matches it")

    def test_this_plugin_is_the_only_transform_of_a_tool_result_in_the_installed_set(self) -> None:
        """Hermes takes the first string a transform callback returns. Checked live, not only from the source."""
        callbacks = self.out["transform_callbacks"]
        self.assertEqual(len(callbacks), 1, callbacks)
        self.assertTrue(callbacks[0].endswith("._transform"), callbacks)

    def test_the_names_hermes_gives_every_listed_tool_are_the_ones_the_guard_matches(self) -> None:
        """The list is matched on the whole wire name: if Hermes named a connection's tools any other way (or shortened one),
        every listed tool would be refused (fail closed) and nothing else would say why."""
        m = load_plugin()
        for connection, tools in self.out["wire_names"].items():
            sanitised = connection.replace("-", "_")
            for tool, wire in tools.items():
                with self.subTest(wire=wire):
                    self.assertEqual(wire, f"mcp__{sanitised}__{tool}", "Hermes changed how it names a connection's tools")
                    self.assertLessEqual(len(wire), 64)
                    self.assertEqual(m._mcp_parts(wire), (sanitised, tool))
            self.assertIn(sanitised, m._MCP_ALLOWED)


# Runs INSIDE Hermes' interpreter: real sessions made by Hermes' own SessionStore, real messages in the real state.db,
# the REAL session_search in all four shapes, and the result passed through Hermes' real transform_tool_result dispatch.
SEARCH_DRIVER = textwrap.dedent('''
    import json, sys
    sys.path.insert(0, sys.argv[1])
    PRIV, ROOM = sys.argv[2], sys.argv[3]
    from pathlib import Path
    from hermes_cli.plugins import discover_plugins
    discover_plugins(force=True) if "force" in discover_plugins.__code__.co_varnames else discover_plugins()
    from gateway.config import GatewayConfig, Platform
    from gateway.session import SessionStore, SessionSource
    import hermes_state_registry
    from hermes_state import _default_db_path
    import model_tools
    from tools.session_search_tool import session_search

    store = SessionStore(Path(sys.argv[4]) / "sessions", GatewayConfig())
    def make(thread, user_id="u1"):
        src = SessionSource(platform=Platform.TELEGRAM, chat_id="-100123", chat_type="group", thread_id=thread, user_id=user_id)
        return store.get_or_create_session(src).session_id
    priv_sid, room_sid, other_sid = make("conv-5"), make("room"), make(None, "u2")
    db = hermes_state_registry.acquire()
    ids = {}
    for name, sid, mark in (("priv", priv_sid, PRIV), ("room", room_sid, ROOM)):
        ids[name] = db.append_message(sid, "user", f"we should talk about {mark} tonight")
        db.append_message(sid, "assistant", f"yes, {mark} it is")

    def through_hermes(tool, args, raw):
        ids_ = model_tools._CallIds("", other_sid, "c1", "t1", "")
        return model_tools._apply_transform_tool_result_hook(tool, args, raw, 1, ids_)

    out = {"sessions": {"priv": priv_sid, "room": room_sid}, "shapes": {}}
    calls = {
        "discovery": {"query": f"{PRIV} OR {ROOM}"},
        "browse": {},
        "read_private": {"session_id": priv_sid},
        "read_room": {"session_id": room_sid},
        "scroll_private": {"session_id": priv_sid, "around_message_id": ids["priv"]},
        "scroll_room": {"session_id": room_sid, "around_message_id": ids["room"]},
    }
    for name, args in calls.items():
        raw = session_search(db=db, current_session_id=other_sid, **args)
        out["shapes"][name] = {"raw": raw, "filtered": through_hermes("session_search", args, raw)}
    hermes_state_registry.release(db)
    print("RESULT" + json.dumps(out))
''')


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class TheFilterAgainstRealSessionSearch(unittest.TestCase):
    """The decisive check for the result filter: not a stand-in of what session_search returns, its real output."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        home = Path(cls.tmp.name) / "profile"
        target = home / "plugins" / PLUGIN_NAME
        target.mkdir(parents=True)
        for n in INSTALLED_FILES:
            shutil.copy(PLUGIN / n, target / n)
        (home / "config.yaml").write_text(f"plugins:\n  enabled:\n    - {PLUGIN_NAME}\n")
        driver = Path(cls.tmp.name) / "search_driver.py"
        driver.write_text(SEARCH_DRIVER)
        env = {"PATH": "/usr/bin:/bin", "HOME": cls.tmp.name, "TMPDIR": cls.tmp.name, "HERMES_HOME": str(home), **HERMES_QUIET_ENV}
        done = subprocess.run([str(HERMES_PY), "-I", str(driver), str(HERMES_ROOT), PRIV_MARK, ROOM_MARK, str(home)],
                              capture_output=True, text=True, env=env, timeout=180)
        assert done.returncode == 0 and "RESULT" in done.stdout, (done.stdout + done.stderr)[-2500:]
        cls.out = json.loads(done.stdout.split("RESULT", 1)[1])
        cls.shapes = cls.out["shapes"]

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp.cleanup()

    def test_the_session_rows_hermes_writes_carry_the_conversation(self) -> None:
        """The premise of the filter: the thread of a conversation is on the row Hermes' own SessionStore creates. The
        priv and room sessions are distinct, and a private marker is in the raw output of the unfiltered calls below."""
        self.assertNotEqual(self.out["sessions"]["priv"], self.out["sessions"]["room"])
        for name in ("discovery", "browse", "read_private", "scroll_private"):
            with self.subTest(shape=name):
                self.assertIn(PRIV_MARK if name != "browse" else self.out["sessions"]["priv"], self.shapes[name]["raw"],
                              "the test is vacuous if the unfiltered call never held the private session")

    def test_a_discovery_from_another_session_cannot_find_the_private_conversation(self) -> None:
        raw, filtered = self.shapes["discovery"]["raw"], self.shapes["discovery"]["filtered"]
        self.assertIn(ROOM_MARK, raw)
        self.assertIsInstance(filtered, str)
        # the `query` field echoes the searcher's own words (it asked for PRIV_MARK); what is checked is what came back
        found = json.dumps(json.loads(filtered)["results"])
        self.assertNotIn(PRIV_MARK, found)
        self.assertNotIn(self.out["sessions"]["priv"], filtered)
        self.assertIn(ROOM_MARK, found, "the room's own session is still found")

    def test_browse_does_not_list_it(self) -> None:
        filtered = self.shapes["browse"]["filtered"]
        self.assertNotIn(self.out["sessions"]["priv"], filtered)
        self.assertNotIn(PRIV_MARK, filtered)
        self.assertIn(self.out["sessions"]["room"], filtered)

    def test_reading_and_scrolling_it_by_id_is_refused(self) -> None:
        for name in ("read_private", "scroll_private"):
            with self.subTest(shape=name):
                filtered = self.shapes[name]["filtered"]
                self.assertIsInstance(filtered, str)
                self.assertNotIn(PRIV_MARK, filtered)
                self.assertFalse(json.loads(filtered)["success"])

    def test_reading_and_scrolling_the_room_is_untouched(self) -> None:
        for name in ("read_room", "scroll_room"):
            with self.subTest(shape=name):
                self.assertEqual(self.shapes[name]["filtered"], self.shapes[name]["raw"])
                self.assertIn(ROOM_MARK, self.shapes[name]["filtered"])


sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_companion_install_plugins as installer_fixture  # noqa: E402  (the real installer, a sandboxed HOME, a fake hermes)


HERMES_LOG_FORMAT = "%(asctime)s %(levelname)s%(session_tag)s %(name)s: %(message)s"   # hermes_logging.py _LOG_FORMAT


def real_armed_line(version: str, asctime: str = "2026-11-28 10:00:01,500") -> str:
    """The line Hermes' agent.log holds for the plugin's own `register()`: the message the plugin really logs (a stand-in
    ctx, the logger under the name Hermes' loader gives a directory plugin) through Hermes' format string."""
    import logging
    m = load_plugin()
    m.__version__ = version
    seen: list = []
    handler = logging.Handler()
    handler.emit = seen.append
    log = logging.getLogger("hermes_plugins.hermes_private_conversation_guard")
    m.logger = log
    log.setLevel(logging.INFO)
    log.addHandler(handler)
    try:
        m.register(types.SimpleNamespace(register_hook=lambda *a: None))
    finally:
        log.removeHandler(handler)
    record = seen[-1]
    record.session_tag = ""
    line = logging.Formatter(HERMES_LOG_FORMAT).format(record)
    return re.sub(r"^\S+ \S+", asctime, line, count=1)  # the clock is the only thing the test sets


def armed_pattern_function(script_name: str) -> str:
    text = (REPO / "scripts" / script_name).read_text()
    found = re.search(r"(?ms)^private_guard_armed_pattern\(\) \{.*?^\}", text)
    assert found, f"{script_name} has no private_guard_armed_pattern()"
    return found.group(0)


def armed_line_matches(script_name: str, version: str, line: str) -> bool:
    """Run the script's own matching function and `grep -E` it, the way the script does, over one line."""
    done = subprocess.run(
        ["bash", "-c", armed_pattern_function(script_name) + '\nprintf "%s\\n" "$LINE" | grep -E -- "$(private_guard_armed_pattern "$VERSION")" >/dev/null'],
        env={"PATH": "/usr/bin:/bin", "LINE": line, "VERSION": version}, capture_output=True, text=True)
    assert done.returncode in (0, 1), done.stderr
    return done.returncode == 0


class TheInstallerPutsItInEveryCompanion(installer_fixture.Sandbox):
    """scripts/companion-install-host.sh, the REAL script, with the shipped plugin list: the guard is copied (and only
    what runs), recorded as enabled before the gateway starts, and Hermes' own listing says so."""

    LIST_OMITS_THE_GUARD = False   # every warning about the guard is this class's to see

    def setUp(self) -> None:
        super().setUp()
        # The installer runs a python only when no component of its path is writable by a group or by others
        # (`write_interpreter_check`). The sandbox's HOME is made with the process's umask, and a login shell on Ubuntu has 002
        # (a runner may too): then HOME is group-writable and the stand-in interpreter is refused, which reads as "no PyYAML".
        self.home.chmod(0o755)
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

    # --- 1.3.0: "enabled" is not "armed" -------------------------------------------------------------------------------

    ARMED = re.compile(r'logger\.info\("(private-conversation-guard v%s armed)')

    def only_the_guard(self) -> None:
        (self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt").write_text(PLUGIN_NAME + "\n")

    def warns(self, result) -> list:
        return [ln for ln in self.stdout_lines(result) if ln.startswith("WARN ")]

    def test_the_line_the_installer_looks_for_is_the_line_the_plugin_logs(self) -> None:
        """The installer matches the WHOLE line Hermes' format makes of the plugin's register() message, with the manifest's
        version in it. The plugin's own register() must log exactly that message, so the two cannot drift apart unseen."""
        self.assertRegex((PLUGIN / "__init__.py").read_text(), self.ARMED)
        script = (REPO / "scripts/companion-install-host.sh").read_text()
        self.assertIn('ARMED_LINE_RE="$(private_guard_armed_pattern "$version")"', script)
        self.assertNotIn("ARMED_NEEDLE", script)
        manifest_version = re.search(r"(?m)^version:\s*(\S+)", (PLUGIN / "plugin.yaml").read_text()).group(1)
        self.assertEqual(load_plugin().__version__, manifest_version)
        for script_name in ("companion-install-host.sh", "companion-refresh-prompts.sh"):
            with self.subTest(script=script_name):
                self.assertTrue(armed_line_matches(script_name, manifest_version, real_armed_line(manifest_version)),
                                "the line the plugin really logs, in Hermes' format, is the line the script looks for")

    def test_a_gateway_that_logged_the_armed_line_is_a_clean_install(self) -> None:
        self.only_the_guard()
        result = self.run_install()
        self.assertEqual(self.stdout_lines(result), [f"INSTALLED {installer_fixture.NAME}"])
        self.assertIn("plugin hermes-private-conversation-guard armed", result.stderr)

    def test_enabled_but_never_armed_is_a_warning_and_the_verdict_stays_last(self) -> None:
        """Hermes lists the plugin as enabled, the gateway started and logged its own startup line, and the plugin never said it
        was armed (an import error, a manifest Hermes refused): the install carries on, loudly."""
        self.only_the_guard()
        for name, existing in (("fresh install", False), ("refresh of an existing profile", True)):
            with self.subTest(case=name):
                if existing and not self.profile.exists():
                    self.existing_profile()
                    shutil.rmtree(self.profile / "logs", ignore_errors=True)
                result = self.run_install(FAKE_GUARD="silent")
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = self.stdout_lines(result)
                verdict = "ALREADY_PRESENT" if existing else "INSTALLED"
                self.assertEqual(lines, [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} not_armed", f"{verdict} {installer_fixture.NAME}"])
                self.assertIn("private conversation is not protected", result.stderr)
                # the worker reads exactly this shape: WARN <CODE> <profile> <one word>
                self.assertRegex(lines[0], r"^WARN ([A-Z][A-Z_]{2,39}) ([a-z0-9][a-z0-9-]{1,62}) ([A-Za-z0-9_.-]{1,60})$")

    def test_an_older_copy_that_armed_does_not_count(self) -> None:
        """The needle carries the version of the copy this run installed: a gateway that armed another one is not armed."""
        self.only_the_guard()
        result = self.run_install(FAKE_GUARD="stale")
        self.assertEqual(self.warns(result), [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} not_armed"])

    def test_only_the_plugins_whole_line_in_agent_log_counts(self) -> None:
        """The installer reads agent.log, where a real gateway's line is (test_private_guard_real_gateway.py). A line in gateway.log
        alone (nothing Hermes does: a log that was opened before the plugin loaded would have it in both) is not read; a line that
        quotes the words, one at another level and one of another logger are not the plugin's armed line."""
        self.only_the_guard()
        for mode in ("gateway_only", "quoted", "warning", "other_logger"):
            with self.subTest(mode=mode):
                result = self.run_install(FAKE_GUARD=mode)
                self.assertEqual(self.warns(result), [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} not_armed"], result.stderr)
                shutil.rmtree(self.profile, ignore_errors=True)

    def test_the_whole_line_is_matched_not_a_part_of_it(self) -> None:
        version = re.search(r"(?m)^version:\s*(\S+)", (PLUGIN / "plugin.yaml").read_text()).group(1)
        good = real_armed_line(version)
        for label, line, expected in (
                ("the line the plugin logs", good, True),
                ("a session tag", good.replace(" INFO ", " INFO [20261228_100000_abcd1234] "), True),
                ("a second Hermes home in the process", good.replace("conversation_guard:", "conversation_guard__home_0123456789ab:"), True),
                ("text after it", good + " and more", False),
                ("text before it", "x " + good, False),
                ("a later version's prefix", good.replace(f"v{version} ", f"v{version}0 "), False),
                ("another version", good.replace(f"v{version} ", "v0.0.0 "), False),
                ("a character in place of a dot", good.replace(f"v{version} ", "v" + version.replace(".", "x") + " "), False),
                ("another level", good.replace(" INFO ", " DEBUG "), False),
                ("another logger", good.replace("hermes_plugins.hermes_private_conversation_guard", "hermes_plugins.other"), False),
                ("a quoted message", f'2026-11-28 10:00:01,500 INFO gateway.run: said "{good}"', False),
                ("no timestamp", good.split(" ", 2)[2], False)):
            for script_name in ("companion-install-host.sh", "companion-refresh-prompts.sh"):
                with self.subTest(case=label, script=script_name):
                    self.assertEqual(armed_line_matches(script_name, version, line), expected)

    def test_the_two_scripts_share_one_pattern(self) -> None:
        """companion-install-host.sh and companion-refresh-prompts.sh are single files that run on their own, so the matching
        function is in both; this is what keeps them one function."""
        bodies = {name: armed_pattern_function(name) for name in ("companion-install-host.sh", "companion-refresh-prompts.sh")}
        self.assertEqual(len(set(bodies.values())), 1, bodies)

    def test_an_armed_line_written_before_this_start_does_not_count(self) -> None:
        self.only_the_guard()
        profile = self.existing_profile()
        version = re.search(r"(?m)^version:\s*(\S+)", (PLUGIN / "plugin.yaml").read_text()).group(1)
        (profile / "logs").mkdir()
        for log in ("agent.log", "gateway.log"):
            (profile / "logs" / log).write_text(real_armed_line(version, "2026-11-27 04:00:00,000") + "\n")
        result = self.run_install(FAKE_GUARD="silent")
        self.assertEqual(self.warns(result), [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} not_armed"])

    def test_a_gateway_that_started_and_wrote_no_startup_log_is_a_warning_too(self) -> None:
        # Started and silent: nothing shows the guard runs, so it is said on stdout, where the worker and a rollout read it
        # (review of 1.3.2), and the "unverified" note stays on stderr.
        self.only_the_guard()
        self.existing_profile()
        result = self.run_install(FAKE_GATEWAY_LOGS="none")
        self.assertEqual(self.stdout_lines(result), [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} no_startup_log",
                                                      f"ALREADY_PRESENT {installer_fixture.NAME}"])
        self.assertIn("armed is unverified", result.stderr)
        self.assertIn("REFRESHED", result.stderr, "the warning says what proves it instead")

    def test_a_gateway_that_was_not_started_is_unverified_not_a_warning(self) -> None:
        self.only_the_guard()
        self.existing_profile()
        installer_fixture.exe(self.bin / "hermes", installer_fixture.FAKE_HERMES.replace("__PY__", sys.executable)
                              .replace("hermes-session-reset-policy", PLUGIN_NAME)
                              .replace('if args[:2] == ["gateway", "start"]:', 'if args[:2] == ["gateway", "start"]:\n    sys.exit(1)'))
        result = self.run_install()
        self.assertEqual(self.stdout_lines(result), [f"ALREADY_PRESENT {installer_fixture.NAME}"])
        self.assertIn("armed is unverified", result.stderr)

    def test_a_plugin_that_was_not_installed_is_not_also_reported_as_not_armed(self) -> None:
        """One cause, one warning: a digest mismatch already says the plugin was not installed."""
        self.only_the_guard()
        init = self.repo / ".agents/hermes-plugins/private-conversation-guard/__init__.py"
        init.write_text(init.read_text() + "\n# tampered\n")
        result = self.run_install(FAKE_GUARD="silent")
        warns = [w for w in self.warns(result) if "_INACTIVE " in w]
        # The guard's own code, not the session-reset plugin's (review of 1.3.2): and only that one.
        self.assertEqual(warns, [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} digest_mismatch"])
        self.assertIn("private conversation is not protected", result.stderr)
        self.assertNotIn("reset on a timer", result.stderr)

    def test_every_way_the_guard_does_not_take_is_named_as_the_guard(self) -> None:
        self.only_the_guard()
        cases = {
            "not_enabled": lambda: self.run_install(FAKE_LIST="never"),
            "source_missing": lambda: (shutil.rmtree(self.repo / ".agents/hermes-plugins/private-conversation-guard"), self.run_install())[1],
        }
        for code, run in cases.items():
            with self.subTest(code=code):
                if not self.profile.exists():
                    self.existing_profile()
                result = run()
                self.assertEqual(result.returncode, 0, result.stderr)
                warns = [w for w in self.warns(result) if "_INACTIVE " in w]
                self.assertEqual(warns, [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} {code}"], result.stderr)
                self.assertNotIn("SESSION_RESET_INACTIVE", result.stdout)

    def test_a_list_that_is_empty_lacks_the_guard_or_damages_its_line_says_the_guard_is_inactive(self) -> None:
        # Silent before (review of #964): the guard was simply not installed.
        lst = self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt"
        cases = {"empty": ("", "not_listed"), "without the guard": ("hermes-session-reset-policy\n", "not_listed"),
                 "windows line ending": (PLUGIN_NAME + "\r\n", "plugin_name_invalid"),
                 "trailing space": (PLUGIN_NAME + " \n", "plugin_name_invalid")}
        for label, (body, code) in cases.items():
            with self.subTest(case=label):
                if not self.profile.exists():
                    self.existing_profile()
                lst.write_text(body)
                result = self.run_install()
                self.assertEqual(result.returncode, 0, result.stderr)
                guard = [w for w in self.warns(result) if w.startswith("WARN PRIVATE_GUARD_INACTIVE")]
                self.assertEqual(guard, [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} {code}"], result.stdout + result.stderr)

    def test_a_vendored_guard_without_a_pin_gives_a_reason_and_is_not_installed(self) -> None:
        self.only_the_guard()
        self.existing_profile()
        (self.repo / ".agents/hermes-plugins/private-conversation-guard/PIN").unlink()
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([w for w in self.warns(result) if "_INACTIVE " in w],
                         [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} pin_missing"], result.stderr)
        self.assertFalse((self.profile / "plugins" / PLUGIN_NAME).exists(), "unreviewed code is never copied")

    def test_a_missing_plugin_list_names_both_plugins(self) -> None:
        self.existing_profile()
        (self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt").unlink()
        warns = [w for w in self.warns(self.run_install()) if "_INACTIVE " in w]
        self.assertEqual(warns, [f"WARN SESSION_RESET_INACTIVE {installer_fixture.NAME} list_missing",
                                 f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} list_missing"])

    def test_the_other_plugin_alone_needs_no_armed_line(self) -> None:
        """The session-reset plugin logs nothing of the kind: a list without the guard checks no armed line. It does say the guard
        is not listed (review of #964: silent before), and nothing else."""
        (self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt").write_text("hermes-session-reset-policy\n")
        installer_fixture.exe(self.bin / "hermes", installer_fixture.FAKE_HERMES.replace("__PY__", sys.executable))
        result = self.run_install(FAKE_GUARD="silent")
        self.assertEqual(self.stdout_lines(result), [f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} not_listed",
                                                      f"INSTALLED {installer_fixture.NAME}"])
        self.assertNotIn("armed", result.stderr.replace("is not listed", ""))

    def test_a_changed_byte_is_refused_by_the_installer(self) -> None:
        (self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt").write_text(PLUGIN_NAME + "\n")
        init = self.repo / ".agents/hermes-plugins/private-conversation-guard/__init__.py"
        init.write_text(init.read_text() + "\n# tampered\n")
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"WARN PRIVATE_GUARD_INACTIVE {installer_fixture.NAME} digest_mismatch", result.stdout)
        self.assertFalse((self.profile / "plugins" / PLUGIN_NAME).exists(), "a plugin that differs from its PIN is not installed")


if __name__ == "__main__":
    unittest.main()
