# Which message services may receive what the system starts — configurable (sprint 9, follow-up to 625 and x-flight-status-watch)

Status: DECIDED 2026-12-09 (the owner answered the three decisions below); built in slices S1 (policy, the relay's refusal, the audience), S2 (the web room as an outbox transport for the flight and plan-change lines), S3 (scheduled messages in the web room, after the staging check).

Owner's decisions (Dror, 2026-12-09): **WhatsApp stays quiet** — no scheduled or timer-started text there, to avoid the number being blocked; **scheduled messages are allowed, and should be settable, on Telegram and on the web chat**; and **which message service receives them must be configurable**, so that supporting another service later is a setting and not a code change.

## What "started by the system" means

A message is *system-started* when nobody just wrote to that chat and it is not an answer to them: a scheduled briefing or reminder (the companion's cron), a plan-change line, a flight line, any outbox notification. An *answer* (a reply to a person who wrote in the chat a moment ago, including a long-running turn that finishes later) is never restricted by this spec.

## Where it is today (read from the code, 2026-12-09)

- **Outbox lines** (plan-change, flight, notifications): `trip-audience.ts` resolves only Telegram groups, on purpose; a WhatsApp group and the web room are excluded by the shape of their chat id (pinned by `whatsapp-exclusions.test.ts`, `web-room-binding.test.ts`). The rule is hard-coded.
- **Companion-started sends** (the Hermes cron: 09:00 briefings, reminders) leave through the relay's ordinary `send` operation, indistinguishable from a reply. Spec 625 records that they were not served for a relayed chat under the staging configuration it probed, and leaves the question "not settled". Nothing in our code stops a cron job from delivering into a WhatsApp chat if a gateway is configured that way.
- **The web chat room**: the relay has a web transport (`web`, switch `web_chat`); whether a cron job can target a room is not confirmed.

## The design

**One policy, in deployment configuration, read by both paths.** The architecture profile's `relay` block gets `system_sends`, a map from message service to a boolean:

```yaml
relay:
  system_sends:
    telegram: true
    web: true
    whatsapp: false
```

- **Closed and fail-safe.** A service not named is **off**. A value that is not exactly `true` is off. A service the code does not recognise is off and is logged once at start. Adding a service is: write its transport, then set its entry to `true`. This is the same rule as the feature switches ("a switch nobody recognises is off") and the deployment-config rule (hard rule 6): the values are the deployment's, the mechanism is the product's.
- **Default when the block is absent:** `telegram: true`, `web: true`, `whatsapp: false`. A deployment that has never heard of this setting behaves as the owner decided.
- **Per trip is not added.** The policy is per deployment. (A trip that must stay quiet on a service can already be switched off with that service's own switch, `whatsapp`, `web_chat`.)

**Two places enforce it, with the same reading of the policy:**

1. **Outbox audience** (`trip-audience.ts`): the audience for `trip_group` is the trip's open group bindings *on services whose policy is on and that have an outbox transport*. Today that is Telegram only; the policy does not invent a transport. A service that is on but has no outbox transport is skipped and counted as `no_transport`, so turning one on without its transport is visible, not silent.
2. **The relay's outbound `send`** (`relay/connector.ts`, `performAction`): a `send` to a chat whose service has `system_sends: false` is refused with `SYSTEM_SEND_NOT_ALLOWED` **unless it is an answer**. An answer is a `send` to a chat that had an inbound message from a person within the reply window (the turns the relay already tracks for the "one moment, checking" notice, `interim.ts`), or one carrying a `reply_to` the relay issued. Anything else is system-started. The refusal is logged as a closed line (service, operation, never the text or the chat id), counted per day, and shown to the owner on the dashboard's health panel.
   - **Reply window:** `relay.reply_window_seconds`, default 900. A turn that takes longer than that is still an answer while its "one moment" notice is open (that notice already bounds a turn), so a slow answer is not dropped.
   - **Why the relay, not the companion:** the companion's own rules are a prompt, and every prompt rule has failed live at least once (the relay says so in `connector.ts`). The refusal sits where it cannot be talked around, as the leak filter does.

**Scheduled messages on Telegram and on the web chat.** The companion's SOUL already tells it to schedule at 09:00 trip-local. This spec adds: the companion may be asked, in either service, to set, move or cancel a scheduled message, and a scheduled message set from a service is delivered back **to that chat**. For the web room this needs a delivery path for a cron-started message through the relay's web transport (to be confirmed on staging before it is promised; see Open points). On WhatsApp the companion says plainly that it does not send scheduled messages there and points to Telegram or the site.

## Acceptance criteria

- **C-1** With no `relay.system_sends` block, the policy reads Telegram on, web on, WhatsApp off; with the block, exactly what it says, a service not named is off, and a value that is not `true` is off. An unrecognised service name is off and logged once.
- **C-2** A system-started `send` to a chat on a service whose policy is off is refused with `SYSTEM_SEND_NOT_ALLOWED`, reaches no transport, and writes a closed log line with no text and no chat id; the same `send` after a person wrote in that chat within the reply window is delivered.
- **C-3** A `send` carrying a `reply_to` the relay did not issue does not turn a system-started send into an answer.
- **C-4** A long turn that began inside the window and finishes after it is delivered while its notice is open.
- **C-5** `resolveTripAudience` returns bindings only on services whose policy is on and that have an outbox transport; a policy-on service with no transport is skipped and counted. `whatsapp-exclusions.test.ts` and `web-room-binding.test.ts` still hold with the default policy.
- **C-6** Switching a service on in the profile and giving it a transport is enough to deliver to it: no other code path names the service (a test adds a stand-in service and proves it).
- **C-7** A scheduled message set from the web room is delivered to that room; one set from Telegram to that group; a request to schedule on WhatsApp is declined in words. (Gated on the staging confirmation below.)
- **C-8** The refusal count appears on the owner dashboard's health panel; a deployment with a service off sees zero sends to it.

## Decisions (the owner, 2026-12-09)

1. **A service the profile does not name is off.** Adding a service is a deliberate act: its transport, then its entry set to `true`.
2. **The reply window is 15 minutes** (`relay.reply_window_seconds`, default 900).
3. **The web room also gets the flight line and the plan-change lines once the policy is on for it** ("yes"). It needs the web transport for outbox rows: its own slice (S2), after S1.

## Open points

- **Can a cron job target a web room?** To be read off a staging companion before C-7 is promised (spec 625 did the same for WhatsApp in its S4).
- **Production WhatsApp stays a separate decision** (625: the unofficial client can be banned; a dedicated number is a later decision). This spec only guarantees the system does not start conversations there.

## Live check S3a (owner, 2026-12-11) and decision point

On the live trips (a Telegram group, a web room, a WhatsApp group) a schedule asked for **inside the group** was accepted and delivered on all three; asked for **in a private chat** to be sent to the group, the companion declined (Telegram and WhatsApp). Findings:

1. A scheduled message reached the group wrapped in Hermes's cron framing: fixed by `cron.wrap_response: false` in the companion overlay (PR #892).
2. Private chat to group: the organizer's request must work. Open: S3b.
3. The web-room message was accepted but did not appear on the trip site: a cron job needs a web-room delivery target. Open: S3b/S3c.
4. Web chat on by default, with a switch on the trip dashboard: a separate task.

**Decision point to revisit (owner, 2026-12-12): WhatsApp.** The group accepted and delivered because a person had just written (the reply window). The owner would like the organizer's request to work there too, but leaves WhatsApp as it is for now: the system still starts nothing on WhatsApp outside the reply window. Options when revisited: an organizer-requested exception, or a per-trip opt-in.

## S3b: the trip's chats by word (PR #895)

A cron job made in a private chat names the trip's chat by word: `deliver` = `telegram:trip-group` (the trip's Telegram group) or `telegram:trip-room` (its web chat room). Hermes passes an unknown word through to the adapter as written. The relay (`relay/trip-chat-alias.ts`) replaces the word in a `send` with the real chat id, from the calling gateway's open bindings, **before** the scope check and the system-send policy.

- **Fails closed, resolving to nothing:** no match, more than one chat, a profile that serves more than one trip, a retired trip, a private chat or a WhatsApp group. The send is refused `CHAT_NOT_IN_SCOPE`; a lookup that does not answer within the scope timeout is `SCOPE_CHECK_FAILED`.
- **Only `send`** takes the word; an edit, typing or chat-info naming it is out of scope. The match is exact (no case or space variants).
- **`reply_to` is dropped** on a substituted send: it names a message in another chat and must not pass for an answer in this one.
- **The policy still applies:** WhatsApp is unreachable by a word and stays refused; the web room still needs the `web_chat` switch.
- **Known limits:** who may ask is the companion's instruction (organizer, private chat), not something the relay can tell; a companion served through a declared multiplex gateway never resolves the word (it fails closed).

## S3c: a reminder from an older trip, aimed at a private chat that moved on (PR #901)

A private chat belongs to one trip at a time (the newest). When the organizer switched to a newer trip, a reminder an older trip's companion had scheduled there was refused `CHAT_NOT_IN_SCOPE` (the Alsace case, owner 2026-12-15: "aligned with others, but add ability to disable it on WhatsApp"). The relay now sends it to that older trip's **own** chat instead (`resolvePrivateReminderFallback` in `relay/trip-chat-alias.ts`, called from `performAction`): the trip's Telegram group, else its web room. WhatsApp is never a destination.

- **When it applies, all of:** a system-started `send` (no person wrote in that chat within the reply window, no `reply_to` answer); this profile's binding on the chat was closed by an organizer **switch** (`organizer_switch`); the chat is open for another trip; this profile has no open binding on it; the group or room belongs to the **same trip** as the switched-away binding.
- **When it does not:** an unlink, a removal, a membership end, a destroyed trip or an operator clear (the person said no, so their text does not go to a group); a chat the profile never owned; a profile serving two live trips (a guess, so none); no group or room of its own; `edit`, `typing` and chat-info (only a `send` is rerouted).
- **What still holds:** the destination goes through the scope check again with the authenticated gateway id, the `web_chat` switch and the system-send policy of its own service. `reply_to` is dropped. The lookup is bounded by the scope timeout (`SCOPE_CHECK_FAILED`, nothing sent).
- **The switch:** `relay.private_chat_reroute: {telegram, whatsapp}` in the relay profile, keyed by the service of the chat the reminder was aimed at. Absent: both on. A block names what is on and the rest is off; a value that is not a block turns both off. `whatsapp: false` disables it for WhatsApp private chats.
- **Boundary review (2026-12-15):** found a cross-trip destination on a shared profile, a reroute after an unlink or removal, an unbounded lookup, and a non-block setting reading as on. All four fixed before merge.
- **Known limits:** the "system-started" test uses the in-memory inbound clock, so a reply still in flight across a relay restart and a binding switch could look system-started; a successful reroute still logs the original refusal at warn level.

## S3d: the companion names where a scheduled message goes (live finding, 2026-12-18)

Asked in a WhatsApp private chat to "send a scheduled message to the group in 2 minutes", the companion made the job with `deliver` = `telegram:trip-group` and answered that it was scheduled "to the group". It was delivered to the Telegram group, as the policy intends; the person watched the WhatsApp group and took it for a failure. The relay was right and the answer was wrong, so the change is in the companion's SOUL ("Where a scheduled message goes"), not in the relay:

- **A request from any WhatsApp chat, group or private** (the turn line says `chat is on WhatsApp`): no `origin`, no job yet. The companion says that a scheduled message never goes to WhatsApp, offers the trip's Telegram group or the website's chat room, and creates the job only on a yes.
- **Every confirmation names the place**: "the Telegram group" or "the website's chat room", never "the group" alone. The companion is not told which service the family's group is on, so this rule is what covers a request made on Telegram by a family whose group is on WhatsApp.
- **What this changes from S3a:** a schedule asked for inside a WhatsApp group was until now created with `origin` and delivered only when a person had written there within the reply window. The companion no longer creates it. The relay's reply window itself is unchanged.
- **Known limit:** this is an instruction to a model, pinned by a string test on the rendered SOUL (`test_template.py`), not by a model run.

## Implementation plan — after S1 (PR #874)

Order matters: each slice ships behind the policy, so nothing here changes what a deployment does until its profile says so (the default stays Telegram and web on, WhatsApp off). Every slice is its own branch and PR, test first, boundary review (the relay's outbound path, the outbox and the site routes are boundary paths), a regression plan where it adds a migration or changes relay behaviour, and no deploy without the owner's approval.

### S1b — the slow answer (C-4), only if S1's boundary review says it is a regression
A turn the companion answers after more than the reply window (900 s) is system-started to S1: on WhatsApp it would be refused. The relay already tracks every turn in flight for the "one moment, checking" notice (`interim.ts`, bounded by `capMs`). Add: a `send` to a chat with a turn in flight (an open interim notice) is an answer. Files: `relay/connector.ts` (the check in `performAction`, a read of `InterimNotices.hasOpen(chatId)`), `relay/interim.ts` (the read). Tests: a 20-minute turn on WhatsApp delivers; the same send with no turn in flight is refused. Size: small. Done when C-4 passes.

### S2 — the web room as an outbox transport (decision 3: the flight and plan-change lines reach the web room)
Today the outbox dispatcher sends through a Telegram `NotificationAdapter` only, and `resolveTripAudience` returns Telegram groups only. The web room is a binding whose chat id is `web_<hex>@r` (platform `web`); the relay's web transport already posts a companion row into a room through the runtime gateway (`relay/web/outbound.ts`, `client.ts`).
1. **Audience.** `resolveTripAudience` / `confirmAudience` return, per open binding, `{ channel: "telegram" | "web", bindingId, chatId }`, for a service only when `currentSystemSendPolicy().allows(service)` AND the service has a transport in this process (`transportsFor()`), counting a skipped one as `no_transport` (C-5). WhatsApp stays excluded by policy and by shape (the existing pins hold). The web room additionally needs the trip's `web_chat` switch on at send time (unreadable is off).
2. **Transport.** A `WebOutboxTransport` in the API process: posts one companion row to the room through the runtime gateway with the control-plane exchange key (the same road the pollers use), with a request id derived from the outbox row's dedupe key so a retried send stores once (the relay's web client already does this). Plain text only; the flight line and the plan-change line are already plain text; coordinates never (`location-scrub.ts` applies). Files: `trip-audience.ts`, `outbox-dispatcher.ts` (choose the transport by `channel`), a new `outbox-web-transport.ts`, the gateway route if the site has no internal post-as-companion route for a non-relay caller (check `server/trip-chat*.js`; if absent, a small internal route on the site behind `internal()`, closed body, tested like `flight-watch/observations`).
3. **Pollers.** The plan-change and flight pollers read telegram bindings only (`WHERE chat_id ~ '^-[0-9]{1,20}$'`); widen them to "trips with an audience on any allowed service" without changing their cursors. Their language, time zone and line rendering are per trip already.
4. **Dedupe across services.** One outbox row per binding already (`<dedupeKey>#<binding id>`): a trip with a Telegram group and a web room gets two rows, one each, and one failing does not block the other.
Tests: audience per policy matrix (C-5, C-6 with a stand-in service); a web-room row delivered once on retry; a Telegram failure does not stop the web row; WhatsApp still never. Boundary review: a member of room A cannot cause a row in room B (binding must belong to the row's trip, re-read at send time, as `confirmAudience` does). Size: medium. Done when C-5, C-6 and the flight line reaching a staging web room pass.

### S3 — scheduled messages on Telegram and the web chat (C-7)
**S3a — read it off staging first (no code).** *Read from Hermes's own source on 2026-12-10 (`~/.hermes/hermes-agent`, `cron/scheduler_delivery.py`, `tools/cronjob_tools.py`):* Hermes delivers a cron job's output to a relay-fronted platform through the gateway's live relay transport (`relay_fronted_platforms`, `_resolve_target_transport`: relay-fronted platforms have no standalone fallback, the gateway's ticker owns their delivery), and a job created in a chat defaults to `deliver: origin`, the chat it was made in. The relay carries every companion as platform `telegram` (`config.overlay.yaml.tpl`), WhatsApp aliases and web rooms included, so Hermes cannot tell the services apart: a cron job made in a WhatsApp chat delivers through the relay's `send` to the `wa_…` alias, which is exactly why the refusal had to live in the relay (S1). Path A is therefore the likely answer; it still has to be confirmed live, because spec 625's probe found such sends not served under the staging configuration. The live check, for the owner: in a test Telegram group and in a test web room, ask the companion for a message two minutes ahead; the relay log shows either the delivery or `relay.system_send_refused`. Spec 625 recorded that companion-started sends were not served for a relayed chat under the staging gateway configuration, for Telegram ids and WhatsApp ids alike. Before promising anything, on a staging companion: from a Telegram group and from a web room, ask the companion for a scheduled message two minutes ahead and see whether the Hermes cron job fires and whether its text arrives in that chat through the relay's `send` (which S1 then lets through for Telegram and web, and refuses for WhatsApp). Record the result in this spec. This is a hands-on check by the lead session with the owner's staging companion; it deploys nothing and sends only into a test chat.
**S3b — path A, if cron delivery to a relayed chat works.** The companion's SOUL and the `cronjob` skill gain the rules: a scheduled message set from a chat is delivered back to that chat (`deliver: origin`), the 09:00 destination-local rule stands, on WhatsApp the companion declines in words and points to Telegram or the site. Files: `profile-templates/familytrip-companion/templates/SOUL.md.tpl`, its tests (`test_template.py`). Verified live on staging for each service.
**S3c — path B, if it does not.** Scheduled messages move out of Hermes cron into the control plane: a small table `scheduled_messages` (trip, binding, text, send_at in UTC from the trip's zone, created_by, state), a companion-control tool to create, list and cancel (organizer and members, as the SOUL says), and a poller that enqueues the due rows as targeted outbox rows through S2's audience and transports (so the policy applies once, in one place, and WhatsApp can never be a binding target). The `-- rollback: compatible` migration is additive. This is a larger slice and gets its own spec before it is briefed; S2 is its foundation, which is why S2 comes first.
Decision for the owner when S3a reports: path A or B (A if it works; B otherwise).

### S4 — the owner sees it (C-8)
The relay counts refusals per service (`systemSendRefusals`, S1); persist them as one row per day and service (`relay_system_send_refusals(day, service, count)`, additive migration) written by the relay's existing heartbeat tick, and show them on the owner dashboard's health panel ("System sends: Telegram on, web on, WhatsApp off — refused today: n"), counts and closed words only. Files: a migration, `relay/server.ts`, `owner-live.ts` (health), `web/src/owner/LivePage.tsx`. Tests: the count survives a restart; the panel says "off" and the number; nothing but words and counts. Size: small to medium.

### S5 — the words and the record
- The companion's reply to a request for a scheduled message on WhatsApp (English and Hebrew, one fixed sentence shown to the owner before it ships, as the WhatsApp introduction was).
- Spec 625: close "not settled" (companion-started sends) with this spec's decision; add the line to its non-goals.
- `docs/agents-and-run-tooling.md` / the relay runbook: how to turn a service on (the profile entry plus its transport) and how to read `relay.system_sends` at start.
- CHANGELOG entry (sprint-scribe).

### Order and dependencies
S1 (PR #874) → S1b if needed → S2 → S3a (can run in parallel with S2: it needs no code) → S3b or S3c → S4 → S5. S4 and S5 are independent of S3 and can go any time after S1.

### Risks
- **A cron message and a chat message in the same minute on WhatsApp:** the reply window means a reminder sent within 15 minutes of anyone writing in a WhatsApp group is treated as an answer and delivered. That is the design's residual risk (the relay cannot tell a reminder from an answer by content). If the owner wants zero, the window becomes 0 for WhatsApp and every WhatsApp send must carry a relay-issued `reply_to`; say so and it is a one-line change plus a stricter C-3.
- **A service turned on with no transport** does nothing and is counted, so a profile typo is visible, not silent.
- **Process-global policy:** the API and the relay each read the profile at start; a profile edit needs a restart of both (said in the runbook, S5).
