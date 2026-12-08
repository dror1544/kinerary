import { useQuery } from "@tanstack/react-query";
import { ownerApi, type OwnerFlightService } from "./owner-api";

// The shared flight status service as the owner sees it (the owner dashboard, "Flights"): is it running, does the provider accept the key,
// how much of the month's calls are spent, and each trip's use against its share. Counts and states only: the server sends no key, no
// flight number and no passenger, and this page has nowhere to show one.
const stamp = (value: string | null) => (value ? new Date(value).toLocaleString() : "never");

const REASON: Record<string, string> = {
  no_key: "AERODATABOX_API_KEY is not set in the API's environment.",
  no_notifications: "The API has no notification bot configured, and the flight service starts beside it.",
  no_web_profile: "The API has no web profile with a runtime exchange key, so it cannot reach any trip site.",
};
const FAILURE: Record<string, string> = {
  PROVIDER_HTTP_401: "the provider refused the key (401)",
  PROVIDER_HTTP_403: "the provider refused the key (403): the account may not be subscribed to the API",
  PROVIDER_UNREACHABLE: "the provider could not be reached",
  PROVIDER_BODY_INVALID: "the provider answered with something that is not a flight list",
};
const failureWords = (code: string | null) => (code ? FAILURE[code] ?? (code.startsWith("PROVIDER_HTTP_") ? `the provider answered ${code.slice("PROVIDER_HTTP_".length)}` : code) : null);

export default function FlightServicePage() {
  const q = useQuery({ queryKey: ["owner-flight-service"], queryFn: ownerApi.flightService, refetchInterval: 60_000 });
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Shared service</p><h1>Flights</h1></div></div>
      {q.isPending ? <p role="status">Loading the flight service…</p> : null}
      {q.isError ? <div className="notice" role="alert">Could not load the flight service.</div> : null}
      {q.data ? <Panel data={q.data} /> : null}
    </>
  );
}

function Panel({ data }: { data: OwnerFlightService }) {
  const running = data.feed.state === "running";
  const lastFailure = failureWords(data.lastFailureCode);
  return (
    <>
      {data.spent ? <div className="notice" role="alert">This month's {data.cap} flight lookups are used up. No trip gets flight updates until {data.month} turns over.</div> : null}
      {!data.spent && data.nearlySpent ? <div className="notice" role="status">{data.remaining} of this month's {data.cap} lookups are left.</div> : null}
      {data.key === "refused" ? <div className="notice" role="alert">The provider refused the key{lastFailure ? `: ${lastFailure}` : ""}. Lookups are paused until it is fixed.</div> : null}
      <table aria-label="Flight service">
        <tbody>
          <tr><th scope="row">Service</th><td>{running ? "Running" : `Not running. ${data.feed.reason ? REASON[data.feed.reason] ?? "" : ""}`}</td></tr>
          <tr><th scope="row">Provider key</th><td>{data.key === "accepted" ? "Accepted" : data.key === "refused" ? "Refused" : "Not used yet"}</td></tr>
          <tr><th scope="row">Last successful lookup</th><td>{stamp(data.lastSuccessAt)}</td></tr>
          <tr><th scope="row">Last refused key</th><td>{stamp(data.lastKeyRefusedAt)}</td></tr>
          <tr><th scope="row">Last failure</th><td>{data.lastFailureAt ? `${stamp(data.lastFailureAt)}${lastFailure ? `, ${lastFailure}` : ""}` : "none"}</td></tr>
          <tr><th scope="row">Calls in {data.month}</th><td>{data.used} of {data.cap} ({data.remaining} left)</td></tr>
        </tbody>
      </table>
      <h2>Calls per trip</h2>
      {data.trips.length === 0 ? <p>No lookups this month.</p> : (
        <table aria-label="Calls per trip">
          <thead><tr><th>Trip</th><th>Calls</th><th>Share</th></tr></thead>
          <tbody>
            {data.trips.map((trip) => (
              <tr key={trip.slug}><td>{trip.slug}</td><td>{trip.calls}</td><td>{trip.spent ? `all ${trip.cap} used` : `of ${trip.cap}`}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
