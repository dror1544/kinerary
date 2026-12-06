/**
 * The words of the organizer's notice for a self-made Telegram link (docs/specs/sprint-9/x-telegram-identity-link.md, D6), in a module of
 * its own so the outbox dispatcher can word the notice WITHOUT importing the relay (a boundary pinned by plan-change-boundary.test.ts).
 * The payload is a first name, a handle and a traveller's name: never a Telegram id or a chat id. The Hebrew is a DRAFT owed a native review.
 */
export const IDENTITY_NOTICE_TYPE = "telegram_identity_claim_notice";

const NOTICE = {
  en: "{who} linked themselves as {traveller} from the trip's group. Not them? Release it on the trip page.",
  he: "{who} קישר/ה את עצמו/ה בתור {traveller} מקבוצת הטיול. לא הוא/היא? אפשר לשחרר את הקישור בעמוד הטיול.",
} as const;

export function identityClaimNoticeText(payload: Record<string, unknown>): string | null {
  const first = typeof payload.first_name === "string" && payload.first_name.trim() ? payload.first_name.trim().slice(0, 40) : null;
  const handle = typeof payload.username === "string" && /^[A-Za-z0-9_]{1,32}$/.test(payload.username) ? payload.username : null;
  const traveller = typeof payload.traveller === "string" && payload.traveller.trim() ? payload.traveller.trim().slice(0, 120) : null;
  if (!traveller) return null;
  const lang = payload.language === "he" ? "he" : "en";
  const who = first ? (handle ? `${first} (@${handle})` : first) : handle ? `@${handle}` : (lang === "he" ? "מישהו" : "Someone");
  return NOTICE[lang].split("{who}").join(who).split("{traveller}").join(traveller);
}
