/**
 * Organizer-facing copy for the intake, in the languages the interview speaks.
 *
 * TWO PROBLEMS, ONE FILE.
 *
 * 1. `INTAKE_QUESTIONS[].prompt` was doing two incompatible jobs: a field spec
 *    for the interviewer agent, and the sentence the router says out loud. So
 *    organizers were read instructions written for a model — the `phases`
 *    prompt's "a short place name (city or region — e.g. "Dallas", not "Dallas
 *    (boys; Mavericks game September 6)")… it's fine to just not record it
 *    structurally" appeared verbatim in a live interview, twice, including on
 *    the confirmation screen. `prompt` stays as the agent's spec and is never
 *    shown; `ask` is what a person reads.
 *
 * 2. Every router-drawn string was English regardless of the conversation. An
 *    organizer writing Hebrew got Hebrew from the agent and English from the
 *    router, alternating, inside one interview.
 *
 * Fallbacks are deliberate and total: a question with no entry here falls back
 * to its English `prompt`, and a language with no translation falls back to
 * English. A missing translation should degrade to a sentence in the wrong
 * language, never to a blank message or a crash.
 */
import type { IntakeQuestion } from "./interview.js";

/** The languages the router can draw. Not the languages the AGENT can speak — it speaks whatever the organizer writes. */
export const LANGUAGES = ["en", "he"] as const;
export type Language = (typeof LANGUAGES)[number];
export const DEFAULT_LANGUAGE: Language = "en";

export function isLanguage(value: unknown): value is Language {
  return typeof value === "string" && (LANGUAGES as readonly string[]).includes(value);
}

/**
 * Coerces anything the agent might report into a supported language.
 *
 * The agent is told to send a two-letter code, but it is a language model and
 * "Hebrew" or "he-IL" are exactly the kinds of thing it sends instead. Taking
 * the prefix and matching case-insensitively costs nothing and avoids an
 * interview silently staying English because of a hyphen.
 */
export function coerceLanguage(value: unknown): Language | null {
  if (typeof value !== "string") return null;
  const head = value.trim().toLowerCase().split(/[-_\s]/)[0] ?? "";
  if (isLanguage(head)) return head;
  const named: Record<string, Language> = { hebrew: "he", english: "en", עברית: "he", אנגלית: "en" };
  return named[head] ?? null;
}

/**
 * The language someone is WRITING in, when one message says so clearly — or
 * null when it does not.
 *
 * 2026-09-15, live: an organizer whose Telegram app was set to English wrote
 * the whole interview in Hebrew. The session started from the app's language (a
 * hint, by design) and nothing on the agentless path ever replaced it with what
 * they actually wrote, so the interview, the site and the companion were all
 * built English.
 *
 * Deliberately lopsided. Any Hebrew letter means Hebrew: someone writing in
 * English does not type Hebrew by accident. English needs a sentence (three
 * words), because a Hebrew speaker types "Tokyo", "Airbnb" or a flight number
 * all the time and that is not a change of language. Digits, dates and one or
 * two English words say nothing, and leave the language as it is.
 */
export function writtenLanguage(text: string): Language | null {
  if (/[\u05d0-\u05ea]/u.test(text)) return "he";
  const englishWords = text.match(/[A-Za-z]{2,}/g) ?? [];
  return englishWords.length >= 3 ? "en" : null;
}

type Localised = Record<Language, string>;

interface QuestionCopy {
  /** What the organizer is asked. */
  ask: Localised;
  /** Short noun for the recap line — a recap of fifteen full questions is unreadable. */
  recap: Localised;
  options?: Record<string, Localised>;
  /**
   * The ask when the wording is for ONE person (`soloWording`, interview.ts): a one-person trip is not asked who "everyone"
   * is, and is not addressed as a family. Absent, `ask` stands: every other trip keeps today's copy byte for byte.
   */
  askSolo?: Localised;
  /** `unsettled`, worded for one person; absent, `unsettled` stands. */
  unsettledSolo?: Localised;
  /**
   * The question once the organizer has said no to the offer built from what is already known (#438, AC-12):
   * it must not ask again for what they were just shown. Absent, `ask` stands.
   */
  askKnown?: Localised;
  /**
   * The question's heading over the answer the organizer gave by tapping Yes on the offer built from what is known
   * ("Is that the only stop?" -> "✅ Japan, April 12 - 26"). `askKnown` says "tell me more", which over a recorded
   * stop reads as though they had.
   */
  knownDone?: Localised;
  /**
   * Asking again when an answer is on record but does not settle the question
   * (`IntakeQuestion.satisfiedBy`). `{answer}` is what was written (a date as a person would say it).
   */
  unsettled?: Localised;
  /**
   * The other way to be unsettled — matched MORE than one, not none. Used only
   * when `IntakeQuestion.unsettledMatchKind` reports it (`organizer_identity`'s
   * `"ambiguous"` today); falls back to `unsettled` when absent, since every
   * other question has only the one way to be unsettled.
   */
  ambiguous?: Localised;
}

/**
 * "No end date yet": the button under the return question, and what the recap says when it was chosen
 * (docs/specs/sprint-10/x-backpacker-open-end.md). One string for both, so the screen where an organizer approves the
 * intake says what the button said. Hebrew is singular and gender-neutral (owner review pending).
 */
const NO_END_DATE_YET: Localised = { en: "No end date yet", he: "אין עדיין תאריך חזרה" };

export const INTAKE_COPY: Record<string, QuestionCopy> = {
  trip_type: {
    ask: { en: "What type of trip is this?", he: "איזה סוג טיול זה?" },
    recap: { en: "Trip type", he: "סוג הטיול" },
    options: {
      family: { en: "Family", he: "משפחה" },
      group_of_families: { en: "Group of families", he: "כמה משפחות" },
      couple: { en: "Couple", he: "זוג" },
      friends: { en: "Friends", he: "חברים" },
      solo: { en: "Solo", he: "לבד" },
    },
  },
  // Behind the switch `backpacker_trips` (docs/specs/sprint-10/x-interview-solo-and-backpacking.md).
  trip_style: {
    ask: { en: "What kind of travel is it?", he: "איזה סגנון טיול זה?" },
    recap: { en: "Travel style", he: "סגנון הטיול" },
    options: {
      planned: {
        en: "Planned — dates and bookings mostly set",
        he: "מתוכנן — תאריכים והזמנות סגורים ברובם",
      },
      backpacking: {
        en: "Backpacking — open route, decide on the way",
        he: "תרמילאות — מסלול פתוח, מחליטים בדרך",
      },
    },
  },
  daily_budget: {
    ask: { en: "About how much per day, and in which currency? (optional)", he: "בערך כמה ליום, ובאיזה מטבע? (לא חובה)" },
    recap: { en: "Daily budget", he: "תקציב יומי" },
  },
  destination: {
    ask: { en: "Where is the trip? (city, region or country)", he: "לאן נוסעים? (עיר, אזור או מדינה)" },
    recap: { en: "Destination", he: "יעד" },
  },
  trip_interests: {
    ask: { en: "Any specific interests or must-sees?", he: "יש משהו שחשוב לכם לראות או לעשות?" },
    recap: { en: "Interests", he: "תחומי עניין" },
  },
  departure_date: {
    ask: { en: "What day does the trip start?", he: "מתי הטיול מתחיל?" },
    recap: { en: "Starts", he: "תאריך יציאה" },
  },
  return_date: {
    ask: { en: "What day does everyone head home?", he: "מתי חוזרים הביתה?" },
    askSolo: { en: "When do you head home?", he: "מתי החזרה הביתה?" },
    recap: { en: "Ends", he: "תאריך חזרה" },
    // The one option of a date question, drawn only while the switch `backpacker_trips` is on for the trip: the button, and
    // the recap's value for an answer of "no end date yet" (`isOpenEnd`).
    options: { open: NO_END_DATE_YET },
    unsettled: {
      en: "You gave {answer} as the day you head home, but that is before the trip starts. When does everyone head home?",
      he: "רשמתי {answer} כיום החזרה, אבל זה לפני שהטיול מתחיל. מתי חוזרים הביתה?",
    },
    unsettledSolo: {
      en: "You gave {answer} as the day you head home, but that is before the trip starts. When do you head home?",
      he: "רשמתי {answer} כיום החזרה, אבל זה לפני שהטיול מתחיל. מתי החזרה הביתה?",
    },
  },
  timezone: {
    ask: {
      en: "What timezone should times show in? The destination city is enough — we can work it out.",
      he: "באיזה אזור זמן להציג שעות? מספיק לכתוב את עיר היעד.",
    },
    recap: { en: "Timezone", he: "אזור זמן" },
  },
  travelers: {
    ask: {
      en: "Who's coming? Names and ages, and which family each person belongs to.",
      he: "מי מגיע לטיול? שם וגיל של כל אחד, ולאיזו משפחה הוא שייך.",
    },
    askSolo: {
      en: "Who is travelling? If it's just you, your name is enough.",
      he: "מי בטיול? אם הטיול לבד, מספיק שם.",
    },
    recap: { en: "Travellers", he: "נוסעים" },
  },
  phases: {
    ask: {
      en: "Where are you going, and when? The stops in order, with rough dates — and where you're staying if it's booked.",
      he: "לאן אתם הולכים, ומתי? התחנות לפי הסדר, עם תאריכים משוערים — ואיפה אתם ישנים אם כבר הזמנתם.",
    },
    askKnown: {
      en: "Tell me more about the trip itself — the stops or places in order with rough dates, the flights, and where you're staying if it's booked.",
      he: "ספרו לי עוד על הטיול עצמו — התחנות או המקומות לפי הסדר עם תאריכים משוערים, הטיסות, ואיפה אתם ישנים אם כבר הזמנתם.",
    },
    knownDone: {
      en: "What are the stops, in order, with rough dates — and where you're staying if it's booked?",
      he: "מהן התחנות לפי הסדר, עם תאריכים משוערים — ואיפה אתם ישנים אם כבר הזמנתם?",
    },
    recap: { en: "Stops", he: "תחנות" },
  },
  travel_anchors: {
    ask: {
      en: "Any flights, hotels or cars already booked? Confirmation numbers help.",
      he: "יש טיסות, מלונות או רכב שכבר הזמנתם? מספרי אישור יעזרו.",
    },
    recap: { en: "Booked already", he: "הזמנות קיימות" },
  },
  constraints: {
    ask: {
      en: "Anything the group needs accommodated — mobility, budget expectations, family dynamics?",
      he: "יש משהו שצריך להתחשב בו — ניידות, ציפיות תקציב, דינמיקה משפחתית?",
    },
    askSolo: {
      en: "Anything I should know about — mobility, or budget expectations?",
      he: "יש משהו שצריך להתחשב בו — ניידות, ציפיות תקציב?",
    },
    recap: { en: "To accommodate", he: "התחשבויות" },
  },
  trip_pace: {
    ask: { en: "What pace suits this group?", he: "באיזה קצב מתאים לקבוצה לטייל?" },
    recap: { en: "Pace", he: "קצב" },
    options: {
      easygoing: {
        en: "Easygoing — late starts, few things a day",
        he: "רגוע — יוצאים מאוחר, מעט דברים ביום",
      },
      balanced: {
        en: "Balanced — a main plan a day, room to drift",
        he: "מאוזן — תוכנית מרכזית ביום, עם מקום לזרום",
      },
      intense: { en: "Intense — early starts, pack it in", he: "אינטנסיבי — יוצאים מוקדם, ממקסמים" },
    },
  },
  dietary: {
    ask: {
      en: "Does any of this apply to anyone travelling?",
      he: "יש מגבלות אכילה אצל מישהו מהנוסעים?",
    },
    recap: { en: "Food", he: "מגבלות אכילה" },
    options: {
      none: { en: "None of these", he: "אין" },
      kosher: { en: "Kosher", he: "כשר" },
      kosher_style: {
        en: "Kosher-style — no pork or shellfish, regular beef and chicken is fine",
        he: "כשר־סטייל — בלי חזיר ופירות ים, בשר ועוף רגילים בסדר",
      },
      vegetarian: { en: "Vegetarian", he: "צמחוני" },
      vegan: { en: "Vegan", he: "טבעוני" },
      lactose_free: { en: "Lactose intolerant", he: "רגישות ללקטוז" },
      gluten_free: { en: "Gluten-free / celiac", he: "ללא גלוטן / צליאק" },
      nut_allergy: { en: "Nut allergy", he: "אלרגיה לאגוזים" },
    },
  },
  dietary_scope: {
    ask: {
      en: "Who does that apply to? Tap a name, or everyone.",
      he: "למי זה נוגע? אפשר ללחוץ על שם, או על כולם.",
    },
    recap: { en: "Who that applies to", he: "למי זה נוגע" },
    unsettled: {
      en: "“{answer}” doesn't tell me which traveller that is. Tap the name, or everyone.",
      he: "״{answer}״ לא אומר לי על מי מהנוסעים מדובר. אפשר ללחוץ על השם, או על כולם.",
    },
  },
  dietary_visibility: {
    ask: {
      en: "Should everyone on the trip know about these food needs and allergies, or only you? Sharing is recommended — it keeps everyone safe.",
      he: "שכולם בטיול יידעו על מגבלות האכילה והאלרגיות האלה, או רק אתה? מומלץ לשתף — ככה כולם שומרים.",
    },
    recap: { en: "Food needs shared with", he: "מגבלות האכילה משותפות עם" },
    options: {
      group: { en: "Everyone on the trip", he: "כל מי שבטיול" },
      organizer: { en: "Only me (the organizer)", he: "רק איתי (המארגן)" },
    },
  },
  organizer_identity: {
    ask: {
      en: "Which of the travellers are you? Tap your name — this opens your private organizer channel with the assistant.",
      he: "מי מהנוסעים זה אתה? אפשר ללחוץ על השם שלך — זה פותח לך ערוץ מארגן פרטי מול העוזר.",
    },
    recap: { en: "Organizer", he: "המארגן" },
    unsettled: {
      en: "“{answer}” doesn't match any of the names in the travellers list. Which of them are you? Tap your name.",
      he: "״{answer}״ לא תואם לאף אחד מהשמות ברשימת הנוסעים. מי מהם זה אתה? אפשר ללחוץ על השם שלך.",
    },
    ambiguous: {
      en: "More than one traveller is called “{answer}” — which one are you? Tap your name.",
      he: "יותר מנוסע אחד נקרא ״{answer}״ — מי מהם זה אתה? אפשר ללחוץ על השם שלך.",
    },
  },
  bot_name: {
    ask: {
      en: "What should the trip assistant be called? Give the name people would actually type — both, if your group writes in two languages.",
      he: "איך לקרוא לעוזר של הטיול? תנו את השם שבאמת יקלידו — ואם בקבוצה כותבים בשתי שפות, תנו את שניהם.",
    },
    askSolo: {
      en: "What should the trip assistant be called? Give the name you'd actually type.",
      he: "איך לקרוא לעוזר הטיול? השם שנוח להקליד.",
    },
    recap: { en: "Assistant name", he: "שם העוזר" },
  },
  bot_gender: {
    ask: { en: "How should the assistant refer to itself?", he: "באיזו לשון העוזר יפנה לעצמו?" },
    recap: { en: "Assistant voice", he: "לשון פנייה" },
    options: {
      male: { en: "Male", he: "זכר" },
      female: { en: "Female", he: "נקבה" },
      neutral: { en: "Neither — avoid gendered phrasing", he: "בלי לשון מגדרית" },
    },
  },
  bot_tone: {
    ask: { en: "What tone should it take?", he: "באיזה סגנון?" },
    recap: { en: "Assistant tone", he: "סגנון" },
    options: {
      warm: { en: "Warm", he: "חמים" },
      playful: { en: "Playful", he: "שובב" },
      dry: { en: "Dry", he: "ענייני" },
    },
  },
  bot_proactive: {
    ask: {
      en: "What should it send on its own, without being asked?",
      he: "מה שהעוזר ישלח מיוזמתו, בלי שיבקשו ממנו?",
    },
    recap: { en: "Sends on its own", he: "יוזמה" },
    options: {
      none: { en: "Nothing — only answer when asked", he: "כלום — רק כשפונים אליו" },
      morning_briefing: { en: "Morning briefing — today's plan", he: "תדריך בוקר — התוכנית להיום" },
      tomorrow_preview: { en: "Evening look-ahead at tomorrow", he: "הצצה בערב לקראת מחר" },
      photo_recap: { en: "Photo recap when people upload", he: "סיכום תמונות כשמעלים" },
      flight_changes: { en: "Flight changes", he: "שינויים בטיסות" },
      packing_reminders: { en: "Packing reminders the day before", he: "תזכורת אריזה יום לפני" },
    },
  },
  bot_limits: {
    ask: {
      en: "Anything it should keep in mind about these people, or stay away from?",
      he: "משהו שכדאי שהעוזר יזכור לגבי האנשים האלה, או שיימנע ממנו?",
    },
    recap: { en: "Assistant limits", he: "גבולות לעוזר" },
  },
  planning_help: {
    // "Anything you'd like help planning" reads as handing out work, and the
    // old text then undercut itself with "it won't hold up setup" — a question
    // that announces it does not matter invites skipping, and Dror called it
    // redundant on that basis.
    //
    // It is not redundant: the answer becomes a standing instruction for the
    // companion on the live site ("the organizer asked for help with this after
    // setup: …"), which makes it the one question that shapes what the
    // assistant volunteers later. So the fix is the framing. Asking someone to
    // FLAG something for later is a small, natural thing to say yes to; asking
    // them to delegate planning is not.
    ask: {
      en: "Anything you'd like me to note for later — something to come back to once the trip is set up? An open day, a place you're still deciding on, a booking you haven't made.",
      he: "יש משהו שתרצו שאסמן לעצמי להמשך — משהו שנחזור אליו אחרי שהטיול יוקם? יום שעוד פתוח, מקום שאתם מתלבטים לגביו, הזמנה שטרם נסגרה.",
    },
    recap: { en: "Noted for later", he: "לסמן להמשך" },
  },
  home_country: {
    ask: {
      en: "Which country are you from? This only decides which embassy the site lists for emergencies.",
      he: "מאיזו מדינה אתם? זה רק קובע איזו שגרירות תופיע באתר למקרי חירום.",
    },
    recap: { en: "Home country", he: "מדינת מוצא" },
  },
  budget_detail: {
    ask: {
      en: "Want a rough budget on the site? A currency and a few cost lines is enough.",
      he: "רוצים תקציב משוער באתר? מספיק מטבע וכמה שורות עלות.",
    },
    recap: { en: "Budget", he: "תקציב" },
  },
};

/** Every router-drawn string that is not a question. */
export const UI_STRINGS: Record<Language, Record<string, string>> = {
  en: {
    skip: "⤼ Skip this one",
    finish: "🏁 Finished",
    // THE RENTAL CAR, asked once before the summary when the bookings carry none (Dror, 2026-11-21). It leads the
    // bookings question, the way the typed-flights line does; the two buttons are the shortcuts for the two answers
    // that file nothing. Typed in words they work the same.
    carOwedLead: "One more thing before I put your summary together: is there a rental car booked for the trip? If there is, tell me where and when you pick it up, the company, and the confirmation number (whatever you have) — or tap one of the buttons below.",
    noEndDateYet: NO_END_DATE_YET.en,
    noRentalCar: "🚫 No rental car",
    carNotBookedYet: "⏳ Not booked yet",
    multiDone: "✔️ Done",
    other: "✏️ Other…",
    otherPrompt: "Tell me briefly what it is:",
    otherNeedsReview: "I couldn't verify that right now, so I haven't saved it. Please try again in a moment.",
    otherDoesntFit: "I didn't catch what kind of trip this is. Pick one, or describe it in a few words.",
    confirm: "✅ Confirm",
    keepPlanning: "✏️ Keep planning",
    recapHeader: "Here's what I have:",
    recapFooter: "Confirm to lock this in, or keep planning to change something.",
    keepPlanningReply: "Sure — tell me what you'd like to change and we'll go from there.",
    fileReceived: "Got it — reading it now…",
    none: "(none)",
    skipped: "(skipped)",
    otherPrefix: "Other",
    essentialsDone: "That's everything I actually need — the rest is optional. A few more questions let me tailor your assistant to the group: how you like to travel, what people eat, who to keep an eye on. Answer as many or as few as you like, and press Finished whenever you've had enough.",
    askMore: "➕ A few more questions",
    // THE BOUNDARY, SAID AGAIN SHORT. `essentialsDone` is a paragraph, and a
    // paragraph is right once — it explains what the optional questions are
    // for. Every return to the same choice after that is a short question, or
    // the interview starts reading like a machine repeating itself.
    //
    // Said after a message that ADDED something ("we also want a day at
    // Disney"): the detail is recorded, the choice is still open, and nothing
    // here suggests they failed to follow anything — because they did not.
    moreOrSummary: "Anything else you'd like to add, or shall I put it all together?",
    // Said when the reading came back genuinely two-sided. It asks rather than
    // guesses, and the two buttons are still underneath it.
    notSureMoreOrDone: "I want to make sure I've got you — a few more questions, or shall I show you the summary?",
    // Said when the reading leans one way without being sure of it. A person
    // who meant it answers "yes" and is a single message from where they were
    // going; a person who did not is a single message from the other exit.
    confirmFinish: "Sounds like that's everything — shall I put your summary together?",
    confirmMore: "Sounds like there's more to add — shall I carry on with a few more questions?",
    // The boundary's own "no": it declines the OPTIONAL questions, which is
    // not the same as "Finished" — nothing has finished yet, and an organizer
    // reading that button was being asked to end an interview they were in
    // the middle of.
    skipOptional: "⤼ Skip",
    documentOffer: "Before we start on details — if you already have a plan, a booking confirmation, tickets or a spreadsheet for this trip, send it here and I'll read it instead of making you type it all out.",
    noDocument: "I don't have one",
    // Typed a command mid-interview. Router-owned like every other command:
    // the interview is a conversation with buttons, and the runtime's own
    // slash surface is not part of it — see companionHelpText.
    // A trip's EXISTING assistant is unreachable (stopped or restarting) — not the
    // first-install wording, and no promise of a time.
    companionUnavailable: "I'm off for now — hoping to be back soon.",
    notMyCommand: "That isn't one of my commands — just answer in the chat, or use the buttons.",
    // THE FIRST THING ANYONE SEES.
    //
    // It exists because of what it is asking for: names, dates, dietary needs,
    // who is coming, booking confirmations with reference numbers on them.
    // Someone handing that over is owed three answers before they hand over
    // anything — who is asking, what happens to it, and what they get at the
    // end — and until this existed the opening was a single line about
    // documents, which answers none of them.
    //
    // Deliberately concrete about the endgame. "A personalised site and an
    // assistant" is a promise; "a site everyone on the trip can open, and a bot
    // you add to the family group that answers questions while you are there"
    // is a picture, and a picture is what makes someone willing to type their
    // children's names into a chat window.
    //
    // Names the product outright ("your Kinerary travel assistant") rather
    // than staying anonymous — Dror's call, 2026-09-13: this bot is not the
    // one the family ends up chatting with day to day (that one gets its own
    // name a few questions from now), so it can say who it is without
    // colliding with the assistant it is about to help create.
    //
    // "Kinerary builds a shared memory of your trip" is what used to be
    // phrased as "ask me for it later" — same promise (nothing sent here is
    // thrown away), framed as continuity rather than storage.
    introduction: [
      "Hi 👋 I'm your Kinerary travel assistant.",
      "",
      "Give me one conversation, and I'll turn what you already know about your trip into something you can actually travel with.",
      "",
      "I'll ask you a few simple questions — where you're going, when, who's coming, what matters to each of you, and how you like to travel. No forms, no rigid fields. Just answer naturally, in any language you prefer. If you don't know something yet, skip it — we can fill it in later.",
      "",
      "Already have flight confirmations, hotel bookings, tickets, reservations, spreadsheets, PDFs, screenshots, or an itinerary someone put together? Send them here. I'll read through them, extract what matters, and use what's already known instead of making you repeat it.",
      "",
      "As we go, Kinerary builds a shared memory of your trip — your plans, bookings, preferences, people, places, and decisions. Ask for any of it back anytime, right here or on the trip site.",
      "",
      "When we're done, you'll have a private trip website for everyone traveling with you, plus a personal travel assistant that actually knows your trip.",
      "",
      "You can add it to your family group chat, ask it questions before or during the trip, check what's planned next, find a reservation, remember who booked what, or simply ask: \"What are we doing tomorrow?\"",
      "",
      "The goal is simple: you enjoy the trip — Kinerary keeps track of everything else.",
      "",
      "So send me whatever you already have, or just type \"Let's start\" and I'll take it from there.",
    ].join("\n"),
    // The opening for someone who has done this before: they already have a
    // trip that was built, so every sentence explaining what Kinerary is would
    // be telling them what they already know. Nine paragraphs of that is how a
    // returning organizer learns the bot is not really listening.
    //
    // What it must say instead is the thing only a second trip raises: their
    // first trip is not being replaced. The assistant they already talk to in
    // this chat is about to be joined by another, and without a sentence about
    // it the reasonable reading of "let's set up your trip" is that the old one
    // is being overwritten.
    //
    // No name, deliberately. The display name on a password signup is the local
    // part of an email address, so greeting them by it would produce "Welcome
    // back, dror.elul+kin7" — worse than no name at all.
    introductionReturning: [
      "Welcome back 👋 Good to see you again.",
      "",
      "Let's set up your next trip, the same way as last time: one conversation, and I'll turn what you already know into a private trip site and a travel assistant for everyone coming.",
      "",
      "Your previous trip isn't touched — its site and its assistant stay exactly as they are. While we set this one up, messages here come to me rather than to that assistant; /trips moves between them once this trip is built.",
      "",
      "Send me whatever you already have — bookings, tickets, a spreadsheet, an itinerary someone put together — or just type \"Let's start\" and I'll take it from there.",
    ].join("\n"),
    // Said when the interviewer has gone quiet and the router picks the thread
    // back up. Deliberately says nothing about why: the organizer does not need
    // to hear that something stalled, and "sorry, I had a problem" invites them
    // to wonder whether their answers survived. It reads as one person
    // gathering the thread again, because from their side it is.
    resumed: "Let's pick this back up.",
    scopeEveryone: "Everyone on the trip",
    // Said when the organizer wrote something that did not answer the question
    // still on screen. It has to exist because "never send the same message
    // twice" would otherwise make the router silent at exactly the moment the
    // organizer is waiting for it — they spoke, and got nothing back. Like
    // `resumed`, it says nothing about fault: not answering a question is a
    // normal thing to do in a conversation, usually because you were asking
    // about something else.
    // Said once, at the boundary, for a required answer the interview cannot
    // finish without — not every time a message misses it. The difference
    // between this and nagging is entirely about when it is said.
    beforeWeFinish: "Before I can put your trip together, there's one thing I still need:",
    // Said after an OPEN answer — something typed, not tapped. A button press
    // is its own confirmation: the keyboard disappears and the next question
    // arrives, so acknowledging it as well is noise. Typing a list of names
    // into a chat window and getting only the next question back is the part
    // that feels unheard.
    //
    // Deliberately small. It exists to show the answer was understood, which
    // is why the understood VALUE is echoed with it — warmth without the value
    // would be flattery, and the value without warmth is a receipt.
    // THE LAST THING THE ORGANIZER READS from this interview, so it should not
    // be the only untranslated, most technical sentence in it. It was: "That's
    // locked in — version 1 of your trip plan", in English, at the end of a
    // Hebrew conversation. "Version 1" is our vocabulary, not theirs.
    //
    // What they actually want to know is what happens next and who will be in
    // touch, so it says both — and names the assistant they just named, which
    // is the moment that choice first means something.
    // On the recap, so "confirm" is an informed decision rather than a button.
    confirmMeans: "Confirming starts the build: your trip site, and your assistant.",
    intakeConfirmed: "That's everything — thank you. I'm building your trip site now, which takes a little while. When it's ready, {name} will message you right here with the link.",
    /** When they never gave the assistant a name. */
    intakeConfirmedNoName: "That's everything — thank you. I'm building your trip site now, which takes a little while. I'll message you right here with the link when it's ready.",
    gotIt: "Got it",
    gotItMore: "Got it — here's what I have:",
    // Said the moment a file lands, and it sets an expectation this code now
    // has to keep: it says reading takes a moment, and reading really does
    // take about a minute and a half. Shipping this line before anything read
    // anything would have been the worst message in the interview — a promise
    // the next question immediately contradicts.
    documentReading: "Got it — I'm reading it now. This takes a minute; I'll tell you what I found and then only ask for what's missing.",
    // What it took from the document, before anything is treated as settled.
    // The organizer has to be able to correct it: an answer they did not give
    // and cannot see is the one thing worse than being asked again.
    documentRead: "Here's what I took from it:",
    // Bridges INTO the next question instead of stopping in front of it.
    // "Check this" followed immediately by a new question reads as two
    // competing demands; saying we are carrying on makes the question that
    // follows the intended next step rather than an interruption of the review.
    documentCorrect: "If any of that is wrong just tell me and I'll fix it — no rush, later is fine too. Meanwhile, carrying on:",
    /** Places the document means to visit but has not booked. */
    documentPlanned: "Places from the document",
    // The reply to a message right after the recap that is about the travellers
    // but names nobody (#413). About travellers - never about the assistant.
    askOtherTravellers: "Who are the other travellers? Write their names as on the ticket.",
    documentNothing: "I read it, but I couldn't find anything about the trip in it. No harm — I'll just ask.",
    documentNothingNew: "I read it — everything in it matches what I already have, so there's nothing new to add. Carrying on:",
    // A reading the model was unsure of, put to the organizer instead of lost.
    // Asked when its question comes up; see renderSuggestion.
    suggestionIntro: "From your document — is this right?",
    suggestionYes: "✅ Yes, that's right",
    suggestionNo: "✏️ No",
    // The organizer's own name, matched against the roster they just listed (#438, AC-9): a one-tap confirm in
    // place of "which of them are you?". Said as a question to them, not as something read from a document.
    organizerNameConfirm: "You're {name} on the list, right?",
    knownStopConfirm: "You're going to {place}, {start} – {end}. Is that the only stop?",
    // The opening of a trip that was created on the dashboard (#438, AC-13; #548): a friendly greeting that says who
    // is writing and what is already known -- the place and the month -- then, as its own paragraph, that a few short
    // questions follow and that any plan, ticket or booking can be sent instead. Dror's wording, 2026-11-13. That is
    // the WHOLE opening: the older introduction is not sent. It never says where the values came from. See
    // `seededOpening`.
    seedHi: "Hi {name} 👋",
    seedHiAnon: "Hi 👋",
    seedHelp: "I'm your Kinerary travel assistant, and I'd love to help you plan {trip}. How exciting! 🎉",
    seedTripPlaceMonth: "your trip to {place} in {month}",
    seedTripPlace: "your trip to {place}",
    seedTripAny: "your trip",
    // The button under it (Dror, 2026-11-13): "I don't have one" read oddly after an invitation they can act on any
    // time. Same callback as noDocument -- it moves on to the first question; a document can still be sent later.
    seedStart: "Let's start",
    seedInvite: "To plan the trip that suits you best, I'll ask a few short questions. If you have a trip plan, flight tickets or any other booking, send it to me here in the chat and I'll learn more about the trip. So let's start!",
    // For an account that already has a built trip, said inside the opening (#548): the one thing the old
    // returning introduction said that a second trip raises. The first trip is not being replaced.
    seedReturningNote: "Your previous trip isn't touched — its site and its assistant stay exactly as they are. While we set this one up, messages here come to me rather than to that assistant; /trips moves between them once this trip is built.",
    /** Instead of documentNothing, when nothing was certain but something was found. */
    documentUnsure: "I read it and found a few things I'm not sure I read right — I'll check each one with you as we go.",
    /** Beside what was taken, naming what will be checked. */
    documentWillCheck: "Not sure I read these right — I'll check them with you",
    /**
     * Another document names people the trip does not hold yet and the reader
     * was unsure of (#412), asked in the reply itself with Yes / No because
     * `travelers` is already answered and the router will not ask it again.
     * `{names}` is the new people only.
     */
    documentMoreTravelers: "Another document also names {names} — add them to the travellers?",
    /** The same message after a No: nothing was added, and said so. */
    documentMoreTravelersDeclined: "Okay — I left the travellers as they were.",
    // Said only when a day-by-day actually landed. An extraction nobody can
    // see reads as a document that was not understood — the same reason the
    // planned places are listed rather than hidden inside a phase name.
    documentDays: "I've also put the day-by-day from your plan onto each stop — you'll see it on the trip site, and we can change anything on it later.",
    // NOT the same as finding nothing, and it took a live run to see why that
    // matters: the organizer sent a booking PDF full of dates and hotels and
    // was told there was nothing about the trip in it. There was. The reading
    // worked and the step after it failed, and telling them otherwise makes
    // the bot look like it cannot read while quietly blaming their file.
    documentExtractFailed: "I read it, but I couldn't make sense of it just now — that's on me, not the file. I'll ask instead, and you can send it again later if you like.",
    documentUnreadable: "I couldn't read that one — it may be a scan or a photo rather than a text document. Send a different file if you have one, or we can carry on and I'll ask instead.",
    // Said instead of reading a passport. It has to explain rather than just
    // refuse: someone who sent it was being helpful, and being told "no" with
    // no reason by a bot holding their other documents is unsettling.
    documentIdentity: "That looks like a passport or ID — I've left it unread. I don't need identity documents to set up the trip, so there's no reason for me to hold one. Booking confirmations, tickets and plans are the useful ones.",
    // Said when part of a document could not be read — pages that are scans,
    // or a file long enough that reading stopped. What was read is used; what
    // was not must not be passed off as read, because the organizer would
    // reasonably assume anything missing from the recap was not in the file.
    documentPartial: "I could only read part of that — some of it is a scan, or it runs longer than I can take in one go. I've used what I could read; if something from it is missing below, tell me or send that part separately.",
    // The file was read but its original could not be kept: the share it is stored on is not mounted (#733).
    documentNotKept: "I read that, but I couldn't save the file itself right now, so it won't be attached to the trip yet. Please send it again in a little while.",
    // Said when a TYPED message ran past what one read takes (#51). The first
    // part was used; the rest was not, and the organizer would reasonably assume
    // anything missing from what follows was simply not understood. Not
    // `documentPartial`: there is no file and no scan, and "some of it is a
    // scan" would be untrue.
    messagePartial: "That message was longer than I can read in one go, so I used the first part of it. If something from the end is missing, send it again on its own.",
    // Said after the day-by-day, when the documents together ran past what one
    // itinerary read takes. Not `documentPartial`: every file WAS read, so "some
    // of it is a scan" is untrue, and said a second time after the recap it
    // reads as the same problem twice.
    itineraryPartial: "The day-by-day plan I added covers only part of your documents — together they run longer than I can plan from in one go. Check the days on the trip's site; for anything missing, send that document on its own.",
    // Said when every file in a burst is one already read. Re-sending "in case
    // it didn't arrive" is ordinary, and "I couldn't find anything" would be a
    // false thing to say about a document that has already answered questions.
    documentAlreadyRead: "I already have that one — I read it earlier, so nothing new to add from it. Carrying on:",
    // Two documents disagree and neither is obviously newer — upload order is
    // not evidence. The organizer decides; the value already held stays until
    // they do, so an unanswered question never costs them anything.
    documentConflict: "Two of your documents disagree about {what} for {entry}. I have {held}, but \"{document}\" says {incoming}. Which is right?",
    documentConflictKeep: "Keep {held}",
    documentConflictReplace: "Use {incoming}",
    documentConflictKept: "Kept as it was.",
    documentConflictReplaced: "Updated.",
    documentConflictStale: "That one's already been settled.",
    // A typed change is waiting for a yes or a no, and the interview cannot be
    // confirmed over it (#206).
    changePendingBlocksConfirm: "You have a change waiting — apply it or leave everything as it was first, then we can finish.",
    "change.header": "Here's what I understood — nothing has changed yet:",
    "change.footer": "Apply this? Tap a button, or just reply yes or no.",
    "change.apply": "Yes, apply",
    "change.cancel": "No, leave it as it was",
    "change.line.field": "• {entry}: {field} {from} → {to}",
    "change.line.add": "➕ Add {entry}",
    "change.line.remove": "➖ Remove {entry}",
    "change.line.replace": "🔁 Replace {from} with {to}",
    "change.line.dropsField": "• {entry} loses its {field}",
    "change.line.reorder": "↕ New order: {order}",
    "change.line.unchanged": "Staying exactly as it is: {entries}",
    "change.line.unchangedMore": "Staying exactly as it is: {entries} and {count} more.",
    "change.field.start": "start date",
    "change.field.end": "end date",
    "change.field.name": "name",
    "change.field.name_en": "English name",
    "change.field.age": "age",
    "change.field.family": "family",
    "change.field.accommodation": "hotel",
    "change.field.planned": "planned places",
    "change.field.generic": "details",
    "change.value.none": "(nothing)",
    "change.warn.daysDropped": "⚠️ Days that would be dropped from {entry}: {dates}",
    "change.warn.outsideTripDates.start": "⚠️ {entry} would start before your trip's first day ({tripDate}).",
    "change.warn.outsideTripDates.end": "⚠️ {entry} would end after your trip's last day ({tripDate}).",
    "change.warn.bookingInRemovedStop.unknown": "⚠️ {booking} falls inside {stop} and stays on record. I don't know its cancellation terms — check with the provider before removing.",
    "change.warn.bookingInRemovedStop.non_refundable": "⚠️ {booking} falls inside {stop} and stays on record. My records say it is non-refundable / cannot be cancelled, but I can't know the actual terms — check with the provider before removing.",
    "change.warn.bookingForRemovedTraveller.unknown": "⚠️ {booking} is in {traveller}'s name. I don't know its cancellation terms — check with the provider before removing.",
    "change.warn.bookingForRemovedTraveller.non_refundable": "⚠️ {booking} is in {traveller}'s name. My records say it is non-refundable / cannot be cancelled, but I can't know the actual terms — check with the provider before removing.",
    "change.warn.bookingInRemovedStop.more": "⚠️ …and {count} more confirmed bookings fall inside {stop} and stay on record. I don't know their cancellation terms — check them with the provider before removing.",
    "change.warn.bookingInRemovedStop.moreNonRefundable": "⚠️ …and {count} more confirmed bookings fall inside {stop} and stay on record. My records mark {nonRefundable} of them non-refundable / not cancellable, but I can't know the actual terms — check with the provider before removing.",
    "change.warn.bookingForRemovedTraveller.more": "⚠️ …and {count} more confirmed bookings are in {traveller}'s name. I don't know their cancellation terms — check them with the provider before removing.",
    "change.warn.bookingForRemovedTraveller.moreNonRefundable": "⚠️ …and {count} more confirmed bookings are in {traveller}'s name. My records mark {nonRefundable} of them non-refundable / not cancellable, but I can't know the actual terms — check with the provider before removing.",
    "change.warn.removesEverything.phases": "⚠️ This would remove every stop — your whole itinerary.",
    "change.warn.removesEverything.travelers": "⚠️ This would remove every traveller — your whole travel party.",
    "change.warn.bookingsWhoseNameUnknown": "⚠️ {count} confirmed booking(s) (flights or tickets): I can't tell whose name they are under. Check them before removing someone.",
    "change.effect.organizerIdentityReopens": "I would then need to ask again which traveller is you.",
    "change.effect.dietaryScopeNamesNobody": "The food need \"{need}\" was set for {name}, who would no longer be on the list.",
    "change.blocked.overlap": "That would make these stops overlap: {stops}.\nPlease tell me the dates you want for all of them — I won't move any of them myself.",
    "change.blocked.moveDated": "{stop} has dates, so its place in the order follows them. Tell me the dates you want for it and for the stops next to it.",
    "change.blocked.datesReversed": "{stop} would end before it starts. What dates did you mean?",
    "change.blocked.invalid": "That can't be saved as it is ({detail}). Could you say it again?",
    "change.blocked.possibleDuplicate": "Is {name} someone already on the list ({candidates}), or a new traveller? If it's the same person, tell me what to change; if it's someone new, give me their full name.",
    "change.blocked.generic": "I couldn't work out that change. Could you say it again in one sentence?",
    "change.ask.which": "Which one do you mean by \"{name}\"?",
    "change.ask.whichNone": "I couldn't find \"{name}\" among {noun}, and there is nothing there yet to pick from. Tell me what you meant, or cancel.",
    "change.ask.choose": "Which of these did you mean?",
    "change.noun.stops": "your stops",
    "change.noun.travellers": "your travellers",
    "change.option.rename_stop": "Rename {from} to {to} (keep its dates)",
    "change.option.replace_stop": "Replace {from} with a different stop, {to}",
    "change.option.add_stop": "Add {to} as an extra stop",
    "change.option.update_stop": "Change {from}",
    "change.option.remove_stop": "Remove {from}",
    "change.option.move_stop": "Move {from}",
    "change.option.add_traveller": "Add {to} as a new traveller",
    "change.option.update_traveller": "Change {from}",
    "change.option.remove_traveller": "Remove {from}",
    "change.applied": "Done — that's updated.",
    "change.cancelled": "OK — left exactly as it was.",
    "change.stale": "That answer changed after I showed you this, so I haven't applied anything. Here is the change again, against what I have now:",
    "change.alreadyApplied": "That change was already applied.",
    "change.gone": "That change is no longer waiting.",
    "change.stillBlocked": "That change can't be applied yet — please answer the question above, or cancel it.",
    "change.notUnderstood": "I wasn't sure what you wanted to change, so I haven't changed anything. Tell me in one sentence, for example: \"Tokyo is 20 to 25 September\" or \"Ruth is 71\".",
    "change.notUnderstoodAbout": "I wasn't sure what you wanted to change about {what}, so I haven't changed anything. Tell me again in one sentence.",
    "change.updated": "That change was updated after I showed you this, so I haven't applied anything. Here is the current one:",
    "change.tooBig": "That's a lot at once — apply or cancel what's waiting first, then send the rest.",
    "change.tooBigFresh": "That's more than I can show in one message — please send it in smaller pieces.",
    "change.droppedTooBig": "That change got too big to show, so I dropped it — nothing was changed.",
    "change.sessionConfirmed": "Your trip details are already confirmed, so I can't change them here.",
    "change.uneditable": "I can't change {what} by typing — the list was saved in a form I can't edit, so nothing was changed. We can carry on from where we were.",
    "change.sendFailed": "I couldn't show you that change just now, so it's waiting — nothing has been changed. Reply \"yes\" or \"no\" and I'll show it to you again; it's only applied after you've seen it and confirmed.",
    "change.droppedUnshown": "I couldn't show you that change, so I've dropped it — nothing was changed. If you still want it, tell me again.",
    "change.invalid.detail.travelers": "it would leave nobody on the trip",
    "change.invalid.detail.generic": "it doesn't fit what I can save",
    // What a disputed field is called in the question. A field with no label
    // here is named generically rather than by its internal key.
    "conflictField.start": "the start date",
    "conflictField.end": "the end date",
    "conflictField.date": "the date",
    "conflictField.confirmation": "the confirmation number",
    "conflictField.accommodation.name": "the hotel",
    "conflictField.accommodation.confirmation": "the hotel's confirmation number",
    "conflictField.default": "the details",
    // The three messages of an interview that can end.
    //
    // All three exist to answer the question someone actually has, which is
    // never "what is the session state" but "did I lose my answers". So all
    // three say no, in the first or second line, before anything else.
    expiringSoon:
      "I'll close this conversation in about 10 minutes if I don't hear from you — nothing is lost, everything you've told me is saved. Send anything to keep going.",
    // Never on its own: both of these are a LEAD, and what the interview is
    // actually waiting for is re-sent underneath, buttons and all. "I didn't
    // understand" by itself tells someone they failed without telling them
    // what would succeed.
    didNotFollow: "Sorry — I didn't quite follow that. Here's what I'm waiting for:",
    // The reader (the model that reads typed answers) is down, which is OUR fault and not theirs: said instead of
    // `didNotFollow`, never with a request to rephrase. `readerDown` leads the question, whose buttons come back
    // under it; `readerStillDown` is said once, after two failures in a row, and promises what is true - what they
    // wrote is kept (ui_state.reader_kept). docs/specs/sprint-10/x-interview-reader-faults.md.
    readerDown: "I can't read typed answers right now. It's a problem on our side, not your answer. Tap an option if there is one, or try again in a few minutes.",
    readerStillDown: "I still can't read typed answers. I kept what you wrote and will pick it up when this is fixed. No need to type it again.",
    // SAID AT THE SUMMARY when a typed message put nothing on record - and not
    // "I didn't follow". Live, 2026-10-15: an organizer asked to add the hotel
    // they were sleeping at, was told they were not followed, and confirmed
    // without it. They had been followed; what they had not been told is HOW to
    // add it. So this names what to say (a place and what is there) and keeps
    // the way out: the summary is re-sent underneath, Confirm included.
    recapNothingCaptured: "I can add or change things here — just tell me what and where in one sentence, for example: \"we're staying at Hotel X in Kyoto\" or \"Ruth is 71\". If everything below is right, tap Confirm.",
    // SAID AT THE "MORE, OR THE SUMMARY?" OFFER when they clearly told us
    // something about the trip and none of it could be placed. Both exits stay
    // underneath.
    couldNotPlace: "I can tell you want to add something, but I couldn't tell where it goes. Say it in one sentence with the place, for example: \"we're staying at Hotel X in Kyoto\" — or choose below.",
    stillWaitingBeforeExpiry:
      "I'll close this conversation in about 10 minutes if I don't hear from you — nothing is lost, everything you've told me is saved. This is what I'm still waiting for:",
    // "Saved and waiting" was a promise the system does not keep: the answers
    // ARE saved, but coming back needs a fresh interview link, and "waiting"
    // reads as "just write when you're ready". Someone who believed it would
    // return, write, and be told to go and find a link — the worst moment to
    // learn it.
    expired:
      "I've closed our conversation for now — everything you told me is saved, nothing is lost. To pick it back up you'll need a fresh interview link; ask whoever set the trip up and we'll carry on from where we stopped.",
    // Said when someone writes into a closed interview. It has to point at the
    // one thing that can reopen it, and name it the way they met it: this
    // conversation began by opening a link, so that is what "start again"
    // means. Vaguer wording ("please start a new session") leaves them looking
    // for a button that does not exist.
    expiredWriteAfter:
      "This conversation has closed, so I can't add that to your trip. Opening a fresh interview link will pick things up again — the same kind of link that started us off. Ask whoever set your trip up for a new one, and everything you've already told me will still be there.",
    // The same notice for an organizer who has a dashboard (#513, AC-7): the new link is theirs to get, there, so
    // sending them to "whoever set the trip up" would point at themselves. Said only where that door exists.
    expiredWriteAfterDashboard:
      "This conversation has closed, so I can't add that to your trip. Open the trip on the dashboard and get a new interview link there — opening it picks things up again, and everything you've already told me will still be there.",
    // The one line a resumed interview opens with (#513, AC-4): before the next question, instead of the
    // introduction. They have met the introduction; what they want to know is that nothing was lost.
    resumedOpening: "Welcome back — let's pick up where we stopped.",
    // ── /trips and /switch ──────────────────────────────────────────────
    // One shared bot serves every trip, so "which one is this chat on?" has no
    // answer visible anywhere in the conversation. These are that answer.
    tripsHeader: "Here are your trips:",
    tripsCurrent: "← this chat",
    tripsFooter: "Tap one to point this chat at it.",
    // The organizer has no trips linked to this Telegram account. Says what to
    // do about it rather than only what is missing.
    tripsEmpty: "I don't have any trips linked to this chat yet. Open the link from your Kinerary signup and I'll set one up with you.",
    // The relay's own answer to `/new` in a trip chat (relay/start-fresh.ts, owner's decision 2026-11-29): it replaces Hermes's reset
    // banner, which names the model and the provider. Short, and says nothing about either. Neutral in Hebrew (no first person).
    sessionFresh: "✨ Fresh start. Our earlier conversation is set aside - tell me what you need.",
    // In a group the answer would list trips the rest of the room has no claim
    // to — including, on a shared bot, another family's.
    tripsInGroup: "I can only show your trips in our private chat.",
    // The bot was just added to a group no trip is bound to. Owner's wording
    // (2026-10-16). It is what the one-tap add link meets first: Telegram
    // posts the binding key a moment AFTER the join, so this must not say
    // "open the link from your signup".
    joinedUnbound: "Happy to join your group, but I need the trip joining key to be helpful.",
    switchDone: "This chat is now on",
    switchUnchanged: "This chat is already on",
    // Bound, but nothing is behind it yet. Said at the moment of switching so
    // it reads as a state of the trip, not as the switch having failed.
    switchNoCompanion: "The site is ready — I'm still finishing this trip's assistant, so give me a moment before asking me about it.",
    // ONE sentence for every refusal: not yours, and no such trip. A
    // distinguishable refusal confirms a guess to whoever is guessing.
    switchRefused: "I can't switch to that one. Send /trips to see the ones I have for you.",
    switchInGroup: "I can only switch trips in our private chat — this group stays on its own trip.",
    // The dashboard's "Link Telegram" deep link, redeemed. {trip} is replaced by
    // the trip's title. ONE refusal sentence for every reason (expired, used,
    // unknown, not yours any more): a distinguishable one confirms a guess.
    telegramLinked: "Done — this Telegram account is now linked to \"{trip}\". Send /trips to see it, and /switch to talk to it from this chat.",
    telegramLinkRefused: "That link didn't work — it may have expired or been used already. Open Kinerary, find the trip and choose Link Telegram for a fresh one.",
    // ── A main Telegram per account, and secondary organizers (#523) ─────────
    // The dashboard's Link Telegram now makes the opener the account's MAIN Telegram (all trips, present and future).
    mainTelegramLinked: "Done — this Telegram account is now your main one for Kinerary. It runs all your trips, the ones you have now and the ones you create later. Send /trips to see them, and /switch to talk to one from this chat.",
    // Said to the account that was just made main, when it replaced another one.
    mainTelegramLinkedReplaced: "Done — this Telegram account is now your main one for Kinerary, and the one you used before has been unlinked from your trips. It runs all your trips, the ones you have now and the ones you create later. Send /trips to see them.",
    // Said ONCE to the account that stopped being the main one, in its own chat. It names no trip.
    mainTelegramReplaced: "Another Telegram account was just linked as the main one for your Kinerary account, so this one no longer runs your trips. If that wasn't you, sign in to Kinerary and link this account again.",
    // The trip link a main organizer hands out: what the person who opens it is told. {trip} is the trip's title.
    secondaryJoined: "Done — you now organize \"{trip}\" from Telegram. Send /trips to see it, /switch to talk to it from this chat, and ask me anything about it. You can't add organizers, create links or see this organizer's other trips.",
    // Opened by someone who already organizes the trip (the main organizer's own Telegram, or an organizer already). The link is NOT spent.
    secondaryAlready: "You already organize \"{trip}\", so this link is not for you. It adds someone else — send it to them.",
    // ONE sentence for every refusal (expired, used, unknown, not the organizer's any more).
    secondaryRefused: "That link didn't work — it may have expired or been used already. Ask the trip's organizer for a new one.",
    // To the main organizer, in their chat. {who} is "Dana (@dana)"; {trip} the title.
    secondaryJoinedNotice: "{who} joined \"{trip}\" as an organizer. They can organize this trip from Telegram and open its organizer view on the trip site. They can't add organizers, create links, approve requests or see your other trips. You can remove them from the trip's page in Kinerary.",
    // A valid group code posted in a group that belongs to ANOTHER trip, by someone who is not an
    // organizer of both. One sentence for every way of being refused, so it confirms nothing about
    // who organizes what.
    groupMoveNotOrganizer: "This group belongs to another trip. Only its organizer can move it.",
    // ── One organizer, one Telegram (#519) ──────────────────────────────
    // What a stranger who opens somebody else's interview link is told. Three fixed sentences and NONE of them can name the
    // trip -- no destination, dates, title or person -- because the stranger has proved nothing yet.
    linkOtherBelongs: "This link was made for another organizer, so I can't open it for you. If it should be yours, please ask them for it.",
    linkOtherAsked: "This link belongs to another organizer. I've asked them to approve you, and I'll write to you here as soon as they answer.",
    linkOtherNotApproved: "The organizer didn't approve this. If you think that's a mistake, please ask them directly.",
    linkOtherApproved: "The organizer approved — you're in. Let's get started.",
    // To the organizer. `{trip}` is the trip's title; it is said only to them, who own it.
    linkForeignOpened: "Someone else opened your interview link for \"{trip}\". If that wasn't you, get a new link from the dashboard.",
    linkApprovePrompt: "{who} opened your interview link for \"{trip}\" and would run this trip from their own Telegram. Approve to hand this trip to them — for this trip only; your other trips stay as they are. This account will be unlinked from this trip. Decline to leave everything as it is. You can also type approve or decline.",
    linkApproveButton: "Approve",
    linkDeclineButton: "Decline",
    linkApproverApproved: "Done — {who} now runs \"{trip}\" from Telegram, and this account is no longer linked to it.",
    linkApproverDeclined: "Okay — nothing changed.",
    linkApproverGone: "That request isn't open any more.",
    linkApproverNotNow: "I couldn't do that just now. Try again in a moment.",
    linkApproverMany: "More than one request is waiting for you. Please use the buttons under the one you mean.",
    linkTripUntitled: "your trip",
    linkWhoUnknown: "A Telegram account",
    // Posted at the top of the new introduction when the group's own organizer moved it to their next trip.
    groupMovedNotice: "This group now follows {trip}.",
    groupMovedNoticeUntitled: "the new trip",
    // ── The Mini App's way in (#443) ────────────────────────────────────
    // The message carrying the "Open trip" URL button, in a trip's group (pinned
    // there) or answering /app. It says nothing about passwords or access: the
    // button only SELECTS the trip, and the Mini App decides who may open it.
    openTripText: "The trip is one tap away — tap Open trip to see the plan right here in Telegram.",
    openTripButton: "Open trip",
    // Pinning needs the admin right to pin. Said once, with what to do about it;
    // the button above works either way.
    openTripPinFailed: "I couldn't pin the Open trip message. To keep it at the top of the group, make me an admin with the \"Pin messages\" right, then send the group code again. The button works from where it is.",
    // The Mini App is not ready for this bot (or no handle is known): said plainly, not blank.
    openTripUnavailable: "The trip app isn't available yet. The trip site link from /help works as usual.",
    switchInInterview: "We're in the middle of setting up a trip. Let's finish this one first, then I can switch.",
    // Migration 0042's reachability. Worth surfacing: this is the exact state
    // that produced "I don't have a trip for this chat" about a site that was
    // provisioned perfectly.
    tripUnreachable: "(site not responding)",
    // TRIP_MCP_BRIDGE_FAILED (#296): the site works, the companion cannot read it.
    tripBridgeUnreachable: "(assistant can't read the trip right now)",

    // A document after the trip is confirmed. Nothing it says changes the trip
    // until the organizer approves — so every message says what WOULD change,
    // and that nothing has yet.
    correctionReading: "Got it — I'm reading this against your trip. I'll show you anything it would change before anything changes.",
    correctionProposal: "{document} would update your trip:\n{changes}\n\nNothing changes until you approve.",
    correctionConflict:
      "{document} disagrees with your trip about {what} for {entry}: your trip has {held}, the document says {incoming}.\n\nUpdate the trip to the document's version?",
    correctionApprove: "Approve",
    correctionReject: "Keep as it is",
    correctionApplied: "Done — your trip is updated. The site will refresh with it shortly.",
    correctionAppliedSiteLater: "Done — your trip is updated. The site will show it the next time it's rebuilt.",
    correctionRejected: "Okay — nothing changed.",
    correctionStale:
      "Your trip changed after I read that document, so I haven't applied it. Send the document again and I'll check it against the trip as it is now — it won't take long.",
    correctionNotNow: "Your site is being built right now, so the trip can't change this minute. Tap Approve again in a little while.",
    correctionFailed: "I couldn't apply that change, so nothing was changed.",
    correctionNothingNew: "I've read it — everything in it is already in your trip, so there's nothing to change.",
    correctionAlreadyDecided: "That one has already been decided.",
    "correctionChange.added": "• {question}: add {entry}",
    "correctionChange.filled": "• {question}: {entry} — add {what}",
    "correctionChange.answered": "• {question}: {value}",
  },
  he: {
    skip: "⤼ דלג על זו",
    finish: "🏁 סיים",
    carOwedLead: "עוד דבר אחד לפני הסיכום: הזמנתם רכב שכור לטיול? אם כן, כתבו לי איפה ומתי אוספים אותו, מאיזו חברה, ומה מספר האישור (מה שיש לכם) — או לחצו על אחד הכפתורים.",
    noEndDateYet: NO_END_DATE_YET.he,
    noRentalCar: "🚫 אין רכב שכור",
    carNotBookedYet: "⏳ עוד לא הזמנו",
    multiDone: "✔️ סיימתי",
    other: "✏️ משהו אחר…",
    otherPrompt: "ספרו לי בקצרה מה זה:",
    otherNeedsReview: "לא הצלחתי לאמת את זה כרגע, לכן לא שמרתי אותו. נסו שוב בעוד רגע.",
    otherDoesntFit: "לא הצלחתי להבין איזה סוג טיול זה. אפשר לבחור מהאפשרויות או לתאר בכמה מילים.",
    confirm: "✅ אישור",
    keepPlanning: "✏️ עוד לא סיימתי",
    recapHeader: "זה מה שיש לי:",
    recapFooter: "אם הכל נכון — אישור. אם משהו לא מדויק — עוד לא סיימתי.",
    keepPlanningReply: "בטח — ספרו לי מה לשנות ונמשיך משם.",
    fileReceived: "קיבלתי — קורא את זה עכשיו…",
    none: "(אין)",
    skipped: "(דילגו)",
    otherPrefix: "אחר",
    essentialsDone: "זה כל מה שבאמת צריך — מכאן זה רשות. עוד כמה שאלות יעזרו לי להתאים את העוזר לקבוצה: איך אתם אוהבים לטייל, מה אוכלים, על מי לשים לב. תענו על כמה שבא לכם, ותלחצו סיים מתי שתרצו.",
    askMore: "➕ עוד כמה שאלות",
    moreOrSummary: "יש עוד משהו שתרצו להוסיף, או שנרכיב את הכול לסיכום?",
    notSureMoreOrDone: "רק שאדע שהבנתי נכון — עוד כמה שאלות, או שאראה לכם סיכום?",
    confirmFinish: "נשמע שזה הכול — להרכיב לכם את הסיכום?",
    confirmMore: "נשמע שיש עוד מה להוסיף — להמשיך בעוד כמה שאלות?",
    skipOptional: "⤼ דלג",
    documentOffer: "לפני שנתחיל בפרטים — אם כבר יש לכם תוכנית, אישור הזמנה, כרטיסים או גיליון לטיול, שלחו אותו לכאן ואני אקרא אותו במקום שתקלידו הכל.",
    noDocument: "אין לי מסמך",
    companionUnavailable: "אני לא זמין כרגע — מקווה לחזור בקרוב.",
    notMyCommand: "זו לא פקודה שלי — פשוט ענו כאן בצ'אט, או השתמשו בכפתורים.",
    introduction: [
      "היי 👋 אני עוזר הטיולים שלכם מבית Kinerary.",
      "",
      "תנו לי שיחה אחת, ואהפוך את מה שאתם כבר יודעים על הטיול לתוכנית שאפשר לצאת איתה לדרך.",
      "",
      "אשאל אתכם כמה שאלות פשוטות — לאן אתם נוסעים, מתי, מי מגיע, מה חשוב לכל אחד מכם, ואיך אתם אוהבים לטייל. בלי טפסים, בלי שדות נוקשים. פשוט ענו באופן טבעי, בכל שפה שנוח לכם. אם אתם עוד לא יודעים משהו, דלגו עליו — נשלים את זה בהמשך.",
      "",
      "כבר יש לכם אישורי טיסה, הזמנות מלון, כרטיסים, הזמנות, קובצי אקסל, PDF-ים, צילומי מסך, או תוכנית שמישהו כבר הכין? שלחו אותם לכאן. אני אקרא אותם, אוציא מהם את מה שחשוב, ואשתמש במה שכבר ידוע במקום לגרום לכם לחזור על זה.",
      "",
      "תוך כדי, Kinerary בונה זיכרון משותף של הטיול שלכם — התוכניות, ההזמנות, ההעדפות, האנשים, המקומות וההחלטות. אפשר לבקש כל אחד מהם בחזרה בכל שלב, כאן בצ׳אט או באתר הטיול.",
      "",
      "כשנסיים, יהיו לכם אתר טיול פרטי לכל מי שנוסע, ועוזר טיולים אישי שבאמת מכיר את הטיול שלכם.",
      "",
      "אפשר להוסיף אותו לקבוצת המשפחה, לשאול אותו שאלות לפני הטיול או במהלכו, לבדוק מה מתוכנן בהמשך, למצוא הזמנה, לזכור מי הזמין מה, או פשוט לשאול: \"מה אנחנו עושים מחר?\"",
      "",
      "המטרה פשוטה: אתם נהנים מהטיול — Kinerary דואג לכל השאר.",
      "",
      "אז שלחו לי מה שכבר יש לכם, או פשוט כתבו \"בואו נתחיל\" ואני אמשיך משם.",
    ].join("\n"),
    // Plural throughout, like every other Hebrew string here: it addresses the
    // organizer and whoever is travelling with them, and it avoids guessing a
    // gender the control plane has never been told.
    introductionReturning: [
      "ברוכים השבים 👋 כיף לראות אתכם שוב.",
      "",
      "בואו נקים את הטיול הבא שלכם, בדיוק כמו בפעם הקודמת: שיחה אחת, ואהפוך את מה שאתם כבר יודעים לאתר טיול פרטי ולעוזר טיולים לכל מי שנוסע.",
      "",
      "הטיול הקודם שלכם לא משתנה — האתר והעוזר שלו נשארים בדיוק כמו שהם. בזמן שנקים את הטיול הזה, הודעות כאן מגיעות אליי ולא לעוזר ההוא; אפשר לעבור ביניהם עם ‎/trips‎ אחרי שהטיול הזה יוקם.",
      "",
      "שלחו לי מה שכבר יש לכם — הזמנות, כרטיסים, קובץ אקסל, תוכנית שמישהו הכין — או פשוט כתבו \"בואו נתחיל\" ואני אמשיך משם.",
    ].join("\n"),
    resumed: "נמשיך מכאן.",
    scopeEveryone: "כל מי שנוסע",
    beforeWeFinish: "לפני שאוכל להרכיב לכם את הטיול, נשאר דבר אחד שאני צריך:",
    confirmMeans: "אישור מתחיל את ההקמה: אתר הטיול שלכם, והעוזר.",
    intakeConfirmed: "זהו, יש לי הכול — תודה. אני מקים לכם עכשיו את אתר הטיול, וזה לוקח קצת זמן. כשיהיה מוכן, {name} יכתוב לכם לכאן עם הקישור.",
    intakeConfirmedNoName: "זהו, יש לי הכול — תודה. אני מקים לכם עכשיו את אתר הטיול, וזה לוקח קצת זמן. כשיהיה מוכן אשלח לכם לכאן את הקישור.",
    gotIt: "יופי, רשמתי",
    gotItMore: "יופי — הנה מה שרשמתי:",
    documentReading: "קיבלתי — אני קורא את זה עכשיו. זה לוקח דקה; אחר כך אספר לכם מה מצאתי ואשאל רק על מה שחסר.",
    documentRead: "הנה מה שלקחתי מהמסמך:",
    documentCorrect: "אם משהו מזה לא נכון פשוט תגידו לי ואתקן — אין לחץ, גם אחר כך אפשר. בינתיים נמשיך:",
    documentPlanned: "מקומות מהמסמך",
    askOtherTravellers: "מי הנוסעים האחרים? כתבו את השמות שלהם כפי שהם מופיעים בכרטיס.",
    documentNothing: "קראתי, אבל לא מצאתי שם מידע על הטיול. לא נורא — פשוט אשאל.",
    documentNothingNew: "קראתי — כל מה שבמסמך כבר נמצא אצלי, כך שאין מה להוסיף. ממשיכים:",
    suggestionIntro: "מהמסמך שלכם — זה נכון?",
    suggestionYes: "✅ כן, נכון",
    suggestionNo: "✏️ לא",
    organizerNameConfirm: "אני רק מוודא שאתה הוא {name}",
    knownStopConfirm: "אתם נוסעים ל{place}, {start} – {end}. זו התחנה היחידה?",
    seedHi: "היי {name} 👋",
    seedHiAnon: "היי 👋",
    seedHelp: "אני עוזר הטיולים שלכם מבית Kinerary, ואשמח לעזור לכם לתכנן {trip}. איזה כיף! 🎉",
    seedTripPlaceMonth: "את הטיול ל{place} ב{month}",
    seedTripPlace: "את הטיול ל{place}",
    seedTripAny: "את הטיול",
    seedStart: "בואו נתחיל",
    seedInvite: "כדי שנתכנן את הטיול שהכי מתאים לכם, נעבור על כמה שאלות קצרות. אם יש לכם תוכנית טיול, כרטיסי טיסה או כל הזמנה אחרת, שלחו לי אותם כאן בצ׳אט ואלמד מהם עוד על הטיול. אז בואו נתחיל!",
    seedReturningNote: "הטיול הקודם שלכם לא משתנה — האתר והעוזר שלו נשארים בדיוק כמו שהם. בזמן שנקים את הטיול הזה, הודעות כאן מגיעות אליי ולא לעוזר ההוא; אפשר לעבור ביניהם עם ‎/trips‎ אחרי שהטיול הזה יוקם.",
    documentUnsure: "קראתי, ומצאתי כמה דברים שאני לא בטוח שקראתי נכון — אבדוק איתכם כל אחד מהם בהמשך.",
    documentWillCheck: "לא בטוח שקראתי נכון — אבדוק איתכם",
    documentMoreTravelers: "מסמך נוסף מזכיר גם את {names} — להוסיף אותם לנוסעים?",
    documentMoreTravelersDeclined: "בסדר — השארתי את רשימת הנוסעים כמו שהייתה.",
    documentDays: "הוספתי גם את התוכנית היומית מהמסמך לכל עצירה — תראו אותה באתר של הטיול, ותמיד אפשר לשנות.",
    documentExtractFailed: "קראתי, אבל לא הצלחתי להבין את זה כרגע — זה עליי, לא על הקובץ. אשאל במקום, ואפשר לשלוח שוב מאוחר יותר.",
    documentUnreadable: "לא הצלחתי לקרוא את הקובץ — יכול להיות שזו סריקה או תמונה ולא מסמך טקסט. אפשר לשלוח קובץ אחר אם יש, או שנמשיך ואשאל במקום.",
    documentIdentity: "זה נראה כמו דרכון או תעודת זהות — לא קראתי אותו. אני לא צריך מסמכי זיהוי כדי להקים את הטיול, אז אין סיבה שאחזיק אחד כזה. אישורי הזמנה, כרטיסים ותוכניות — אלה המועילים.",
    documentPartial: "הצלחתי לקרוא רק חלק מזה — חלק מהקובץ סרוק, או שהוא ארוך מכדי לקרוא בבת אחת. השתמשתי במה שהצלחתי לקרוא; אם משהו ממנו חסר למטה, ספרו לי או שלחו את החלק הזה בנפרד.",
    documentNotKept: "קראתי את הקובץ, אבל כרגע לא הצלחתי לשמור אותו עצמו, ולכן הוא עדיין לא יצורף לטיול. אפשר לשלוח אותו שוב בעוד קצת זמן.",
    messagePartial: "ההודעה הזאת ארוכה מכדי שאוכל לקרוא אותה בבת אחת, אז התבססתי על החלק הראשון שלה. אם משהו מהסוף חסר, שלחו אותו שוב בהודעה נפרדת.",
    itineraryPartial: "התוכנית היומית שהוספתי מכסה רק חלק מהמסמכים — יחד הם ארוכים מכדי שאתכנן מהם בבת אחת. בדקו את הימים באתר הטיול; אם משהו חסר, שלחו את המסמך הזה לבד.",
    documentAlreadyRead: "את זה כבר יש לי — קראתי אותו קודם, כך שאין ממנו משהו חדש להוסיף. ממשיכים:",
    documentConflict: "שני מסמכים שלכם לא מסכימים לגבי {what} של {entry}. אצלי רשום {held}, אבל ב-\"{document}\" כתוב {incoming}. מה נכון?",
    documentConflictKeep: "להשאיר {held}",
    documentConflictReplace: "להחליף ל-{incoming}",
    documentConflictKept: "נשאר כמו שהיה.",
    documentConflictReplaced: "עודכן.",
    documentConflictStale: "זה כבר הוכרע.",
    changePendingBlocksConfirm: "יש שינוי שממתין לאישור — עדכנו אותו או השאירו הכול כמו שהיה, ורק אז נסיים.",
    "change.header": "כך הבנתי — עדיין לא שיניתי כלום:",
    "change.footer": "לעדכן? לחצו על כפתור, או פשוט ענו כן או לא.",
    "change.apply": "כן, לעדכן",
    "change.cancel": "לא, להשאיר כמו שהיה",
    "change.line.field": "• {entry}: {field} {from} ← {to}",
    "change.line.add": "➕ להוסיף {entry}",
    "change.line.remove": "➖ להסיר {entry}",
    "change.line.replace": "🔁 להחליף את {from} ב{to}",
    "change.line.dropsField": "• {entry}: הסרת ה{field}",
    "change.line.reorder": "↕ סדר חדש: {order}",
    "change.line.unchanged": "נשאר בדיוק כמו שהוא: {entries}",
    "change.line.unchangedMore": "נשאר בדיוק כמו שהוא: {entries} ועוד {count}.",
    "change.field.start": "תאריך התחלה",
    "change.field.end": "תאריך סיום",
    "change.field.name": "שם",
    "change.field.name_en": "שם באנגלית",
    "change.field.age": "גיל",
    "change.field.family": "משפחה",
    "change.field.accommodation": "מלון",
    "change.field.planned": "מקומות מתוכננים",
    "change.field.generic": "פרטים",
    "change.value.none": "(כלום)",
    "change.warn.daysDropped": "⚠️ ימים שיוסרו מ{entry}: {dates}",
    "change.warn.outsideTripDates.start": "⚠️ {entry} תתחיל לפני היום הראשון של הטיול ({tripDate}).",
    "change.warn.outsideTripDates.end": "⚠️ {entry} תסתיים אחרי היום האחרון של הטיול ({tripDate}).",
    "change.warn.bookingInRemovedStop.unknown": "⚠️ ההזמנה {booking} נופלת בתוך {stop} ונשארת ברשומה. אני לא יודע מה תנאי הביטול שלה — כדאי לבדוק מול הספק לפני שמסירים.",
    "change.warn.bookingInRemovedStop.non_refundable": "⚠️ ההזמנה {booking} נופלת בתוך {stop} ונשארת ברשומה. לפי מה שרשום אצלי היא מסומנת כבלתי ניתנת להחזר או לביטול, אבל אני לא יכול לדעת מה התנאים בפועל — כדאי לבדוק מול הספק לפני שמסירים.",
    "change.warn.bookingForRemovedTraveller.unknown": "⚠️ ההזמנה {booking} על שם {traveller}. אני לא יודע מה תנאי הביטול שלה — כדאי לבדוק מול הספק לפני שמסירים.",
    "change.warn.bookingForRemovedTraveller.non_refundable": "⚠️ ההזמנה {booking} על שם {traveller}. לפי מה שרשום אצלי היא מסומנת כבלתי ניתנת להחזר או לביטול, אבל אני לא יכול לדעת מה התנאים בפועל — כדאי לבדוק מול הספק לפני שמסירים.",
    "change.warn.bookingInRemovedStop.more": "⚠️ ועוד {count} הזמנות מאושרות נופלות בתוך {stop} ונשארות ברשומה. אני לא יודע מה תנאי הביטול שלהן — כדאי לבדוק אותן מול הספק לפני שמסירים.",
    "change.warn.bookingInRemovedStop.moreNonRefundable": "⚠️ ועוד {count} הזמנות מאושרות נופלות בתוך {stop} ונשארות ברשומה. מבין ההזמנות שרשומות אצלי כבלתי ניתנות להחזר או לביטול: {nonRefundable}. אני לא יכול לדעת מה התנאים בפועל — כדאי לבדוק מול הספק לפני שמסירים.",
    "change.warn.bookingForRemovedTraveller.more": "⚠️ ועוד {count} הזמנות מאושרות על שם {traveller}. אני לא יודע מה תנאי הביטול שלהן — כדאי לבדוק אותן מול הספק לפני שמסירים.",
    "change.warn.bookingForRemovedTraveller.moreNonRefundable": "⚠️ ועוד {count} הזמנות מאושרות על שם {traveller}. מבין ההזמנות שרשומות אצלי כבלתי ניתנות להחזר או לביטול: {nonRefundable}. אני לא יכול לדעת מה התנאים בפועל — כדאי לבדוק מול הספק לפני שמסירים.",
    "change.warn.removesEverything.phases": "⚠️ זה יסיר את כל התחנות — את כל מסלול הטיול.",
    "change.warn.removesEverything.travelers": "⚠️ זה יסיר את כל הנוסעים — את כל הרשימה.",
    "change.warn.bookingsWhoseNameUnknown": "⚠️ לא ברור לי על שם מי רשומות ההזמנות המאושרות (טיסות או כרטיסים): {count}. כדאי לבדוק אותן לפני שמסירים מישהו.",
    "change.effect.organizerIdentityReopens": "אז אצטרך לשאול שוב מי מהנוסעים אתם.",
    "change.effect.dietaryScopeNamesNobody": "הצורך התזונתי \"{need}\" הוגדר עבור {name}, שכבר לא יהיה ברשימה.",
    "change.blocked.overlap": "זה יגרום לחפיפה בין התחנות: {stops}.\nכתבו לי את התאריכים שאתם רוצים לכולן — אני לא אזיז אף אחת מהן בעצמי.",
    "change.blocked.moveDated": "ל{stop} יש תאריכים, אז מקומה בסדר נגזר מהם. כתבו לי את התאריכים שאתם רוצים לה ולתחנות שלידה.",
    "change.blocked.datesReversed": "{stop} תסתיים לפני שהיא מתחילה. אילו תאריכים התכוונתם?",
    "change.blocked.invalid": "אי אפשר לשמור את זה כמו שזה ({detail}). אפשר לנסח שוב?",
    "change.blocked.possibleDuplicate": "האם {name} כבר ברשימה ({candidates}), או שזה נוסע חדש? אם זה אותו אדם, כתבו מה לשנות; אם זה מישהו חדש, כתבו את שמו המלא.",
    "change.blocked.generic": "לא הצלחתי להבין את השינוי הזה. אפשר לנסח שוב במשפט אחד?",
    "change.ask.which": "למי או למה התכוונתם ב\"{name}\"?",
    "change.ask.whichNone": "לא מצאתי את \"{name}\" בין {noun}, ואין שם עדיין מה לבחור. אפשר לכתוב לי למה התכוונתם, או לבטל.",
    "change.ask.choose": "למה התכוונתם?",
    "change.noun.stops": "התחנות שלכם",
    "change.noun.travellers": "הנוסעים שלכם",
    "change.option.rename_stop": "לשנות את השם של {from} ל{to} (ולשמור על התאריכים)",
    "change.option.replace_stop": "להחליף את {from} בתחנה אחרת, {to}",
    "change.option.add_stop": "להוסיף את {to} כתחנה נוספת",
    "change.option.update_stop": "לשנות את {from}",
    "change.option.remove_stop": "להסיר את {from}",
    "change.option.move_stop": "להזיז את {from}",
    "change.option.add_traveller": "להוסיף את {to} כנוסע חדש",
    "change.option.update_traveller": "לשנות את {from}",
    "change.option.remove_traveller": "להסיר את {from}",
    "change.applied": "בוצע — עודכן.",
    "change.cancelled": "בסדר — נשאר בדיוק כמו שהיה.",
    "change.stale": "התשובה השתנתה אחרי שהראיתי לכם את זה, אז לא עדכנתי כלום. הנה השינוי שוב, מול מה שיש לי עכשיו:",
    "change.alreadyApplied": "השינוי הזה כבר בוצע.",
    "change.gone": "השינוי הזה כבר לא ממתין.",
    "change.stillBlocked": "אי אפשר לבצע את השינוי עדיין — ענו על השאלה למעלה, או השאירו הכול כמו שהיה.",
    "change.notUnderstood": "לא הייתי בטוח מה רציתם לשנות, אז לא שיניתי כלום. כתבו לי במשפט אחד, למשל: \"טוקיו מה-20 עד ה-25 בספטמבר\" או \"רות בת 71\".",
    "change.notUnderstoodAbout": "לא הייתי בטוח מה רציתם לשנות ב{what}, אז לא שיניתי כלום. כתבו לי שוב במשפט אחד.",
    "change.updated": "השינוי הזה עודכן אחרי שהראיתי לכם אותו, אז לא עדכנתי כלום. הנה השינוי העדכני:",
    "change.tooBig": "זה הרבה בבת אחת — קודם ענו על השינוי שממתין (לעדכן או להשאיר כמו שהיה), ואז שלחו את השאר.",
    "change.tooBigFresh": "זה יותר מדי להצגה בהודעה אחת — שלחו את זה בחלקים קטנים יותר.",
    "change.droppedTooBig": "השינוי הזה גדל מדי מכדי להציג אותו, אז ביטלתי אותו — לא שיניתי כלום.",
    "change.sessionConfirmed": "פרטי הטיול כבר אושרו, ולכן אי אפשר לשנות אותם כאן.",
    "change.uneditable": "אי אפשר לשנות את {what} בהקלדה — הרשימה נשמרה בצורה שאני לא יכול לערוך, ולכן לא שיניתי כלום. אפשר להמשיך מאיפה שעצרנו.",
    "change.sendFailed": "לא הצלחתי להציג לכם את השינוי עכשיו, והוא ממתין. עדיין לא שיניתי כלום. ענו \"כן\" או \"לא\" ואציג אותו שוב — ורק אחרי שתראו אותו תוכלו לאשר או להשאיר הכול כמו שהיה.",
    "change.droppedUnshown": "לא הצלחתי להראות לכם את השינוי, אז ביטלתי אותו — לא שיניתי כלום. אם עדיין תרצו אותו, כתבו לי שוב.",
    "change.invalid.detail.travelers": "זה לא יותיר אף נוסע בטיול",
    "change.invalid.detail.generic": "זה לא מתאים למה שאני יכול לשמור",
    "conflictField.start": "תאריך ההתחלה",
    "conflictField.end": "תאריך הסיום",
    "conflictField.date": "התאריך",
    "conflictField.confirmation": "מספר האישור",
    "conflictField.accommodation.name": "המלון",
    "conflictField.accommodation.confirmation": "מספר האישור של המלון",
    "conflictField.default": "הפרטים",
    expiringSoon:
      "אם לא אשמע מכם, אסגור את השיחה בעוד כ-10 דקות — שום דבר לא הולך לאיבוד, כל מה שסיפרתם שמור. שלחו משהו ונמשיך.",
    didNotFollow: "סליחה — לא הבנתי בדיוק. הנה מה שאני מחכה לו:",
    readerDown: "כרגע אין לי אפשרות לקרוא תשובות מוקלדות. התקלה אצלנו, לא בתשובה. אפשר ללחוץ על אחת האפשרויות אם יש, או לנסות שוב בעוד כמה דקות.",
    readerStillDown: "עדיין אין לי אפשרות לקרוא תשובות מוקלדות. שמרתי את מה שנכתב ואמשיך מזה כשהתקלה תתוקן. אין צורך לכתוב שוב.",
    recapNothingCaptured: "אפשר להוסיף או לשנות כאן — כתבו לי במשפט אחד מה ואיפה, למשל: \"נישן במלון X בקיוטו\" או \"רות בת 71\". אם הכול נכון, לחצו אישור.",
    couldNotPlace: "הבנתי שרציתם להוסיף משהו, אבל לא הצלחתי להבין לאן זה שייך. כתבו לי את זה במשפט אחד עם המקום, למשל: \"נישן במלון X בקיוטו\" — או בחרו למטה.",
    stillWaitingBeforeExpiry:
      "אם לא אשמע מכם, אסגור את השיחה בעוד כ-10 דקות — שום דבר לא הולך לאיבוד, כל מה שסיפרתם שמור. זה מה שאני עדיין מחכה לו:",
    expired: "סגרתי את השיחה בינתיים — כל מה שסיפרתם שמור, שום דבר לא הלך לאיבוד. כדי להמשיך צריך קישור ראיון חדש; בקשו ממי שהקים לכם את הטיול ונמשיך בדיוק מאיפה שעצרנו.",
    expiredWriteAfter:
      "השיחה הזו נסגרה, אז אני לא יכול להוסיף את זה לטיול. קישור הפעלה חדש לראיון יחזיר אותנו לאן שהיינו — אותו סוג קישור שפתח לנו את השיחה. בקשו קישור חדש ממי שהקים לכם את הטיול, וכל מה שכבר סיפרתם עדיין יהיה שם.",
    expiredWriteAfterDashboard:
      "השיחה הזו נסגרה, אז אני לא יכול להוסיף את זה לטיול. היכנסו לטיול בלוח הבקרה וקבלו שם קישור חדש לראיון — כשתפתחו אותו נמשיך מאיפה שעצרנו, וכל מה שכבר סיפרתם עדיין יהיה שם.",
    resumedOpening: "ברוכים השבים — ממשיכים מאיפה שעצרנו.",
    tripsHeader: "הטיולים שלך:",
    tripsCurrent: "← הצ׳אט הזה",
    tripsFooter: "בחרו אחד כדי לחבר אליו את הצ׳אט הזה.",
    tripsEmpty: "אין לי עדיין טיולים המשויכים לצ׳אט הזה. פתחו את הקישור מההרשמה ל‑Kinerary ונקים אחד יחד.",
    sessionFresh: "✨ מתחילים מחדש. השיחה הקודמת נסגרה - ספרו לי במה אפשר לעזור.",
    tripsInGroup: "אני יכול להראות את הטיולים שלך רק בצ׳אט הפרטי בינינו.",
    // Owner's wording, masculine like the strings around it: no trip is known
    // for this chat, so there is no stated bot_gender to honour.
    joinedUnbound: "שמח להצטרף לקבוצה, אבל אני צריך את מפתח ההצטרפות לטיול כדי לעזור.",
    switchDone: "הצ׳אט הזה מחובר עכשיו אל",
    switchUnchanged: "הצ׳אט הזה כבר מחובר אל",
    switchNoCompanion: "האתר מוכן — אני עדיין מסיים את העוזר של הטיול הזה, אז תנו לי רגע לפני שתשאלו אותי עליו.",
    switchRefused: "אני לא יכול לעבור לשם. שלחו ‎/trips‎ כדי לראות את הטיולים שיש לי עבורכם.",
    switchInGroup: "אני יכול להחליף טיול רק בצ׳אט הפרטי בינינו — הקבוצה הזו נשארת על הטיול שלה.",
    telegramLinked: "בוצע — חשבון הטלגרם הזה מקושר עכשיו אל \"{trip}\". שלחו ‎/trips‎ כדי לראות אותו, ו‎/switch‎ כדי לדבר איתו מהצ׳אט הזה.",
    telegramLinkRefused: "הקישור הזה לא עבד — ייתכן שפג תוקפו או שכבר נעשה בו שימוש. היכנסו ל-Kinerary, מצאו את הטיול ובחרו Link Telegram כדי לקבל קישור חדש.",
    // ── טלגרם ראשי לכל חשבון, ומארגנים משניים (#523) ─────────────────────────
    mainTelegramLinked: "בוצע — חשבון הטלגרם הזה הוא עכשיו הטלגרם הראשי שלכם ב-Kinerary. הוא מנהל את כל הטיולים שלכם, אלה שיש לכם עכשיו ואלה שתיצרו בהמשך. שלחו ‎/trips‎ כדי לראות אותם, ו‎/switch‎ כדי לדבר עם אחד מהם מהצ׳אט הזה.",
    mainTelegramLinkedReplaced: "בוצע — חשבון הטלגרם הזה הוא עכשיו הטלגרם הראשי שלכם ב-Kinerary, והחשבון שבו השתמשתם קודם נותק מהטיולים שלכם. הוא מנהל את כל הטיולים שלכם, אלה שיש לכם עכשיו ואלה שתיצרו בהמשך. שלחו ‎/trips‎ כדי לראות אותם.",
    mainTelegramReplaced: "חשבון טלגרם אחר חובר עכשיו כטלגרם הראשי של חשבון ה-Kinerary שלכם, ולכן החשבון הזה כבר לא מנהל את הטיולים שלכם. אם זה לא הייתם אתם, היכנסו ל-Kinerary וחברו את החשבון הזה מחדש.",
    secondaryJoined: "בוצע — מעכשיו אתם מארגנים את \"{trip}\" מהטלגרם. שלחו ‎/trips‎ כדי לראות אותו, ‎/switch‎ כדי לדבר איתו מהצ׳אט הזה, ושאלו אותי עליו כל דבר. אי אפשר להוסיף מארגנים, ליצור קישורים או לראות את שאר הטיולים של המארגן.",
    secondaryAlready: "אתם כבר מארגנים את \"{trip}\", ולכן הקישור הזה לא מיועד לכם. הוא מוסיף מישהו אחר — שלחו אותו אליו.",
    secondaryRefused: "הקישור הזה לא עבד — ייתכן שפג תוקפו או שכבר נעשה בו שימוש. בקשו מהמארגן של הטיול קישור חדש.",
    secondaryJoinedNotice: "{who} הצטרף כמארגן אל \"{trip}\". אפשר לארגן את הטיול מהטלגרם ולפתוח את תצוגת המארגן באתר הטיול. אי אפשר להוסיף מארגנים, ליצור קישורים, לאשר בקשות או לראות את שאר הטיולים שלכם. אפשר להסיר אותו מעמוד הטיול ב-Kinerary.",
    groupMoveNotOrganizer: "הקבוצה הזו שייכת לטיול אחר. רק מי שמארגן אותו יכול להעביר אותה.",
    // ── מארגן אחד, טלגרם אחד (#519) ──────────────────────────────────────
    linkOtherBelongs: "הקישור הזה נוצר עבור מארגן אחר, ולכן אני לא יכול לפתוח אותו עבורכם. אם הוא אמור להיות שלכם, בקשו אותו מהמארגן.",
    linkOtherAsked: "הקישור הזה שייך למארגן אחר. ביקשתי מהמארגן לאשר אתכם, ואכתוב לכם כאן ברגע שיענה.",
    linkOtherNotApproved: "המארגן לא אישר את זה. אם לדעתכם זו טעות, פנו אל המארגן ישירות.",
    linkOtherApproved: "המארגן אישר — אתם בפנים. מתחילים.",
    linkForeignOpened: "מישהו אחר פתח את קישור הראיון שלכם עבור \"{trip}\". אם זה לא הייתם אתם, קבלו קישור חדש מלוח הבקרה.",
    linkApprovePrompt: "קישור הראיון שלכם עבור \"{trip}\" נפתח על ידי {who}. אשרו כדי שהטיול הזה ינוהל מהחשבון שלהם בטלגרם — לטיול הזה בלבד, ושאר הטיולים שלכם נשארים כפי שהם. החשבון הזה ינותק מהטיול הזה. דחו כדי להשאיר הכול כמו שהוא. אפשר גם לכתוב מאשרים או דוחים.",
    linkApproveButton: "אישור",
    linkDeclineButton: "דחייה",
    linkApproverApproved: "בוצע — \"{trip}\" מנוהל עכשיו מהחשבון של {who} בטלגרם, והחשבון הזה כבר לא מקושר אליו.",
    linkApproverDeclined: "בסדר — לא השתנה כלום.",
    linkApproverGone: "הבקשה הזו כבר לא פתוחה.",
    linkApproverNotNow: "לא הצלחתי לעשות את זה כרגע. נסו שוב בעוד רגע.",
    linkApproverMany: "יש כמה בקשות שממתינות לכם. השתמשו בכפתורים שמתחת לבקשה שהתכוונתם אליה.",
    linkTripUntitled: "הטיול שלכם",
    linkWhoUnknown: "חשבון טלגרם",
    groupMovedNotice: "מעכשיו הקבוצה הזו מלווה את {trip}.",
    groupMovedNoticeUntitled: "הטיול החדש",
    openTripText: "הטיול במרחק לחיצה — לחצו על פתיחת הטיול כדי לראות את התוכנית כאן בטלגרם.",
    openTripButton: "פתיחת הטיול",
    openTripPinFailed: "לא הצלחתי להצמיד את הודעת פתיחת הטיול. כדי שתישאר בראש הקבוצה, הפכו אותי למנהל עם ההרשאה \"הצמדת הודעות\" ושלחו שוב את קוד הקבוצה. הכפתור עובד גם מהמקום שבו הוא נמצא.",
    openTripUnavailable: "אפליקציית הטיול עדיין לא זמינה. הקישור לאתר הטיול מ-‎/help ממשיך לעבוד כרגיל.",
    switchInInterview: "אנחנו באמצע הקמת טיול. בואו נסיים את זה קודם, ואז אוכל להחליף.",
    tripUnreachable: "(האתר לא מגיב)",
    tripBridgeUnreachable: "(לצערי אני לא יכול לקרוא את נתוני הטיול כרגע)",

    correctionReading: "קיבלתי — אני קורא את זה מול הטיול שלכם. כל מה שזה ישנה אראה לכם לפני שמשהו משתנה.",
    correctionProposal: "{document} יעדכן את הטיול שלכם:\n{changes}\n\nשום דבר לא משתנה עד שתאשרו.",
    correctionConflict:
      "{document} לא מסכים עם הטיול לגבי {what} של {entry}: בטיול כתוב {held}, ובמסמך {incoming}.\n\nלעדכן את הטיול לפי המסמך?",
    correctionApprove: "לאשר",
    correctionReject: "להשאיר כמו שזה",
    correctionApplied: "בוצע — הטיול עודכן. האתר יתעדכן בהתאם בקרוב.",
    correctionAppliedSiteLater: "בוצע — הטיול עודכן. האתר יציג את זה בבנייה הבאה שלו.",
    correctionRejected: "בסדר — שום דבר לא השתנה.",
    correctionStale:
      "הטיול השתנה אחרי שקראתי את המסמך, אז לא החלתי את השינוי. שלחו את המסמך שוב ואבדוק אותו מול הטיול כמו שהוא עכשיו — זה לא ייקח הרבה.",
    correctionNotNow: "האתר שלכם נבנה ממש עכשיו, אז אי אפשר לשנות את הטיול כרגע. לחצו שוב על אישור בעוד כמה דקות.",
    correctionFailed: "לא הצלחתי להחיל את השינוי, אז שום דבר לא השתנה.",
    correctionNothingNew: "קראתי — כל מה שבמסמך כבר נמצא בטיול, כך שאין מה לשנות.",
    correctionAlreadyDecided: "על זה כבר הוחלט.",
    "correctionChange.added": "• {question}: להוסיף את {entry}",
    "correctionChange.filled": "• {question}: {entry} — להוסיף {what}",
    "correctionChange.answered": "• {question}: {value}",
  },
};

/**
 * What each `trips.lifecycle_state` means to the person who owns the trip.
 *
 * The raw enum is an engineering vocabulary — `ready_private`,
 * `provisioning_approved` — and showing it in a trip list asks the organizer
 * to learn a state machine to answer "is my site up?". Twelve states collapse
 * to the handful of situations they can actually tell apart.
 *
 * A state with no entry falls through to the raw value rather than to a blank:
 * a reader seeing `sealed` and not knowing what it means is a smaller failure
 * than a trip whose status line is empty.
 */
const LIFECYCLE_COPY: Record<string, Localised> = {
  pending_signup_approval: { en: "waiting for approval", he: "ממתין לאישור" },
  draft: { en: "not started", he: "טרם התחיל" },
  intake_in_progress: { en: "setting it up", he: "בהקמה" },
  intake_confirmed: { en: "details confirmed", he: "הפרטים אושרו" },
  planned: { en: "planned", he: "מתוכנן" },
  provisioning_approved: { en: "building", he: "בבנייה" },
  provisioning: { en: "building", he: "בבנייה" },
  ready_private: { en: "site ready", he: "האתר מוכן" },
  activation_approved: { en: "site ready", he: "האתר מוכן" },
  active: { en: "live", he: "פעיל" },
  completed: { en: "finished", he: "הסתיים" },
  sealed: { en: "archived", he: "בארכיון" },
};

/** The organizer-facing name for a trip's lifecycle state. */
export function lifecycleLabel(state: string, language: Language = DEFAULT_LANGUAGE): string {
  return pick(LIFECYCLE_COPY[state], language) ?? state;
}

export function uiString(key: string, language: Language = DEFAULT_LANGUAGE): string {
  return UI_STRINGS[language]?.[key] ?? UI_STRINGS[DEFAULT_LANGUAGE][key] ?? key;
}

const MONTHS: Record<Language, readonly string[]> = {
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  he: ["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"],
};

/**
 * A stored YYYY-MM-DD as the organizer would say it: "19 בספטמבר 2026",
 * "September 19, 2026". Null for anything that is not exactly a real calendar
 * day, so the caller shows the text as written rather than a date it invented.
 *
 * Why not `Intl.DateTimeFormat`: the relay runs on whatever Node the host has,
 * and a build without full ICU renders Hebrew months as English, silently. A
 * twelve-word table cannot drift with the runtime.
 */
export function readableDate(iso: string, language: Language = DEFAULT_LANGUAGE): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  const name = (MONTHS[language] ?? MONTHS[DEFAULT_LANGUAGE])[month - 1];
  return language === "he" ? `${day} ב${name} ${year}` : `${name} ${day}, ${year}`;
}

/** What a seeded session starts from, as the opening says it (the shape `interview.ts` calls `SeededOpening`). */
export interface SeededOpeningFacts {
  destination: string | null;
  departureDate: string | null;
  returnDate: string | null;
  organizerName: string | null;
}

/**
 * The month a trip departs in, in words -- "November" / "נובמבר" -- or both months when it crosses one:
 * "November–December". Taken from the dates as given (a real `YYYY-MM-DD` only; anything `readableDate` refuses is
 * ignored), the departure first. Null when there is no usable date: the opening then names no month.
 */
export function tripMonthInWords(departureIso: string | null, returnIso: string | null, language: Language = DEFAULT_LANGUAGE): string | null {
  const names = MONTHS[language] ?? MONTHS[DEFAULT_LANGUAGE];
  const monthOf = (iso: string | null): number | null => {
    if (!iso || readableDate(iso, language) === null) return null;
    return Number(iso.trim().slice(5, 7)) - 1;
  };
  const from = monthOf(departureIso);
  const until = monthOf(returnIso);
  const first = from ?? until;
  if (first === null) return null;
  const second = from !== null ? until : null;
  return second !== null && second !== first ? `${names[first]}\u2013${names[second]}` : names[first]!;
}

/**
 * The opening of an interview for a trip created on the dashboard (#438, AC-13; #548, in Dror's wording of 2026-11-13):
 * a greeting that names the organizer, says who is writing, names the place and the month they are going, and then, as
 * its own paragraph, says a few short questions follow and that a plan, a ticket or a booking can be sent instead. It
 * is the WHOLE opening -- the older introduction is not sent -- and `renderOpeningMessages` puts a "Let's start"
 * button under it.
 *
 *   "Hi Dana 👋
 *    I'm your Kinerary travel assistant, and I'd love to help you plan your trip to Japan in April. How exciting! 🎉
 *
 *    To plan the trip that suits you best, I'll ask a few short questions. If you have a trip plan, … So let's start!"
 *
 * Only what is known is said: no name drops "Dana" ("Hi 👋"), no dates drops the month, no destination says "your
 * trip". It never names where the values came from, and never prints a date as `YYYY-MM-DD`. A date `readableDate`
 * will not render counts as no date. `returningNote`, when given, is its own paragraph between the two.
 *
 * `destination` and `organizerName` are shown exactly as given: the caller decides whether they are the interview
 * language's own spelling (`native-names.ts`) or, when that was not possible, the English as entered.
 */
export function seededOpening(seeded: SeededOpeningFacts, language: Language = DEFAULT_LANGUAGE, returningNote?: string): string {
  const fill = (key: string, values: Record<string, string>) =>
    Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, () => value), uiString(key, language));
  const name = seeded.organizerName?.trim();
  const place = seeded.destination?.trim();
  const hi = name ? fill("seedHi", { name }) : uiString("seedHiAnon", language);
  const month = place ? tripMonthInWords(seeded.departureDate, seeded.returnDate, language) : null;
  const trip = !place ? uiString("seedTripAny", language)
    : month ? fill("seedTripPlaceMonth", { place, month }) : fill("seedTripPlace", { place });
  const paragraphs = [`${hi}\n${fill("seedHelp", { trip })}`, returningNote, uiString("seedInvite", language)];
  return paragraphs.filter((p): p is string => Boolean(p)).join("\n\n");
}

function pick(localised: Localised | undefined, language: Language): string | null {
  if (!localised) return null;
  return localised[language] ?? localised[DEFAULT_LANGUAGE] ?? null;
}

/** The question as asked after a no to the offer built from what is known; the plain question where it has none. */
export function askTextAfterKnownDeclined(question: IntakeQuestion, language: Language = DEFAULT_LANGUAGE): string {
  return pick(INTAKE_COPY[question.id]?.askKnown, language) ?? askText(question, language);
}

/** The heading over the stop an organizer accepted with Yes (see `QuestionCopy.knownDone`); the plain question where it has none. */
export function askTextKnownConfirmed(question: IntakeQuestion, language: Language = DEFAULT_LANGUAGE): string {
  return pick(INTAKE_COPY[question.id]?.knownDone, language) ?? askText(question, language);
}

/**
 * "You're going to Gatecity, November 14, 2027 – November 21, 2027. Is that the only stop?" (#438, AC-12): the place
 * and both dates in words, never as `YYYY-MM-DD`, in the same wording the seeded opening uses. Null when a date is
 * not a real day -- the caller then has nothing to confirm and asks the question as it always did.
 */
export function knownStopConfirmText(place: string, startIso: string, endIso: string, language: Language = DEFAULT_LANGUAGE): string | null {
  const start = readableDate(startIso, language);
  const end = readableDate(endIso, language);
  if (!start || !end) return null;
  return uiString("knownStopConfirm", language)
    .replace("{place}", () => place).replace("{start}", () => start).replace("{end}", () => end);
}

/** What the sentence is worded for. Today only "one person", read from the record (`soloWording`). */
export interface AskWording {
  solo?: boolean;
}

/**
 * The wording a question carries when none is given: the session view hands the router a COPY of a question with `solo`
 * set (`IntakeQuestion.solo`), so every place that draws it through `askText` or `unsettledText` says it for one person
 * without each caller having to know.
 */
function wordingOf(question: IntakeQuestion): AskWording {
  return { solo: question.solo === true };
}

/**
 * The sentence to put to the organizer. Falls back to the agent-facing prompt.
 *
 * `wording.solo` picks the one-person copy for the questions that have it (`QuestionCopy.askSolo`); every other
 * question, and every call without it, is exactly as it was.
 */
export function askText(question: IntakeQuestion, language: Language = DEFAULT_LANGUAGE, wording: AskWording = wordingOf(question)): string {
  const copy = INTAKE_COPY[question.id];
  return (wording.solo ? pick(copy?.askSolo, language) : null) ?? pick(copy?.ask, language) ?? question.prompt;
}

/**
 * Asking again for a question whose recorded answer does not settle it, quoting
 * what was written. Falls back to the plain question.
 *
 * `matchKind` is `IntakeQuestion.unsettledMatchKind`'s reading of WHY the
 * answer did not settle the question — `"ambiguous"` reads the `ambiguous`
 * template (falling back to `unsettled` if a question has none); anything
 * else, or absent, reads `unsettled` as before.
 */
export function unsettledText(
  question: IntakeQuestion,
  written: string,
  language: Language = DEFAULT_LANGUAGE,
  matchKind?: string,
  wording: AskWording = wordingOf(question),
): string {
  const copy = INTAKE_COPY[question.id];
  const template = matchKind === "ambiguous"
    ? pick(copy?.ambiguous, language) ?? pick(copy?.unsettled, language)
    : (wording.solo ? pick(copy?.unsettledSolo, language) : null) ?? pick(copy?.unsettled, language);
  // A stored date is YYYY-MM-DD; an organizer is never shown that form.
  const answer = readableDate(written, language) ?? written.trim();
  return template ? template.replace("{answer}", answer) : askText(question, language, wording);
}

/** The short noun for a recap line. Falls back to the sentence, then the prompt. */
export function recapLabel(question: IntakeQuestion, language: Language = DEFAULT_LANGUAGE): string {
  return pick(INTAKE_COPY[question.id]?.recap, language) ?? askText(question, language);
}

/** A button's label. Falls back to the English label in the question set. */
export function optionLabel(
  question: IntakeQuestion,
  optionId: string,
  language: Language = DEFAULT_LANGUAGE,
): string {
  const translated = pick(INTAKE_COPY[question.id]?.options?.[optionId], language);
  return translated ?? question.options?.find((o) => o.id === optionId)?.label ?? optionId;
}
