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
  matched by name after the last `__` (Hermes names a connection's tools `mcp__<connection>__<tool>`).

Anything it cannot read (no session context, an import error, an odd argument) is allowed: the relay still refuses at
delivery, and a guard that raises makes Hermes veto every tool. It never logs `args`.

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
- A delegated child cannot call the scheduler or `send_message` (`DELEGATE_BLOCKED_TOOLS`); whether it keeps a
  connection's publishing tools and the thread is not established.

## Changing it

Any edit changes the digest. Redo the review (no network, no file or process call, one hook, no tool registration,
no argument in a log: `tests/scripts/test_private_conversation_guard.py` holds those), then:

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
