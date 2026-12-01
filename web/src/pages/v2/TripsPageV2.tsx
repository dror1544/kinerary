import { useState, type ReactNode } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { Link, useLocation } from "react-router-dom";
import { ApiError, getPhotoConnections, type Me, type TripSummary } from "../../api";
import { NamePrompt } from "../../components/NamePrompt";
import { ServiceTile } from "../../components/ServiceTile";
import { SidePanel } from "../../components/SidePanel";
import { ServiceMark } from "../chat-service";
import { PHOTO_CONNECTIONS_KEY, PhotoLibrary, PhotoServiceMark, readGoogleReturn } from "../PhotoLibrary";
import { TripTelegram } from "../TripTelegram";
import { TripWhatsAppMenu } from "../TripWhatsApp";
import { dateRange, humanize, initials, tripStage } from "./trip-stage";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * My trips in its new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1), shown when the server's `web.dashboard_v2` is on.
 * One row per trip: an initials tile, the title, place and dates, ONE status pill, the chat icons (the same menus as today's
 * card) and ONE action. Beside the trips, "Your services": what applies to every trip - the Telegram account and the photo
 * library. The photo library section of today's page lives in that card's panel, unchanged.
 *
 * The data and the routes are today's. The trips list, the sections and the empty states say what they said before.
 */
export function TripsPageV2({ me, trips }: { me: Me; trips: UseQueryResult<{ trips: TripSummary[] }> }) {
  const scoped = me.scope === "telegram";
  const all = trips.data?.trips ?? [];
  const staged = all.map((trip) => ({ trip, stage: tripStage(trip) }));
  const groups = [
    { name: "Coming up", items: staged.filter((entry) => entry.stage.kind === "live" || entry.stage.kind === "attention" && entry.trip.runtimeReady) },
    { name: "Planning", items: staged.filter((entry) => entry.stage.kind === "setup" || entry.stage.kind === "attention" && !entry.trip.runtimeReady) },
    { name: "Past", items: staged.filter((entry) => entry.stage.kind === "ended") },
  ];
  const summary = [
    groups[0]!.items.length ? `${groups[0]!.items.length} coming up` : "",
    groups[1]!.items.length ? `${groups[1]!.items.length} being planned` : "",
    groups[2]!.items.length ? `${groups[2]!.items.length} past` : "",
  ].filter(Boolean).join(" · ");
  return (
    <main className="dashboard-main v2-trips">
      <div className="page-title">
        <div><h1>My trips</h1>{summary && <p>{summary}</p>}</div>
        {!scoped && <Link className="button" to="/trips/new">Plan a new trip</Link>}
      </div>
      {me.needsName && !scoped && <NamePrompt />}
      {trips.isError && <div className="notice" role="alert">We could not load your trips. Please retry.</div>}
      {trips.isPending && <p>Loading trips…</p>}
      {trips.data?.trips.length === 0
        ? <div className="empty-state"><h2>{scoped ? "No trips yet." : "Your first trip starts here."}</h2>{scoped ? <p>No trip is linked to this Telegram account yet. Ask the organizer, or sign in with your password.</p> : <><p>Add the broad outline. The private Telegram interview will help fill in the rest.</p><Link className="button" to="/trips/new">Create a trip</Link></>}</div>
        : null}
      <div className="v2-trips-layout">
        <section aria-label="Trips" className="v2-trips-list">
          {groups.map((group) => group.items.length > 0 && (
            <div key={group.name}>
              <h2 className="v2-label">{group.name}</h2>
              <ul className="v2-card v2-rows">{group.items.map(({ trip, stage }) => <TripRow key={trip.id} trip={trip} stage={stage} />)}</ul>
            </div>
          ))}
        </section>
        <YourServices trips={all} scoped={scoped} loaded={trips.isSuccess} />
      </div>
    </main>
  );
}

function TripRow({ trip, stage }: { trip: TripSummary; stage: ReturnType<typeof tripStage> }) {
  const inMiniApp = useLocation().pathname.startsWith("/mini-app");
  // Which chat menu is open on this row: one at a time, since both hang from the same spot.
  const [chatMenu, setChatMenu] = useState<"telegram" | "whatsapp" | null>(null);
  const menuOf = (service: "telegram" | "whatsapp") => ({ open: chatMenu === service, setOpen: (next: boolean) => setChatMenu((current) => next ? service : current === service ? null : current) });
  const open = trip.runtimeReady ? (inMiniApp ? `/mini-app/trips/${trip.id}` : `/trips/${trip.id}/app`) : `/trips/${trip.id}/setup`;
  // A member (runtime access, no dashboard) has no trip page to go to, so the title is not a link and an unready trip is just not ready.
  const tripPage = trip.permissions.dashboard ? `/trips/${trip.id}/setup` : null;
  const action = trip.runtimeReady || trip.permissions.dashboard
    ? <Link className="button button-small v2-row-action" to={open}>{trip.runtimeReady ? "Open trip" : humanize(trip.nextAction)}</Link>
    : <small className="v2-row-note">Not ready to open yet</small>;
  const tone = stage.kind === "live" ? "live" : stage.kind === "ended" ? "ended" : "planning";
  return (
    <li className="v2-row">
      <span className={`v2-initials v2-initials-${tone}`} aria-hidden="true">{initials(trip.title)}</span>
      <div className="v2-row-main">
        {tripPage ? <Link className="v2-row-title" to={tripPage}>{trip.title}</Link> : <strong className="v2-row-title">{trip.title}</strong>}
        <span className="v2-row-meta">{[trip.destination || "Destination to be confirmed", dateRange(trip.startDate, trip.endDate)].join(" · ")}</span>
      </div>
      <span className={`state-pill state-pill-${stage.kind}`}><span className="state-dot" aria-hidden="true" />{stage.label}</span>
      <div className="chat-statuses"><TripTelegram trip={trip} menu={menuOf("telegram")} /><TripWhatsAppMenu trip={trip} menu={menuOf("whatsapp")} /></div>
      {action}
    </li>
  );
}

/**
 * The services that apply to every trip, with their state. Telegram's state is read from the trips already loaded (the account's
 * link is shown per trip; there is no account-level route to ask), the photo library from the same list as its panel.
 */
function YourServices({ trips, scoped, loaded }: { trips: TripSummary[]; scoped: boolean; loaded: boolean }) {
  const location = useLocation();
  const inMiniApp = location.pathname.startsWith("/mini-app");
  // Coming back from Google (`?photo=...`) opens the photo library's panel: that is where the status line is, and the section
  // inside it removes the parameters. Read once, on arrival; a Telegram-minted session has no such section.
  const [panel, setPanel] = useState(() => !scoped && !inMiniApp && readGoogleReturn(location.search) !== null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const connections = useQuery({ queryKey: PHOTO_CONNECTIONS_KEY, queryFn: getPhotoConnections, retry: false, enabled: !scoped && !inMiniApp });
  const linkedTrips = trips.filter((trip) => (trip.telegram?.links.length ?? 0) > 0).length;
  const unavailable = connections.error instanceof ApiError && connections.error.code === "photo_library_not_configured";
  const immich = connections.data?.connections.find((connection) => connection.service === "immich");
  const googleConnection = connections.data?.connections.find((connection) => connection.service === "google_photos");
  const googleOffered = connections.data?.providers.google === true;
  const showPhotos = !inMiniApp && (scoped || (!connections.isPending && !unavailable));
  let photos: ReactNode = null;
  if (showPhotos) {
    const mark = <PhotoServiceMark service="immich" size={22} />;
    const open = (from: HTMLElement) => { setOpener(from); setPanel(true); };
    photos = scoped
      ? <ServiceTile mark={mark} name="Immich" line="Your photo library" state="locked" />
      : !connections.data
        ? <ServiceTile mark={mark} name="Immich" line="Could not load" state="attention" onOpen={open} />
        : !immich
          ? <ServiceTile mark={mark} name="Immich" line="Not connected" state="connect" onOpen={open} />
          : immich.state === "needs_reconnect"
            ? <ServiceTile mark={mark} name="Immich" line="Key no longer accepted · photos are safe" state="attention" label="Reconnect" onOpen={open} />
            : <ServiceTile mark={mark} name="Immich" line={immich.serverUrl ? hostOf(immich.serverUrl) : "Connected"} state="on" onOpen={open} />;
  }
  return (
    <aside aria-label="Your services" className="v2-services">
      <h2 className="v2-label">Your services</h2>
      <div className="v2-card v2-services-card">
        <ServiceTile
          mark={<ServiceMark service="telegram" size={22} />} name="Telegram"
          line={!loaded ? "Checking…" : trips.length === 0 ? "No trips yet" : linkedTrips > 0 ? `Linked on ${linkedTrips} of ${plural(trips.length, "trip", "trips")}` : "Not linked"}
          state={linkedTrips > 0 ? "on" : "plain"} label={linkedTrips > 0 ? undefined : (loaded && trips.length > 0 ? "Off" : "")}
        />
        {photos}
        {!scoped && !inMiniApp && !unavailable && !connections.isPending && (googleConnection || googleOffered
          ? <ServiceTile
            mark={<PhotoServiceMark service="google_photos" size={22} />} name="Google Photos" onOpen={(from) => { setOpener(from); setPanel(true); }}
            {...(!googleConnection
              ? { line: "Not connected", state: "connect" as const }
              : googleConnection.state === "needs_reconnect"
                ? { line: "Access no longer accepted · photos are safe", state: "attention" as const, label: "Reconnect" }
                : { line: "Connected", state: "on" as const })}
          />
          : <ServiceTile mark={<PhotoServiceMark service="google_photos" size={22} />} name="Google Photos" line="Not available yet" state="soon" />)}
      </div>
      <p className="v2-services-note">Used by all your trips. WhatsApp and groups are set per trip.</p>
      {panel && <SidePanel title="Photo library" returnFocusTo={opener} onClose={() => setPanel(false)}><PhotoLibrary /></SidePanel>}
    </aside>
  );
}

function hostOf(address: string): string {
  try { return new URL(address).host; } catch { return address; }
}
