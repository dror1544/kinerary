import { useQuery } from "@tanstack/react-query";
import { ownerApi, type OwnerFlightProvider, type OwnerFlightService } from "./owner-api";

// The shared flight status service as the owner sees it (the owner dashboard, "Flights"): is it running, and for each provider: is there a key,
// does the provider accept it, how much of ITS month is spent, and each trip's use against its share. Counts and states only: the server sends
// no key, no flight number and no passenger, and this page has nowhere to show one.
const stamp = (value: string | null) => (value ? new Date(value).toLocaleString() : "never");

const NAME: Record<string, string> = { aerodatabox: "AeroDataBox", aviationstack: "Aviationstack" };
const REASON: Record<string, string> = {
  no_key: "No flight provider key is set in the API's environment.",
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
  return (
    <>
      <p>{running ? "The flight service is running." : `The flight service is not running. ${data.feed.reason ? REASON[data.feed.reason] ?? "" : ""}`}</p>
      <p>Providers are tried in this order: {data.order.map((id) => NAME[id] ?? id).join(", then ")}. The next one is used only when the one before could not answer.</p>
      {data.providers.map((provider) => <ProviderBlock key={provider.id} provider={provider} month={data.month} />)}
    </>
  );
}

function ProviderBlock({ provider, month }: { provider: OwnerFlightProvider; month: string }) {
  const name = NAME[provider.id] ?? provider.id;
  const lastFailure = failureWords(provider.lastFailureCode);
  const used = provider.setup === "ready";
  return (
    <section aria-label={name}>
      <h2>{name}</h2>
      {provider.spent ? <div className="notice" role="alert">{name}: this month's {provider.cap} lookups are used up. It answers nothing until {month} turns over.</div> : null}
      {!provider.spent && provider.nearlySpent ? <div className="notice" role="status">{name}: {provider.remaining} of this month's {provider.cap} lookups are left.</div> : null}
      {provider.key === "refused" ? <div className="notice" role="alert">{name} refused the key{lastFailure ? `: ${lastFailure}` : ""}. Lookups through it are paused until it is fixed.</div> : null}
      <table aria-label={`${name} service`}>
        <tbody>
          <tr><th scope="row">Setup</th><td>{provider.setup === "ready" ? "Key set" : provider.setup === "no_adapter" ? "A key is set, but this version cannot use it yet" : provider.setup === "insecure_url" ? "A key is set, but its address is not https, so it is not used" : "No key set"}</td></tr>
          {used ? (
            <>
              <tr><th scope="row">Provider key</th><td>{provider.key === "accepted" ? "Accepted" : provider.key === "refused" ? "Refused" : "Not used yet"}</td></tr>
              <tr><th scope="row">Last successful lookup</th><td>{stamp(provider.lastSuccessAt)}</td></tr>
              <tr><th scope="row">Last refused key</th><td>{stamp(provider.lastKeyRefusedAt)}</td></tr>
              <tr><th scope="row">Last failure</th><td>{provider.lastFailureAt ? `${stamp(provider.lastFailureAt)}${lastFailure ? `, ${lastFailure}` : ""}` : "none"}</td></tr>
              <tr><th scope="row">Calls in {month}</th><td>{provider.used} of {provider.cap} ({provider.remaining} left)</td></tr>
            </>
          ) : null}
        </tbody>
      </table>
      {used ? (
        provider.trips.length === 0 ? <p>No lookups through {name} this month.</p> : (
          <table aria-label={`${name} calls per trip`}>
            <thead><tr><th>Trip</th><th className="num">Calls</th><th>Share</th></tr></thead>
            <tbody>
              {provider.trips.map((trip) => (
                <tr key={trip.slug}><td>{trip.slug}</td><td className="num">{trip.calls}</td><td>{trip.spent ? `all ${trip.cap} used` : `of ${trip.cap}`}</td></tr>
              ))}
            </tbody>
          </table>
        )
      ) : null}
    </section>
  );
}
