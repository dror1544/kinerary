# Merge deliberately into the fresh profile config. Secrets are absent.
# Cost-optimized routing for this Kinerary installation. These are model
# identifiers only; credentials remain in the target Hermes profile.
#
# THE PRIMARY MUST BE A MODEL THE ACCOUNT ACTUALLY SERVES. Until 2026-09-12
# this said `gpt-5.4-mini`, and every single turn began with
#
#   HTTP 400: "The 'gpt-5.4-mini' model is not supported when using Codex with
#              a ChatGPT account."
#
# followed by "anthropic requested but no Anthropic credentials found" — so
# every answer a family ever got came from the free OpenRouter tier, and on the
# evening it was found that tier was answering "Upstream error from Nvidia:
# Service temporarily overloaded". A companion improvising a shell command to
# reach tools it could not see is what a free overloaded model does under
# pressure; the model chain is the reason it was under pressure.
#
# The chain (owner, 2026-12-19, in his order): Claude Sonnet first, on the Anthropic provider; then Luna on the
# Codex login; then Claude Haiku through OpenRouter, last. It replaces `gpt-6.2-astra` first with Claude Haiku,
# OpenRouter Haiku and minimax-m3 behind it (2026-12-10); those stay selectable, they are no longer the default.
# docs/specs/sprint-10/x-owner-model-settings.md names the same three, and control-plane/api/test/owner-model-chain.test.ts
# fails when this block and that list disagree.
#
# What to know about each entry:
#   - Anthropic first means a turn pays one failed round trip whenever that account has no credit (it fails fast with
#     a billing refusal, then the next entry answers). NOT YET VERIFIED on a deployment: neither this entry nor the Luna
#     entry has had a one-word run through Hermes. Check a new companion's first turn in its agent log (`model=`).
#   - The Codex login is ONE pool for every companion and its usage limit (HTTP 429, a cooldown of about two hours) is
#     the account's, so a second Codex model behind Luna could not rescue a turn that hit it: there is one Codex entry.
#   - The OpenRouter slug is `anthropic/claude-haiku-5.5` (a dot, as the catalogue spells it). The `:free` slugs answer
#     404 and ollama-cloud has no credit, so they are gone.
# Rule for the list: always the latest version of a model family (`gpt-6-luna` is the newest Luna the Codex catalogue lists).
# This reaches NEW companions only: an existing profile's own `model` block wins at a re-render (companion-install-host.sh).
model:
  default: claude-sonnet-5-5
  provider: anthropic
fallback_providers:
  - provider: openai-codex
    model: gpt-6-luna
  - provider: openrouter
    model: anthropic/claude-haiku-5.5
# Final answers only. Hermes's Telegram default sends every interim assistant
# line as its own message, so on 2026-10-29 a staging organizer asking a new
# companion to plan the trip got "I'll start by reading the trip…", "I need to
# load the trip tools…", "The trip server isn't reachable…" — English narration
# of the agent's own tool calls, one message each, ahead of the Hebrew answer.
# The relay carries a companion as platform `telegram`, so these keys are set at
# the `display` level, which every platform reads before its own default.
# `suppress_warning_notifications` keeps the harness's own warnings (the
# SOUL.md truncation notice below, among others) out of the chat too.
display:
  show_cost: true
  interim_assistant_messages: false
  suppress_warning_notifications: true
  # Hermes's own failure explainers ("No reply: every provider in the fallback chain kept
  # failing over...") and file-write footers must not reach a family chat (owner, 2026-12-10).
  turn_completion_explainer: false
  file_mutation_verifier: false
# A scheduled message reaches the family exactly as written. Hermes's default wraps each cron
# delivery in a "Cronjob Response ... To stop or manage this job" frame; a traveller never sees the
# scheduler (owner, 2026-12-11, after the live check of a scheduled group message).
cron:
  wrap_response: false
# SOUL.md is ~52K characters. Unpinned, Hermes caps a context file at 6% of the
# model's window, which is 48K on a 200K-window model (Claude Haiku, which an
# organizer can pick with /model). Over the cap it keeps the head and tail and
# DROPS THE MIDDLE (language, gender, tone, the no-plan rule, daily-plan
# writing) without telling anyone but the log. Pinned well above the file so
# the whole of it reaches every model; test_template.py fails if it outgrows this.
context_file_max_chars: 120000
# Same account, same reason as the chain above: a delegation configured onto a
# provider with no working credential fails at the moment it is needed.
delegation:
  model: gpt-6.2-astra
  provider: openai-codex
mcp_servers:
  $SITE_CONNECTION_NAME:
    transport: sse
    url: "SET_VIA_SECURE_CONFIG"
  # The companion's one line to the control plane (companion-mcp.ts): renaming
  # itself so the router hears the new name. The doubled dollar below is the
  # template's escape: the rendered file carries a single-dollar reference to
  # COMPANION_CONTROL_TOKEN, which Hermes expands from the profile's .env, where
  # the installer writes it at enrollment.
  trip-control:
    transport: sse
    url: http://127.0.0.1:4313/sse
    headers:
      Authorization: "Bearer $${COMPANION_CONTROL_TOKEN}"
agent:
  max_turns: 30
  # Hermes's periodic "still working" heartbeat OFF (0 = off). Every `gateway_notify_interval`
  # seconds (default 180) a running turn posts "⏳ Working — 3 min — web_search"
  # (gateway/run_turn.py `_run_agent_notify_long_running`, text from the locale key
  # gateway.progress.working_heartbeat). It names a TOOL and is sent through the relay's `send`
  # like an answer, so a slow turn would have shown it to the family AS the reply and closed the
  # turn on it. The family's own "one moment, checking" is the relay's (relay/interim.ts, after
  # 12 s) and does not depend on this. `display.long_running_notifications: false` switches the
  # same heartbeat off and Hermes reads it, but it is not in Hermes's config defaults, so the
  # overlay guard (hermes-mirror.test.ts AC-5, #493) refuses it; this key is, and the gateway
  # bridges it to HERMES_AGENT_NOTIFY_INTERVAL (gateway/run.py `_AGENT_ENV_BRIDGE`).
  # Fail-safe for profiles rendered before it (merge_overlay never fills a block a profile already
  # has): the "⏳ working —" stem in control-plane/api/src/relay/internal-leak.ts.
  gateway_notify_interval: 0
  # No shell, ever. A trip companion answers about a trip; it has never had a
  # reason to run a command, and on 2026-09-12 the reason it tried was that its
  # trip-mcp tools had not connected — so it improvised
  # `python3 -c "...subprocess... mcp call trip-mcp get_config..."` and the
  # family group got a security-scan approval prompt instead of an answer.
  #
  # Disabling the toolsets removes the improvisation rather than gating it: an
  # approval prompt in a family group is unanswerable (nobody there can judge
  # it, and a "yes" from a child would be a real shell command), and a
  # companion that cannot reach its tools should say so, not reach around them.
  #
  # `file` and `memory` stay: the companion reads its own references and
  # remembers its family. `cronjob` stays too — trip reminders are the job.
  #
  # `computer_use` and `browser` go for the same reason (#547, 2026-11-12). The
  # `hermes-telegram` bundle includes them, and Hermes's resolver gave this
  # overlay 18 browser_* tools (navigate/click/type, a CDP escape, a password-vault
  # unlock) and `computer_use` (screenshots, mouse, keyboard). A tester pasted a
  # Terminal command into a companion's private chat and the companion reached for
  # `computer_use` to run it: text a traveller types must never be one model turn
  # from driving a desktop. It failed that time only because cua-driver was not
  # installed on the host. The companion reads the web through `web_search` /
  # `web_extract` (the `web` toolset, which stays); it has never called a
  # browser_* tool.
  #
  # `connections` (`manage_connections`) goes too: a tool that can authorise and
  # install a connector, which, if connectors ever become available on a host,
  # would add an MCP server with no approval card in a chat anyone in the family
  # can type into. A companion has no use for it.
  #
  # `delegation` (`delegate_task`, the only tool in that toolset) goes because its
  # answer never reaches the chat (2026-11-28). Hermes runs a delegation in the
  # background and posts the result later; behind the Kinerary relay that post is
  # dropped. On the VM, of 7 `async_delegations` rows across 3 companions, 5 Telegram
  # ones were `dropped` and 2 WhatsApp ones were still `pending` with 0 attempts: the
  # family saw "checking..." and then nothing. The tool stays off until the return
  # path is patched. The `delegation:` block above (which model a delegate would use)
  # is a separate key and stays.
  disabled_toolsets:
    - terminal
    - code_execution
    - computer_use
    - browser
    - connections
    - delegation

# `write_file`, `patch` and `skill_manage` are deliberately NOT in
# disabled_toolsets above — the companion still needs read_file,
# search_files, skill_view and memory, and disabling a whole toolset would
# take those too. Measured against real fleet usage (`tool usage`, #312/#313,
# 2026-09-29): the three WRITE actions have no legitimate use on a trip
# companion. write_file/patch: zero calls, ever. skill_manage: one call,
# ever — the companion writing itself an undesired workaround skill, not a
# designed use.
#
# `skill_manage`'s create/edit/patch/delete/write_file/remove_file actions go
# through Hermes's own approval gate (tools/write_approval.py) when this is
# on: instead of applying, the write is STAGED (under
# <profile>/pending/skills/<id>.json) and nothing auto-approves it, so a
# prompt-injected document or a wrong inference can propose a skill change but
# never land one. read_file, search_files, skill_view and memory are
# unaffected — only the write actions of skill_manage are gated.
#
# write_file/patch are a separate code path this gate does not reach
# (tools/skill_manager_tool.py writes via atomic_write_text, not through
# write_approval). Those two are confined instead by HERMES_WRITE_SAFE_ROOT,
# set in the profile's .env at enrollment time — not here, see
# scripts/companion-install-host.sh's enroll_relay(). Scoped to a directory
# nothing legitimate ever writes into, so a write anywhere else — another
# profile's config.yaml, this profile's own skill files — is hard-denied by
# Hermes itself (agent/file_safety.py) rather than staged.
#
# `skill_manage` itself cannot be taken out of the tool list from config: it
# lives in the `skills` toolset beside `skill_view` (which the companion reads its
# skills through), `disabled_toolsets` removes whole toolsets only, and Hermes has
# no per-tool deny (#547). Hermes's own post-turn skill review ("review the
# conversation and update the skill library", origin=background_review) is LEFT ON
# on purpose (Dror, 2026-11-12: the companion is meant to evolve through the trip).
# Be plain about what that is: the review drafts skills FROM CONVERSATION TEXT,
# which is traveller-typed. `write_approval` below is the ONLY barrier between a
# draft and the companion's own skills, so it is not a setting to relax in passing:
# on 2026-11-12 the review's `skill_manage` call "completed" in the log and changed
# nothing on disk, because it was staged (pending/skills/<id>.json). A known gap in
# this barrier is tracked privately. Whether the hold stays or becomes automatic
# apply is a separate decision; do not change this key as a side effect of
# anything else. (The same review also drafts MEMORY from the conversation, and
# `memory.write_approval` is not set here, so those writes apply — except from a private web
# conversation, where the private-conversation guard plugin refuses `memory` and `session_search`
# and clears private conversations out of every `session_search` result: Hermes' memory is per
# profile, not per session, so nothing else would keep a private fact from the room.)
skills:
  write_approval: true

# Sessions must NOT accumulate forever, and Hermes core will not stop them: at
# the pinned revision (4097709b0c) it reads NOTHING under `session_reset` — the
# timers that used to act on it were removed, and a conversation now ends only
# on /new or /reset (hermes_cli/session_reset_retirement.py says so, and warns
# once at gateway start when the key is set and nothing honours it). The block
# below is honoured by the `hermes-session-reset-policy` plugin, which this
# repo vendors (.agents/hermes-plugins/session-reset-policy/) and
# companion-install-host.sh enables in every companion's own profile before its
# gateway starts. Without the plugin the block is inert and nothing in the chat
# says so: a companion's history grew without bound (#493, 2026-11-28: a WhatsApp
# test group carried 45+ turns and 60K tokens of the day before).
# The plugin resets lazily, on the first message past the boundary, silently:
# `notify` below is read by neither core nor the plugin, and nothing is posted.
# For a general assistant a never-ending conversation is a fine default. For a
# trip companion it is the wrong one, and expensively so:
#
#   - The trip's facts live on the SITE, reachable through the trip connection.
#     Conversation history is not the source of truth and is not supposed to be,
#     so discarding it costs little — the assistant re-reads what matters.
#   - Stale context is worse than absent context. A weeks-old thread invites the
#     assistant to answer from memory instead of reading, which is exactly the
#     false-provenance failure SOUL.md now forbids.
#   - Every turn re-sends the whole history. An unbounded thread on a trip that
#     runs for months is a bill that grows for no benefit.
#
# "both" resets at whichever comes first: a day boundary, or a day of silence.
# A family plans in bursts with long gaps, so either alone would miss half the
# cases.
session_reset:
  mode: both
  at_hour: 4
  idle_minutes: 1440
  notify: false

# The destination's clock. Hermes evaluates every cron schedule, and its own idea
# of "now", in this IANA zone (hermes_time.py: HERMES_TIMEZONE, then this key,
# else the server's clock, which is UTC on the VM). Without it a brief scheduled
# for "09:00" goes out at 09:00 UTC. Scheduled messages go out at 09:00 local time
# (owner's decision, 2026-11-28), and SOUL.md tells the companion to write cron
# times in this zone. The session-reset plugin above reads the process clock, not
# this key, so its 04:00 boundary is unaffected.
timezone: $TIMEZONE

# `/new` (and `/reset`, the same command) is the one Hermes slash command the relay hands to a
# companion's gateway (relay/start-fresh.ts, 2026-11-28): a family uses it to make the assistant
# start the conversation afresh. Hermes asks for CONFIRMATION first by default
# (`approvals.destructive_slash_confirm`, true), and behind the relay that never completes: the
# prompt is plain text ("reply `/approve`..."), the connector's leak guard drops exactly that
# stem (internal-leak.ts), and the relay answers the `/approve` that nobody could see as an
# unknown command. The reset would then do nothing and say nothing. A reset costs a family
# nothing that matters (the trip's facts live on the site, not in the history), so it runs at
# once. Only this key: the rest of `approvals` stays at Hermes's defaults.
#
# merge_overlay (companion-install-host.sh) fills a TOP-LEVEL gap and never overwrites a key the
# profile already has, so a profile that already carries an `approvals:` block of its own keeps
# it and does NOT get this key; set it there by hand (`/new` then shows the confirmation text
# to nobody, and `relay.internal_leak_suppressed` is the only sign).
approvals:
  destructive_slash_confirm: false

# Hermes's own first-contact onboarding, switched OFF.
#
# On 2026-09-12 a family group's first message to their companion was answered
# with Hermes's install-onboarding rather than the trip's: a self-introduction
# ending "type /help to see the available commands", followed by an offer to
# build a user profile ("tell me your name, what you do, how you like me to
# work"). Neither belongs in a family group. The arrival message is composed by
# the router, from facts, and pinned; the assistant's job is the trip, and the
# runtime it happens to run on is not the family's business.
#
# QUOTED deliberately. Bare `off` is a YAML 1.1 boolean, and the reader
# (agent/onboarding.py) tests `isinstance(mode, str) and mode.lower() == "off"`
# — so an unquoted value silently leaves the default "ask" in place, which is
# exactly the behaviour this block exists to switch off.
#
# `seen` is pre-marked as well, so the one-shot flag is already spent on a
# profile that has never spoken: the offer firing even once is the whole damage.
#
# What is NOT fixable from here: the plain first-contact note (gateway/run.py —
# "briefly introduce yourself and mention that /help shows available commands")
# has no config switch, and Hermes's slash gate cannot be closed from a profile
# either (gateway/slash_access.py enables gating only when a scope names at
# least one admin, and keeps `help`/`whoami` reachable for everyone regardless).
# Both are contained by the ROUTER instead, which sees every update and now
# answers commands itself rather than forwarding them — see companionHelpText.
onboarding:
  profile_build: "off"
  seen:
    profile_build_offered: true

# Hermes replays a housekeeping notice on the first turn after it raises a
# Codex gpt-5.4/5.5/5.6 compaction threshold: "ℹ Codex gpt-5.6-terra caps
# context at 272K, so auto-compaction was raised to 85% (from 50%) ... Opt back
# out: hermes config set compression.codex_gpt55_autoraise false". It shows once
# per profile, and every trip gets a fresh companion profile, so every new
# trip's first group reply carried it (#65) — naming the model and the vendor
# behind the assistant and handing a family a runtime command. The interviewer
# profile already turns it off (.agents/skills/trip-intake-interviewer/
# config.yaml.template); this block never reached companions.
#
# Only the NOTICE goes. The autoraise itself is a different key
# (`codex_gpt55_autoraise`) and stays at Hermes's default. Fail-safe for
# companions rendered before this block: GATEWAY_STATUS_PHRASES in
# control-plane/api/src/relay/internal-leak.ts.
compression:
  codex_gpt55_autoraise_notice: false

# Each companion is its own gateway process, one per profile, as on the Mac's
# launch agents. Hermes 0.21 (4097709b0c) starts ONE combined gateway per
# container unless a profile opts out with this key, and the VM's container has
# no relay settings on that combined gateway, so a profile without it would go
# silent after the next container restart, with no error (2026-11-13, the
# Sprint 8 VM release). 0.20.5 ignores the key. Upstream calls it a transition
# shim; the control-plane-owned answer to "which gateways run" is #349.
gateway:
  standalone: true

# The working directory of the file tools: this profile's own home.
#
# `read_file`, `search_files`, `write_file` and `patch` resolve a relative path (`references/notes.md`) against
# `terminal.cwd`. Unset, that is the directory the gateway was started in, which on the VM is the Hermes data
# directory: the ROOT of every profile, not this one. A relative path then names the root's file, and Hermes patch
# 0007 (control-plane/deployment/hermes-patches) refuses it, because a profile's file tools stay inside that profile.
# Measured on the VM on 2026-12-26: stored tool calls of the interviewer used relative paths 69 times, and a trip
# companion twice. `$${HERMES_HOME}` is Hermes' own reference to the active home; a gateway started for this profile
# (`-p <name>`) has it set to this profile's folder, and the config load expands it. It names no path of any
# deployment, so this file stays the same on a second installation. The doubled dollar is the template's escape; the
# rendered file carries one.
#
# Like every top-level block here it fills a gap and never replaces one: a profile whose config.yaml already has a
# `terminal:` block keeps it, and `hermes -p <name> config set terminal.cwd '$${HERMES_HOME}'` (single quotes) sets it
# there.
terminal:
  cwd: $${HERMES_HOME}
