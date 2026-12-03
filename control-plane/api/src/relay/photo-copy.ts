/**
 * The words the relay says itself about trip photos (docs/specs/sprint-9/x-trip-photos-and-moments.md, Part B).
 *
 * Relay-owned, in English and Hebrew, and nothing here is a model's. Kept in the relay (not in intake-copy.ts) because it is
 * said by the relay's photo path and by nothing else; a language it does not have reads as English.
 *
 * Hebrew is written without gendered verbs for the bot, because the bot's own grammatical gender is the trip's choice and the
 * relay does not know it.
 */

export type PhotoLanguage = "en" | "he";

export function photoLanguage(value: unknown): PhotoLanguage {
  return value === "he" ? "he" : "en";
}

const TEXT = {
  /** L2: said once in the group when automatic saving is on. */
  autosaveNotice: {
    en: "I save photos posted here to the trip album. An organizer can turn this off in the trip settings.",
    he: "תמונות שמפורסמות כאן נשמרות באלבום של הטיול. מארגן יכול לכבות את זה בהגדרות הטיול.",
  },
  /** A save request and no photo in the window. */
  windowEmpty: {
    en: "I can only reach photos from the last half hour, and I haven't seen any in that time.",
    he: "אפשר לשמור רק תמונות מחצי השעה האחרונה, ולא ראיתי תמונות בזמן הזה.",
  },
  /** A save request for a photo older than the window. */
  windowPast: {
    en: "I can only reach photos from the last half hour, and that one is older.",
    he: "אפשר לשמור רק תמונות מחצי השעה האחרונה, והתמונה הזאת ישנה יותר.",
  },
  /** Every photo asked for is already in the album. */
  alreadySaved: {
    en: "Those photos are already in the trip album.",
    he: "התמונות האלה כבר באלבום של הטיול.",
  },
  /** A request accepted: `{n}` photos are being saved. */
  saving: {
    en: "Saving {n} to the trip album.",
    he: "שומר {n} באלבום של הטיול.",
  },
  savingOne: {
    en: "Saving it to the trip album.",
    he: "שומר את התמונה באלבום של הטיול.",
  },
  /** A photo in a private chat with no words: one question. */
  askDm: {
    en: "Add it to the trip album?",
    he: "להוסיף את התמונה לאלבום של הטיול?",
  },
  /** A photo (or the first of a batch) sent to the companion in WhatsApp: saved at once, with no model turn. */
  dmSaved: {
    en: "Saving your photos to the trip album.",
    he: "שומר את התמונות באלבום של הטיול.",
  },
  /** The same, for photos with no words: the one question that follows. */
  dmSavedAsk: {
    en: "Saving your photos to the trip album. Want a caption for them? Send it now, or say no.",
    he: "שומר את התמונות באלבום של הטיול. רוצים להוסיף להן כיתוב? אפשר לשלוח אותו עכשיו, או לענות לא.",
  },
  dmCaptionAdded: { en: "Added the caption to the photos.", he: "הכיתוב נוסף לתמונות." },
  dmCaptionSkipped: { en: "OK, no caption.", he: "בסדר, בלי כיתוב." },
  dmCaptionFailed: {
    en: "The photos are saved, but I couldn't add the caption.",
    he: "התמונות נשמרו, אבל לא הצלחתי להוסיף את הכיתוב.",
  },
  /** "No" to the question above. */
  declinedDm: {
    en: "OK, I won't save it.",
    he: "בסדר, לא אשמור אותה.",
  },
  /** The Save button on a drafted moment, and its answers. */
  saveButton: { en: "Save", he: "שמור" },
  tapSaved: { en: "Saving the moment.", he: "שומר את הרגע." },
  tapExpired: {
    en: "That draft is no longer waiting for an answer.",
    he: "הטיוטה הזאת כבר לא ממתינה לתשובה.",
  },
  tapNotMember: {
    en: "Only people on the trip can save this.",
    he: "רק מי שבטיול יכול לשמור את זה.",
  },
  tapUnavailable: {
    en: "I can't save that right now.",
    he: "אי אפשר לשמור את זה כרגע.",
  },
} as const;

export type PhotoTextKey = keyof typeof TEXT;

export function photoText(key: PhotoTextKey, language: PhotoLanguage): string {
  return TEXT[key][language];
}

/**
 * #699 L5 (docs/specs/sprint-9/699-user-photo-library.md): the once-only notice, said with where the photos also go. When the trip's
 * owner has a photo library and the trip syncs to it, the line tells the group that photos are ALSO copied to the owner's library, by
 * the owner's display name; an organizer can turn the sync off. With no name (no library, sync off, nothing known) it is exactly
 * `autosaveNotice`, so the caller can pass whatever it knows and never says a thing it does not.
 *
 * The name is the owner's own display name as the site shows it. It is cut to one short line with no control or direction
 * characters, because it lands in a chat message.
 */
export function autosaveNoticeWithLibrary(ownerName: string | null | undefined, language: PhotoLanguage): string {
  const name =
    typeof ownerName === "string"
      ? ownerName
          .replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60)
          .trim()
      : "";
  if (!name) return TEXT.autosaveNotice[language];
  return language === "he"
    ? `תמונות שמפורסמות כאן נשמרות באלבום של הטיול, ומועתקות גם לספריית התמונות של ${name}. מארגן יכול לכבות את זה בהגדרות הטיול.`
    : `I save photos posted here to the trip album, and they are also copied to ${name}'s photo library. An organizer can turn this off in the trip settings.`;
}

export function savingText(count: number, language: PhotoLanguage): string {
  if (count === 1) return TEXT.savingOne[language];
  const noun = language === "he" ? `${count} תמונות` : `${count} photos`;
  return TEXT.saving[language].replace("{n}", () => noun);
}
