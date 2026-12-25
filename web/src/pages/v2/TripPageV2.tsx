import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, Bot, CheckCircle2, ImagePlus, Pencil, Users } from "lucide-react";
import { ApiError, getCompanion, getMe, getPeople, getTripPhotoLibrary, getWhatsAppConnections, type TripSummary } from "../../api";
import { ServiceTile } from "../../components/ServiceTile";
import { SidePanel } from "../../components/SidePanel";
import { ServiceMark } from "../chat-service";
import { MembersPanel } from "../MembersPanel";
import { PhotoServiceMark } from "../PhotoLibrary";
import { SecondaryOrganizersPanel } from "../SecondaryOrganizersPanel";
import { TripPhotoLibrary } from "../TripPhotoLibrary";
import { TripTelegramCard } from "../TripTelegram";
import { TripWhatsApp } from "../TripWhatsApp";
import { TripWebChat } from "../TripWebChat";
import { COMPANION_KEY, CompanionPanel, companionState, companionStatusPill } from "./CompanionPanel";
import { EditTripPanel } from "./EditTripPanel";
import { PEOPLE_KEY, PeoplePanel, peopleTileLine } from "./PeoplePanel";
import { dateRange, humanize, setupIsComplete, tripStage } from "./trip-stage";
import { publicAddress, TripAddress, useTripCover } from "./TripCover";

type PanelName = "telegram" | "whatsapp" | "photos" | "people" | "companion" | "edit";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * The organizer's trip page in its new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1), shown when the trip switch
 * `dashboard_v2` is on. The data, the routes and the panels' behaviour are today's: this page only re-houses them. A header with
 * the trip's title, place, dates and status; the setup steps, folded to one line once the trip is past `ready_private`; then one
 * tile per connection, each opening its own side panel.
 *
 * `setup` and `people` are handed in by ProductApp.tsx, where the setup steps and the invitation panel live and stay untouched.
 *
 * A session a Telegram link minted gets ONE banner at the top of the page (ProductApp.tsx, Protected) and tiles that say
 * "Locked" where the server would refuse the action; the six "sign in with your password" sentences are not repeated in panels.
 * A Telegram-minted session may still Unlink its own accounts today, so that tile stays open when it has something to unlink.
 *
 * A code that links a chat is asked for when its panel opens, not when the page loads: a panel's content mounts only while open.
 */
export function TripPageV2({ trip, scoped, setup, people }: { trip: TripSummary; scoped: boolean; setup: ReactNode; people: ReactNode }) {
  const [open, setOpen] = useState<PanelName | null>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const [showSteps, setShowSteps] = useState(false);
  const me = useQuery({ queryKey: ["me"], queryFn: getMe, retry: false });
  const stage = tripStage(trip);
  const done = setupIsComplete(trip);
  const organizerSide = trip.permissions.dashboard && ["owner", "organizer"].includes(trip.permissions.role);
  // S2: the hero and the address, for an organizer-side viewer only (the server answers nobody else), both off with the page.
  const cover = useTripCover(trip.id, organizerSide);
  const address = organizerSide ? publicAddress(trip.siteUrl) : null;
  const openPanel = (name: PanelName) => (from: HTMLElement) => { setOpener(from); setOpen(name); };

  // Telegram: same presence rule as today's card (an organizer, or anyone with a link to show).
  const links = trip.telegram?.links ?? [];
  const showTelegram = organizerSide || links.length > 0;

  // WhatsApp: present only when the server sent `trip.whatsapp` (deployment number, trip switch, organizer, full session).
  const whatsappOwner = Boolean(trip.whatsapp?.owner);
  const connections = useQuery({
    queryKey: ["whatsapp-connections", trip.id], queryFn: () => getWhatsAppConnections(trip.id), retry: false,
    enabled: Boolean(trip.whatsapp) && whatsappOwner && me.isSuccess && !scoped,
  });

  // Photos: an organizer sees the tile; a deployment without a photo library (503) and a read still pending show none, as the card does.
  const photoSetting = useQuery({
    queryKey: ["trip-photo-library", trip.id], queryFn: () => getTripPhotoLibrary(trip.id), retry: false,
    enabled: organizerSide && me.isSuccess && !scoped,
  });
  const photosHidden = !organizerSide || !me.isSuccess
    || (!scoped && (photoSetting.isPending || (photoSetting.error instanceof ApiError && photoSetting.error.code === "photo_library_not_configured")));

  // Companion (S5a): the name and how it behaves in the trip's Telegram groups. Asked only of an organizer-side viewer on a full
  // session. A 404 (the server says this viewer or this trip has no such tile) draws nothing; a read still pending draws nothing yet.
  const companion = useQuery({
    queryKey: COMPANION_KEY(trip.id), queryFn: () => getCompanion(trip.id), retry: false,
    enabled: organizerSide && me.isSuccess && !scoped,
  });
  const companionHidden = !organizerSide || !me.isSuccess
    || (!scoped && (companion.isPending || (companion.error instanceof ApiError && companion.error.code === "NOT_FOUND")));
  let companionTile: ReactNode = null;
  if (!companionHidden) {
    const mark = <Bot size={22} aria-hidden="true" />;
    if (scoped) companionTile = <ServiceTile mark={mark} name="Companion" line="Name and group replies" state="locked" />;
    else if (!companion.data) companionTile = <ServiceTile mark={mark} name="Companion" line="Could not load" state="attention" onOpen={openPanel("companion")} />;
    else {
      const named = companion.data.name ?? "Not named yet";
      // With a status the tile says whether the companion is working, with a pill whose word carries the state; a control plane that
      // predates it answers without one, and the tile keeps the name and group behaviour it had.
      // An unknown status says nothing useful, so the tile keeps the name and group behaviour (the panel still shows the rows).
      const pill = companion.data.status && companion.data.status.state !== "unknown" ? companionStatusPill(companion.data.status) : null;
      companionTile = pill && companion.data.status
        ? <ServiceTile mark={mark} name="Companion" line={companion.data.status.line} state={pill.state} label={pill.label} onOpen={openPanel("companion")} />
        : <ServiceTile mark={mark} name="Companion" line={`${named} · ${companionState(companion.data)}`} state="plain" onOpen={openPanel("companion")} />;
    }
  }

  const invites = (trip.invites ?? []).filter((invite) => invite.status === "unused").length;
  const peopleCount = trip.members?.length ?? 0;
  const showPeople = trip.permissions.invite;

  const telegramTile = scoped && links.length === 0
    ? <ServiceTile mark={<ServiceMark service="telegram" size={24} />} name="Telegram" line="Chat with the companion" state="locked" />
    : <ServiceTile
      mark={<ServiceMark service="telegram" size={24} />} name="Telegram" onOpen={openPanel("telegram")}
      line={links.length > 0 ? plural(links.length, "account linked", "accounts linked") : "Not linked"}
      state={links.length > 0 ? "on" : "connect"}
    />;

  let whatsappTile: ReactNode = null;
  if (trip.whatsapp) {
    const count = connections.data?.length ?? 0;
    whatsappTile = scoped
      ? <ServiceTile mark={<ServiceMark service="whatsapp" size={24} />} name="WhatsApp" line="Chat with the companion" state="locked" />
      : <ServiceTile
        mark={<ServiceMark service="whatsapp" size={24} />} name="WhatsApp" onOpen={openPanel("whatsapp")}
        line={!whatsappOwner ? "Link your WhatsApp" : connections.data === undefined ? "Checking…" : count > 0 ? plural(count, "chat linked", "chats linked") : "Not connected"}
        state={whatsappOwner && count > 0 ? "on" : whatsappOwner && connections.data === undefined ? "plain" : "connect"}
      />;
  }

  let photosTile: ReactNode = null;
  if (!photosHidden) {
    const setting = photoSetting.data;
    const service = setting?.library?.service ?? "immich";
    const mark = <PhotoServiceMark service={service} size={24} />;
    if (scoped) photosTile = <ServiceTile mark={mark} name="Photos" line="Copy photos to your library" state="locked" />;
    else if (!setting) photosTile = <ServiceTile mark={mark} name="Photos" line="Could not load" state="attention" onOpen={openPanel("photos")} />;
    // Not switched on for this trip: still a tile that opens, because today's card explains it (and says whose library it would be).
    else if (!setting.switchEnabled) photosTile = <ServiceTile mark={mark} name="Photos" line="Not available yet" state="plain" label="Off" onOpen={openPanel("photos")} />;
    else if (!setting.library) photosTile = <ServiceTile mark={mark} name="Photos" line="No photo library connected" state="attention" onOpen={openPanel("photos")} />;
    else photosTile = (
      <ServiceTile
        mark={mark} name={setting.library.service === "immich" ? "Immich" : "Google Photos"} onOpen={openPanel("photos")}
        line={setting.library.serverHost ?? "Photo library"} state={setting.syncEnabled ? "on" : "plain"} label={setting.syncEnabled ? undefined : "Off"}
      />
    );
  }

  // People (P3): who is on the trip, from the trip's own list; the tile says so only once the control plane has answered. A control plane
  // that predates the route (404), a failure or a session that may not read it (a Telegram-minted one) leaves today's line: accounts.
  const peopleRead = useQuery({
    queryKey: PEOPLE_KEY(trip.id), queryFn: () => getPeople(trip.id), retry: false,
    enabled: showPeople && organizerSide && me.isSuccess && !scoped,
  });
  const peopleLine = peopleRead.data
    ? [peopleTileLine(peopleRead.data), invites > 0 ? `${plural(invites, "invite", "invites")} not opened` : ""].filter(Boolean).join(" · ")
    : [peopleCount > 0 ? plural(peopleCount, "person", "people") : "", invites > 0 ? `${plural(invites, "invite", "invites")} not opened` : ""].filter(Boolean).join(" · ") || "Invite someone";

  const peopleTile = !showPeople ? null : scoped
    ? <ServiceTile mark={<Users size={22} aria-hidden="true" />} name="People" line="Invites and organizers" state="locked" />
    : <ServiceTile
      mark={<Users size={22} aria-hidden="true" />} name="People" onOpen={openPanel("people")} state="plain" line={peopleLine}
    />;

  const place = [trip.destination, dateRange(trip.startDate, trip.endDate), trip.tripType && trip.tripType !== "other" ? humanize(trip.tripType) : ""].filter(Boolean).join(" · ");

  return (
    <main className="dashboard-main v2-trip">
      <Link className="back-link" to="/trips">← My trips</Link>
      {/* The trip site's hero (S2) is the header's background under a dark scrim, at the site's own focal point; without one, or
          when anything about it fails, this is the plain band of S1. "Change photo" is the trip site's own hero setting, reached
          the way Open trip reaches it (no upload of its own until S4). */}
      <header className={`v2-trip-header${cover.image ? " has-cover" : ""}`}>
        {cover.image && (
          <>
            <img className="v2-trip-cover" src={cover.image.url} alt="" referrerPolicy="no-referrer" decoding="async" style={{ objectPosition: `${cover.image.focalX * 100}% ${cover.image.focalY * 100}%` }} onError={cover.drop} />
            <span className="v2-trip-scrim" aria-hidden="true" />
          </>
        )}
        <div className="v2-trip-header-main">
          <span className={`state-pill state-pill-${stage.kind}`}><span className="state-dot" aria-hidden="true" />{stage.label}</span>
          <h1>{trip.title}</h1>
          <p>{place}</p>
          {address && <TripAddress address={address} />}
        </div>
        {trip.runtimeReady && (
          <div className="v2-trip-actions">
            <Link className="button" to={`/trips/${trip.id}/app`}>Open trip <ArrowUpRight size={16} aria-hidden="true" /></Link>
            {organizerSide && <Link className="button button-quiet" to={`/trips/${trip.id}/app`}><ImagePlus size={16} aria-hidden="true" /> Change photo</Link>}
          </div>
        )}
        {organizerSide && !scoped && (
          <div className="v2-trip-actions">
            <button type="button" className="button button-quiet" onClick={(event) => openPanel("edit")(event.currentTarget)}><Pencil size={16} aria-hidden="true" /> Edit trip</button>
          </div>
        )}
      </header>

      {done
        ? (
          <section className="v2-setup-done" aria-label="Setup">
            <div className="v2-setup-done-line">
              <CheckCircle2 size={20} aria-hidden="true" />
              <strong>Setup complete</strong>
              <button type="button" className="text-button" aria-expanded={showSteps} onClick={() => setShowSteps((shown) => !shown)}>{showSteps ? "Hide steps" : "Show steps"}</button>
            </div>
            {showSteps && setup}
          </section>
        )
        : setup}

      <h2 className="v2-label">Chat with the companion</h2>
      <div className="v2-tiles">
        {showTelegram && telegramTile}
        {whatsappTile}
      </div>

      {companionTile && (
        <div className="v2-tiles v2-tiles-split">
          <div><h2 className="v2-label">Companion</h2>{companionTile}</div>
        </div>
      )}

      {(peopleTile || photosTile) && (
        <div className="v2-tiles v2-tiles-split">
          {peopleTile && <div><h2 className="v2-label">People</h2>{peopleTile}</div>}
          {photosTile && <div><h2 className="v2-label">Photos</h2>{photosTile}</div>}
        </div>
      )}

      {open === "edit" && <SidePanel title="Edit trip" returnFocusTo={opener} onClose={() => setOpen(null)}><EditTripPanel trip={trip} owner={trip.permissions.role === "owner"} datesLine={dateRange(trip.startDate, trip.endDate)} /></SidePanel>}
      {open === "telegram" && <SidePanel title="Telegram" returnFocusTo={opener} onClose={() => setOpen(null)}><TripTelegramCard trip={trip} /></SidePanel>}
      {open === "whatsapp" && <SidePanel title="WhatsApp" returnFocusTo={opener} onClose={() => setOpen(null)}><TripWhatsApp trip={trip} /></SidePanel>}
      {open === "photos" && <SidePanel title="Photos" returnFocusTo={opener} onClose={() => setOpen(null)}><TripPhotoLibrary trip={trip} /></SidePanel>}
      {open === "companion" && <SidePanel title="Companion" returnFocusTo={opener} onClose={() => setOpen(null)}><CompanionPanel tripId={trip.id} owner={trip.permissions.role === "owner"} /><TripWebChat trip={trip} /></SidePanel>}
      {open === "people" && (
        <SidePanel title="People" returnFocusTo={opener} onClose={() => setOpen(null)}>
          {organizerSide && !scoped && peopleRead.data && <PeoplePanel tripId={trip.id} owner={trip.permissions.role === "owner"} tripTitle={trip.title ?? "the trip"} />}
          {people}
          <MembersPanel trip={trip} />
          <SecondaryOrganizersPanel trip={trip} />
        </SidePanel>
      )}
    </main>
  );
}
