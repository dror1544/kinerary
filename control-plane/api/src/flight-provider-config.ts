import { ADAPTERS, secureBaseUrl, AVIATIONSTACK_DEFAULT_MONTHLY_CALLS, AVIATIONSTACK_DEFAULT_TRIP_CALLS, DEFAULT_MONTHLY_CALLS, DEFAULT_TRIP_CALLS, PROVIDER_IDS, type ProviderConfig, type ProviderId } from "./flight-provider.js";

/**
 * What the API process reads from its environment for the shared flight status service (docs/specs/sprint-9/x-flight-status-service.md, S-11).
 * One key per provider, one budget per provider. Values are read here and nowhere else; a number that is not a positive whole number is the default.
 *
 *   AERODATABOX_API_KEY, AERODATABOX_API_BASE_URL, AERODATABOX_AUTH_HEADER   (a RapidAPI key: base https://aerodatabox.p.rapidapi.com, header X-RapidAPI-Key)
 *   AERODATABOX_MONTHLY_CALLS, AERODATABOX_TRIP_CALLS                         (the older FLIGHT_PROVIDER_MONTHLY_CALLS / _TRIP_CALLS still mean these)
 *   AVIATIONSTACK_API_KEY, AVIATIONSTACK_API_BASE_URL, AVIATIONSTACK_MONTHLY_CALLS, AVIATIONSTACK_TRIP_CALLS
 *   FLIGHT_PROVIDER_ORDER   comma-separated provider ids, the first is the primary and the rest are fallbacks (default: aerodatabox,aviationstack)
 */

export interface ProviderSummary {
  id: ProviderId;
  /** A key is set for it. */
  configured: boolean;
  /** An adapter for it exists in this build (a provider with a key but no adapter is not started). */
  available: boolean;
  /** Its base URL is not https (loopback aside): it is not started, because the key would travel in clear text. */
  insecureBase: boolean;
  monthlyCalls: number;
  tripCalls: number;
}

export interface FlightProviderSettings {
  /** The providers that will be used, in the order they are tried. */
  providers: ProviderConfig[];
  /** Every provider's setup, in the order they are tried, for the owner dashboard. */
  summary: ProviderSummary[];
  order: ProviderId[];
  /** Names an order entry that is not a provider id, once, for the log. */
  unknownInOrder: number;
}

/** A budget is a positive whole number a database integer can hold; anything else (or larger) is the default. */
const MAX_BUDGET = 1_000_000;
const whole = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isInteger(n) && n > 0 && n <= MAX_BUDGET ? n : fallback;
};

export function flightProviderSettings(env: NodeJS.ProcessEnv): FlightProviderSettings {
  const wanted = (env.FLIGHT_PROVIDER_ORDER ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const named = wanted.filter((id): id is ProviderId => (PROVIDER_IDS as readonly string[]).includes(id));
  const order: ProviderId[] = [...new Set([...named, ...PROVIDER_IDS])];
  const keyOf: Record<ProviderId, string | undefined> = { aerodatabox: env.AERODATABOX_API_KEY, aviationstack: env.AVIATIONSTACK_API_KEY };
  const settingsOf = (id: ProviderId) => id === "aerodatabox"
    ? { monthlyCalls: whole(env.AERODATABOX_MONTHLY_CALLS ?? env.FLIGHT_PROVIDER_MONTHLY_CALLS, DEFAULT_MONTHLY_CALLS), tripCalls: whole(env.AERODATABOX_TRIP_CALLS ?? env.FLIGHT_PROVIDER_TRIP_CALLS, DEFAULT_TRIP_CALLS), baseUrl: env.AERODATABOX_API_BASE_URL || undefined, authHeader: env.AERODATABOX_AUTH_HEADER || undefined }
    : { monthlyCalls: whole(env.AVIATIONSTACK_MONTHLY_CALLS, AVIATIONSTACK_DEFAULT_MONTHLY_CALLS), tripCalls: whole(env.AVIATIONSTACK_TRIP_CALLS, AVIATIONSTACK_DEFAULT_TRIP_CALLS), baseUrl: env.AVIATIONSTACK_API_BASE_URL || undefined, authHeader: undefined };
  const providers: ProviderConfig[] = [];
  const summary: ProviderSummary[] = [];
  for (const id of order) {
    const s = settingsOf(id);
    const key = keyOf[id] ?? "";
    const adapter = ADAPTERS[id];
    const insecureBase = Boolean(adapter) && !secureBaseUrl((s.baseUrl || adapter!.defaultBaseUrl).replace(/\/$/, ""));
    summary.push({ id, configured: key !== "", available: Boolean(adapter), insecureBase, monthlyCalls: s.monthlyCalls, tripCalls: s.tripCalls });
    if (key && adapter && !insecureBase) providers.push({ adapter, apiKey: key, baseUrl: s.baseUrl, authHeader: s.authHeader, monthlyCalls: s.monthlyCalls, tripCalls: s.tripCalls });
  }
  return { providers, summary, order, unknownInOrder: wanted.length - named.length };
}
