// What needs an organizer, inside the trip chat (docs/specs/sprint-9/x-web-group-chat.md, slice S9, decision D4): a pending change
// the trip file made, a draft booking, a question the companion did not answer, and whether the companion is connected. A coral
// dashed strip above the composer, one row per item, Approve where an existing organizer route answers it.
//
// Mounted by the dock only while it is open, and it draws and asks for nothing unless the signed-in person is an organizer
// (`is_organizer` from the same ["me"] query the app holds: a main or a secondary organizer). A member's browser never calls the
// route; if one did, the server answers 403 and the strip stays empty. The list is DERIVED by the server on every request and is
// never part of the room, so there is no row here to withdraw.
//
// Live: the list refetches on the `chat` resource (its key is under ["chat"]) and on `bookings` and `itinerary` (a draft, a flag or an
// approval by another organizer). live-updates.ts invalidates by key prefix, so two cheap watcher queries sit under ["bookings", …] and
// ["itinerary", …]; when one is refetched it asks the list to follow. The companion's status moves no resource, so the list also
// refetches every 30 s while the dock is open.
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getMe } from "./api";
import { botWho, enName, heBot, heName, type BotWho } from "./chat-bot-copy";
import { approveOrganizerItem, getChatOrganizer, type OrganizerItem, type OrganizerState } from "./chat-api";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export const ORGANIZER_KEY = ["chat", "organizer"] as const;
export const ORGANIZER_REFRESH_MS = 30_000;
const COLLAPSE_ABOVE = 2; // more items than this fold to a count

const FIELD_LABELS: Record<string, [string, string]> = {
  date: ["date", "תאריך"], time: ["time", "שעה"], text_en: ["text", "טקסט"], text_he: ["text", "טקסט"],
  location_url: ["location", "מיקום"], waze_url: ["Waze link", "קישור Waze"], ticket_url: ["tickets", "כרטיסים"], extra_links: ["links", "קישורים"],
  name: ["name", "שם"], type: ["type", "סוג"], phase: ["stop", "תחנה"], date_from: ["start date", "תאריך התחלה"], date_to: ["end date", "תאריך סיום"],
  passengers: ["passengers", "נוסעים"], confirmation: ["confirmation", "אישור"], pin: ["PIN", "PIN"], notes: ["notes", "הערות"], cost: ["cost", "עלות"],
  conf_file: ["confirmation file", "קובץ אישור"],
};

/** A cheap query that exists only to be invalidated: live-updates.ts refetches whatever is under the resource's key. */
function useResourceTick(resource: "bookings" | "itinerary", enabled: boolean, onTick: () => void) {
  const counter = useRef(0);
  const tick = useQuery({ queryKey: [resource, "chat-organizer-watch"], queryFn: async () => (counter.current += 1), enabled, staleTime: Infinity, gcTime: 0, retry: false });
  const seen = useRef<number | undefined>(undefined);
  const follow = useRef(onTick);
  follow.current = onTick;
  useEffect(() => {
    if (tick.data === undefined) return;
    if (seen.current !== undefined && seen.current !== tick.data) follow.current();
    seen.current = tick.data;
  }, [tick.data]);
}

export type ChatOrganizerStripProps = {
  lang: Lang;
  /** A member's username as the room shows it. */
  nameOf: (username: string | null) => string;
  /** The bot's name and gender for the words that speak about it; omitted: "the companion" / "הבוט". */
  bot?: BotWho;
};

export default function ChatOrganizerStrip({ lang, nameOf, bot = botWho(undefined) }: ChatOrganizerStripProps) {
  const client = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: getMe, staleTime: Infinity });
  const organizer = me.data?.is_organizer === true;
  const list = useQuery({ queryKey: ORGANIZER_KEY, queryFn: getChatOrganizer, enabled: organizer, refetchInterval: ORGANIZER_REFRESH_MS, retry: false });
  const refresh = () => void client.invalidateQueries({ queryKey: ORGANIZER_KEY });
  useResourceTick("bookings", organizer, refresh);
  useResourceTick("itinerary", organizer, refresh);

  const [open, setOpen] = useState(false);
  // The strip is a small chip until something needs the organizer. Then it opens by itself, and the organizer can reduce it again: it
  // stays reduced for that very set of things and opens again only for a different one (a new item, the companion going down).
  const [reducedFor, setReducedFor] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const approve = useMutation({
    mutationFn: approveOrganizerItem,
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: ["bookings"] }),
      client.invalidateQueries({ queryKey: ["itinerary"] }),
      client.invalidateQueries({ queryKey: ["today"] }),
      client.invalidateQueries({ queryKey: ORGANIZER_KEY }),
    ]),
  });

  const state: OrganizerState | undefined = list.data;
  if (!organizer || !state) return null; // a member, or the server said no: nothing is drawn

  const keyOf = (item: OrganizerItem) => item.kind === "unanswered" ? `q${item.seq}` : item.kind === "draft_booking" ? `d${item.id}` : `p${item.target}${item.id}`;
  const fieldList = (fields: string[]) => [...new Set(fields.map((f) => { const label = FIELD_LABELS[f]; return label ? copy(lang, label[0], label[1]) : f; }))].join(", ");
  const onApprove = (item: OrganizerItem) => {
    setBusy(keyOf(item));
    setFailed(null);
    approve.mutate(item, { onError: () => setFailed(keyOf(item)), onSettled: () => setBusy(null) });
  };

  const title = (item: OrganizerItem) => {
    if (item.kind === "unanswered") return `${nameOf(item.author) || item.author || ""}: ${item.text}`;
    return item.kind === "draft_booking" ? item.name : item.label;
  };
  const detail = (item: OrganizerItem) => {
    if (item.kind === "draft_booking") return copy(lang, "Draft booking · the family does not see it yet", "טיוטת הזמנה · המשפחה עוד לא רואה אותה");
    if (item.kind === "plan_change") {
      const what = item.target === "item" ? copy(lang, "plan item", "פריט במסלול") : copy(lang, "booking", "הזמנה");
      return copy(lang, `The trip file changed this ${what}${item.fields.length ? `: ${fieldList(item.fields)}` : ""}`, `קובץ הטיול שינה ${what}${item.fields.length ? `: ${fieldList(item.fields)}` : ""}`);
    }
    return item.state === "unanswered"
      ? copy(lang, `${enName(bot, true)} did not answer`, `${heName(bot)} ${heBot(bot, "לא ענה", "לא ענתה")}`)
      : copy(lang, `${enName(bot, true)} never got this message`, `${heName(bot)} ${heBot(bot, "לא קיבל", "לא קיבלה")} את ההודעה`);
  };

  const items = state.items;
  const folded = items.length > COLLAPSE_ABOVE && !open;
  const status = state.companion;
  const needsYou = items.length > 0 || status === "disconnected";
  const attention = `${items.map(keyOf).sort().join("|")}#${status === "disconnected" ? "down" : "up"}`;
  const enlarged = looking || (needsYou && reducedFor !== attention);
  const statusText = status === "connected" ? copy(lang, `${enName(bot, true)} is connected`, `${heName(bot)} ${heBot(bot, "מחובר", "מחוברת")}`)
    : status === "unknown" ? copy(lang, `Checking ${enName(bot)}…`, `בודקים את ${heName(bot)}…`)
      : copy(lang, `${enName(bot, true)} is not connected: messages wait`, `${heName(bot)} ${heBot(bot, "לא מחובר", "לא מחוברת")}: ההודעות ממתינות`);

  if (!enlarged) {
    return (
      <button type="button" className={`chat-org-chip is-${status}${needsYou ? " needs-you" : ""}`} aria-expanded={false}
        aria-label={needsYou ? copy(lang, `Organizers: ${items.length || 1} thing(s) need you. Show`, `מארגנים: ${items.length || 1} דברים מחכים. הצגה`) : copy(lang, "Organizers: nothing needs you. Show", "מארגנים: שום דבר לא מחכה. הצגה")}
        title={statusText} onClick={() => setLooking(true)}>
        <i aria-hidden="true" />
        {needsYou ? <b>{items.length || "!"}</b> : null}
      </button>
    );
  }

  return (
    <section className="chat-org" aria-label={copy(lang, "Needs an organizer", "מחכה למארגן")}>
      <div className="chat-org-head">
        <small>{copy(lang, "Only organizers see this", "רק מארגנים רואים את זה")}</small>
        <span className={`chat-org-status is-${status}`} role="status"><i aria-hidden="true" />{statusText}</span>
        <button type="button" className="chat-org-reduce" onClick={() => { setLooking(false); setReducedFor(attention); }}>{copy(lang, "Reduce", "הקטנה")}</button>
      </div>
      {folded ? (
        <button type="button" className="chat-org-count" aria-expanded={false} onClick={() => setOpen(true)}>
          <i className="chat-org-dot" aria-hidden="true" />
          <b>{copy(lang, `${items.length} things need you`, `${items.length} דברים מחכים לך`)}</b>
          <em>{copy(lang, "Show", "הצגה")}</em>
        </button>
      ) : (
        <>
          {items.length > COLLAPSE_ABOVE ? (
            <button type="button" className="chat-org-count" aria-expanded onClick={() => setOpen(false)}>
              <i className="chat-org-dot" aria-hidden="true" />
              <b>{copy(lang, `${items.length} things need you`, `${items.length} דברים מחכים לך`)}</b>
              <em>{copy(lang, "Hide", "הסתרה")}</em>
            </button>
          ) : null}
          {items.length ? (
            <ul className="chat-org-list">
              {items.map((item) => {
                const key = keyOf(item);
                return (
                  <li key={key} className="chat-org-item">
                    <i className="chat-org-dot" aria-hidden="true" />
                    <div>
                      <b dir="auto">{title(item)}</b>
                      <p>{detail(item)}</p>
                      {failed === key ? <p className="chat-org-error" role="alert">{copy(lang, "Could not approve. Try again.", "לא ניתן לאשר. נסו שוב.")}</p> : null}
                    </div>
                    {item.kind !== "unanswered" ? (
                      <button type="button" className="chat-org-approve" disabled={busy === key} onClick={() => onApprove(item)}>
                        {busy === key ? copy(lang, "Approving…", "מאשר…") : copy(lang, "Approve", "אישור")}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}
