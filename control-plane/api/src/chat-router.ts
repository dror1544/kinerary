/**
 * Trip Bot router — the deterministic layer.
 *
 * Sprint 5's goal is one shared Telegram bot serving every trip without a
 * per-trip bot. The load-bearing rule, stated in the sprint plan and again in
 * Hermes's own relay-connector contract, is that **the model and the message
 * never choose the trip**. Every routing decision in this module is derived
 * from the chat id the router read off its own authenticated Telegram
 * connection, plus rows this control plane wrote itself. Message text is used
 * for exactly one thing — recognising `/start <token>` — and that token is
 * then verified server-side against a single-use, expiring, owner-scoped
 * enrollment before it grants anything.
 *
 * Nothing here talks to Telegram or to an LLM. It decides; the caller acts.
 * That split is what lets the routing rules be tested without a bot token, a
 * network, or a running agent.
 *
 * What this module deliberately does NOT do yet: hand a conversational turn
 * to Hermes. Who owns the Telegram socket in the end — this router, or a
 * relay connector Hermes dials out to — is an open decision recorded in
 * docs/sprint5-trip-bot-router-design.md. The decisions below are the same
 * either way, which is why they are built first.
 */
import type pg from "pg";

/**
 * Anything that can run a query: the pool, or a client inside a transaction.
 * The organizer readers below take this so a caller already in a transaction
 * (`redeemGroupBindingToken`) asks on ITS connection - one connection held
 * while a second is awaited is how a small pool deadlocks itself.
 */
export type Queryable = Pick<pg.Pool, "query">;
import {
  askText,
  askTextAfterKnownDeclined,
  knownStopConfirmText,
  coerceLanguage,
  DEFAULT_LANGUAGE,
  lifecycleLabel,
  optionLabel,
  seededOpening,
  uiString,
  type Language,
  unsettledText,
} from "./intake-copy.js";
import { SECONDARY_ORGANIZER_ROLE, hasEarlierBuiltTrip, isSecondaryOrganizer, LIVE_INTAKE_SESSION_PREDICATE, secondaryOrganizerName, type OrganizerTrip } from "./organizer-trips.js";
import type { RosterChoice } from "./organizer-identity.js";
import {
  closeStaleSessionForChat,
  INTAKE_QUESTIONS,
  startSession,
  type IntakeQuestion,
  type SeededOpening,
  type SessionView,
} from "./interview.js";
import { peekEnrollmentTripId } from "./enrollment.js";
import { recordForeignLinkOpen, type ApproverNotice, type ForeignLinkResult } from "./organizer-link-approval.js";
import { chatPlatformOf, digestTelegramId, isPrivateChatId, type ChatPlatform, type TelegramName } from "./identity.js";
import { structuredLog } from "./redaction.js";
import { nativeSeededOpening } from "./native-names.js";
import type { StructuredModelRunner } from "./model-runner.js";

// ── Inbound text ─────────────────────────────────────────────────────────────

export type ParsedInbound =
  | {
      kind: "start";
      payload: string | null;
      /**
       * There WAS a payload and it could not be one of ours.
       *
       * Kept separate from `payload: null` because the two deserve opposite
       * answers: a bare `/start` is someone arriving without their link and is
       * owed a welcome, while a payload we never issued is a bad link and is
       * owed a refusal. Collapsing them answered `/start <anything>` with
       * "Welcome to Kinerary" — found live 2026-09-18 by pasting an invalid
       * token and being greeted.
       *
       * The malformed payload itself is deliberately NOT carried: nothing
       * reaches the token lookup that cannot be a token.
       */
      malformed?: true;
    }
  | {
      kind: "command";
      name: string;
      /**
       * The command's trailing text, trimmed; null when there was none.
       *
       * Captured but discarded until `/switch` needed it. It is ORDINARY
       * MESSAGE TEXT and carries no authority whatsoever — every consumer
       * checks it against a set derived server-side from the sender's verified
       * identity. See organizer-trips.ts's header.
       */
      argument: string | null;
    }
  | { kind: "text"; text: string };

// Telegram addresses a command to a specific bot in group chats by appending
// @botusername. This only needs to strip that suffix, not validate it.
const COMMAND_PATTERN = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,32})?(?:\s+([\s\S]*))?$/;

// Telegram's deep-link payload alphabet is A-Z a-z 0-9 _ - and at most 64
// characters. An enrollment token is base64url of 32 random bytes (43 chars),
// so it fits with room to spare. Anything outside this shape is not a token
// this system ever issued, so it is rejected before it reaches a database
// lookup rather than after.
const START_PAYLOAD_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// A Telegram group/supergroup chat id is negative; a private 1:1 chat id is a
// positive integer. interview.ts records a chat binding only for the private
// shape, so this must be checked BEFORE the enrollment is consumed — see
// startFromDeepLink. The predicate itself lives in identity.ts.

/**
 * Classifies one inbound message body. Returns a `start` with a null payload
 * for a bare `/start` — that is a real case (the user tapped the bot's Start
 * button instead of following a deep link) and it needs a different reply
 * from a malformed payload, not the same one.
 */
export function parseInbound(raw: string): ParsedInbound {
  const trimmed = raw.trim();
  const match = COMMAND_PATTERN.exec(trimmed);
  if (!match) return { kind: "text", text: trimmed };

  const name = (match[1] ?? "").toLowerCase();
  const rest = match[2];
  if (name !== "start") {
    const argument = (rest ?? "").trim();
    return { kind: "command", name, argument: argument || null };
  }

  const payload = (rest ?? "").trim();
  if (!payload) return { kind: "start", payload: null };
  // A payload that cannot be a token we issued is not passed down — that keeps
  // arbitrary text out of the lookup path — but it IS reported as malformed
  // rather than as absent, so the caller can refuse the link instead of
  // welcoming whoever sent it. See `malformed` above.
  if (!START_PAYLOAD_PATTERN.test(payload)) return { kind: "start", payload: null, malformed: true };
  return { kind: "start", payload };
}

// ── Routing ──────────────────────────────────────────────────────────────────

export type ChatRoute =
  | { kind: "interview"; sessionId: string; tripId: string }
  | {
      kind: "companion";
      tripId: string;
      /**
       * NULL when the chat is bound to a trip whose companion has not been
       * installed (migration 0043). Routing and the assistant behind it are
       * separate components, separately retryable — see A4 in
       * docs/onboarding-to-active-plan.md. Callers must handle the gap
       * rather than assume a profile, which is why this is nullable here
       * instead of being defaulted to "" somewhere quieter.
       */
      hermesProfile: string | null;
      /**
       * The assistant's wake-words (migration 0030), both languages. Carried
       * on the route because the group relevance gate needs them on exactly
       * the same lookup that decided the trip — a second query keyed by
       * something else would be a second chance to disagree about which trip
       * this chat is.
       */
      assistantNames: string[];
      /**
       * Which platform the chat is on, from the BINDING ROW found by the chat id (AC-5): nothing passes a platform in.
       * A row whose platform is not one of the two known values, or disagrees with the shape of its chat id, is not
       * routed at all (it resolves `unbound`): the fail-safe direction. `web` is the trip's own chat room
       * (`web_<hex>@r`): a group-like chat routed to the trip's companion exactly as a group is, and never a DM.
       */
      platform: ChatPlatform;
    }
  | { kind: "unbound" };

/**
 * Resolves an inbound chat to exactly one destination, from the chat id alone.
 *
 * Precedence — a LIVE interview outranks a companion binding. This ordering is
 * a requirement, not a tie-break: an organizer whose chat is already bound to
 * their first trip must be able to start a second one from that same DM
 * ("re-enter interview mode for a new trip"), and the opposite precedence
 * would make that impossible — every message would be swallowed by the
 * companion and the new interview could never take a turn. A session stops
 * outranking the binding the moment it is confirmed, so the companion resumes
 * on its own with no extra bookkeeping.
 *
 * `unbound` is the fail-closed default. A chat matching neither row gets no
 * trip context at all, and the caller must accept nothing from it except a
 * verified `/start` token.
 */
/**
 * Moves a chat's routing state from one chat id to another.
 *
 * Telegram changes a chat's id when a group becomes a supergroup, and it does
 * that on its own — when the group grows, or gains a feature nobody thought of
 * as a migration. Every routing key we hold is the chat id, so without this the
 * companion answers "I don't have a trip for this chat" in a room it was
 * working in a minute earlier, and nothing in the conversation explains why.
 *
 * Telegram announces the change twice — `migrate_to_chat_id` on a message in
 * the old chat, `migrate_from_chat_id` on one in the new chat. Handling either
 * is sufficient; handling both is why this is idempotent.
 *
 * Returns whether anything moved. `false` covers "nothing was bound here" and
 * the refusal below, which the caller treats identically: there is nothing to
 * tell the organizer either way.
 */
/**
 * The facts a companion introduces itself with, kept on the trip by
 * provisioning (migration 0044) so a group join days later can still compose
 * one. Null when the trip predates the column or was never provisioned.
 *
 * Never served to a client. It carries the shared site login, and
 * `sanitizeConfig`'s blanket rule is that no raw trip value reaches a
 * response — this is read by the router, for a message the router sends.
 */
export async function companionIntroFacts(
  db: pg.Pool,
  tripId: string,
): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query<{ companion_intro: Record<string, unknown> | null }>(
    "SELECT companion_intro FROM control_plane.trips WHERE id = $1",
    [tripId],
  );
  return rows[0]?.companion_intro ?? null;
}

/**
 * `companion_intro.login_usernames`, validated the way a group message needs
 * it — one real {name, username} pair per entry, or null.
 *
 * Split out because `companionIntroFacts` is read at four call sites in
 * dispatch.ts and this parsing was done at none of them: every real group
 * message (a bot joining directly, or a `/group` token redeemed) fell back to
 * "log in with your name and the password", the exact confusion migration
 * 0051's per-username login lines exist to prevent — even though the data was
 * sitting right there in the same JSON column. Reported live, 2026-09-14.
 */
export function companionIntroLoginUsernames(
  facts: Record<string, unknown> | null | undefined,
): { name: string; username: string }[] | null {
  const value = facts?.login_usernames;
  if (!Array.isArray(value)) return null;
  const people = value.flatMap((entry) => {
    const name = (entry as { name?: unknown })?.name;
    const username = (entry as { username?: unknown })?.username;
    return typeof name === "string" && typeof username === "string" && name && username
      ? [{ name, username }]
      : [];
  });
  return people.length > 0 ? people : null;
}

/**
 * Who this Telegram sender is ON THIS TRIP, when we know.
 *
 * The chat binding says which companion serves a chat; this says whose voice
 * just arrived in it. Written at provisioning for the organizer (migration
 * 0051) from the two facts that were already in hand there — the interview's
 * chat id, and the participant `_resolve_organizers` matched their answer to.
 *
 * Null for everyone else, which is most people: a family group is full of
 * senders nobody has ever bound. The caller must degrade to the Telegram
 * display name rather than guessing, because that name is set by the sender
 * and is not identity.
 *
 * AN UNLINK OVERRIDES THE ORGANIZER ROLE (boundary review R1, 2026-10-21). The
 * person link is written at provisioning from whichever Telegram account ran
 * the interview - a forwardee, if the interview link was forwarded - and nothing
 * but the Telegram link knows that account was later shut out. So an
 * 'organizer' row is read as 'participant' when this sender's Telegram account
 * has a REVOKED link to this trip and no live one. The row is demoted when the
 * link is revoked (telegram-mini-app.ts, and the membership-end trigger), but a
 * re-provision upserts the role back to 'organizer'; deciding it here as well
 * means the order of events cannot matter. A live link (a relink from the
 * dashboard) lifts the override. The person's name is untouched.
 */
export async function resolveTripPerson(
  db: Queryable,
  tripId: string,
  telegramUserId: string,
): Promise<{ username: string; displayName: string | null; role: string; unlinked?: true } | null> {
  if (!tripId || !telegramUserId) return null;
  // A WhatsApp sender's role is DERIVED from the account's membership (resolveWhatsAppPerson, chat-binding-codes.ts) and
  // never read from the stored column: this Telegram lookup must not answer for one.
  if (telegramUserId.startsWith("wa_")) return null;
  const digest = isPrivateChatId(telegramUserId) ? digestTelegramId(telegramUserId) : null;
  const { rows } = await db.query<{
    participant_username: string;
    display_name: string | null;
    role: string;
    unlinked: boolean;
  }>(
    `SELECT p.participant_username, p.display_name,
            CASE WHEN p.role = 'organizer' AND $3::text IS NOT NULL
                      AND EXISTS (SELECT 1 FROM control_plane.telegram_organizer_trip_links r
                                   WHERE r.trip_id = p.trip_id AND r.telegram_subject_digest = $3 AND r.revoked_at IS NOT NULL)
                      AND NOT EXISTS (SELECT 1 FROM control_plane.telegram_organizer_trip_links l
                                       WHERE l.trip_id = p.trip_id AND l.telegram_subject_digest = $3 AND l.revoked_at IS NULL)
                 THEN 'participant' ELSE p.role END AS role,
            -- The link no longer stands: an unlink or the end of a membership demoted it (it carries the marker), or the override above
            -- read it as demoted. Read through to_jsonb so a database from before the marker column (20261023120000) still answers.
            -- Only a row that is STILL demoted: a re-provision upsert sets the role back to 'organizer' and leaves the marker, so a marker on an
            -- organizer row is stale (migration 20261023120000) and says nothing about it.
            ((p.role = 'participant' AND to_jsonb(p) ->> 'demoted_from_role' IS NOT NULL)
             OR (p.role = 'organizer' AND $3::text IS NOT NULL
                 AND EXISTS (SELECT 1 FROM control_plane.telegram_organizer_trip_links r
                              WHERE r.trip_id = p.trip_id AND r.telegram_subject_digest = $3 AND r.revoked_at IS NOT NULL)
                 AND NOT EXISTS (SELECT 1 FROM control_plane.telegram_organizer_trip_links l
                                  WHERE l.trip_id = p.trip_id AND l.telegram_subject_digest = $3 AND l.revoked_at IS NULL))) AS unlinked
       FROM control_plane.trip_person_links p
      WHERE p.trip_id = $1 AND p.telegram_user_id = $2
      LIMIT 1`,
    [tripId, telegramUserId, digest],
  );
  const row = rows[0];
  // A SECONDARY ORGANIZER (#523) organizes this trip by the main organizer's own act, recorded in its own table
  // (organizer-trips.ts). It has its OWN role value, `secondary_organizer`, NOT 'organizer': every reader that decides
  // something about people, groups or links asks for the main organizer by name (`isMainTripOrganizer`), and a role that read
  // 'organizer' for both would let the companion (which calls the people routes with the agent key) do for a secondary
  // organizer what only the main organizer may. It outranks a 'participant' row for the same Telegram account (a family member
  // who is then made an organizer) and never a person link that says 'organizer'. It is the only fact there is for one who is
  // on no participant row at all (empty username: the site's participant name is not theirs to claim, and no caller uses it as
  // a key). Never reads a message.
  if (row?.role !== "organizer") {
    const secondary = await secondaryOrganizerName(db, tripId, telegramUserId);
    if (secondary) {
      return {
        username: row?.participant_username ?? "",
        displayName: row?.display_name ?? secondary.displayName,
        role: SECONDARY_ORGANIZER_ROLE,
        ...(row?.unlinked ? { unlinked: true as const } : {}),
      };
    }
  }
  return row
    ? { username: row.participant_username, displayName: row.display_name, role: row.role, ...(row.unlinked ? { unlinked: true as const } : {}) }
    : null;
}

export async function migrateChatBinding(
  db: pg.Pool,
  fromChatId: string,
  toChatId: string,
): Promise<boolean> {
  if (!fromChatId || !toChatId || fromChatId === toChatId) return false;

  const client = await db.connect();
  try {
    await client.query("BEGIN");

    // Fail closed on a destination that is already routed. A replayed update,
    // or an id that belongs to another trip, would otherwise let this repoint a
    // live group at a different family's trip — the one outcome worse than the
    // stale binding this function exists to repair.
    const taken = await client.query(
      `SELECT 1 FROM control_plane.telegram_chat_bindings
        WHERE chat_id = $1 AND closed_at IS NULL
        UNION ALL
       SELECT 1 FROM control_plane.intake_sessions
        WHERE telegram_chat_id = $1 AND state <> 'confirmed'`,
      [toChatId],
    );
    if (taken.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }

    const bindings = await client.query(
      `UPDATE control_plane.telegram_chat_bindings
          SET chat_id = $2
        WHERE chat_id = $1 AND closed_at IS NULL`,
      [fromChatId, toChatId],
    );
    // Sessions are moved defensively, not because it is known to happen: an
    // interview is held in a DM, and a DM never becomes a supergroup. It costs
    // one statement to be right if that ever stops being true, and leaving a
    // second chat-id-keyed table behind is how the next stale-routing bug gets
    // written.
    const sessions = await client.query(
      `UPDATE control_plane.intake_sessions
          SET telegram_chat_id = $2
        WHERE telegram_chat_id = $1 AND state <> 'confirmed'`,
      [fromChatId, toChatId],
    );

    await client.query("COMMIT");
    return (bindings.rowCount ?? 0) + (sessions.rowCount ?? 0) > 0;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function resolveChatRoute(db: pg.Pool, chatId: string): Promise<ChatRoute> {
  const live = await db.query<{ id: string; trip_id: string }>(
    // `expired_at IS NULL` (migration 0049), and without it the expiry feature
    // contradicts itself: a closed session still answered here, so it still
    // counted as "already in an interview", so the fresh link the closing
    // message tells the organizer to get would be REFUSED with
    // `already_in_interview` — leaving them permanently locked out of the trip
    // they were half way through setting up. Caught by a test that expected
    // `started` and got `already_in_interview`.
    //
    // "Live" already meant "not confirmed"; it now also means "not closed for
    // idleness", which is the same idea and always should have been.
    `SELECT id, trip_id
     FROM control_plane.intake_sessions
     WHERE ${LIVE_INTAKE_SESSION_PREDICATE}`,
    [chatId],
  );
  const [session] = live.rows;
  if (session) return { kind: "interview", sessionId: session.id, tripId: session.trip_id };

  // Only an OPEN binding routes. Migration 0029 keeps closed ones as history,
  // and a closed binding that still resolved would be worse than having no
  // lifecycle at all — it would route a group to the trip it was deliberately
  // detached from, which on a shared bot is someone else's trip.
  const bound = await db.query<{
    trip_id: string;
    hermes_profile: string | null;
    assistant_names: string[] | null;
    platform: string;
  }>(
    // The platform is read in a form that does not fail on a database that does not have the column yet (new code on the
    // old schema, AC-5): absent reads as 'telegram'. No Telegram path selects a new column by name.
    `SELECT b.trip_id, b.hermes_profile, t.assistant_names,
            COALESCE(to_jsonb(b)->>'platform', 'telegram') AS platform
     FROM control_plane.telegram_chat_bindings b
     JOIN control_plane.trips t ON t.id = b.trip_id
     WHERE b.chat_id = $1 AND b.closed_at IS NULL`,
    [chatId],
  );
  const [binding] = bound.rows;
  if (binding) {
    // Unknown platform value, or one that disagrees with the chat id's own shape: never routed. A platform this code was not
    // written for (a release older than the one that added it reads exactly this way) is `unbound`, never a Telegram fallback.
    const platform = binding.platform;
    // (A Telegram row's id keeps whatever shape it always had; only a WhatsApp- or web-shaped id on a Telegram row, or the reverse, disagrees.)
    if (platform !== "telegram" && platform !== "whatsapp" && platform !== "web") return { kind: "unbound" };
    const idPlatform = chatPlatformOf(chatId);
    if ((idPlatform === "whatsapp") !== (platform === "whatsapp")) return { kind: "unbound" };
    if ((idPlatform === "web") !== (platform === "web")) return { kind: "unbound" };
    return {
      kind: "companion",
      platform,
      tripId: binding.trip_id,
      hermesProfile: binding.hermes_profile,
      // NULL and empty mean the same thing to the gate: no names, fall back to
      // @mention and reply. Neither means "answer everything".
      assistantNames: binding.assistant_names ?? [],
    };
  }

  return { kind: "unbound" };
}

// ── The proactive level (/proactive) ─────────────────────────────────────────

/**
 * How much a group wants the assistant to take part (owner's decision,
 * 2026-10-16) - a PREFERENCE per group binding, not a privacy switch:
 *
 *   1 only when called: its name, an @mention, a reply to one of its messages;
 *   2 follows the conversation: 1, plus the one-shot "?" window (0053) and the
 *     conversation window (0053+1); no judge - the behaviour before the judge;
 *   3 joins in: 2, plus the group judge asking whether a message is for it.
 *     The default.
 *
 * The gates are `AND b.proactive_level >= N` inside the statements that already
 * read the binding, so a level costs no extra query; only the judge, which is a
 * model call anyway, reads the level on its own (`groupProactiveLevel`).
 */
export const PROACTIVE_ONLY_WHEN_CALLED = 1;
export const PROACTIVE_FOLLOWS_CONVERSATION = 2;
export const PROACTIVE_JOINS_IN = 3;
export const DEFAULT_PROACTIVE_LEVEL = PROACTIVE_JOINS_IN;
export type ProactiveLevel = 1 | 2 | 3;

// ── Companion reply capture ──────────────────────────────────────────────────

/**
 * How long a companion send's "I expect a reply" signal stays open. Long
 * enough that a family reads a question and one of them answers without
 * racing a deadline; short enough that ordinary group chatter minutes later
 * is never mistaken for the answer.
 */
export const EXPECTS_REPLY_WINDOW_SECONDS = 150;

/**
 * Opens or clears the one-shot "the assistant's last message in this chat
 * expects a reply" window on its open companion binding.
 *
 * Called on every companion-route send: `expects: false` clears whatever a
 * PREVIOUS send opened, so a non-question message from the agent cancels a
 * pending capture rather than leaving it to expire on its own. A no-op for
 * any chat_id with no open binding — a DM has none, and neither does a
 * closed group.
 */
export async function setCompanionExpectsReply(
  db: pg.Pool,
  chatId: string,
  expects: boolean,
  ttlSeconds: number = EXPECTS_REPLY_WINDOW_SECONDS,
): Promise<void> {
  await db.query(
    `UPDATE control_plane.telegram_chat_bindings
        SET awaiting_reply_since = CASE WHEN $2 THEN now() ELSE NULL END,
            awaiting_reply_floor_seconds = CASE WHEN $2 THEN $3::integer ELSE NULL END
      WHERE chat_id = $1 AND closed_at IS NULL`,
    [chatId, expects, ttlSeconds],
  );
}

/**
 * Claims this chat's open reply-capture window, if one is open, unexpired,
 * and the trip hasn't opted out — and clears it in the same statement
 * either way it resolves. Meant to be called exactly once per inbound
 * message, unconditionally, for every companion-route event: the first
 * message after a question consumes the window regardless of its own
 * content, so a second message minutes later — even inside the TTL — finds
 * nothing left to claim. That is what makes this "the very next message,
 * whoever sends it, one shot".
 *
 * Atomic UPDATE ... RETURNING, same shape as interview.ts's claimFloor():
 * whether this returns true IS the row transitioning, so two concurrent
 * reads of the same chat cannot both report a capture.
 */
export async function consumeExpectsReplyWindow(db: pg.Pool, chatId: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE control_plane.telegram_chat_bindings b
        SET awaiting_reply_since = NULL,
            awaiting_reply_floor_seconds = NULL
       FROM control_plane.trips t
      WHERE b.chat_id = $1
        AND b.closed_at IS NULL
        AND b.trip_id = t.id
        AND b.awaiting_reply_since IS NOT NULL
        AND t.companion_reply_capture_enabled
        AND b.proactive_level >= ${PROACTIVE_FOLLOWS_CONVERSATION}
        AND b.awaiting_reply_since >= now() - make_interval(secs => COALESCE(b.awaiting_reply_floor_seconds, $2))`,
    [chatId, EXPECTS_REPLY_WINDOW_SECONDS],
  );
  return (result.rowCount ?? 0) > 0;
}

// ── Companion conversation window (the members it is talking with) ───────────

/**
 * How long, after the companion last spoke in a group, the members it is in
 * conversation with can keep talking to it without naming it (owner's
 * decision, 2026-10-16). A constant, like `EXPECTS_REPLY_WINDOW_SECONDS`:
 * there is no environment knob for the sibling window, so there is none here.
 * The length is applied at WRITE time (`conversation_until`), so the read
 * carries no length of its own.
 */
export const CONVERSATION_WINDOW_SECONDS = 300;

/**
 * The most members one chat's conversation holds; past it the member who has
 * been in longest without a message is dropped. A family trip group is a
 * handful of people, rarely more than a dozen; 20 clears every real one with
 * room, while a 200-member group cannot grow a row's array without bound, nor
 * let a whole channel talk to the assistant unnamed.
 */
export const CONVERSATION_MAX_MEMBERS = 20;

/**
 * Records that a message from `userId` was just forwarded to the companion in
 * this group: they JOIN the chat's conversation (nobody is displaced) and the
 * one shared deadline is opened or extended to `ttlSeconds` from now. That is
 * what makes a message sent while the companion is still working count — the
 * window opens on the forward, not on the companion's answer.
 *
 * An expired window is dead whatever ids it still lists: a forward after expiry
 * starts a FRESH set holding only this member. While open, the member moves to
 * the end of the (oldest-first) set, and the set is capped at
 * `CONVERSATION_MAX_MEMBERS`, oldest dropped. The deadline only ever moves
 * LATER (`GREATEST`), so a second message sent while a long turn is running
 * cannot shorten what the companion's own send already pushed out.
 *
 * Writes nothing when the trip has opted out of reply capture
 * (`companion_reply_capture_enabled`, migration 0053): that switch is the
 * trip's "do not let unaddressed messages in" setting and covers this window
 * too. Filters on `closed_at IS NULL` like every column on this table.
 * Atomic single UPDATE; a chat with no open binding is a no-op.
 */
export async function openCompanionConversation(
  db: pg.Pool,
  chatId: string,
  userId: string,
  ttlSeconds: number = CONVERSATION_WINDOW_SECONDS,
  maxMembers: number = CONVERSATION_MAX_MEMBERS,
): Promise<void> {
  await db.query(
    `UPDATE control_plane.telegram_chat_bindings b
        SET conversation_user_ids = (
              SELECT v[GREATEST(1, cardinality(v) - $4::integer + 1):cardinality(v)]
                FROM (SELECT array_remove(
                               CASE WHEN b.conversation_until > now()
                                    THEN COALESCE(b.conversation_user_ids, ARRAY[]::text[])
                                    ELSE ARRAY[]::text[] END,
                               $2::text) || $2::text AS v) s
            ),
            conversation_until = CASE
              WHEN b.conversation_until > now()
                THEN GREATEST(b.conversation_until, now() + make_interval(secs => $3::integer))
              ELSE now() + make_interval(secs => $3::integer)
            END
       FROM control_plane.trips t
      WHERE b.chat_id = $1
        AND b.closed_at IS NULL
        AND b.trip_id = t.id
        AND t.companion_reply_capture_enabled
        AND b.proactive_level >= ${PROACTIVE_FOLLOWS_CONVERSATION}`,
    [chatId, userId, ttlSeconds, maxMembers],
  );
}

/**
 * The companion's send reached Telegram: push the shared deadline to
 * `ttlSeconds` from now — but only for a conversation that is STILL OPEN at the
 * moment of the send. A proactive message long after the last exchange (a daily
 * post, a reminder) would otherwise resurrect stale members and let them speak
 * to the assistant unnamed for another five minutes. Keeps the members; a chat
 * with no conversation, or no open binding, is a no-op.
 *
 * Independent of `setCompanionExpectsReply`: a non-question send clears the
 * one-shot "?" window and must not touch this one.
 */
export async function renewCompanionConversation(
  db: pg.Pool,
  chatId: string,
  ttlSeconds: number = CONVERSATION_WINDOW_SECONDS,
): Promise<void> {
  await db.query(
    `UPDATE control_plane.telegram_chat_bindings
        SET conversation_until = now() + make_interval(secs => $2::integer)
      WHERE chat_id = $1
        AND closed_at IS NULL
        AND cardinality(conversation_user_ids) > 0
        AND conversation_until > now()`,
    [chatId, ttlSeconds],
  );
}

/**
 * Is `userId` one of the members the companion is in conversation with here,
 * with the window still open and the trip not opted out? A pure read — it does
 * not consume anything; the hit's own forward renews the window
 * (`openCompanionConversation`). An expired window reads as empty whatever ids
 * it still lists. `userId` is the Telegram sender id the dispatcher took from
 * the update, never from message text.
 */
export async function inCompanionConversation(
  db: pg.Pool,
  chatId: string,
  userId: string,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1
       FROM control_plane.telegram_chat_bindings b
       JOIN control_plane.trips t ON t.id = b.trip_id
      WHERE b.chat_id = $1
        AND b.closed_at IS NULL
        AND t.companion_reply_capture_enabled
        AND b.proactive_level >= ${PROACTIVE_FOLLOWS_CONVERSATION}
        AND b.conversation_until > now()
        AND $2::text = ANY(b.conversation_user_ids)
      LIMIT 1`,
    [chatId, userId],
  );
  return (result.rowCount ?? 0) > 0;
}

// ── /proactive: reading and setting the level ───────────────────────────────

/**
 * The level the relay ACTS on in this chat: 1, 2 or 3, or null when the chat has
 * no open binding. A trip that opted out of reply capture
 * (`companion_reply_capture_enabled`, 0053) reads as level 1: that switch already
 * turns off both windows, and the judge is the third way an unaddressed message
 * gets in, so a trip that said "do not let unaddressed messages in" is
 * "only when called" whatever level was set on its group. THROWS on a failed read
 * (a relay running ahead of its migration); the caller treats that as "no judge".
 */
export async function groupProactiveLevel(db: pg.Pool, chatId: string): Promise<ProactiveLevel | null> {
  const result = await db.query<{ level: number }>(
    `SELECT CASE WHEN t.companion_reply_capture_enabled THEN b.proactive_level ELSE 1 END AS level
       FROM control_plane.telegram_chat_bindings b
       JOIN control_plane.trips t ON t.id = b.trip_id
      WHERE b.chat_id = $1 AND b.closed_at IS NULL
      LIMIT 1`,
    [chatId],
  );
  const level = result.rows[0]?.level;
  return level === 1 || level === 2 || level === 3 ? level : null;
}

/** The level the organizer SET on this chat's binding, for `/proactive` to show; null without an open binding. */
export async function groupProactiveLevelSetting(db: pg.Pool, chatId: string): Promise<ProactiveLevel | null> {
  const result = await db.query<{ level: number }>(
    `SELECT proactive_level AS level FROM control_plane.telegram_chat_bindings
      WHERE chat_id = $1 AND closed_at IS NULL LIMIT 1`,
    [chatId],
  );
  const level = result.rows[0]?.level;
  return level === 1 || level === 2 || level === 3 ? level : null;
}

/**
 * Sets the group's level. Returns the level it had before (so the caller can say
 * whether this was a raise or a lowering), or null when nothing changed.
 *
 * Keyed by chat AND by `tripId`: the trip the caller authorised the organizer
 * against. The organizer check and this write are separate statements, and a chat
 * can be re-bound to another trip between them (a different organizer redeeming a
 * group token); keyed by chat alone, the first trip's organizer would then set the
 * second trip's level. With the trip in the WHERE the write simply finds no row.
 * One statement: the old value is read from the same row version it replaces.
 */
export async function setGroupProactiveLevel(
  db: pg.Pool,
  chatId: string,
  level: ProactiveLevel,
  tripId: string,
): Promise<ProactiveLevel | null> {
  const result = await db.query<{ previous: number }>(
    `UPDATE control_plane.telegram_chat_bindings b
        SET proactive_level = $2
       FROM (SELECT id, proactive_level AS previous
               FROM control_plane.telegram_chat_bindings
              WHERE chat_id = $1 AND trip_id = $3 AND closed_at IS NULL
              FOR UPDATE) old
      WHERE b.id = old.id
      RETURNING old.previous AS previous`,
    [chatId, level, tripId],
  );
  const previous = result.rows[0]?.previous;
  return previous === 1 || previous === 2 || previous === 3 ? previous : null;
}

/**
 * Is this Telegram sender the MAIN organizer of this trip?
 *
 * Two proofs, either enough, both server-side facts and neither read from the
 * message: the trip's own person link says so (0051, written at provisioning),
 * or the sender's verified Telegram identity is linked, FOR THIS TRIP
 * (telegram_organizer_trip_links; a trip the organizer unlinked does not count),
 * to a user holding an active OWNER membership on it. Unknown, an anonymous group admin
 * and a failed lookup are all "no" - a command that changes how the whole room
 * is involved is not offered to a stranger.
 *
 * Deliberately restrictive: only an ACTIVE membership with role 'owner' counts
 * (an 'organizer'-role membership, a revoked or invited owner, a plain member are
 * all "no"), and a person link must say 'organizer'. A failed lookup is "no".
 */
export async function isMainTripOrganizer(db: Queryable, tripId: string, telegramUserId: string): Promise<boolean> {
  if (!tripId || !telegramUserId) return false;
  if ((await resolveTripPerson(db, tripId, telegramUserId))?.role === "organizer") return true;
  if (!isPrivateChatId(telegramUserId)) return false;
  const result = await db.query(
    `SELECT 1
       FROM control_plane.telegram_organizer_trip_links l
       JOIN control_plane.trip_memberships m ON m.user_id = l.user_id AND m.trip_id = l.trip_id
      WHERE l.telegram_subject_digest = $2 AND l.revoked_at IS NULL
        AND m.trip_id = $1 AND m.role = 'owner' AND m.status = 'active'
      LIMIT 1`,
    [tripId, digestTelegramId(telegramUserId)],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Is this sender an organizer of the trip at ANY level: the main organizer (`isMainTripOrganizer`) or a secondary organizer
 * (#523), added by the main organizer to organize THIS trip only?
 *
 * WHICH ONE EACH CALLER ASKS (decided in #523 after the boundary review; every caller of either function, by file):
 *   any organizer   `/proactive` (relay/dispatch.ts) - how talkative the assistant is in the family group. It changes no person,
 *                   group or link, which is what a secondary organizer is there to do;
 *                   `/name <new>` (relay/dispatch.ts) - what the assistant answers to. Same line as `/proactive`: it changes no person,
 *                   group or link (2026-12-01; the dashboard's Companion panel is the everyday way to rename).
 *   main only       `/group` (relay/dispatch.ts) - hands out a link that BINDS a group to the trip;
 *                   `senderMayMoveGroup` (group-binding.ts) - both the trip a group leaves and the one it goes to. A secondary
 *                   organizer of A who runs their own trip B could otherwise carry A's family group to B.
 * The trip site draws the same line: `/api/agent/telegram-group` and the participants routes are main-organizer-only.
 */
export async function isTripOrganizer(db: Queryable, tripId: string, telegramUserId: string): Promise<boolean> {
  if (!tripId || !telegramUserId) return false;
  if (await isMainTripOrganizer(db, tripId, telegramUserId)) return true;
  // `resolveTripPerson` counts a secondary organizer under its own role, and a person-link row that says 'participant' does
  // not hide one. Asked by name so the rule survives a change to that function.
  return isSecondaryOrganizer(db, tripId, telegramUserId);
}

/**
 * The trip's language, "he" or "en" - the only fact of `companion_intro` the
 * judge needs. A narrow read on purpose: the whole column carries the shared
 * site login (`companionIntroFacts`).
 */
export async function tripLanguage(db: pg.Pool, tripId: string): Promise<"he" | "en"> {
  const { rows } = await db.query<{ language: string | null }>(
    "SELECT companion_intro ->> 'language' AS language FROM control_plane.trips WHERE id = $1",
    [tripId],
  );
  return rows[0]?.language === "he" ? "he" : "en";
}

// ── /start deep link ─────────────────────────────────────────────────────────

export type StartLinkOutcome =
  | {
      kind: "started";
      sessionId: string;
      tripId: string;
      view: SessionView;
      /** They have had a trip built before, so the opening greets them as such. */
      returning: boolean;
      /** The trip was created on the dashboard and its card seeded the session: what the opening should say (#438). */
      seeded?: SeededOpening;
      /**
       * The link picked up a PAUSED interview (#513): the session holds the closed one's answers, and the opening is
       * `renderResumedOpening`, not the introduction. `returning` and `seeded` are never set alongside it.
       */
      resumed?: boolean;
    }
  | { kind: "already_in_interview"; sessionId: string; tripId: string }
  /**
   * The link is valid but this Telegram account is not the one the organizer is bound to (#519). Nothing was started,
   * consumed or linked. `toRequester` is what the stranger is told (never anything about the trip); `toApprover` is the
   * one message the bound organizer is owed, present only the first time (organizer-link-approval.ts).
   */
  | { kind: "other_organizer"; toRequester: ForeignLinkResult["toRequester"]; toApprover?: ApproverNotice }
  | {
      kind: "rejected";
      reason:
        | "NO_PAYLOAD"
        | "NOT_PRIVATE_CHAT"
        | "INVALID_TOKEN"
        | "EXPIRED"
        | "ALREADY_CONSUMED"
        | "REVOKED"
        | "TRIP_NOT_DRAFT";
    };

/**
 * Exchanges a `/start <enrollment_token>` deep link for an interview session,
 * with no LLM in the path. This is the whole point of the router owning
 * `/start`: Hermes's gateway discards every `/start` before an agent sees it,
 * which is why one-tap onboarding was structurally impossible while that
 * gateway owned the connection.
 *
 * The enrollment token carries the authorization — it is single-use,
 * expiring, and was issued to one owner for one draft trip. This function
 * adds no identity check of its own beyond that, and must not: the chat id is
 * a routing fact, never a credential. Whoever holds the link starts the
 * interview, exactly as the enrollment design already specifies.
 */
/**
 * How long a session must have gone untouched, by either side, before a
 * fresh enrollment for a different trip may replace it.
 *
 * Well above any plausible "reading the question" pause and well below "this
 * looks abandoned" — a real interview has activity within seconds to low
 * minutes throughout, so this only ever engages for something that has
 * genuinely gone quiet.
 */
const STALE_SESSION_MINUTES = 10;

/**
 * Whether a session's most recent activity, by either party, is old enough to
 * treat it as abandoned rather than as an interview still in progress.
 */
async function isSessionStale(db: pg.Pool, sessionId: string): Promise<boolean> {
  const row = await db.query<{ stale: boolean }>(
    `SELECT awaiting_since < now() - make_interval(mins => $2) AS stale
       FROM control_plane.intake_sessions WHERE id = $1`,
    [sessionId, STALE_SESSION_MINUTES],
  );
  return row.rows[0]?.stale === true;
}

export async function startFromDeepLink(
  db: pg.Pool,
  chatId: string,
  payload: string | null,
  log: (line: string) => void = () => {},
  /** The organizer's Telegram client locale, if the update carried one. */
  languageHint?: string,
  /** The Telegram account's first name and @username, from the update's verified `from` (display data only). */
  telegramName?: TelegramName | null,
  /** The relay's model runner, for the opening's native-language name and destination (#438, AC-14). Absent = English. */
  modelRunner?: StructuredModelRunner,
): Promise<StartLinkOutcome> {
  // A chat already conducting an interview must not consume a second
  // enrollment. The partial unique index on (telegram_chat_id) would reject
  // the insert anyway, but failing here gives the organizer a sentence that
  // makes sense instead of surfacing a constraint violation — and, more
  // importantly, leaves the second enrollment token unconsumed and still
  // usable once they finish or abandon the first.
  const existing = await resolveChatRoute(db, chatId);
  if (existing.kind === "interview") {
    // Same trip: genuinely already in this interview. Refuse without
    // consuming the token, so it stays usable if this was an accidental
    // double-tap. This branch is unconditional and always wins — nothing
    // below ever second-guesses it.
    //
    // A DIFFERENT trip needs a second question answered before it can be
    // treated as "supersede", and getting this wrong is dangerous in a
    // specific way: `chatId` here is not necessarily the redeeming
    // organizer's OWN chat. The two-trip isolation matrix has a live test for
    // exactly the attack this must never permit — organizer B's chat, already
    // mid-interview, must not be pulled out from under them because someone
    // (attacker, misdirected link, ownership doesn't even enter into it)
    // presents organizer A's token there. Ownership cannot be the signal that
    // decides this either way: two signups made minutes apart by the SAME
    // physical person on this deployment get two entirely different
    // control-plane `user_id`s, checked and confirmed empirically — so
    // "same owner" would fail to permit the exact case this exists for.
    //
    // The signal that actually holds: whether the EXISTING interview looks
    // abandoned. `awaiting_since` moves on every message either side sends
    // (`markAwaitingMachine`, `claimFloor`), so it is a genuine "last activity
    // of any kind" clock. A real, ongoing interview has activity within
    // seconds to low minutes; run 7's session, still sitting here when run 8
    // tapped a fresh link, had been silent for hours. STALE_SESSION_MINUTES is
    // set well above any plausible "still reading the question" pause, so an
    // organizer who steps away mid-interview and comes straight back is never
    // at risk — only a session nobody has touched in a long time is eligible.
    const targetTripId = payload ? await peekEnrollmentTripId(db, payload) : null;
    const isStale = targetTripId && targetTripId !== existing.tripId
      ? await isSessionStale(db, existing.sessionId)
      : false;

    if (!isStale) {
      return { kind: "already_in_interview", sessionId: existing.sessionId, tripId: existing.tripId };
    }

    log(structuredLog("info", "chat_router.stale_session_superseded", {
      stale_session_id: existing.sessionId,
      stale_trip_id: existing.tripId,
      new_trip_id: targetTripId,
    }));
    // `peekEnrollmentTripId` reads the token's target WITHOUT consuming it,
    // purely to make the trip comparison above; `startSession` below
    // re-validates and consumes it for real a moment later, so nothing here
    // is trusted for the actual decision to enroll.
    await closeStaleSessionForChat(db, existing.sessionId);
  }

  if (!payload) return { kind: "rejected", reason: "NO_PAYLOAD" };

  // Checked before startSession, not after, and that ordering is the point.
  // An interview started from a group chat cannot be recorded as a binding
  // (interview.ts only accepts the private-chat shape), so it would leave the
  // organizer with a consumed single-use enrollment and a session no chat can
  // reach — the link burnt for nothing. Refusing first keeps the link usable
  // in the DM where it belongs.
  if (!isPrivateChatId(chatId)) {
    log(structuredLog("info", "chat_router.start_link_rejected", { safe_error_code: "NOT_PRIVATE_CHAT" }));
    return { kind: "rejected", reason: "NOT_PRIVATE_CHAT" };
  }

  const result = await startSession(db, payload, log, undefined, chatId, languageHint, telegramName);
  if (!result.ok && result.reason === "OTHER_TELEGRAM_ACCOUNT") {
    // A valid link opened by someone other than the Telegram account the organizer is bound to (#519). `startSession`
    // rolled back, so the link is still unspent; what is left is to say so, and to ask or tell the organizer.
    const foreign = await recordForeignLinkOpen(db, {
      enrollmentId: result.enrollmentId, tripId: result.tripId, userId: result.userId, started: result.started,
      requesterChatId: chatId, requesterName: telegramName ?? null, requesterLanguage: languageHint,
    }, log);
    if (!foreign) {
      log(structuredLog("info", "chat_router.start_link_rejected", { safe_error_code: "INVALID_TOKEN" }));
      return { kind: "rejected", reason: "INVALID_TOKEN" };
    }
    return { kind: "other_organizer", toRequester: foreign.toRequester, ...(foreign.toApprover ? { toApprover: foreign.toApprover } : {}) };
  }
  if (!result.ok) {
    const reason = result.reason === "REPLACEMENT_NOT_APPLICABLE" ? "INVALID_TOKEN" : result.reason;
    log(structuredLog("info", "chat_router.start_link_rejected", { safe_error_code: reason }));
    return { kind: "rejected", reason };
  }

  // A paused interview picked up again: nothing to introduce, and no "have they had a trip before" to ask.
  if (result.resumed) {
    log(structuredLog("info", "chat_router.interview_resumed", {
      session_id: result.sessionId,
      trip_id: result.view.tripId,
      from_session_id: result.resumed.fromSessionId,
    }));
    return { kind: "started", sessionId: result.sessionId, tripId: result.view.tripId, view: result.view, returning: false, resumed: true };
  }

  // Which opening they meet. A failure here must not cost anyone their
  // interview — the link has already been consumed by this point — so it falls
  // back to the opening every first-time organizer gets.
  let returning = false;
  try {
    returning = await hasEarlierBuiltTrip(db, result.view.tripId);
  } catch {
    returning = false;
  }

  log(
    structuredLog("info", "chat_router.interview_started", {
      session_id: result.sessionId,
      trip_id: result.view.tripId,
      returning,
    }),
  );
  // The greeting in the interview's own language (#438, AC-14): made here, after the session's transaction has
  // committed (a model call never sits inside it), once, and stored with the session. Never throws, never waits
  // longer than its own ceiling, and on any failure the opening carries the English as entered.
  const seeded = result.seeded
    ? await nativeSeededOpening(db, modelRunner, result.sessionId, result.view.language, result.seeded, log)
    : undefined;
  return {
    kind: "started",
    sessionId: result.sessionId,
    tripId: result.view.tripId,
    view: result.view,
    returning,
    ...(seeded ? { seeded } : {}),
  };
}

// ── Inline keyboards ─────────────────────────────────────────────────────────

export interface InlineCallbackButton {
  text: string;
  callback_data: string;
}
/**
 * A button that opens a link. The only kind that works in a group for the Mini
 * App: an inline `web_app` button is private-chat only, a `t.me/<bot>?startapp=`
 * URL is not.
 */
export interface InlineUrlButton {
  text: string;
  url: string;
}
export type InlineButton = InlineCallbackButton | InlineUrlButton;
export interface InlineKeyboard {
  inline_keyboard: InlineButton[][];
}

export interface RenderedQuestion {
  text: string;
  replyMarkup: InlineKeyboard | null;
}

// Telegram rejects callback_data longer than 64 BYTES (not characters).
const CALLBACK_DATA_MAX_BYTES = 64;

export function callbackDataFits(data: string): boolean {
  return Buffer.byteLength(data, "utf8") <= CALLBACK_DATA_MAX_BYTES;
}

/** `a:<questionId>:<optionId>` — an answer tap. */
export function answerCallbackData(questionId: string, optionId: string): string {
  return `a:${questionId}:${optionId}`;
}

export const CONFIRM_CALLBACK_DATA = "c:confirm";
export const KEEP_PLANNING_CALLBACK_DATA = "c:keep";
/** "That's everything" — stop offering optional questions and show the recap. */
export const FINISH_CALLBACK_DATA = "c:done";
/** "A few more questions" — the organizer asks for the next optional one themselves. */
export const MORE_CALLBACK_DATA = "c:more";
/** "I don't have one" — skip the document offer and start the questions. */
export const NO_DOCUMENT_CALLBACK_DATA = "c:nodoc";

/**
 * The rental-car question's two shortcuts (Dror, 2026-11-21): "No rental car" and "Not booked yet". Both say the same
 * thing to the interview - nothing to file, and never ask again - and differ only in the words the organizer sees.
 */
export const NO_CAR_CALLBACK_DATA = "c:nocar";
export const CAR_LATER_CALLBACK_DATA = "c:carlater";

/** `t:<questionId>:<optionId>` — one tick of a multi-select. */
export function toggleCallbackData(questionId: string, optionId: string): string {
  return `t:${questionId}:${optionId}`;
}

/** `k:<questionId>` — skip this optional question. */
export function skipCallbackData(questionId: string): string {
  return `k:${questionId}`;
}

/** `n:<questionId>` — a multi-select is finished; move on. */
export function multiDoneCallbackData(questionId: string): string {
  return `n:${questionId}`;
}

/** `o:<questionId>` — the organizer wants to type a custom choice. */
export function otherCallbackData(questionId: string): string {
  return `o:${questionId}`;
}

/** `y:<questionId>` — "yes, that's right" to what a document suggested. */
export function suggestionYesCallbackData(questionId: string): string {
  return `y:${questionId}`;
}

/** `x:<questionId>` — "no": drop the suggestion and ask the question plainly. */
export function suggestionNoCallbackData(questionId: string): string {
  return `x:${questionId}`;
}

/**
 * `s:<tripId>` — a tapped row in the `/trips` list, meaning "route this chat
 * there".
 *
 * The trip id travels in the payload, and that is safe for exactly one reason:
 * it is re-checked against the set derived from the TAPPER's verified Telegram
 * id before anything is written (`switchChatToTrip`). The payload is a claim
 * about which row was tapped, never about what the tapper may reach — the same
 * split `parseCallbackData` already states for answers.
 *
 * Trip ids are `trip_` plus 32 hex, so `s:` + 37 = 39 bytes, comfortably
 * inside Telegram's 64-byte limit; `callbackDataFits` is still asserted at the
 * point the keyboard is built rather than assumed here.
 */
export function switchCallbackData(tripId: string): string {
  return `s:${tripId}`;
}

export type ParsedCallback =
  | { kind: "answer"; questionId: string; optionId: string }
  | { kind: "toggle"; questionId: string; optionId: string }
  | { kind: "other"; questionId: string }
  | { kind: "multi_done"; questionId: string }
  | { kind: "skip"; questionId: string }
  | { kind: "suggestion_yes"; questionId: string }
  | { kind: "suggestion_no"; questionId: string }
  | { kind: "confirm" }
  | { kind: "keep_planning" }
  | { kind: "finish" }
  | { kind: "more" }
  | { kind: "no_document" }
  | { kind: "no_car"; choice: "none" | "later" }
  | { kind: "switch"; tripId: string }
  | { kind: "conflict"; conflictId: string; choice: "keep" | "replace" }
  | { kind: "correction"; proposalId: string; choice: "approve" | "reject" }
  | { kind: "organizer_link"; requestId: string; choice: "approve" | "decline" }
  | { kind: "change"; draftId: string; digest: string | null; choice: "apply" | "cancel" | "pick"; index?: number }
  | { kind: "unknown" };

/**
 * `x:<conflictId>:<k|r>` — settle a disagreement between documents: keep what is
 * held, or take the document's value. The id names the disagreement, never the
 * trip: which trip it belongs to still comes from the chat the tap arrived in.
 */
export function conflictCallbackData(conflictId: string, choice: "keep" | "replace"): string {
  return `x:${conflictId}:${choice === "keep" ? "k" : "r"}`;
}

/**
 * `dc:<proposalId>:<a|r>` — the organizer's decision on a change a document
 * proposes to a CONFIRMED trip. Carries only which proposal and which choice;
 * who may decide is established from the chat and the sender, never from this.
 */
export function correctionCallbackData(proposalId: string, choice: "approve" | "reject"): string {
  return `dc:${proposalId}:${choice === "approve" ? "a" : "r"}`;
}

/**
 * `oa:<requestId>:<a|d>` -- the organizer's Approve or Decline of a different Telegram account that opened their interview
 * link (#519). Carries only which question and which choice: whose question it is, and whether the sender is that person,
 * are read from the stored request and the update's own sender, never from this.
 *
 * Length: `oa:` + `olr_`+32 hex (36) + `:a` = 41 bytes, under Telegram's 64.
 */
export function organizerLinkCallbackData(requestId: string, choice: "approve" | "decline"): string {
  return `oa:${requestId}:${choice === "approve" ? "a" : "d"}`;
}

/**
 * `pc:<draftId>:<digest>:a|c|r:<k>` — the organizer's answer to a typed change
 * that is waiting for them (#206): apply it, cancel it, or pick candidate/option
 * `k` of what it asks. The id names the draft, never the session: which session
 * it belongs to is checked against the chat the tap arrived in, when it is
 * applied. The digest (`draftDigest`) names WHICH VERSION of the draft the
 * person was looking at: a follow-up merges into the same draft under the same
 * id, and without it the old Yes would apply the new, unseen one.
 *
 * Length: `pc:` + `pchg_`+32 hex (37) + `:` + 8 hex + `:r:NN` = 3+37+1+8+5 = 54
 * bytes at the widest, under Telegram's 64.
 */
export function changeCallbackData(draftId: string, digest: string, choice: "apply" | "cancel" | "pick", index?: number): string {
  return choice === "pick" ? `pc:${draftId}:${digest}:r:${index ?? 0}` : `pc:${draftId}:${digest}:${choice === "apply" ? "a" : "c"}`;
}

/**
 * Parses callback_data from a tapped button. The result is a claim about
 * WHICH ANSWER was tapped — never about which trip or session it applies to.
 * That still comes from resolveChatRoute on the chat the tap arrived in, so a
 * forged or replayed callback_data cannot reach another organizer's interview.
 */
export function parseCallbackData(data: string): ParsedCallback {
  if (data === CONFIRM_CALLBACK_DATA) return { kind: "confirm" };
  if (data === KEEP_PLANNING_CALLBACK_DATA) return { kind: "keep_planning" };
  if (data === FINISH_CALLBACK_DATA) return { kind: "finish" };
  if (data === MORE_CALLBACK_DATA) return { kind: "more" };
  if (data === NO_DOCUMENT_CALLBACK_DATA) return { kind: "no_document" };
  if (data === NO_CAR_CALLBACK_DATA) return { kind: "no_car", choice: "none" };
  if (data === CAR_LATER_CALLBACK_DATA) return { kind: "no_car", choice: "later" };

  // Matched before the generic shapes below so a trip id's underscore cannot
  // be mistaken for one of them.
  const switched = /^s:(trip_[A-Za-z0-9]{8,64})$/.exec(data);
  if (switched?.[1]) return { kind: "switch", tripId: switched[1] };

  const conflict = /^x:([a-z]{2,12}_[A-Za-z0-9]{8,64}):([kr])$/.exec(data);
  if (conflict?.[1] && conflict[2]) {
    return { kind: "conflict", conflictId: conflict[1], choice: conflict[2] === "k" ? "keep" : "replace" };
  }

  const organizerLink = /^oa:([a-z]{2,12}_[A-Za-z0-9]{8,64}):([ad])$/.exec(data);
  if (organizerLink?.[1] && organizerLink[2]) {
    return { kind: "organizer_link", requestId: organizerLink[1], choice: organizerLink[2] === "a" ? "approve" : "decline" };
  }

  const correction = /^dc:([a-z]{2,12}_[A-Za-z0-9]{8,64}):([ar])$/.exec(data);
  if (correction?.[1] && correction[2]) {
    return { kind: "correction", proposalId: correction[1], choice: correction[2] === "a" ? "approve" : "reject" };
  }

  // The digest is optional in the PARSE only so that a button sent before it
  // existed is recognised as a change tap — and is then never applied (`null`
  // matches no digest).
  const change = /^pc:([a-z]{2,12}_[A-Za-z0-9]{8,64})(?::([0-9a-f]{8}))?:(?:([ac])|r:(\d{1,2}))$/.exec(data);
  if (change?.[1]) {
    const digest = change[2] ?? null;
    if (change[4] !== undefined) return { kind: "change", draftId: change[1], digest, choice: "pick", index: Number(change[4]) };
    return { kind: "change", draftId: change[1], digest, choice: change[3] === "a" ? "apply" : "cancel" };
  }

  const pair = /^([at]):([A-Za-z0-9_]{1,64}):([A-Za-z0-9_]{1,64})$/.exec(data);
  if (pair?.[2] && pair[3]) {
    return pair[1] === "a"
      ? { kind: "answer", questionId: pair[2], optionId: pair[3] }
      : { kind: "toggle", questionId: pair[2], optionId: pair[3] };
  }

  const single = /^([knoyx]):([A-Za-z0-9_]{1,64})$/.exec(data);
  if (single?.[2]) {
    const questionId = single[2];
    if (single[1] === "k") return { kind: "skip", questionId };
    if (single[1] === "n") return { kind: "multi_done", questionId };
    if (single[1] === "o") return { kind: "other", questionId };
    return single[1] === "y" ? { kind: "suggestion_yes", questionId } : { kind: "suggestion_no", questionId };
  }

  return { kind: "unknown" };
}

/**
 * Renders one intake question as message text plus, for choice questions, a
 * real inline keyboard.
 *
 * The options are deliberately NOT echoed into the message text as a numbered
 * list. The live signup run flagged the bulleted-list-and-type-your-answer
 * form twice; a list beside the buttons reintroduces the same "am I supposed
 * to type this?" ambiguity the buttons exist to remove. One option per row,
 * because trip-type and group-size labels are long enough that two per row
 * truncate on a phone.
 */
export function renderQuestion(
  question: IntakeQuestion,
  selected: readonly string[] = [],
  language: Language = DEFAULT_LANGUAGE,
  /**
   * The interviewer's own phrasing for this question.
   *
   * The router owns the KEYBOARD; it does not have to own the sentence. Run 3
   * is why: walking `intake-copy.ts` end to end turned the interview into a
   * form — "it completely drifted" — because every question arrived in the
   * same flat voice regardless of what the organizer had just said. When the
   * agent supplies wording, the buttons attach to ITS sentence, so the
   * conversation reads like one person talking while the affordances stay
   * deterministic. Absent, the copy table still answers: robotic, but never
   * stuck, which is what the watchdog will depend on.
   */
  agentText?: string | null,
  /**
   * What the record adds to this question: buttons drawn from it (the roster,
   * for the organizer), and an answer on record that did not settle it, which
   * the question then quotes back instead of repeating itself. `unsettledKind`
   * is `IntakeQuestion.unsettledMatchKind`'s reading of WHY, when a question
   * has more than one way to be unsettled — see `unsettledText`.
   */
  fromRecord: { choices?: readonly RosterChoice[]; unsettled?: string; unsettledKind?: string; subject?: string; afterKnownDeclined?: boolean } = {},
): RenderedQuestion {
  const rows: InlineButton[][] = [];

  // A question answered from the record: the roster as buttons. Tapping one
  // records that traveller's own spelling (see the `answer` tap handler) — the
  // organizer question takes one name, the dietary scope one per need. Typing
  // still works; a typed name that matches nobody comes back here with
  // `unsettled` set.
  if (question.type === "text" || question.type === "structured") {
    for (const choice of fromRecord.choices ?? []) {
      const data = answerCallbackData(question.id, choice.id);
      if (!callbackDataFits(data)) continue;
      // An empty label means a word rather than a name — "everyone" — which
      // belongs in the organizer's language, not the record's.
      rows.push([{ text: choice.label || uiString("scopeEveryone", language), callback_data: data }]);
    }
  }

  if (question.type === "choice" || question.type === "multi_choice") {
    const multi = question.type === "multi_choice";
    for (const option of question.options ?? []) {
      const data = multi
        ? toggleCallbackData(question.id, option.id)
        : answerCallbackData(question.id, option.id);
      // An option whose callback_data would not fit is dropped from the
      // keyboard rather than sent truncated — a truncated payload would parse
      // as a DIFFERENT option id and silently record the wrong answer. No
      // intake question is anywhere near the limit today; this is here so that
      // stops being true loudly rather than quietly.
      if (!callbackDataFits(data)) continue;
      // The tick is the whole multi-select affordance: Telegram gives no
      // selected state of its own, so without it a second tap is
      // indistinguishable from a first.
      const text = optionLabel(question, option.id, language);
      const label = multi && selected.includes(option.id) ? `✅ ${text}` : text;
      rows.push([{ text: label, callback_data: data }]);
    }
    if (!multi && question.allowsOther) {
      rows.push([{ text: uiString("other", language), callback_data: otherCallbackData(question.id) }]);
    }
    if (multi) {
      rows.push([{ text: uiString("multiDone", language), callback_data: multiDoneCallbackData(question.id) }]);
    }
  }

  // Optional questions carry their own way out. Without these the only exits
  // from an optional question were to answer it or to type something the agent
  // had to interpret as a refusal — and a question with no visible skip reads
  // as required, which is how "optional" quietly became "mandatory" in the
  // 2026-09-04 run.
  if (!question.required) {
    rows.push([
      // Two exits that do different things, so they have to say which is
      // which: one passes on THIS question, the other ends the questions
      // altogether. "Skip" alone beside "That's everything" read as two ways
      // to do the same thing on the 2026-09-04 run.
      //
      // A question that must not be passed over in silence does not offer the
      // first one: skipping "who is this allergy for?" records nobody, and
      // nobody means EVERYONE. Its own "everyone" button says that out loud,
      // so the way out is a choice rather than a default (2026-09-16).
      ...(question.neverPassedOver
        ? []
        : [{ text: uiString("skip", language), callback_data: skipCallbackData(question.id) }]),
      // "That's everything" ends the optional questions; an optional question asked in the essentials walk (`askAfter`)
      // has no optional walk to end yet, so it carries Skip alone.
      ...(question.askAfter ? [] : [{ text: uiString("finish", language), callback_data: FINISH_CALLBACK_DATA }]),
    ]);
  }

  // `askText`, never `question.prompt`: the prompt is the interviewer's field
  // spec, examples and all, and it was being read out to organizers verbatim.
  // The unsettled note wins over the agent's phrasing: it is the one thing the
  // organizer needs to know, and a sentence written before the answer landed
  // cannot know it.
  const body = fromRecord.unsettled
    ? unsettledText(question, fromRecord.unsettled, language, fromRecord.unsettledKind)
    : agentText?.trim() || (fromRecord.afterKnownDeclined ? askTextAfterKnownDeclined(question, language) : askText(question, language));
  // One question put once per thing it is about: "gluten-free — who is that for?"
  const text = fromRecord.subject ? `${fromRecord.subject} — ${body}` : body;
  return { text, replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : null };
}

/**
 * The rental-car question's own buttons, one per row, to sit above the bookings question's "Skip" and "Finished".
 * Built here, with the other keyboards, so the poller only decides WHEN to ask.
 */
export function carShortcutRows(language: Language = DEFAULT_LANGUAGE): InlineButton[][] {
  return [
    [{ text: uiString("noRentalCar", language), callback_data: NO_CAR_CALLBACK_DATA }],
    [{ text: uiString("carNotBookedYet", language), callback_data: CAR_LATER_CALLBACK_DATA }],
  ];
}

/** Telegram's limit is 4096; the question and the buttons' copy need room too. */
const SUGGESTION_LABEL_MAX = 3000;

/**
 * At most `max` UTF-16 units of `text` - the budget `SUGGESTION_LABEL_MAX` was
 * written in - made of WHOLE characters. Never `text.slice(0, max)`: a cut
 * through an emoji leaves half a surrogate pair, which is not valid UTF-8, and
 * Telegram refuses the whole message; the label can come from a document (#225).
 * Not `cutText` (typed-changes-render.ts, which imports this module): that counts
 * code points, so a label of emoji could come out at twice this budget.
 */
export function cutWhole(text: string, max: number): string {
  let cut = "";
  for (const ch of text) {
    if (cut.length + ch.length > max) break;
    cut += ch;
  }
  return cut;
}

/**
 * A question asked WITH the answer a document suggested for it.
 *
 * The document said it and the model was unsure it read it right, so the
 * organizer is shown the reading and decides: Yes records it, No asks the
 * question plainly. Typing an answer instead also works — it is recorded like
 * any typed answer, which drops the suggestion.
 */
export function renderSuggestion(
  question: IntakeQuestion,
  label: string,
  language: Language = DEFAULT_LANGUAGE,
  agentText?: string | null,
  /** `account_name`: the organizer's own name matched the roster (#438), asked as "you're Dana, right?" rather than read from a document. */
  source?: "account_name" | "known_place",
  /** `known_place`: the stop the confirm is about (#438, AC-12), so the place and the dates can be said in words. */
  structuredData?: unknown,
): RenderedQuestion {
  const shown = label.length > SUGGESTION_LABEL_MAX ? `${cutWhole(label, SUGGESTION_LABEL_MAX)}…` : label;
  const rows: InlineButton[][] = [[
    { text: uiString("suggestionYes", language), callback_data: suggestionYesCallbackData(question.id) },
    { text: uiString("suggestionNo", language), callback_data: suggestionNoCallbackData(question.id) },
  ]];
  if (!question.required) {
    rows.push([
      { text: uiString("skip", language), callback_data: skipCallbackData(question.id) },
      { text: uiString("finish", language), callback_data: FINISH_CALLBACK_DATA },
    ]);
  }
  if (source === "account_name") {
    return { text: uiString("organizerNameConfirm", language).replace("{name}", () => shown), replyMarkup: { inline_keyboard: rows } };
  }
  if (source === "known_place") {
    const stop = Array.isArray(structuredData) ? (structuredData[0] as Record<string, unknown> | undefined) : undefined;
    const confirm = stop && typeof stop.name === "string" && typeof stop.start === "string" && typeof stop.end === "string"
      ? knownStopConfirmText(stop.name, stop.start, stop.end, language) : null;
    if (confirm) return { text: confirm, replyMarkup: { inline_keyboard: rows } };
  }
  const ask = agentText?.trim() || askText(question, language);
  return { text: `${ask}\n\n${uiString("suggestionIntro", language)}\n${shown}`, replyMarkup: { inline_keyboard: rows } };
}

/**
 * The confirm step as a button pair.
 *
 * The literal-CONFIRM requirement is about the act being explicit and
 * unambiguous — Sprint 2's "literal CONFIRM creates an immutable intake
 * version". A labelled button satisfies that at least as well as typed
 * capitals (there is no typo or near-miss to interpret), so this changes the
 * mechanism without weakening the rule. Typed CONFIRM stays accepted.
 */
export function renderConfirmPrompt(
  text: string,
  language: Language = DEFAULT_LANGUAGE,
): RenderedQuestion {
  return {
    // What confirming DOES, said before they do it. The button now starts the
    // build — site and assistant — so the organizer should know that when they
    // press it, not afterwards from a message announcing it.
    text: `${text}\n\n${uiString("confirmMeans", language)}`,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: uiString("confirm", language), callback_data: CONFIRM_CALLBACK_DATA },
          { text: uiString("keepPlanning", language), callback_data: KEEP_PLANNING_CALLBACK_DATA },
        ],
      ],
    },
  };
}

/**
 * The opening: an offer to read a document before anyone types anything.
 *
 * This used to be the interviewer's job — `SOUL.md` step 3 — and the router
 * split quietly took it away. The router asks the required questions itself
 * now, so it gets there first, and the organizer's first experience became
 * "what date does the trip start?" with no hint that the PDF in their inbox
 * would have answered it. Reported on the 2026-09-04 run 5.
 *
 * It belongs here for the same reason every other opening message does: the
 * router speaks first, and can be relied on to speak at all.
 */
export function renderDocumentOffer(
  language: Language = DEFAULT_LANGUAGE,
  returning = false,
): RenderedQuestion {
  return {
    // One message, not two: an opening that arrives as a pair of notifications
    // reads as a bot talking AT someone, and the keyboard has to hang off
    // whatever is on screen last anyway.
    //
    // The introduction makes the document offer itself, in the paragraph about
    // what to send — `documentOffer` is no longer appended, because saying it
    // twice in one breath is how an opening starts sounding like terms and
    // conditions. See `introduction` in intake-copy.ts for what it has to do.
    // A returning organizer gets the shorter opening: they have a trip site
    // and an assistant already, so nine paragraphs explaining what those are
    // is a bot talking past them. What that version says instead is the one
    // thing only a second trip raises — that the first one is not being
    // replaced.
    text: uiString(returning ? "introductionReturning" : "introduction", language),
    replyMarkup: {
      inline_keyboard: [[
        { text: uiString("noDocument", language), callback_data: NO_DOCUMENT_CALLBACK_DATA },
      ]],
    },
  };
}

/**
 * An unseeded trip opens with the one message it always has (`renderDocumentOffer`). A trip created on the dashboard
 * (#438) has told the product its destination and dates already, so the older introduction -- nine paragraphs about
 * what Kinerary is -- does not belong after "Hi Dana": its opening is one message in Dror's wording (#548,
 * 2026-11-13), the greeting, who is writing and the trip, then that a few short questions follow and that documents
 * can be sent instead, with a "Let's start" button under it (the "I don't have one" callback). For an account that already has a built trip, the
 * note that the earlier trip is untouched sits between the two. The first question follows when it is answered, as
 * for any other opening.
 */
export function renderOpeningMessages(
  language: Language = DEFAULT_LANGUAGE,
  returning = false,
  /** Set when the trip was created on the dashboard (#438): who the organizer is to it, and the destination and dates already chosen. */
  seeded?: SeededOpening,
): RenderedQuestion[] {
  if (!seeded) return [renderDocumentOffer(language, returning)];
  return [{
    text: seededOpening(seeded, language, returning ? uiString("seedReturningNote", language) : undefined),
    replyMarkup: { inline_keyboard: [[{ text: uiString("seedStart", language), callback_data: NO_DOCUMENT_CALLBACK_DATA }]] },
  }];
}

/**
 * The opening of a resumed interview (#513): one line, in the closed session's language, and nothing to tap.
 *
 * Not the introduction -- they have met it -- and not the document offer, because the documents they sent are already
 * read and their answers are on record. The next question is not in this message: the new session is created owing
 * it (`awaiting = 'machine'`, router prompt due), so the router sends it on its own turn, with whatever the interview
 * needs on it (the buttons, a suggestion to confirm, the summary). One writer for questions, here as everywhere.
 */
export function renderResumedOpening(language: Language = DEFAULT_LANGUAGE): RenderedQuestion {
  return { text: uiString("resumedOpening", language), replyMarkup: null };
}

/**
 * The one message that stands between "essentials done" and the summary.
 *
 * The router asks no optional question on its own any more — the interviewer
 * nominates them. That is right for pacing and wrong as a single point of
 * failure: on a live run the agent fumbled its first nomination, gave up, and
 * told the organizer the interview could not continue. Nothing was broken,
 * and there was no button anywhere that could have moved them forward.
 *
 * So the boundary itself is deterministic. Whatever the agent does or fails to
 * do, the organizer always has both exits in front of them.
 */
export function renderEssentialsDone(language: Language = DEFAULT_LANGUAGE): RenderedQuestion {
  return renderBoundaryAsk("essentialsDone", language);
}

/**
 * The same two exits, over a different sentence.
 *
 * Returning to this choice is normal — someone adds a detail, or says
 * something we read only halfway — and each return needs its own words: a
 * short re-ask after a detail lands, a confirmation when the reading leaned
 * one way, a plain question when it did not. What must NOT change is the pair
 * of buttons underneath, which is why they are built once here.
 *
 * Every one of those sentences is now reachable by typing as well as tapping
 * (`settleBoundary` in relay/poller.ts). The buttons stay because they are
 * faster, not because they are the syntax.
 */
export function renderBoundaryAsk(key: string, language: Language = DEFAULT_LANGUAGE): RenderedQuestion {
  return {
    text: uiString(key, language),
    replyMarkup: {
      inline_keyboard: [[
        { text: uiString("askMore", language), callback_data: MORE_CALLBACK_DATA },
        // "Skip", not "Finished": this declines the optional questions. The
        // organizer has not finished anything at this point, and being offered
        // an end to an interview they are in the middle of read as a trap.
        { text: uiString("skipOptional", language), callback_data: FINISH_CALLBACK_DATA },
      ]],
    },
  };
}

/** Looks up a question by id from the canonical intake set. */
export function findQuestion(questionId: string): IntakeQuestion | null {
  return INTAKE_QUESTIONS.find((q) => q.id === questionId) ?? null;
}


/**
 * The language to answer this chat in, outside an interview.
 *
 * Commit f56f7b2 established that the bot answers in the organizer's language.
 * A command surface replying in English regardless would walk that back, and
 * `DEFAULT_STRINGS` — a flat English object — is exactly how that would happen,
 * so command copy comes from `intake-copy.ts` and needs a language to draw it
 * in.
 *
 * Order of preference, strongest evidence first:
 *   1. What this chat's own interview recorded. `setLanguageForChat` writes
 *      what the organizer ACTUALLY typed, so it outranks any setting.
 *   2. The trip's stored introduction language, for a chat bound without ever
 *      having interviewed here (a family group, or a switched DM).
 *   3. The Telegram client locale on the update, which is the phone's setting
 *      rather than what the person writes — a hint, and the weakest one.
 *   4. English.
 */
export async function resolveChatLanguage(
  db: pg.Pool,
  chatId: string,
  languageHint?: string,
): Promise<Language> {
  const { rows } = await db.query<{ language: string | null }>(
    `SELECT language
       FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND language IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 1`,
    [chatId],
  );
  const fromSession = coerceLanguage(rows[0]?.language);
  if (fromSession) return fromSession;

  const bound = await db.query<{ language: string | null }>(
    `SELECT t.companion_intro->>'language' AS language
       FROM control_plane.telegram_chat_bindings b
       JOIN control_plane.trips t ON t.id = b.trip_id
      WHERE b.chat_id = $1 AND b.closed_at IS NULL`,
    [chatId],
  );
  const fromTrip = coerceLanguage(bound.rows[0]?.language);
  if (fromTrip) return fromTrip;

  return coerceLanguage(languageHint) ?? DEFAULT_LANGUAGE;
}

/** The name to call a trip in front of its organizer. */
export function tripDisplayName(trip: Pick<OrganizerTrip, "title" | "slug">): string {
  const title = trip.title?.trim();
  return title && title.length > 0 ? title : trip.slug;
}

/**
 * `trips.unreachable_reason` (migration 0042) written by the provisioner when
 * the companion's trip-mcp bridge cannot read the trip's site
 * (`UNREACHABLE_REASONS` in `control_plane_worker/provisioner.py`). The literal
 * is duplicated because the two sides are different languages; the test
 * `renderTripList — why a trip is unreachable` pins it.
 */
const BRIDGE_FAILED_REASON = "TRIP_MCP_BRIDGE_FAILED";

/**
 * Draws the `/trips` answer: which trips are this organizer's, what state each
 * is in, and which one THIS chat is wired to.
 *
 * The marker on the current row is the part that makes `/switch` mean
 * something rather than being abstract — without it the list answers "what do
 * I have" but not "where am I", and the second question is the one that gets
 * asked.
 *
 * Every trip gets a button, the current one included. Tapping it is answered
 * with "already on this trip", which is a better outcome than a row that
 * silently is not tappable and leaves the organizer wondering why.
 */
export function renderTripList(
  trips: readonly OrganizerTrip[],
  language: Language = DEFAULT_LANGUAGE,
): RenderedQuestion {
  if (trips.length === 0) {
    return { text: uiString("tripsEmpty", language), replyMarkup: null };
  }

  const lines = [uiString("tripsHeader", language), ""];
  const rows: InlineButton[][] = [];

  for (const trip of trips) {
    const name = tripDisplayName(trip);
    const parts = [`• ${name} — ${lifecycleLabel(trip.lifecycleState, language)}`];
    // Only ever shown when it is NOT reachable: a line saying "reachable" on
    // every row would be noise, and this one is the exception worth reading.
    //
    // The wording depends on WHY. A bridge failure is the one reason where the
    // trip's site works and only the companion cannot read it (#296), so "site
    // not responding" would be false. Every other reason — including a NULL one —
    // keeps the original label: an unknown reason is not evidence the site is up.
    if (trip.reachability === "unreachable") {
      const label = trip.unreachableReason === BRIDGE_FAILED_REASON ? "tripBridgeUnreachable" : "tripUnreachable";
      parts.push(uiString(label, language));
    }
    if (trip.current) parts.push(uiString("tripsCurrent", language));
    lines.push(parts.join(" "));

    const data = switchCallbackData(trip.tripId);
    // A payload that would not fit is dropped from the keyboard rather than
    // sent truncated — a truncated trip id would parse as a DIFFERENT trip.
    // Trip ids are nowhere near the limit; this is here so that stops being
    // true loudly rather than quietly. The row still appears in the text, so
    // the organizer can still name it to /switch.
    if (!callbackDataFits(data)) continue;
    rows.push([{ text: trip.current ? `✅ ${name}` : name, callback_data: data }]);
  }

  // Only worth saying when there is something to tap and a choice to make.
  if (rows.length > 0 && trips.length > 1) {
    lines.push("", uiString("tripsFooter", language));
  }

  return {
    text: lines.join("\n"),
    replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : null,
  };
}
