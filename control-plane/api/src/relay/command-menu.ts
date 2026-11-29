/**
 * The typed-command menu Telegram draws behind the ⌘ button — the router's
 * own commands, and nothing else.
 *
 * WHY IT EXISTS. On 2026-09-13 a family group's menu listed some sixty Hermes
 * commands (/new, /model, /restart, /approve …), registered by a Hermes gateway
 * back when it polled this bot directly. Telegram keeps a menu until somebody
 * replaces it, and under the relay nobody did. So the menu offered commands the
 * router refuses by design — a command never reaches a gateway, with ONE
 * exception since 2026-11-28 (below) — and did not show /name, the one command
 * that renames the assistant.
 *
 * /new IS THAT EXCEPTION, and it is in every scope: on a chat bound to a trip the
 * relay hands it to the companion's gateway, which starts that sender's
 * conversation afresh (relay/start-fresh.ts). A menu is per scope, not per chat,
 * so a private chat that is still an interview or has no trip yet also lists it;
 * there the router answers it itself ("not a command I handle"), and nothing
 * reaches the interviewer. `/reset` is accepted as the same command and is not
 * listed: one name in the menu, not two for one action.
 *
 * SCOPED. Groups get a menu too, not only private chats: leaving a group's
 * menu alone is exactly what kept Hermes's list there. /group, /trips and
 * /switch appear only outside groups — /group mints a binding token in the
 * organizer's DM, /trips would list trips the rest of the room has no claim
 * to, and a group's binding is the family's, not one member's to /switch.
 * /proactive is the opposite case: it appears in groups only, being one group's
 * preference, set there by the trip's organizer.
 *
 * /app is in EVERY menu once the Mini App is ready, and in none before: the "Open
 * trip" button is the same fixed message for the chat's own trip wherever it is
 * asked (a group's, or a private chat's), and it grants nothing - the Mini App
 * decides who may open the trip (#443). Republished when readiness flips.
 *
 * `/start` is deliberately absent. Telegram surfaces its own Start button, and
 * a menu entry for a command that does nothing without a token is a dead end.
 * `/done` is absent too: it means something only mid-interview.
 *
 * LOCALISED, like the replies. Telegram prefers a language's own list over the
 * unlabelled default, so `en` and `he` are published explicitly too — which
 * also overwrites any language-specific list a previous owner left behind.
 *
 * /trips and /switch arrived from PR #47, whose menu this one absorbed by
 * union — same module, same signature, their commands added to the private list.
 */
import { structuredLog } from "../redaction.js";
import type { TelegramClient } from "./telegram-api.js";

export interface CommandMenu {
  scope: "default" | "all_private_chats" | "all_group_chats";
  /** Absent for the unlabelled default a client with any other locale sees. */
  languageCode?: "en" | "he";
  commands: { command: string; description: string }[];
}

const DESCRIPTIONS = {
  en: {
    help: "What I can do",
    name: "Show or change my name",
    new: "Start a fresh conversation with me",
    app: "Open the trip in the Telegram app",
    proactive: "How much I join the conversation (1-3)",
    group: "Connect me to your family group",
    trips: "Your trips, and which one this chat is on",
    switch: "Point this chat at a different trip",
  },
  he: {
    help: "מה אני יודע לעשות",
    name: "להציג או לשנות את השם שלי",
    new: "להתחיל איתי שיחה חדשה",
    app: "לפתוח את הטיול באפליקציה בטלגרם",
    proactive: "רמת המעורבות שלי בשיחה (1–3)",
    group: "לחבר אותי לקבוצה המשפחתית",
    trips: "להציג את הטיולים שלך ולאיזה מהם הצ׳אט הזה מחובר",
    switch: "לחבר את הצ׳אט הזה לטיול אחר",
  },
} as const;

/**
 * Every menu the router publishes: three scopes, for the default, en and he.
 *
 * `/app` is in them only when the Mini App is READY for the bot
 * (`tripApp: true`, relay/trip-app-readiness.ts): a menu entry for a command
 * that answers "not available yet" is a dead end. Default: not ready, i.e. the
 * menus as they were before #443.
 */
export function routerCommandMenus(options: { tripApp?: boolean } = {}): CommandMenu[] {
  const menus: CommandMenu[] = [];
  for (const languageCode of [undefined, "en", "he"] as const) {
    const text = DESCRIPTIONS[languageCode ?? "en"];
    const everywhere = [
      { command: "help", description: text.help },
      { command: "name", description: text.name },
      { command: "new", description: text.new },
      ...(options.tripApp === true ? [{ command: "app", description: text.app }] : []),
    ];
    const privateChat = [
      ...everywhere,
      { command: "group", description: text.group },
      { command: "trips", description: text.trips },
      { command: "switch", description: text.switch },
    ];
    menus.push(
      { scope: "default", languageCode, commands: privateChat },
      { scope: "all_private_chats", languageCode, commands: privateChat },
      // /proactive is a preference of one GROUP, set there by the organizer; in a
      // private chat it only says so, which is not worth a menu entry.
      {
        scope: "all_group_chats",
        languageCode,
        commands: [...everywhere, { command: "proactive", description: text.proactive }],
      },
    );
  }
  return menus;
}

/**
 * Publishes every menu. Called ONCE at relay boot, not per message: Telegram
 * rate-limits these, and the list only changes when this file does.
 *
 * NEVER FATAL. A failed publish leaves a stale menu over a fully working
 * command surface; failing startup over it would trade a cosmetic gap for an
 * outage. Returns whether every call succeeded.
 */
export async function publishCommandMenu(
  telegram: TelegramClient,
  log: (line: string) => void = () => {},
  options: { tripApp?: boolean } = {},
): Promise<boolean> {
  if (!telegram.setMyCommands) {
    log(structuredLog("info", "relay.command_menu_unsupported", {}));
    return false;
  }
  let published = 0;
  let failed = 0;
  for (const menu of routerCommandMenus(options)) {
    let ok = false;
    try {
      ok = await telegram.setMyCommands({
        commands: menu.commands,
        scope: { type: menu.scope },
        ...(menu.languageCode ? { languageCode: menu.languageCode } : {}),
      });
    } catch {
      // A network fault — counted, still not worth an outage.
    }
    if (ok) published += 1;
    else failed += 1;
  }
  log(structuredLog(failed ? "warn" : "info", "relay.command_menu_published", { published, failed, trip_app: options.tripApp === true }));
  return failed === 0;
}
