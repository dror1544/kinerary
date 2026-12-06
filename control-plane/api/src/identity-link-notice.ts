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

/**
 * The organizer's notice for a WhatsApp sender who linked themselves from the trip's group (docs/specs/sprint-9/x-whatsapp-identity-link.md,
 * Behaviour 5). Same home and same reason as the Telegram one above: the outbox dispatcher words it without importing the relay.
 * The payload is the display name the person chose (shown as TEXT, never acted on), a traveller's name and the trip's language: never a
 * number, an id or a chat. The Hebrew is a DRAFT owed Dror's copy review and is written without a masculine or feminine verb or pronoun
 * form (an impersonal sentence about the link, not about "him" or "her").
 */
export const WHATSAPP_IDENTITY_NOTICE_TYPE = "whatsapp_identity_claim_notice";

const WHATSAPP_NOTICE = {
  en: "{who} (WhatsApp) linked themselves as {traveller} from the trip's group. Not them? Release it on the trip page.",
  he: "בקבוצת הטיול נוצר קישור בין {who} (וואטסאפ) לבין {traveller}. לא נכון? אפשר לשחרר את הקישור בעמוד הטיול.",
} as const;

export function whatsappIdentityNoticeText(payload: Record<string, unknown>): string | null {
  const traveller = typeof payload.traveller === "string" && payload.traveller.trim() ? payload.traveller.trim().slice(0, 120) : null;
  if (!traveller) return null;
  const lang = payload.language === "he" ? "he" : "en";
  // A WhatsApp display name is whatever the person typed: one line, no control characters, bounded, and never a number (the relay has
  // already dropped a name that is only digits; this is the second layer for a payload from anywhere else).
  const raw = typeof payload.display_name === "string" ? payload.display_name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64) : "";
  const named = raw && !/\p{Nd}{7,}/u.test(raw) ? raw : null;
  const who = named ?? (lang === "he" ? "מישהו" : "Someone");
  return WHATSAPP_NOTICE[lang].split("{who}").join(who).split("{traveller}").join(traveller);
}
