// The strategy pages' client (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Owner API"). It calls `/v1/owner/strategy/*` and nothing else,
// through owner-api.ts's `call`, so it carries the owner's own session cookie and CSRF header and exists only on the owner host.
//
// Nothing here carries a credential: a chain is a runner and a model name, a limit is a number of tokens or dollars.
import { call, OwnerApiError } from "./owner-api";
import { describeChainReason, type ChainEntry } from "./models-api";

export type LimitService = "all" | "relay.interpret" | "relay.extract" | "relay.vision" | "relay.judge" | "companion";
export type LimitSubject = "user" | "trip";
export type LimitUnit = "tokens" | "cost";
export type LimitPeriod = "day" | "month";
export type LimitAction = "stop" | "switch" | "unenforced";

/** One limit as the server stores and serves it. `amount: null` is an account switching its profile's limit off. */
export interface Limit {
  service: LimitService;
  subject: LimitSubject;
  unit: LimitUnit;
  period: LimitPeriod;
  amount: number | null;
  atLimit: "stop" | "switch";
  /** For `switch`: the chain calls are served by from `amount` on, first entry first. */
  switchChain?: ChainEntry[];
  /** For `switch`: where calls stop. Absent: calls never stop on the cheaper chain. */
  stopAmount?: number;
}

export type Enforcement =
  | { state: "on" }
  | { state: "off"; reason: "switch_off" | "no_report" }
  | { state: "not_enforced"; reason: string };

export interface Profile {
  id: string;
  name: string;
  isDefault: boolean;
  /** What a call with tokens and no known cost counts as, in US dollars per million tokens. Null: such calls are left out of a cost limit. */
  unpricedUsdPerMillion: number | null;
  chains: Record<string, ChainEntry[]>;
  limits: Limit[];
  assignedAccounts: number;
  changedAt: string | null;
}
/** What is sent to create or replace a profile: all five keys, always. */
export interface ProfileInput {
  name: string;
  isDefault: boolean;
  unpricedUsdPerMillion: number | null;
  chains: Record<string, ChainEntry[]>;
  limits: Limit[];
}

export interface StrategyFunction { task: string; label: string; description: string; service: string | null; allowedRunners: string[]; maxChain: number }
export interface StrategyRunner { id: string; label: string; suggestions: string[] }
/** What the editor needs besides the data: the closed lists, the caps, the functionalities a chain can be set for, and the runners. */
export interface StrategyCatalogue {
  caps: { maxProfiles: number; maxLimits: number };
  services: LimitService[];
  subjects: LimitSubject[];
  units: LimitUnit[];
  periods: LimitPeriod[];
  maxUnpricedUsdPerMillion: number;
  functions: StrategyFunction[];
  runners: StrategyRunner[];
  recommended: ChainEntry[];
}

export interface LimitEventRow {
  id: string;
  periodStart: string;
  subject: LimitSubject;
  service: string;
  unit: LimitUnit;
  period: LimitPeriod;
  action: LimitAction;
  amount: number;
  used: number;
  estimated: boolean;
  callsRefused: number;
  userId: string | null;
  userLabel: string | null;
  tripId: string | null;
  tripLabel: string | null;
  profileId: string | null;
  profileName: string | null;
  firstAt: string | null;
  lastAt: string | null;
  /** When the person was told, or null when they were not. */
  toldAt: string | null;
}

/** A limit in force, with where it comes from and this period's use. `used` is null when the ledger could not be read. */
export interface LimitInForce extends Limit {
  source: "account" | "profile";
  profileId: string | null;
  ceilingUsdPerMillion: number | null;
  used: number | null;
  estimated: boolean;
  leftOutCalls: number;
}

export interface ProfileBrief { id: string; name: string; isDefault: boolean }

export interface ProfilesView extends StrategyCatalogue {
  enforcement: Enforcement;
  profiles: Profile[];
  events: LimitEventRow[];
}

export interface AccountStrategyView extends StrategyCatalogue {
  id: string;
  label: string;
  now: string;
  periodStart: { day: string; month: string };
  enforcement: Enforcement;
  /** The profile in force and where it comes from: the one assigned, the default profile, or none. */
  profile: ProfileBrief | null;
  profileSource: "assigned" | "default" | "none";
  assignedProfileId: string | null;
  profileChoices: ProfileBrief[];
  chains: Array<{ task: string; label: string; chain: ChainEntry[] | null }>;
  limits: LimitInForce[];
  usageReadable: boolean;
  /** The account's own stored limits, the ones that switch a profile's limit off included. */
  own: Limit[];
  trips: Array<{ id: string; label: string; state: string; limits: Array<Limit & { source: "account" | "profile" }> }>;
  events: LimitEventRow[];
}

export interface TripStrategyView {
  id: string;
  label: string;
  state: string | null;
  retired: boolean;
  now: string;
  periodStart: { day: string; month: string };
  enforcement: Enforcement;
  services: LimitService[];
  /** The account the trip's limits come from, or null. */
  owner: { id: string; label: string } | null;
  profile: ProfileBrief | null;
  profileSource: "assigned" | "default" | "none";
  limits: LimitInForce[];
  usageReadable: boolean;
  events: LimitEventRow[];
}

const base = "/v1/owner/strategy";
const enc = encodeURIComponent;
export const PROFILES_KEY = ["owner-strategy", "profiles"];
export const accountStrategyKey = (id: string) => ["owner-strategy", "account", id];
export const tripStrategyKey = (id: string) => ["owner-strategy", "trip", id];

export const strategyApi = {
  profiles: () => call<ProfilesView>("GET", `${base}/profiles`),
  createProfile: (input: ProfileInput) => call<{ profile: Profile }>("POST", `${base}/profiles`, input),
  saveProfile: (id: string, input: ProfileInput) => call<{ profile: Profile }>("PUT", `${base}/profiles/${enc(id)}`, input),
  deleteProfile: (id: string) => call<Record<string, never>>("DELETE", `${base}/profiles/${enc(id)}`),
  account: (id: string) => call<AccountStrategyView>("GET", `${base}/accounts/${enc(id)}`),
  assign: (id: string, profileId: string | null) => call<{ changed: boolean }>("PUT", `${base}/accounts/${enc(id)}/profile`, { profileId }),
  setLimits: (id: string, limits: Limit[]) => call<{ changed: boolean; limits: Limit[] }>("PUT", `${base}/accounts/${enc(id)}/limits`, { limits }),
  trip: (id: string) => call<TripStrategyView>("GET", `${base}/trips/${enc(id)}`),
};

// ── Words ────────────────────────────────────────────────────────────────────

export const SERVICE_LABEL: Record<LimitService, string> = {
  all: "Everything",
  "relay.interpret": "Interview answers",
  "relay.extract": "Documents and itineraries",
  "relay.vision": "Images",
  "relay.judge": "Group judge",
  companion: "Companion",
};
export const serviceLabel = (service: string) => SERVICE_LABEL[service as LimitService] ?? "Another service";
export const SUBJECT_LABEL: Record<LimitSubject, string> = { user: "each person", trip: "each trip" };
export const UNIT_LABEL: Record<LimitUnit, string> = { tokens: "tokens", cost: "US dollars" };
export const PERIOD_LABEL: Record<LimitPeriod, string> = { day: "a day", month: "a month" };
/** The same words for the choices of a select ("Each person"); the sentences above stay lower case. */
export const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const TIME_NOTE = "A day and a month are counted in UTC.";

/** The services a limit that counts each person can be set on: the judge and the companion never know the person. */
export const PERSON_SERVICES: readonly LimitService[] = ["all", "relay.interpret", "relay.extract", "relay.vision"];
/** The services a limit can switch the chain of: the companion's chain changes only through a rollout. */
export const SWITCH_SERVICES: readonly LimitService[] = ["all", "relay.interpret", "relay.extract", "relay.vision"];

export const grouped = (value: number) => value.toLocaleString("en-US");
/**
 * Tokens with thousands separators; dollars with two decimals, except an amount under one cent, which keeps up to four so it does not read as
 * nothing ("$0.0031").
 */
export function formatAmount(unit: LimitUnit | string, value: number): string {
  if (unit === "tokens") return `${grouped(Math.round(value))} tokens`;
  const tiny = value !== 0 && Math.abs(value) < 0.01;
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: tiny ? 4 : 2 })}`;
}
/** The figure without its unit word, for "41,300 of 200,000 tokens": tokens as a plain number, dollars as `formatAmount`. */
export const formatFigure = (unit: LimitUnit | string, value: number) => (unit === "tokens" ? grouped(Math.round(value)) : formatAmount(unit, value));

/** A moment as a person reads it: no seconds, and no year when it is this year. `now` and `locale` are parameters so a test does not depend on the clock. */
export function formatStamp(value: string | null, now: Date = new Date(), locale?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const thisYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleString(locale, { ...(thisYear ? {} : { year: "numeric" }), month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "Claude (CLI) · claude-sonnet-5-5 → OpenRouter · anthropic/claude-haiku-5.5": a chain with the runners' labels, an id only when its label is not known. */
export function chainWithLabels(chain: ChainEntry[] | null | undefined, runners: ReadonlyArray<{ id: string; label: string }> | undefined): string | null {
  if (!chain || chain.length === 0) return null;
  const label = (runner: string) => runners?.find((r) => r.id === runner)?.label ?? runner;
  return chain.map((entry) => `${label(entry.runner)} · ${entry.model}`).join(" → ");
}

/** What a limit does when it is reached, as a sentence: stops, or switches to a chain that stops at a second amount, or never stops. */
export function atLimitSentence(limit: Pick<Limit, "unit" | "atLimit" | "switchChain" | "stopAmount">, runners?: ReadonlyArray<{ id: string; label: string }>): string {
  if (limit.atLimit === "stop") return "At the limit, calls stop.";
  const chain = chainWithLabels(limit.switchChain, runners);
  return `At the limit, calls switch to ${chain ?? "a cheaper chain"}. ${limit.stopAmount !== undefined ? `Calls stop at ${formatAmount(limit.unit, limit.stopAmount)}.` : NEVER_STOPS}`;
}
export const NEVER_STOPS = "Calls never stop on the cheaper chain.";

/** The words for the price a profile assumes for a call whose cost is unknown (the API calls it the ceiling; the owner never sees that word). */
export const ASSUMED_PRICE_LABEL = "Price to assume when a call's cost is unknown (US dollars per million tokens)";
export const ASSUMED_PRICE_HELP = "Empty: calls with no known cost are left out of a cost limit, and the page says how many.";

export const keyOf = (limit: Pick<Limit, "service" | "subject" | "unit" | "period">) => `${limit.service}|${limit.subject}|${limit.unit}|${limit.period}`;

/** One short sentence for a limit: "Interview answers, each person: 1,000 tokens a day". */
export function limitSentence(limit: Pick<Limit, "service" | "subject" | "unit" | "period" | "amount">): string {
  const amount = limit.amount === null ? "off" : formatAmount(limit.unit, limit.amount);
  return `${serviceLabel(limit.service)}, ${SUBJECT_LABEL[limit.subject]}: ${amount} ${PERIOD_LABEL[limit.period]}`;
}

/** What the page says about enforcement, or null when limits are enforced. One sentence, plain. */
export function enforcementNote(enforcement: Enforcement): string | null {
  if (enforcement.state === "on") return null;
  if (enforcement.state === "off") {
    return enforcement.reason === "switch_off"
      ? "Limits are saved but not enforced: the switch is off on the relay."
      : "Limits are saved but not enforced: the relay has not reported.";
  }
  switch (enforcement.reason) {
    case "ledger_off": return "Limits are not enforced: the usage ledger is off, so there is nothing to count.";
    case "usage_read_failed": case "usage_read_timeout": return "Limits are not enforced: usage could not be read.";
    case "strategy_load_failed": return "Limits may be out of date: the relay could not read the profiles and is using the last ones it read.";
    default: return "Limits are not enforced: the relay could not check them. Calls are served as usual.";
  }
}

export function describeStrategyError(error: unknown): string {
  if (!(error instanceof OwnerApiError)) return "The request could not be completed.";
  const reason = error.reason;
  switch (error.code) {
    case "SESSION_REQUIRED": return "This needs you to be signed in with your password.";
    case "INSUFFICIENT_SCOPE": return "This session cannot change strategy settings.";
    case "ORIGIN_INVALID": case "CSRF_INVALID": return "The page was out of date. Reload it and try again.";
    case "TOO_SOON": return "Too many changes in a short time. Wait a moment and try again.";
    case "name_taken": return "Another profile already has this name.";
    case "too_many_profiles": return "There are already as many profiles as the limit allows. Delete one first.";
    case "profile_in_use": return "This profile is assigned to people. Return them to another profile first.";
    case "PROFILE_NOT_FOUND": return "That profile no longer exists.";
    case "ACCOUNT_NOT_FOUND": return "That account no longer exists.";
    case "TRIP_NOT_FOUND": return "That trip no longer exists.";
    case "INVALID_REQUEST": return reason ? describeLimitReason(reason) : "That value is not valid.";
    default: return "The request could not be completed.";
  }
}

export function describeLimitReason(reason: string): string {
  switch (reason) {
    case "bad_name": return "A name starts with a letter or a digit and has at most 40 characters: letters, digits, spaces and . _ -";
    case "bad_ceiling": return "The price to assume must be more than 0 and at most 10,000 dollars per million tokens.";
    case "bad_amount": return "An amount must be a positive number. Tokens are whole numbers.";
    case "bad_stop_amount": return "The stop amount must be higher than the amount it follows.";
    case "bad_stop_limit": return "Only a limit that switches to another chain has a chain or a stop amount.";
    case "bad_off_limit": return "A limit that is switched off has no other settings.";
    case "switch_needs_chain": return "Choose the cheaper chain this limit switches to.";
    case "judge_cannot_switch": return "The group judge cannot switch chain. Choose Stop.";
    case "companion_cannot_switch": return "The companion cannot switch chain. Its chain changes only when it is rolled out. Choose Stop.";
    case "service_has_no_person": return "The group judge and the companion do not know who wrote a message, so they cannot be limited per person. Count each trip instead.";
    case "duplicate_limit": return "Two limits count the same thing. Keep one.";
    case "too_many_limits": return "There are more limits than are allowed.";
    case "bad_service": case "bad_subject": case "bad_unit": case "bad_period": case "bad_at_limit": return "One limit has a value that is not known here.";
    case "unknown_key": case "missing_key": case "bad_body": case "bad_chains": case "bad_limits": case "bad_limit": case "bad_default": case "bad_task": return "That is not in a shape the server accepts.";
    default: return describeChainReason(reason);
  }
}
