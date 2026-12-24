"""Hermes private-conversation guard (Kinerary, first party).

A private conversation on the trip website's chat is a companion session of its own. The relay names its thread
``conv-<id>`` (control-plane/api/src/relay/web/private-scope.ts, ``conversationOfThread``); the room is ``room``.
The relay refuses an outbound send that answers no turn of that conversation, but it cannot see a tool that speaks
elsewhere (a scheduled job, a message to another chat, a group update mirrored to the site): they leave Hermes by
another road. This plugin closes that on the companion's side. Spec: docs/specs/sprint-10/
x-web-chat-private-conversations.md, "The companion".

How it works
------------
Hermes calls ``pre_tool_call`` before every tool. A callback that returns ``{"action": "block", "message": ...}``
vetoes the call and the message becomes the tool's result, which the model reads and relays. In a turn whose
session thread is ``conv-<id>`` this guard vetoes:

* ``cronjob_manage`` (the scheduler) for every action but ``list``; an action it cannot read is vetoed too,
* ``send_message`` for every action but ``list`` (not a model tool at the pinned Hermes revision; named so a
  revision that brings it back does not bring the gap with it),
* the trip connection's ``publish_companion_group_update``, ``publish_daily_message`` and
  ``publish_companion_reply``. The connection's name is per trip (Hermes prefixes it: ``mcp__<connection>__<tool>``),
  so they are matched by the tool name after the last ``__``.

The thread is read from the session context Hermes binds for the turn (``HERMES_SESSION_THREAD_ID``, then the
session key's last part). The hook runs on a worker that carries the caller's context, so it is readable there.

Fails open, on purpose
----------------------
Anything the guard cannot read (no session context, an import error, an odd argument) allows the call: the
relay's refusal at delivery still stands, and a guard that RAISES makes Hermes veto every tool of every session
(hermes_cli/plugins_dispatch.py). So nothing in ``_guard`` can raise. The cost is a gap where the context is
unreadable; the SOUL's rule is the other layer.

No message text is ever logged: ``args`` holds the words of a private conversation.
"""
from __future__ import annotations

import logging
import re
from typing import Any, Optional

logger = logging.getLogger(__name__)

__version__ = "1.0.0"

# The relay's one name for a private conversation's session thread: private-scope.ts conversationOfThread.
_PRIVATE_THREAD = re.compile(r"^conv-[1-9][0-9]{0,14}$")

# Tools that may not run in a private conversation, and the one action of the first two that may.
_SCHEDULER = "cronjob_manage"
_SENDER = "send_message"
_READ_ONLY_ACTION = "list"
# The trip connection's tools that publish for everyone (mcp/mcp.js), matched after the connection's prefix.
_PUBLISHING_TOOLS = frozenset({
    "publish_companion_group_update",
    "publish_daily_message",
    "publish_companion_reply",
})

# What the model reads in place of the tool's result. Plain words it can pass on to a member: no tool, no scheduler.
BLOCK_MESSAGE = (
    "This is not available in a private conversation. Tell the person plainly that it is not available here, "
    "and that you can do it once they ask again in the chat for everyone (the \"Back to everyone\" button). "
    "Do not send, schedule or publish it anywhere else, and do not repeat what was said here."
)


def _thread() -> str:
    """The session's thread: the thread variable, else the last part of the session key. "" when unreadable."""
    from gateway.session_context import get_session_env

    thread = get_session_env("HERMES_SESSION_THREAD_ID", "")
    if isinstance(thread, str) and thread.strip():
        return thread.strip()
    key = get_session_env("HERMES_SESSION_KEY", "")
    if isinstance(key, str) and ":" in key:
        return key.rsplit(":", 1)[-1].strip()
    return ""


def _is_private_conversation() -> bool:
    return bool(_PRIVATE_THREAD.match(_thread()))


def _tool_is_barred(tool_name: str, args: Any) -> bool:
    """True for a tool (and, for the scheduler and the sender, an action) that may not run in a private conversation."""
    if tool_name in (_SCHEDULER, _SENDER):
        action = args.get("action") if isinstance(args, dict) else None
        # An allow-list: only a plainly read-only action passes; an action that is missing or odd is barred.
        return not (isinstance(action, str) and action.strip().lower() == _READ_ONLY_ACTION)
    if tool_name.startswith("mcp__") and "__" in tool_name[5:]:
        return tool_name.rsplit("__", 1)[-1] in _PUBLISHING_TOOLS
    return False


def _guard(**kwargs: Any) -> Optional[dict]:
    """``pre_tool_call``: a block directive for a barred tool in a private conversation, otherwise None. Never raises."""
    try:
        tool_name = kwargs.get("tool_name")
        if not isinstance(tool_name, str) or not tool_name:
            return None
        if not _tool_is_barred(tool_name, kwargs.get("args")):
            return None
        if not _is_private_conversation():
            return None
        logger.info("private-conversation-guard: vetoed %s in a private conversation", tool_name)
        return {"action": "block", "message": BLOCK_MESSAGE}
    except Exception:  # noqa: BLE001 - a guard that raises vetoes every tool; the relay still refuses at delivery
        return None


def register(ctx: Any) -> None:
    ctx.register_hook("pre_tool_call", _guard)
    logger.info("private-conversation-guard v%s armed (pre_tool_call)", __version__)


__all__ = ["register", "BLOCK_MESSAGE", "__version__"]
