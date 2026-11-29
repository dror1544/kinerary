/**
 * The companion's first message — composed here, not by the agent.
 *
 * Every line of an introduction is a fact: a name, a URL, a password, whether a
 * schedule is configured. None of it is judgement, and all of it is worse than
 * useless if invented — a mistyped password or a hallucinated URL sends the
 * organizer somewhere that does not exist. So the router writes it, the same
 * way it owns the interview's questions, and for the same reason.
 *
 * Design: `docs/companion-introduction-design.md`.
 *
 * TWO AUDIENCES, TWO MESSAGES. The organizer's is a SETUP message — it exists
 * to get them from "a site was provisioned" to "my family is in a group talking
 * to the assistant". The group's is an ARRIVAL message — everyone is already
 * there; tell them what this is and how to get in. Neither is a trimmed version
 * of the other.
 */

/** The `agent.proactive` block from the trip config, as the handoff carries it. */
export interface ProactiveSettings {
  /** "07:30" — a time, not a boolean, when a morning briefing is on. */
  morning_briefing?: string | false | null;
  tomorrow_preview?: boolean | string | null;
  photo_recap?: boolean | string | null;
  flight_changes?: boolean | string | null;
  packing_reminders?: boolean | string | null;
}

export interface CompanionIntroFacts {
  /** The assistant's own name, in the trip's language. */
  assistantName: string;
  tripTitle: string | null;
  siteUrl: string;
  language: "he" | "en";
  /** The shared site login. Null when no seed password was configured. */
  loginPassword?: string | null;
  /**
   * Who to log in AS, name by name.
   *
   * The password alone is half a credential. The site's accounts are the
   * travellers, one username each, and the modern site has no name picker to
   * choose from — so "log in with your name and the password" left an organizer
   * on 2026-09-12 typing at a form with no way to know that אלה is `ella`.
   * Listed here so the introduction can say it outright.
   */
  loginUsernames?: readonly { name: string; username: string }[] | null;
  /** The shared bot's @username, for the add-to-group link. */
  botUsername?: string | null;
  /**
   * Payload for the add-to-group deep link when NO binding token was issued —
   * the trip slug. With a token the link carries the token instead, so that
   * tapping it binds the group by itself.
   */
  tripSlug?: string | null;
  organizerName?: string | null;
  proactive?: ProactiveSettings | null;
  /**
   * The group-binding token, when one has been issued for this trip.
   *
   * Adding the bot to a group is only half the job — the group still has to be
   * bound to the trip, and nothing said inside a group proves who the organizer
   * is. This token is the other half: issued here, in the channel where their
   * identity is already established, and redeemed by posting it there.
   */
  groupBindingToken?: string | null;
  /** The group's own invite link, when the bot could read one. Group message only. */
  groupInviteUrl?: string | null;
}

/**
 * COPYABLE SPANS. A value someone has to copy off a phone (the generated
 * password, a username) is marked here, once, with a pair of control characters
 * that no fact can contain, and rendered afterwards by whoever knows the
 * destination: `renderPlain` drops the marks, `renderHtml` escapes the text and
 * turns each pair into Telegram's `<code>`, where a tap copies the span.
 *
 * Marking rather than writing `<code>` inline keeps one text builder serving
 * both the organizer's HTML message and the group's plain one, and means the
 * HTML escape runs over the WHOLE message exactly once: a value cannot smuggle a
 * tag in, because by the time tags exist it has already been escaped.
 */
const SPAN_OPEN = "\u0001";
const SPAN_CLOSE = "\u0002";

function copyable(value: string): string {
  const clean = value.replace(/[\u0001\u0002]/g, "");
  return clean ? `${SPAN_OPEN}${clean}${SPAN_CLOSE}` : "";
}

function renderPlain(marked: string): string {
  return marked.replace(/[\u0001\u0002]/g, "");
}

/** Telegram HTML reserves exactly these three; `&` first so the others survive. */
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderHtml(marked: string): string {
  return escapeHtml(marked).replace(/\u0001/g, "<code>").replace(/\u0002/g, "</code>");
}

/**
 * The login block: the password, and the name each person types to use it.
 *
 * Every traveller shares one password, so the username is the only thing that
 * distinguishes them — and it is derived from their name rather than chosen, so
 * nobody can guess it. An empty list falls back to the old wording, which is
 * what a trip with no seeded accounts still gets.
 */
function loginLines(facts: CompanionIntroFacts, options: { ownMessage?: boolean } = {}): string[] {
  const he = facts.language === "he";
  if (!facts.loginPassword) return [he ? "הכניסה מהאתר עצמו." : "Log in from the site itself."];
  // Only the organizer's setup message is followed by the password on its own
  // (`organizerIntroMessages`); the group's arrival message is not, so it must
  // not point at a message that never comes.
  const pointer = options.ownMessage
    ? (he ? " (היא גם מופיעה בהודעה נפרדת למטה, להעתקה)" : " (it's also in a separate message below, to copy)")
    : "";
  const people = (facts.loginUsernames ?? []).filter((p) => p.username);
  if (people.length === 0) {
    return [he
      ? `הכניסה עם השם שלכם והסיסמה: ${copyable(facts.loginPassword)}${pointer}`
      : `Log in with your name and the password: ${copyable(facts.loginPassword)}${pointer}`];
  }
  return [
    he
      ? `הכניסה לאתר — שם המשתמש שלכם והסיסמה ${copyable(facts.loginPassword)}${pointer}:`
      : `Log in with your username and the password ${copyable(facts.loginPassword)}${pointer}:`,
    ...people.map((p) => `• ${p.name} — ${copyable(p.username)}`),
  ];
}

/**
 * The deep link that adds this bot to a group, asking for the rights it needs.
 *
 * `?startgroup=` opens Telegram's group picker. There is no URL that CREATES a
 * group — the copy says "pick one, or make one first" rather than pretending
 * otherwise.
 *
 * `&admin=` is the part that matters. Pinning the arrival message and reading
 * an invite link both require admin, and this is the one moment the organizer
 * is already in a permissions dialog. Ask here or the bot lands with no rights
 * and pinning silently fails. `change_info` (owner, 2026-11-27): without it the
 * dashboard showed the group as "unnamed" until the owner granted it by hand,
 * and the trip's group photo (`trip_group_photo`) needs it too.
 */
export function groupAddUrl(botUsername: string | null | undefined, payload: string): string | null {
  const handle = (botUsername ?? "").trim().replace(/^@/, "");
  if (!handle) return null;
  // Telegram accepts A-Z a-z 0-9 _ - in a start payload, and every real trip
  // slug is already within that set. So an unsafe character means something
  // upstream is wrong — and STRIPPING it is the dangerous repair: `trip abc/x`
  // would become `tripabcx`, a payload that looks valid and identifies a
  // different trip. Drop the payload whole instead. The link still adds the
  // bot; it simply carries nothing, which is recoverable in a way that a
  // confidently wrong binding is not.
  const raw = payload ?? "";
  const safe = /^[A-Za-z0-9_-]*$/.test(raw) ? raw : "";
  return `https://t.me/${handle}?startgroup=${safe}&admin=change_info+pin_messages+invite_users`;
}

/**
 * What `/group` says about the one-tap add link, appended to its instructions.
 *
 * The URL itself is `groupAddUrl`'s, the same builder the post-interview
 * greeting uses (`organizerIntroMarked`), with the issued binding token as the
 * payload - so tapping it adds the bot as an admin AND binds the group, with
 * nothing to paste. The pasted line stays below it as the fallback.
 */
export function groupAddLinkLine(language: "he" | "en", url: string): string {
  return language === "he"
    ? `או בדרך המהירה: לוחצים על הקישור הזה, בוחרים קבוצה ומאשרים לי הרשאות מנהל, ואני מתחבר לבד:\n${url}`
    : `Or the quick way: tap this link, pick the group and approve my admin rights, and I'll connect on my own:\n${url}`;
}

/** Whether any proactive message is actually switched on. */
function scheduleLines(proactive: ProactiveSettings | null | undefined, lang: "he" | "en"): string[] {
  const p = proactive ?? {};
  const lines: string[] = [];
  const on = (v: unknown): boolean => v !== undefined && v !== null && v !== false && v !== "";

  if (typeof p.morning_briefing === "string" && p.morning_briefing.trim()) {
    lines.push(lang === "he"
      ? `סיכום בוקר בשעה ${p.morning_briefing}`
      : `a morning briefing at ${p.morning_briefing}`);
  }
  if (on(p.tomorrow_preview)) {
    lines.push(lang === "he" ? "תצוגה מקדימה של מחר" : "a preview of tomorrow");
  }
  if (on(p.flight_changes)) {
    lines.push(lang === "he" ? "התראה על שינויי טיסה" : "a heads-up on flight changes");
  }
  if (on(p.packing_reminders)) {
    lines.push(lang === "he" ? "תזכורות אריזה" : "packing reminders");
  }
  if (on(p.photo_recap)) {
    lines.push(lang === "he" ? "סיכום תמונות" : "a photo recap");
  }
  return lines;
}

/** Joins a list the way the language does, so the sentence reads naturally. */
function listJoin(items: readonly string[], lang: "he" | "en"): string {
  if (items.length <= 1) return items[0] ?? "";
  const last = items[items.length - 1]!;
  const rest = items.slice(0, -1).join(", ");
  return lang === "he" ? `${rest} ו${last}` : `${rest} and ${last}`;
}

/**
 * The organizer's setup message.
 *
 * Order is deliberate: who I am → what I can do → your site and how to get in →
 * how to bring me to the family. The last is the action; it goes last so it is
 * the thing still on screen when they stop reading.
 *
 * THE GROUP STEPS ARE A SEQUENCE, NOT A LIST — 2026-09-13, reported live: an
 * organizer read "Make me an admin, so I can pin the welcome message" as the
 * first instruction, because it was. Nothing before it said to add the bot to
 * the group at all, and nothing named the account to add — the assistant had
 * just introduced itself as a personalised name (`assistantName`), which is
 * not a Telegram handle and cannot be searched for. So it now reads as three
 * numbered steps that happen in this order and says so: (1) add the actual
 * bot account — named explicitly, by its real @username, because the
 * personalised name this message greets them with is not it — (2) make it an
 * admin AND say which right that unlocks and why (pinning the welcome
 * message, not a request for every permission Telegram offers), (3) paste the
 * token line into THAT group, not back here. The recovery note is scoped to
 * what redemption actually requires: the token arrives as a `/group` command,
 * which reaches the bot once it is a member regardless of admin state (see
 * `groupAddUrl`) — so "do steps 1 and 2, then paste it again" is true, not
 * merely reassuring.
 */
export function organizerIntroText(facts: CompanionIntroFacts): string {
  return renderPlain(organizerIntroMarked(facts));
}

/** The organizer's setup message with its copyable spans still marked. */
function organizerIntroMarked(facts: CompanionIntroFacts): string {
  const he = facts.language === "he";
  const title = facts.tripTitle?.trim() || null;
  // The link's payload is the group-binding token whenever one was issued: then
  // the link BINDS (Telegram posts `/start@bot <token>` in the chosen group,
  // from the organizer, and the relay redeems it). The trip slug was the
  // payload before and nothing consumed it; it stays only as the no-token
  // fallback so that case is unchanged.
  const addUrl = groupAddUrl(facts.botUsername, facts.groupBindingToken ?? facts.tripSlug ?? "");
  const oneTap = Boolean(addUrl && facts.groupBindingToken);
  const schedule = scheduleLines(facts.proactive, facts.language);
  const parts: string[] = [];

  if (he) {
    parts.push(
      `שלום! אני ${facts.assistantName}, העוזר של${title ? ` ${title}` : " הטיול"}. האתר של הטיול מוכן, ומעכשיו אני כאן.`,
      "",
      "מה אני יודע לעשות:",
      "• לענות על שאלות על התוכנית — מה יש היום, מתי יוצאים, איפה ישנים",
      "• לעדכן את התוכנית — להוסיף ימים ופעילויות, להזיז דברים, לשנות שעות",
      "• לשמור אישורי הזמנה — שלחו לי אישור טיסה, מלון או כרטיס ואמצא אותו כשתצטרכו",
      "• לזכור העדפות ורגישויות של המשתתפים",
      "",
      `האתר: ${facts.siteUrl}`,
    );
    parts.push(...loginLines(facts, { ownMessage: true }));
    if (schedule.length) {
      parts.push("", `אשלח מיוזמתי: ${listJoin(schedule, "he")}.`);
    }
    if (oneTap) {
      parts.push(
        "",
        "כדי שאהיה גם בקבוצה המשפחתית או קבוצת הטיול — מספיק קישור אחד:",
        `1. לוחצים על הקישור: ${addUrl}`,
        "   טלגרם יאפשר לבחור קבוצה קיימת (או לפתוח קבוצה חדשה קודם) ולהוסיף אותי אליה.",
        "2. כשטלגרם שואל אילו הרשאות לתת לי — הופכים אותי למנהל ומשאירים דלוקה הרשאת \"הצמדת הודעות\" (Pin messages) — זה מה שנותן לי להצמיד את הודעת הפתיחה, כדי שכולם ימצאו בקלות את האתר והפרטים החשובים. אין צורך להדליק שום הרשאה אחרת.",
        "3. זהו. אני אתחבר לקבוצה בעצמי ואציג את עצמי שם — אין מה להדביק.",
        "",
        `הקישור לא עובד, או שאני כבר בקבוצה? מוסיפים אותי ידנית (@${facts.botUsername}), הופכים אותי למנהל, ואז בקבוצה עצמה — לא כאן — מעתיקים את השורה המלאה מההודעה הבאה שלי ומדביקים אותה שם. שלחתם אותה מוקדם מדי? משלימים את ההוספה וההרשאה ומדביקים שוב.`,
      );
    } else if (addUrl || facts.groupBindingToken) {
      parts.push("", "כדי שאהיה גם בקבוצה המשפחתית או קבוצת הטיול:");
      if (facts.botUsername) {
        parts.push(
          `1. מוסיפים את @${facts.botUsername} לקבוצה — זה החשבון שלי, למרות שכאן אני מציג את עצמי בתור ${facts.assistantName}.`,
        );
        if (addUrl) {
          parts.push(`   מוסיפים עם הקישור הזה: ${addUrl}`, "   (בוחרים קבוצה קיימת, או פותחים חדשה ואז מוסיפים), או מחפשים ידנית לפי @" + facts.botUsername + " ומוסיפים.");
        }
      } else {
        parts.push("1. מוסיפים אותי לקבוצה.");
      }
      parts.push(
        "2. אחרי שאני בקבוצה, הופכים אותי למנהל ומדליקים לי הרשאת \"הצמדת הודעות\" (Pin messages) — זה מה שנותן לי להצמיד את הודעת הפתיחה, כדי שכולם ימצאו בקלות את האתר והפרטים החשובים. אין צורך להדליק שום הרשאה אחרת.",
      );
      if (facts.groupBindingToken) {
        parts.push(
          "3. אחר כך, בקבוצה עצמה — לא כאן — מעתיקים את השורה המלאה מההודעה הבאה שלי ומדביקים אותה שם.",
          "",
          "שלחתם את השורה מוקדם מדי? פשוט משלימים את שלבים 1 ו-2, ואז מדביקים את השורה שוב בקבוצה.",
        );
      }
    }
    return parts.join("\n");
  }

  parts.push(
    `Hello! I'm ${facts.assistantName}, the assistant for${title ? ` ${title}` : " your trip"}. The trip site is ready, and I'm here from now on.`,
    "",
    "What I can do:",
    "• Answer questions about the plan — what's on today, when you leave, where you're staying",
    "• Change the plan — add days and activities, move things around, adjust times",
    "• Keep booking confirmations — send me a flight, hotel or ticket confirmation and I'll find it when you need it",
    "• Remember what people need — diets, allergies, preferences",
    "",
    `The site: ${facts.siteUrl}`,
  );
  parts.push(...loginLines(facts, { ownMessage: true }));
  if (schedule.length) {
    parts.push("", `I'll send you ${listJoin(schedule, "en")} without being asked.`);
  }
  if (oneTap) {
    parts.push(
      "",
      "To bring me into the family or trip group — one link is all it takes:",
      `1. Tap this link: ${addUrl}`,
      "   Telegram lets you pick the group (an existing one, or make a new one first) and add me to it.",
      "2. When Telegram asks which rights to give me, make me an admin and keep the \"Pin messages\" permission on — that's what lets me pin the welcome message, so everyone can find the site and the essentials at a glance. Nothing else needs to be switched on.",
      "3. That's it. I'll connect to the group on my own and say hello there — nothing to paste.",
      "",
      `Link doesn't work, or I'm already in the group? Add @${facts.botUsername} yourself, make me an admin, then, in that group — not here — copy the whole line from my next message and paste it in. Sent it too early? Finish adding me and the permission, then paste it again.`,
    );
  } else if (addUrl || facts.groupBindingToken) {
    parts.push("", "To bring me into the family or trip group:");
    if (facts.botUsername) {
      parts.push(
        `1. Add @${facts.botUsername} to that group — that's my actual account, even though I'm introducing myself here as ${facts.assistantName}.`,
      );
      if (addUrl) {
        parts.push(
          `   Use this link: ${addUrl}`,
          "   (pick an existing group, or make a new one first), or search for @" + facts.botUsername + " and add it yourself.",
        );
      }
    } else {
      parts.push("1. Add me to the group.");
    }
    parts.push(
      "2. Once I'm in the group, make me an admin and turn on the \"Pin messages\" permission — that's what lets me pin the welcome message, so everyone can find the site and the essentials at a glance. Nothing else needs to be switched on.",
    );
    if (facts.groupBindingToken) {
      parts.push(
        "3. Then, in that group — not here — copy the whole line from my next message and paste it in.",
        "",
        "Sent that line too early? Just finish steps 1 and 2, then paste the line again in the group.",
      );
    }
  }
  return parts.join("\n");
}

/**
 * How to get the assistant's attention in a group, and what happens otherwise.
 *
 * Three real triggers — matches `isAddressedToAssistant` in
 * `relay/addressing.ts` exactly, so this can never promise a way in that the
 * router does not honour: an @mention, a reply to one of its own messages, or
 * its configured name said plainly. A DOCUMENT is not a special case — the
 * addressing gate reads `message.text ?? message.caption ?? ""`, so a booking
 * confirmation posted with no caption addressing the assistant is ignored
 * exactly like unaddressed small talk would be. That is stated here rather
 * than left to be discovered by a confirmation nobody realised never landed.
 *
 * Careful about ONE distinction: the gate declines to ANSWER an unaddressed
 * message, which is not the same as Telegram declining to DELIVER it. Once the
 * bot is a group admin it receives every message; the choice not to jump in is
 * ours, not a limit of what reaches it. So this says the assistant "stays
 * quiet", never that it "can't see" what was not addressed to it.
 */
function addressingLines(facts: CompanionIntroFacts): string[] {
  const he = facts.language === "he";
  const handle = (facts.botUsername ?? "").trim().replace(/^@/, "");
  if (he) {
    return [
      "כדי לפנות אליי כאן, אחת משלוש דרכים:",
      ...(handle ? [`• מתייגים אותי: @${handle}`] : []),
      "• עונים (Reply) להודעה שלי — לא סתם כותבים אחריה",
      `• פשוט אומרים את השם שלי, למשל: "${facts.assistantName}, מה בתוכנית מחר?"`,
      "",
      "בשיחה הרגילה שלכם אני נשאר בשקט ומצטרף רק כשפונים אליי באחת הדרכים האלה — לעדכונים הקבועים (אם הוגדרו) זה לא נוגע, הם מגיעים בלי שצריך לפנות אליי.",
    ];
  }
  return [
    "To get my attention here, any of these works:",
    ...(handle ? [`• Mention me: @${handle}`] : []),
    "• Reply to one of my messages — not just sending the next one",
    `• Just say my name, like: "${facts.assistantName}, what are we doing tomorrow?"`,
    "",
    "During your own conversation I stay quiet, and only jump in when you address me one of these ways — any scheduled updates below still arrive on their own either way.",
  ];
}

/**
 * Adding the site to a phone's Home Screen — a shortcut, not an install.
 *
 * No service worker is registered (`site/manifest.json` exists; nothing
 * subscribes it), so this never claims offline access, push notifications or
 * a persistent login — none of that is implemented, and a shortcut icon is
 * not evidence that it is.
 *
 * Android is deliberately hedged: whether Chrome offers "Install" (a real,
 * manifest-driven install) or only "Create shortcut" depends on the device
 * and Chrome version, and nothing here can tell in advance. Both paths are
 * given so the instruction is correct either way, per the site's own icon and
 * manifest either being picked up or not. The Hebrew Chrome menu strings are
 * NOT independently verified the way the Hebrew Safari ones were — flagged in
 * the PR, not guessed at here.
 */
function homeScreenLines(lang: "he" | "en"): string[] {
  if (lang === "he") {
    return [
      "רוצים שהאתר יהיה תמיד במרחק לחיצה? אפשר להוסיף אותו למסך הבית של הטלפון.",
      "באייפון (Safari): פותחים את האתר ב-Safari, מקישים על \"שיתוף\" (או על עוד ⋯ ואז \"שיתוף\"), ובוחרים \"הוספה למסך הבית\". אם מוצע \"פתיחה ביישום רשת\" — מדליקים גם אותו, ואז מקישים \"הוסף\".",
      "באנדרואיד (Chrome): פותחים את האתר ב-Chrome, מקישים על שלוש הנקודות ⋮, ובוחרים \"התקנה ויצירת קיצור דרך\". אם מוצע \"התקן\" — זו האפשרות הפשוטה ביותר; אם לא, בוחרים \"יצירת קיצור דרך\" ואז \"הוסף\".",
      "נפתח מתוך טלגרם? צריך לפתוח אותו קודם ב-Safari או ב-Chrome (או להעתיק את הקישור לשם) — ההוספה למסך הבית עובדת רק מתוך הדפדפן עצמו.",
    ];
  }
  return [
    "Want the site one tap away? You can add it to your phone's Home Screen.",
    "On iPhone (Safari): open the site in Safari, tap Share (or More ⋯, then Share), and choose \"Add to Home Screen.\" Turn on \"Open as Web App\" if it's offered, then tap \"Add.\"",
    "On Android (Chrome): open the site in Chrome, tap the ⋮ menu, and choose \"Install and create shortcut.\" Tap \"Install\" if that's offered — the simplest option — or \"Create shortcut\" then \"Add\" if not.",
    "Opened this from inside Telegram? Open it in Safari or Chrome first (or copy the link there) — adding to the Home Screen only works from the browser itself.",
  ];
}

/**
 * The group's arrival message.
 *
 * `includePassword` is the one switch in this module. The trip login is shared
 * by design and this message is pinned so a member who joins later can scroll
 * back to it — which is the argument FOR posting it. The argument against is
 * that a password in a group is durable, searchable, and visible to everyone
 * ever added to that group. Both are true; the choice is the deployment's, and
 * turning it off changes nothing else about the message.
 *
 * REVISED 2026-09-14 — reported live: "Ask me anything here" told a group
 * nothing about what actually triggers a reply, the site was never offered as
 * a Home Screen shortcut, and nothing said that this keeps getting better
 * with use rather than being fixed at setup. See `addressingLines` and
 * `homeScreenLines` above for the two new sections; the third is the closing
 * paragraph inline below, which deliberately separates a shared PREFERENCE
 * ("we prefer later starts" — kept in mind for future suggestions) from a
 * PLAN CHANGE (asked for directly, acted on directly) — the assistant's
 * memory is trip context and preferences building up over the trip, not the
 * underlying model retraining on the conversation, and nothing here claims
 * an offhand comment silently edits the schedule.
 */
export function groupIntroText(
  facts: CompanionIntroFacts,
  options: { includePassword: boolean },
): string {
  const he = facts.language === "he";
  const title = facts.tripTitle?.trim() || null;
  const schedule = scheduleLines(facts.proactive, facts.language);
  const showPassword = options.includePassword && Boolean(facts.loginPassword);
  const parts: string[] = [];

  if (he) {
    parts.push(
      `שלום לכולם! אני ${facts.assistantName}, העוזר של${title ? ` ${title}` : " הטיול"}.`,
      "",
      "הנה מה שאני יודע לעשות:",
      "• לענות על שאלות על התוכנית — מה יש היום, מתי יוצאים, איפה ישנים",
      "• לעדכן את התוכנית — להוסיף או להזיז פעילויות",
      "• לשמור אישורי הזמנה — כשמתייגים אותי או עונים להודעה שלי בהודעת האישור, אמצא אותו כשתצטרכו",
      "",
      ...addressingLines(facts),
      "",
      `האתר של הטיול: ${facts.siteUrl}`,
    );
    if (showPassword) {
      parts.push(...loginLines(facts));
    } else if (facts.organizerName) {
      parts.push(`לפרטי הכניסה — ${facts.organizerName}.`);
    }
    parts.push("", ...homeScreenLines("he"));
    if (facts.groupInviteUrl) {
      parts.push("", `קישור להצטרפות לקבוצה: ${facts.groupInviteUrl}`);
    }
    parts.push(
      "",
      "אני אכיר אתכם קצת יותר טוב ככל שהטיול מתקדם — ספרו לי מה נהניתם ממנו, ממה הייתם מוותרים, או למשל \"אנחנו מעדיפים להתחיל מאוחר יותר\", ואני אזכור את זה כשאציע דברים. אם משהו באמת משתנה — טיסה, הזמנה, תוכנית ליום מסוים — תגידו לי ישירות ותבקשו שאעדכן; אני לא משנה כלום מעצמי מהערה אגבית.",
    );
    if (schedule.length) {
      parts.push("", `אשלח לכאן מיוזמתי: ${listJoin(schedule, "he")}.`);
    }
    return renderPlain(parts.join("\n"));
  }

  parts.push(
    `Hello everyone! I'm ${facts.assistantName}, the assistant for${title ? ` ${title}` : " this trip"}.`,
    "",
    "Here's what I can do:",
    "• Answer questions about the plan — what's on today, when we leave, where we're staying",
    "• Change the plan — add or move activities",
    "• Keep booking confirmations — mention me or reply to my message when you send the confirmation, and I'll find it when you need it",
    "",
    ...addressingLines(facts),
    "",
    `The trip site: ${facts.siteUrl}`,
  );
  if (showPassword) {
    parts.push(...loginLines(facts));
  } else if (facts.organizerName) {
    parts.push(`Ask ${facts.organizerName} for the login.`);
  }
  parts.push("", ...homeScreenLines("en"));
  if (facts.groupInviteUrl) {
    parts.push("", `Group invite link: ${facts.groupInviteUrl}`);
  }
  parts.push(
    "",
    "I'll get to know you a little better as the trip goes on — tell me what you enjoyed, what you'd rather skip, or something like \"we prefer later starts,\" and I'll keep it in mind for what I suggest. If something actually changes — a flight, a booking, a plan for the day — tell me directly and ask me to update it; a passing comment won't change anything on its own.",
  );
  if (schedule.length) {
    parts.push("", `I'll post ${listJoin(schedule, "en")} here without being asked.`);
  }
  return renderPlain(parts.join("\n"));
}

/**
 * The command that binds a group, as its own message.
 *
 * Separate from the instructions on purpose. A token buried in a paragraph has
 * to be selected by dragging handles across a phone screen, and getting it
 * slightly wrong produces a token that simply does not work with nothing to
 * explain why. A message containing ONLY the line to post is one long-press
 * and one Copy.
 *
 * It is the full command rather than the bare token because that is what has to
 * be pasted: under Telegram's privacy mode a bot that is not yet an admin
 * receives commands but not ordinary text, so the command form is the one that
 * always arrives — including on the "post it again after making me an admin"
 * retry this flow promises.
 */
export function groupBindingCommand(token: string): string {
  return `/group ${token}`;
}

/** One message to send, and how to send it. */
export interface IntroMessage {
  text: string;
  /** Present when `text` is Telegram HTML; absent means send as plain text. */
  parseMode?: "HTML";
  /** What to send instead if Telegram refuses the HTML: same words, no markup. */
  plainText?: string;
}

/**
 * The organizer's introduction, as the messages to send in order: the
 * introduction itself (Telegram HTML, with the generated password and each
 * username as `<code>` spans), then the group-binding line when a token was
 * issued, then — last, when a password is configured — the password on its own.
 *
 * The password is in the introduction twice on purpose. A `<code>` span is
 * accepted by Telegram (verified 2026-10-16) but tapping it does not copy on
 * the owner's client; only whole-message copy works there. So the password is
 * ALSO a message of its own — exactly the password, plain text, no label, no
 * punctuation — and long-press, Copy, takes exactly it. (An earlier decision,
 * 2026-10-15, dropped such a message in favour of tap-to-copy; superseded
 * 2026-10-16.) The binding line is a command to post, so it stays separate too.
 *
 * Order is part of the contract: the dispatcher sends them one after another,
 * and the introduction points at "my next message" for the binding line, so
 * that line must stay immediately after the introduction; the password goes
 * last. Organizer chat only — `groupIntroText` never sends the password alone.
 */
export function organizerIntroMessages(facts: CompanionIntroFacts): IntroMessage[] {
  const marked = organizerIntroMarked(facts);
  const messages: IntroMessage[] = [
    { text: renderHtml(marked), parseMode: "HTML", plainText: renderPlain(marked) },
  ];
  if (facts.groupBindingToken) messages.push({ text: groupBindingCommand(facts.groupBindingToken) });
  if (facts.loginPassword) messages.push({ text: facts.loginPassword });
  return messages;
}

/**
 * What the router answers when someone types a command at a companion.
 *
 * THE COMMAND SURFACE IS THE ROUTER'S, NOT THE AGENT'S. Hermes carries a large
 * slash surface of its own — /help, /model, /reset, /new, /sethome — and under
 * the relay every one of those arrives as ordinary text addressed to a trip
 * assistant. Forwarded, they hand a family group the controls of the runtime
 * their assistant happens to run on. On 2026-09-12 a group's very first contact
 * answered "type /help to see the available commands" and the connector's leak
 * guard then caught `sethome` and a model-fallback notice on their way into the
 * room. None of that is the assistant's job and none of it is the family's
 * business; it is plumbing, and a family should never be able to reach it by
 * typing a slash.
 *
 * So the router answers commands itself, and this is what it says. The message
 * is deliberately not a command list: there is nothing here to operate. The
 * commands that exist are the router's own — /group, the organizer's, in the
 * organizer's own chat, which is why it appears only there — and /new, the one
 * Hermes command the relay hands on (since 2026-11-28, relay/start-fresh.ts) so a
 * family can make the assistant forget the conversation and start fresh.
 */
export function companionHelpText(facts: {
  assistantName?: string | null;
  siteUrl?: string | null;
  language: "he" | "en";
  /** The organizer's private chat, the only place /group is worth naming. */
  isPrivateChat: boolean;
  /** The command they typed, when it was not one of ours. Shapes the opening. */
  unknownCommand?: string | null;
}): string {
  const he = facts.language === "he";
  const name = facts.assistantName?.trim() || null;
  const parts: string[] = [];

  if (he) {
    if (facts.unknownCommand) parts.push(`‎/${facts.unknownCommand} היא לא פקודה שלי.`, "");
    parts.push(
      name ? `אני ${name} — פשוט דברו איתי, בלי פקודות.` : "פשוט דברו איתי, בלי פקודות.",
      "אפשר לשאול מה בתוכנית היום, מתי יוצאים, איפה לאכול בסביבה — או לשלוח לי תמונה או אישור הזמנה ואשמור אותם לטיול.",
    );
    if (facts.siteUrl) parts.push("", `האתר של הטיול: ${facts.siteUrl}`);
    parts.push("", "‎/name — לשנות את השם שלי.", "‎/new — להתחיל איתי שיחה חדשה.");
    if (!facts.isPrivateChat) parts.push("", "‎/proactive — רמת המעורבות שלי בשיחה בקבוצה (1–3)");
    if (facts.isPrivateChat) parts.push("", "‎/group — לחבר אותי לקבוצה המשפחתית שלכם.");
    return parts.join("\n");
  }

  if (facts.unknownCommand) parts.push(`/${facts.unknownCommand} isn't one of my commands.`, "");
  parts.push(
    name ? `I'm ${name} — just talk to me, no commands needed.` : "Just talk to me, no commands needed.",
    "Ask what's on today, when we leave, where to eat nearby — or send me a photo or a booking confirmation and I'll keep it with the trip.",
  );
  if (facts.siteUrl) parts.push("", `The trip site: ${facts.siteUrl}`);
  parts.push("", "/name — change what I'm called.", "/new — start a fresh conversation with me.");
  if (!facts.isPrivateChat) parts.push("", "/proactive — how much I join the conversation in the group (1-3)");
  if (facts.isPrivateChat) parts.push("", "/group — connect me to your family group.");
  return parts.join("\n");
}

/**
 * Replies to `/name`. Router-composed like the rest of this file: a rename is
 * confirmed by what the router now listens for, not by what the companion
 * believes it is called — that gap is exactly what left a renamed assistant
 * silent in its own family group on 2026-09-13.
 */
export function renameConfirmation(language: "he" | "en", names: readonly string[]): string {
  const list = names.join(" / ");
  return language === "he"
    ? `✅ מעכשיו קוראים לי ${list}. בקבוצה אענה כשפונים אליי בשם הזה, בתגובה להודעה שלי או בתיוג.`
    : `✅ From now on I'm ${list}. In the group I answer when you use that name, reply to one of my messages, or tag me.`;
}

/** `/name` with nothing after it: what it answers to now, and how to change it. */
export function renameUsage(language: "he" | "en", current: readonly string[]): string {
  const he = language === "he";
  const list = current.length ? current.join(" / ") : he ? "(אין שם)" : "(no name)";
  return he
    ? `כרגע קוראים לי: ${list}.\nכדי לשנות: ‎/name שם חדש — אפשר גם שני שמות, למשל ‎/name סולו / Solo`
    : `I currently answer to: ${list}.\nTo change it: /name New name — two languages work too, e.g. /name Solo / סולו`;
}

/**
 * Replies to `/proactive`, the organizer's preference for how much the
 * assistant takes part in one group (chat-router.ts, PROACTIVE_*). Router-composed
 * like `/name`: a preference stated plainly, in the trip's language, neutral in
 * gender, with no explanation of how it is done - the owner's decision is that a
 * family should not have to understand the mechanism to choose a level.
 */
export function proactiveStatus(language: "he" | "en", level: 1 | 2 | 3): string {
  return language === "he"
    ? `רמת המעורבות שלי בקבוצה: ${level}\n` +
      "1 — רק כשפונים אליי (שם, תיוג או תגובה להודעה שלי)\n" +
      "2 — גם בהמשך שיחה שהתחלנו, ובתשובה לשאלה ששאלתי\n" +
      "3 — גם כשנראה שמשהו מיועד לי (ברירת מחדל)\n" +
      "לשינוי: ‎/proactive 1, 2 או 3"
    : `My involvement in this group: level ${level}\n` +
      "1 - only when you call me (my name, a tag, or a reply to one of my messages)\n" +
      "2 - also in a conversation we've started, and when I've asked a question\n" +
      "3 - also when something looks meant for me (default)\n" +
      "To change: /proactive 1, 2 or 3";
}

/** What a level means, in a few words, for the confirmation. */
function proactiveShort(language: "he" | "en", level: 1 | 2 | 3): string {
  const he = ["רק כשפונים אליי", "גם בהמשך שיחה", "גם כשנראה שמשהו מיועד לי"] as const;
  const en = ["only when called", "also in a conversation", "also when something looks meant for me"] as const;
  return (language === "he" ? he : en)[level - 1]!;
}

/** `/proactive N` took effect. */
export function proactiveChanged(language: "he" | "en", level: 1 | 2 | 3): string {
  return language === "he"
    ? `✅ מעכשיו רמה ${level}: ${proactiveShort(language, level)}`
    : `✅ Level ${level} from now on: ${proactiveShort(language, level)}`;
}

/** A member who is not the trip's organizer tried to change it. */
export function proactiveRefused(language: "he" | "en"): string {
  return language === "he"
    ? "רק מי שארגן את הטיול יכול לשנות את זה. אפשר לראות את ההגדרה עם ‎/proactive."
    : "Only the trip organizer can change this. You can see the setting with /proactive.";
}

/** The change could not be saved (the store is unavailable, e.g. a relay running ahead of its migration). */
export function proactiveUnavailable(language: "he" | "en"): string {
  return language === "he"
    ? "לא הצלחתי לשנות את זה כרגע. נסו שוב עוד מעט."
    : "I couldn't change that right now. Please try again in a little while.";
}

/** `/proactive` in a private chat, where there is no group to set it for. */
export function proactiveInPrivateChat(language: "he" | "en"): string {
  return language === "he"
    ? "‎/proactive שייך לקבוצה — שלחו אותו שם."
    : "/proactive belongs to the group - send it there.";
}

/** One message for every refused name: the rule is short enough to state whole. */
export function renameRefused(language: "he" | "en"): string {
  return language === "he"
    ? "השם הזה לא יעבוד — עד 3 שמות, כל אחד 2–40 תווים, בלי @, בלי / בהתחלה ובלי סימונים. נסו שוב: ‎/name שם חדש"
    : "That name won't work — up to 3 names, each 2–40 characters, no @, no leading /, no markup. Try again: /name New name";
}

