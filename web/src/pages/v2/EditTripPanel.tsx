import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, updateTripDetails, type TripSummary } from "../../api";

/**
 * Edit trip (docs/specs/sprint-9/x-dashboard-user-pages.md, S4, first slice): the trip's name, destination and type. The server owns all
 * three (the name also goes to the trip's site first, so a site that cannot take it changes nothing), so nothing here is optimistic: the
 * page shows what the server answered. Dates are shown, not editable: changing them moves the plan and flags reservations, which is the
 * next slice, and saying so here is better than a field that does nothing.
 */
const TYPES: ReadonlyArray<{ value: "family" | "couple" | "group" | "other"; label: string }> = [
  { value: "family", label: "Family" },
  { value: "couple", label: "Couple" },
  { value: "group", label: "Group" },
  { value: "other", label: "Other" },
];

function sentenceFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (["INVALID_TRIP_NAME", "INVALID_TRIP_DESTINATION", "INVALID_TRIP_TYPE", "SITE_UNREACHABLE", "SITE_UNAVAILABLE", "SITE_NOT_READY", "SAVE_FAILED"].includes(error.code) && error.message) return error.message;
    if (error.code === "ACCOUNT_SIGN_IN_REQUIRED") return "Sign in with your password to do this.";
    if (error.code === "RATE_LIMITED") return "Too many changes. Please wait a minute and try again.";
    if (error.code === "NOT_FOUND") return "This trip is no longer available.";
  }
  return "We could not save this. Please try again.";
}

export function EditTripPanel({ trip, owner, datesLine }: { trip: TripSummary; owner: boolean; datesLine: string }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(trip.title);
  const [destination, setDestination] = useState(trip.destination ?? "");
  const [type, setType] = useState<string>(trip.tripType ?? "other");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: (change: { name?: string; destination?: string; type?: string }) => updateTripDetails(trip.id, change),
    onSuccess: async (next) => {
      setName(next.title ?? name);
      setDestination(next.destination ?? "");
      setType(next.tripType);
      setSaved(true);
      await queryClient.invalidateQueries({ queryKey: ["trips"] });
    },
    onError: () => setSaved(false),
  });
  const changes: { name?: string; destination?: string; type?: string } = {};
  if (name.trim() !== trip.title) changes.name = name.trim();
  if (destination.trim() !== (trip.destination ?? "")) changes.destination = destination.trim();
  if (type !== (trip.tripType ?? "other")) changes.type = type;
  const changed = Object.keys(changes).length > 0;
  const submit = (event: FormEvent) => { event.preventDefault(); if (changed && !save.isPending) { setSaved(false); save.mutate(changes); } };
  const readOnly = !owner;

  return (
    <form className="v2-edit-trip" onSubmit={submit}>
      <div className="v2-companion-field">
        <label htmlFor={`trip-name-${trip.id}`}><strong>Name</strong></label>
        <input id={`trip-name-${trip.id}`} type="text" value={name} maxLength={80} autoComplete="off" disabled={save.isPending} readOnly={readOnly}
          onChange={(event) => { setName(event.target.value); setSaved(false); save.reset(); }} />
        <p className="subtle">Shown to everyone on the trip site and used by the companion.</p>
      </div>
      <div className="v2-companion-field">
        <label htmlFor={`trip-destination-${trip.id}`}><strong>Destination</strong></label>
        <input id={`trip-destination-${trip.id}`} type="text" value={destination} maxLength={120} autoComplete="off" disabled={save.isPending} readOnly={readOnly}
          onChange={(event) => { setDestination(event.target.value); setSaved(false); save.reset(); }} />
      </div>
      <div className="v2-companion-level" role="group" aria-label="Trip type">
        <strong>Type</strong>
        <div className="v2-segmented">
          {TYPES.map((entry) => (
            <button key={entry.value} type="button" className="v2-segment" aria-pressed={type === entry.value} disabled={save.isPending || readOnly}
              onClick={() => { setType(entry.value); setSaved(false); save.reset(); }}>
              {entry.label}
            </button>
          ))}
        </div>
      </div>
      <div className="v2-companion-field">
        <strong>Dates</strong>
        <p>{datesLine || "No dates yet"}</p>
        <p className="subtle">Changing the dates moves the plan and checks your reservations. It is coming next, so it is not editable here yet.</p>
      </div>
      {!readOnly && <button type="submit" className="button" disabled={!changed || save.isPending}>{save.isPending ? "Saving…" : "Save changes"}</button>}
      {readOnly && <p className="notice" role="status">Only the trip's owner can change this.</p>}
      {saved && <p className="notice" role="status">Saved.</p>}
      {save.isError && <div className="notice" role="alert">{sentenceFor(save.error)}</div>}
    </form>
  );
}
