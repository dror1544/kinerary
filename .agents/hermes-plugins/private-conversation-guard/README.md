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
- **every MCP tool that is not on an explicit list** (1.3.0, default deny, "MCP tools" below): the file tools, the
  organizer-only tools and the trip connection's `publish_companion_group_update`, `publish_daily_message` and
  `publish_companion_reply` are refused, and so is a tool of any other connection and a tool nobody has classified. A
  tool is judged by its wire name `mcp__<connection>__<tool>` (Hermes names a connection's tools that way, with the
  connection's name sanitised: `trip-mcp` is `trip_mcp`),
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

**Version 1.3.2** changes where the armed line is looked for, and nothing the guard refuses or allows. 1.3.1 read it from
`gateway.log`, where a real gateway never writes it (below, "Enabled" is not "armed"): the prompt refresh failed with exit 7 on a
healthy gateway. Both scripts now read `agent.log`; `tests/scripts/test_private_guard_real_gateway.py` starts a real
`hermes gateway run` and runs both checks against the logs it wrote.

**Version 1.3.1** changes four things, none of which widens what is refused. The ancestor climb stops at 10,000 sessions, not 32
(a chat with a daily reset passed 32 in about a month, and its newest sessions were then "unknown": refused a write and withheld
from every search). The armed line is matched whole (below; read from `gateway.log` in 1.3.1, from `agent.log` since 1.3.2), and the prompt refresh
checks it as the installer does. A scheduled job is recognised by the per-task `HERMES_CRON_SESSION` ContextVar only, never by an
environment variable of the process.

Under an OAuth login Hermes shows the model `context_notes` and `chat_history_lookup` for `memory` and
`session_search` and maps them back before dispatch; both names are covered. It also shows every built-in as
`mcp__<name>` (`_normalize_to_mcp_wire`); a name with one segment after `mcp__` is judged as that built-in, so a path
that skipped the mapping cannot turn `write_file` into an MCP tool.

## MCP tools: default deny, one table (1.3.0)

Up to 1.2.0 every MCP tool ran in a private conversation except the three that publish. A tool that uploads a file, resets
a password or removes a participant from a private conversation is a change nobody in the room asked for, so the same rule
the Hermes tools have now holds for MCP tools: **a tool runs only if it is on the list for its connection**. The match is
on the whole wire name, `mcp__<connection>__<tool>`, in `_MCP_ALLOWED`: two connections have a list (`trip_mcp`, the trip's
site, `mcp/mcp.js`; `trip_control`, the companion's line to the control plane, `control-plane/api/src/companion-mcp.ts`).
Refused: a tool of any other connection, a listed name under an unlisted connection (and the reverse), a name with
anything but exactly one `__` between connection and tool, a different case, a name Hermes shortened with a hash (over 64
characters: none of the listed names is), Hermes' per-server utility tools (`list_resources`, `read_resource`,
`list_prompts`, `get_prompt`; neither server defines a resource or a prompt) and every tool added to either server later.
A file tool is told the sentence about files; every other refused tool is told it is not available in a private
conversation and can be done in the chat for everyone.

Plan edits and comments stay allowed (decision D-5 of `docs/specs/sprint-10/x-web-chat-private-conversations.md`: what a
member may change in the room, visible to everyone). That is read here as the edits any member makes to the trip's shared
data: plan items and stops, comments, bookings, budget items, lost and found. Everything else that changes something is
refused. **The classification below is the plugin's decision, not the spec's; the spec names only the plan and a booking.**

`tests/scripts/test_private_conversation_guard.py` fails when `mcp/mcp.js` registers a tool, or `companion-mcp.ts` does, that
this table does not name, when the table names one that no longer exists, when the table here and the one in the test
differ, and when the list in `__init__.py` (`_MCP_ALLOWED`) is not exactly the `read` and `edit` rows.

| Connection | Tool | Class | Why |
|---|---|---|---|
| `trip-mcp` | `health_check` | read | the site's health and Telegram state |
| `trip-mcp` | `get_config` | read | the trip |
| `trip-mcp` | `get_agent_brief` | read | the persona and standing instructions; as in the room |
| `trip-mcp` | `get_photos` | read | the album's list |
| `trip-mcp` | `get_group_photo_status` | read | status of a request |
| `trip-mcp` | `get_today` | read | today on the trip |
| `trip-mcp` | `get_companion_inbox` | read | unanswered website questions |
| `trip-mcp` | `get_photo_settings` | read | the organizer's two photo choices |
| `trip-mcp` | `list_moments` | read | the moments the key sees, as in the room |
| `trip-mcp` | `get_budget` | read | budget items |
| `trip-mcp` | `get_rsvps` | read | RSVPs |
| `trip-mcp` | `get_ratings` | read | venue ratings |
| `trip-mcp` | `get_tasks` | read | packing tasks done |
| `trip-mcp` | `get_lost_found` | read | lost and found |
| `trip-mcp` | `get_venue_comments` | read | comments |
| `trip-mcp` | `get_photo_comments` | read | comments |
| `trip-mcp` | `get_bookings` | read | bookings |
| `trip-mcp` | `get_booking_confirmation` | read | returns the stored PDF (base64 or text) into the conversation; writes nothing |
| `trip-mcp` | `get_trivia_state` | read | the game's state |
| `trip-mcp` | `get_trivia_scores` | read | scores |
| `trip-mcp` | `get_trivia_questions` | read | the question bank |
| `trip-mcp` | `get_phase_plan` | read | the active plan |
| `trip-mcp` | `get_stops` | read | the stops |
| `trip-mcp` | `swap_plan_days` | edit | plan edit (D-5) |
| `trip-mcp` | `set_plan_day_label` | edit | plan edit (D-5) |
| `trip-mcp` | `add_plan_item` | edit | plan edit (D-5) |
| `trip-mcp` | `update_plan_item` | edit | plan edit (D-5) |
| `trip-mcp` | `delete_plan_item` | edit | plan edit (D-5) |
| `trip-mcp` | `update_stop` | edit | plan edit (D-5) |
| `trip-mcp` | `split_stop` | edit | plan edit (D-5) |
| `trip-mcp` | `plan_open_days` | edit | plan edit (D-5): one stop and its items |
| `trip-mcp` | `set_stop_from_booking` | edit | plan edit (D-5) |
| `trip-mcp` | `move_plan_day` | edit | plan edit (D-5) |
| `trip-mcp` | `post_venue_comment` | edit | a comment (D-5) |
| `trip-mcp` | `post_photo_comment` | edit | a comment (D-5) |
| `trip-mcp` | `add_booking` | edit | a booking (D-5 names it) |
| `trip-mcp` | `update_booking` | edit | a booking (D-5 names it) |
| `trip-mcp` | `delete_booking` | edit | a booking (D-5 names it) |
| `trip-mcp` | `add_budget_item` | edit | shared trip data any member edits: a decision, same class as a booking |
| `trip-mcp` | `update_budget_item` | edit | same |
| `trip-mcp` | `delete_budget_item` | edit | same |
| `trip-mcp` | `post_lost_found` | edit | the form is public and takes no login |
| `trip-mcp` | `resolve_lost_found` | edit | same |
| `trip-mcp` | `add_photo` | file | uploads a file from a path into the album |
| `trip-mcp` | `upload_booking_confirmation` | file | uploads a PDF from a path |
| `trip-mcp` | `set_participant_avatar` | file | uploads an image from a path |
| `trip-mcp` | `upload_trip_logo` | file | uploads an image from a path, organizer only |
| `trip-mcp` | `clear_trip_logo` | organizer-or-host | the trip's logo, organizer only |
| `trip-mcp` | `set_group_photo_from_logo` | organizer-or-host | the Telegram group's photo, organizer only |
| `trip-mcp` | `add_participant` | organizer-or-host | people on the trip |
| `trip-mcp` | `reset_participant_password` | organizer-or-host | a person's login |
| `trip-mcp` | `bind_participant_telegram` | organizer-or-host | a person's Telegram binding |
| `trip-mcp` | `remove_participant` | organizer-or-host | people on the trip |
| `trip-mcp` | `set_telegram_group` | organizer-or-host | the trip's Telegram binding |
| `trip-mcp` | `set_companion_connection` | organizer-or-host | the trip's connection details |
| `trip-mcp` | `set_trip_timezone` | organizer-or-host | a trip-wide setting |
| `trip-mcp` | `set_group_change_line` | organizer-or-host | a trip-wide setting |
| `trip-mcp` | `trivia_control` | organizer-or-host | hosts the game for everyone |
| `trip-mcp` | `add_trivia_question` | organizer-or-host | writes the server's question bank for every game |
| `trip-mcp` | `import_plan_from_bookings` | organizer-or-host | a one-off migration tool (its own description says so) |
| `trip-mcp` | `publish_companion_reply` | publish | an answer in the shared room |
| `trip-mcp` | `publish_companion_group_update` | publish | a message to the trip's chats |
| `trip-mcp` | `publish_daily_message` | publish | the site's daily message |
| `trip-mcp` | `delete_photo` | album-or-moment | the agent may delete any photo, which a member may not in the room (AC-19); the album is only the sender's to share (D-6) |
| `trip-mcp` | `set_photo_caption` | album-or-moment | any photo's caption, same reason |
| `trip-mcp` | `add_moment` | album-or-moment | a chat-to-album path (D-6: only the sender's own choice puts a photo in the album) |
| `trip-mcp` | `update_moment` | album-or-moment | can publish a moment to every member |
| `trip-mcp` | `delete_moment` | album-or-moment | same path |
| `trip-control` | `get_photo_saves` | read | counts only |
| `trip-control` | `get_linked_chats` | read | counts only |
| `trip-control` | `get_assistant_names` | read | the names it answers to |
| `trip-control` | `set_assistant_names` | leaves-the-conversation | renames the companion for the whole group |
| `trip-control` | `report_bug` | leaves-the-conversation | sends the person's words to the people who maintain the product |
| `trip-control` | `render_map` | leaves-the-conversation | the relay posts no picture into a private conversation (`relay/web/outbound.ts`), so it would only leave a token behind |

Not classified here, refused by the rule above: the site's own MCP endpoint for connectors (`server/trip-mcp/`, upload-link
getters such as `get_photo_upload_link`, `publish_moment`) is not the companion's bridge; a name only it has is on no list.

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

**A session the guard cannot place: refused, with a WARNING (1.3.0; allowed in 1.2.0).** Placed, in order: the session
context (every gateway turn binds `HERMES_SESSION_THREAD_ID` and `HERMES_SESSION_KEY`, `gateway/run.py` `_set_session_env`); a
scheduled job (`cron/scheduler.py` `_CronRunScope` binds both to "" and the `HERMES_CRON_SESSION` ContextVar to "1", so a job is
never readable by the first rule and would be refused by a fail-closed one; **since 1.3.1 only that ContextVar is read**,
`gateway.session_context._VAR_MAP["HERMES_CRON_SESSION"]`, `_UNSET` meaning "not bound here": `get_session_env` falls back to the
process environment, and a variable set there (a unit file, a shell, a `.env`) would have exempted every session of the process.
At the pinned revision nothing that runs a job sets only the environment: `_CronRunScope.enter` is the one writer, and Hermes'
shell subprocesses of a job get the variable in their environment (`tools/environments/base_session_env.py`); a Hermes started in
one is a command-line process, which the guard places by `session_context_engaged()`, not by this variable); the command line (nothing there binds a gateway
session: `session_context_engaged()` is False, and no database call is made); then the session's row, which carries the
thread and the session key and exists for every gateway session before its first tool call (`gateway/session.py`;
`run_agent.py` `_ensure_db_session`, called from `agent/turn_context.py`). The room, Telegram and WhatsApp are placed by the
first, a job and the command line by the second and third, and a web conversation by the first, or by the fourth when a
worker lost the context. When none of them places the session, **every tool the guard would refuse in a private
conversation is refused**, with the same words, and a `WARNING` names the tool (never its arguments) so that it is never
silent: `private-conversation-guard: 'write_file' called by a session nothing places; refused`. That is, as in a private
conversation, a Hermes tool off the read-only list, the scheduler's and sender's non-`list` actions, `memory`,
`session_search` and an MCP tool off the list; a tool the guard never refuses is never asked about and costs nothing.

*What this does to the skill curator, confirmed at the pinned revision (`4097709b0c`).* The curator (`agent/curator.py`,
started from the gateway's periodic tick, platform "curator") has two parts. The deterministic inactivity prune
(`apply_automatic_transitions`) calls no tool: it renames skill directories and writes `.curator_state`, so no hook sees it
and it is untouched. The LLM consolidation pass is **off by default**: `DEFAULT_CONSOLIDATE = False`, read from
`curator.consolidate` (`get_consolidate`), and `profile-templates/familytrip-companion/templates/config.overlay.yaml.tpl` does
not set it. Switched on, it forks an `AIAgent(enabled_toolsets=["skills"], platform="curator", skip_memory=True)` with no
`session_db`, so the fork has no session row (`_ensure_db_session` returns at once without one) and no session context: it
is unplaced. Its `skill_manage` calls (create, patch, delete, the archive and merge of the consolidation) are now refused with
the sentence about files, and `skill_view` and `skills_list` still run, so **a companion that turns consolidation on would
find it does nothing**, and its REPORT.md would show the refused calls. The way back, if that pass is ever wanted on a
companion, is a decision to make then (a listed caller, or a switch in the plugin), not one made here. The ancestor climb:
where it stops (more than `_ANCESTOR_HOPS` = 10,000 sessions, a loop, a parent with no row, a parent id that is not a string) the
answer is "unknown", never "not private": 1.2.0 stopped at 6 and read the rest as public, and 1.3.0 at 32, which a busy chat's
daily resets pass in a month. A session that reaches a root with no parent is "not private". Nothing shortcuts the climb: a
session's own thread and key saying "room" prove nothing, because a session handed over from a private conversation says that
and is private by an ancestor's. *Cost, measured at the pinned revision on a real `SessionDB` with a 40 KB system prompt on every
row:* 40 to 70 microseconds a hop, so about 0.1 s for 1,500 links and 0.4 s at the limit. The context places nearly every call
without a row, so a climb happens for a session in a `session_search` result and for a call whose context was lost. The answers
are kept for the life of one `_Sessions` (one hook call): every session a climb passed through is settled by it, so the sessions of
one lineage in a result read each row once. 10,000 is about 27 years of one link a day. The same "unknown" is what `session_search`'s result filter withholds. The residue, said
plainly: a private conversation whose context is lost AND whose row could not be written (a locked `state.db`) used to be
allowed to write; it is now refused.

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

A bug inside the guard itself allows the call: a `pre_tool_call` guard that raises makes Hermes veto every tool of every
session. What the guard cannot READ is a different case: it is "unknown", and refused (above). The result filter fails
closed too (see above). Neither logs `args` or a result.

## Where it comes from, and what it costs

First party: there is no upstream. `PIN` carries a placeholder `sha=` of forty zeros only because
`control-plane/api/test/hermes-mirror.test.ts` (AC-6) wants forty hex digits in every PIN; the digest is the identity.
The installer (`enable_hermes_plugins`, `scripts/companion-install-host.sh`) copies `__init__.py`, `plugin.yaml` and
`LICENSE` into the profile's own `plugins/hermes-private-conversation-guard/` after checking them against `PIN`'s
digest, and enables the plugin by name. It reaches a companion at its next install or refresh and takes effect when
that companion's gateway restarts. `PIN`, this file and the tests are not copied.

**"Enabled" is not "armed" (1.3.0).** Hermes listing the plugin as enabled shows that a copy is in the profile and named in
its config, not that the gateway loaded it. When the plugin's `register()` has run it logs one line,
`private-conversation-guard v<version> armed (pre_tool_call, transform_tool_result)`. **That line is in the profile's `agent.log`
and not in `gateway.log` (1.3.2).** Hermes loads plugins while the command line starts, before the gateway opens `gateway.log`
(`gateway/run.py` calls `hermes_logging.setup_logging(mode="gateway")`, which adds that file, later), so a line logged at load never
reaches it; 1.3.1 looked there and a real gateway never showed the line (a review's run, in the Mac form and the VM's form; this repository's
test runs the Mac form). Measured on a real `hermes gateway run` at the pinned revision (4097709b0), 2026-12-26: the line is in `agent.log` about
a second before the first line of `gateway.log`. Hermes has no plugin hook that fires once per gateway start and never in a command (`VALID_HOOKS` has none for it;
`pre_gateway_dispatch` and `gateway_platform_event` need an inbound message or platform event, and `on_kanban_dispatch_tick`
repeats every minute and `hermes kanban` can fire it too), so the line cannot be moved into `gateway.log`. The plugin's logger is
`hermes_plugins.hermes_private_conversation_guard` (Hermes imports a directory plugin as `hermes_plugins.<key, - as _>`;
`__home_<12 hex>` follows when a second Hermes home in the process took the name first). Both scripts match the
**whole line**, `<time> INFO[ [<session>]] <that logger>: <the message>` through `(pre_tool_call, transform_tool_result)`, in
`agent.log` only: a line of another logger, another level, another version, or one that merely quotes the words does not count
(`private_guard_armed_pattern`, the same function word for word in both scripts; a test fails when they differ). What this does not
prove: another Hermes command that loads plugins on the same profile (`hermes status`, `hermes tools list`) writes the same line to the
same file, so a guard that did not load in the gateway could be vouched for by a command run in the same window; `hermes plugins
list`, `hermes gateway status` and `hermes gateway stop`, which the scripts run, do not load the plugin. A profile whose `logging.level`
is above INFO drops the line and is reported as not armed (loudly). After the install
starts the gateway, `check_plugin_armed` (`scripts/companion-install-host.sh`) reads `agent.log`
written since that start (never an earlier line) for that line with the version of the copy it installed, and waits as long as
`check_ignored_config` does (`KINERARY_GATEWAY_LOG_WAIT`, 20 s). A gateway that started and did not log it gets
`WARN PRIVATE_GUARD_INACTIVE <profile> not_armed` before the verdict line (the verdict itself is unchanged, as for the other
warnings); a gateway that was not started is "unverified" on stderr, as `session_reset` is (the installer has already said NOT
RUNNING), and one that started and wrote no startup line is that note AND `WARN PRIVATE_GUARD_INACTIVE <profile> no_startup_log`.
A plugin the installer refused or could not install (a digest that differs from `PIN`, no vendored copy, a link in the way, a copy
or an enable that failed, Hermes not listing it) has its own warning, `PRIVATE_GUARD_INACTIVE <profile> <reason>` (before 1.3.2's
follow-up these said `SESSION_RESET_INACTIVE`, the other plugin's code), and is not reported twice. The re-render
a rollout does (`companion_profile_rerender`) starts no gateway and so checks nothing; the prompt refresh that follows it
restarts the gateway, and (since 1.3.1) `scripts/companion-refresh-prompts.sh` looks at that start: after the restart it reads
`agent.log` from the restart on (a byte position taken just before the restart, not a clock; a line count would start on an old
last line that has no line ending) for the same whole line, with the version this checkout vendors, and waits as long as it waits
for the tools (`--registration-wait`). A line that does not come **fails** the refresh (exit 7, `PRIVATE_GUARD_INACTIVE <profile>
not_armed` on stderr), where the installer warns: a rollout shows its caller only the last stdout line of a run that succeeded,
so a warning would end green with no guard running. By then the gateway has been restarted and the prompts cleared, and the
message says so. It is not asked for when the template's plugin list does not name the plugin, and the verdict then says
`guard=not-checked` (it says `guard=<version>` when the line was read): a rollout (`scripts/trip-rollout.py`) fails the step
unless the verdict names a version, so a missing or damaged list, or an older refresh script that prints no `guard=`, cannot end
a rollout as done. A log whose size cannot be read stops the refresh before the restart (exit 9), and an unreadable vendored
version stops it before anything is touched (exit 8). The installer says `PRIVATE_GUARD_INACTIVE <profile> not_listed` for a
list that is empty or does not name the guard, `plugin_name_invalid` for a damaged line that carries its name, and `pin_missing`
for a vendored copy without a `PIN`.

## Limits, said plainly

- A connection whose prefixed tool name is longer than 64 characters gets a hash suffix from Hermes
  (`mcp_prefixed_tool_name`), and the name no longer matches the list: **since 1.3.0 that tool is refused** (before it was
  allowed, because only the three publishing names were matched). Every trip's connection is `trip-mcp` today
  (`render_profile.py` default; the worker writes the same), which keeps the names short; the test checks that no listed name
  exceeds 64. **A trip whose connection is named anything but `trip-mcp` (`site_connection_name`) has no MCP tool that runs in
  a private conversation**, and the log names each refusal: the list is keyed by the connection's name on purpose, so that a
  tool of a connection nobody classified cannot run.
- A listed tool that writes for everyone (a plan edit, a comment, a booking) is allowed: D-5 lets a member's private request
  change what everyone sees, and the companion's reply says so. The words it writes can be the conversation's own; the guard
  cannot tell. That is the spec's decision, kept.
- **The result filter is Hermes' hook, and Hermes fails it open.** `transform_tool_result` passes the original result
  through when the callback raises or takes longer than `plugins.hook_callback_timeout` (30 s by default; a timeout also
  skips the callback for 60 s). The plugin catches everything itself and answers with a withheld result, so only a
  timeout (a locked or very slow `state.db`) leaves a result unfiltered. Hermes also takes the FIRST string any
  `transform_tool_result` callback returns: a second plugin that transforms results ahead of this one would silently
  discard the filter, so a test fails if any other installed plugin registers that hook.
- **Reading the profile's files is not closed by this plugin.** (1.2.0 closes what a private conversation can *write*, 1.3.0 what its MCP tools can;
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
  and the callback is then skipped for 60 s. The budget is `plugins.hook_callback_timeout`, 30 s by default; the longest climb the
  limit allows (`_ANCESTOR_HOPS` = 10,000) took 0.4 s on a healthy database, 75 times less. A locked `state.db` is the case that
  can use it up, and that was already so for the first lookup.
- **Memory the companion already holds, and what it writes in the room, are untouched.** What was said in the room may be
  used in a private conversation (D-4).
- A deferred post-turn review (only for a managed local model, `review_idle_queue`) runs on a thread the guard may not
  be able to read the context of; the row of its `session_id` then decides, as for any context-less call.
- `delegate_task` is refused in a private conversation (1.2.0), so a delegated child cannot start from one. (Before 1.2.0
  whether a child kept the thread was not established.)
- **The list is the plugin's reading of D-5, and a listed tool is not checked against who is asking.** Whether a member may
  make a listed change in the room (an organizer who forbade members' changes, spec AC-19) is for the site and the relay; this
  plugin does not look at it.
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
