// The registry of per-trip feature switches — the ONE place a switch is named.
//
// A feature is written behind a switch name declared here. An operator turns
// the switch on or off for one trip, for every trip, or for trips created from
// now on (control-plane/api/src/feature-switches.ts resolves it: trip, then
// every trip, then future trips, then OFF). docs/specs/sprint-9/567-feature-switches.md
// is the contract.
//
// CLOSED on purpose. A name that is not in this list is OFF everywhere and the
// operator command refuses to set it: a typo in a switch name must never read
// as "on", and a stored row must never be able to introduce a name the code
// does not know. To add a switch, add an entry here — nothing else registers one.
//
// Entry shape:
//   name           ^[a-z][a-z0-9_]{2,40}$  — also the database's CHECK
//   summary        one line: what turning it on does
//   surfaces       where the feature's code runs — 'relay', 'site', 'companion', 'control_plane'
//                  (the API process: the outbox dispatcher and the pollers that start beside it)
//   memberVisible  true only if a signed-in trip member may be told the switch
//                  is on (the site serves it to them). Default false: the NAME
//                  of an unreleased feature is itself something to withhold.
//
// A switch never widens visibility or permission: it may enable a code path,
// not change an allow-list, `normalizeVisibility`, or which auth middleware a
// route uses.
//
// CommonJS, like the other shared/ modules, so the trip site (`require`) and
// the control plane (`import`, via feature-switches.d.ts) read the same list.

const NAME_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;
const SURFACES = Object.freeze(['relay', 'site', 'companion', 'control_plane']);

const FEATURE_SWITCHES = Object.freeze([
  Object.freeze({
    name: 'delivery_probe',
    summary: 'Renders nothing. Exists so the switch path can be proved end to end on staging.',
    surfaces: Object.freeze(['site']),
    memberVisible: true,
  }),
  // `site_video_layout` is RETIRED (owner, 2026-11-21: the classic layout is gone, the video layout is the only one, so
  // there is nothing left to switch). Removed from this list with its off branch, as 567-feature-switches.md decision 3
  // says a finished switch is. A trip file or a stored setting that still names it is harmless: an unregistered name is
  // off, the site drops it at boot with a log line, and the operator command refuses to set it.
  Object.freeze({
    name: 'plan_change_marks',
    summary: 'Plan items carry recent_change; Updated/New badges and "Updated for everyone" on the site',
    surfaces: Object.freeze(['site']),
    memberVisible: true,
  }),
  // Video Release 1C (docs/specs/sprint-9/x-video-r1-group-line.md). memberVisible because the site's
  // organizer toggle reads features.plan_change_group_line, and #567 S2 serves only member-visible names.
  Object.freeze({
    name: 'plan_change_group_line',
    summary: 'Control plane posts one merged line to the trip group when the plan changes; organizer toggle on the site',
    surfaces: Object.freeze(['control_plane', 'site', 'companion']),
    memberVisible: true,
  }),
  // WhatsApp (docs/specs/sprint-9/625-whatsapp-via-relay.md). RECORDED EXCEPTION to "a switch never widens visibility or
  // permission": this switch gates NEW WAYS TO BIND A CHAT (one-time dashboard codes, adding the number to a group, a
  // traveller connecting from the group) and, in the spec's S5, a way to sign in. It enables code paths; it changes no
  // allow-list and no auth middleware, and every route behind it still checks the session and the membership. Decision 5
  // of the spec, agreed by the owner 2026-11-21; docs/specs/sprint-9/x-member-sign-in.md asks for the same exception.
  // Not member-visible: the name of an unreleased feature is itself withheld.
  Object.freeze({
    name: 'whatsapp',
    summary: 'The trip companion on WhatsApp through the relay: dashboard codes bind a private chat or a group, and the relay serves bound WhatsApp chats',
    surfaces: Object.freeze(['relay', 'control_plane']),
    memberVisible: false,
  }),
  // The trip's own logo (docs/specs/sprint-9/x-trip-logo.md). memberVisible because the site's organizer row reads
  // features.trip_logo, and #567 S2 serves only member-visible names. Display of a stored logo never depends on it.
  Object.freeze({
    name: 'trip_logo',
    summary: 'An organizer can set the trip\'s logo (website, companion, Claude/ChatGPT upload link); shown in the header, login page, favicon and installed-app icon',
    surfaces: Object.freeze(['site', 'companion']),
    memberVisible: true,
  }),
  // Trip photos and moments from the chats (docs/specs/sprint-9/x-trip-photos-and-moments.md). Part A (the site, the companion's
  // MCP and the trip connector) reads `trip_moments_capture`; Part B (the relay) reads both. memberVisible because the site's
  // organizer settings row reads features.<name>, and #567 S2 serves only member-visible names.
  Object.freeze({
    name: 'chat_photos_to_album',
    summary: 'Photos posted in the trip group are saved to the album, attributed to their sender (and on request, when automatic saving is off); organizer setting on the site',
    surfaces: Object.freeze(['relay', 'site', 'companion']),
    memberVisible: true,
  }),
  Object.freeze({
    name: 'trip_moments_capture',
    summary: 'Trip moments with several photos from the chat, the companion\'s moment tools, and members adding moments and photos through their own Claude or ChatGPT; organizer setting on the site',
    surfaces: Object.freeze(['relay', 'site', 'companion']),
    memberVisible: true,
  }),
  // The bot sets the trip group's Telegram photo from the trip logo (docs/specs/sprint-9/x-trip-group-photo.md). On request
  // only, and only after the bot's own rights in the bound group are checked. memberVisible because the site's offer after a
  // logo change reads features.trip_group_photo, and #567 S2 serves only member-visible names.
  Object.freeze({
    name: 'trip_group_photo',
    summary: 'An organizer can ask the bot to set the trip group\'s Telegram photo from the trip logo (website offer, companion, Claude/ChatGPT); the control plane checks the bot\'s rights first and reports the real result',
    surfaces: Object.freeze(['site', 'companion', 'control_plane']),
    memberVisible: true,
  }),
  // A photo library per user (docs/specs/sprint-9/699-user-photo-library.md). On: the trip's photos are copied to the owner's own
  // library by the control plane, and the site's own IMMICH_* path is off for the trip. The site reads it to know which road
  // runs; the control plane's poller reads it to know which trips to ask. Not memberVisible: no member is told, and the NAME of
  // an unreleased feature is itself withheld (the dashboard's trip setting is the control plane's own route, not the site's).
  Object.freeze({
    name: 'photo_library',
    summary: 'The trip\'s photos are copied by the control plane into the trip owner\'s own photo library (Immich), with each photo\'s story as its description; the trip site\'s own library key is not used',
    surfaces: Object.freeze(['site', 'control_plane']),
    memberVisible: false,
  }),
  // The trip's live group chat on the site (docs/specs/sprint-9/x-web-group-chat.md). On: the site shows the chat button and
  // serves /api/chat/*, the relay pulls the room's messages to the companion and delivers its answers, and the companion is
  // told about the room's cards. memberVisible because every member's browser reads features.web_chat to show the button.
  Object.freeze({
    name: 'web_chat',
    summary: 'A live group chat for every trip member on the website, through the relay to the trip companion, with plan cards, actions and files',
    surfaces: Object.freeze(['site', 'relay', 'companion', 'control_plane']),
    memberVisible: true,
  }),
  // The organizer's new trip page (docs/specs/sprint-9/x-dashboard-user-pages.md, S1; decision D9). It enables a LAYOUT only:
  // no route, role or visibility changes with it. The control plane reads it for `GET /v1/trips/:id` and tells the web app
  // through `ui.dashboardV2`, for an organizer-side viewer with dashboard access only. Not memberVisible: no member is told.
  Object.freeze({
    name: 'dashboard_v2',
    summary: 'The organizer dashboard\'s new trip page layout (x-dashboard-user-pages)',
    surfaces: Object.freeze(['control_plane']),
    memberVisible: false,
  }),
  // Flight status watch (docs/specs/sprint-9/x-flight-status-watch.md, video Release 2). On: the site watches each flight
  // inside its window and records what changed; the control plane posts one line per flight to the trip group when the
  // organizer's own setting allows it. memberVisible because the site's organizer section reads features.flight_status_watch,
  // and #567 S2 serves only member-visible names. With the switch off the site fetches on demand as before and serves no changes.
  Object.freeze({
    name: 'flight_status_watch',
    summary: 'The site watches each flight from 24 hours before departure (gate, terminal, baggage, times, cancelled / diverted), shows changes on Today and the Trip anchors, and the control plane posts one line per flight to the trip group; two organizer switches on the site',
    surfaces: Object.freeze(['site', 'control_plane']),
    memberVisible: true,
  }),
  // The chat dock's own dictation: a microphone in the message line (the browser's SpeechRecognition), its settings gear and panel,
  // the language tag and the dictation log (docs/specs/sprint-9/x-web-group-chat.md). OFF everywhere until an operator turns it
  // on: dictation was unreliable on phones (Chrome opened a silent second session; the iPhone installed app cannot do it), and
  // the owner chose the keyboard's own dictation instead (2026-12-05). Off, the dock draws none of it and never builds a
  // recognition object, so no microphone permission can be asked. memberVisible because every member's browser reads
  // features.web_chat_dictation, as it reads features.web_chat; this switch changes no route, role or visibility.
  Object.freeze({
    name: 'web_chat_dictation',
    summary: 'The trip chat\'s own dictation on the website: a microphone in the message line and a dictation settings gear (off: the keyboard\'s own dictation is used)',
    surfaces: Object.freeze(['site']),
    memberVisible: true,
  }),
  // A Telegram group member says who they are on the trip with one tap (docs/specs/sprint-9/x-telegram-identity-link.md). RECORDED
  // EXCEPTION to "a switch never widens visibility or permission", as `whatsapp` and `member_group_sign_in` are: this switch gates a NEW
  // WAY TO WRITE AN IDENTITY FACT (who a Telegram account is on a trip, in the control plane's person links and on the site's traveller
  // row). It changes no allow-list and no auth middleware, grants no sign-in (D9), and the site's `telegram-login` route is untouched.
  // OFF by default; switched on one staging trip first, then one real trip, never `--all`. Not member-visible: the name of an
  // unreleased feature is itself withheld.
  Object.freeze({
    name: 'telegram_identity_link',
    summary: 'A person in the trip\'s Telegram group is asked once, privately, who they are on the trip; one tap links their Telegram account to that traveller (photos and messages carry their name); an organizer can Release it',
    surfaces: Object.freeze(['relay', 'control_plane', 'site']),
    memberVisible: false,
  }),
  // A WhatsApp group member is recognised as a traveller and shows as in the chat, with when they were last seen
  // (docs/specs/sprint-9/x-whatsapp-identity-link.md, D4: two switches so the quiet part ships alone). RECORDED EXCEPTION to "a switch
  // never widens visibility or permission", as `whatsapp` and `telegram_identity_link` are: this switch gates a NEW WAY TO WRITE AN
  // IDENTITY FACT (who a WhatsApp sender IS on a trip: an organizer's confirmation in the control plane and on the site's photo-sender
  // record) and a new metadata-only record of who was seen in a group. It changes no allow-list and no auth middleware, grants no
  // sign-in (D6), and the site's `/api/photo-senders*` routes keep their organizer-session-only rule. OFF by default; staging trip
  // first, then one real trip the owner names, never `--all`. Not member-visible: the name of an unreleased feature is withheld.
  Object.freeze({
    name: 'whatsapp_identity_link',
    summary: 'Records who was seen in a trip\'s WhatsApp group (a time and a kind, never message text), shows "In the chat, last seen" on the People tile, and gives the organizer a one-pass "who is who" list that links each sender to a traveller; an organizer can Release a link',
    surfaces: Object.freeze(['relay', 'control_plane', 'site']),
    memberVisible: false,
  }),
  // The bot speaks in the group (spec D4): needs `whatsapp_identity_link` as well. One friendly reply-to-the-person prompt, with limits,
  // asking which traveller they are; the answer is a numbered reply from their own account. Same recorded exception as above.
  Object.freeze({
    name: 'whatsapp_identity_prompt',
    summary: 'With whatsapp_identity_link on: the bot asks a WhatsApp group member once, in the group and as a reply to their own message, which traveller they are; their own numbered reply links them (never silently)',
    surfaces: Object.freeze(['relay', 'control_plane']),
    memberVisible: false,
  }),
  // The trip chat's interactive map card (docs/specs/sprint-10/879-chat-interactive-map.md): a companion's map picture becomes a card
  // with the live map and one place's details at a time. OFF everywhere until an operator turns it on; off, the chat shows the picture
  // as before and the new code path is not entered. memberVisible because every member's browser reads features.chat_interactive_map,
  // as it reads features.web_chat; the places themselves reach the browser only through the member-authenticated chat routes, whatever
  // this switch says (the switch is for the card, not for the data's visibility). An unknown or non-`true` value is off.
  Object.freeze({
    name: 'chat_interactive_map',
    summary: 'The trip chat shows a companion\'s map as an interactive card: a live map and one place\'s details at a time (off: the picture alone, as before)',
    surfaces: Object.freeze(['site']),
    memberVisible: true,
  }),
  // One identity record for every message service (single-message-identity project, owner decisions 2026-12-16). The control plane's
  // `trip_identities` table answers "which sender is which traveller on this trip, and when were they last seen" for Telegram, WhatsApp and
  // the web chat. Built in steps: the name (PR 1), the resolver (PR 2), the SHADOW (PR 3: with the switch on, the old write sites also write the
  // new table and the old resolvers are also compared against the new one, the difference logged by kind; the old answer is the one used), the
  // backfill and the Telegram last seen (PR 4), the site's mirror (PR 5). THIS SWITCH ALONE STILL CHANGES NO ANSWER: what the bot, the photo saver
  // and the People tile say is decided by `single_identity_read` below. RECORDED EXCEPTION to "a switch never widens visibility or permission", as
  // `telegram_identity_link` and `whatsapp_identity_link` are: it gates a NEW WAY TO WRITE AN IDENTITY FACT (who a sender is on a trip); it
  // changes no allow-list and no auth middleware, grants no sign-in, and sends nothing to WhatsApp (owner rule 2026-12-09). OFF by default;
  // staging trip first, then one real trip the owner names, never `--all`. Not member-visible: the name of an unreleased feature is itself
  // withheld. An unknown or non-`true` value is off.
  Object.freeze({
    name: 'single_identity',
    summary: 'One identity record per sender across Telegram, WhatsApp and the web chat is kept alongside the older records and compared against them (what reads it is single_identity_read; off: nothing is written or read)',
    surfaces: Object.freeze(['relay', 'control_plane', 'site']),
    memberVisible: false,
  }),
  // The Telegram half of that record's last seen: with `single_identity` on, a Telegram message (private or group) is recorded as a
  // sighting, at most once every 10 minutes per sender, so the People tile can show a Telegram last seen for the first time. It is NEW
  // DATA COLLECTED ABOUT A PERSON (a time, never message text), so it has its own switch: a trip can have identity without it (owner
  // decision 1, 2026-12-16). Needs `single_identity` as well. The sighting is WRITTEN with this switch alone; the People tile SHOWS it only with
  // `single_identity_read` on as well. Same recorded exception and rollout as above.
  Object.freeze({
    name: 'single_identity_telegram_seen',
    summary: 'With single_identity on: a Telegram message in the trip\'s chats is recorded as a sighting (a time, never message text, at most every 10 minutes per sender) so the People tile shows a Telegram last seen',
    surfaces: Object.freeze(['relay', 'control_plane']),
    memberVisible: false,
  }),
  // The READ half of the identity record (single-message-identity PR 6a, owner's rollout step 4: flip reads per trip, dual-read first). Needs
  // `single_identity` as well (the table is only kept while that is on). With it OFF every consumer answers exactly as before and the dual-read
  // wrappers keep returning the old answer (the difference is logged). With it ON these consumers answer from `trip_identities` instead:
  // the photo saver's "who sent this photo" (a known sender is filed under their trip name, on every channel), the trip site's photo route
  // (a sender the control plane's mirror holds is credited as the mirror says, not by the site's own older Photo senders list), and the
  // People tile's one last seen per person (newest sign of life on Telegram, WhatsApp, the web chat, the site and photos). A read that fails
  // or cannot be told falls back to the OLD answer, never to a person. The bot's inbound line and the web chat's resolver are the next PR (6b)
  // and are NOT read through this switch yet. It changes no allow-list and no auth middleware, grants no sign-in, and sends nothing to
  // WhatsApp. Same recorded exception and rollout as above; OFF by default, one trip first, never `--all`. Not member-visible.
  Object.freeze({
    name: 'single_identity_read',
    summary: 'With single_identity on: the photo saver, the site\'s photo credit and the People tile answer "who is this sender" and "last seen" from the one identity record (off: the older answers, as before)',
    surfaces: Object.freeze(['relay', 'control_plane', 'site']),
    memberVisible: false,
  }),
  // Reply to a message in the trip chat (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S0, owner decision D-7, 2026-12-19):
  // a swipe or a reply button on a message starts a reply, the reply carries a short quote of the original, and tapping the quote jumps to
  // it. OFF everywhere until an operator turns it on. Off: the dock draws no reply button, swipe or quote, a POST that names a message to reply
  // to is refused (`reply_not_enabled`), and no row is served with a quote. memberVisible because every member's browser reads
  // features.web_chat_reply, as it reads features.web_chat; it gates no route's audience, a quote is served by the same read rule as the
  // message it quotes whatever this switch says. An unknown or non-`true` value is off.
  Object.freeze({
    name: 'web_chat_reply',
    summary: 'The trip chat lets a member reply to a message (a swipe or a reply button): the reply shows a short quote of the original and tapping it jumps there (off: no reply button, no quote)',
    surfaces: Object.freeze(['site']),
    memberVisible: true,
  }),
  // The backpacking style of the interview (docs/specs/sprint-10/x-interview-solo-and-backpacking.md). With it on, the interview asks
  // a travel-style question (Planned or Backpacking) right after the trip type, an optional daily budget for a Backpacking trip, and
  // the build hands the companion a block of backpacking rules. It enables code paths only: no allow-list, visibility rule or auth
  // middleware changes. OFF by default; a trip that never had it set interviews and builds exactly as before. Not member-visible:
  // the name of an unreleased feature is itself withheld.
  Object.freeze({
    name: 'backpacker_trips',
    summary: 'The interview asks a travel style (Planned or Backpacking) and an optional daily budget, and the companion gets the backpacking rules',
    surfaces: Object.freeze(['relay', 'control_plane']),
    memberVisible: false,
  }),
  // Private conversations inside the trip chat (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S1, owner decisions D-1 to
  // D-8, 2026-12-19): a member opens a conversation with some of the trip's people (and, later, the companion) and the messages in it are
  // read by those parties alone. OFF everywhere until an operator turns it on. Off or unknown: every private route answers 404, a send naming
  // a conversation answers 404, and no private row is served by any chat route, to anyone, its author included. memberVisible because every
  // member's browser reads features.web_chat_private, as it reads features.web_chat, to know whether the people row is a button. Surfaces `site`
  // and `relay` (S3): with it on, the site serves a private row to the relay (`/pending`, only a conversation that has the companion) and the relay
  // delivers it to the companion in a session of its own and posts the answer into its conversation; the relay reads it for every private row and
  // refuses (delivers to nobody) when it is off or unreadable. An unknown or non-`true` value is off.
  // RELEASE ORDER: the control plane (relay) first, then the trip's site, then this switch. A relay from before S3 reads no private row (the
  // site serves one under `sender`, not `author`), but only a relay that knows conversations answers one.
  Object.freeze({
    name: 'web_chat_private',
    summary: 'Members of the trip chat can open a private conversation with some of the trip\'s people: its messages are read by those parties only (off: no private route, no private row)',
    surfaces: Object.freeze(['site', 'relay']),
    memberVisible: true,
  }),
  // Delete a trip from the organizer dashboard (docs/specs/sprint-10/x-trip-delete.md, slice S1; owner decisions 2026-12-24 and
  // 2026-12-25). The trip's OWNER, from a full session (password or Google), can archive a trip or remove everything through the worker and
  // the teardown order, and any organizer can mark a trip cancelled or postponed. OFF everywhere until an operator turns it on: off or unknown,
  // every route behind it answers 404, owner included, and nothing here changes. It is never switched on with `--all` without the owner's word,
  // because it reaches every family's trip in use. Not member-visible: the name of an unreleased feature is itself withheld.
  Object.freeze({
    name: 'trip_delete',
    summary: 'The owner can archive a trip or remove everything from the dashboard, through the worker and the teardown order',
    surfaces: Object.freeze(['control_plane']),
    memberVisible: false,
  }),
  // The owner's memory of an archived trip (the same spec, slice S4/S6). With it off when a trip is archived, the archive is made and no memory
  // copy is written; one can be made later from the archive. The surface itself also refuses until MEMORY_MCP_ENABLED=1 is set, because it is an
  // account-level surface, not a trip's. OFF everywhere until an operator turns it on.
  Object.freeze({
    name: 'owner_memory',
    summary: 'Archiving this trip makes the owner\'s memory copy, readable through the owner memory API and the memory MCP',
    surfaces: Object.freeze(['control_plane']),
    memberVisible: false,
  }),
]);

// Fail loud at load: a malformed registry is a code bug, not a runtime state.
(function assertRegistryShape() {
  const seen = new Set();
  for (const entry of FEATURE_SWITCHES) {
    if (typeof entry.name !== 'string' || !NAME_PATTERN.test(entry.name)) {
      throw new Error(`shared/feature-switches.js: bad switch name ${JSON.stringify(entry.name)}`);
    }
    if (seen.has(entry.name)) throw new Error(`shared/feature-switches.js: duplicate switch ${entry.name}`);
    seen.add(entry.name);
    if (typeof entry.summary !== 'string' || !entry.summary.trim()) {
      throw new Error(`shared/feature-switches.js: ${entry.name} has no summary`);
    }
    if (!Array.isArray(entry.surfaces) || entry.surfaces.length === 0
        || !entry.surfaces.every((s) => SURFACES.includes(s))) {
      throw new Error(`shared/feature-switches.js: ${entry.name} has bad surfaces`);
    }
    if (typeof entry.memberVisible !== 'boolean') {
      throw new Error(`shared/feature-switches.js: ${entry.name} memberVisible must be a boolean`);
    }
  }
})();

/** The registry entry for `name`, or null for anything that is not a registered name. */
function findSwitch(name) {
  if (typeof name !== 'string') return null;
  return FEATURE_SWITCHES.find((entry) => entry.name === name) || null;
}

function isRegisteredSwitch(name) {
  return findSwitch(name) !== null;
}

module.exports = {
  NAME_PATTERN,
  SURFACES,
  FEATURE_SWITCHES,
  findSwitch,
  isRegisteredSwitch,
};
