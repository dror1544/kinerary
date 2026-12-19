// The companion's map in the web chat, as a card you can use (docs/specs/sprint-10/879-chat-interactive-map.md; issue #879).
//
// The message still carries its picture, and the card always draws that picture first, at its final size, so the layout is stable and
// the first paint is instant. A live map (the dashboard's MapLibre engine, map-engine.ts) replaces it only while the card is within a
// screen of the viewport, and at most two exist at a time. One finger belongs to the chat and two belong to the map (MapLibre's
// cooperative gestures; `touch-action: pan-y` on the map). Below the map a strip shows ONE place at a time, with swipe, ‹ ›, the arrow
// keys and tapping a pin all keeping map and strip in step.
//
// Everything about a place came from outside (a geocoder, a model): it is drawn as text only, never as markup, with `dir="auto"`, and the
// payload reader (api.ts `readChatMap`) has already capped it. No link is taken from the payload: navigation links are built from the
// coordinates by chat-actions.ts. What the viewer's own plan and ratings add is matched here, in the browser (chat-map-places.ts).
//
// Gated by the trip's `chat_interactive_map` switch (default off; ChatDock draws the picture as it always did while it is off).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ChatMapData, ChatMapPlace } from "./api";
import { getConfig } from "./api";
import { placeNavUrl, routeNavUrl, type ChatData } from "./chat-actions";
import type { ChatAttachment } from "./chat-api";
import { useAttachmentImage } from "./chat-attachments";
import { useChatData } from "./chat-blocks";
import { detailsFor, shortPlaceLine, type PlaceDetails, type Ratings } from "./chat-map-places";
import type { DeepLink } from "./deep-link";
import { featureOn } from "./features";
import { boundsOf, freeMapStyle, loadMapLibre } from "./map-engine";
import { getRatings, getVenueComments } from "./parity-api";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export const CHAT_MAP_SWITCH = "chat_interactive_map";
export const MAX_LIVE_MAPS = 2;
/** How long a map may take to load its style before the poster is all the card is (spec section 4). */
export const MAP_LOAD_MS = 8000;
const HINT_MS = 1200;
const SETTLE_MS = 90;
const FIT = { padding: 36, maxZoom: 15 } as const;

// ── at most two live maps (a phone gives a page a handful of WebGL contexts) ───────────────────────────────────────────────────────
type Slot = { near: () => boolean; visible: () => boolean; release: () => void };
const liveSlots: Slot[] = [];
/**
 * Takes a place among the live maps. A card over the limit loses its map: one that is far from the screen first, then one that is near but
 * not on the screen (the oldest), and one the reader is looking at only when every other card is too.
 */
function takeSlot(slot: Slot) {
  liveSlots.push(slot);
  while (liveSlots.length > MAX_LIVE_MAPS) {
    const others = liveSlots.filter((other) => other !== slot);
    const victim = others.find((other) => !other.near()) ?? others.find((other) => !other.visible()) ?? others[0]!;
    liveSlots.splice(liveSlots.indexOf(victim), 1);
    victim.release();
  }
}
function leaveSlot(slot: Slot) {
  const at = liveSlots.indexOf(slot);
  if (at >= 0) liveSlots.splice(at, 1);
}
/** For a test: how many cards hold a live map right now. */
export const liveMapCount = () => liveSlots.length;

/** The hint is shown once per map per session (this page's life): the poster's id is the map's. */
const hintShown = new Set<string>();
export const resetMapHints = () => hintShown.clear();

const prefersReducedMotion = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The trip's `chat_interactive_map` switch. Only the literal `true` is on; unknown or unreadable is off. */
export function useChatMapSwitch(): boolean {
  const config = useQuery({ queryKey: ["config"], queryFn: getConfig });
  return featureOn(config.data, CHAT_MAP_SWITCH);
}

/** The card with the viewer's own data behind it: the plan and bookings the page already holds, and the family's ratings. */
export function ChatMapBubble({ map, poster, lang, onOpen }: { map: ChatMapData; poster: ChatAttachment; lang: Lang; onOpen?: (link: DeepLink) => void }) {
  const data = useChatData(lang);
  const ratings = useQuery({ queryKey: ["ratings"], queryFn: getRatings });
  return <ChatMapCard map={map} poster={poster} data={data} ratings={ratings.data} onOpen={onOpen} />;
}

function whenText(details: PlaceDetails, lang: Lang): string {
  const parts: string[] = [];
  if (details.planWhen?.date) {
    const date = new Date(`${details.planWhen.date}T12:00:00`);
    if (!Number.isNaN(date.getTime())) parts.push(date.toLocaleDateString(lang === "he" ? "he-IL" : "en-GB", { weekday: "short", day: "numeric", month: "short" }));
  }
  if (details.planWhen?.time) parts.push(details.planWhen.time);
  return parts.join(" · ");
}

const ratingText = (rating: { average: number; count: number }, lang: Lang) =>
  `★ ${rating.average.toFixed(1)} · ${copy(lang, `${rating.count} of us`, `${rating.count} מאיתנו`)}`;

/** The longer part of an expanded place: the plan's own words and when, the family's rating, and what the family wrote about the venue. */
function PlaceMore({ details, lang, id }: { details: PlaceDetails; lang: Lang; id: string }) {
  const comments = useQuery({
    queryKey: ["venue-comments", details.venueId],
    queryFn: () => getVenueComments(details.venueId!),
    enabled: Boolean(details.venueId),
  });
  const when = whenText(details, lang);
  const notes = (comments.data ?? []).slice(0, 3);
  return (
    <>
      {details.planText ? <p className="chat-map-more-text" dir="auto">{details.planText}</p> : null}
      {when ? <p className="chat-map-more-when"><bdi dir="ltr">{when}</bdi></p> : null}
      {details.rating ? <p className="chat-map-more-when">{ratingText(details.rating, lang)}</p> : null}
      {notes.length ? (
        <ul className="chat-map-notes" aria-label={copy(lang, "What the family wrote", "מה שהמשפחה כתבה")} id={`${id}-notes`}>
          {notes.map((note) => <li key={note.id} dir="auto">{note.body.length > 200 ? `${note.body.slice(0, 199)}…` : note.body}</li>)}
        </ul>
      ) : null}
    </>
  );
}

const hasMore = (details: PlaceDetails) => Boolean(details.planText || details.planWhen || details.rating || details.venueId);

export function ChatMapCard({ map, poster, data, ratings, onOpen }: {
  map: ChatMapData;
  poster: ChatAttachment;
  data: ChatData;
  ratings?: Ratings;
  onOpen?: (link: DeepLink) => void;
}) {
  const lang = data.lang;
  const rtl = lang === "he";
  // The places as a value: a poll that hands the card an equal copy must not tear a live map down.
  const placesKey = JSON.stringify(map.places);
  const places = useMemo(() => map.places, [placesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const count = places.length;
  const cardId = poster.id;
  const details = useMemo(() => places.map((place) => detailsFor(place, data, ratings)), [places, data, ratings]);

  const [sel, setSel] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [status, setStatus] = useState<"poster" | "live" | "failed">("poster");
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [evicted, setEvicted] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const picture = useAttachmentImage(poster);

  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const mapRef = useRef<import("maplibre-gl").Map | null>(null);
  const pinEls = useRef<HTMLButtonElement[]>([]);
  const saved = useRef<{ center: [number, number]; zoom: number } | null>(null);
  const selRef = useRef(0);
  selRef.current = sel;
  const nearRef = useRef(near);
  nearRef.current = near;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const prevSel = useRef(0);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // ── the poster stays until the live map is wanted: within a screen of the viewport (the chat's own scroller is the root) ──────────
  useEffect(() => {
    const el = root.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const scroller = el.closest(".chat-thread");
    // Two looks at the same card: within a screen of the viewport (when a map is built), and on the screen itself (who may lose theirs).
    const band = new IntersectionObserver((entries) => { const last = entries[entries.length - 1]; if (last) setNear(last.isIntersecting); }, { root: scroller, rootMargin: "100% 0px" });
    const sight = new IntersectionObserver((entries) => { const last = entries[entries.length - 1]; if (last) setVisible(last.isIntersecting); }, { root: scroller, rootMargin: "0px" });
    band.observe(el);
    sight.observe(el);
    return () => { band.disconnect(); sight.disconnect(); };
  }, []);
  // A card that was told to give its map up may ask again once it has been away and come back, or the moment it is on the screen.
  useEffect(() => { if (!near || visible) setEvicted(false); }, [near, visible]);

  const wantLive = near && !evicted && status !== "failed";

  const paintPins = useCallback(() => {
    pinEls.current.forEach((el, index) => {
      const on = index === selRef.current;
      el.classList.toggle("is-selected", on);
      if (on) el.setAttribute("aria-current", "true"); else el.removeAttribute("aria-current");
    });
  }, []);

  const scrollStripTo = useCallback((index: number, smooth: boolean) => {
    const el = strip.current;
    if (!el) return;
    const left = (rtl ? -1 : 1) * index * el.clientWidth;
    if (typeof el.scrollTo === "function") el.scrollTo({ left, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" });
    else el.scrollLeft = left;
  }, [rtl]);

  /** The one way a place becomes the selected one. `from` says who asked: a swipe has already moved the strip. */
  const select = useCallback((index: number, from: "pin" | "button" | "strip") => {
    if (index < 0 || index >= count) return;
    setSel(index);
    setExpanded(false);
    setAnnounce(`${index + 1} / ${count}, ${places[index]!.name}`);
    if (from !== "strip") scrollStripTo(index, true);
  }, [count, places, scrollStripTo]);
  const selectRef = useRef(select);
  selectRef.current = select;

  const motion = () => (prefersReducedMotion() ? ({ animate: false } as const) : ({ duration: 600 } as const));

  // ── the live map ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!wantLive) return;
    const container = canvas.current;
    if (!container) return;
    let disposed = false;
    let loaded = false;
    let instance: import("maplibre-gl").Map | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const markers: Array<import("maplibre-gl").Marker> = [];
    const slot: Slot = { near: () => nearRef.current, visible: () => visibleRef.current, release: () => setEvicted(true) };
    // The poster is all there is: no WebGL, a style that never came, a library that would not load. The strip and the buttons still work.
    const fail = () => { if (!disposed) setStatus("failed"); };
    timer = setTimeout(() => { if (!loaded) fail(); }, MAP_LOAD_MS);
    void loadMapLibre().then((maplibregl) => {
      if (disposed) return;
      try {
        const view = saved.current;
        instance = new maplibregl.Map({
          container,
          style: freeMapStyle,
          ...(view ? { center: view.center, zoom: view.zoom } : { bounds: boundsOf(places), fitBoundsOptions: FIT }),
          cooperativeGestures: true,
          dragRotate: false,
          touchPitch: false,
          pitchWithRotate: false,
          doubleClickZoom: false,
          attributionControl: { compact: true },
        });
        // Rotation by two fingers is off as well; the pinch and the two-finger drag stay.
        instance.touchZoomRotate?.disableRotation?.();
      } catch {
        fail();
        return;
      }
      const live = instance;
      mapRef.current = live;
      takeSlot(slot);
      places.forEach((place, index) => {
        const pin = document.createElement("button");
        pin.type = "button";
        pin.className = "chat-map-pin";
        pin.setAttribute("aria-label", `${place.n}, ${place.name}`);
        pin.textContent = String(place.n);
        pin.addEventListener("click", () => selectRef.current(index, "pin"));
        pinEls.current[index] = pin;
        // MapLibre moves the marker's own element with an inline transform on every frame. A transition or a scale on that element makes the
        // pin trail the map while it is dragged, so the pin is wrapped: the wrapper is MapLibre's and nothing else touches it; the look is the button's.
        const holder = document.createElement("div");
        holder.className = "chat-map-pinholder";
        holder.appendChild(pin);
        markers.push(new maplibregl.Marker({ element: holder, anchor: "center" }).setLngLat([place.lng, place.lat]).addTo(live));
      });
      paintPins();
      live.on("moveend", () => {
        const center = live.getCenter();
        saved.current = { center: [center.lng, center.lat], zoom: live.getZoom() };
      });
      live.on("error", (event) => { if (!loaded && !(event as { sourceId?: string } | undefined)?.sourceId) fail(); });
      live.on("load", () => {
        loaded = true;
        clearTimeout(timer);
        if (places.length > 1) {
          try {
            live.addSource("route", { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: places.map((place) => [place.lng, place.lat]) } } });
            live.addLayer({ id: "route", type: "line", source: "route", paint: { "line-color": "#d1356b", "line-width": 2.5, "line-dasharray": [2, 2], "line-opacity": 0.85 } });
          } catch { /* the pins are the map; a missing dashed line is not a failure */ }
        }
        if (!saved.current && selRef.current !== 0) {
          const place = places[selRef.current]!;
          live.jumpTo({ center: [place.lng, place.lat] });
        }
        setStatus("live");
      });
      live.resize();
    }).catch(fail);
    return () => {
      disposed = true;
      clearTimeout(timer);
      leaveSlot(slot);
      markers.forEach((marker) => marker.remove());
      pinEls.current = [];
      instance?.remove();
      mapRef.current = null;
      setStatus((current) => (current === "failed" ? current : "poster"));
    };
  }, [wantLive, places, paintPins]);

  // The selected pin is the big one; the map goes to the place at the reader's own zoom, and fits both when it is out of view.
  useEffect(() => {
    paintPins();
    const live = mapRef.current;
    const from = places[prevSel.current];
    const to = places[sel];
    prevSel.current = sel;
    if (!live || status !== "live" || !from || !to || from === to) return;
    const target: [number, number] = [to.lng, to.lat];
    const inView = live.getBounds?.().contains?.(target) ?? true;
    if (inView) {
      if (prefersReducedMotion()) live.jumpTo({ center: target }); else live.easeTo({ center: target, duration: 500 });
    } else {
      live.fitBounds(boundsOf([from, to]), { padding: 56, maxZoom: live.getZoom(), ...motion() });
    }
  }, [sel]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── the hint: a one-finger drag (or a plain wheel) over the map, once per map per session ────────────────────────────────────────
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const showHint = (text: string) => {
    if (status !== "live" || hintShown.has(cardId)) return;
    hintShown.add(cardId);
    setHint(text);
    clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(null), HINT_MS);
  };
  useEffect(() => () => { clearTimeout(hintTimer.current); clearTimeout(settle.current); }, []);
  const hintTouch = copy(lang, "Use two fingers to move the map", "השתמשו בשתי אצבעות כדי להזיז את המפה");
  const hintWheel = copy(lang, "Hold Ctrl or ⌘ and scroll to zoom the map", "החזיקו Ctrl או ⌘ וגללו כדי לזמן את המפה");

  // ── the strip ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const onStripScroll = () => {
    clearTimeout(settle.current);
    settle.current = setTimeout(() => {
      const el = strip.current;
      if (!el || !el.clientWidth) return;
      const index = Math.max(0, Math.min(count - 1, Math.round(Math.abs(el.scrollLeft) / el.clientWidth)));
      if (index !== selRef.current) selectRef.current(index, "strip");
    }, SETTLE_MS);
  };
  const onStripKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = event.key === (rtl ? "ArrowLeft" : "ArrowRight");
    const previous = event.key === (rtl ? "ArrowRight" : "ArrowLeft");
    if (!next && !previous) return;
    event.preventDefault();
    select(sel + (next ? 1 : -1), "button");
  };
  const swipeDown = useRef<number | null>(null);

  const navApp = data.navApp;
  const routeUrl = routeNavUrl(places, navApp);
  const label = copy(lang, `Map, ${count} ${count === 1 ? "place" : "places"}`, `מפה, ${count} ${count === 1 ? "מקום" : "מקומות"}`);
  const current = places[sel]!;
  const currentDetails = details[sel]!;
  const moreId = `chat-map-more-${cardId}`;
  const zoom = (direction: "in" | "out") => {
    const live = mapRef.current;
    if (!live) return;
    if (direction === "in") live.zoomIn(motion()); else live.zoomOut(motion());
  };
  const fitAll = () => mapRef.current?.fitBounds(boundsOf(places), { ...FIT, ...motion() });

  return (
    <div ref={root} className={`chat-map${status === "live" ? " is-live" : ""}${status === "failed" ? " is-failed" : ""}${expanded ? " is-expanded" : ""}`}
      role="group" aria-label={label} data-places={count}>
      <div className="chat-map-view" data-no-swipe=""
        onTouchStart={(event) => { touchStart.current = event.touches.length === 1 ? { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY } : null; }}
        onTouchMove={(event) => {
          const start = touchStart.current;
          if (!start || event.touches.length !== 1) { touchStart.current = null; return; }
          if (Math.hypot(event.touches[0]!.clientX - start.x, event.touches[0]!.clientY - start.y) > 8) { touchStart.current = null; showHint(hintTouch); }
        }}
        onWheel={(event) => { if (!event.ctrlKey && !event.metaKey) showHint(hintWheel); }}>
        {picture.src ? <img className="chat-map-poster" src={picture.src} alt="" draggable={false} /> : null}
        <div ref={canvas} className="chat-map-canvas" />
        <div className="chat-map-zoom">
          <button type="button" className="chat-map-btn" aria-label={copy(lang, "Zoom in", "הגדלה")} disabled={status !== "live"} onClick={() => zoom("in")}>+</button>
          <button type="button" className="chat-map-btn" aria-label={copy(lang, "Zoom out", "הקטנה")} disabled={status !== "live"} onClick={() => zoom("out")}>−</button>
          <button type="button" className="chat-map-btn is-fit" aria-label={copy(lang, "Fit all places", "הצגת כל המקומות")} disabled={status !== "live"} onClick={fitAll}>⌖</button>
        </div>
        <div className={`chat-map-hint${hint ? " is-on" : ""}`} aria-hidden="true">{hint}</div>
        {status === "failed" && routeUrl ? (
          <a className="chat-map-open" href={routeUrl} target="_blank" rel="noopener noreferrer">{copy(lang, "Open in Maps", "פתיחה במפות")}</a>
        ) : null}
      </div>
      <div className="chat-map-stripwrap" dir={rtl ? "rtl" : "ltr"}>
        {expanded && hasMore(currentDetails) ? (
          <div className="chat-map-more" id={moreId} role="region" aria-label={copy(lang, `More about ${current.name}`, `עוד על ${current.name}`)}
            onTouchStart={(event) => { swipeDown.current = event.touches[0]?.clientY ?? null; }}
            onTouchMove={(event) => {
              if (swipeDown.current !== null && (event.touches[0]?.clientY ?? 0) - swipeDown.current > 40) { swipeDown.current = null; setExpanded(false); }
            }}
            onClick={() => setExpanded(false)}>
            <PlaceMore details={currentDetails} lang={lang} id={moreId} />
          </div>
        ) : null}
        <button type="button" className="chat-map-nav is-prev" aria-label={copy(lang, "Previous place", "המקום הקודם")} disabled={sel === 0} onClick={() => select(sel - 1, "button")}>{rtl ? "›" : "‹"}</button>
        <button type="button" className="chat-map-nav is-next" aria-label={copy(lang, "Next place", "המקום הבא")} disabled={sel === count - 1} onClick={() => select(sel + 1, "button")}>{rtl ? "‹" : "›"}</button>
        <div ref={strip} className="chat-map-strip" dir={rtl ? "rtl" : "ltr"} tabIndex={0} role="group" aria-label={copy(lang, "Places", "מקומות")}
          onScroll={onStripScroll} onKeyDown={onStripKey}>
          {places.map((place, index) => (
            <PlaceSlide key={`${place.n}:${index}`} place={place} details={details[index]!} lang={lang} navApp={navApp} active={index === sel}
              expanded={expanded && index === sel} moreId={moreId}
              onToggle={() => { if (hasMore(details[index]!)) setExpanded((on) => !on); }} onOpenPlan={(link) => onOpen?.(link)} />
          ))}
        </div>
        <div className="chat-map-dots" aria-hidden="true" data-position={`${sel + 1}/${count}`}>
          {places.map((place, index) => <i key={`${place.n}:${index}`} className={index === sel ? "is-on" : undefined} />)}
        </div>
        <p className="chat-sr" role="status" aria-live="polite">{announce}</p>
      </div>
    </div>
  );
}

function PlaceSlide({ place, details, lang, navApp, active, expanded, moreId, onToggle, onOpenPlan }: {
  place: ChatMapPlace;
  details: PlaceDetails;
  lang: Lang;
  navApp: ChatData["navApp"];
  active: boolean;
  expanded: boolean;
  moreId: string;
  onToggle: () => void;
  onOpenPlan: (link: DeepLink) => void;
}) {
  const navigate = placeNavUrl(place, navApp);
  const sub = [place.kind, shortPlaceLine(place.name, place.address)].filter(Boolean).join(" · ");
  const more = hasMore(details);
  return (
    <div className={`chat-map-place${active ? " is-active" : ""}`} data-index={place.n} inert={!active}
      onClick={(event) => { if (!(event.target as HTMLElement).closest("a, button")) onToggle(); }}>
      <h3 className="chat-map-name">
        <span className="chat-map-badge" aria-hidden="true">{place.n}</span>
        <span dir="auto">{place.name}</span>
        {more ? (
          <button type="button" className="chat-map-expand" aria-expanded={expanded} aria-controls={moreId}
            aria-label={copy(lang, expanded ? "Less about this place" : "More about this place", expanded ? "פחות על המקום" : "עוד על המקום")}
            onClick={onToggle}>{expanded ? "⌃" : "⌄"}</button>
        ) : null}
      </h3>
      {sub ? <p className="chat-map-sub" dir="auto">{sub}</p> : null}
      {details.rating ? <p className="chat-map-meta"><span className="chat-map-rating">{ratingText(details.rating, lang)}</span></p> : null}
      {navigate || details.itemUid ? (
        <div className="chat-map-acts">
          {details.itemUid ? (
            <button type="button" className="chat-map-act is-primary" onClick={() => onOpenPlan({ kind: "item", uid: details.itemUid! })}>{copy(lang, "In the plan", "בתוכנית")}</button>
          ) : null}
          {navigate ? <a className="chat-map-act" href={navigate} target="_blank" rel="noopener noreferrer">{copy(lang, "Navigate", "ניווט")}</a> : null}
        </div>
      ) : null}
    </div>
  );
}
