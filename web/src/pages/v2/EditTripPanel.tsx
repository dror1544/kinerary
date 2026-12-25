import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, previewTripDates, updateTripDetails, type TripChange, type TripDatesSummary, type TripSummary } from "../../api";

/**
 * Edit trip (docs/specs/sprint-9/x-dashboard-user-pages.md, S4): the trip's name, destination, type and DATES. The server owns all of them
 * (the name also goes to the trip's site first, so a site that cannot take it changes nothing), so nothing here is optimistic: the page
 * shows what the server answered.
 *
 * Dates move the plan, so a change of dates is REVIEWED before it can be saved: the server is asked what would move (nothing is written),
 * and the panel says how many days move, what stays, which reservations no longer fit (they are flagged, never changed) and, for a trip that
 * has already started, what "today" becomes; a started trip is saved only after an explicit yes. The return date may be empty ("no return
 * date yet"). A trip with no site yet takes its dates alone, and the interview uses them (or says it already has dates of its own).
 */
const TYPES: ReadonlyArray<{ value: "family" | "couple" | "group" | "other"; label: string }> = [
  { value: "family", label: "Family" },
  { value: "couple", label: "Couple" },
  { value: "group", label: "Group" },
  { value: "other", label: "Other" },
];
const SENTENCE_CODES = [
  "INVALID_TRIP_NAME", "INVALID_TRIP_DESTINATION", "INVALID_TRIP_TYPE", "INVALID_TRIP_DATES", "SITE_UNREACHABLE", "SITE_UNAVAILABLE", "SITE_NOT_READY", "SITE_NOT_UPDATED",
  "INTERVIEW_HOLDS_DATES", "RUNNING_NEEDS_CONFIRM", "SAVE_FAILED",
];

function sentenceFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (SENTENCE_CODES.includes(error.code) && error.message) return error.message;
    if (error.code === "ACCOUNT_SIGN_IN_REQUIRED") return "Sign in with your password to do this.";
    if (error.code === "RATE_LIMITED") return "Too many changes. Please wait a minute and try again.";
    if (error.code === "NOT_FOUND") return "This trip is no longer available.";
  }
  return "We could not save this. Please try again.";
}

const day = (value: string | null | undefined) => (value ? value.slice(0, 10) : "");
function formatDay(value: string | null | undefined): string {
  const iso = day(value);
  const date = iso ? new Date(`${iso}T00:00:00Z`) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const WHY: Record<"outside_trip_dates" | "plan_item_moved", string> = {
  outside_trip_dates: "its own dates fall outside the new trip dates",
  plan_item_moved: "the plan day linked to it moved to a day outside its own dates",
};

function DatesReview({ summary, draft, interview, tripId, sure, onSure }: {
  summary: TripDatesSummary | null; draft: boolean; interview?: string; tripId: string; sure: boolean; onSure: (value: boolean) => void;
}) {
  if (draft || !summary) {
    return (
      <div className="notice" role="status" data-testid="dates-review">
        <p>{interview === "seeded" ? "Your interview will use these dates." : "The interview will start with these dates."} Nothing you already told it is changed.</p>
      </div>
    );
  }
  const { offsetDays, running, today } = summary;
  const direction = offsetDays > 0 ? "later" : "earlier";
  return (
    <div className="notice" role="status" data-testid="dates-review">
      {running && (
        <p><strong>This trip has already started.</strong> Today is {formatDay(today)}. Days before today stay as they are.
          {offsetDays !== 0 && today ? ` Today will show the plan that is now on ${formatDay(addDays(today, -offsetDays))}.` : ""}</p>
      )}
      <p>
        {offsetDays === 0 ? "The days of the plan stay where they are." : `The plan moves ${plural(Math.abs(offsetDays), "day")} ${direction}: ${plural(summary.daysMoved, "plan day")} and ${plural(summary.itemsMoved, "item")}.`}
        {" "}No reservation's own dates or times change.
      </p>
      {summary.itemsUnscheduled > 0 && <p>{plural(summary.itemsUnscheduled, "plan item")} no longer {summary.itemsUnscheduled === 1 ? "fits" : "fit"} a day. {summary.itemsUnscheduled === 1 ? "It is" : "They are"} kept under “Not on a day yet”, not deleted.</p>}
      {summary.headlinesRemoved > 0 && <p>{plural(summary.headlinesRemoved, "day title")} of removed days will be removed with the day.</p>}
      {summary.newEmptyDays > 0 && <p>{plural(summary.newEmptyDays, "new day")} {summary.newEmptyDays === 1 ? "is" : "are"} added, with no plan yet.</p>}
      {summary.flagged.length > 0 && (
        <div>
          <p><strong>{plural(summary.flagged.length, "reservation")} no longer {summary.flagged.length === 1 ? "fits" : "fit"} the new dates.</strong> {summary.flagged.length === 1 ? "It is" : "They are"} marked on the trip site and in your companion's briefing until you change or confirm {summary.flagged.length === 1 ? "it" : "them"}. Nothing is changed in {summary.flagged.length === 1 ? "it" : "them"}.</p>
          <ul aria-label={`Reservations that no longer fit, trip ${tripId}`}>
            {summary.flagged.map((entry) => (
              <li key={entry.bookingId}>{entry.name}{entry.from ? ` (${formatDay(entry.from)}${entry.to && entry.to !== entry.from ? ` – ${formatDay(entry.to)}` : ""})` : ""}: {WHY[entry.reason]}.</li>
            ))}
          </ul>
        </div>
      )}
      {running && (
        <label className="v2-check">
          <input type="checkbox" checked={sure} onChange={(event) => onSure(event.target.checked)} /> I'm sure: move the dates of a trip that has already started.
        </label>
      )}
    </div>
  );
}

export function EditTripPanel({ trip, owner, datesLine }: { trip: TripSummary; owner: boolean; datesLine: string }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(trip.title);
  const [destination, setDestination] = useState(trip.destination ?? "");
  const [type, setType] = useState<string>(trip.tripType ?? "other");
  const [startDate, setStartDate] = useState(day(trip.startDate));
  const [endDate, setEndDate] = useState(day(trip.endDate));
  const [heldDates, setHeldDates] = useState<{ start: string; end: string }>({ start: day(trip.startDate), end: day(trip.endDate) });
  const [saved, setSaved] = useState(false);
  const [review, setReview] = useState<{ key: string; summary: TripDatesSummary | null; draft: boolean; interview?: string } | null>(null);
  const [sure, setSure] = useState(false);
  const site = trip.runtimeReady;
  const datesKey = `${startDate}|${endDate}`;
  const datesChanged = startDate !== heldDates.start || endDate !== heldDates.end;
  const reviewed = review !== null && review.key === datesKey;

  const save = useMutation({
    mutationFn: (change: TripChange) => updateTripDetails(trip.id, change),
    onSuccess: async (next) => {
      setName(next.title ?? name);
      setDestination(next.destination ?? "");
      setType(next.tripType);
      setStartDate(day(next.startDate));
      setEndDate(day(next.endDate));
      setHeldDates({ start: day(next.startDate), end: day(next.endDate) });
      setReview(null);
      setSure(false);
      setSaved(true);
      await queryClient.invalidateQueries({ queryKey: ["trips"] });
    },
    onError: () => setSaved(false),
  });
  const preview = useMutation({
    mutationFn: (dates: { startDate: string; endDate: string | null }) => previewTripDates(trip.id, dates),
    onSuccess: (answer) => { setReview({ key: datesKey, summary: answer.dates ?? null, draft: Boolean(answer.draft), ...(answer.interview ? { interview: answer.interview } : {}) }); setSure(false); },
  });

  const changes: TripChange = {};
  if (site) {
    if (name.trim() !== trip.title) changes.name = name.trim();
    if (destination.trim() !== (trip.destination ?? "")) changes.destination = destination.trim();
    if (type !== (trip.tripType ?? "other")) changes.type = type;
  }
  if (datesChanged) {
    if (startDate !== heldDates.start) changes.startDate = startDate;
    if (endDate !== heldDates.end) changes.endDate = endDate === "" ? null : endDate;
    if (review?.summary?.running && sure) changes.confirmRunning = true;
  }
  const detailsChanged = Object.keys(changes).some((key) => key !== "confirmRunning" && key !== "startDate" && key !== "endDate");
  const changed = detailsChanged || datesChanged;
  const startMissing = datesChanged && startDate === "";
  const endBeforeStart = datesChanged && endDate !== "" && startDate !== "" && endDate < startDate;
  const needsSure = datesChanged && Boolean(review?.summary?.running) && !sure;
  const canSave = changed && !save.isPending && !startMissing && !endBeforeStart && (!datesChanged || (reviewed && !needsSure));
  const touch = () => { setSaved(false); save.reset(); };
  const editDates = (apply: () => void) => { apply(); touch(); preview.reset(); setReview(null); setSure(false); };
  const submit = (event: FormEvent) => { event.preventDefault(); if (canSave) { setSaved(false); save.mutate(changes); } };
  const readOnly = !owner;
  const reviewDates = () => { if (!startMissing && !endBeforeStart && !preview.isPending) preview.mutate({ startDate, endDate: endDate === "" ? null : endDate }); };

  return (
    <form className="v2-edit-trip" onSubmit={submit}>
      <div className="v2-companion-field">
        <label htmlFor={`trip-name-${trip.id}`}><strong>Name</strong></label>
        <input id={`trip-name-${trip.id}`} type="text" value={name} maxLength={80} autoComplete="off" disabled={save.isPending} readOnly={readOnly || !site}
          onChange={(event) => { setName(event.target.value); touch(); }} />
        <p className="subtle">Shown to everyone on the trip site and used by the companion.</p>
      </div>
      <div className="v2-companion-field">
        <label htmlFor={`trip-destination-${trip.id}`}><strong>Destination</strong></label>
        <input id={`trip-destination-${trip.id}`} type="text" value={destination} maxLength={120} autoComplete="off" disabled={save.isPending} readOnly={readOnly || !site}
          onChange={(event) => { setDestination(event.target.value); touch(); }} />
      </div>
      <div className="v2-companion-level" role="group" aria-label="Trip type">
        <strong>Type</strong>
        <div className="v2-segmented">
          {TYPES.map((entry) => (
            <button key={entry.value} type="button" className="v2-segment" aria-pressed={type === entry.value} disabled={save.isPending || readOnly || !site}
              onClick={() => { setType(entry.value); touch(); }}>
              {entry.label}
            </button>
          ))}
        </div>
      </div>
      {!site && !readOnly && <p className="subtle">The name, destination and type can be changed once the trip's site is ready. The dates can be changed now.</p>}
      <div className="v2-companion-field">
        <label htmlFor={`trip-start-${trip.id}`}><strong>Departure date</strong></label>
        <input id={`trip-start-${trip.id}`} type="date" value={startDate} disabled={save.isPending} readOnly={readOnly}
          onChange={(event) => editDates(() => setStartDate(event.target.value))} />
      </div>
      <div className="v2-companion-field">
        <label htmlFor={`trip-end-${trip.id}`}><strong>Return date</strong> <span className="subtle">(optional)</span></label>
        <input id={`trip-end-${trip.id}`} type="date" value={endDate} min={startDate || undefined} disabled={save.isPending} readOnly={readOnly}
          onChange={(event) => editDates(() => setEndDate(event.target.value))} />
        {endDate === "" && <p className="subtle">No return date yet.</p>}
        {!readOnly && endDate !== "" && (
          <button type="button" className="button button-quiet" disabled={save.isPending} onClick={() => editDates(() => setEndDate(""))}>Clear the return date</button>
        )}
      </div>
      {readOnly && <p className="subtle">{datesLine || "No dates yet"}</p>}
      {startMissing && <div className="notice" role="alert">The departure date cannot be left empty.</div>}
      {endBeforeStart && <div className="notice" role="alert">The return date is before the departure date.</div>}
      {!readOnly && datesChanged && !startMissing && !endBeforeStart && !reviewed && (
        <div className="v2-companion-field">
          <p className="subtle">Changing the dates moves the plan and checks your reservations. Review what would change first; nothing is saved yet.</p>
          <button type="button" className="button" disabled={preview.isPending || save.isPending} onClick={reviewDates}>{preview.isPending ? "Checking…" : "Review the date change"}</button>
        </div>
      )}
      {!readOnly && reviewed && review && datesChanged && (
        <DatesReview summary={review.summary} draft={review.draft} {...(review.interview ? { interview: review.interview } : {})} tripId={trip.id} sure={sure} onSure={setSure} />
      )}
      {preview.isError && datesChanged && <div className="notice" role="alert">{sentenceFor(preview.error)}</div>}
      {!readOnly && <button type="submit" className="button" disabled={!canSave}>{save.isPending ? "Saving…" : "Save changes"}</button>}
      {readOnly && <p className="notice" role="status">Only the trip's owner can change this.</p>}
      {saved && <p className="notice" role="status">Saved.</p>}
      {save.isError && <div className="notice" role="alert">{sentenceFor(save.error)}</div>}
    </form>
  );
}
