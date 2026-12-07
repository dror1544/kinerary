/**
 * THE BOT ASKS, ONCE, WHICH TRAVELLER A GROUP MEMBER IS (docs/specs/sprint-9/x-whatsapp-identity-link.md, Behaviour 4; switch
 * `whatsapp_identity_prompt`, which needs `whatsapp_identity_link` as well).
 *
 * WHAT THIS IS AND IS NOT. The bridge offers no button, poll or list message, and a cold private message to someone who never wrote to the
 * number is the pattern that gets an unofficial number banned. "One tap" on WhatsApp is therefore ONE NUMBERED REPLY, from the person's own
 * account: the sender id on the reply is the proof. This is the one thing the bot says in a group that nobody addressed to it, so it is
 * fenced: its own switch, fixed text, a reply to the person's own message, one per person per 24 hours, one per group per 15 minutes, and
 * never for an organizer, a person already linked, a person marked "not a member", or a person who said "none of these" (7 days).
 *
 * THE TEXT HAS NO NAME FROM WHATSAPP IN IT. A display name is chosen by whoever holds the phone; echoing it to the group would hand them
 * the family's chat. The only names in the prompt are roster names of travellers who have no link yet. The WhatsApp name chooses only
 * WHICH traveller is suggested ("Are you Dana?"), and a suggestion is a question: nothing is written until the person answers it.
 *
 * WHAT COUNTS AS AN ANSWER (AC-11, AC-12), all of it, in this order, and any failure writes nothing: the message QUOTES the prompt's own
 * message id, the prompt is open and under 15 minutes old, the sender's id EQUALS the prompt's subject (a reply from anyone else is
 * consumed without an answer), the text is a number from the offered list or the name of an offered traveller, and the traveller is
 * still a free `member` on a roster read now. The offered list lives in this process's MEMORY against the sent message's id; a restart
 * forgets it (and the 24-hour limit means the person is asked again tomorrow, not at once: accepted and recorded).
 *
 * THE WORDS. Every string below is a DRAFT, English and Hebrew, and goes to Dror for a copy review before it ships (his direction of
 * 2026-12-06). The Hebrew is written WITHOUT a masculine or feminine verb or pronoun form and with no plural address to one person:
 * infinitives ("להשיב"), impersonal sentences ("נעים להכיר") and the bot's own first-person-plural ("נשמח"), which is the speaker and not
 * the listener.
 */
import type pg from "pg";
import { structuredLog } from "../../redaction.js";
import { tripLanguage } from "../../chat-router.js";
import { MESSAGE_ID, type WhatsAppClient } from "./client.js";
import { claimWhatsAppTraveller, fold, markSiteIgnored, matchTyped, noticeOrganizersOfClaim, siteDecisions, suggestTraveller, unlinkedTravellers, GROUP_MEMBERSHIP, type SenderSite, type Traveller } from "./identity-claim.js";
import { IDENTITY_LINK_SWITCH, IDENTITY_PROMPT_SWITCH, type WhatsAppPresence } from "./presence.js";
import type { BridgeStateTracker, WhatsAppMessageLedger } from "./state.js";

/** A person is asked at most once in this long (the brief's stricter value; the spec allows three). */
export const PROMPT_PERSON_GAP_MS = 24 * 60 * 60_000;
/** A group gets at most one prompt line in this long: a burst of newcomers shares one, the rest are asked when they next write. */
export const PROMPT_GROUP_GAP_MS = 15 * 60_000;
/** How long a sent prompt can be answered. */
export const PROMPT_TTL_MS = 15 * 60_000;
/** "None of these", and a third miss, keep a person quiet this long on this trip. */
export const PROMPT_DECLINE_MS = 7 * 24 * 60 * 60_000;
export const MAX_OFFERED = 20;
const MAX_MISSES = 3;
const MAX_OPEN = 500;
/** A person who cannot be asked right now (nothing to offer, not our business) is not looked at again for this long. */
const QUIET_MS = 10 * 60_000;

type Lang = "en" | "he";

const TEXT = {
  intro: {
    en: "Welcome! We'd be happy to get to know you. Which traveller are you on this trip? Reply to this message with a number:",
    he: "נשמח להכיר! כדי לקשר את ההודעות לשם בטיול, להשיב להודעה הזאת עם מספר מהרשימה:",
  },
  introSuggested: {
    en: "Welcome! We'd be happy to get to know you. Are you {name}? Reply to this message with a number:",
    he: "נשמח להכיר! האם השם בטיול הוא {name}? להשיב להודעה הזאת עם מספר מהרשימה:",
  },
  none: { en: "0 · None of these", he: "0 · אף אחת מהאפשרויות" },
  thanks: { en: "Thanks, lovely to meet you!", he: "תודה, נרשם! נעים להכיר." },
  taken: { en: "That name was just taken. Here is the updated list. Reply with a number:", he: "השם הזה כבר נבחר. הנה הרשימה המעודכנת. להשיב עם מספר:" },
  noMatch: { en: "I couldn't match that. Reply with a number from the list, or 0 if none of them fits:", he: "לא נמצאה התאמה. להשיב עם מספר מהרשימה, או 0 אם אף שם לא מתאים:" },
  cantCheck: { en: "I can't check right now. Please try again in a little while.", he: "אי אפשר לבדוק כרגע. כדאי לנסות שוב בעוד זמן מה." },
} as const;

const nameFor = (person: Pick<Traveller, "name" | "nameEn">, lang: Lang) => (lang === "en" ? person.nameEn || person.name : person.name);

/** The prompt's whole text: the greeting (naming a SUGGESTED TRAVELLER of the roster, never a WhatsApp name), the numbered list, the way out. */
export function promptText(lang: Lang, offered: Traveller[], suggested: Traveller | null, head: "intro" | "taken" | "noMatch" = "intro"): string {
  const first = head === "intro"
    ? (suggested ? TEXT.introSuggested[lang].split("{name}").join(nameFor(suggested, lang)) : TEXT.intro[lang])
    : TEXT[head][lang];
  const lines = offered.map((person, index) => `${index + 1} · ${nameFor(person, lang)}`);
  return [first, ...lines, TEXT.none[lang]].join("\n");
}

const DECLINE_WORDS = new Set(["0", "none", "none of these", "אף אחת", "אף אחת מהאפשרויות", "אף אחד", "אף אחד מאלה"]);
const NUMBER_ANSWER = /^\s*(\d{1,3})\s*[.)·:]?\s*$/;

interface OpenPrompt {
  tripId: string;
  alias: string;
  address: string;
  subject: string;
  offered: Traveller[];
  expiresAt: number;
  misses: number;
  lang: Lang;
}

export interface IdentityPromptDeps {
  db: pg.Pool;
  client: WhatsAppClient;
  state: BridgeStateTracker;
  ledger: WhatsAppMessageLedger;
  site: SenderSite;
  presence: WhatsAppPresence;
  /** Told a claim just changed who the site knows, so the relay's cached site settings for the trip are dropped. */
  dropTripConfig?: (tripId: string) => void;
  now?: () => number;
  log?: (line: string) => void;
}

export class WhatsAppIdentityPrompt {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly open = new Map<string, OpenPrompt>();
  private readonly groupLastAt = new Map<string, number>();
  private readonly quiet = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: IdentityPromptDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  /** Waits for the triggers started so far (tests; the loop never waits). */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private async both(tripId: string): Promise<boolean> {
    const { presence } = this.deps;
    return (await presence.switchOn(tripId, IDENTITY_LINK_SWITCH)) && (await presence.switchOn(tripId, IDENTITY_PROMPT_SWITCH));
  }

  // ── The trigger ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * A sighting from a sender who may need asking. Runs on its OWN promise: the message's turn never waits for it and a failure is one
   * fixed log line. `written` is the sighting's database write (the row the limits live on), or null when the throttle absorbed it.
   */
  maybePrompt(input: { tripId: string; alias: string; address: string; senderId: string; messageId: string; displayName: string | null; written: Promise<void> | null }): void {
    const quietKey = `${input.tripId}\u0000${input.senderId}`;
    const now = this.now();
    // Cheap, in memory, before anything else: a person recently looked at, or a group that has just been asked something.
    if ((this.quiet.get(quietKey) ?? 0) > now) return;
    if (now - (this.groupLastAt.get(input.alias) ?? 0) < PROMPT_GROUP_GAP_MS) return;
    if (!MESSAGE_ID.test(input.messageId)) return;
    const running: Promise<void> = this.trigger(input)
      .catch((error) => { this.log(structuredLog("warn", "whatsapp.identity_prompt_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })); })
      .finally(() => { this.pending.delete(running); });
    this.pending.add(running);
  }

  private hush(tripId: string, senderId: string, ms = QUIET_MS): void {
    this.quiet.set(`${tripId}\u0000${senderId}`, this.now() + ms);
    while (this.quiet.size > MAX_OPEN * 10) this.quiet.delete(this.quiet.keys().next().value as string);
  }

  private async trigger(input: { tripId: string; alias: string; address: string; senderId: string; messageId: string; displayName: string | null; written: Promise<void> | null }): Promise<void> {
    const { db, site } = this.deps;
    if (!(await this.both(input.tripId))) return this.hush(input.tripId, input.senderId);
    if (input.written) await input.written;
    // The person's own row: not decided, not blocked, not asked in the last 24 hours. The claim of this slot is ONE statement, so two
    // messages of the same person at once cannot both be asked.
    const at = new Date(this.now());
    const slot = await db.query<{ id: string }>(
      `UPDATE control_plane.whatsapp_chat_presence p
          SET last_prompt_at = $3, prompt_count = LEAST(p.prompt_count + 1, 1000000)
        WHERE p.trip_id = $1 AND p.sender_id = $2 AND p.state IN ('seen', 'left')
          AND (p.blocked_until IS NULL OR p.blocked_until < $3)
          AND (p.last_prompt_at IS NULL OR p.last_prompt_at <= $4)
          AND NOT EXISTS (SELECT 1 FROM control_plane.trip_person_links l WHERE l.trip_id = p.trip_id AND l.platform = 'whatsapp' AND l.telegram_user_id = p.sender_id)
        RETURNING p.id`,
      [input.tripId, input.senderId, at, new Date(at.getTime() - PROMPT_PERSON_GAP_MS)],
    );
    if (slot.rows.length === 0) return this.hush(input.tripId, input.senderId);
    // Nothing to offer, or a roster that cannot be read, is a prompt that is NOT sent (fail closed); the slot is given back.
    const give = async () => {
      await db.query("UPDATE control_plane.whatsapp_chat_presence SET last_prompt_at = NULL, prompt_count = GREATEST(prompt_count - 1, 0) WHERE id = $1", [slot.rows[0]!.id]).catch(() => undefined);
      this.hush(input.tripId, input.senderId);
    };
    const roster = await site.roster(input.tripId);
    if (!roster) return give();
    // The site's decisions come first (F1, F2): a sender an organizer marked "not a member" there is never asked (and the control plane's
    // row is brought into line at once), and a traveller the site already holds for another sender is not offered. A site that cannot be
    // read, or answers anything but its list, is a prompt that is not sent.
    const decisions = siteDecisions(await site.senders(input.tripId));
    if (!decisions) return give();
    if (decisions.ignored.has(input.senderId)) {
      await markSiteIgnored(db, input.tripId, input.senderId).catch(() => undefined);
      return this.hush(input.tripId, input.senderId, PROMPT_DECLINE_MS);
    }
    // Members only: an organizer, an owner or a secondary organizer is never offered in the group (D5, AC-9).
    const eligible = (await unlinkedTravellers(db, input.tripId, roster)).filter((person) => person.role === "member" && !decisions.held.has(person.username));
    if (eligible.length === 0) return give();
    const lang = await tripLanguage(db, input.tripId);
    const sorted = [...eligible].sort((a, b) => fold(nameFor(a, lang)).localeCompare(fold(nameFor(b, lang))));
    const guess = suggestTraveller(input.displayName, null, sorted);
    const suggested = guess ? sorted.find((person) => person.username === guess.username) ?? null : null;
    const offered = (suggested ? [suggested, ...sorted.filter((person) => person !== suggested)] : sorted).slice(0, MAX_OFFERED).map(({ username, name, nameEn }) => ({ username, name, nameEn }));
    // Reserved before the send, so a second trigger in the same group right now sees it.
    this.groupLastAt.set(input.alias, this.now());
    const sent = await this.send(input.address, input.alias, input.messageId, promptText(lang, offered, suggested ? { username: suggested.username, name: suggested.name, nameEn: suggested.nameEn } : null));
    if (!sent) return give();
    this.remember(sent, { tripId: input.tripId, alias: input.alias, address: input.address, subject: input.senderId, offered, expiresAt: this.now() + PROMPT_TTL_MS, misses: 0, lang });
    this.log(structuredLog("info", "whatsapp.identity_prompt_sent", { offered: offered.length, suggested: suggested !== null }));
  }

  private async send(address: string, alias: string, replyTo: string, text: string): Promise<string | null> {
    const { client, state, ledger } = this.deps;
    const result = await client.send({ chatId: address, text, replyTo });
    if (!result.ok) {
      if (result.reason === "unavailable") state.observe(result.state ?? "unavailable", "outbound");
      return null;
    }
    state.observe("connected", "outbound");
    ledger.noteSent(alias, result.value.messageId);
    return result.value.messageId;
  }

  private remember(messageId: string, prompt: OpenPrompt): void {
    const key = `${prompt.alias}\u0000${messageId}`;
    this.open.set(key, prompt);
    while (this.open.size > MAX_OPEN) this.open.delete(this.open.keys().next().value as string);
  }

  // ── The reply ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Is this message the answer to an open prompt? True when this module took it (so the companion's gate never sees "2"), false for
   * everything else. A message that does not quote a prompt of this process costs one map lookup. Never throws.
   */
  async consume(input: { tripId: string; alias: string; address: string; senderId: string; messageId: string; quotedMessageId: string | undefined; text: string }): Promise<boolean> {
    try {
      if (!input.quotedMessageId) return false;
      const key = `${input.alias}\u0000${input.quotedMessageId}`;
      const prompt = this.open.get(key);
      if (!prompt || prompt.tripId !== input.tripId) return false;
      if (prompt.expiresAt <= this.now()) { this.open.delete(key); return false; }
      if (!(await this.both(prompt.tripId))) { this.open.delete(key); return false; }
      // A reply from anyone else is consumed WITHOUT an answer and writes nothing (AC-12): the prompt is for its subject alone.
      if (prompt.subject !== input.senderId) return true;
      await this.answer(key, prompt, input);
      return true;
    } catch (error) {
      this.log(structuredLog("warn", "whatsapp.identity_reply_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
      return true;
    }
  }

  private async answer(key: string, prompt: OpenPrompt, input: { senderId: string; messageId: string; text: string }): Promise<void> {
    const { db } = this.deps;
    const reply = (text: string) => this.send(prompt.address, prompt.alias, input.messageId, text);
    const text = input.text.trim();
    // R2: the site's organizer may have marked this sender "not a member" while the prompt was open. Then nothing is answered, no list is
    // posted and no claim is tried: the prompt is closed, this database's row follows the site, and the sender is not asked again. A site
    // that cannot be read is no decision either way (the claim below fails closed on its own), so it falls through.
    if (await this.siteIgnored(prompt.tripId, input.senderId)) { this.open.delete(key); return; }
    if (DECLINE_WORDS.has(fold(text))) {
      this.open.delete(key);
      await this.block(prompt.tripId, input.senderId, PROMPT_DECLINE_MS);
      return;
    }
    let username: string | null = null;
    const number = NUMBER_ANSWER.exec(text);
    if (number) {
      const index = Number(number[1]);
      if (index === 0) { this.open.delete(key); await this.block(prompt.tripId, input.senderId, PROMPT_DECLINE_MS); return; }
      if (index >= 1 && index <= prompt.offered.length) username = prompt.offered[index - 1]!.username;
    } else {
      username = matchTyped(text, prompt.offered);
    }
    if (!username) {
      prompt.misses += 1;
      this.open.delete(key);
      if (prompt.misses >= MAX_MISSES) { await this.block(prompt.tripId, input.senderId, PROMPT_DECLINE_MS); return; }
      const sent = await reply(promptText(prompt.lang, prompt.offered, null, "noMatch"));
      if (sent) this.remember(sent, { ...prompt, expiresAt: this.now() + PROMPT_TTL_MS });
      return;
    }
    const claimed = await claimWhatsAppTraveller(
      { db, site: this.deps.site, log: this.log },
      { tripId: prompt.tripId, senderId: input.senderId, username, via: GROUP_MEMBERSHIP, selfClaim: true, now: new Date(this.now()) },
    );
    if (claimed.ok) {
      this.open.delete(key);
      await reply(TEXT.thanks[prompt.lang]);
      // The same sender's repeat of a claim already made is thanked again and nothing else is done a second time.
      if (claimed.already) return;
      const title = await db.query<{ title: string | null }>("SELECT coalesce(title, destination_label) AS title FROM control_plane.trips WHERE id = $1", [prompt.tripId]).then((r) => r.rows[0]?.title ?? null).catch(() => null);
      await noticeOrganizersOfClaim(db, { tripId: prompt.tripId, displayName: claimed.previousName, traveller: nameFor(prompt.offered.find((p) => p.username === username)!, prompt.lang), language: prompt.lang, tripTitle: title })
        .catch((error) => this.log(structuredLog("warn", "whatsapp.identity_notice_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })));
      this.deps.dropTripConfig?.(prompt.tripId);
      this.log(structuredLog("info", "whatsapp.identity_claimed", {}));
      return;
    }
    // The site marked them between the check above and the write (or the control plane's own row says so): the same silence.
    if (claimed.reason === "ignored") { this.open.delete(key); await this.settleIgnored(prompt.tripId, input.senderId); return; }
    if (claimed.reason === "taken" || claimed.reason === "refused" || claimed.reason === "not_found") {
      // Someone else got there first, or the name is no longer one that may be claimed: the refreshed list, or nothing if none is left.
      this.open.delete(key);
      // A taken answer is a MISS like a wrong one (F2): three of them end it, so one person cannot make the bot post the list again and again.
      prompt.misses += 1;
      if (prompt.misses >= MAX_MISSES) { await this.block(prompt.tripId, input.senderId, PROMPT_DECLINE_MS); return; }
      const roster = await this.deps.site.roster(prompt.tripId);
      const decisions = siteDecisions(await this.deps.site.senders(prompt.tripId));
      const eligible = roster && decisions ? (await unlinkedTravellers(db, prompt.tripId, roster)).filter((person) => person.role === "member" && !decisions.held.has(person.username)) : [];
      if (eligible.length === 0) { await reply(TEXT.cantCheck[prompt.lang]); return; }
      const offered = eligible.slice(0, MAX_OFFERED).map(({ username: u, name, nameEn }) => ({ username: u, name, nameEn }));
      const sent = await reply(promptText(prompt.lang, offered, null, "taken"));
      if (sent) this.remember(sent, { ...prompt, offered, expiresAt: this.now() + PROMPT_TTL_MS });
      return;
    }
    // The site or the roster could not be reached: nothing was written, the prompt stays open, the person is told to try again.
    await reply(TEXT.cantCheck[prompt.lang]);
  }

  /** Whether the trip site's list marks this sender "not a member"; when it does, the row here follows and the person is hushed for a week. */
  private async siteIgnored(tripId: string, senderId: string): Promise<boolean> {
    const decisions = siteDecisions(await this.deps.site.senders(tripId));
    if (!decisions?.ignored.has(senderId)) return false;
    await this.settleIgnored(tripId, senderId);
    return true;
  }

  private async settleIgnored(tripId: string, senderId: string): Promise<void> {
    await markSiteIgnored(this.deps.db, tripId, senderId).catch(() => undefined);
    this.hush(tripId, senderId, PROMPT_DECLINE_MS);
  }

  private async block(tripId: string, senderId: string, ms: number): Promise<void> {
    await this.deps.db.query(
      "UPDATE control_plane.whatsapp_chat_presence SET blocked_until = $3 WHERE trip_id = $1 AND sender_id = $2",
      [tripId, senderId, new Date(this.now() + ms)],
    );
    this.hush(tripId, senderId, ms);
  }
}
