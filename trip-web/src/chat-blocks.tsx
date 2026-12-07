// The companion's cards and action buttons inside its message (docs/specs/sprint-9/x-web-group-chat.md, slice S8; AC-29..AC-31).
//
// A block is an id. Everything drawn here comes from the VIEWER's own data: the itinerary, the bookings and the config the page
// already fetches with the viewer's session, through the same rows the Plan page draws (`DayRow`, `GoChip` from App.tsx). The
// message's text is drawn by ChatDock as text; nothing from it reaches an `href` or the DOM as markup, and every URL here is built
// by chat-actions.ts. A block whose id the viewer's data does not contain renders nothing (AC-30); until the data has arrived,
// nothing either.
//
// A tap on "Open in the plan ›" / "Open booking ›" / a place action opens that place through `onOpen` (App's own openers, so the
// focus mark and the address are the ones a tap in the page would give). On a phone ChatDock then folds the dock to its small bar.
import { Fragment, useMemo, type MouseEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Phone } from "lucide-react";
import { getBookings, getConfig, getItinerary, type Booking, type ItineraryItem } from "./api";
import { AuthenticatedDocumentAction, DayRow } from "./App";
import { findBooking, findItem, linkOf, resolveAction, type ChatBlock, type ChatData, type PlacedSegment, type ResolvedAction } from "./chat-actions";
import { ChatText, textDirection } from "./chat-text";
import { hrefFor, type DeepLink } from "./deep-link";
import { bookingTypeIcon, bookingTypeLabel } from "./item-types";
import { useNavApp } from "./trip-settings";
import { collapseSameFlight } from "./same-flight";
import { weekdayName } from "./recent-change";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export type OpenPlace = (link: DeepLink) => void;

const DAY_ROWS_SHOWN = 6;

/** The viewer's data the blocks resolve against: the queries the page already runs, never a fetch of its own beyond those. */
export function useChatData(lang: Lang): ChatData {
  const itinerary = useQuery({ queryKey: ["itinerary"], queryFn: getItinerary });
  const bookings = useQuery({ queryKey: ["bookings"], queryFn: getBookings });
  const config = useQuery({ queryKey: ["config"], queryFn: getConfig });
  const navApp = useNavApp();
  return useMemo(() => ({
    items: itinerary.data?.items ?? [],
    days: itinerary.data?.days ?? [],
    bookings: bookings.data ?? [],
    config: config.data,
    navApp,
    lang,
  }), [itinerary.data, bookings.data, config.data, navApp, lang]);
}

/** An address inside the site. A plain left click goes through `onOpen`; a modified click and a middle click keep the browser's own. */
function PlaceLink({ link, onOpen, className, children }: { link: DeepLink; onOpen?: OpenPlace; className?: string; children: ReactNode }) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onOpen || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen(link);
  };
  return <a className={className} href={hrefFor(link)} onClick={onClick}>{children}</a>;
}

function ItemCard({ item, data, onOpen }: { item: ItineraryItem; data: ChatData; onOpen?: OpenPlace }) {
  const link: DeepLink = { kind: "item", uid: item.item_uid };
  return (
    <div className="chat-card" data-block="item">
      <ol className="day-rows">
        <DayRow item={item} config={data.config} lang={data.lang} isNext={false} marks={false} fresh={false} onOpenItinerary={() => onOpen?.(link)} />
      </ol>
      <PlaceLink className="chat-card-link" link={link} onOpen={onOpen}>{copy(data.lang, "Open in the plan ›", "פתיחה בתוכנית ›")}</PlaceLink>
    </div>
  );
}

function DayCardBlock({ date, data, onOpen }: { date: string; data: ChatData; onOpen?: OpenPlace }) {
  const link = linkOf({ type: "day", id: date });
  const rows = useMemo(() => collapseSameFlight(data.items
    .filter((item) => item.date === date)
    .sort((a, b) => (a.time_sort ?? Number.MAX_SAFE_INTEGER) - (b.time_sort ?? Number.MAX_SAFE_INTEGER))), [data.items, date]);
  if (!link) return null;
  const weekday = weekdayName(date, data.lang);
  const shown = rows.slice(0, DAY_ROWS_SHOWN);
  const dateText = new Date(`${date}T12:00:00`).toLocaleDateString(data.lang === "he" ? "he-IL" : "en-GB", { day: "numeric", month: "long" });
  return (
    <div className="chat-card" data-block="day">
      <p className="chat-card-head"><b>{weekday}</b> · {dateText}</p>
      {shown.length ? (
        <ol className="day-rows">
          {shown.map((item) => (
            <DayRow key={item.item_uid} item={item} config={data.config} lang={data.lang} isNext={false} marks={false} fresh={false}
              onOpenItinerary={() => onOpen?.({ kind: "item", uid: item.item_uid })} />
          ))}
        </ol>
      ) : <p className="chat-card-empty">{copy(data.lang, "Nothing is planned for this day yet.", "עוד אין תוכנית ליום הזה.")}</p>}
      {rows.length > shown.length ? <p className="chat-card-more">{copy(data.lang, `+${rows.length - shown.length} more in the plan`, `עוד ${rows.length - shown.length} בתוכנית`)}</p> : null}
      <PlaceLink className="chat-card-link" link={link} onOpen={onOpen}>{copy(data.lang, `Open ${weekday} in the plan ›`, `פתיחת ${weekday} בתוכנית ›`)}</PlaceLink>
    </div>
  );
}

/** Two dates in the viewer's language, "3 Dec → 6 Dec", from the booking's own stored dates. */
function bookingDates(booking: Booking, lang: Lang): string {
  const fmt = (value: string) => new Date(`${value}T12:00:00`).toLocaleDateString(lang === "he" ? "he-IL" : "en-GB", { day: "numeric", month: "short" });
  const from = booking.date_from ? fmt(booking.date_from) : "";
  const to = booking.date_to && booking.date_to !== booking.date_from ? fmt(booking.date_to) : "";
  return [from, to].filter(Boolean).join(" → ");
}

function BookingCard({ booking, lang, onOpen }: { booking: Booking; lang: Lang; onOpen?: OpenPlace }) {
  const link = linkOf({ type: "booking", id: String(booking.id) });
  if (!link) return null;
  const dates = bookingDates(booking, lang);
  return (
    <div className="chat-card" data-block="booking">
      <div className="chat-booking">
        <span className="chat-booking-icon" aria-hidden="true">{bookingTypeIcon(booking.type)}</span>
        <span className="chat-booking-main">
          <b dir="auto">{booking.name}</b>
          <small>{bookingTypeLabel(booking.type, lang)}{dates ? <> · <bdi dir="ltr">{dates}</bdi></> : null}</small>
        </span>
      </div>
      <PlaceLink className="chat-card-link" link={link} onOpen={onOpen}>{copy(lang, "Open booking ›", "פתיחת ההזמנה ›")}</PlaceLink>
    </div>
  );
}

function Pill({ action, onOpen }: { action: ResolvedAction; onOpen?: OpenPlace }) {
  switch (action.kind) {
    case "place":
      return <PlaceLink className="chat-pill-action" link={action.link} onOpen={onOpen}>{action.label}</PlaceLink>;
    case "document":
      return <AuthenticatedDocumentAction url={action.url} filename={action.filename} label={<>{action.label}</>} />;
    case "link":
      return action.external
        ? <a className="chat-pill-action" href={action.href} target="_blank" rel="noopener noreferrer">{action.label}<ExternalLink size={12} aria-hidden="true" /></a>
        : <a className="chat-pill-action" href={action.href} dir="ltr"><Phone size={12} aria-hidden="true" />{action.label}</a>;
  }
}

/** The cards, then the action buttons, of these blocks. Renders nothing for what the viewer's data does not hold. */
function BlockList({ blocks, data, onOpen }: { blocks: ChatBlock[]; data: ChatData; onOpen?: OpenPlace }) {
  const cards: ReactNode[] = [];
  const pills: ReactNode[] = [];
  blocks.forEach((block, index) => {
    const key = `${index}:${block.type}:${block.id}`;
    if (block.type === "action") {
      const action = resolveAction(block, data);
      if (action) pills.push(<li key={key}><Pill action={action} onOpen={onOpen} /></li>);
    } else if (block.type === "item") {
      const item = findItem(data, block.id);
      if (item) cards.push(<ItemCard key={key} item={item} data={data} onOpen={onOpen} />);
    } else if (block.type === "booking") {
      const booking = findBooking(data, block.id);
      if (booking) cards.push(<BookingCard key={key} booking={booking} lang={data.lang} onOpen={onOpen} />);
    } else if (block.type === "day") {
      if (data.days.some((day) => day.date === block.id) || data.items.some((item) => item.date === block.id)) {
        cards.push(<DayCardBlock key={key} date={block.id} data={data} onOpen={onOpen} />);
      }
    }
  });
  if (!cards.length && !pills.length) return null;
  return (
    <div className="chat-blocks">
      {cards}
      {pills.length ? <ul className="chat-acts">{pills}</ul> : null}
    </div>
  );
}

/** The blocks of one companion message: its cards, then its action buttons. Renders nothing for what the viewer's data does not hold. */
export function ChatBlocks({ blocks, lang, onOpen }: { blocks: ChatBlock[]; lang: Lang; onOpen?: OpenPlace }) {
  const data = useChatData(lang);
  return <BlockList blocks={blocks} data={data} onOpen={onOpen} />;
}

/**
 * A message that recommends several places (`placeBlocks` cut it): each stretch of text, then the cards and buttons that belong to
 * it, all inside the one bubble the caller draws. The text is still drawn by ChatText, as text; one direction for every paragraph.
 */
export function PlacedBlocks({ text, segments, tail, lang, onOpen }: { text: string; segments: PlacedSegment[]; tail: ChatBlock[]; lang: Lang; onOpen?: OpenPlace }) {
  const data = useChatData(lang);
  const dir = textDirection(text);
  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={index}>
          {segment.text ? <ChatText text={segment.text} lang={lang} dir={dir} /> : null}
          {segment.blocks.length ? <BlockList blocks={segment.blocks} data={data} onOpen={onOpen} /> : null}
        </Fragment>
      ))}
      {tail.length ? <BlockList blocks={tail} data={data} onOpen={onOpen} /> : null}
    </>
  );
}
