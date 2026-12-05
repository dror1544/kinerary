/**
 * Product news, in the bot's private chat (slice S6): the way a person says STOP, and the way a member says yes.
 *
 * `/news on` and `/news off` are the member opt-in and an opt-out that does not need a mail. They were chosen over a site toggle because a
 * member's only door we already know is their own Telegram (the control plane has no address for them), the router already answers
 * `/trips` and `/switch` the same way, and a command needs no page, no login and no new surface to defend.
 *
 * `STOP` is NARROW on purpose, because a bare word in a chat is also an ordinary reply:
 *   - the whole message, trimmed and case-folded, is exactly `stop`; "stop the car", "please stop" and `/stop` are not;
 *   - in a PRIVATE chat, from a verified sender;
 *   - the chat is not in an interview (the caller checks the route first: an interview's own "stop" belongs to the interviewer);
 *   - and the sender was SENT a product-news direct message in the last 7 days AND is currently in for Telegram product news (their own
 *     yes, or an organizer who has not said out). Anyone else's "STOP" (someone who already opted out, or who only owns a sign-up draft)
 *     passes through untouched, so the word keeps every other meaning it has.
 * relay-product-news-db.test.ts pins both directions.
 */
import type pg from "pg";
import { isOrganizerMembership, loadConsentFacts, loadMemberships, setConsent, userIdsForTelegramSender } from "../announcements.js";

export const STOP_WINDOW_DAYS = 7;

export const isStopWord = (text: string): boolean => text.trim().toLowerCase() === "stop";

const T = {
  stopped: { en: "Done. You will not get product news here any more. Send /news on if you change your mind.", he: "בוצע. לא תקבלו כאן עוד עדכוני מוצר. אם תשנו את דעתכם, שלחו /news on." },
  on: { en: "Done. You will get Kinerary product news here, a few times a year at most. Send /news off or reply STOP to stop it.", he: "בוצע. תקבלו כאן עדכוני מוצר של Kinerary, לכל היותר כמה פעמים בשנה. כדי להפסיק שלחו /news off או השיבו STOP." },
  off: { en: "Done. You will not get product news here.", he: "בוצע. לא תקבלו כאן עדכוני מוצר." },
  unknown: { en: "I cannot tell which Kinerary account this chat belongs to yet, so I have not changed anything.", he: "עדיין לא ברור לי לאיזה חשבון Kinerary הצ'אט הזה שייך, לכן לא שיניתי דבר." },
  help: { en: "Product news: send /news on to get it here, or /news off to stop it.", he: "עדכוני מוצר: שלחו /news on כדי לקבל אותם כאן, או /news off כדי להפסיק." },
} as const;

/** What to say back, or null when this message is not ours (the caller carries on as if this code did not exist). */
export async function answerProductNews(
  db: pg.Pool,
  input: { kind: "stop" | "command"; argument: string | null; senderId: string; language: "he" | "en" },
): Promise<string | null> {
  const say = (key: keyof typeof T) => T[key][input.language];
  const users = await userIdsForTelegramSender(db, input.senderId);
  if (input.kind === "stop") {
    if (users.length === 0) return null;
    // STOP is ours only as the reply to product news: the sender was messaged within the window AND is, right now, in for Telegram
    // product news (by their own yes, or as an organizer who has not said out). Anyone else's STOP, including that of someone who
    // already opted out or only owns a sign-up draft, is an ordinary word for the companion.
    const recent = await db.query(
      `SELECT 1 FROM control_plane.announcement_deliveries
        WHERE user_id = ANY($1) AND channel = 'telegram_dm' AND result = 'sent' AND sent_at > now() - make_interval(days => $2) LIMIT 1`,
      [users, STOP_WINDOW_DAYS]);
    if (recent.rowCount !== 1) return null;
    const facts = await loadConsentFacts(db, users);
    const memberships = await loadMemberships(db, users);
    const currentlyIn = users.some((userId) => {
      const f = facts.get(userId)?.telegram_dm;
      if (!f || f.explicit === "out" || f.siblingOut) return false;
      return f.explicit === "in" || (memberships.get(userId) ?? []).some(isOrganizerMembership);
    });
    if (!currentlyIn) return null;
    for (const userId of users) await setConsent(db, userId, "telegram_dm", "out", "stop_reply");
    return say("stopped");
  }
  const argument = (input.argument ?? "").trim().toLowerCase();
  if (argument !== "on" && argument !== "off") return say("help");
  if (users.length === 0) return say("unknown");
  // In a private chat the chat id IS the sender's own id (identity.ts isPrivateChatId): it is kept with a yes, as the place to write to.
  for (const userId of users) await setConsent(db, userId, "telegram_dm", argument === "on" ? "in" : "out", "news_command", input.senderId);
  return say(argument === "on" ? "on" : "off");
}
