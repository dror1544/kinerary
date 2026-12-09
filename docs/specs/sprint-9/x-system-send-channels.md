# Which message services may receive what the system starts — configurable (sprint 9, follow-up to 625 and x-flight-status-watch)

Status: DRAFT 2026-12-09, for the owner's confirmation of the three decisions below. Nothing here is built.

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

## Decisions for the owner

1. **Default for an unnamed service: off** (recommended; it is what makes "add another service" a deliberate act). The alternative, on, would send to a new service the day its transport lands.
2. **Reply window 15 minutes** (recommended). Shorter drops answers to slow turns; longer lets a scheduled message that lands soon after a chat message through on WhatsApp.
3. **Web room and the outbox lines.** Plan-change and flight lines go to Telegram groups only today. Should the web room also get them once the policy is on for it? (Recommended: yes for the flight line, because it is event news the family wants where they read, but it needs the web transport for outbox rows, a separate slice.)

## Open points

- **Can a cron job target a web room?** To be read off a staging companion before C-7 is promised (spec 625 did the same for WhatsApp in its S4).
- **Production WhatsApp stays a separate decision** (625: the unofficial client can be banned; a dedicated number is a later decision). This spec only guarantees the system does not start conversations there.
