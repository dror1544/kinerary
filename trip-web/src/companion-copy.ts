// The old async Companion pages' sentences about the bot, spoken like the chat (docs/specs/sprint-9/x-web-group-chat.md, D12; Dror, 2026-12-10:
// "make same as others"). One place for all three pages (CompanionPanel, CompanionOrganizerTools, CompanionTasks), so they cannot drift apart.
//
// Nothing here holds state. The `bot` is the one App.tsx builds for the chat (`botWho(...)`) and is passed down; every string is derived from it
// on each render. With no name the generic words stay: the English ones exactly as these pages always had them, the Hebrew ones "הבוט" (never
// "העוזר"). Hebrew verbs about the bot take the feminine form for a named female bot only (`heBot`); where the page itself is the subject
// ("ממתין", "אפשר לבקש", "יש לפתוח": infinitives and impersonal forms, Dror 2026-12-07) the verb is not inflected by the bot's gender. Hebrew here is flagged for a native review.

import { enName, heBot, heFrom, heName, heTo, type BotWho } from "./chat-bot-copy";

export type CompanionLang = "he" | "en";

export function companionCopy(lang: CompanionLang, bot: BotWho) {
  const he = lang === "he";
  const en = enName(bot);
  const named = !!bot.name;
  return {
    /** "Saved. Waiting for {name} to reply." */
    saved: he ? `נשמר. ממתין לתשובת ${heName(bot)}.` : `Saved. Waiting for ${en} to reply.`,
    /** The command that binds a group has expired, or never existed. */
    noCommand: he ? `אין פקודת חיבור פעילה. אפשר לבקש ${heFrom(bot)} בפרטי פקודה חדשה.` : `No active connection command. Ask ${en} privately for a new one.`,
    /** The bot's inbox is not being read. Three Hebrew forms follow the gender: אינו/אינה, בודק/בודקת, יחזור/תחזור. */
    inboxOff: he
      ? `${heName(bot)} ${heBot(bot, "אינו בודק", "אינה בודקת")} כרגע הודעות באתר. אפשר להשאיר שאלה לזמן שבו ${heName(bot)} ${heBot(bot, "יחזור", "תחזור")}.`
      : `${enName(bot, true)} is not checking website messages right now. You can leave a question for when ${named ? bot.name : "it"} returns.`,
    /** Under a question nobody has answered yet. */
    waiting: he ? `ממתין ${heTo(bot)}` : `Waiting for ${en}`,
    /** The send button. English with no name stays "Send to companion", without an article, as it always was. */
    send: he ? `שליחה ${heTo(bot)}` : named ? `Send to ${bot.name}` : "Send to companion",
    /** The link to the bot's own private Telegram chat. */
    privateChat: he ? `שיחה פרטית עם ${heName(bot)}` : named ? `Private chat with ${bot.name}` : "Private companion chat",
    /** The scheduled-updates gear. */
    settings: he ? `הגדרות ${heName(bot)}` : named ? `${bot.name} settings` : "Companion settings",
    /** The organizer page's section heading. */
    heading: he ? `${heName(bot)} וטלגרם` : named ? `${bot.name} and Telegram` : "Companion and Telegram",
    /** "To get a new group connection command, open the private chat with {name} and send" — followed by `/group`. */
    groupCommandOpen: he
      ? `לקבלת פקודת חיבור חדשה לקבוצה, יש לפתוח את השיחה הפרטית עם ${heName(bot)} ולשלוח`
      : `To get a new group connection command, open the private ${named ? `chat with ${bot.name}` : "companion chat"} and send`,
    /** Follows `/group`. The English with no name keeps "The bot", as it always did; Hebrew "יחזיר"/"תחזיר" follows the gender. */
    groupCommandReturns: he
      ? `${heName(bot)} ${heBot(bot, "יחזיר", "תחזיר")} את הפקודה של הטיול להדבקה בקבוצה.`
      : `${named ? bot.name : "The bot"} returns the trip-specific command to paste into your group.`,
  };
}
