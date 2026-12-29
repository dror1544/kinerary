"""Hermes private-conversation guard (Kinerary, first party).

A private conversation on the trip website's chat is a companion session of its own. The relay names its thread
``conv-<id>`` (control-plane/api/src/relay/web/private-scope.ts, ``conversationOfThread``); the room is ``room``.
The relay refuses an outbound send that answers no turn of that conversation, but it cannot see a tool that speaks
elsewhere (a scheduled job, a message to another chat, a group update mirrored to the site): they leave Hermes by
another road. And it cannot see Hermes' own ``memory`` and ``session_search``, which are per PROFILE, not per session:
a fact saved in ``conv-N`` is read in every later session, and a ``conv-N`` transcript can be found from the room.
This plugin closes those on the companion's side. Spec: docs/specs/sprint-10/x-web-chat-private-conversations.md,
"The companion".

How it works
------------
1. ``pre_tool_call``. Hermes calls it before every tool. A callback that returns ``{"action": "block", "message": ...}``
   vetoes the call and the message becomes the tool's result, which the model reads and relays. In a turn whose
   session thread is ``conv-<id>`` this guard vetoes:

   * ``cronjob_manage`` (the scheduler) for every action but ``list``; an action it cannot read is vetoed too,
   * ``send_message`` for every action but ``list`` (not a model tool at the pinned Hermes revision; named so a
     revision that brings it back does not bring the gap with it),
   * every MCP tool that is not on an explicit list (version 1.3.0, DEFAULT DENY). A tool's wire name is
     ``mcp__<connection>__<tool>`` (Hermes sanitises the connection's name: ``trip-mcp`` is ``trip_mcp``). Only the tools
     README.md lists for the trip connection and for the companion's own control connection run. The file tools, the
     organizer-only tools and the publishing tools (``publish_companion_group_update``, ``publish_daily_message``,
     ``publish_companion_reply``) are refused, and so are a tool of any other connection, a tool nobody has classified
     and a name that is not exactly that shape. Plan edits and comments stay allowed (D-5, README.md),
   * ``memory``, whatever it is asked (it has no read action: add, replace, remove, or a batch of them), so nothing
     said in a private conversation is saved for the other chats,
   * ``session_search``, whatever it is asked, so a private conversation does not put what the room, Telegram and
     other private conversations said beside its own,
   * every other tool of Hermes' own that can leave anything on disk (version 1.2.0, DEFAULT DENY): all sessions of a
     trip share one profile home, so a file, a skill, a cache entry or a new file under the write root made in a private
     conversation can be read back by the room. A tool that is not an MCP tool and is not on ``_READ_ONLY_TOOLS`` (tools
     shown to write nothing) is refused, whatever it is called and whatever it is asked. The list is short on purpose and
     README.md holds the table it was drawn from.

2. ``transform_tool_result``. In EVERY session (the room, Telegram, WhatsApp, a scheduled job, a private conversation)
   what ``session_search`` returns is read and every session that is a ``conv-<id>`` conversation is taken out of it,
   in all four of its shapes (discovery, browse, read, scroll). A session is a private conversation when its row in
   Hermes' own state database says so (``thread_id``, or the session key, or an ancestor's). A session the row of
   which cannot be found is taken out as well: nothing is shown that is not known not to be private.

The thread of the turn is read from the session context Hermes binds for it (``HERMES_SESSION_THREAD_ID``, then the
session key, any part of it). When neither can be read (a worker that lost the context) and the call is one the guard
bars, the session's own row, looked up by the ``session_id`` Hermes passes, decides.

A session that cannot be placed: refused (1.3.0)
-------------------------------------------------
Placed, in this order: the session context (thread, then session key); a scheduled job (cron/scheduler.py binds both to ""
and the ``HERMES_CRON_SESSION`` ContextVar to "1"; the process environment's variable of that name is never read, 1.3.1); the command line (no gateway session is ever bound in its process:
``session_context_engaged()`` is False); then the session's row, which Hermes writes with the thread and the session key
for every gateway session before its first tool call (gateway/session.py, run_agent.py ``_ensure_db_session``). A web
conversation is readable by the first, and by the last when a worker lost the context. When nothing places the session
(the answer is "unknown": no context, not a job, not the command line, no row, a database that cannot be read, or an
ancestor climb that stopped before its root) a tool the guard would refuse in a private conversation is refused, with a
WARNING in the log that names the tool and no argument. Up to 1.2.0 it was allowed, with that warning. What it costs: see
README.md, "A session the guard cannot place".

Where the guard stops climbing (the ancestor limit, a loop, a parent with no row, an id that is not a string) the answer
is "unknown", not "not private". Only a chain that reaches a session with no parent is "not private".

Fails open for the older vetoes' bugs, closed for the filter, on purpose
------------------------------------------------------------------------
A ``pre_tool_call`` guard that RAISES makes Hermes veto every tool of every session (hermes_cli/plugins_dispatch.py), so
nothing in ``_guard`` can raise; an error inside it allows the call (the relay's refusal at delivery still stands for the
tools that speak). What the guard cannot READ, as opposed to a bug in it, is not that case: it is an unplaced session,
above, and is refused. The result filter only ever narrows what the model sees, so it fails the other
way: a result it cannot parse, or cannot place, is withheld, and ``_transform`` always answers with a string for a
``session_search`` result, because a transform callback that raises (or answers None) makes Hermes pass the original
through (model_tools.py ``_apply_transform_tool_result_hook``).

No message text is ever logged: ``args`` and ``result`` hold the words of a private conversation.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Optional

logger = logging.getLogger(__name__)

__version__ = "1.3.2"

# The relay's one name for a private conversation's session thread: private-scope.ts conversationOfThread.
_PRIVATE_THREAD = re.compile(r"^conv-[1-9][0-9]{0,14}$")

# Tools that may not run in a private conversation, and the one action of the first two that may.
_SCHEDULER = "cronjob_manage"
_SENDER = "send_message"
_READ_ONLY_ACTION = "list"
# What a private conversation may call on an MCP connection (1.3.0, DEFAULT DENY): the sanitised connection name Hermes puts
# in ``mcp__<connection>__<tool>`` (``trip-mcp`` -> ``trip_mcp``; every trip's connection is ``trip-mcp``: render_profile.py
# and the worker write the same), then the tools of it that run. A connection that is not a key here has no tool that runs.
# Every tool of mcp/mcp.js and of control-plane/api/src/companion-mcp.ts is classified in README.md and in
# tests/scripts/test_private_conversation_guard.py (TRIP_TABLE, CONTROL_TABLE), which fails when either gains a tool the
# table does not name. What is here is the read tools and the edits any member may make in the room (D-5: plan items, stops,
# comments, bookings, budget items, lost and found). Not here, on purpose: the file tools, the organizer-only and host
# tools, the publishing tools, the album and moment writers, and Hermes' per-server utility tools (list_resources, ...: neither
# server defines a resource or a prompt).
_MCP_ALLOWED = {
    "trip_mcp": frozenset({
        # read
        "health_check", "get_config", "get_agent_brief", "get_photos", "get_group_photo_status", "get_today",
        "get_companion_inbox", "get_photo_settings", "list_moments", "get_budget", "get_rsvps", "get_ratings", "get_tasks",
        "get_lost_found", "get_venue_comments", "get_photo_comments", "get_bookings", "get_booking_confirmation",
        "get_trivia_state", "get_trivia_scores", "get_trivia_questions", "get_phase_plan", "get_stops",
        # edits a member may make in the room (D-5)
        "swap_plan_days", "set_plan_day_label", "add_plan_item", "update_plan_item", "delete_plan_item", "update_stop",
        "split_stop", "plan_open_days", "set_stop_from_booking", "move_plan_day", "post_venue_comment", "post_photo_comment",
        "add_booking", "update_booking", "delete_booking", "add_budget_item", "update_budget_item", "delete_budget_item",
        "post_lost_found", "resolve_lost_found",
    }),
    "trip_control": frozenset({"get_photo_saves", "get_linked_chats", "get_assistant_names"}),
}
# Refused tools that take a file or a path: they get the sentence about files; every other refusal gets BLOCK_MESSAGE.
_MCP_FILE_TOOLS = frozenset({"add_photo", "upload_booking_confirmation", "set_participant_avatar", "upload_trip_logo"})
# Hermes' profile-wide stores. Under an OAuth login Hermes renames both on the wire (agent/anthropic_adapter.py) and
# maps them back before dispatch; both names are listed so a path that skips the mapping is covered too.
_MEMORY_TOOLS = frozenset({"memory", "context_notes"})
_SEARCH_TOOLS = frozenset({"session_search", "chat_history_lookup"})

# Hermes' own tools that leave nothing on disk, and so may run in a private conversation (the others are refused). Shown by
# reading each tool at the pinned revision 4097709b0c, not by its name: README.md has the table, and the real registry is
# compared with it by tests/scripts/test_private_conversation_guard.py so that a Hermes update cannot add a tool unseen.
#   read_file, search_files, skills_list   read only
#   skill_view                             also bumps counters (name, count, time) in skills/.usage.json: no words
#   web_search                             an in-memory memo
#   vision_analyze                         a 0600 temp file under cache/vision, unlinked in a ``finally`` before it returns
#   clarify, todo_list                     a question to the person; an in-memory list per agent
#   tool_search, tool_describe             reads of the deferred-tool catalog (the bridge to the trip connection's tools)
# Not here on purpose: ``web_extract`` (a disk cache shared by every session; add it once patch 0006 is live), every
# browser, file-writing, shell, code, delegation, media-generation, skill-writing and kanban tool, and anything unknown.
# ``cronjob_manage``, ``send_message``, ``memory`` and ``session_search`` have rules of their own above.
_READ_ONLY_TOOLS = frozenset({
    "read_file", "search_files", "skills_list", "skill_view", "web_search", "vision_analyze", "clarify", "todo_list",
    "tool_search", "tool_describe",
})
# Hermes' deferred-tool bridge (tools/tool_search*.py). Tools Hermes defers (MCP and plugin tools, by default) are reached
# through ``tool_search`` / ``tool_describe`` (catalog reads: no file is written) and ``tool_call``, which the executor
# unwraps so a hook sees the underlying tool. A ``tool_call`` that reaches the hook still wrapped is judged by the names in
# its arguments, and one whose arguments cannot be read is refused.
_BRIDGE_CALL = "tool_call"
# Under an OAuth login Hermes shows every built-in tool as ``mcp__<name>`` (agent/anthropic_adapter.py
# ``_normalize_to_mcp_wire``) and maps it back before dispatch. An MCP tool is ``mcp__<connection>__<tool>``; a name with
# one segment after the prefix is a built-in's wire name and is judged as that built-in.
_MCP_PREFIX = "mcp__"
_CRON_FLAG_ON = frozenset({"1", "true", "yes", "on"})

# What the model reads in place of the tool's result. Plain words it can pass on to a member: no tool, no scheduler.
BLOCK_MESSAGE = (
    "This is not available in a private conversation. Tell the person plainly that it is not available here, "
    "and that you can do it once they ask again in the chat for everyone (the \"Back to everyone\" button). "
    "Do not send, schedule or publish it anywhere else, and do not repeat what was said here."
)
# Nothing can be redone in the room here, so these two do not send the person there.
MEMORY_BLOCK_MESSAGE = (
    "This was not saved: nothing said in a private conversation is kept in memory for the other chats. "
    "Carry on without saving it. If asked, say plainly that what is said here stays here."
)
SEARCH_BLOCK_MESSAGE = (
    "Searching earlier conversations is not available in a private conversation. What was said in this conversation "
    "is already in front of you; if asked, say plainly that you cannot look further back from here."
)

# One plain sentence: in a private conversation nothing is saved or changed in a file, and the answer belongs in the conversation.
WRITE_BLOCK_MESSAGE = (
    "In a private conversation nothing can be saved or changed in a file, so carry on without it "
    "and answer in the conversation instead."
)

# What a withheld search result says in place of the result (the model reads it as the tool's answer).
_UNAVAILABLE_RESULT = json.dumps({"success": False, "error": "That earlier conversation is not available."})
_REFUSED_RESULT = json.dumps({"success": False, "error": "Earlier conversations cannot be searched right now."})

_DROP = object()
# How far up a session's lineage its row is followed for a private ancestor (a branch of a private conversation, a compaction
# continuation, a daily or /new reset: every one adds a link to a busy chat's chain, so a chain is as long as the chat is old).
# Past the limit the answer is "unknown" (None), never "not private". The loop check (``seen``) is what stops a cycle; this is
# only the bound on a chain that is not one. 1.3.0 had 32, which a chat with a daily reset passed in about a month: its newest
# sessions then read "unknown" and were refused a write and withheld from every search. 10,000 is about 27 years of one link a
# day. Measured on a real ``SessionDB`` with a 40 KB system prompt on every row, a climb costs 40-70 microseconds a hop: about
# 0.1 s for 1,500 links and 0.4 s at the limit, once per ``_Sessions`` (see below), and only for a session the context could not
# place or one that is in a ``session_search`` result.
_ANCESTOR_HOPS = 10000


# --- reading the turn ------------------------------------------------------------------------------------------------

def _key_is_private(key: Any) -> bool:
    """A session key (``<ns>:<platform>:<chat_type>:<chat_id>:<thread>[:<user>]``) with a ``conv-<id>`` part anywhere."""
    return isinstance(key, str) and any(_PRIVATE_THREAD.match(part.strip()) for part in key.split(":"))


def _session_says() -> Optional[bool]:
    """What the session context Hermes bound for this turn says: True for a private conversation, False for any other
    thread, None when neither the thread nor the session key can be read."""
    from gateway.session_context import get_session_env

    thread = get_session_env("HERMES_SESSION_THREAD_ID", "")
    if isinstance(thread, str) and thread.strip():
        return bool(_PRIVATE_THREAD.match(thread.strip()))
    key = get_session_env("HERMES_SESSION_KEY", "")
    if isinstance(key, str) and ":" in key:
        return _key_is_private(key)
    return None


def _row_is_private(db: Any, session_id: Any, known: Optional[dict] = None) -> Optional[bool]:
    """Whether Hermes' row for ``session_id`` (or an ancestor's) names a private conversation. True when one does; False only
    when the chain reaches a session with no parent and none of them did; None, "unknown", wherever the climb cannot go on:
    no row (for the session or an ancestor), an id that is not a string, a loop, or more than ``_ANCESTOR_HOPS`` sessions.

    ``known`` (session id -> answer) is the caller's memo of sessions already climbed from, so that many sessions of one
    lineage read each row once. Every session on the path of a climb that ended at a root, at a private row or at a dead end
    has that climb's answer (their own climbs are shorter and end in the same place); the answer of a climb that ran out of
    hops is kept for no one but its caller."""
    if session_id is None or session_id == "":
        return None  # there was nothing to look up
    memo = {} if known is None else known
    sid, seen, path = session_id, set(), []

    def settle(answer: Optional[bool]) -> Optional[bool]:
        for passed in path:
            memo[passed] = answer
        return answer

    for _ in range(_ANCESTOR_HOPS):
        if not isinstance(sid, str) or sid in seen:
            return settle(None)
        if sid in memo:
            return settle(memo[sid])
        seen.add(sid)
        path.append(sid)
        row = db.get_session(sid)
        if not isinstance(row, dict):
            return settle(None)
        thread = row.get("thread_id")
        if (isinstance(thread, str) and _PRIVATE_THREAD.match(thread.strip())) or _key_is_private(row.get("session_key")):
            return settle(True)
        sid = row.get("parent_session_id")
        if sid is None or sid == "":
            return settle(False)  # the end of the chain: the session just read had no parent
    return None  # the limit: the rest of the chain was not read


class _Sessions:
    """Hermes' own shared session database, borrowed on first use and handed back by ``close``."""

    def __init__(self) -> None:
        self._db: Any = None
        self._release: Any = None
        self._known: dict = {}   # the answer for each session asked about
        self._climbed: dict = {}  # the answer for each session a climb passed through (see ``_row_is_private``)

    def private(self, session_id: Any) -> Optional[bool]:
        if self._db is None:
            from hermes_state_registry import acquire, release

            self._db, self._release = acquire(), release
        key = session_id if isinstance(session_id, str) else None
        if key not in self._known:
            self._known[key] = _row_is_private(self._db, session_id, self._climbed)
        return self._known[key]

    def close(self) -> None:
        if self._db is not None:
            try:
                self._release(self._db)
            except Exception:  # noqa: BLE001 - handing a borrowed database back must not turn a result into an error
                pass
            self._db = None


def _is_cron_job() -> bool:
    """True inside a scheduled job: Hermes' cron runner sets the ``HERMES_CRON_SESSION`` ContextVar to "1" for the run
    (cron/scheduler.py ``_CronRunScope.enter``), and clears the thread and the session key. Only that per-task ContextVar is
    read (1.3.1). ``get_session_env`` would fall back to the process environment when the ContextVar was never set, and a
    variable in the environment of a gateway process (a unit file, a shell, a ``.env``) would exempt every session of it.
    ``_UNSET`` is "not bound here", and so not a job. Nothing in a web conversation sets the ContextVar."""
    from gateway.session_context import _UNSET, _VAR_MAP

    flag = _VAR_MAP["HERMES_CRON_SESSION"].get()
    return flag is not _UNSET and isinstance(flag, str) and flag.strip().lower() in _CRON_FLAG_ON


def _gateway_engaged() -> bool:
    """False only when Hermes says no gateway session has ever been bound in this process (the command line). Anything
    else, including a Hermes that cannot be asked, counts as a gateway: the answer that refuses."""
    import gateway.session_context as session_context

    ask = getattr(session_context, "session_context_engaged", None)
    return bool(ask()) if callable(ask) else True


def _private_state(session_id: Any) -> Optional[bool]:
    """True when the turn this tool call belongs to is a private conversation, False when it is known not to be (any other
    thread, a scheduled job, the command line, a session whose row says so), None when nothing places it. Order: the session
    context; a scheduled job; the command line; then the row of ``session_id``. Never raises."""
    try:
        says = _session_says()
    except Exception:  # noqa: BLE001 - no session context (no gateway): fall through
        says = None
    if says is not None:
        return says
    try:
        if _is_cron_job():
            return False
    except Exception:  # noqa: BLE001 - not readable: not shown to be a job
        pass
    try:
        if not _gateway_engaged():
            return False
    except Exception:  # noqa: BLE001 - not readable: counts as a gateway
        pass
    if not isinstance(session_id, str) or not session_id:
        return None
    sessions = _Sessions()
    try:
        return sessions.private(session_id)
    except Exception:  # noqa: BLE001 - the database cannot be read: nothing places the session
        return None
    finally:
        sessions.close()


# --- pre_tool_call: what may not run in a private conversation -------------------------------------------------------

def _tool_is_barred(tool_name: str, args: Any) -> bool:
    """True for the scheduler and the sender doing anything but a plainly read-only action."""
    if tool_name in (_SCHEDULER, _SENDER):
        action = args.get("action") if isinstance(args, dict) else None
        # An allow-list: only a plainly read-only action passes; an action that is missing or odd is barred.
        return not (isinstance(action, str) and action.strip().lower() == _READ_ONLY_ACTION)
    return False


def _mcp_parts(tool_name: str) -> tuple:
    """``(connection, tool)`` of an MCP wire name ``mcp__<connection>__<tool>``; ``("", "")`` for anything that is not exactly
    that, which no list names."""
    connection, separator, tool = tool_name[len(_MCP_PREFIX):].partition("__")
    return (connection, tool) if separator else ("", "")


def _mcp_message(tool_name: str) -> Optional[str]:
    """None when this MCP tool is on the list for its connection; otherwise what the model is told."""
    connection, tool = _mcp_parts(tool_name)
    if tool in _MCP_ALLOWED.get(connection, ()):
        return None
    return WRITE_BLOCK_MESSAGE if tool in _MCP_FILE_TOOLS else BLOCK_MESSAGE


def _canonical(tool_name: str) -> str:
    """The Hermes tool a name stands for: ``mcp__<one name>`` is a built-in's OAuth wire name; anything else is itself."""
    if tool_name.startswith(_MCP_PREFIX):
        rest = tool_name[len(_MCP_PREFIX):]
        if rest and "__" not in rest:
            return rest
    return tool_name


def _is_write_class(tool_name: str) -> bool:
    """True for a Hermes tool that is refused by default in a private conversation: not on the read-only list. (The scheduler
    and the sender are judged by their action before this is asked; an MCP tool by ``_mcp_message``.)"""
    return not (tool_name in _READ_ONLY_TOOLS or tool_name in (_SCHEDULER, _SENDER))


def _entries_of_bridge_call(args: Any) -> Optional[list]:
    """The (name, arguments) of every call a still-wrapped ``tool_call`` makes, or None when they cannot be read."""
    if not isinstance(args, dict):
        return None
    calls = args.get("calls")
    if calls is None:
        calls = [{"name": args.get("name"), "arguments": args.get("arguments")}]
    if isinstance(calls, str):
        try:
            calls = json.loads(calls)
        except ValueError:
            return None
    if isinstance(calls, dict):
        calls = [calls]
    if not isinstance(calls, list) or not calls:
        return None
    out = []
    for call in calls:
        name = call.get("name") if isinstance(call, dict) else None
        if not isinstance(name, str) or not name.strip():
            return None
        inner = call.get("arguments")
        if isinstance(inner, str):
            try:
                inner = json.loads(inner)
            except ValueError:
                inner = None
        out.append((name.strip(), inner))
    return out


def _message_for(tool_name: str, args: Any) -> Optional[str]:
    """What the model is told when ``tool_name`` is barred in a private conversation, or None when it is not barred."""
    name = _canonical(tool_name)
    if name == _BRIDGE_CALL:
        entries = _entries_of_bridge_call(args)
        if entries is None:
            return WRITE_BLOCK_MESSAGE
        for inner_name, inner_args in entries:
            if _canonical(inner_name) == _BRIDGE_CALL:
                return WRITE_BLOCK_MESSAGE  # a bridge inside the bridge: Hermes refuses it; so do we
            message = _message_for(inner_name, inner_args)
            if message is not None:
                return message
        return None
    if name in _MEMORY_TOOLS:
        return MEMORY_BLOCK_MESSAGE
    if name in _SEARCH_TOOLS:
        return SEARCH_BLOCK_MESSAGE
    if name.startswith(_MCP_PREFIX):
        return _mcp_message(name)
    if _tool_is_barred(name, args):
        return BLOCK_MESSAGE
    return WRITE_BLOCK_MESSAGE if _is_write_class(name) else None


def _guard(**kwargs: Any) -> Optional[dict]:
    """``pre_tool_call``: a block directive for a barred tool in a private conversation, or in a session nothing places;
    otherwise None. Never raises."""
    try:
        tool_name = kwargs.get("tool_name")
        if not isinstance(tool_name, str) or not tool_name:
            return None
        message = _message_for(tool_name, kwargs.get("args"))
        if message is None:
            return None
        state = _private_state(kwargs.get("session_id"))
        if state is False:
            return None  # the room, Telegram, WhatsApp, a scheduled job, the command line: placed, and not private
        if state is None:
            # Nothing places this session: not the context, not a job, not the command line, not its row (or a climb up its
            # ancestors that stopped). It is refused, as in a private conversation, and said, so that it is never silent.
            logger.warning("private-conversation-guard: %.64r called by a session nothing places; refused", tool_name)
        else:
            logger.info("private-conversation-guard: vetoed %.64r in a private conversation", tool_name)
        return {"action": "block", "message": message}
    except Exception:  # noqa: BLE001 - a guard that raises vetoes every tool; the relay still refuses at delivery
        return None


# --- transform_tool_result: no private conversation in what session_search returns -----------------------------------

def _linked_session(link: str) -> Optional[str]:
    """The session id inside a ``@session:<profile>/<id>`` or ``@session:<id>`` link; None for any other string."""
    if not link.startswith("@session:"):
        return None
    return link[len("@session:"):].rsplit("/", 1)[-1]


def _strip(node: Any, sessions: _Sessions) -> Any:
    """``node`` without any dict that names a session that is private, or that cannot be placed; ``_DROP`` for such a
    dict itself. A dict is judged by its ``session_id``, its ``parent_session_id`` and an ``@session:`` ``link``."""
    if isinstance(node, list):
        kept = (_strip(item, sessions) for item in node)
        return [item for item in kept if item is not _DROP]
    if not isinstance(node, dict):
        return node
    named = []
    if "session_id" in node:
        named.append(node["session_id"])
    if node.get("parent_session_id") not in (None, ""):
        named.append(node["parent_session_id"])
    if isinstance(node.get("link"), str) and node["link"].startswith("@session:"):
        named.append(_linked_session(node["link"]))
    for sid in named:
        # A name that is not an id, or an id with no row, cannot be shown to be public: it goes.
        if not isinstance(sid, str) or not sid or sessions.private(sid) is not False:
            return _DROP
    out = {}
    for key, value in node.items():
        kept = _strip(value, sessions)
        if kept is not _DROP:
            out[key] = kept
    return out


def _shape_is_known(parsed: dict) -> bool:
    """A successful result is one of the four shapes ``session_search`` makes, each of which names its session(s) by
    ``session_id``. A success payload of any other shape could carry a session's words with nothing to judge it by."""
    if parsed.get("success") is not True:
        return True  # an error payload: its words are the tool's own, and the caller's query
    mode = parsed.get("mode")
    if mode in ("discover", "browse"):
        entries = parsed.get("results")
        return isinstance(entries, list) and all(
            isinstance(e, dict) and isinstance(e.get("session_id"), str) and bool(e["session_id"]) for e in entries)
    if mode in ("read", "scroll"):
        return isinstance(parsed.get("session_id"), str) and bool(parsed["session_id"])
    return False


def _filtered(result: Any) -> Optional[str]:
    """The result with every private conversation taken out, None when there was nothing to take out."""
    if not isinstance(result, str):
        return _REFUSED_RESULT
    try:
        parsed = json.loads(result)
    except ValueError:
        return _REFUSED_RESULT
    if not isinstance(parsed, dict) or not _shape_is_known(parsed):
        return _REFUSED_RESULT
    sessions = _Sessions()
    try:
        stripped = _strip(parsed, sessions)
    finally:
        sessions.close()
    if stripped is _DROP:
        return _UNAVAILABLE_RESULT
    if stripped == parsed:
        return None
    if isinstance(stripped.get("results"), list) and isinstance(parsed.get("results"), list) \
            and len(stripped["results"]) != len(parsed["results"]):
        # Something was taken out. What is left says how many, and says nothing of what was searched or shown: a count of
        # sessions searched, or a "showing N" line, would tell a reader that a hidden session matched.
        stripped["count"] = len(stripped["results"])
        stripped.pop("sessions_searched", None)
        if parsed.get("mode") == "browse":
            stripped.pop("message", None)
    return json.dumps(stripped, ensure_ascii=False)


def _transform(**kwargs: Any) -> Optional[str]:
    """``transform_tool_result``: a ``session_search`` result without any private conversation in it. Never raises, and
    answers a ``session_search`` result it could not handle with a withheld one, never with None."""
    try:
        if kwargs.get("tool_name") not in _SEARCH_TOOLS:
            return None
    except Exception:  # noqa: BLE001 - an unhashable name is not a tool name of ours
        return None
    try:
        return _filtered(kwargs.get("result"))
    except Exception:  # noqa: BLE001 - Hermes passes the original through when this raises; withhold it instead
        logger.warning("private-conversation-guard: a session_search result could not be checked and was withheld")
        return _REFUSED_RESULT


def register(ctx: Any) -> None:
    ctx.register_hook("pre_tool_call", _guard)
    ctx.register_hook("transform_tool_result", _transform)
    # The line the installer and the prompt refresh look for, whole, in the profile's agent.log (1.3.2). Hermes loads plugins while
    # the command line starts, before a gateway opens gateway.log, so on a real gateway this line is in agent.log and never in
    # gateway.log. Changing these words changes both scripts' pattern (private_guard_armed_pattern); a test fails until it does.
    logger.info("private-conversation-guard v%s armed (pre_tool_call, transform_tool_result)", __version__)


__all__ = ["register", "BLOCK_MESSAGE", "MEMORY_BLOCK_MESSAGE", "SEARCH_BLOCK_MESSAGE", "WRITE_BLOCK_MESSAGE", "__version__"]
