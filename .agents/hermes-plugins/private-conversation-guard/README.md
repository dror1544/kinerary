# private-conversation-guard: Hermes plugin (first party)

A private conversation on the trip website's chat (spec `docs/specs/sprint-10/x-web-chat-private-conversations.md`,
"The companion") is a companion session whose thread is `conv-<id>`. The relay refuses an outbound send that answers
no turn of that conversation, but a scheduled job, a message to the trip's Telegram group and an update mirrored to
the site leave Hermes by other roads. This plugin is the companion's own side of that rule, next to the SOUL's
(`profile-templates/familytrip-companion/templates/SOUL.md.tpl`, "In a private conversation on the website").

In a turn whose session thread is `conv-<id>` it vetoes, through Hermes' `pre_tool_call` hook, with a message the
companion can pass on in plain words:

- `cronjob_manage` for every action but `list`; an action it cannot read is vetoed,
- `send_message` for every action but `list` (not a model tool at the pinned Hermes revision `4097709b0c`; named so a
  later revision does not bring the gap back),
- the trip connection's `publish_companion_group_update`, `publish_daily_message` and `publish_companion_reply`,
  matched by name after the last `__` (Hermes names a connection's tools `mcp__<connection>__<tool>`),
- `memory`, whatever it is asked: it has no read action (add, replace, remove, or a batch of them), so nothing said in
  the conversation is saved where every other chat of the profile reads it. This includes Hermes' post-turn memory
  review, which writes memory from the conversation on a thread that carries the session context
  (`propagate_context_to_thread`; `ItBlocksInsideHermes` checks it),
- `session_search`, whatever it is asked: it would put what the room, Telegram and other private conversations said
  beside this conversation's, with nothing to say which may be repeated where. (Not a filtered search: the simplest
  safe choice; the person is told plainly that it cannot look further back from there.)

Under an OAuth login Hermes shows the model `context_notes` and `chat_history_lookup` for `memory` and
`session_search` and maps them back before dispatch; both names are covered.

In EVERY session (the room, Telegram, WhatsApp, a scheduled job, a private conversation) it also clears what
`session_search` returns, through the `transform_tool_result` hook: any session that is a private conversation is taken
out of a discovery, a browse, a read and a scroll. A session is private when its row in Hermes' own state database says
so (`thread_id`, or a `conv-<id>` part of the session key, or an ancestor's). The row is read through Hermes' shared
session database (`hermes_state_registry.acquire`/`release`), the same one `session_search` reads, so it cannot disagree
about what a session is. **A session whose row cannot be found is taken out too** (a search into another profile's
database with `profile=`, a session deleted a moment ago): nothing is shown that is not known to be public. A result
the plugin cannot parse or cannot check is replaced by a plain "cannot be searched right now"; it is never passed on.

Thread of the turn: the session context Hermes binds (`HERMES_SESSION_THREAD_ID`, then any part of the session key).
When neither can be read and the call is one the guard bars, the row of the `session_id` Hermes passes decides.

Anything the VETO cannot read (no session context, an import error, an odd argument) is allowed: the relay still
refuses at delivery, and a `pre_tool_call` guard that raises makes Hermes veto every tool. The RESULT FILTER fails the
other way, because it only narrows what the model sees. Neither logs `args` or a result.

## Where it comes from, and what it costs

First party: there is no upstream. `PIN` carries a placeholder `sha=` of forty zeros only because
`control-plane/api/test/hermes-mirror.test.ts` (AC-6) wants forty hex digits in every PIN; the digest is the identity.
The installer (`enable_hermes_plugins`, `scripts/companion-install-host.sh`) copies `__init__.py`, `plugin.yaml` and
`LICENSE` into the profile's own `plugins/hermes-private-conversation-guard/` after checking them against `PIN`'s
digest, and enables the plugin by name. It reaches a companion at its next install or refresh and takes effect when
that companion's gateway restarts. `PIN`, this file and the tests are not copied.

## Limits, said plainly

- A connection whose prefixed tool name is longer than 64 characters gets a hash suffix from Hermes
  (`mcp_prefixed_tool_name`), and the by-name match no longer sees the tool. Every trip's connection is `trip-mcp`
  today (`render_profile.py` default; the worker writes the same), which keeps the names short.
- Another MCP tool that writes for everyone (a plan edit, a comment) is not vetoed: D-5 lets a member's private
  request change what everyone sees.
- **The result filter is Hermes' hook, and Hermes fails it open.** `transform_tool_result` passes the original result
  through when the callback raises or takes longer than `plugins.hook_callback_timeout` (30 s by default; a timeout also
  skips the callback for 60 s). The plugin catches everything itself and answers with a withheld result, so only a
  timeout (a locked or very slow `state.db`) leaves a result unfiltered. Hermes also takes the FIRST string any
  `transform_tool_result` callback returns: a second plugin that transforms results ahead of this one would silently
  discard the filter, so a test fails if any other installed plugin registers that hook.
- **This closes Hermes' `memory` and `session_search`, not the profile's files.** The companion keeps the `file`
  toolset (`read_file`, `search_files`), and Hermes' read denylist (`agent/file_safety.py`, `get_read_block_error`) names
  credential stores, not `state.db`, `sessions/` or the media caches. Observed at the pinned revision in a scratch
  `HERMES_HOME`: `read_file` extracts rows from a `state.db` and a text file under `cache/documents/`; `search_files`
  lists `cache/images/` and `cache/documents/` and greps text under the profile directory; `vision_analyze`'s host-path
  check accepts a path in `cache/images/` on the local backend. Whether a private conversation's files land in those
  caches on a live companion is not established. Not closed here, and not closable by a path check in a plugin with any
  confidence (relative paths, symlinks, a search from the parent directory): a read denylist in Hermes itself is the
  place. See the spec's release condition.
- **`session_search` is shut in a private conversation**, which also stops a long one recovering its own compacted
  history that way. Letting it run there behind the same result filter (public to private is allowed, D-4) was
  rejected: the filter can only fail open (a hook timeout), and in a private conversation that failure would hand one
  private conversation's words to a different private audience, not to the family.
- **The row fallback runs a database call inside a hook Hermes fails closed.** Only for a call the guard bars, and only
  when the session context cannot be read, but a `pre_tool_call` callback that hangs past the timeout vetoes that tool
  and the callback is then skipped for 60 s.
- **Memory the companion already holds, and what it writes in the room, are untouched.** What was said in the room may be
  used in a private conversation (D-4).
- A deferred post-turn review (only for a managed local model, `review_idle_queue`) runs on a thread the guard may not
  be able to read the context of; the row of its `session_id` then decides, as for any context-less call.
- A delegated child cannot call the scheduler or `send_message` (`DELEGATE_BLOCKED_TOOLS`); whether it keeps a
  connection's publishing tools and the thread is not established.

## Changing it

Any edit changes the digest. Redo the review (no network, no file or process call, two hooks, no tool registration,
no argument or result in a log, one Hermes lookup of the session context and one of the shared session database:
`tests/scripts/test_private_conversation_guard.py` holds those), then:

```bash
python3 - <<'PY'
import hashlib, pathlib
d = pathlib.Path(".agents/hermes-plugins/private-conversation-guard")
h = hashlib.sha256()
for n in ("__init__.py", "plugin.yaml", "LICENSE"):
    h.update(n.encode() + b"\0"); h.update((d / n).read_bytes() + b"\0")
print(h.hexdigest())
PY
```

and put the result in `PIN`'s `files_sha256`.
