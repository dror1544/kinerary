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
def session(env: dict | None, *, import_fails: bool = False, rows: dict | None = None, db_raises: bool = False):
    """A stand-in for `gateway.session_context` that answers from `env`, and for `hermes_state_registry` that lends a
    FakeSessionDB holding `rows` (session id -> session row). `import_fails` makes both unimportable. Yields the stand-in
    registry, so a test can see that every database it acquired was released."""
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
        mod.get_session_env = lambda name, default="": (env or {}).get(name, default)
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


CRON = "cronjob_manage"
TRIP = "mcp__trip_mcp__"


class GuardCase(unittest.TestCase):
    def guard(self, tool: str, args: dict | None, thread: str | None, **extra):
        env = {"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_ID": "-100123"}
        if thread is not None:
            env["HERMES_SESSION_THREAD_ID"] = thread
        env.update(extra)
        with session(env):
            return load_plugin()._guard(tool_name=tool, args=args, session_id="s", turn_id="t", tool_call_id="c")


class TheDecision(GuardCase):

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
        for tool in ("get_config", "get_today", "get_phase_plan", "web_search", "skill_view", "add_plan_item"):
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
            m._session_says = lambda: (_ for _ in ()).throw(RuntimeError("no session"))
            self.assertIsNone(m._guard(tool_name=CRON, args={"action": "create"}))
            m._message_for = lambda *a: (_ for _ in ()).throw(RuntimeError("odd"))
            self.assertIsNone(m._guard(tool_name=CRON, args={"action": "create"}))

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
        self.assertIsNone(self.run_with_rows(MEMORY, {"action": "add"}, rows, session_id="nobody")[0])
        self.assertIsNone(self.run_with_rows(MEMORY, {"action": "add"}, rows, session_id="")[0])

    def test_a_readable_thread_is_never_overruled_by_the_row_and_the_row_is_not_asked(self) -> None:
        rows = {"s1": PRIVATE_ROW}
        result, registry = self.run_with_rows(MEMORY, {"action": "add"}, rows, env={"HERMES_SESSION_THREAD_ID": "room"})
        self.assertIsNone(result)
        self.assertEqual(registry.lent, [], "no lookup when the context already answers")
        # and a tool that is not barred never costs a lookup
        result, registry = self.run_with_rows("get_today", {}, rows)
        self.assertIsNone(result)
        self.assertEqual(registry.lent, [])

    def test_a_row_that_cannot_be_read_allows_and_never_raises(self) -> None:
        for kwargs in ({"db_raises": True}, {"import_fails": True}):
            with self.subTest(kwargs=kwargs):
                self.assertIsNone(self.run_with_rows(MEMORY, {"action": "add"}, {"s1": PRIVATE_ROW}, **kwargs)[0])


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
    # The post-turn memory review: Hermes starts it on a thread wrapped with propagate_context_to_thread. Its memory call
    # must still be vetoed there, or the one automatic writer of memory in a conversation is the gap.
    import threading
    from tools.thread_context import propagate_context_to_thread
    box = {}
    def review_fork():
        box["review_memory"] = _dispatch_pre_tool_call_hooks("memory", {"action": "add", "target": "memory", "content": "c"}, session_id="s", turn_id="t", tool_call_id="c")[0]
    tokens = set_session_vars(platform="telegram", chat_id="-100123", chat_type="group", thread_id="conv-5")
    worker = threading.Thread(target=propagate_context_to_thread(review_fork), name="bg-review")
    worker.start(); worker.join(30)
    clear_session_vars(tokens)
    out["from_the_review_thread"] = box.get("review_memory", "NOT RUN")
    from hermes_cli.plugins import iter_hook_callbacks
    out["transform_callbacks"] = [getattr(cb, "__module__", "") + "." + getattr(cb, "__name__", "") for cb in iter_hook_callbacks("transform_tool_result")]
    from tools.mcp_tool_schema import mcp_prefixed_tool_name
    out["wire_names"] = {t: mcp_prefixed_tool_name("trip-mcp", t) for t in json.loads(sys.argv[3])}
    import model_tools
    from tools.registry import registry
    names = set(registry.get_all_tool_names())
    out["registered"] = {"cronjob_manage": "cronjob_manage" in names, "send_message": "send_message" in names,
                         "memory": "memory" in names, "session_search": "session_search" in names}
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
        env = {"PATH": "/usr/bin:/bin", "HOME": cls.tmp.name, "TMPDIR": cls.tmp.name, "HERMES_HOME": str(home), **HERMES_QUIET_ENV}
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

    def test_memory_and_session_search_have_the_names_the_guard_matches(self) -> None:
        self.assertTrue(self.out["registered"]["memory"], "Hermes renamed the memory tool: the guard no longer matches it")
        self.assertTrue(self.out["registered"]["session_search"], "Hermes renamed session_search: the guard no longer matches it")

    def test_this_plugin_is_the_only_transform_of_a_tool_result_in_the_installed_set(self) -> None:
        """Hermes takes the first string a transform callback returns. Checked live, not only from the source."""
        callbacks = self.out["transform_callbacks"]
        self.assertEqual(len(callbacks), 1, callbacks)
        self.assertTrue(callbacks[0].endswith("._transform"), callbacks)

    def test_the_names_hermes_gives_the_publishing_tools_are_the_ones_the_guard_matches(self) -> None:
        for tool, wire in self.out["wire_names"].items():
            self.assertEqual(wire, f"mcp__trip_mcp__{tool}", "Hermes changed how it names a connection's tools: the guard matches by suffix")
            self.assertLessEqual(len(wire), 64)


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
