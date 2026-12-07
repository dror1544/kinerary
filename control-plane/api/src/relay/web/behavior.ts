/**
 * The web room's "Bot behavior" (docs/specs/sprint-9/x-web-group-chat.md, D11): how the companion takes part in the trip site's chat
 * room. The site holds the setting (an organizer writes it) and says it on every page of the relay's poll; the relay never stores it.
 *
 *   default  the room as it has always been. "Ask companion" on is a turn, off is overheard context and never anything else.
 *   judge    like a Telegram or WhatsApp group at level 3: a message with the switch off goes to the group judge, and a YES is forwarded
 *            (with the conversation mark, so the companion may stay silent). The switch on is an explicit turn as before.
 *   quiet    like level 1: no judge, no window. A message with the switch off reaches the companion only by the assistant's name or an
 *            @mention (the gate's own explicit-address rule). The switch on is an explicit turn as before.
 *
 * FAIL SAFE (CLAUDE.md: unrecognised resolves to the most restrictive option). A value that is ABSENT (a site from before the setting,
 * a stored NULL) is `default`: existing trips are unchanged. A value that is PRESENT and not one of the three is `quiet`. The site
 * resolves the same way before it serves the value (`server/trip-chat.js` `resolveBotBehavior`) and the browser again on its side
 * (`trip-web/src/chat-api.ts`); the three copies are pinned by a test each.
 */
export const BOT_BEHAVIORS = ["default", "judge", "quiet"] as const;
export type BotBehavior = (typeof BOT_BEHAVIORS)[number];

export function resolveBotBehavior(value: unknown): BotBehavior {
  if (value === undefined || value === null) return "default";
  return value === "default" || value === "judge" || value === "quiet" ? value : "quiet";
}
