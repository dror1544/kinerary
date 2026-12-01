import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ApiError, getMe, getTripPhotoLibrary, setTripPhotoLibrary, type TripPhotoLibrary as TripPhotoSetting, type TripSummary } from "../api";
import { useInPanel } from "../components/SidePanel";
import { PhotoServiceMark } from "./PhotoLibrary";

const NOT_CONFIGURED = "photo_library_not_configured";
const notConfigured = (error: unknown) => error instanceof ApiError && error.code === NOT_CONFIGURED;

/** One plain sentence per answer. The server's own `message` is never shown: a code that is not here gets the general sentence. */
function sentenceFor(error: unknown, doing: "load" | "save"): string {
  const code = error instanceof ApiError ? error.code : "";
  switch (code) {
    case "NOT_ORGANIZER": return "Only the trip's organizers can change this.";
    case "NOT_FOUND": return "This trip is no longer available.";
    case "ACCOUNT_SIGN_IN_REQUIRED": return "Sign in with your password to do this.";
    case "RATE_LIMITED": return "Too many requests. Please wait a minute and try again.";
    default: return doing === "load" ? "We could not load this setting. Please retry." : "We could not save this. Please try again.";
  }
}

const serviceName = (service: "immich" | "google_photos") => service === "immich" ? "Immich" : "Google Photos";

/**
 * "Photo library" on a trip's page (#699, docs/specs/sprint-9/699-user-photo-library.md, "On a trip", AC-9, AC-10): one switch,
 * whether this trip's photos are copied to a photo library, and which library that is. The library is always the trip OWNER's
 * default connection, whoever is looking (the server decides; nothing here picks one), so an organizer who is not the owner can
 * turn copying off or on and is told whose library it is. No key or credential is ever asked for or shown here.
 *
 * Only an organizer who sees the trip's other settings is asked anything. A deployment with no photo library set up (503
 * `photo_library_not_configured`, from the read or a save) shows nothing at all, and nothing is drawn until the read has
 * answered, so such a deployment never shows the heading for a moment either. The switch shows what the server last said:
 * it is disabled while a save is in flight and moves only on the server's answer.
 */
export function TripPhotoLibrary({ trip }: { trip: TripSummary }) {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: getMe, retry: false });
  const scoped = me.data?.scope === "telegram";
  const organizer = trip.permissions.dashboard && (trip.permissions.role === "owner" || trip.permissions.role === "organizer");
  const owner = trip.permissions.role === "owner";
  const key = ["trip-photo-library", trip.id];
  const setting = useQuery({ queryKey: key, queryFn: () => getTripPhotoLibrary(trip.id), retry: false, enabled: organizer && me.isSuccess && !scoped });
  const [lostConfig, setLostConfig] = useState(false);
  const inPanel = useInPanel();
  const save = useMutation({
    mutationFn: (syncEnabled: boolean) => setTripPhotoLibrary(trip.id, syncEnabled),
    onSuccess: (next) => queryClient.setQueryData(key, next),
    onError: (error) => { if (notConfigured(error)) setLostConfig(true); },
  });
  if (!organizer || !me.isSuccess) return null;
  const headingId = `photo-library-${trip.id}`;
  if (scoped) {
    return (
      <section className="workflow-card trip-photo-card" id="photo-library" aria-labelledby={headingId}>
        <h2 id={headingId}>Photo library</h2>
        {!inPanel && <p>Signed in with Telegram: to change this trip's photo library setting, sign in with your password.</p>}
      </section>
    );
  }
  if (lostConfig || notConfigured(setting.error) || setting.isPending) return null;
  const data: TripPhotoSetting | undefined = setting.data;
  const label = owner ? "Copy this trip's photos to my photo library" : "Copy this trip's photos to the owner's photo library";
  return (
    <section className="workflow-card trip-photo-card" id="photo-library" aria-labelledby={headingId}>
      <h2 id={headingId}>Photo library</h2>
      {/* A load that failed by itself is a status, not an alert: the alert is kept for an answer to something the person did (as PhotoLibrary.tsx). */}
      {setting.isError && <div className="notice" role="status">{sentenceFor(setting.error, "load")}</div>}
      {data && (
        <>
          <div className="trip-photo-switch">
            <label>
              <input
                type="checkbox" role="switch" checked={data.syncEnabled && data.switchEnabled} disabled={save.isPending || !data.switchEnabled}
                aria-describedby={`photo-library-note-${trip.id}`}
                onChange={() => { save.reset(); save.mutate(!data.syncEnabled); }}
              />
              <span>{label}</span>
            </label>
            <strong className={`status-chip trip-photo-state${data.syncEnabled ? " trip-photo-state-on" : ""}`} role="status">{save.isPending ? "Saving…" : !data.switchEnabled ? "Not available yet" : data.syncEnabled ? "On" : "Off"}</strong>
          </div>
          {!data.switchEnabled && (
            <p className="notice" role="status">
              Copying photos to a photo library is not turned on for this trip yet. Its photos stay on the trip site, and nothing is copied until it is.
            </p>
          )}
          {data.library
            ? (
              <p className={`trip-photo-library photo-service-${data.library.service}`}>
                <PhotoServiceMark service={data.library.service} size={20} />
                <strong>{serviceName(data.library.service)}</strong>
                {data.library.serverHost && <bdi dir="ltr" className="photo-address">{data.library.serverHost}</bdi>}
              </p>
            )
            : (
              <p>
                This trip has no working photo library, so its photos stay on the trip site only.{" "}
                {owner ? <>Connect one, or reconnect it, under Photo library on <Link to="/trips">My trips</Link>.</> : <>The trip owner connects a library on My trips.</>}
              </p>
            )}
          {data.library && data.switchEnabled && (() => {
            // Who receives the copies (#699 L5, amended 2026-12-01): said here, to the organizer, before and after switching on; the bot tells the group nothing.
            // The owner's name is the server's `ownerName` (the owner's display name, as the trip's member list shows it); the owner themself is told "your".
            const whose = owner ? "your" : data.library.ownerName ? `${data.library.ownerName}'s` : "the trip owner's";
            const where = data.library.service === "immich" ? "in albums named after this trip, one for each stop" : "in an album named after this trip";
            return (
              <p className="trip-photo-notice">
                {data.syncEnabled ? "Photos added to this trip are copied to " : "If you switch this on, photos added to this trip will be copied to "}
                {whose} {serviceName(data.library.service)} library, {where}.
                {" "}An organizer can switch this off at any time. Only {whose} library receives copies.
              </p>
            );
          })()}
          <p id={`photo-library-note-${trip.id}`} className="subtle">
            Only photos saved from the moment it is on are copied; earlier photos are not. Kinerary never deletes anything in the library.
            {data.library && !owner && " This library is the trip owner's, not yours: you can switch copying off or on for this trip, nothing more."}
          </p>
        </>
      )}
      {save.isError && !notConfigured(save.error) && <div className="notice" role="alert">{sentenceFor(save.error, "save")}</div>}
    </section>
  );
}
