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

- **every other tool of Hermes' own that is not on a short read-only list** (1.2.0, default deny, below), with the
  message "In a private conversation nothing can be saved or changed in a file, so carry on without it and answer in the
  conversation instead."

Under an OAuth login Hermes shows the model `context_notes` and `chat_history_lookup` for `memory` and
`session_search` and maps them back before dispatch; both names are covered. It also shows every built-in as
`mcp__<name>` (`_normalize_to_mcp_wire`); a name with one segment after `mcp__` is judged as that built-in, so a path
that skipped the mapping cannot turn `write_file` into an MCP tool.

## Local writes: default deny (1.2.0)

All sessions of a trip share one profile home. Anything a `conv-<id>` session writes into it (`memories/`, `cache/`,
`references/`, `skills/`, `SOUL.md`, a new file under `HERMES_WRITE_SAFE_ROOT`) can later be read back by the room
session, so the rule is a veto in code, not an instruction to the model. In a private conversation a tool is refused unless
it is (a) an MCP tool (`mcp__<connection>__<tool>`; the trip connection's three publishing tools stay vetoed, as before),
(b) the scheduler or the sender doing `list`, or (c) on `_READ_ONLY_TOOLS`: `read_file`, `search_files`, `skills_list`,
`skill_view`, `web_search`, `vision_analyze`, `clarify`, `todo_list`, and the deferred-tool bridge's catalog reads `tool_search` and
`tool_describe`. Hermes defers MCP tools behind that bridge by default; it unwraps `tool_call` before the hook, which then sees the
underlying tool. A `tool_call` that arrives still wrapped is judged by the names inside it, and refused when they cannot be read. A tool nobody has heard of (a plugin's, a memory
provider's, a later Hermes') is refused too: that is what default deny means.

What the list rests on is each tool read at the pinned revision (`4097709b0c`), not its name:

| Tool | Why it is on the list |
|---|---|
| `read_file`, `search_files`, `skills_list` | read only (their read-tracking is in memory) |
| `skill_view` | bumps `view_count`/`use_count`/timestamps in `skills/.usage.json` (`tools/skill_usage.py`): a skill's name, a count and a time, no words. **A decision, not a proof of "writes nothing":** the companion reads its skills through it, and the room can read that file. |
| `web_search` | an in-memory memo of the search |
| `vision_analyze` | writes a 0600 temp file under `cache/vision` and unlinks it in a `finally` before returning (`tools/vision_tools.py`) |
| `clarify` | puts a question to the person in the same conversation; no file |
| `todo_list` | an in-memory list per agent (`TodoStore`), no file |

Held on purpose, with the class of each of the 102 tools Hermes registers at that revision in
`tests/scripts/test_private_conversation_guard.py` (`TOOL_TABLE`): *writes locally* (`write_file`, `patch`,
`skill_manage`, `execute_code`, `terminal`, `process_manage`, `delegate_task`, `image_generate`, `text_to_speech`,
`video_generate`, `video_analyze`, `web_extract` (a disk cache shared by every session), `manage_catalog`,
`manage_connections`, the `browser_vault_*` set and every `kanban_*` tool) and *speaks, schedules or acts outside*
(`browser_*`, `computer_use`, `discord*`, `feishu_*`, `ha_*`, `spotify_*`, `a2a_*`, `yb_*`, `x_search`, the desktop-only
tools). `web_extract` is the first candidate to move onto the list once patch 0006 (cache/web unlistable) is live on the
companion's Hermes. The real registry is compared with the table by the test, so a Hermes update that adds, renames or
drops a tool fails there until a person classifies it.

**A session the guard cannot place: allowed, with a WARNING.** The reviewer's question was whether to refuse a write when the
session cannot be determined. Placed, in order: the session context (every gateway turn binds `HERMES_SESSION_THREAD_ID` and
`HERMES_SESSION_KEY`, `gateway/run.py` `_set_session_env`); a scheduled job (`cron/scheduler.py` `_CronRunScope` binds both to ""
and `HERMES_CRON_SESSION` to "1", so a job is never readable by the first rule and would be refused by a fail-closed one);
the command line (nothing there binds a gateway session: `session_context_engaged()` is False, and no database call is made);
then the session's row, which carries the thread and the session key and exists for every gateway session before its first tool
call (`gateway/session.py`; `run_agent.py` `_ensure_db_session`, called from `agent/turn_context.py`). A web conversation is
therefore placed by one of the four even when a worker lost the context. What none of them places is a background caller of the
gateway process with a session of its own that has no row and no context: the skill curator (`agent/curator.py`, platform
"curator", started from the gateway's periodic tick). Refusing it would change what it does today, so the write is allowed and a
`WARNING` names the tool (never its arguments), so that the case is not silent. The older vetoes behave the same way, without
the warning. The residue, said plainly: a private conversation whose context is lost AND whose row could not be written (a locked
`state.db`) would be allowed to write.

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

Anything the older VETOES cannot read (no session context, an import error, an odd argument) is allowed: the relay still
refuses at delivery, and a `pre_tool_call` guard that raises makes Hermes veto every tool. The write rule and the RESULT
FILTER fail the other way (see above). An error inside the guard itself allows the call: the alternative is Hermes vetoing
every tool of every session. Neither logs `args` or a result.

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
- **Reading the profile's files is not closed by this plugin.** (1.2.0 closes what a private conversation can *write*;
  this is about what the room can *read*.) The companion keeps the `file`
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
- `delegate_task` is refused in a private conversation (1.2.0), so a delegated child cannot start from one. (Before 1.2.0
  whether a child kept the thread was not established.)
- **Not covered by the write rule:** a file Hermes itself writes on a turn's behalf, not through a tool call (the session
  database, logs, a tool result too large for the context saved under `cache/spillover`, the media a person sent). Those
  are what Hermes' read denylist (patch 0005) and the spillover scope (patch 0006) are for. An MCP tool's image content is
  cached by Hermes under `cache/images` (read-denied by patch 0005); the trip connection returns none today (0005's README).
- **`skill_view` still counts a use** in `skills/.usage.json` (a skill name, a count, a time).

## Changing it

Any edit changes the digest. Redo the review (no network, no file or process call, two hooks, no tool registration,
no argument or result in a log, three reads of Hermes' session context (thread and key, the job flag, whether a gateway session was ever bound) and one of the shared session database:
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
