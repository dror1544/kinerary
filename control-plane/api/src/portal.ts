import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { OAuth2Client } from "google-auth-library";
import { issueEnrollment, pausedInterviewSessionId, pausedInterviewSessionSql, replaceEnrollment } from "./enrollment.js";
import { WHATSAPP_GROUP_CHAT_ID_SQL } from "./identity.js";
import { ensureUnknownPasswordCredential, hashPassword, resolveOrCreateEmailAccount, verifyPasswordLogin } from "./password-identity.js";
import type { Mailer } from "./mailer.js";
import {
  PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, cleanDisplayName, consumePasswordReset, consumeSignUpToken, normalizeEmail, portalMailIdle,
  recordGivenName, runInBackground, startPasswordReset, startSignUp, type EmailAuthContext,
} from "./portal-email-auth.js";
import { pickLanguage } from "./portal-email-templates.js";
import { generatePlan, retryProvision } from "./planner.js";
import { REMOVED_BY_OWNER_SQL, RETIRED_SLUG_PREFIX } from "./trip-retirement.js";
import { FULL_SIGN_IN_REQUIRED, isFullSignInMethod, readSignInMethod, type SignInMethod } from "./sign-in-method.js";
import { previewDeletion, shownTripName } from "./trip-deletion.js";
import { requestDeletion } from "./trip-deletion-request.js";
import { setDisposition, type Disposition } from "./trip-disposition.js";
import { issueApproval } from "./plan-approval.js";
import { removeMember } from "./member-removal.js";
import { issueChatBindingCode, listWhatsAppConnections, removeWhatsAppConnection, tripEntitlement, WHATSAPP_SWITCH } from "./chat-binding-codes.js";
import { featureEnabled, setFeatureSwitch } from "./feature-switches.js";
import { groupAddUrl } from "./companion-intro.js";
import { readCompanionStatus, unreadableCompanionStatus, type CompanionStatus } from "./companion-status.js";
import { getRenamePolicy, isRenamePolicy, parseAssistantNames, setAssistantNames, setRenamePolicy, type RenamePolicy } from "./assistant-names.js";
import { groupProactiveLevel, setGroupProactiveLevel, type ProactiveLevel } from "./chat-router.js";
import { leaveClosedTelegramGroup, listTelegramGroups, ownerHasLiveTelegramLink, removeTelegramGroup } from "./telegram-group-codes.js";
import { structuredLog } from "./redaction.js";
import type { ChatMemberInfo } from "./adapters/telegram.js";
import { buildPeopleView, ChatMembershipChecker, fetchTripRoster } from "./people.js";
import { httpIdentitySite, IDENTITY_SWITCH, listSelfLinks, reconcileSelfLinks, releaseSelfLink } from "./relay/telegram-identity.js";
import { confirmMany, confirmSender, httpSenderSite, listIdentityLinks, listWhatsAppPeople, reconcileIdentityLinks, releaseIdentityLink, setSenderIgnored } from "./relay/whatsapp/identity-claim.js";
import { IDENTITY_LINK_SWITCH as WHATSAPP_IDENTITY_SWITCH } from "./relay/whatsapp/presence.js";
import { HttpTripPhotoGateway } from "./relay/trip-photo-gateway.js";
import {
  GOOGLE_NOT_CONFIGURED as PHOTO_GOOGLE_NOT_CONFIGURED, NOT_CONFIGURED as PHOTO_NOT_CONFIGURED, connectImmich, disconnectConnection, getTripPhotoLibrary, listConnections, setDefaultConnection,
  setTripPhotoLibrary, testConnection,
  type PhotoLibrarySettings,
} from "./photo-library.js";
import {
  createPhotoAttemptLimiter, PHOTO_CONNECT_ATTEMPT_LIMIT, PHOTO_TEST_ATTEMPT_LIMIT, type PhotoAttemptLimiter,
} from "./photo-attempt-limit.js";
import {
  GOOGLE_CONNECTED_LOCATION, finishGoogleConnect, googleErrorLocation, openGoogleForTest, startGoogleConnect,
} from "./photo-google-connect.js";
import {
  TRIP_ID_PATTERN, claimSessionSlot, enqueueSignInNotice, linkMemberOrSkip,
  recordLinkSignIn, resolveMiniAppLaunch, telegramLinksByTrip, unlinkTelegramLink, unlinkedTelegramLinksByTrip,
  type LabelVisibility, type TelegramMiniAppConfig,
} from "./telegram-mini-app.js";
import { issueTelegramLinkToken, restoreTelegramLink } from "./telegram-link-token.js";
import { issueSecondaryOrganizerToken, listSecondaryOrganizers, removeSecondaryOrganizer } from "./secondary-organizers.js";
import {
  ACCOUNT_SIGN_IN_REQUIRED, assertEveryRouteIsClassified, loadSessionScope, scopeDecision, scopedSessionDigest, sessionDigests,
  type SessionScope,
} from "./portal-scope.js";
import { verifyMiniAppInitData, type VerifiedInitData } from "./telegram-webapp-auth.js";
import { runtimeUpstreamFor, UPSTREAM_SHARED_SQL, upstreamHostAllowed } from "./runtime-upstream.js";

export { upstreamHostAllowed };

// The gateway's key, compared in constant time (a plain !== leaks how many
// leading bytes were right).
function exchangeKeyMatches(supplied: unknown, expected: string): boolean {
  if (typeof supplied !== "string" || !expected) return false;
  const a = Buffer.from(supplied), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}


function opaque(prefix: string, bytes = 16): string {
  return `${prefix}_${randomBytes(bytes).toString("hex")}`;
}

export function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function base64url(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

const scrypt = promisify(scryptCallback);

const GOOGLE_NONCE_COOKIE = "kit_gnonce";
const GOOGLE_NONCE_PATH = "/v1/auth/google";
/** What the page hands Google Identity Services as `nonce`: the hash of the secret only the cookie holds. */
const googleNonceFor = (secret: string): string => createHash("sha256").update(secret).digest("hex");
/** How long a nonce secret may be used after the server issued it (the cookie's Max-Age is the same, but only the server's word counts). */
const GOOGLE_NONCE_MAX_AGE_SECONDS = 300;
/** The issue time is the server's own (written at GET); this only absorbs a second instance's clock being a little ahead. */
const GOOGLE_NONCE_CLOCK_SKEW_SECONDS = 30;
/** The cookie's secret is `<issued-at, epoch seconds>.<random>`; the issue time is inside what the token's nonce hashes. */
const GOOGLE_NONCE_SECRET = /^([0-9]{9,12})\.[A-Za-z0-9_-]{20,64}$/;

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPortalPassword(password: string): Promise<string> {
  const salt = base64url(16);
  const derived = await scrypt(password, salt, 32) as Buffer;
  return `scrypt:${salt}:${derived.toString("base64url")}`;
}

async function verifyPortalPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, digest, extra] = stored.split(":");
  if (scheme !== "scrypt" || !salt || !digest || extra) return false;
  const derived = await scrypt(password, salt, 32) as Buffer;
  const expected = Buffer.from(digest, "base64url");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function parseCookies(header: unknown): Record<string, string> {
  if (typeof header !== "string") return {};
  return Object.fromEntries(header.split(";").flatMap((part) => {
    const index = part.indexOf("=");
    if (index < 1) return [];
    try {
      return [[part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]];
    } catch {
      // A malformed cookie is untrusted input, not an application error.
      return [];
    }
  }));
}

/**
 * `crossSite` is the COOKIE VARIANT FOR A MINI APP RUNNING INSIDE A FRAME ON
 * ANOTHER SITE — Telegram Web (web.telegram.org) embeds the portal in a
 * cross-site iframe, where a `SameSite=Lax` cookie is never sent and a
 * Mini App that cannot hold a session cannot sign anyone in.
 *
 *   SameSite=None   so the browser sends it from inside that frame;
 *   Secure          which `None` requires, so an http origin (local dev) keeps
 *                   the Lax cookie rather than emit one browsers would drop;
 *   Partitioned     CHIPS: the browser keys the cookie to the TOP-LEVEL site
 *                   that was framing us when it was set (web.telegram.org), so
 *                   it is sent only back inside that same embedding — not to
 *                   a page on any other site that frames or requests us.
 *
 * Only the Mini App's own sign-in asks for it (`embedded` in the request, set
 * by the page when it finds itself in a frame). The ordinary portal keeps Lax.
 */
function cookie(name: string, value: string, options: { maxAge?: number; httpOnly?: boolean; secure?: boolean; crossSite?: boolean; path?: string } = {}): string {
  const crossSite = options.crossSite === true && options.secure !== false;
  const pieces = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path ?? "/"}`, crossSite ? "SameSite=None" : "SameSite=Lax"];
  if (options.secure !== false) pieces.push("Secure");
  if (crossSite) pieces.push("Partitioned");
  if (options.httpOnly !== false) pieces.push("HttpOnly");
  if (options.maxAge !== undefined) pieces.push(`Max-Age=${options.maxAge}`);
  return pieces.join("; ");
}

export function validatedReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/trips";
  try {
    const parsed = new URL(value, "https://portal.invalid");
    if (parsed.origin !== "https://portal.invalid") return "/trips";
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    // Normalisation can CREATE what the checks above refused: "/.//evil.example" and "/trips/../..//evil.example" both
    // resolve to "//evil.example", which a browser reads as another site. So the OUTPUT is held to the same rule as the
    // input; that makes this function idempotent (validatedReturnTo(validatedReturnTo(x)) === validatedReturnTo(x)).
    return normalized.startsWith("/") && !normalized.startsWith("//") && !normalized.includes("\\") ? normalized : "/trips";
  } catch {
    return "/trips";
  }
}

export interface GoogleIdentity {
  subject: string;
  displayName: string;
  /**
   * The name Google itself put in the signed token -- its `given_name` claim, else its `name` -- and ONLY that.
   * `displayName` above falls back to the local part of the email address when Google sent no name, which is a
   * label and not a name; this is absent in that case. It is what the interview greets the organizer by (#438).
   */
  givenName?: string;
  email?: string;
  /**
   * Google's own `email_verified` claim, and only ever true when it said so.
   * `verify` refuses anything else (the claim can also be absent, and "absent"
   * must not read as "verified" where this decides that two accounts are the
   * same person); the route checks it again.
   */
  emailVerified: boolean;
  /** The token's `hd` claim: the Google Workspace domain the account belongs to. Absent for a consumer Google account. */
  hd?: string;
  /** The token's `nonce` claim: what the page gave Google Identity Services. The route holds it to the sign-in cookie. */
  nonce?: string;
}

/**
 * Why a Google credential was refused. A CODE, never the library's message: that message can quote the token
 * (`Invalid token signature: <jwt>`, `Wrong number of segments in token: <jwt>`), and the log must hold neither
 * the token nor the address in it.
 */
export type GoogleRefusal =
  | "CREDENTIAL_MISSING" | "SIGNATURE_INVALID" | "AUDIENCE_MISMATCH" | "ISSUER_MISMATCH" | "TOKEN_EXPIRED"
  | "TOKEN_MALFORMED" | "SUBJECT_MISSING" | "EMAIL_MISSING" | "EMAIL_UNVERIFIED" | "AZP_MISMATCH"
  | "NONCE_MISSING" | "NONCE_MISMATCH" | "NONCE_EXPIRED" | "NONCE_REPLAYED" | "EMAIL_MALFORMED"
  | "EMAIL_NOT_GOOGLE_AUTHORITATIVE" | "VERIFY_FAILED";

export class GoogleSignInRefused extends Error {
  constructor(readonly reason: GoogleRefusal) { super(reason); this.name = "GoogleSignInRefused"; }
}

/**
 * Verifies the signed ID token Google Identity Services hands the page ("Sign in with Google", ID-token flow:
 * the page draws Google's button from the PUBLIC client ID, Google signs a token for it, and the page posts
 * the token to POST /v1/auth/google). There is no client secret and no redirect. Throws GoogleSignInRefused.
 */
export interface GoogleIdTokenVerifier {
  /** The OAuth client ID: the token's required audience, and what capabilities hands the page. */
  readonly clientId: string;
  verify(credential: string): Promise<GoogleIdentity>;
}

export class GoogleIdTokenClient implements GoogleIdTokenVerifier {
  /** `client` is injectable so a test can serve its own signing certificates instead of fetching Google's. */
  constructor(readonly clientId: string, private readonly client: OAuth2Client = new OAuth2Client(clientId)) {}

  async verify(credential: string): Promise<GoogleIdentity> {
    if (!credential) throw new GoogleSignInRefused("CREDENTIAL_MISSING");
    let payload;
    try {
      // The library checks the signature against Google's published certificates, the expiry (exp, and iat
      // not in the future), the audience, and the issuer: accounts.google.com or https://accounts.google.com.
      const ticket = await this.client.verifyIdToken({ idToken: credential, audience: this.clientId });
      payload = ticket.getPayload();
    } catch (error) {
      throw new GoogleSignInRefused(refusalFor(error instanceof Error ? error.message : ""));
    }
    if (!payload?.sub) throw new GoogleSignInRefused("SUBJECT_MISSING");
    // `azp` is the client the token was issued to. When Google says one, it must be ours (aud alone is checked by the library).
    if (payload.azp !== undefined && payload.azp !== this.clientId) throw new GoogleSignInRefused("AZP_MISMATCH");
    if (!payload.email) throw new GoogleSignInRefused("EMAIL_MISSING");
    // `=== true`, not `!== false`: an absent claim must not read as verified, because this is what decides
    // that Google's address and an existing account's address are the same person.
    if (payload.email_verified !== true) throw new GoogleSignInRefused("EMAIL_UNVERIFIED");
    const claimedName = [payload.given_name, payload.name].find((value): value is string => typeof value === "string" && value.trim() !== "");
    return {
      subject: payload.sub,
      displayName: payload.name?.trim().slice(0, 120) || payload.email.split("@")[0]?.slice(0, 120) || "Kinerary organizer",
      ...(claimedName ? { givenName: claimedName.trim().slice(0, 120) } : {}),
      email: payload.email,
      emailVerified: true,
      ...(typeof payload.nonce === "string" ? { nonce: payload.nonce } : {}),
      ...(typeof payload.hd === "string" ? { hd: payload.hd } : {}),
    };
  }
}

/**
 * Whether Google is AUTHORITATIVE for this address, i.e. whether Google's say-so that "this person controls
 * <address>" is as good as this system proving it itself by an emailed link. It is for @gmail.com and
 * @googlemail.com (Google runs that mailbox), and for a Workspace account whose `hd` claim equals the address's
 * domain (Google runs that domain's mail). For anyone else `email_verified` only says Google once sent a code to
 * an address it does not run (an outlook.com or company address attached to a Google account), which is not proof
 * that its owner is the person holding the token. Those addresses use the emailed-link sign-up instead, whether or
 * not an account exists: the answer must not tell the two apart. Exact domain equality, never a suffix match
 * ("gmail.com.evil.test", "notgmail.com" and a subdomain of `hd` are all refused).
 */
export function googleIsAuthoritativeFor(email: string, hostedDomain?: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  const domain = email.slice(at + 1).trim().toLowerCase();
  if (!domain) return false;
  if (domain === "gmail.com" || domain === "googlemail.com") return true;
  return typeof hostedDomain === "string" && hostedDomain.trim() !== "" && domain === hostedDomain.trim().toLowerCase();
}

/**
 * Whether a claim is a plain addr-spec, the only shape an email claim may have: ASCII printable only (no
 * whitespace, no control characters, nothing beyond U+007E), exactly one "@" with something either side, and none of
 * `<>",`. A claim like `a@evil.test@gmail.com`, ` x@gmail.com`, or `"x@evil.test"@gmail.com` is refused outright
 * rather than interpreted, because the authority check and the account lookup would otherwise each have to guess
 * which "@" counts. Google does not send such a claim; this is defence in depth against the day one reaches here.
 */
export function isPlainAddrSpec(email: string): boolean {
  if (email.length > 254 || !/^[\x21-\x7e]+$/.test(email) || /[<>",]/.test(email)) return false;
  const parts = email.split("@");
  return parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0;
}

/**
 * The one account an address names. Google runs @googlemail.com and @gmail.com as the same mailbox, so both
 * resolve to gmail.com before the account lookup: otherwise the same person holds two accounts by which spelling
 * Google happened to put in the token.
 */
export function canonicalGoogleEmail(email: string): string {
  const lowered = email.trim().toLowerCase();
  return lowered.endsWith("@googlemail.com") ? `${lowered.slice(0, -"googlemail.com".length)}gmail.com` : lowered;
}

function refusalFor(message: string): GoogleRefusal {
  if (/Invalid token signature|No pem found/i.test(message)) return "SIGNATURE_INVALID";
  if (/Wrong recipient|audience/i.test(message)) return "AUDIENCE_MISMATCH";
  if (/Invalid issuer/i.test(message)) return "ISSUER_MISMATCH";
  if (/Token used too late|expired/i.test(message)) return "TOKEN_EXPIRED";
  if (/segments|Can't parse/i.test(message)) return "TOKEN_MALFORMED";
  return "VERIFY_FAILED";
}

export interface RuntimeAccountAdapter {
  participantExists(input: {
    tripId: string;
    runtimeUsername: string;
  }): Promise<boolean>;
  provisionParticipant(input: {
    tripId: string;
    inviteId: string;
    userId: string;
    runtimeUsername: string;
    displayName: string;
  }): Promise<void>;
  /** Sets the trip's name on its site (Edit trip, x-dashboard-user-pages S4). Optional so an adapter without it refuses the edit instead of half-applying it. */
  setTripName?(input: { tripId: string; title: string; updatedBy: string }): Promise<string>;
}

/** The trip site answered 409 to a binding: the person, or the traveller name, is already bound there. Not an outage. */
export class RuntimeIdentityConflictError extends Error {
  constructor() { super("RUNTIME_IDENTITY_CONFLICT"); }
}

export class HttpRuntimeAccountAdapter implements RuntimeAccountAdapter {
  constructor(private readonly runtimeOrigin: string, private readonly apiKey: string) {}

  async participantExists(input: { tripId: string; runtimeUsername: string }): Promise<boolean> {
    const response = await fetch(`${this.runtimeOrigin}/internal/t/${encodeURIComponent(input.tripId)}/participants/${encodeURIComponent(input.runtimeUsername)}`, {
      method: "GET",
      headers: { "x-api-key": this.apiKey },
    });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error("RUNTIME_PARTICIPANT_LOOKUP_FAILED");
    return true;
  }

  async provisionParticipant(input: Parameters<RuntimeAccountAdapter["provisionParticipant"]>[0]): Promise<void> {
    const response = await fetch(`${this.runtimeOrigin}/internal/t/${encodeURIComponent(input.tripId)}/participants`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": this.apiKey },
      body: JSON.stringify(input),
    });
    if (response.status === 409) throw new RuntimeIdentityConflictError();
    if (!response.ok) throw new Error("RUNTIME_PARTICIPANT_PROVISION_FAILED");
  }

  /** Returns the name AS THE SITE STORED IT (it cleans text its own way): the trip row keeps that one, so the two never differ. */
  async setTripName(input: { tripId: string; title: string; updatedBy: string }): Promise<string> {
    const response = await fetch(`${this.runtimeOrigin}/internal/t/${encodeURIComponent(input.tripId)}/trip-details`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": this.apiKey },
      body: JSON.stringify({ tripId: input.tripId, title: input.title, updatedBy: input.updatedBy }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`RUNTIME_TRIP_DETAILS_FAILED_${response.status}`);
    const answer = await response.json().catch(() => null) as { title?: unknown } | null;
    if (!answer || typeof answer.title !== "string" || !answer.title) throw new Error("RUNTIME_TRIP_DETAILS_BAD_ANSWER");
    return answer.title;
  }
}

/** The trip types the dashboard offers (the column's own CHECK). */
export const TRIP_TYPES = ["family", "couple", "group", "other"] as const;
/**
 * Control, format, line-separator and default-ignorable characters, and angle brackets: a name is shown to a whole family and never
 * markup. Everything the trip SITE would strip is refused here too (so the two never disagree), except the marks people type with:
 * the joiners of emoji and Persian (ZWJ, ZWNJ), the emoji presentation selector, and the left-to-right, right-to-left and Arabic
 * letter marks of mixed Hebrew, Arabic and English text.
 */
const TRIP_TEXT_HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}<>]/u;
const TRIP_TEXT_ALLOWED_MARKS = /[\u200c\u200d\ufe0f\u200e\u200f\u061c]/g;

/** One plain sentence per refusal, never a code (the Edit trip panel shows it as it is). */
export function checkTripText(input: unknown, label: "name" | "destination"): { ok: true; value: string } | { ok: false; sentence: string } {
  if (typeof input !== "string") return { ok: false, sentence: `The ${label} has to be text.` };
  const value = input.normalize("NFC").replace(/\s+/g, " ").trim();
  const length = [...value].length;
  if (length < 2) return { ok: false, sentence: `The ${label} is too short: use at least two characters.` };
  if (length > (label === "name" ? 80 : 120)) return { ok: false, sentence: `The ${label} is too long: use at most ${label === "name" ? 80 : 120} characters.` };
  if (TRIP_TEXT_HIDDEN.test(value.replace(TRIP_TEXT_ALLOWED_MARKS, ""))) return { ok: false, sentence: `The ${label} has a character that cannot be shown. Use letters, numbers and ordinary punctuation.` };
  return { ok: true, value };
}

export interface PortalDependencies {
  db: pg.Pool;
  /** Present only when `web.google_client_id` is set; absent turns Google sign-in off (capabilities says so). */
  google?: GoogleIdTokenVerifier;
  runtimeAccounts: RuntimeAccountAdapter;
  publicOrigin: string;
  runtimeOrigin: string;
  runtimeExchangeKey: string;
  runtimeUpstreamHostSuffixes: readonly string[];
  /** `web.runtime_upstream_allowed_hosts`: what the host-mode lookup may return. Absent allows nothing. */
  runtimeUpstreamAllowedHosts?: readonly string[];
  telegramBotUsername: string;
  sessionTtlSeconds: number;
  enrollmentTtlSeconds: number;
  approvalTtlSeconds: number;
  /** Operator's Telegram chat id for provisioning notifications. See issueApproval. */
  operatorChatId?: string;
  /**
   * Telegram Mini App sign-in (#442). Absent, or `enabled()` false, leaves
   * `POST /v1/auth/telegram-mini-app` answering 503 and `capabilities` saying
   * so: the feature is off, and says it is off.
   */
  telegramMiniApp?: TelegramMiniAppConfig & { log?: (line: string) => void };
  /** How long a dashboard-issued Telegram link works. Defaults to 15 minutes. */
  telegramLinkTtlSeconds?: number;
  /**
   * WhatsApp (docs/specs/sprint-9/625-whatsapp-via-relay.md): the deployment's number (digits only) and how long a code
   * works, both from the profile's `relay.whatsapp` block (`whatsappPortalSettings`, config.ts). ABSENT means the
   * deployment has no WhatsApp number: no WhatsApp route answers (404) and no trip page shows a section (AC-6). The
   * per-trip `whatsapp` switch is read on every request on top of this.
   */
  whatsapp?: { number: string; codeTtlSeconds: number };
  /**
   * Telegram groups from the dashboard (#690): what Unlink needs from Telegram, the bot leaving the group. It is the OUTBOX's real
   * Telegram adapter (server.ts), the bot that is in the trip's bound group; the same credential path as the group photo, no new token.
   * Absent (a deployment whose outbox is not the real adapter): Unlink still closes the binding and logs that the bot stayed.
   */
  telegramGroups?: { leaveChat(chatId: string): Promise<void>; getChatMember?(chatId: string, userId: number): Promise<ChatMemberInfo> };
  /**
   * Announcements (owner dashboard S6): called after a successful email or Google sign-in with the address the person just signed in with.
   * Absent unless the profile supplies an address key. It stores the address (encrypted) only for an account that organizes a trip; it never
   * throws, and the sign-in does not wait for it (organizer-addresses.ts).
   */
  captureOrganizerAddress?: (userId: string, email: string) => Promise<void>;  /**
   * A photo library per user (#699): `photo_library` from the profile (`photoLibraryPortalSettings`, config.ts). ABSENT
   * (no `photo_library.credential_key_secret_ref`) means every `/v1/photo-connections` route answers 503
   * `photo_library_not_configured` and stores nothing.
   */
  photoLibrary?: PhotoLibrarySettings;
  /**
   * `web.dashboard_v2` from the profile (config.ts; docs/specs/sprint-9/x-dashboard-user-pages.md, D9): whether My trips renders
   * the new look. ABSENT is false. Reported to the web app as `ui.dashboardV2` on `GET /v1/me`; it changes no route or role.
   */
  dashboardV2?: boolean;
  /** Told, without being waited for, that a trip's feature switch changed (the running site is pushed at once). Absent in unit tests. */
  onFeatureChanged?: (tripId: string) => void;
  /** The time "now" is read from where a route decides by the calendar (is the trip running now). Absent: the system clock. For tests. */
  clock?: () => Date;
  /**
   * Carries the verification and password-reset messages. ABSENT means email is
   * not configured: `POST /v1/auth/sign-up` and `/v1/auth/password/forgot` answer
   * 503 SIGN_UP_UNAVAILABLE and `capabilities.emailSignUp` is false. There is no
   * path on which a message is silently not sent.
   */
  mailer?: Mailer;
  /** Where the email routes write their (token-free) log lines. Defaults to stderr. */
  emailAuthLog?: (line: string) => void;
}

interface PortalUser {
  id: string;
  displayName: string;
  /** The name the account holder gave the product (`users.given_name`); null until somebody told us. */
  givenName: string | null;
  /** The dashboard has already put the question "what should we call you?" to them (answered or "not now"). */
  givenNameAsked: boolean;
  googleSubjectDigest: string | null;
  sessionDigest: string;
  sessionId: string;
  sessionCreatedAt: Date;
  /**
   * How this session was signed in (`web_sessions.sign_in_method`), or null for a session from before the column or a value this release does
   * not know. Read ONLY by `requireFullSession`: null is not a full session (sign-in-method.ts).
   */
  signInMethod: SignInMethod | null;
  /**
   * NULL for a full (password / Google) session. For a session a Telegram link
   * minted, the trips that Telegram account is linked to - possibly none. See
   * portal-scope.ts: `requireUser` enforces it, so a handler sees only a user
   * the route is allowed for.
   */
  scope: SessionScope | null;
}

/**
 * A scoped session's scope, derived from its link rows now. The ONE place that
 * turns "this session was minted by that link" into a trip set, used by
 * `portalUser` (every portal request) and by the gateway's liveness check, so
 * the two cannot disagree. A scope that cannot be read is the EMPTY scope.
 */
async function readSessionScope(deps: PortalDependencies, userId: string, telegramLinkId: string | null): Promise<SessionScope> {
  return loadSessionScope(deps.db, { userId, telegramLinkId }).catch(() => ({ tripIds: new Set<string>(), telegramDigest: null }));
}

/** The trip switch for the organizer dashboard's new trip page (docs/specs/sprint-9/x-dashboard-user-pages.md, D9). A layout only. */
const DASHBOARD_V2_SWITCH = "dashboard_v2";
const WEB_CHAT_SWITCH = "web_chat";
/** The switch behind the trip-delete routes (docs/specs/sprint-10/x-trip-delete.md). Off, unknown or unreadable: every route behind it is a 404. */
const TRIP_DELETE_SWITCH = "trip_delete";
/** Owner or organizer: the roles that run a trip (a member never does, whatever their dashboard access). */
const isOrganizerRole = (role: string) => role === "owner" || role === "organizer";
/** The route whose policy decides whether a session may OPEN a trip: the launch that produced the trip session. */
const OPEN_TRIP_ROUTE = "POST /v1/trips/:id/launch";

// ── The trip page's address and cover photo (docs/specs/sprint-9/x-dashboard-user-pages.md, S2) ──────────────────────────
/** The trip's public address: `https://<public_host>` of its READY route, or null. Never the upstream URL or a gateway path. */
const PUBLIC_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// The row's own CHECK (and the worker's) is only DNS-shaped, so an IP literal or a LAN-only name in a topology file would be recorded
// and shown (boundary review of #747, finding 1). The address shown must be public: its last label is letters (no IP literal), and it
// is not under a name reserved for private networks.
// This is a check of the SPELLING only: a public name that resolves to a private address (nip.io-style, DNS rebinding) or an unlisted
// private suffix passes it. That is accepted because no server ever fetches these addresses; only the organizer's browser loads one,
// as a link or an <img> with no referrer (boundary review of #754, F1).
const PRIVATE_HOST_SUFFIXES = ["lan", "local", "localhost", "internal", "intranet", "home", "corp", "private", "arpa"];
function isPublicHost(host: string): boolean {
  if (host.length > 253 || !PUBLIC_HOST_PATTERN.test(host)) return false;
  const last = host.slice(host.lastIndexOf(".") + 1);
  return /^[a-z]{2,63}$/.test(last) && !PRIVATE_HOST_SUFFIXES.includes(last);
}
async function tripSiteUrl(deps: PortalDependencies, tripId: string): Promise<string | null> {
  try {
    const result = await deps.db.query<{ public_host: string | null }>(
      "SELECT public_host FROM control_plane.runtime_routes WHERE trip_id = $1 AND state = 'ready' AND public_host IS NOT NULL", [tripId]);
    const host = result.rows[0]?.public_host;
    return typeof host === "string" && isPublicHost(host) ? `https://${host}` : null;
  } catch (error) {
    // No address is shown, as for a trip without one; the read failing is said once in the log, never to the caller.
    (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", "trip_site_url.read_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return null;
  }
}

/** The four image types the header shows, with the first bytes each must start with: a type the site claims is checked against the bytes. */
const COVER_MAX_BYTES = 8 * 1024 * 1024;
const COVER_FETCH_TIMEOUT_MS = 10_000;
function coverBytesMatch(type: string, bytes: Buffer): boolean {
  if (type === "image/jpeg") return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === "image/png") return bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === "image/webp") return bytes.length > 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
  if (type === "image/avif") return bytes.length > 12 && bytes.subarray(4, 8).toString("latin1") === "ftyp" && ["avif", "avis"].includes(bytes.subarray(8, 12).toString("latin1"));
  return false;
}
const focalValue = (value: string | null): string | null => (value !== null && /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/.test(value) ? value : null);

/**
 * The trip site's hero, through the runtime gateway's internal channel with the exchange key (the channel the participant and
 * photo-settings reads use). null for ANY failure, and the reason goes to a log line, never to the caller: no status, body or
 * header of the gateway or the site is ever passed on except the checked type, the bytes and the two focal numbers.
 */
async function fetchTripCover(deps: PortalDependencies, tripId: string): Promise<{ type: string; bytes: Buffer; focalX: string | null; focalY: string | null } | null> {
  const log = (reason: string) => (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", "trip_cover.unavailable", { reason }));
  try {
    const response = await fetch(`${deps.runtimeOrigin}/internal/t/${encodeURIComponent(tripId)}/hero`, {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(COVER_FETCH_TIMEOUT_MS),
      headers: { "x-api-key": deps.runtimeExchangeKey, accept: "image/jpeg, image/png, image/webp, image/avif" },
    });
    // A trip without a hero (or a site that predates the route) answers 404: the ordinary case, not worth a log line.
    if (response.status === 404) { await response.body?.cancel().catch(() => {}); return null; }
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (response.status !== 200 || !["image/jpeg", "image/png", "image/webp", "image/avif"].includes(type)) {
      await response.body?.cancel().catch(() => {});
      log(response.status === 200 ? "type_not_allowed" : `status_${response.status}`);
      return null;
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > COVER_MAX_BYTES) { await response.body?.cancel().catch(() => {}); log("too_large"); return null; }
    const chunks: Buffer[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > COVER_MAX_BYTES) { await response.body.cancel().catch(() => {}); log("too_large"); return null; }
        chunks.push(Buffer.from(chunk));
      }
    }
    const bytes = Buffer.concat(chunks);
    if (!coverBytesMatch(type, bytes)) { log("bytes_do_not_match_type"); return null; }
    return { type, bytes, focalX: focalValue(response.headers.get("x-hero-focal-x")), focalY: focalValue(response.headers.get("x-hero-focal-y")) };
  } catch (error) {
    log(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable");
    return null;
  }
}

/**
 * The address of the photo the trip site itself shows as its hero, for the header when no hero was uploaded (S2b, AC-6b). An ADDRESS
 * only: this process never requests the photo (no request to any host but the gateway), the organizer's browser does. The rule is the
 * trip site's, the gateway's and the web page's own copy: a plain public https address (no credentials, no port, no IP literal, no
 * name `isPublicHost` refuses, at most 2048 characters, no control character, space or backslash), checked on the raw string before
 * it is parsed, and already in its parsed form. null for ANY failure; the reason goes to a log line without the address.
 */
const COVER_SOURCE_MAX_BYTES = 4096;
const COVER_SOURCE_URL_MAX = 2048;
function publicCoverUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > COVER_SOURCE_URL_MAX) return null;
  if (/[\u0000- \u007f-\u009f\\]/.test(value)) return null;
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?:[/?#]|$)/.exec(value);
  if (!match || !isPublicHost(match[1]!.toLowerCase())) return null;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hostname !== match[1]!.toLowerCase()) return null;
  return parsed.href === value ? value : null;
}
async function fetchTripCoverSource(deps: PortalDependencies, tripId: string): Promise<string | null> {
  const log = (reason: string) => (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", "trip_cover_source.unavailable", { reason }));
  try {
    const response = await fetch(`${deps.runtimeOrigin}/internal/t/${encodeURIComponent(tripId)}/hero-source`, {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(COVER_FETCH_TIMEOUT_MS),
      headers: { "x-api-key": deps.runtimeExchangeKey, accept: "application/json" },
    });
    if (response.status === 404) { await response.body?.cancel().catch(() => {}); return null; }
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (response.status !== 200 || type !== "application/json") {
      await response.body?.cancel().catch(() => {});
      log(response.status === 200 ? "type_not_allowed" : `status_${response.status}`);
      return null;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > COVER_SOURCE_MAX_BYTES) { await response.body.cancel().catch(() => {}); log("too_large"); return null; }
        chunks.push(Buffer.from(chunk));
      }
    }
    let url: string | null = null;
    try { url = publicCoverUrl((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { url?: unknown } | null)?.url); } catch { url = null; }
    if (!url) { log("address_refused"); return null; }
    return url;
  } catch (error) {
    log(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable");
    return null;
  }
}

// ── The Companion tile (x-dashboard-user-pages S5a, S5a2): the companion's name and how it behaves in the trip's groups ───────────
// No state of its own: the settings exist already (the rename policy's column arrived with it, 2026-12-01) and the companion reads
// them on every message, so a change is heard from the next message with no restart.
//   name   `trips.assistant_names`, written ONLY through `setAssistantNames` (assistant-names.ts), the one home the router's `/name`
//          command and the companion's `set_assistant_names` tool use. A rename replaces the list.
//   level  `telegram_chat_bindings.proactive_level`, written ONLY through `setGroupProactiveLevel` (chat-router.ts), the function
//          `/proactive` uses, one open GROUP binding at a time, Telegram AND WhatsApp (S5a2: the relay's group gate reads the level by
//          chat id on both, and `setGroupProactiveLevel` filters by chat and trip, never by platform). A Telegram group's own
//          `/proactive N` still sets that group alone; WhatsApp has no router command, so there the dashboard is the only door.
//   renamePolicy  `trips.companion_rename_policy`, who may rename the companion with `/name`: "organizers" (default) or "everyone".
//          Written ONLY through `setRenamePolicy` (assistant-names.ts), read by the relay's `/name` through `getRenamePolicy`.
// What is read here is what those functions do not give: which groups the trip has (a chat id is needed to call them). Chat ids stay
// in this section; a response carries counts and levels only. The level the companion ACTS on is `groupProactiveLevel`'s answer
// (it knows the trip's reply-capture opt-out), never a rule re-derived here.
//   status  Is it working? (x-dashboard-people-and-status P1) Read-only, from the worker's and the relay's records, in companion-status.ts:
//          literal sentences and an `asOf`, never a profile, reason code, failure count or host. Same viewers as the rest of this route.
type CompanionLevel = ProactiveLevel | "mixed" | null;
interface CompanionSettings {
  /** The first of the trip's assistant names: the one the companion introduces itself with. Null when the trip has none. */
  name: string | null;
  names: string[];
  /** What the organizer SET: one level when every open group has it, "mixed" when they differ, null with no group. */
  level: CompanionLevel;
  /** What the router ACTS on, per `groupProactiveLevel` (a trip that turned reply capture off is level 1 whatever is stored). Null with no group. */
  effectiveLevel: CompanionLevel;
  /** Every open group of the trip, both apps. */
  groups: number;
  /** Who may rename the companion with `/name` on this trip. */
  renamePolicy: RenamePolicy;
  /** The same groups, by app. A count, never a chat id. */
  platforms: { telegram: number; whatsapp: number };
  /** Is it working? (x-dashboard-people-and-status P1) Read from this database only, as of a time; see companion-status.ts. */
  status: CompanionStatus;
}
const COMPANION_NO_GROUPS = "There is no group yet. Add the companion to a Telegram or WhatsApp group first, then you can choose how it behaves there.";
const COMPANION_INVALID_LEVEL = "Choose one of the three: waits to be called, follows the chat, or joins in.";
const COMPANION_INVALID_RENAME_POLICY = "Choose who may rename the companion: organizers only, or everyone.";
const COMPANION_NAME_SENTENCES = {
  EMPTY: "Enter a name for the companion.",
  TOO_MANY: "Use up to 3 names, separated by a slash.",
  TOO_LONG: "Each name can have up to 40 characters.",
  INVALID: "A name needs 2 to 40 characters, with no @, < >, backtick or line break.",
} as const;
/**
 * Control and invisible/bidirectional characters, which a name can carry when it is pasted: a U+202E in a name reverses what the
 * family reads, a zero-width space makes it never match what they type. `parseAssistantNames` (the rules `/name` shares) refuses
 * line breaks, `@ < >` and a backtick but not these, so the dashboard door refuses them first. Stricter than `/name`, never looser.
 */
const COMPANION_HIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/u;

type CompanionGroup = { chatId: string; level: ProactiveLevel; platform: "telegram" | "whatsapp" };

/**
 * The trip's open GROUP bindings, both apps: a Telegram group (a negative chat id: the organizer's private chat has no group level;
 * `listTelegramGroups`'s predicate) and a WhatsApp group (`wa_<32 hex>@g`, the alias `listWhatsAppConnections` calls kind "group":
 * its one-to-one chat is `@p`). Never a closed binding, a web room, or a chat of another trip. The WhatsApp `chat_id` is an alias, so
 * a real address (`transport_address`) is never selected here.
 */
async function companionGroups(db: pg.Pool, tripId: string): Promise<CompanionGroup[]> {
  const result = await db.query<{ chat_id: string; level: number; platform: "telegram" | "whatsapp" }>(
    `SELECT chat_id, proactive_level AS level, platform FROM control_plane.telegram_chat_bindings
      WHERE trip_id = $1 AND closed_at IS NULL
        AND ((platform = 'telegram' AND chat_id ~ '^-[0-9]+$') OR (platform = 'whatsapp' AND chat_id ~ $2))
      ORDER BY created_at, id`,
    [tripId, WHATSAPP_GROUP_CHAT_ID_SQL],
  );
  return result.rows.flatMap((row) => (row.level === 1 || row.level === 2 || row.level === 3 ? [{ chatId: row.chat_id, level: row.level, platform: row.platform }] : []));
}

const oneOrMixed = (levels: Array<ProactiveLevel | null>): CompanionLevel => {
  const present = new Set(levels.filter((level): level is ProactiveLevel => level !== null));
  return present.size === 0 ? null : present.size === 1 ? [...present][0]! : "mixed";
};

async function readCompanionSettings(db: pg.Pool, tripId: string): Promise<CompanionSettings> {
  const trip = await db.query<{ assistant_names: string[] | null }>("SELECT assistant_names FROM control_plane.trips WHERE id = $1", [tripId]);
  const names = trip.rows[0]?.assistant_names ?? [];
  const groups = await companionGroups(db, tripId);
  const acting = await Promise.all(groups.map((group) => groupProactiveLevel(db, group.chatId)));
  const platforms = { telegram: groups.filter((group) => group.platform === "telegram").length, whatsapp: groups.filter((group) => group.platform === "whatsapp").length };
  const renamePolicy = await getRenamePolicy(db, tripId);
  // The status is extra to the settings: a failed read (a table the role cannot see, a timeout) must not take the name and level with it, nor
  // fail a PUT whose write has landed. It then reads "unavailable"; the log line carries the error class only, never a row.
  const status = await Promise.race([
    readCompanionStatus(db, tripId),
    // A read blocked on a lock must not hold the response: after 3 s the status reads as unavailable.
    new Promise<never>((_, reject) => { setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "StatusReadTimeout" })), 3000).unref(); }),
  ]).catch((error: unknown) => {
    process.stderr.write(`companion_status.read_failed error=${error instanceof Error ? error.name : "unknown"} effect=the status reads as unavailable\n`);
    return unreadableCompanionStatus();
  });
  return { name: names[0] ?? null, names, level: oneOrMixed(groups.map((group) => group.level)), effectiveLevel: oneOrMixed(acting), groups: groups.length, platforms, renamePolicy, status };
}

/** Validates a rename from the dashboard: a string, "Lumi / לומי" style. One plain sentence per refusal, never a code. */
function checkCompanionName(input: unknown): { ok: true; names: string[] } | { ok: false; sentence: string } {
  if (typeof input !== "string" || input.length > 200) return { ok: false, sentence: typeof input === "string" ? COMPANION_NAME_SENTENCES.TOO_LONG : COMPANION_NAME_SENTENCES.EMPTY };
  if (COMPANION_HIDDEN_CHARACTERS.test(input)) return { ok: false, sentence: COMPANION_NAME_SENTENCES.INVALID };
  const parsed = parseAssistantNames(input);
  return parsed.ok ? { ok: true, names: parsed.names } : { ok: false, sentence: COMPANION_NAME_SENTENCES[parsed.reason] };
}

/** Sets the level on every open group of the trip (Telegram and WhatsApp), one `setGroupProactiveLevel` call each. Returns what each group that actually moved had before. */
async function setCompanionLevel(db: pg.Pool, tripId: string, level: ProactiveLevel): Promise<ProactiveLevel[]> {
  const moved: ProactiveLevel[] = [];
  for (const group of await companionGroups(db, tripId)) {
    const previous = await setGroupProactiveLevel(db, group.chatId, level, tripId);
    if (previous !== null && previous !== level) moved.push(previous);
  }
  return moved;
}

/**
 * Is a live portal session of this user one that may still open this trip? A full session (no
 * Telegram link) may; a scoped one only if the trip is in its scope TODAY, by the same
 * `scopeDecision` `requireUser` applies to the launch. Without `sessionId` (a grant minted before
 * session binding) any live session that qualifies is enough.
 */
async function sessionMayOpenTrip(deps: PortalDependencies, input: { userId: string; tripId: string; sessionId: string | null }): Promise<boolean> {
  const sessions = await deps.db.query<{ telegram_link_id: string | null }>(
    `SELECT telegram_link_id FROM control_plane.web_sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() AND ($2::text IS NULL OR id = $2::text)
      ORDER BY (telegram_link_id IS NULL) DESC`,
    [input.userId, input.sessionId]);
  for (const row of sessions.rows) {
    if (row.telegram_link_id === null) return true;
    const decision = await scopeDecision(deps.db, {
      routeKey: OPEN_TRIP_ROUTE, params: { id: input.tripId }, scope: await readSessionScope(deps, input.userId, row.telegram_link_id),
    });
    if (decision.allow) return true;
  }
  return false;
}

async function portalUser(request: FastifyRequest, deps: PortalDependencies): Promise<PortalUser | null> {
  const raw = parseCookies(request.headers.cookie).kit_session;
  if (!raw) return null;
  const result = await deps.db.query<{
    id: string; display_name: string; given_name: string | null; given_name_asked_at: Date | null;
    provider_subject_digest: string | null; session_digest: string; session_id: string; session_created_at: Date;
    telegram_link_id: string | null; sign_in_method: string | null;
  }>(
    `SELECT u.id, u.display_name, u.given_name, u.given_name_asked_at, ui.provider_subject_digest, s.token_digest AS session_digest, s.id AS session_id, s.created_at AS session_created_at,
            s.telegram_link_id, s.sign_in_method
     FROM control_plane.web_sessions s
     JOIN control_plane.users u ON u.id = s.user_id AND u.status = 'active'
     LEFT JOIN control_plane.user_identities ui ON ui.user_id = u.id AND ui.provider = 'google'
     WHERE s.token_digest = ANY($1::text[]) AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [sessionDigests(raw)],
  );
  const row = result.rows[0];
  if (!row) return null;
  void deps.db.query("UPDATE control_plane.web_sessions SET last_seen_at = now() WHERE token_digest = $1", [row.session_digest]).catch(() => {});
  // Scoped when EITHER signal says so: a Telegram link minted it, or it is stored under the scoped digest.
  // A scoped session whose scope cannot be read has the empty scope, not a full one.
  const scoped = row.telegram_link_id !== null || row.session_digest === scopedSessionDigest(raw);
  const scope = scoped ? await readSessionScope(deps, row.id, row.telegram_link_id) : null;
  return {
    id: row.id,
    displayName: row.display_name,
    givenName: row.given_name,
    givenNameAsked: row.given_name_asked_at !== null,
    googleSubjectDigest: row.provider_subject_digest,
    sessionDigest: row.session_digest,
    sessionId: row.session_id,
    sessionCreatedAt: row.session_created_at,
    signInMethod: readSignInMethod(row.sign_in_method),
    scope,
  };
}

/**
 * `signInMethod` has no default on purpose: a caller that forgets it is a compile error, not a session of unknown method. It is stored in
 * `web_sessions.sign_in_method`, which the owner-only delete routes read to decide whether the session is a full one (sign-in-method.ts).
 */
async function createWebSession(client: pg.PoolClient, userId: string, ttlSeconds: number, signInMethod: SignInMethod, telegramLinkId: string | null = null) {
  const sessionToken = base64url(32);
  const csrf = base64url(24);
  // `telegramLinkId` is set only for a session a Telegram link minted, so that
  // unlinking (or the link ending any other way) can end that session too. Such
  // a session is SCOPED (portal-scope.ts) and is stored under the scoped digest,
  // which no older release can match: a rollback cannot widen it.
  await client.query(
    `INSERT INTO control_plane.web_sessions(id, user_id, token_digest, csrf_digest, expires_at, telegram_link_id, sign_in_method)
     VALUES ($1, $2, $3, $4, now() + ($5 * interval '1 second'), $6, $7)`,
    [opaque("wsess"), userId, telegramLinkId ? scopedSessionDigest(sessionToken) : sha256(sessionToken), sha256(csrf), ttlSeconds, telegramLinkId, signInMethod],
  );
  return { sessionToken, csrf };
}

function setWebSessionCookies(
  reply: FastifyReply, deps: PortalDependencies, session: { sessionToken: string; csrf: string },
  options: { embedded?: boolean } = {},
): void {
  const secure = deps.publicOrigin.startsWith("https://");
  const crossSite = options.embedded === true;
  reply.header("set-cookie", [
    cookie("kit_session", session.sessionToken, { maxAge: deps.sessionTtlSeconds, secure, crossSite }),
    cookie("kit_csrf", session.csrf, { maxAge: deps.sessionTtlSeconds, httpOnly: false, secure, crossSite }),
  ]);
}

/**
 * Expires BOTH variants. A cookie is identified by name, domain, path AND (for
 * the partitioned one) its partition, so a Lax expiry does not touch the
 * partitioned cookie a Mini App session set, and the other way round.
 */
function expiredSessionCookies(deps: PortalDependencies): string[] {
  const secure = deps.publicOrigin.startsWith("https://");
  const out = [cookie("kit_session", "", { maxAge: 0, secure }), cookie("kit_csrf", "", { maxAge: 0, httpOnly: false, secure })];
  if (secure) out.push(cookie("kit_session", "", { maxAge: 0, secure, crossSite: true }), cookie("kit_csrf", "", { maxAge: 0, httpOnly: false, secure, crossSite: true }));
  return out;
}

function clearWebSessionCookies(reply: FastifyReply, deps: PortalDependencies): void {
  reply.header("set-cookie", expiredSessionCookies(deps));
}

/** The page found itself in a frame on another site and says so; it can only ever weaken its own cookie. */
function embeddedRequest(body: Record<string, unknown>): boolean {
  return body.embedded === true;
}

/** An Origin that is present, is not the literal "null" of a sandboxed/opaque origin, and is ours. */
function originIsOurs(request: FastifyRequest, deps: PortalDependencies): boolean {
  const origin = request.headers.origin;
  return typeof origin === "string" && origin !== "null" && origin === deps.publicOrigin;
}

/**
 * The "Next time, open with Telegram" request: verified-initData material AND an
 * explicit consent flag, both in the SAME request as a credential. Anything
 * short of `consent === true` is not a request to link.
 */
function telegramLinkRequest(body: Record<string, unknown>): { initData: string } | null {
  const link = body.telegramLink;
  if (!link || typeof link !== "object") return null;
  const { initData, consent } = link as { initData?: unknown; consent?: unknown };
  return consent === true && typeof initData === "string" ? { initData } : null;
}

async function recordFunnelEvent(
  db: pg.Pool | pg.PoolClient,
  eventName: string,
  input: { outcome?: "success" | "failure"; userId?: string; tripId?: string } = {},
): Promise<void> {
  await db.query(
    `INSERT INTO control_plane.funnel_events(id, event_name, outcome, user_id, trip_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [opaque("event"), eventName, input.outcome ?? null, input.userId ?? null, input.tripId ?? null],
  );
}

async function authenticate(request: FastifyRequest, reply: FastifyReply, deps: PortalDependencies): Promise<PortalUser | null> {
  const user = await portalUser(request, deps);
  if (!user) { reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" }); return null; }
  return user;
}

/**
 * THE one place a Telegram-minted session is held to its scope (portal-scope.ts).
 * For a mutation it runs AFTER the Origin and CSRF checks, so a request that
 * would be refused for those reasons gets the same status whatever id it names:
 * a foreign link id and an unknown one cannot be told apart by the status.
 */
async function enforceScope(request: FastifyRequest, reply: FastifyReply, deps: PortalDependencies, user: PortalUser): Promise<boolean> {
  if (!user.scope) return true;
  const decision = await scopeDecision(deps.db, {
    routeKey: `${request.method} ${request.routeOptions.url ?? ""}`,
    params: (request.params && typeof request.params === "object" ? request.params : {}) as Record<string, unknown>,
    scope: user.scope,
  });
  if (!decision.allow) { reply.code(decision.status).send(decision.body); return false; }
  return true;
}

async function requireUser(request: FastifyRequest, reply: FastifyReply, deps: PortalDependencies): Promise<PortalUser | null> {
  const user = await authenticate(request, reply, deps);
  if (!user) return null;
  return (await enforceScope(request, reply, deps, user)) ? user : null;
}

/**
 * A state-changing request carries the session cookie, a CSRF header that matches it
 * AND - when the browser says where it came from - our own origin. A present Origin
 * that is not `web.public_origin` (including the literal "null") is refused: with the
 * Telegram Web cookie variant (SameSite=None) the cookie is no longer held back by
 * SameSite, so this is a second wall behind the CSRF token. A MISSING Origin keeps
 * today's behaviour (CSRF token only): non-browser clients and older browsers do not send it.
 */
function originRefused(request: FastifyRequest, deps: PortalDependencies): boolean {
  const origin = request.headers.origin;
  return origin !== undefined && origin !== deps.publicOrigin;
}

/**
 * True when the browser says this request was started by a page on another SITE (`Sec-Fetch-Site: cross-site`). Only for a GET that
 * changes state and so has no CSRF token to carry (the Connect Google Photos start). `same-origin`, `same-site` and `none` (typed in
 * the address bar, a bookmark) pass, and so does an absent header (older browsers, non-browser clients): this is a second wall, like
 * the Origin check in `requireMutation`, not an authentication.
 */
function crossSiteRequest(request: FastifyRequest): boolean {
  const header = request.headers["sec-fetch-site"];
  return typeof header === "string" && header.trim().toLowerCase() === "cross-site";
}

async function requireMutation(request: FastifyRequest, reply: FastifyReply, deps: PortalDependencies): Promise<PortalUser | null> {
  const user = await authenticate(request, reply, deps);
  if (!user) return null;
  if (originRefused(request, deps)) {
    reply.code(403).send({ error: "ORIGIN_INVALID" });
    return null;
  }
  const cookies = parseCookies(request.headers.cookie);
  const csrfHeader = request.headers["x-csrf-token"];
  if (typeof csrfHeader !== "string" || !cookies.kit_csrf || !safeEqual(csrfHeader, cookies.kit_csrf)) {
    reply.code(403).send({ error: "CSRF_INVALID" });
    return null;
  }
  const session = await deps.db.query<{ csrf_digest: string }>(
    "SELECT csrf_digest FROM control_plane.web_sessions WHERE token_digest = ANY($1::text[]) AND revoked_at IS NULL AND expires_at > now()",
    [sessionDigests(cookies.kit_session ?? "")],
  );
  if (!session.rows[0] || !safeEqual(session.rows[0].csrf_digest, sha256(csrfHeader))) {
    reply.code(403).send({ error: "CSRF_INVALID" });
    return null;
  }
  return (await enforceScope(request, reply, deps, user)) ? user : null;
}

async function membership(deps: PortalDependencies, tripId: string, userId: string) {
  const result = await deps.db.query<{ role: string; dashboard_access: boolean; runtime_access: boolean }>(
    `SELECT role, dashboard_access, runtime_access FROM control_plane.trip_memberships
     WHERE trip_id = $1 AND user_id = $2 AND status = 'active'`,
    [tripId, userId],
  );
  return result.rows[0] ?? null;
}

// Trip states a terminally failed build can be retried from: `retryProvision`'s own RETRYABLE_STATES, minus
// `intake_confirmed` (a trip there has no live build to retry: it is asked to request provisioning instead).
const RETRY_FROM_STATES = new Set(["planned", "provisioning_approved", "provisioning", "ready_private"]);

function nextAction(state: string, planStatus?: string | null, jobState?: string | null, runtimeReady = false, canRetry = true): string {
  if (state === "draft" || state === "intake_in_progress") return "continue_interview";
  if (state === "intake_confirmed") return "request_provisioning";
  // The organizer's own next move, not a wait on someone else.
  if (planStatus === "pending_approval") return "review_plan";
  // The build gave up after its attempts (worker `_fail`): the organizer can ask for it again (POST .../provisioning-retry).
  // Never for a retired (torn-down) or suspended trip: a rebuild must not be offered where the route refuses it.
  if (jobState === "failed" && canRetry && RETRY_FROM_STATES.has(state)) return "retry_provisioning";
  if (["queued", "leased", "running"].includes(jobState ?? "")) return "track_provisioning";
  if (state === "ready_private" || state === "active") return runtimeReady ? "open_trip" : "view_status";
  if (state === "completed" || state === "sealed") return "view_trip";
  return "view_status";
}

/**
 * What a session may be told about the Telegram links on a card: a FULL session gets the Unlinked accounts
 * (Restore) and every label; a Telegram-minted one gets neither, except the label of its own account.
 */
function linkView(user: PortalUser): { restorable: boolean; labels: LabelVisibility } {
  return user.scope ? { restorable: false, labels: { ownDigest: user.scope.telegramDigest } } : { restorable: true, labels: "all" };
}

async function tripDetail(deps: PortalDependencies, tripId: string, userId: string, opts: { restorable?: boolean; labels?: LabelVisibility } = {}) {
  const tripResult = await deps.db.query<{
    id: string; title: string | null; destination_label: string | null; start_date: string | null; end_date: string | null;
    trip_type: string | null; lifecycle_state: string; slug: string; suspended: boolean; role: string; dashboard_access: boolean; runtime_access: boolean;
  }>(
    `SELECT t.id, t.title, t.destination_label, t.start_date::text, t.end_date::text, t.trip_type,
            t.lifecycle_state, t.slug, (t.suspended_at IS NOT NULL) AS suspended, m.role, m.dashboard_access, m.runtime_access
     FROM control_plane.trips t JOIN control_plane.trip_memberships m ON m.trip_id = t.id
     WHERE t.id = $1 AND m.user_id = $2 AND m.status = 'active'`,
    [tripId, userId],
  );
  const trip = tripResult.rows[0];
  if (!trip) return null;
  const [planResult, sessionResult, routeResult, invitesResult, pausedSessionId] = await Promise.all([
    deps.db.query<{ id: string; status: string; digest: string; release_id: string | null; job_state: string | null; safe_error_code: string | null }>(
      `SELECT p.id, p.status, p.digest, p.release_id, j.state AS job_state, j.safe_error_code
       FROM control_plane.plans p
       LEFT JOIN control_plane.jobs j ON j.plan_id = p.id
       WHERE p.trip_id = $1 ORDER BY p.created_at DESC LIMIT 1`, [tripId]),
    deps.db.query<{ id: string; state: string }>("SELECT id, state FROM control_plane.intake_sessions WHERE trip_id = $1 ORDER BY created_at DESC LIMIT 1", [tripId]),
    deps.db.query<{ state: string }>("SELECT state FROM control_plane.runtime_routes WHERE trip_id = $1", [tripId]),
    deps.db.query<{ id: string; intended_display_name: string; runtime_username: string; state: string; expires_at: Date; created_at: Date }>(
      "SELECT id, intended_display_name, runtime_username, state, expires_at, created_at FROM control_plane.site_invites WHERE trip_id = $1 ORDER BY created_at DESC", [tripId]),
    // Only a trip still being interviewed can be paused; a built one never is, whatever sessions it holds.
    trip.lifecycle_state === "draft" || trip.lifecycle_state === "intake_in_progress" ? pausedInterviewSessionId(deps.db, tripId) : Promise.resolve(null),
  ]);
  const plan = planResult.rows[0];
  const runtimeReady = routeResult.rows[0]?.state === "ready";
  // Who is on the trip, for the organizer's "remove member". The handle is the
  // membership id, never a user id. `removable` is the server's own answer so
  // the page does not re-derive the rules (not yourself; owners only by an
  // owner; never the last owner/organizer).
  const memberRows = trip.dashboard_access ? await deps.db.query<{
    id: string; user_id: string; display_name: string; role: string; runtime_username: string | null;
  }>(
    `SELECT m.id, m.user_id, u.display_name, m.role,
            (SELECT i.runtime_username FROM control_plane.site_invites i
              WHERE i.trip_id = m.trip_id AND i.redeemed_by = m.user_id AND i.state = 'redeemed'
              ORDER BY i.redeemed_at DESC LIMIT 1) AS runtime_username
       FROM control_plane.trip_memberships m JOIN control_plane.users u ON u.id = m.user_id
      WHERE m.trip_id = $1 AND m.status = 'active'
        -- a secondary organizer (#523) is listed, and removed, as one: not as a member the dashboard counts as an organizer
        AND NOT EXISTS (SELECT 1 FROM control_plane.trip_secondary_organizers so WHERE so.trip_id = m.trip_id AND so.user_id = m.user_id)
      ORDER BY m.created_at, m.id`, [tripId]) : { rows: [] };
  const isOrganizerSide = (role: string) => role === "owner" || role === "organizer";
  const members = memberRows.rows.map((row) => {
    const others = memberRows.rows.filter((other) => other.user_id !== row.user_id);
    const removable = trip.dashboard_access && isOrganizerSide(trip.role) && row.user_id !== userId
      && !(row.role === "owner" && (trip.role !== "owner" || !others.some((other) => other.role === "owner")))
      && !(isOrganizerSide(row.role) && !others.some((other) => isOrganizerSide(other.role)));
    return { id: row.id, displayName: row.display_name, role: row.role, runtimeUsername: row.runtime_username, you: row.user_id === userId, removable };
  });
  return {
    id: trip.id,
    title: shownTripName(trip),
    destination: trip.destination_label,
    startDate: trip.start_date,
    endDate: trip.end_date,
    tripType: trip.trip_type ?? "other",
    lifecycleState: trip.lifecycle_state,
    nextAction: nextAction(trip.lifecycle_state, plan?.status, plan?.job_state, runtimeReady, !trip.suspended && !trip.slug.startsWith(RETIRED_SLUG_PREFIX)),
    permissions: {
      role: trip.role,
      dashboard: trip.dashboard_access,
      runtime: trip.runtime_access,
      invite: trip.role === "owner" || trip.role === "organizer",
      requestProvisioning: trip.role === "owner",
    },
    // `paused` (#513): the session closed for idleness and nothing else holds the trip, so the page offers a NEW
    // link rather than "Continue in Telegram" to a chat that has stopped listening. Read from the one definition
    // `issueEnrollment` and `replaceEnrollment` share, so what the page offers is what the routes will accept.
    interview: sessionResult.rows[0]
      ? { sessionId: sessionResult.rows[0].id, state: sessionResult.rows[0].state, paused: pausedSessionId !== null }
      : null,
    provisioning: plan ? {
      planId: plan.id, planStatus: plan.status, jobState: plan.job_state,
      releaseId: plan.release_id, digest: plan.digest, safeErrorCode: plan.safe_error_code,
    } : null,
    runtimeReady,
    members,
    // Which Telegram accounts can open THIS trip as the viewer: the card's
    // linked / not-linked icon and its ⋮ menu's Unlink entries.
    telegram: {
      links: (await telegramLinksByTrip(deps.db, userId, [tripId], opts.labels)).get(tripId) ?? [],
      // Unlinked accounts the owner may Restore. A FULL session only (the caller decides): a Telegram-minted
      // session is never told which accounts were Unlinked, because it cannot restore one (portal-scope.ts).
      ...(opts.restorable ? { unlinked: (await unlinkedTelegramLinksByTrip(deps.db, userId, [tripId])).get(tripId) ?? [] } : {}),
      // Telegram groups (#690): present for an organizer-side viewer with dashboard access on a FULL session (the three routes
      // answer 403 to a scoped one), so the page never offers a button that will fail. `owner` is who may read and Unlink them.
      ...(opts.restorable && trip.dashboard_access && isOrganizerSide(trip.role) ? { groups: { owner: trip.role === "owner" } } : {}),
    },
    // The WhatsApp section (spec 625): present ONLY when this deployment has a number, the trip's `whatsapp` switch is on,
    // the viewer runs the trip AND the session can use the routes behind it. A Telegram-minted (scoped) session gets 403 on all
    // three, and `opts.restorable` is exactly "a full session" (the caller's own gate for Restore), so it is the same condition:
    // a page must not offer buttons that will fail. Absent otherwise, so a trip with the switch off shows no trace of the feature (AC-6).
    ...(opts.restorable && deps.whatsapp && trip.dashboard_access && isOrganizerSide(trip.role) && (await featureEnabled(deps.db, tripId, WHATSAPP_SWITCH))
      ? { whatsapp: { number: deps.whatsapp.number, owner: trip.role === "owner" } }
      : {}),
    // Secondary organizers (#523), named for the MAIN organizer's page only: an owner on a full session. A Telegram-minted session
    // is never handed this list (it cannot remove anyone, and the names are display data of other people).
    ...(opts.restorable && trip.dashboard_access && trip.role === "owner"
      ? { secondaryOrganizers: await listSecondaryOrganizers(deps.db, tripId) }
      : {}),
    invites: invitesResult.rows.map((invite) => ({
      id: invite.id, displayName: invite.intended_display_name, runtimeUsername: invite.runtime_username,
      status: invite.state === "unused" && invite.expires_at.getTime() < Date.now() ? "expired" : invite.state,
      expiresAt: invite.expires_at.toISOString(), createdAt: invite.created_at.toISOString(),
    })),
  };
}

/**
 * What a member WITHOUT dashboard access may see of a trip in their list: the
 * trip's name, place, dates, their own permissions and whether it can be
 * opened. Nothing of the organizer's workbench — invitees' names and usernames,
 * invite ids, plan id/digest/status, the interview session, the lifecycle —
 * which `tripDetail` carries for the people who run the trip.
 */
async function memberTripSummary(deps: PortalDependencies, tripId: string, userId: string, labels?: LabelVisibility) {
  const result = await deps.db.query<{
    id: string; title: string | null; destination_label: string | null; start_date: string | null; end_date: string | null;
    role: string; dashboard_access: boolean; runtime_access: boolean; runtime_ready: boolean;
  }>(
    `SELECT t.id, t.title, t.destination_label, t.start_date::text, t.end_date::text, m.role, m.dashboard_access, m.runtime_access,
            EXISTS (SELECT 1 FROM control_plane.runtime_routes r WHERE r.trip_id = t.id AND r.state = 'ready') AS runtime_ready
       FROM control_plane.trips t JOIN control_plane.trip_memberships m ON m.trip_id = t.id
      WHERE t.id = $1 AND m.user_id = $2 AND m.status = 'active'`,
    [tripId, userId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    title: shownTripName(row),
    destination: row.destination_label,
    startDate: row.start_date,
    endDate: row.end_date,
    permissions: { role: row.role, dashboard: false, runtime: row.runtime_access, invite: false, requestProvisioning: false },
    runtimeReady: row.runtime_ready,
    telegram: { links: (await telegramLinksByTrip(deps.db, userId, [tripId], labels)).get(tripId) ?? [] },
  };
}

/**
 * The link a code travels in. `me` opens a chat with the deployment's number with the code already written; `group`
 * opens WhatsApp's share screen, because a link cannot target a group. The sentence round the code is in the person's
 * language; the relay reads only the token.
 */
export function whatsappLink(kind: "me" | "group", number: string, code: string, language: "he" | "en"): string {
  const text = kind === "me"
    ? (language === "he" ? `הקוד שלי ל-Kinerary: ${code}` : `My Kinerary code: ${code}`)
    : (language === "he" ? `הקוד לחיבור הקבוצה ל-Kinerary: ${code}` : `Connect this group to Kinerary: ${code}`);
  return kind === "me"
    ? `https://wa.me/${encodeURIComponent(number)}?text=${encodeURIComponent(text)}`
    : `https://wa.me/?text=${encodeURIComponent(text)}`;
}

export function registerPortalRoutes(app: FastifyInstance, deps: PortalDependencies): void {
  // Every route registered below must have a scope policy (portal-scope.ts), or
  // the app does not boot: a route that forgot would fail only for a Telegram
  // session, which is exactly the session nobody tests by hand.
  const registered: string[] = [];
  let collecting = true;
  app.addHook("onRoute", (route) => {
    if (!collecting) return;
    for (const method of ([] as string[]).concat(route.method)) {
      if (method !== "HEAD" && method !== "OPTIONS") registered.push(`${method} ${route.url}`);
    }
  });
  registerPortalRouteHandlers(app, deps);
  collecting = false;
  // Sign-up and reset work happens after the response; closing the app waits for it.
  app.addHook("onClose", async () => { await portalMailIdle(); });
  assertEveryRouteIsClassified(registered);
}

function registerPortalRouteHandlers(app: FastifyInstance, deps: PortalDependencies): void {
  app.post("/v1/events", async (request, reply) => {
    const event = (request.body as Record<string, unknown>)?.event;
    if (event !== "landing_cta") return reply.code(400).send({ error: "INVALID_REQUEST" });
    await recordFunnelEvent(deps.db, "landing_cta");
    return reply.code(202).send({ accepted: true });
  });

  app.get("/v1/auth/capabilities", async () => ({
    google: Boolean(deps.google),
    // The PUBLIC OAuth client ID the page needs to draw Google's button; present exactly when `google` is true.
    ...(deps.google ? { googleClientId: deps.google.clientId } : {}),
    emailPassword: true,
    // Whether the portal can send the verification / reset message at all. False renders "Sign-up isn't open yet".
    emailSignUp: Boolean(deps.mailer),
    telegramMiniApp: Boolean(deps.telegramMiniApp?.enabled()),
  }));

  // Bound both expensive credential checks and limiter memory. Use the socket
  // peer from Fastify (trustProxy is off), never caller-supplied forwarding.
  type Attempts = Map<string, { count: number; expiresAt: number }>;
  const loginAttempts: Attempts = new Map();
  const accountAttempts: Attempts = new Map();
  // Mini App launches and the trip-password route get limiters of their own, so
  // a flood against one cannot spend another's allowance. The per-person and
  // per-account maps are only ever keyed AFTER the thing being keyed has been
  // verified to exist (a signed initData, a credential row): keyed earlier, any
  // caller could fill the 1024 slots with junk and lock everyone else out.
  const miniAppIpAttempts: Attempts = new Map();
  const miniAppUserAttempts: Attempts = new Map();
  const passwordIpAttempts: Attempts = new Map();
  const passwordAccountAttempts: Attempts = new Map();
  function admitLogin(attempts: Attempts, key: string, limit: number): boolean {
    const now = Date.now();
    for (const [storedKey, entry] of attempts) if (entry.expiresAt <= now) attempts.delete(storedKey);
    const previous = attempts.get(key);
    if ((previous && previous.count >= limit) || (!previous && attempts.size >= 1024)) return false;
    attempts.set(key, { count: (previous?.count ?? 0) + 1, expiresAt: previous?.expiresAt ?? now + 60_000 });
    return true;
  }
  app.post("/v1/auth/email-password", async (request, reply) => {
    if (!admitLogin(loginAttempts, request.ip, 100)) {
      return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    }
    // A login creates only a session, never an account or a credential.
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body.email !== "string" || body.email.length > 254 ||
        typeof body.password !== "string" || body.password.length > 1024) {
      return reply.code(401).send({ error: "INVALID_CREDENTIALS" });
    }
    // Same-origin forms do not require a pre-existing session's CSRF token,
    // but must not let another origin force the browser into a chosen account.
    if (request.headers.origin && request.headers.origin !== deps.publicOrigin) {
      return reply.code(403).send({ error: "ORIGIN_INVALID" });
    }
    if (!admitLogin(accountAttempts, sha256(body.email.trim().toLowerCase()), 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    }
    const result = await verifyPasswordLogin(deps.db, body);
    if (!result.ok) return reply.code(401).send({ error: "INVALID_CREDENTIALS" });
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query("SELECT id FROM control_plane.users WHERE id = $1 AND status = 'active' FOR SHARE", [result.identity.providerSubjectId]);
      if (!user.rows[0]) { await client.query("ROLLBACK"); return reply.code(401).send({ error: "INVALID_CREDENTIALS" }); }
      const session = await createWebSession(client, user.rows[0].id, deps.sessionTtlSeconds, "password");
      await client.query("COMMIT");
      setWebSessionCookies(reply, deps, session, { embedded: embeddedRequest(body) });
      // Announcements: remember the address this organizer just signed in with (encrypted; organizers only). Not awaited, and its
      // failure is not the sign-in's.
      if (deps.captureOrganizerAddress) { const capture = deps.captureOrganizerAddress; const who = String(user.rows[0].id); const address = body.email; void (async () => capture(who, address))().catch(() => {}); }
      return { appPath: validatedReturnTo(body.returnTo) };
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  });

  // ── Email sign-up, verification and password reset (portal-email-auth.ts) ──
  //
  //   POST /v1/auth/sign-up          { email, returnTo?, language? }  202 { status: "check_your_email" }  (no password, no name: both are chosen at verification)
  //   POST /v1/auth/verify-email     { token, password, displayName }  200 { appPath } + session cookies | 400 TOKEN_INVALID | 400 PASSWORD_TOO_SHORT | 400 INVALID_NAME | 409 ACCOUNT_EXISTS
  //   POST /v1/auth/password/forgot  { email, language? }      202 { status: "check_your_email" }
  //   POST /v1/auth/password/reset   { token, password }       200 { appPath } + session cookies | 400 TOKEN_INVALID
  //
  // All four are `open` (portal-scope.ts): none reads the session cookie, so a
  // Telegram-scoped session gets no more and no less from them than a stranger;
  // the emailed token is the whole authority. Sign-up and forgot answer 503
  // SIGN_UP_UNAVAILABLE without a mailer, and answer 202 identically for an
  // address that has an account and one that has not (the work follows the
  // response; see portal-email-auth.ts). Every one is `no-store` and needs our
  // own Origin, like /v1/auth/password: verify and reset SIGN SOMEBODY IN, so a
  // page on another site must not be able to post a token it holds.
  const signUpIpAttempts: Attempts = new Map();
  const forgotIpAttempts: Attempts = new Map();
  const emailTokenIpAttempts: Attempts = new Map();
  /**
   * The per-IP counter for these routes. Unlike `admitLogin` it never refuses a caller because the map is
   * full: a fixed-size map that fails closed is filled with junk keys by whoever has enough addresses and
   * then locks out everyone (boundary review M2). At capacity it forgets the oldest entry instead, so memory
   * stays bounded and a flood can only rotate through its own addresses. What a flood can send is bounded by
   * the persistent budgets in portal-email-auth.ts, not by this map.
   */
  const admitEmailIp = (attempts: Attempts, key: string, limit: number): boolean => {
    const now = Date.now();
    for (const [storedKey, entry] of attempts) if (entry.expiresAt <= now) attempts.delete(storedKey);
    const previous = attempts.get(key);
    if (previous && previous.count >= limit) return false;
    if (!previous && attempts.size >= 1024) attempts.delete(attempts.keys().next().value as string);
    attempts.set(key, { count: (previous?.count ?? 0) + 1, expiresAt: previous?.expiresAt ?? now + 60_000 });
    return true;
  };
  const emailAuthLog = (line: string) => (deps.emailAuthLog ?? ((l: string) => process.stderr.write(`${l}\n`)))(line);
  const emailAuthContext = (mailer: Mailer): EmailAuthContext => ({ db: deps.db, mailer, publicOrigin: deps.publicOrigin, log: emailAuthLog });
  const jsonBody = (request: FastifyRequest): Record<string, unknown> =>
    request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};
  /** The page's own `returnTo`, kept only if it is a path the migration's CHECK also accepts. */
  const storableReturnTo = (value: unknown): string => {
    const path = validatedReturnTo(value);
    return /^\/[A-Za-z0-9/_?=&.#%-]*$/.test(path) ? path : "/trips";
  };

  app.post("/v1/auth/sign-up", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!deps.mailer) return reply.code(503).send({ error: "SIGN_UP_UNAVAILABLE" });
    if (!admitEmailIp(signUpIpAttempts, request.ip, 20)) return reply.header("retry-after", "60").code(429).send({ error: "SIGN_UP_RATE_LIMITED" });
    if (!originIsOurs(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
    const body = jsonBody(request);
    // There is deliberately no password and no name here: a `password` or `displayName` in the body is ignored,
    // never stored, never mailed. The person chooses both on the page the emailed link opens (portal-email-auth.ts).
    // One spelling of the address (strict ASCII, lower-cased) for the digest, the budget and the mail's `to`.
    // The per-address budget is persistent and lives in the database (portal-email-auth.ts), not in a map here.
    const email = normalizeEmail(body.email);
    if (email === null) return reply.code(400).send({ error: "INVALID_EMAIL" });
    const input = {
      email,
      returnTo: storableReturnTo(body.returnTo ?? body.return_to), language: pickLanguage(body.language, request.headers["accept-language"]),
    };
    const ctx = emailAuthContext(deps.mailer);
    runInBackground(() => startSignUp(ctx, input), (error) =>
      emailAuthLog(structuredLog("error", "email_auth.sign_up_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })));
    return reply.code(202).send({ status: "check_your_email" });
  });

  app.post("/v1/auth/verify-email", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!admitEmailIp(emailTokenIpAttempts, request.ip, 30)) return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    if (!originIsOurs(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
    const body = jsonBody(request);
    if (typeof body.password !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    // Before the token is touched: a typo in the password or the name must not burn the link.
    if (body.password.length < PASSWORD_MIN_LENGTH) return reply.code(400).send({ error: "PASSWORD_TOO_SHORT" });
    if (body.password.length > PASSWORD_MAX_LENGTH) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const displayName = cleanDisplayName(body.displayName);
    if (displayName === null) return reply.code(400).send({ error: "INVALID_NAME" });
    // Hashed before the transaction, so a bad token costs the same scrypt and no row lock is held meanwhile.
    const passwordHash = await hashPassword(body.password);
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      const result = await consumeSignUpToken(client, body.token, passwordHash, displayName);
      if (!result.ok) {
        // Commit: a spent token stays spent, even when the address turned out to have an account already.
        await client.query("COMMIT");
        return reply.code(result.error === "ACCOUNT_EXISTS" ? 409 : 400).send({ error: result.error });
      }
      const session = await createWebSession(client, result.userId, deps.sessionTtlSeconds, "email_link");
      await client.query("COMMIT");
      setWebSessionCookies(reply, deps, session);
      return { appPath: validatedReturnTo(result.returnTo) };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    } finally { client.release(); }
  });

  app.post("/v1/auth/password/forgot", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!deps.mailer) return reply.code(503).send({ error: "SIGN_UP_UNAVAILABLE" });
    if (!admitEmailIp(forgotIpAttempts, request.ip, 20)) return reply.header("retry-after", "60").code(429).send({ error: "SIGN_UP_RATE_LIMITED" });
    if (!originIsOurs(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
    const body = jsonBody(request);
    const email = normalizeEmail(body.email);
    if (email === null) return reply.code(400).send({ error: "INVALID_EMAIL" });
    const input = { email, language: pickLanguage(body.language, request.headers["accept-language"]) };
    const ctx = emailAuthContext(deps.mailer);
    runInBackground(() => startPasswordReset(ctx, input), (error) =>
      emailAuthLog(structuredLog("error", "email_auth.password_reset_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })));
    return reply.code(202).send({ status: "check_your_email" });
  });

  app.post("/v1/auth/password/reset", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!admitEmailIp(emailTokenIpAttempts, request.ip, 30)) return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    if (!originIsOurs(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
    const body = jsonBody(request);
    if (typeof body.token !== "string" || typeof body.password !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    // Before the token is touched: a typo in the new password must not burn the link.
    if (body.password.length < PASSWORD_MIN_LENGTH) return reply.code(400).send({ error: "PASSWORD_TOO_SHORT" });
    if (body.password.length > PASSWORD_MAX_LENGTH) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const passwordHash = await hashPassword(body.password);
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      const result = await consumePasswordReset(client, body.token, passwordHash);
      if (!result.ok) { await client.query("ROLLBACK"); return reply.code(400).send({ error: result.error }); }
      const session = await createWebSession(client, result.userId, deps.sessionTtlSeconds, "password_reset");
      await client.query("COMMIT");
      setWebSessionCookies(reply, deps, session);
      return { appPath: "/trips" };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    } finally { client.release(); }
  });

  // ── Telegram Mini App sign-in (#442) ──────────────────────────────────────
  //
  // POST /v1/auth/telegram-mini-app  { initData, tripId? }
  //
  //   200 { kind: "session", appPath, notice? }  + the ordinary session cookies
  //   200 { kind: "choose", trips, notice? }     no cookie, no user ids
  //   401 { error: "TELEGRAM_NOT_LINKED", fallback: "trip_password" | "none", tripId? }
  //   401 { error: "TELEGRAM_INIT_DATA_INVALID" }   ONE code for every verification failure
  //   400 INVALID_REQUEST (a tripId that is not shaped like one) · 403 ORIGIN_INVALID
  //   415 · 429 · 503 (feature off)
  //
  // Everything is `private, no-store`. The order below is the security design:
  // cheap structural gates first (feature, per-IP budget, Origin, content type —
  // all in onRequest, before the body is even parsed), then ONE HMAC, and only
  // then anything keyed on the person.
  const miniAppLog = (line: string) => (deps.telegramMiniApp?.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(line);
  app.post("/v1/auth/telegram-mini-app", {
    // initData is capped at 4096 bytes; a body that cannot hold one is not one.
    bodyLimit: 65536,
    onRequest: async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      if (!deps.telegramMiniApp?.enabled()) return reply.code(503).send({ error: "TELEGRAM_MINI_APP_UNAVAILABLE" });
      if (!admitLogin(miniAppIpAttempts, request.ip, 100)) {
        return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
      }
      // A login-CSRF vector: another site could otherwise post a victim's own
      // initData (or an attacker's) from the victim's browser. Missing and the
      // literal "null" (sandboxed iframes, file:, redirects) are refused too.
      if (!originIsOurs(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
      if (!/^application\/json(?:\s*;.*)?$/i.test(String(request.headers["content-type"] ?? ""))) {
        return reply.code(415).send({ error: "UNSUPPORTED_MEDIA_TYPE" });
      }
    },
  }, async (request, reply) => {
    const cfg = deps.telegramMiniApp!;
    const body = request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};
    // Only `initData`, the signed string, is ever read. Not initDataUnsafe, not a
    // user object, not a query parameter.
    const verified = verifyMiniAppInitData(body.initData, cfg.botToken, { maxAgeSeconds: cfg.maxAgeSeconds });
    if (!verified.ok) {
      miniAppLog(structuredLog("warn", "mini_app.init_data_rejected", { reason: verified.reason }));
      return reply.code(401).send({ error: "TELEGRAM_INIT_DATA_INVALID" });
    }
    const launch: VerifiedInitData = verified.data;
    // Keyed by a hash of the id and held in memory only; reachable solely with a
    // signature Telegram made, so junk cannot fill the map.
    if (!admitLogin(miniAppUserAttempts, sha256(`miniapp:${launch.telegramUserId}`), 20)) {
      return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    }
    let requestedTripId: string | null = null;
    if (body.tripId !== undefined && body.tripId !== null) {
      if (typeof body.tripId !== "string" || !TRIP_ID_PATTERN.test(body.tripId)) return reply.code(400).send({ error: "INVALID_REQUEST" });
      requestedTripId = body.tripId;
    }
    const incoming = parseCookies(request.headers.cookie).kit_session;
    const revokeIncoming = async (client: pg.PoolClient) => {
      // A verified launch replaces whatever session this WebView already held:
      // on a shared device the previous person must not stay signed in behind it.
      if (incoming) await client.query("UPDATE control_plane.web_sessions SET revoked_at = now() WHERE token_digest = ANY($1::text[]) AND revoked_at IS NULL", [sessionDigests(incoming)]);
    };
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      const outcome = await resolveMiniAppLaunch(client, launch, requestedTripId);
      if (outcome.kind === "session") {
        if (!(await claimSessionSlot(client, launch, cfg.maxAgeSeconds))) {
          // The launch has minted its allowance. Same answer as any other bad initData.
          await client.query("ROLLBACK");
          miniAppLog(structuredLog("warn", "mini_app.init_data_rejected", { reason: "REPLAY_CAP" }));
          return reply.code(401).send({ error: "TELEGRAM_INIT_DATA_INVALID" });
        }
        const used = await recordLinkSignIn(client, outcome.target.linkKind, outcome.target.linkId, launch.name);
        if (!used) {
          await client.query("ROLLBACK");
          return reply.code(401).send({ error: "TELEGRAM_NOT_LINKED", fallback: "none" });
        }
        const session = await createWebSession(client, outcome.target.userId, deps.sessionTtlSeconds, "telegram", outcome.target.linkId);
        // First use of this link: tell the account owner's OWN chats (not the signer).
        const noticesQueued = used.first
          ? await enqueueSignInNotice(client, {
            signerTelegramId: launch.telegramUserId, userId: outcome.target.userId, accountName: outcome.target.userDisplayName,
            linkKind: outcome.target.linkKind, tripTitle: outcome.target.tripTitle,
          })
          : 0;
        await revokeIncoming(client);
        await client.query("COMMIT");
        setWebSessionCookies(reply, deps, session, { embedded: embeddedRequest(body) });
        miniAppLog(structuredLog("info", "mini_app.sign_in", { outcome: "session", link_kind: outcome.target.linkKind, first_use: used.first, notices_queued: noticesQueued }));
        return { kind: "session", appPath: outcome.target.appPath, ...(outcome.notice ? { notice: outcome.notice } : {}) };
      }
      await revokeIncoming(client);
      await client.query("COMMIT");
      if (incoming) clearWebSessionCookies(reply, deps);
      miniAppLog(structuredLog("info", "mini_app.sign_in", { outcome: outcome.kind }));
      if (outcome.kind === "choose") return { kind: "choose", trips: outcome.trips, ...(outcome.notice ? { notice: outcome.notice } : {}) };
      return reply.code(401).send({ error: "TELEGRAM_NOT_LINKED", fallback: outcome.fallback, ...(outcome.tripId ? { tripId: outcome.tripId } : {}) });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  // Ends one Telegram link — one TRIP's link — of the signed-in user's own, with
  // the sessions it opened. The trip card (GET /v1/trips) says which links exist;
  // this is the ⋮ menu's Unlink. Any signed-in user, member or organizer.
  app.delete("/v1/account/telegram-links/:linkId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const linkId = (request.params as { linkId?: string }).linkId ?? "";
    if (!(await unlinkTelegramLink(deps.db, user.id, linkId))) return reply.code(404).send({ error: "NOT_FOUND" });
    return { status: "unlinked" };
  });

  // The trip card's "Restore": brings back a Telegram account the signed-in owner or organizer Unlinked,
  // with no Telegram round trip (telegram-link-token.ts, restoreTelegramLink). Policy "account": a session a
  // Telegram link minted gets 403 before this handler runs, because restoring is minting a way in. Origin and
  // CSRF as for every mutation. Refused alike (404) for a link that is not theirs, does not exist, is not an
  // owner Unlink, is already back, or is on a trip they do not run.
  const restoreAttempts: Attempts = new Map();
  app.post("/v1/account/telegram-links/:linkId/restore", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    if (!admitLogin(restoreAttempts, user.id, 20)) {
      return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
    }
    const linkId = (request.params as { linkId?: string }).linkId ?? "";
    const restored = await restoreTelegramLink(deps.db, { userId: user.id, linkId });
    if (!restored.ok) return reply.code(404).send({ error: "NOT_FOUND" });
    return { status: "restored" };
  });

  // ── Sign in with Google (Google Identity Services, ID-token flow) ──
  //
  //   GET  /v1/auth/google/nonce                                   200 { nonce } + the kit_gnonce cookie (see SINGLE USE below)
  //   POST /v1/auth/google  { credential, returnTo?, embedded? }  200 { appPath } + session cookies
  //                         | 401 GOOGLE_SIGN_IN_FAILED | 401 GOOGLE_USE_EMAIL_SIGN_UP | 403 ORIGIN_INVALID | 429 SIGN_IN_RATE_LIMITED | 503 GOOGLE_SIGN_IN_UNAVAILABLE
  //
  // Sign-up and sign-in in one. Policy `open` (portal-scope.ts): it never reads the session cookie. `credential`
  // is the signed ID token the page's Google button yields. Origin must be ours (a page on another site must not be
  // able to post a token it holds and sign the visitor in: login CSRF), the IP is rate-limited BEFORE the token is
  // looked at, and the answer is `no-store`. EVERY failure to establish who Google says this is, whatever the cause
  // (garbage, bad signature, wrong audience or issuer, expired, no verified address, a suspended account), is the
  // same 401 GOOGLE_SIGN_IN_FAILED, so the route tells a caller nothing about which part was wrong. The cause goes to
  // the log as a reason CODE only: never the token, never the address.
  //
  // SINGLE USE, AND BOUND TO THE BROWSER THAT ASKED. A signed ID token is a bearer credential that stays valid for
  // about an hour, and it is readable (it is a JWT), so one that leaks (a log, a proxy, a screenshot) could be posted
  // by anyone. So the page first calls GET /v1/auth/google/nonce: the server makes a secret `<issued-at>.<random>`,
  // sets it in a short-lived HttpOnly cookie scoped to /v1/auth/google, and returns only its SHA-256 as the `nonce`
  // the page hands Google. Google puts that nonce in the token. The POST accepts the token only if
  //   1. SHA-256(cookie) equals the token's nonce (a leaked token shows the hash, not the secret, and an attacker
  //      cannot forge the cookie from the token), and
  //   2. the issue time inside the cookie is at most 5 minutes old (it is covered by that hash, so it cannot be
  //      edited without invalidating the token: no HMAC key or server-side record of issued nonces is needed), and
  //   3. the nonce is not yet in control_plane.google_signin_nonces. It is SPENT there, inside the sign-in
  //      transaction, by INSERT ... ON CONFLICT DO NOTHING; no row inserted means a replay (NONCE_REPLAYED), so a
  //      captured token+cookie pair works once, even from the browser that holds the cookie. Clearing the cookie is
  //      only a courtesy; it is not what makes the nonce single-use.
  // A refusal that proves nothing about the cookie (bad token, mismatched nonce, a foreign Origin) leaves the cookie
  // alone, so another tab's attempt in the same browser is not broken by it; only a request whose nonce matched the
  // cookie clears it. Rows are kept until 10 minutes after issue, longer than the 5 minutes they could be accepted
  // for, and the next sign-in deletes the expired ones. A failed sign-in transaction rolls the spend back.
  const googleIpAttempts: Attempts = new Map();
  const googleNonceIpAttempts: Attempts = new Map();
  const nonceCookie = (value: string, maxAge: number) =>
    cookie(GOOGLE_NONCE_COOKIE, value, { maxAge, secure: deps.publicOrigin.startsWith("https://"), path: GOOGLE_NONCE_PATH });
  app.get("/v1/auth/google/nonce", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!deps.google) return reply.code(503).send({ error: "GOOGLE_SIGN_IN_UNAVAILABLE" });
    if (!admitLogin(googleNonceIpAttempts, request.ip, 60)) {
      return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    }
    const secret = `${Math.floor(Date.now() / 1000)}.${base64url(32)}`;
    reply.header("set-cookie", nonceCookie(secret, GOOGLE_NONCE_MAX_AGE_SECONDS));
    return { nonce: googleNonceFor(secret) };
  });
  app.post("/v1/auth/google", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!deps.google) return reply.code(503).send({ error: "GOOGLE_SIGN_IN_UNAVAILABLE" });
    if (!admitLogin(googleIpAttempts, request.ip, 30)) {
      return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    }
    if (!originIsOurs(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
    const nonceSecret = parseCookies(request.headers.cookie)[GOOGLE_NONCE_COOKIE];
    // Cleared only once the token's nonce is proven to be this cookie's (see SINGLE USE): a refusal before that says
    // nothing about this cookie, and it may belong to another tab's attempt.
    const clearNonceCookie = () => { reply.header("set-cookie", nonceCookie("", 0)); };
    const body = jsonBody(request);
    const refuse = async (reason: GoogleRefusal | "ACCOUNT_INACTIVE") => {
      if (reason === "EMAIL_NOT_GOOGLE_AUTHORITATIVE") {
        // A valid, correctly bound token for an address Google does not run: point at the email sign-up. Nothing is
        // written (no funnel row either), and it is the same answer whether or not the address has an account.
        emailAuthLog(structuredLog("warn", "google_sign_in.refused", { reason }));
        return reply.code(401).send({ error: "GOOGLE_USE_EMAIL_SIGN_UP" });
      }
      emailAuthLog(structuredLog("warn", "google_sign_in.refused", { reason }));
      await recordFunnelEvent(deps.db, "google_auth", { outcome: "failure" }).catch(() => {});
      return reply.code(401).send({ error: "GOOGLE_SIGN_IN_FAILED" });
    };
    if (typeof body.credential !== "string" || body.credential.length === 0 || body.credential.length > 8192) return refuse("CREDENTIAL_MISSING");
    let identity: GoogleIdentity;
    try {
      identity = await deps.google.verify(body.credential);
    } catch (error) {
      return refuse(error instanceof GoogleSignInRefused ? error.reason : "VERIFY_FAILED");
    }
    if (!identity.email || !identity.emailVerified) return refuse("EMAIL_UNVERIFIED");
    if (!isPlainAddrSpec(identity.email)) return refuse("EMAIL_MALFORMED");
    if (!nonceSecret) return refuse("NONCE_MISSING");
    const issued = GOOGLE_NONCE_SECRET.exec(nonceSecret);
    if (!issued || !identity.nonce || !safeEqual(googleNonceFor(nonceSecret), identity.nonce)) return refuse("NONCE_MISMATCH");
    // From here the token is bound to this cookie, and the cookie is of no further use whatever the outcome.
    clearNonceCookie();
    const issuedAt = Number(issued[1]);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (nowSeconds - issuedAt > GOOGLE_NONCE_MAX_AGE_SECONDS || issuedAt - nowSeconds > GOOGLE_NONCE_CLOCK_SKEW_SECONDS) return refuse("NONCE_EXPIRED");
    // Last of the token checks, so that only a token that is genuine AND bound to this browser can learn this answer;
    // and before any lookup, so it cannot depend on whether the address already has an account.
    if (!googleIsAuthoritativeFor(identity.email, identity.hd)) return refuse("EMAIL_NOT_GOOGLE_AUTHORITATIVE");
    const email = canonicalGoogleEmail(identity.email);
    const subjectDigest = sha256(`google:${identity.subject}`);
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      // Spend the nonce. Expired rows go first (opportunistic purge: no job), then the insert; no row back is a replay.
      await client.query("DELETE FROM control_plane.google_signin_nonces WHERE expires_at < now()");
      const spent = await client.query(
        `INSERT INTO control_plane.google_signin_nonces(nonce_digest, expires_at)
         VALUES ($1, to_timestamp($2)) ON CONFLICT (nonce_digest) DO NOTHING RETURNING 1`,
        [identity.nonce, issuedAt + 2 * GOOGLE_NONCE_MAX_AGE_SECONDS]);
      if (!spent.rows[0]) { await client.query("ROLLBACK"); return await refuse("NONCE_REPLAYED"); }
      const known = await client.query<{ user_id: string }>(
        "SELECT user_id FROM control_plane.user_identities WHERE provider = 'google' AND provider_subject_digest = $1", [subjectDigest]);
      let userId = known.rows[0]?.user_id;
      if (!userId) {
        // First sign-in with this Google account. Its address is verified, so it names the canonical account for
        // that address (one address, one user_id: password-identity.ts), creating it if there is none: a new
        // address is a new organizer account (sign-up auto-approves), an existing one (password, invitation,
        // email sign-up) is the same person arriving by another door and gets the Google identity attached.
        userId = await resolveOrCreateEmailAccount(client, email, identity.displayName);
        // A credential nobody knows, so the account cannot be claimed by typing its address into POST /v1/signup;
        // it never overwrites an existing one. Google or password recovery (portal-email-auth.ts) is the way in.
        await ensureUnknownPasswordCredential(client, userId, email);
        const attached = await client.query<{ user_id: string }>(
          `INSERT INTO control_plane.user_identities(id, user_id, provider, provider_subject_digest, verified_at)
           VALUES ($1, $2, 'google', $3, now())
           ON CONFLICT (provider, provider_subject_digest) DO NOTHING
           RETURNING user_id`,
          [opaque("idnt"), userId, subjectDigest]);
        if (!attached.rows[0]) {
          // A concurrent first sign-in with the same Google account won: its row stands, and so is ours.
          const winner = await client.query<{ user_id: string }>(
            "SELECT user_id FROM control_plane.user_identities WHERE provider = 'google' AND provider_subject_digest = $1", [subjectDigest]);
          userId = winner.rows[0]?.user_id ?? userId;
        }
      }
      const active = await client.query("SELECT 1 FROM control_plane.users WHERE id = $1 AND status = 'active' FOR SHARE", [userId]);
      if (!active.rows[0]) { await client.query("ROLLBACK"); return await refuse("ACCOUNT_INACTIVE"); }
      // The name Google vouches for, signed in the token we just verified, is the name this person gave the product
      // (#438) -- stored for the account the token resolved to, and only while that account has none of its own.
      // Whatever else the request carries is not read: the body is never the source of a name.
      if (identity.givenName) await recordGivenName(client, userId, identity.givenName);
      const session = await createWebSession(client, userId, deps.sessionTtlSeconds, "google");
      await recordFunnelEvent(client, "google_auth", { outcome: "success", userId });
      await client.query("COMMIT");
      setWebSessionCookies(reply, deps, session, { embedded: embeddedRequest(body) });
      if (deps.captureOrganizerAddress) { const capture = deps.captureOrganizerAddress; const who = userId; void (async () => capture(who, email))().catch(() => {}); }
      return { appPath: validatedReturnTo(body.returnTo) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      // A database fault is not "Google said no": it stays a 500 (and the log line has the code, not the cause's text).
      emailAuthLog(structuredLog("error", "google_sign_in.failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
      throw error;
    } finally {
      client.release();
    }
  });

  app.post("/v1/auth/password", async (request, reply) => {
    // Per-IP before anything is read or hashed: scrypt is the expensive step.
    if (!admitLogin(passwordIpAttempts, request.ip, 100)) {
      return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    }
    // Same-origin form posts only. This route used to accept a request from any
    // origin (and none): a page on another site could drive the victim's browser
    // into a chosen account, which is login CSRF. Missing and "null" are refused.
    if (!originIsOurs(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
    const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
    const tripId = typeof body.tripId === "string" ? body.tripId : "";
    const runtimeUsername = typeof body.runtimeUsername === "string" ? body.runtimeUsername.toLowerCase().trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId) || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(runtimeUsername) || password.length < 8 || password.length > 128) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    // A removed trip's password rows stay until the purge; they sign nobody in, and the answer is the wrong-password one.
    const result = await deps.db.query<{ user_id: string; password_hash: string }>(
      `SELECT c.user_id, c.password_hash
       FROM control_plane.web_password_credentials c
       JOIN control_plane.users u ON u.id = c.user_id AND u.status = 'active'
       JOIN control_plane.trips t ON t.id = c.trip_id AND NOT ${REMOVED_BY_OWNER_SQL}
       WHERE c.trip_id = $1 AND c.runtime_username = $2`,
      [tripId, runtimeUsername],
    );
    const credential = result.rows[0];
    // Per account, and only for an account that EXISTS: keyed on the request's
    // own (trip, username) before this lookup, any caller could fill the map
    // with invented pairs and 429 every real member.
    if (credential && !admitLogin(passwordAccountAttempts, sha256(`${tripId}:${runtimeUsername}`), 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "SIGN_IN_RATE_LIMITED" });
    }
    if (!credential || !(await verifyPortalPassword(password, credential.password_hash))) {
      return reply.code(401).send({ error: "INVALID_CREDENTIALS" });
    }
    const linkRequest = telegramLinkRequest(body);
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      const session = await createWebSession(client, credential.user_id, deps.sessionTtlSeconds, "trip_password");
      // "Next time, open with Telegram": the credential just verified, fresh
      // verified initData and an explicit consent flag all arrive in THIS
      // request, or nothing is linked. A skip never fails the sign-in.
      let telegramLink: "linked" | "skipped" | undefined;
      if (linkRequest) {
        telegramLink = "skipped";
        const cfg = deps.telegramMiniApp;
        const verified = cfg?.enabled() ? verifyMiniAppInitData(linkRequest.initData, cfg.botToken, { maxAgeSeconds: cfg.maxAgeSeconds }) : null;
        if (cfg && verified?.ok && admitLogin(miniAppUserAttempts, sha256(`miniapp:${verified.data.telegramUserId}`), 20)) {
          const name = await client.query<{ display_name: string }>("SELECT display_name FROM control_plane.users WHERE id = $1", [credential.user_id]);
          telegramLink = await linkMemberOrSkip(client, {
            launch: verified.data, maxAgeSeconds: cfg.maxAgeSeconds, userId: credential.user_id, tripId,
            accountName: name.rows[0]?.display_name ?? "your account", via: "mini_app_trip_password",
          }, miniAppLog);
        }
      }
      await client.query("COMMIT");
      setWebSessionCookies(reply, deps, session, { embedded: embeddedRequest(body) });
      const appPath = typeof body.returnTo === "string" ? validatedReturnTo(body.returnTo) : `/trips/${tripId}/app`;
      return { appPath, ...(telegramLink ? { telegramLink } : {}) };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  });

  app.get("/v1/me", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    // `scope: "telegram"` tells the page this session sees only the trips its Telegram account is linked to.
    // `needsName`: the dashboard should ask, once, what to call this person -- the interview greets the organizer by
    // it (#438). Present only when true, so the answer for everyone else keeps the shape it always had. Never for a
    // Telegram-scoped session: it cannot change the account (`POST /v1/account/name` is account-level), so asking
    // would offer something that is then refused.
    const needsName = !user.scope && user.givenName === null && !user.givenNameAsked;
    return {
      id: user.id, displayName: user.displayName, scope: user.scope ? "telegram" : "full",
      ...(needsName ? { needsName: true } : {}),
      // Which look My trips takes (D9): only ever the literal config value, so an unset key is the old page.
      ui: { dashboardV2: deps.dashboardV2 === true },
    };
  });

  // The name an organizer gives the product, for the interview to greet them by (#438, AC-11).
  //   POST /v1/account/name  { displayName }   200 { ok: true }   stores it on the CALLER's own account
  //   POST /v1/account/name  { dismiss: true } 200 { ok: true }   "not now": the dashboard does not ask again
  // Exactly those two shapes: any other field is refused rather than ignored, so nothing is accepted by accident.
  // The account is the session's, never a body field; the name is cleaned like every name (cleanDisplayName). Full
  // sessions only (portal-scope.ts "account"): a Telegram-minted session cannot rename the account it borrowed.
  app.post("/v1/account/name", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const body = jsonBody(request);
    const keys = Object.keys(body);
    const naming = keys.length === 1 && keys[0] === "displayName";
    const dismissing = keys.length === 1 && keys[0] === "dismiss" && body.dismiss === true;
    if (!naming && !dismissing) return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (dismissing) {
      await deps.db.query("UPDATE control_plane.users SET given_name_asked_at = COALESCE(given_name_asked_at, now()) WHERE id = $1", [user.id]);
      return { ok: true };
    }
    const name = cleanDisplayName(body.displayName);
    if (name === null) return reply.code(400).send({ error: "INVALID_NAME" });
    await deps.db.query("UPDATE control_plane.users SET given_name = $2, given_name_asked_at = now() WHERE id = $1", [user.id, name]);
    return { ok: true };
  });

  // A photo library per user (#699, docs/specs/sprint-9/699-user-photo-library.md, S1a). Account level (portal-scope.ts
  // "account"): a Telegram-minted session cannot attach a library to the account it borrowed. Every query is scoped by the
  // session's user (photo-library.ts), so another account's connection id is the same 404 as an unknown one (AC-19), and
  // a response never carries the credential (AC-3). No `photo_library.credential_key_secret_ref` in the profile: 503.
  app.get("/v1/photo-connections", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    // `providers` says which services this Kinerary can connect: Immich always (it needs only the profile's key), Google Photos only
    // when its three profile values are set (otherwise it is dark and its routes answer 503 google_photos_not_configured).
    return { connections: await listConnections(deps.db, user.id), providers: { immich: true, google: deps.photoLibrary.google !== undefined } };
  });

  // Connect and test each call out to an address the person typed, so each has a per-account limit of its own (photo-attempt-limit.ts:
  // the numbers, the window and what a restart does). Over it: 429 RATE_LIMITED with Retry-After, and nothing is sent to the library.
  // The body is fixed text: no key, address or id is echoed.
  const photoConnectLimiter = createPhotoAttemptLimiter(PHOTO_CONNECT_ATTEMPT_LIMIT);
  const photoTestLimiter = createPhotoAttemptLimiter(PHOTO_TEST_ATTEMPT_LIMIT);
  const photoGoogleStartLimiter = createPhotoAttemptLimiter(PHOTO_CONNECT_ATTEMPT_LIMIT);
  function admitPhotoAttempt(limiter: PhotoAttemptLimiter, userId: string, reply: FastifyReply): boolean {
    const decision = limiter.admit(userId);
    if (decision.allowed) return true;
    void reply.header("retry-after", String(decision.retryAfterSeconds)).code(429).send({ error: "RATE_LIMITED" });
    return false;
  }

  app.post("/v1/photo-connections/immich", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    if (!admitPhotoAttempt(photoConnectLimiter, user.id, reply)) return;
    const out = await connectImmich(deps.db, deps.photoLibrary, user.id, request.body);
    return reply.code(out.status).send(out.body);
  });

  app.post("/v1/photo-connections/:id/test", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    if (!admitPhotoAttempt(photoTestLimiter, user.id, reply)) return;
    const out = await testConnection(deps.db, deps.photoLibrary, user.id, (request.params as { id: string }).id, openGoogleForTest(deps.db, deps.photoLibrary));
    return reply.code(out.status).send(out.body);
  });

  // Connect Google Photos (#699 S3a, AC-16). Authorization code with PKCE; the redirect address is the profile's, never the request's.
  //   GET /v1/photo-connections/google/start      302 to Google | 401 | 403 (a Telegram-minted session) | 403 CROSS_SITE_REFUSED (Sec-Fetch-Site: cross-site)
  //                                               | 429 | 503 google_photos_not_configured
  //   GET /v1/photo-connections/google/callback   302 /trips?photo=google_connected | 302 /trips?photo=google_error&code=<fixed code>
  //                                               (not_signed_in for any caller with no session, lit or dark)
  //                                               | 403 (a Telegram-minted session) | 503 google_photos_not_configured (signed in only)
  // Both are the account session's own (portal-scope.ts "account"). The state is bound to this session and user and spent on first read
  // (photo-google-connect.ts); a failure here never stores a connection and never echoes what Google said.
  app.get("/v1/photo-connections/google/start", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    // This GET changes state (it replaces the user's pending connect and spends the rate limit), so a page on another site must not be
    // able to cause it by a link or an image: refuse a browser that says the request is cross-site, BEFORE either is touched. The
    // dashboard navigates here from the portal itself (same-origin, or `none` when typed), and an older browser sends no header.
    if (crossSiteRequest(request)) return reply.code(403).send({ error: "CROSS_SITE_REFUSED" });
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    if (!deps.photoLibrary.google) return reply.code(PHOTO_GOOGLE_NOT_CONFIGURED.status).send(PHOTO_GOOGLE_NOT_CONFIGURED.body);
    if (!admitPhotoAttempt(photoGoogleStartLimiter, user.id, reply)) return;
    const out = await startGoogleConnect(deps.db, deps.photoLibrary, { id: user.id, sessionId: user.sessionId });
    if ("location" in out) return reply.code(302).header("location", out.location).send();
    return reply.code(out.status).send(out.body);
  });

  app.get("/v1/photo-connections/google/callback", async (request, reply) => {
    reply.header("cache-control", "private, no-store").header("referrer-policy", "no-referrer");
    // Authentication comes FIRST, before the configuration is looked at. A Telegram-minted session is refused 403 by the scope check
    // whatever the configuration says; a caller with NO session is sent to the dashboard with `not_signed_in` whether Google is lit or
    // dark, so an anonymous request cannot learn whether this deployment has Google Photos switched on. Only a signed-in caller of the
    // right scope is told "not configured" (503). A browser arrives here from Google, so a missing session is a redirect with a code,
    // not JSON.
    const user = await portalUser(request, deps);
    if (!user) return reply.code(302).header("location", googleErrorLocation("not_signed_in")).send();
    if (!(await enforceScope(request, reply, deps, user))) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    if (!deps.photoLibrary.google) return reply.code(PHOTO_GOOGLE_NOT_CONFIGURED.status).send(PHOTO_GOOGLE_NOT_CONFIGURED.body);
    const query = request.query && typeof request.query === "object" ? request.query as Record<string, unknown> : {};
    const done = await finishGoogleConnect(deps.db, deps.photoLibrary, { id: user.id, sessionId: user.sessionId }, query).catch(
      (error: unknown) => {
        // A broken database or an unexpected throw still ends as a fixed code on the dashboard, with the cause in the log as a name only.
        (deps.emailAuthLog ?? ((line: string) => { process.stderr.write(`${line}\n`); }))(
          structuredLog("error", "photo_library.google_callback_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
        return { ok: false as const, code: "exchange_failed" as const };
      });
    return reply.code(302).header("location", done.ok ? GOOGLE_CONNECTED_LOCATION : googleErrorLocation(done.code)).send();
  });

  app.put("/v1/photo-connections/:id/default", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    const out = await setDefaultConnection(deps.db, user.id, (request.params as { id: string }).id);
    return reply.code(out.status).send(out.body);
  });

  app.delete("/v1/photo-connections/:id", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    const out = await disconnectConnection(deps.db, user.id, (request.params as { id: string }).id);
    return reply.code(out.status).send(out.body);
  });

  // A trip's photo-library setting (#699 S2a, AC-9/AC-10): is this trip's photo copying on, and which library it uses (its OWNER's
  // default connection, never the caller's). Organizer-only through the dashboard session: the owner or an organizer with dashboard
  // access; a member who is not one is refused 403; another account's trip and an unknown one are the same 404.
  //   GET /v1/trips/:id/photo-library   200 { syncEnabled, switchEnabled, library: { id, service, serverHost? } | null }
  //     (switchEnabled: the trip's `photo_library` feature switch, true only when it is on for this trip)
  //   PUT /v1/trips/:id/photo-library   { syncEnabled: boolean }, nothing else; answers as GET does
  app.get("/v1/trips/:id/photo-library", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    const out = await getTripPhotoLibrary(deps.db, user.id, (request.params as { id: string }).id);
    return reply.code(out.status).send(out.body);
  });

  app.put("/v1/trips/:id/photo-library", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    if (!deps.photoLibrary) return reply.code(PHOTO_NOT_CONFIGURED.status).send(PHOTO_NOT_CONFIGURED.body);
    const out = await setTripPhotoLibrary(deps.db, user.id, (request.params as { id: string }).id, request.body);
    return reply.code(out.status).send(out.body);
  });

  app.post("/v1/logout", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const raw = parseCookies(request.headers.cookie).kit_session;
    await deps.db.query("UPDATE control_plane.web_sessions SET revoked_at = now() WHERE token_digest = ANY($1::text[])", [sessionDigests(raw ?? "")]);
    clearWebSessionCookies(reply, deps);
    return { ok: true };
  });

  app.get("/v1/trips", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    const rows = await deps.db.query<{ id: string; dashboard_access: boolean }>(
      // A member's trips are the ones they can open (runtime access), the same
      // list the Mini App shows; an organizer's also include the trips they run.
      // A Telegram-minted session sees only the trips its Telegram account is
      // linked to (portal-scope.ts): the filter is in the query, not after it.
      `SELECT m.trip_id AS id, m.dashboard_access FROM control_plane.trip_memberships m
         JOIN control_plane.trips t ON t.id = m.trip_id
        WHERE m.user_id = $1 AND m.status = 'active' AND (m.dashboard_access = true OR m.runtime_access = true)
          AND ($2::text[] IS NULL OR m.trip_id = ANY($2::text[]))
          AND NOT ${REMOVED_BY_OWNER_SQL}
        ORDER BY m.created_at DESC`,
      [user.id, user.scope ? [...user.scope.tripIds] : null]);
    // Full detail only where the caller runs the trip; a runtime-only member gets the summary.
    return { trips: (await Promise.all(rows.rows.map((row) => row.dashboard_access ? tripDetail(deps, row.id, user.id, linkView(user)) : memberTripSummary(deps, row.id, user.id, linkView(user).labels)))).filter(Boolean) };
  });

  app.post("/v1/trips", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const body = request.body as Record<string, unknown>;
    const destination = typeof body.destination === "string" ? body.destination.trim() : "";
    const tripType = typeof body.tripType === "string" ? body.tripType : "family";
    const startDate = typeof body.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.startDate) ? body.startDate : null;
    const endDate = typeof body.endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.endDate) ? body.endDate : null;
    if (!destination || destination.length > 160 || !["family", "group", "couple", "other"].includes(tripType) || (startDate && endDate && endDate < startDate)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    // The optional description beside "Other" (Dror, 2026-12-26): the interview reads it as the trip type
    // (`seedAnswersFromCard`). Kept for Other only; 120 is the trip-type question's own limit for a typed Other answer.
    if (body.tripTypeOther !== undefined && body.tripTypeOther !== null && typeof body.tripTypeOther !== "string") {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    const tripTypeOther = tripType === "other" && typeof body.tripTypeOther === "string" ? body.tripTypeOther.replace(/\s+/g, " ").trim() : "";
    if (tripTypeOther.length > 120) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const tripId = opaque("trip");
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : `${destination} trip`;
    const draftInputs = { destination, trip_type: tripType, ...(tripTypeOther ? { trip_type_other: tripTypeOther } : {}), ...(startDate ? { departure_date: startDate } : {}), ...(endDate ? { return_date: endDate } : {}) };
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO control_plane.trips(id, slug, lifecycle_state, title, destination_label, start_date, end_date, trip_type, draft_inputs)
         VALUES ($1, $2, 'draft', $3, $4, $5, $6, $7, $8::jsonb)`,
        [tripId, `draft-${tripId.replace(/_/g, "-")}`, title, destination, startDate, endDate, tripType, JSON.stringify(draftInputs)],
      );
      await client.query(
        `INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access, runtime_access)
         VALUES ($1, $2, $3, 'owner', 'active', true, true)`, [opaque("memb"), tripId, user.id]);
      await recordFunnelEvent(client, "draft_created", { userId: user.id, tripId });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return reply.code(201).send(await tripDetail(deps, tripId, user.id, linkView(user)));
  });

  app.get("/v1/trips/:id", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id;
    if (!tripId) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const detail = await tripDetail(deps, tripId, user.id, linkView(user));
    if (!detail || !detail.permissions.dashboard) return reply.code(404).send({ error: "NOT_FOUND" });
    // Which look the trip page takes (D9). Told ONLY to an organizer-side viewer with dashboard access (a full or a scoped
    // session alike: the layout is the same, only the locks differ); a member's payload has no `ui` field, since the switch is
    // not member-visible. `featureEnabled` answers false for an unregistered name and for any error, so a failed read is the old page.
    if (isOrganizerRole(detail.permissions.role)) {
      const dashboardV2 = await featureEnabled(deps.db, tripId, DASHBOARD_V2_SWITCH, deps.emailAuthLog);
      // The trip's public address (S2), for the same audience and ONLY while the switch is on; absent when the trip has no ready
      // route with a public host. Its own query, selecting that one column: the upstream URL is never in scope here.
      const siteUrl = dashboardV2 ? await tripSiteUrl(deps, tripId) : null;
      // Whether the trip's web chat is on (the organizer's own on/off, PUT /v1/trips/:id/web-chat). Told to every organizer-side viewer,
      // whichever look the page takes; unreadable is off, as for every switch.
      const webChat = await featureEnabled(deps.db, tripId, WEB_CHAT_SWITCH, deps.emailAuthLog);
      return { ...detail, ui: { dashboardV2, webChat }, ...(siteUrl ? { siteUrl } : {}) };
    }
    return detail;
  });

  // DELETING A TRIP, slice S1 (docs/specs/sprint-10/x-trip-delete.md): the read-only preview, and the cancelled/postponed mark. Both sit behind the
  // per-trip switch `trip_delete` (off, unknown or unreadable: 404, owner included, AC-1) and both are policy "account", so a Telegram-minted session
  // is refused 403 before the handler (AC-3). The preview is the trip OWNER's alone (`tripEntitlement().owner`, never `authRequired`, and owner is
  // stricter than organizer: a co-organizer is "no such trip") and only from a FULL session, one that proved the account by its password or Google
  // (sign-in-method.ts). The ORDER is the boundary: owner first (404), then the switch (404), then the sign-in method (403), so a person who is not the
  // owner learns nothing from a weak session, and a weak session learns nothing about a trip it may not see. The answer holds counts and flags only.
  app.get("/v1/trips/:id/deletion", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    // Belt and braces behind the policy row: a scoped session never reaches an owner route, whatever the table says.
    if (user.scope) return reply.code(ACCOUNT_SIGN_IN_REQUIRED.status).send(ACCOUNT_SIGN_IN_REQUIRED.body);
    if (!(await tripEntitlement(deps.db, tripId, user.id)).owner) return reply.code(404).send({ error: "NOT_FOUND" });
    if (!(await featureEnabled(deps.db, tripId, TRIP_DELETE_SWITCH, deps.emailAuthLog))) return reply.code(404).send({ error: "NOT_FOUND" });
    if (!isFullSignInMethod(user.signInMethod)) return reply.code(FULL_SIGN_IN_REQUIRED.status).send(FULL_SIGN_IN_REQUIRED.body);
    const preview = await previewDeletion(deps.db, tripId, (deps.clock ?? (() => new Date()))());
    if (!preview) return reply.code(404).send({ error: "NOT_FOUND" });
    return preview;
  });

  // Ask for the trip to be removed (S2): everything for a built trip, the draft for one that was never built; the server decides which. The same
  // gates in the same order as the preview, plus CSRF. `requestDeletion` decides again under the trip's lock (still the owner, the typed name, the
  // safe word for a trip running now, no build in flight) and queues one request. 202: the worker does the work, nothing is gone yet.
  app.post("/v1/trips/:id/remove", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    if (user.scope) return reply.code(ACCOUNT_SIGN_IN_REQUIRED.status).send(ACCOUNT_SIGN_IN_REQUIRED.body);
    if (!(await tripEntitlement(deps.db, tripId, user.id)).owner) return reply.code(404).send({ error: "NOT_FOUND" });
    if (!(await featureEnabled(deps.db, tripId, TRIP_DELETE_SWITCH, deps.emailAuthLog))) return reply.code(404).send({ error: "NOT_FOUND" });
    if (!user.signInMethod || !isFullSignInMethod(user.signInMethod)) return reply.code(FULL_SIGN_IN_REQUIRED.status).send(FULL_SIGN_IN_REQUIRED.body);
    const body = request.body;
    const fields = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
    if (!("name" in fields) || Object.keys(fields).some((key) => key !== "name" && key !== "safeWord")) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const result = await requestDeletion(deps.db, {
      tripId, userId: user.id, signInMethod: user.signInMethod, typedName: fields.name, typedSafeWord: fields.safeWord,
      now: (deps.clock ?? (() => new Date()))(),
    });
    if (!result.ok) {
      const status = result.reason === "NOT_FOUND" ? 404 : result.reason === "NAME_MISMATCH" || result.reason === "SAFE_WORD_MISMATCH" ? 400 : 409;
      return reply.code(status).send({ error: result.reason });
    }
    return reply.code(202).send({ id: tripId, requestId: result.requestId, choice: result.choice, state: "requested" });
  });

  // Mark a trip cancelled or postponed, or undo the mark (`{ disposition: "cancelled" | "postponed" | null }`): the owner only (an active
  // owner membership with dashboard access), not a co-organizer or a member (owner's decision, 2026-12-26). A trip running now answers 409
  // TRIP_RUNNING_CONFIRM_REQUIRED until the body also says `confirmRunning: true`: its companion stops for people who are travelling (same
  // date). It is reversible and deletes nothing, so it is not a full-session matter; policy "account" still keeps a Telegram-minted session out. A dated change of a postponed trip clears the mark in the database; the worker stops the
  // companion of a marked trip on its next sweep.
  app.put("/v1/trips/:id/disposition", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member || member.role !== "owner" || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    if (!(await featureEnabled(deps.db, tripId, TRIP_DELETE_SWITCH, deps.emailAuthLog))) return reply.code(404).send({ error: "NOT_FOUND" });
    const body = request.body;
    const fields = body && typeof body === "object" && !Array.isArray(body) ? body as { disposition?: unknown; confirmRunning?: unknown } : {};
    const confirmRunning = "confirmRunning" in fields;
    const wellFormed = "disposition" in fields && Object.keys(fields).length === (confirmRunning ? 2 : 1) && (!confirmRunning || fields.confirmRunning === true);
    const value = wellFormed ? fields.disposition : undefined;
    if (value !== null && value !== "cancelled" && value !== "postponed") return reply.code(400).send({ error: "INVALID_REQUEST" });
    const result = await setDisposition(deps.db, { tripId, userId: user.id, disposition: value as Disposition | null, confirmRunning, now: (deps.clock ?? (() => new Date()))() });
    if (!result.ok) return reply.code(result.reason === "NOT_FOUND" ? 404 : 409).send({ error: result.reason });
    return { id: tripId, disposition: result.disposition, dispositionAt: result.at ? result.at.toISOString() : null };
  });

  // The trip's web chat, on or off, by the trip's own organizer (owner or organizer with dashboard access; anybody else gets the same 404 the trip
  // routes give). One switch for the trip (`web_chat`, scope trip), written the way the operator's command writes it, so `feature show` and
  // the history say who changed it and the running site is told at once (`onFeatureChanged`). It changes nothing but this trip's switch.
  app.put("/v1/trips/:id/web-chat", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member || !["owner", "organizer"].includes(member.role) || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    const enabled = (request.body as Record<string, unknown> | null)?.enabled;
    if (typeof enabled !== "boolean") return reply.code(400).send({ error: "INVALID_REQUEST" });
    const result = await setFeatureSwitch(deps.db, { switch: WEB_CHAT_SWITCH, enabled, scope: "trip", trip: tripId, live: true, by: `organizer:${user.id}` });
    if (!result.ok) return reply.code(result.reason === "TRIP_NOT_FOUND" ? 404 : 409).send({ error: "SWITCH_FAILED" });
    try { deps.onFeatureChanged?.(tripId); } catch { /* the switch is written; the schedule pushes it */ }
    return reply.code(200).send({ enabled: result.enabled });
  });

  // The trip site's hero photo for the trip page's header (S2). The same audience as `ui` (an owner or organizer with dashboard
  // access, a full or a Telegram-minted session; the scope policy row says "trip"), 404 for everyone else exactly as the trip
  // routes answer, and 404 while the switch is off, BEFORE anything is fetched. Any failure is the same 404: the page then shows
  // its plain band. The focal point travels as two headers so the body stays the image.
  app.get("/v1/trips/:id/cover", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member || !isOrganizerRole(member.role) || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    if (!(await featureEnabled(deps.db, tripId, DASHBOARD_V2_SWITCH, deps.emailAuthLog))) return reply.code(404).send({ error: "NOT_FOUND" });
    const cover = await fetchTripCover(deps, tripId);
    if (!cover) return reply.code(404).send({ error: "NOT_FOUND" });
    reply.header("content-type", cover.type).header("cache-control", "private, max-age=300").header("x-content-type-options", "nosniff");
    if (cover.focalX !== null && cover.focalY !== null) reply.header("x-cover-focal-x", cover.focalX).header("x-cover-focal-y", cover.focalY);
    return reply.send(cover.bytes);
  });

  // Where the header's photo is when none was uploaded (S2b, AC-6b): the address of the photo the trip site itself shows, which the
  // organizer's BROWSER loads. EXACTLY the cover route's gate (an owner or organizer with dashboard access, a full or a Telegram-minted
  // session; the scope policy row says "trip"), 404 for everyone else and while the switch is off, BEFORE the gateway is asked. Any
  // failure is the same 404. This process never requests the photo.
  app.get("/v1/trips/:id/cover-source", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member || !isOrganizerRole(member.role) || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    if (!(await featureEnabled(deps.db, tripId, DASHBOARD_V2_SWITCH, deps.emailAuthLog))) return reply.code(404).send({ error: "NOT_FOUND" });
    const url = await fetchTripCoverSource(deps, tripId);
    if (!url) return reply.code(404).send({ error: "NOT_FOUND" });
    return reply.header("cache-control", "private, no-store").send({ url });
  });

  app.post("/v1/trips/:id/interview-link", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member || member.role !== "owner" || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    const result = await issueEnrollment(deps.db, user.id, tripId, { enrollmentTtlSeconds: deps.enrollmentTtlSeconds });
    if (!result.ok) return reply.code(409).send({ error: result.reason });
    await recordFunnelEvent(deps.db, "interview_launched", { userId: user.id, tripId });
    return reply.code(201).send({
      enrollmentId: result.enrollmentId,
      deepLink: `https://t.me/${deps.telegramBotUsername}?start=${encodeURIComponent(result.token)}`,
      expiresAt: result.expiresAt.toISOString(),
    });
  });

  // The trip card's "Link Telegram": a one-time, short-lived deep link that links
  // WHICHEVER Telegram account opens it to the signed-in organizer, for this trip
  // only. The session and CSRF token prove the account; the bot's verified update
  // proves the Telegram identity (telegram-link-token.ts). This is the way back for an account the
  // organizer never linked; the one they Unlinked comes back with Restore (below), and an interview
  // link, which may have been forwarded, does not undo an Unlink.
  const linkTokenAttempts: Attempts = new Map();
  app.post("/v1/trips/:id/telegram-link", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    // A person asks a handful of times, not hundreds; the cap bounds the churn
    // of revoked rows and the memory the limiter holds.
    if (!admitLogin(linkTokenAttempts, user.id, 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
    }
    const tripId = (request.params as { id?: string }).id ?? "";
    const issued = await issueTelegramLinkToken(deps.db, { userId: user.id, tripId, ttlSeconds: deps.telegramLinkTtlSeconds });
    // Not a trip they run, not a trip at all, retired: one answer.
    if (!issued.ok) return reply.code(404).send({ error: "NOT_FOUND" });
    return reply.code(201).send({
      deepLink: `https://t.me/${deps.telegramBotUsername}?start=${encodeURIComponent(issued.token)}`,
      expiresAt: issued.expiresAt.toISOString(),
    });
  });

  // WHATSAPP (spec 625, S2). Three routes, all policy "account" (portal-scope.ts): a Telegram-minted session is refused 403
  // ACCOUNT_SIGN_IN_REQUIRED before the handler, because a code MINTS a way into the trip's chat. Without a number in the
  // profile, with the trip's switch off, for a non-member, for a non-owner where the owner is required, for a trip that does
  // not exist or is retired: one 404. No response carries a code except the one just minted for the asker, and no response
  // carries a phone number but the deployment's own (the number a code's link opens).
  // NEW CODE ON THE OLD SCHEMA (the switch on, the migration not yet applied): an undefined table or column (42P01 / 42703)
  // is the same thing, to a caller, as "the feature is not present": the same 404, never a 500 that Fastify's default handler
  // would fill with the database's own words (`relation ... does not exist`). One warn line names the event and the SQLSTATE
  // and carries no SQL. This wraps ONLY the three WhatsApp routes; every other error still propagates, and there is no global handler.
  async function whatsappRoute(reply: FastifyReply, route: string, run: () => Promise<unknown>, event = "whatsapp.schema_missing"): Promise<unknown> {
    try {
      return await run();
    } catch (error) {
      const sqlstate = (error as { code?: unknown } | null)?.code;
      if (sqlstate !== "42P01" && sqlstate !== "42703") throw error;
      (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(
        structuredLog("warn", event, { route, sqlstate, effect: "answered 404 NOT_FOUND as if the feature were not present; apply the WhatsApp migration" }));
      return reply.code(404).send({ error: "NOT_FOUND" });
    }
  }
  const whatsappCodeAttempts: Attempts = new Map();
  app.post("/v1/trips/:id/whatsapp-codes", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    if (!deps.whatsapp) return reply.code(404).send({ error: "NOT_FOUND" });
    // The same per-user cap as the Telegram link route.
    if (!admitLogin(whatsappCodeAttempts, user.id, 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
    }
    const tripId = (request.params as { id?: string }).id ?? "";
    const body = (request.body ?? {}) as Record<string, unknown>;
    const whatsapp = deps.whatsapp;
    return whatsappRoute(reply, "POST /v1/trips/:id/whatsapp-codes", async () => {
      const issued = await issueChatBindingCode(deps.db, {
        tripId, userId: user.id, kind: body.kind, ttlSeconds: whatsapp.codeTtlSeconds, log: deps.emailAuthLog,
      });
      if (!issued.ok) return issued.reason === "INVALID_KIND" ? reply.code(400).send({ error: "INVALID_REQUEST" }) : reply.code(404).send({ error: "NOT_FOUND" });
      const language = pickLanguage(body.language, request.headers["accept-language"]);
      return reply.code(201).send({
        link: whatsappLink(issued.kind, whatsapp.number, issued.code, language),
        expiresAt: issued.expiresAt.toISOString(),
      });
    });
  });

  /** The trip's owner, with the switch on and a number configured: the gate of the two owner-only WhatsApp routes. */
  async function whatsappOwnerOf(tripId: string, userId: string): Promise<boolean> {
    if (!deps.whatsapp) return false;
    const entitlement = await tripEntitlement(deps.db, tripId, userId);
    return entitlement.owner && (await featureEnabled(deps.db, tripId, WHATSAPP_SWITCH, deps.emailAuthLog));
  }

  app.get("/v1/trips/:id/whatsapp-connections", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return whatsappRoute(reply, "GET /v1/trips/:id/whatsapp-connections", async () => {
      if (!(await whatsappOwnerOf(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      return { connections: await listWhatsAppConnections(deps.db, tripId) };
    });
  });

  app.delete("/v1/trips/:id/whatsapp-connections/:bindingId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const params = request.params as { id?: string; bindingId?: string };
    const tripId = params.id ?? "";
    return whatsappRoute(reply, "DELETE /v1/trips/:id/whatsapp-connections/:bindingId", async () => {
      if (!(await whatsappOwnerOf(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      const removed = await removeWhatsAppConnection(deps.db, { tripId, bindingId: params.bindingId ?? "" });
      if (!removed.ok) return reply.code(404).send({ error: "NOT_FOUND" });
      return { status: "removed" };
    });
  });

  // TELEGRAM GROUPS FROM THE DASHBOARD (#690, docs/specs/sprint-9/690-dashboard-chat-parity.md). Three routes, all policy "account"
  // and all the trip OWNER's alone (`tripEntitlement().owner`: an active owner membership with dashboard access; never `authRequired`,
  // which any member's session passes): a Telegram-minted session is refused 403 before the handler; a member, a co-organizer, an
  // owner of another trip, a stranger, a trip that does not exist or is retired get one 404. No switch: this is a second door onto
  // what `/group` does (spec D5). The code is bound to a Telegram sender at redemption (telegram-group-codes.ts), not here.
  const telegramGroupLinkAttempts: Attempts = new Map();
  const telegramGroupRoute = (reply: FastifyReply, route: string, run: () => Promise<unknown>) => whatsappRoute(reply, route, run, "telegram_groups.schema_missing");
  const telegramGroupOwnerOf = async (tripId: string, userId: string) => (await tripEntitlement(deps.db, tripId, userId)).owner;

  app.post("/v1/trips/:id/telegram-group-link", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    if (!admitLogin(telegramGroupLinkAttempts, user.id, 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
    }
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "POST /v1/trips/:id/telegram-group-link", async () => {
      if (!(await telegramGroupOwnerOf(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      // A code binds only for a Telegram account the control plane knows as this trip's main organizer: with none, say so.
      if (!(await ownerHasLiveTelegramLink(deps.db, tripId, user.id))) return reply.code(409).send({ error: "TELEGRAM_NOT_LINKED" });
      const issued = await issueChatBindingCode(deps.db, {
        tripId, userId: user.id, kind: "group", platform: "telegram", ttlSeconds: deps.telegramLinkTtlSeconds ?? 900, log: deps.emailAuthLog,
      });
      if (!issued.ok) return reply.code(404).send({ error: "NOT_FOUND" });
      const link = groupAddUrl(deps.telegramBotUsername, issued.code);
      if (!link) {
        // Never a link with an empty handle, and never silent: the deployment has no bot username to build it from.
        (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(
          structuredLog("warn", "telegram_groups.bot_username_missing", { route: "POST /v1/trips/:id/telegram-group-link", effect: "answered 503; set the bot username in the profile's web block" }));
        return reply.code(503).send({ error: "TELEGRAM_BOT_UNAVAILABLE" });
      }
      return reply.code(201).send({ link, expiresAt: issued.expiresAt.toISOString() });
    });
  });

  app.get("/v1/trips/:id/telegram-groups", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "GET /v1/trips/:id/telegram-groups", async () => {
      if (!(await telegramGroupOwnerOf(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      return { groups: await listTelegramGroups(deps.db, tripId) };
    });
  });

  app.delete("/v1/trips/:id/telegram-groups/:bindingId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const params = request.params as { id?: string; bindingId?: string };
    const tripId = params.id ?? "";
    return telegramGroupRoute(reply, "DELETE /v1/trips/:id/telegram-groups/:bindingId", async () => {
      if (!(await telegramGroupOwnerOf(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      // 1. Close the binding, in one statement that also names the chat. From the moment it commits, a message in that group is
      //    handled as from any unbound group.
      const removed = await removeTelegramGroup(deps.db, { tripId, bindingId: params.bindingId ?? "" });
      if (!removed.ok) return reply.code(404).send({ error: "NOT_FOUND" });
      // 2. Then the bot leaves, silently (owner's decision 2026-11-27). BEST EFFORT: Unlink has already happened and stays done if
      //    this fails (the bot was removed already, Telegram or the network is down); the failure is logged, never with the chat id,
      //    and nothing retries. ORDER: close first because that statement alone decides which chat is left (a group moved to another
      //    trip before it is not found above), and the bot is not taken out of a group that was bound again meanwhile
      //    (`leaveClosedTelegramGroup`). The price is one Telegram call's worth of time in which the bot is still in a group it has
      //    no trip for, and a message in that window gets the unbound-group answer: a stray line, once, at worst.
      await leaveClosedTelegramGroup(deps.db, deps.telegramGroups, removed.chatId, deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)));
      return { status: "removed" };
    });
  });

  // THE COMPANION TILE (x-dashboard-user-pages S5a, S5a2): the companion's name and how it behaves in the trip's groups, Telegram and WhatsApp. Both live
  // where the companion already reads them on every message (see "The Companion tile" above), so a change is heard from the next message.
  // READ is the cover routes' gate (an owner or organizer with dashboard access, a full or a Telegram-minted session; policy "trip");
  // WRITE is #690's (the trip's OWNER on a full session; policy "account"; ten a minute per user). Both answer 404 BEFORE anything is
  // read or written for everyone else and while the per-trip switch `dashboard_v2` is off. A body carries no chat id, title or user.
  const companionWriteAttempts: Attempts = new Map();
  const companionSwitchOn = (tripId: string) => featureEnabled(deps.db, tripId, DASHBOARD_V2_SWITCH, deps.emailAuthLog);

  app.get("/v1/trips/:id/companion", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "GET /v1/trips/:id/companion", async () => {
      const member = await membership(deps, tripId, user.id);
      if (!member || !isOrganizerRole(member.role) || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!(await companionSwitchOn(tripId))) return reply.code(404).send({ error: "NOT_FOUND" });
      return readCompanionSettings(deps.db, tripId);
    });
  });

  app.put("/v1/trips/:id/companion", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    if (!admitLogin(companionWriteAttempts, user.id, 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
    }
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "PUT /v1/trips/:id/companion", async () => {
      // 1. Entitled first: a caller who is not the owner learns nothing from a malformed body.
      if (!(await telegramGroupOwnerOf(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!(await companionSwitchOn(tripId))) return reply.code(404).send({ error: "NOT_FOUND" });
      // 2. Everything validated BEFORE anything is written, so a bad level never leaves a half-applied rename.
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) return reply.code(400).send({ error: "INVALID_REQUEST" });
      const { name, level, renamePolicy } = body as { name?: unknown; level?: unknown; renamePolicy?: unknown };
      if (name === undefined && level === undefined && renamePolicy === undefined) return reply.code(400).send({ error: "INVALID_REQUEST" });
      let names: string[] | null = null;
      if (name !== undefined) {
        const checked = checkCompanionName(name);
        if (!checked.ok) return reply.code(400).send({ error: "INVALID_COMPANION_NAME", message: checked.sentence });
        names = checked.names;
      }
      if (level !== undefined && level !== 1 && level !== 2 && level !== 3) {
        return reply.code(400).send({ error: "INVALID_COMPANION_LEVEL", message: COMPANION_INVALID_LEVEL });
      }
      // Exactly one of the two literal strings; a null, a list, a number or a near miss ("Everyone") is refused, never coerced.
      if (renamePolicy !== undefined && !isRenamePolicy(renamePolicy)) {
        return reply.code(400).send({ error: "INVALID_COMPANION_RENAME_POLICY", message: COMPANION_INVALID_RENAME_POLICY });
      }
      if (level !== undefined && (await companionGroups(deps.db, tripId)).length === 0) {
        return reply.code(409).send({ error: "NO_GROUPS", message: COMPANION_NO_GROUPS });
      }
      // 3. The writes: the same functions `/name` and `/proactive` call (and one for the rename policy, which `/name` reads).
      if (names && (await setAssistantNames(deps.db, tripId, names)) === null) return reply.code(404).send({ error: "NOT_FOUND" });
      if (renamePolicy !== undefined) {
        const previous = await setRenamePolicy(deps.db, tripId, renamePolicy);
        if (previous === null) return reply.code(404).send({ error: "NOT_FOUND" });
        // Logged when it MOVED, with the new value only: no chat id, no name, no user.
        if (previous !== renamePolicy) {
          const log = deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`));
          log(structuredLog("info", "trip_bot.rename_policy_changed", { via: "dashboard", rename_policy: renamePolicy }));
        }
      }
      if (level !== undefined) {
        const log = deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`));
        // The portal has no analytics emitter (it lives in the relay's queue), so the change is logged the way `/proactive` logs it
        // (relay/dispatch.ts, `trip_bot.proactive_changed`): one line per group that moved, never a chat id.
        for (const previous of await setCompanionLevel(deps.db, tripId, level)) {
          log(structuredLog("info", "trip_bot.proactive_changed", { via: "dashboard", proactive_level: level, previous_level: previous }));
        }
      }
      // 4. The answer is read back, never echoed from the request: it is what the companion will act on.
      return readCompanionSettings(deps.db, tripId);
    });
  });

  // THE PEOPLE TILE (x-dashboard-people-and-status P3): who is on the trip, whether each person has used the site, and whether they are
  // in the chats (people.ts says where each fact comes from). A read, but of other people's presence, so policy "account": a Telegram-minted
  // session is refused (403, before anything is read) and everyone else without the owner's or an organizer's dashboard access, a trip
  // that is not theirs, and a trip whose switch `dashboard_v2` is off get ONE 404, BEFORE the trip site, the gateway or Telegram is asked.
  // The body is names and states only: no Telegram id or digest, no phone digit, no chat title, no chat id.
  const peopleReadAttempts: Attempts = new Map();
  const chatMembership = new ChatMembershipChecker({
    // Read at each question: `telegramGroups` is set after the app is built (server.ts). With no adapter every Telegram answer is "unknown".
    getChatMember: (chatId, userId) => {
      const api = deps.telegramGroups;
      if (!api?.getChatMember) return Promise.reject(new Error("no Telegram adapter"));
      return api.getChatMember(chatId, userId);
    },
  });
  app.get("/v1/trips/:id/people", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "GET /v1/trips/:id/people", async () => {
      const member = await membership(deps, tripId, user.id);
      if (!member || !isOrganizerRole(member.role) || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!(await companionSwitchOn(tripId))) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!admitLogin(peopleReadAttempts, user.id, 30)) return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
      return buildPeopleView(deps, chatMembership, tripId);
    });
  });

  // THE PEOPLE A GROUP MEMBER LINKED THEMSELVES AS (x-telegram-identity-link, AC-16 and AC-17): the organizer's list of self-made Telegram
  // links and the control that ends one. Policy "account" (a Telegram-minted session is refused 403 before the handler, by the portal's
  // default-deny scope), and the SAME viewers as the People panel: the owner or an organizer with dashboard access. A member, a secondary
  // organizer (no dashboard access), another trip's owner and a trip whose switch `telegram_identity_link` is off get ONE 404, before the
  // trip site, the gateway or Telegram is asked. The list is a traveller, the person's Telegram first name and @handle, and a date: never an
  // id, a digest, a chat id or a group title. A Release clears the site's id only if it still equals the one the link held, deletes the link,
  // and blocks that Telegram account from being asked again on this trip; nothing is sent to the released person.
  const identityLinkAttempts: Attempts = new Map();
  // The viewer is the People panel's: the owner or an organizer with dashboard access. The SWITCH is deliberately not part of it: a
  // trip whose switch was turned off after people linked themselves must still be able to list and Release those links (the way
  // back). With the switch off a trip WITH links answers; a trip with none is the same single 404 as a stranger.
  const identityLinkViewer = async (tripId: string, userId: string): Promise<boolean> => {
    const member = await membership(deps, tripId, userId);
    return Boolean(member && isOrganizerRole(member.role) && member.dashboard_access);
  };
  app.get("/v1/trips/:id/telegram-identity-links", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "GET /v1/trips/:id/telegram-identity-links", async () => {
      if (!(await identityLinkViewer(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!admitLogin(identityLinkAttempts, user.id, 30)) return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
      const switchOn = await featureEnabled(deps.db, tripId, IDENTITY_SWITCH, deps.emailAuthLog);
      // A link whose traveller the site no longer lists does not outlive them (AC-19): cleaned when the roster is next read. With the
      // switch off the trip site is not asked at all: this is then only the way back to links that already exist.
      if (switchOn) await reconcileSelfLinks(deps.db, tripId, await fetchTripRoster(deps, tripId)).catch(() => 0);
      const links = await listSelfLinks(deps.db, tripId);
      if (!switchOn && links.length === 0) return reply.code(404).send({ error: "NOT_FOUND" });
      return { links };
    });
  });
  app.delete("/v1/trips/:id/telegram-identity-links/:linkId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const params = request.params as { id?: string; linkId?: string };
    const tripId = params.id ?? "";
    return telegramGroupRoute(reply, "DELETE /v1/trips/:id/telegram-identity-links/:linkId", async () => {
      if (!(await identityLinkViewer(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!admitLogin(identityLinkAttempts, user.id, 30)) return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
      const site = httpIdentitySite({
        runtimeOrigin: deps.runtimeOrigin, runtimeExchangeKey: deps.runtimeExchangeKey,
        gateway: new HttpTripPhotoGateway({ runtimeOrigin: deps.runtimeOrigin, exchangeKey: deps.runtimeExchangeKey }),
      });
      const released = await releaseSelfLink(deps.db, { site, ...(deps.emailAuthLog ? { log: deps.emailAuthLog } : {}) }, { tripId, linkId: params.linkId ?? "" });
      if (!released.ok) {
        if (released.reason === "NOT_FOUND") return reply.code(404).send({ error: "NOT_FOUND" });
        return reply.code(502).send({ error: "SITE_UNREACHABLE" });
      }
      return { status: "released" };
    });
  });

  // A WHATSAPP GROUP MEMBER IS RECOGNISED AS A TRAVELLER (x-whatsapp-identity-link, AC-5 to AC-9, AC-15, AC-16, AC-18): the organizer's one-pass
  // "who is who" list, Confirm, Confirm all, "Not a member", and the list of links this feature made with Release. All policy "account" (a
  // Telegram-minted session is refused 403 before the handler), and the SAME viewers as the People panel: the owner or an organizer with
  // dashboard access. A member, a secondary organizer (no dashboard access), another trip's owner, a trip whose switch is off and a trip that
  // is not theirs get ONE 404 before the trip site, the gateway or the roster is asked. As on Telegram, the list of LINKS and Release stay
  // reachable when the switch is off for a trip that HAS links (the way back); a trip that never had any is the same single 404.
  // Bodies carry only opaque ids (`wip_`, `tpl_`) and names: never a `wa_` id, a digest, a number, a chat id or a group title.
  const whatsappPeopleAttempts: Attempts = new Map();
  const whatsappSenderSite = () => httpSenderSite({ runtimeOrigin: deps.runtimeOrigin, runtimeExchangeKey: deps.runtimeExchangeKey, ...(deps.emailAuthLog ? { log: deps.emailAuthLog } : {}) });
  const whatsappPeopleGate = async (tripId: string, userId: string, reply: FastifyReply): Promise<boolean> => {
    if (!(await identityLinkViewer(tripId, userId))) { reply.code(404).send({ error: "NOT_FOUND" }); return false; }
    if (!(await featureEnabled(deps.db, tripId, WHATSAPP_IDENTITY_SWITCH, deps.emailAuthLog))) { reply.code(404).send({ error: "NOT_FOUND" }); return false; }
    if (!admitLogin(whatsappPeopleAttempts, userId, 60)) { reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" }); return false; }
    return true;
  };
  const TRAVELLER_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
  const confirmError = (reply: FastifyReply, reason: "NOT_FOUND" | "TRAVELLER_UNAVAILABLE" | "TAKEN" | "SITE_UNREACHABLE") => {
    if (reason === "NOT_FOUND") return reply.code(404).send({ error: "NOT_FOUND" });
    if (reason === "TAKEN") return reply.code(409).send({ error: "TAKEN" });
    if (reason === "TRAVELLER_UNAVAILABLE") return reply.code(400).send({ error: "TRAVELLER_UNAVAILABLE" });
    return reply.code(502).send({ error: "SITE_UNREACHABLE" });
  };
  app.get("/v1/trips/:id/whatsapp-people", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "GET /v1/trips/:id/whatsapp-people", async () => {
      if (!(await whatsappPeopleGate(tripId, user.id, reply))) return reply;
      const site = whatsappSenderSite();
      // A link whose traveller the site no longer lists does not outlive them (AC-18), cleaned when the roster is read; a roster that
      // fails deletes nothing.
      await reconcileIdentityLinks(deps.db, tripId, await site.roster(tripId)).catch(() => 0);
      return listWhatsAppPeople({ db: deps.db, site, ...(deps.emailAuthLog ? { log: deps.emailAuthLog } : {}) }, tripId);
    });
  });
  app.post("/v1/trips/:id/whatsapp-people/:rowId/confirm", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const params = request.params as { id?: string; rowId?: string };
    const tripId = params.id ?? "";
    return telegramGroupRoute(reply, "POST /v1/trips/:id/whatsapp-people/:rowId/confirm", async () => {
      if (!(await whatsappPeopleGate(tripId, user.id, reply))) return reply;
      const username = (request.body as { username?: unknown } | null)?.username;
      if (typeof username !== "string" || !TRAVELLER_NAME.test(username)) return reply.code(400).send({ error: "INVALID_REQUEST" });
      const done = await confirmSender({ db: deps.db, site: whatsappSenderSite(), ...(deps.emailAuthLog ? { log: deps.emailAuthLog } : {}) }, { tripId, rowId: params.rowId ?? "", username });
      if (!done.ok) return confirmError(reply, done.reason);
      return { status: "linked" };
    });
  });
  app.post("/v1/trips/:id/whatsapp-people/confirm-many", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "POST /v1/trips/:id/whatsapp-people/confirm-many", async () => {
      if (!(await whatsappPeopleGate(tripId, user.id, reply))) return reply;
      const pairs = (request.body as { pairs?: unknown } | null)?.pairs;
      if (!Array.isArray(pairs) || pairs.length === 0 || pairs.length > 100) return reply.code(400).send({ error: "INVALID_REQUEST" });
      const clean: Array<{ rowId: string; username: string }> = [];
      for (const pair of pairs) {
        const rowId = (pair as { rowId?: unknown } | null)?.rowId;
        const username = (pair as { username?: unknown } | null)?.username;
        if (typeof rowId !== "string" || typeof username !== "string" || !TRAVELLER_NAME.test(username)) return reply.code(400).send({ error: "INVALID_REQUEST" });
        clean.push({ rowId, username });
      }
      return confirmMany({ db: deps.db, site: whatsappSenderSite(), ...(deps.emailAuthLog ? { log: deps.emailAuthLog } : {}) }, { tripId, pairs: clean });
    });
  });
  const hideRoute = (action: "ignore" | "unignore") => async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const params = request.params as { id?: string; rowId?: string };
    const tripId = params.id ?? "";
    return telegramGroupRoute(reply, `POST /v1/trips/:id/whatsapp-people/:rowId/${action}`, async () => {
      if (!(await whatsappPeopleGate(tripId, user.id, reply))) return reply;
      const done = await setSenderIgnored(deps.db, { tripId, rowId: params.rowId ?? "", ignored: action === "ignore" });
      if (done === "NOT_FOUND") return reply.code(404).send({ error: "NOT_FOUND" });
      if (done === "LINKED") return reply.code(409).send({ error: "LINKED" });
      return { status: action === "ignore" ? "ignored" : "restored" };
    });
  };
  app.post("/v1/trips/:id/whatsapp-people/:rowId/ignore", hideRoute("ignore"));
  app.post("/v1/trips/:id/whatsapp-people/:rowId/unignore", hideRoute("unignore"));
  app.get("/v1/trips/:id/whatsapp-identity-links", async (request, reply) => {
    const user = await requireUser(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "GET /v1/trips/:id/whatsapp-identity-links", async () => {
      if (!(await identityLinkViewer(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!admitLogin(whatsappPeopleAttempts, user.id, 60)) return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
      const switchOn = await featureEnabled(deps.db, tripId, WHATSAPP_IDENTITY_SWITCH, deps.emailAuthLog);
      // With the switch off the trip site is not asked at all: this is then only the way back to links that already exist.
      if (switchOn) await reconcileIdentityLinks(deps.db, tripId, await whatsappSenderSite().roster(tripId)).catch(() => 0);
      const links = await listIdentityLinks(deps.db, tripId);
      if (!switchOn && links.length === 0) return reply.code(404).send({ error: "NOT_FOUND" });
      return { links };
    });
  });
  app.delete("/v1/trips/:id/whatsapp-identity-links/:linkId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    const params = request.params as { id?: string; linkId?: string };
    const tripId = params.id ?? "";
    return telegramGroupRoute(reply, "DELETE /v1/trips/:id/whatsapp-identity-links/:linkId", async () => {
      if (!(await identityLinkViewer(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!admitLogin(whatsappPeopleAttempts, user.id, 60)) return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
      const released = await releaseIdentityLink({ db: deps.db, site: whatsappSenderSite(), ...(deps.emailAuthLog ? { log: deps.emailAuthLog } : {}) }, { tripId, linkId: params.linkId ?? "" });
      if (!released.ok) {
        if (released.reason === "NOT_FOUND") return reply.code(404).send({ error: "NOT_FOUND" });
        return reply.code(502).send({ error: "SITE_UNREACHABLE" });
      }
      return { status: "released" };
    });
  });

  // EDIT TRIP (x-dashboard-user-pages S4, first slice): the name, destination and type of the trip. The owner's alone on a full session
  // (policy "account"; ten a minute per user), behind the per-trip switch `dashboard_v2`: every other caller, and a trip that is not theirs,
  // gets one 404 BEFORE anything is read or written. Everything is validated first. The name goes to the trip's SITE first (so a site that
  // is down changes nothing here), then the trip row; the destination and type are labels the control plane holds, and the site shows
  // neither. The row is marked as edited, so confirming an interview again cannot undo it. Dates are a later slice.
  const tripDetailsAttempts: Attempts = new Map();
  app.patch("/v1/trips/:id", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    if (!admitLogin(tripDetailsAttempts, user.id, 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
    }
    const tripId = (request.params as { id?: string }).id ?? "";
    return telegramGroupRoute(reply, "PATCH /v1/trips/:id", async () => {
      if (!(await telegramGroupOwnerOf(tripId, user.id))) return reply.code(404).send({ error: "NOT_FOUND" });
      if (!(await companionSwitchOn(tripId))) return reply.code(404).send({ error: "NOT_FOUND" });
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) return reply.code(400).send({ error: "INVALID_REQUEST" });
      const fields = body as Record<string, unknown>;
      if (Object.keys(fields).some((key) => key !== "name" && key !== "destination" && key !== "type")) return reply.code(400).send({ error: "INVALID_REQUEST" });
      if (fields.name === undefined && fields.destination === undefined && fields.type === undefined) return reply.code(400).send({ error: "INVALID_REQUEST" });
      let name: string | undefined;
      let destination: string | undefined;
      if (fields.name !== undefined) {
        const checked = checkTripText(fields.name, "name");
        if (!checked.ok) return reply.code(400).send({ error: "INVALID_TRIP_NAME", message: checked.sentence });
        name = checked.value;
      }
      if (fields.destination !== undefined) {
        const checked = checkTripText(fields.destination, "destination");
        if (!checked.ok) return reply.code(400).send({ error: "INVALID_TRIP_DESTINATION", message: checked.sentence });
        destination = checked.value;
      }
      if (fields.type !== undefined && !(TRIP_TYPES as readonly unknown[]).includes(fields.type)) {
        return reply.code(400).send({ error: "INVALID_TRIP_TYPE", message: "The trip type is family, couple, group or other." });
      }
      const log = deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`));
      // A trip with no ready site has nothing to rename: the button is not shown for it, and the answer says why.
      const ready = await deps.db.query("SELECT 1 FROM control_plane.runtime_routes WHERE trip_id = $1 AND state = 'ready'", [tripId]);
      if (!ready.rowCount) return reply.code(409).send({ error: "SITE_NOT_READY", message: "The trip site is not ready yet, so its details cannot be changed yet." });
      // The site first, for the name: a site that cannot take it leaves the row as it was. The row keeps the name AS THE SITE STORED IT.
      if (name !== undefined) {
        if (!deps.runtimeAccounts.setTripName) return reply.code(503).send({ error: "SITE_UNAVAILABLE", message: "The trip site cannot take a new name right now. Try again in a minute." });
        try {
          name = await deps.runtimeAccounts.setTripName({ tripId, title: name, updatedBy: user.id });
        } catch {
          log(structuredLog("warn", "trip_details.site_unreachable", { field: "name" }));
          return reply.code(502).send({ error: "SITE_UNREACHABLE", message: "The trip site did not confirm the new name. Try again in a minute; saving again sets it right." });
        }
      }
      const edited = [name !== undefined && "name", destination !== undefined && "destination", fields.type !== undefined && "type"].filter(Boolean) as string[];
      try {
        const updated = await deps.db.query(
          `UPDATE control_plane.trips
              SET title = COALESCE($2, title), destination_label = COALESCE($3, destination_label), trip_type = COALESCE($4, trip_type),
                  details_edited_at = now(), updated_at = now(),
                  details_edited_fields = ARRAY(SELECT DISTINCT field FROM unnest(details_edited_fields || $5::text[]) AS field ORDER BY field)
            WHERE id = $1`,
          [tripId, name ?? null, destination ?? null, typeof fields.type === "string" ? fields.type : null, edited],
        );
        if (!updated.rowCount) return reply.code(404).send({ error: "NOT_FOUND" });
      } catch {
        // The site may already show the new name: never the database's own words, and the same action puts the two right.
        log(structuredLog("error", "trip_details.row_write_failed", { fields: edited.join(",") }));
        return reply.code(500).send({ error: "SAVE_FAILED", message: "The change did not save completely. Try again; saving again sets it right." });
      }
      // Which fields moved, never their values: a name is the family's, and logs are not the place for it.
      log(structuredLog("info", "trip_details.edited", { via: "dashboard", fields: edited.join(",") }));
      const read = (await deps.db.query<{ title: string | null; destination_label: string | null; trip_type: string | null }>(
        "SELECT title, destination_label, trip_type FROM control_plane.trips WHERE id = $1", [tripId])).rows[0]!;
      return { id: tripId, title: read.title, destination: read.destination_label, tripType: read.trip_type ?? "other" };
    });
  });

  // A TRIP LINK for a secondary organizer (#523): the trip's MAIN organizer (its owner, with dashboard access) hands it to
  // somebody, who then organizes THIS trip from Telegram and gets its organizer view on the trip site. It MINTS a way into the
  // trip, so a Telegram-minted (scoped) session may not ask for one - policy "account", a password or Google sign-in only - and a
  // secondary organizer has no dashboard session at all. Not the owner, not a trip at all, retired: one 404.
  const secondaryLinkAttempts: Attempts = new Map();
  app.post("/v1/trips/:id/secondary-organizer-link", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    reply.header("cache-control", "private, no-store");
    if (!admitLogin(secondaryLinkAttempts, user.id, 10)) {
      return reply.header("retry-after", "60").code(429).send({ error: "RATE_LIMITED" });
    }
    const tripId = (request.params as { id?: string }).id ?? "";
    const issued = await issueSecondaryOrganizerToken(deps.db, { userId: user.id, tripId, ttlSeconds: deps.telegramLinkTtlSeconds });
    if (!issued.ok) return reply.code(404).send({ error: "NOT_FOUND" });
    return reply.code(201).send({
      deepLink: `https://t.me/${deps.telegramBotUsername}?start=${encodeURIComponent(issued.token)}`,
      expiresAt: issued.expiresAt.toISOString(),
    });
  });

  // The main organizer removes a secondary organizer. Effective at once (secondary-organizers.ts `removeSecondaryOrganizer`).
  app.delete("/v1/trips/:id/secondary-organizers/:secondaryId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const params = request.params as { id?: string; secondaryId?: string };
    const removed = await removeSecondaryOrganizer(deps.db, { actorUserId: user.id, tripId: params.id ?? "", secondaryId: params.secondaryId ?? "" });
    if (!removed.ok) return reply.code(404).send({ error: "NOT_FOUND" });
    return { status: "removed" };
  });

  // Safe recovery metadata only: the original plaintext enrollment is never
  // persisted, reconstructed, or returned here.
  app.get("/v1/trips/:id/interview-link", async (request, reply) => {
    const user = await requireUser(request, reply, deps); if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    // A LIVE interview is one the organizer can still answer in: a confirmed one, or one that has not
    // expired. An unconfirmed session whose `expired_at` is set is closed -- the bot tells whoever writes
    // to it so -- and counting it made the page offer "Continue in Telegram" to a chat that had stopped
    // listening (#513). That is the very fact `replaceEnrollment` refuses on (a live or confirmed session
    // is INTERVIEW_ALREADY_STARTED; a closed one is a paused interview it will replace the link for), so
    // `has_interview` alone decides `recoverable`: the page must never be offered a replacement the route
    // would then refuse. `paused` lets an `intake_in_progress` trip be replaceable, as the route allows.
    const result = await deps.db.query<{ lifecycle_state: string; id: string | null; expires_at: Date | null; has_interview: boolean; paused: boolean }>(
      `SELECT t.lifecycle_state,e.id,e.expires_at,
         EXISTS(SELECT 1 FROM control_plane.intake_sessions s WHERE s.trip_id=t.id
                  AND (s.state='confirmed' OR s.expired_at IS NULL)) AS has_interview,
         (${pausedInterviewSessionSql("t.id")} IS NOT NULL) AS paused
       FROM control_plane.trips t
       JOIN control_plane.trip_memberships m ON m.trip_id=t.id
       LEFT JOIN control_plane.interview_enrollments e ON e.trip_id=t.id AND e.state='issued' AND e.expires_at>now()
       WHERE t.id=$1 AND m.user_id=$2 AND m.status='active' AND m.role='owner' AND m.dashboard_access=true`, [tripId,user.id]);
    const row = result.rows[0]; if (!row) return reply.code(404).send({ error: "NOT_FOUND" });
    return reply.header("cache-control", "private, no-store").send({
      activeEnrollment: row.id ? { id: row.id, expiresAt: row.expires_at!.toISOString() } : null,
      recoverable: Boolean(row.id) && !row.has_interview && (row.lifecycle_state === "draft" || (row.lifecycle_state === "intake_in_progress" && row.paused)),
      hasInterview: row.has_interview,
      telegramChatUrl: `https://t.me/${deps.telegramBotUsername}`,
    });
  });

  app.post("/v1/trips/:id/interview-link/replace", async (request, reply) => {
    const user = await requireMutation(request, reply, deps); if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const expectedEnrollmentId = (request.body as { expectedEnrollmentId?: unknown } | null)?.expectedEnrollmentId;
    if (typeof expectedEnrollmentId !== "string" || !/^enrl_[A-Za-z0-9]{8,64}$/.test(expectedEnrollmentId)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    const result = await replaceEnrollment(deps.db, user.id, tripId, expectedEnrollmentId, { enrollmentTtlSeconds: deps.enrollmentTtlSeconds });
    if (!result.ok) return reply.code(result.reason === "NOT_OWNER" ? 404 : 409).send({ error: result.reason === "NOT_OWNER" ? "NOT_FOUND" : result.reason });
    return reply.header("cache-control", "private, no-store").code(201).send({
      enrollmentId: result.enrollmentId,
      deepLink: `https://t.me/${deps.telegramBotUsername}?start=${encodeURIComponent(result.token)}`,
      expiresAt: result.expiresAt.toISOString(),
    });
  });

  app.post("/v1/trips/:id/provisioning-request", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member || member.role !== "owner" || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    const generated = await generatePlan(deps.db, tripId, opaque("corr", 12));
    if (!generated.ok) {
      const status = generated.reason === "NO_COMPATIBLE_RELEASE" || generated.reason === "ORGANIZER_NOT_ON_ROSTER" ? 422 : 409;
      return reply.code(status).send({ error: generated.reason });
    }
    await recordFunnelEvent(deps.db, "provisioning_requested", { userId: user.id, tripId });
    return reply.code(201).send({ planId: generated.planId, digest: generated.planDigest, planStatus: "pending_approval" });
  });

  // "Try again" on a build that failed for good (the worker used up its attempts: `jobs.state = 'failed'`).
  // The main organizer only - role 'owner' with dashboard access, as for provisioning-request; a secondary organizer
  // (#523) holds a runtime-only 'organizer' membership and a member holds neither, so both are refused.
  //
  // One tap re-runs the build WITHOUT the review step. Reusing `retryProvision` (the same mechanism as
  // POST /v1/trips/:id/plan/retry and the admin dashboard's Retry) builds a plan from the same confirmed intake, and
  // the tap itself is the approval: the organizer already approved this build once and nothing about it has changed
  // except that it failed, so a second review would only be a second tap for the same decision. If the approval step
  // somehow fails the new plan is left `pending_approval`, which is the ordinary PlanReview state: recoverable.
  app.post("/v1/trips/:id/provisioning-retry", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member) return reply.code(404).send({ error: "NOT_FOUND" });
    if (member.role !== "owner" || !member.dashboard_access) return reply.code(403).send({ error: "NOT_OWNER" });
    // Only a build that has finished failing. The same "latest plan" row `tripDetail` shows the page, so what the
    // button offers is what the route accepts. A queued, running or pending one is 409: never a second build.
    // A suspended trip's jobs are not claimed until an admin resumes it, so a retry would sit approved and unseen
    // and then run unannounced on resume: refused here, and the page does not offer it. (A retired trip is refused
    // by `retryProvision` itself under its trips lock: TRIP_RETIRED.)
    const tripState = await deps.db.query<{ suspended: boolean }>("SELECT suspended_at IS NOT NULL AS suspended FROM control_plane.trips WHERE id = $1", [tripId]);
    if (tripState.rows[0]?.suspended) return reply.code(409).send({ error: "TRIP_SUSPENDED" });
    const latest = await deps.db.query<{ job_state: string | null }>(
      `SELECT j.state AS job_state FROM control_plane.plans p
       LEFT JOIN control_plane.jobs j ON j.plan_id = p.id
       WHERE p.trip_id = $1 ORDER BY p.created_at DESC LIMIT 1`, [tripId]);
    if (latest.rows[0]?.job_state !== "failed") return reply.code(409).send({ error: "NOT_FAILED" });
    const retried = await retryProvision(deps.db, tripId, opaque("corr", 12));
    if (!retried.ok) {
      const status = retried.reason === "TRIP_NOT_FOUND" ? 404
        : retried.reason === "NO_COMPATIBLE_RELEASE" || retried.reason === "ORGANIZER_NOT_ON_ROSTER" ? 422
        : 409;
      return reply.code(status).send({ error: retried.reason });
    }
    const approval = await issueApproval(deps.db, retried.planId, `user:${user.id}`, deps.approvalTtlSeconds, {
      operatorChatId: deps.operatorChatId,
    });
    if (!approval.ok) {
      // A plan created a moment ago cannot be refused, so this is a real fault: say so rather than report a success.
      emailAuthLog(structuredLog("error", "portal.provisioning_retry_approval_failed", { trip_id: tripId, plan_id: retried.planId, reason: approval.reason }));
      return reply.code(500).send({ error: "APPROVAL_FAILED" });
    }
    return reply.code(201).send({ planId: retried.planId, planStatus: "approved", jobId: retried.jobId });
  });

  // The organizer reviews the plan they just created, then approves or rejects
  // it. Twin of app.ts's POST /v1/plans/:planId/approve — same decision, same
  // authorizer, different auth surface (this one takes the SPA's cookie+CSRF
  // session). There is no operations-review queue: the operator is notified
  // when an approval lands, and provisioning never waits on that DM.
  //
  // Both routes are trip-scoped so the owner check and the plan are read
  // together; a plan whose trip the caller does not own is 404, not 403.
  async function ownedPendingPlan(
    request: FastifyRequest, reply: FastifyReply, userId: string,
  ): Promise<{ planId: string; tripId: string } | null> {
    const params = request.params as { id?: string; planId?: string };
    const tripId = params.id ?? "";
    const planId = params.planId ?? "";
    const member = await membership(deps, tripId, userId);
    if (!member || member.role !== "owner" || !member.dashboard_access) {
      reply.code(404).send({ error: "NOT_FOUND" });
      return null;
    }
    const plan = await deps.db.query<{ id: string }>(
      "SELECT id FROM control_plane.plans WHERE id = $1 AND trip_id = $2",
      [planId, tripId],
    );
    if (!plan.rows[0]) {
      reply.code(404).send({ error: "NOT_FOUND" });
      return null;
    }
    return { planId, tripId };
  }

  app.post("/v1/trips/:id/plans/:planId/approve", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const owned = await ownedPendingPlan(request, reply, user.id);
    if (!owned) return;
    const result = await issueApproval(deps.db, owned.planId, `user:${user.id}`, deps.approvalTtlSeconds, {
      operatorChatId: deps.operatorChatId,
    });
    if (!result.ok) return reply.code(result.reason === "ALREADY_APPROVED" ? 409 : 422).send({ error: result.reason });
    await recordFunnelEvent(deps.db, "provisioning_approved", { userId: user.id, tripId: owned.tripId });
    return { approvalId: result.approvalId, expiresAt: result.expiresAt.toISOString() };
  });

  app.post("/v1/trips/:id/plans/:planId/reject", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const owned = await ownedPendingPlan(request, reply, user.id);
    if (!owned) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const code = typeof body.reasonCode === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(body.reasonCode) ? body.reasonCode : "ORGANIZER_REJECTED";
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      // Guarded on status rather than a review row: only a plan still awaiting
      // a decision can be rejected, and the UPDATE's own rowCount is the lock.
      const superseded = await client.query(
        "UPDATE control_plane.plans SET status = 'superseded', updated_at = now() WHERE id = $1 AND status = 'pending_approval'",
        [owned.planId]);
      if (!superseded.rowCount) { await client.query("ROLLBACK"); return reply.code(409).send({ error: "PLAN_NOT_PENDING" }); }
      await client.query("UPDATE control_plane.jobs SET state = 'cancelled', updated_at = now() WHERE plan_id = $1 AND state = 'waiting_for_user_action'", [owned.planId]);
      await client.query("UPDATE control_plane.trips SET lifecycle_state = 'intake_confirmed', updated_at = now() WHERE id = $1", [owned.tripId]);
      await client.query("COMMIT");
      return { state: "rejected", reasonCode: code };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally { client.release(); }
  });

  app.post("/v1/trips/:id/site-invites", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member || !["owner", "organizer"].includes(member.role) || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    // A trip its owner asked to remove takes no new invite. Once it is removed it answers as a trip that is not the caller's.
    // The insert below reads the mark again, under a lock, so a request arriving in between still leaves no invite.
    const refuseForRemoval = async (): Promise<boolean> => {
      const found = await deps.db.query<{ asked: boolean; removed: boolean }>(
        `SELECT t.deletion_requested_at IS NOT NULL AS asked, ${REMOVED_BY_OWNER_SQL} AS removed FROM control_plane.trips t WHERE t.id = $1`, [tripId]);
      if (!found.rows[0]?.asked) return false;
      reply.code(found.rows[0].removed ? 404 : 409).send({ error: found.rows[0].removed ? "NOT_FOUND" : "DELETION_REQUESTED" });
      return true;
    };
    if (await refuseForRemoval()) return reply;
    const body = request.body as Record<string, unknown>;
    const displayName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 120) : "";
    const runtimeUsername = typeof body.runtimeUsername === "string" ? body.runtimeUsername.toLowerCase().trim() : "";
    if (!displayName || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(runtimeUsername)) return reply.code(400).send({ error: "INVALID_REQUEST" });
    let participantExists = false;
    try {
      participantExists = await deps.runtimeAccounts.participantExists({ tripId, runtimeUsername });
    } catch {
      return reply.code(409).send({ error: "RUNTIME_NOT_READY" });
    }
    if (!participantExists) return reply.code(409).send({ error: "RUNTIME_PARTICIPANT_NOT_FOUND" });
    const token = base64url(32);
    const inviteId = opaque("invite");
    try {
      const made = await deps.db.query(
        `INSERT INTO control_plane.site_invites(id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at)
         SELECT $1, t.id, $3, $4, $5, $6, 'unused', now() + interval '7 days'
           FROM control_plane.trips t WHERE t.id = $2 AND t.deletion_requested_at IS NULL
           FOR SHARE OF t`,
        [inviteId, tripId, user.id, displayName, runtimeUsername, sha256(token)],
      );
      if (!made.rowCount) return (await refuseForRemoval()) ? reply : reply.code(404).send({ error: "NOT_FOUND" });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "INVITE_ALREADY_EXISTS" });
      throw error;
    }
    return reply.code(201).send({ id: inviteId, status: "unused", joinUrl: `${deps.publicOrigin}/join#token=${token}` });
  });

  app.delete("/v1/trips/:id/site-invites/:inviteId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const params = request.params as { id?: string; inviteId?: string };
    const member = await membership(deps, params.id ?? "", user.id);
    if (!member || !["owner", "organizer"].includes(member.role) || !member.dashboard_access) return reply.code(404).send({ error: "NOT_FOUND" });
    const result = await deps.db.query(
      "UPDATE control_plane.site_invites SET state = 'revoked', updated_at = now() WHERE id = $1 AND trip_id = $2 AND state = 'unused'",
      [params.inviteId, params.id]);
    if (result.rowCount) return { status: "revoked" };
    // A REDEEMED invite is a person on the trip: revoking it removes them, with
    // everything removing a member does (member-removal.ts).
    const redeemed = await deps.db.query<{ redeemed_by: string | null }>(
      "SELECT redeemed_by FROM control_plane.site_invites WHERE id = $1 AND trip_id = $2 AND state = 'redeemed'",
      [params.inviteId, params.id]);
    const target = redeemed.rows[0]?.redeemed_by;
    if (!target) return reply.code(404).send({ error: "NOT_FOUND" });
    const removal = await removeMember(deps.db, { tripId: params.id ?? "", actorUserId: user.id, targetUserId: target });
    if (!removal.ok) return reply.code(removal.status).send({ error: removal.error });
    return { status: "revoked" };
  });

  // Remove a member from the trip. Organizer-side only; anyone else, and any
  // membership that is not on this trip, is the same 404.
  app.delete("/v1/trips/:id/members/:membershipId", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const params = request.params as { id?: string; membershipId?: string };
    const tripId = params.id ?? "";
    const target = await deps.db.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.trip_memberships WHERE id = $1 AND trip_id = $2 AND status = 'active'",
      [params.membershipId ?? "", tripId]);
    const actor = await membership(deps, tripId, user.id);
    if (!actor || !["owner", "organizer"].includes(actor.role) || !actor.dashboard_access || !target.rows[0]) {
      return reply.code(404).send({ error: "NOT_FOUND" });
    }
    const removal = await removeMember(deps.db, { tripId, actorUserId: user.id, targetUserId: target.rows[0].user_id });
    if (!removal.ok) return reply.code(removal.status).send({ error: removal.error });
    return { status: "removed" };
  });

  app.post("/v1/site-invites/inspect", async (request, reply) => {
    const token = (request.body as Record<string, unknown>)?.token;
    if (typeof token !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    const result = await deps.db.query(
      `SELECT i.id, i.intended_display_name, i.runtime_username, i.state, i.expires_at,
              t.title, t.destination_label FROM control_plane.site_invites i
         JOIN control_plane.trips t ON t.id = i.trip_id AND NOT ${REMOVED_BY_OWNER_SQL}
       WHERE i.token_digest = $1`, [sha256(token)]);
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: "NOT_FOUND" });
    const status = row.state === "unused" && new Date(row.expires_at).getTime() < Date.now() ? "expired" : row.state;
    return { id: row.id, displayName: row.intended_display_name, runtimeUsername: row.runtime_username, tripTitle: row.title ?? row.destination_label, status, expiresAt: row.expires_at };
  });

  app.post("/v1/site-invites/redeem", async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const token = body.token;
    const method = body.method;
    if (typeof token !== "string" || (method !== "google" && method !== "password")) return reply.code(400).send({ error: "INVALID_REQUEST" });
    let signedIn = await portalUser(request, deps);
    // Riding a cookie session is a state change on that account: it needs our origin when the browser sends one.
    if (signedIn && originRefused(request, deps)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
    // Joining a trip adds a membership to the signed-in ACCOUNT: account level,
    // so not from a session a Telegram link minted (portal-scope.ts).
    if (signedIn?.scope) return reply.code(ACCOUNT_SIGN_IN_REQUIRED.status).send(ACCOUNT_SIGN_IN_REQUIRED.body);
    const password = method === "password" && typeof body.password === "string" ? body.password : undefined;
    if (method === "password" && (!password || password.length < 8 || password.length > 128)) return reply.code(400).send({ error: "PASSWORD_INVALID" });
    if (method === "google") {
      // Google redemption acts through an existing browser session, so it is
      // a state-changing request and must prove the session's CSRF secret.
      const csrfUser = await requireMutation(request, reply, deps);
      if (!csrfUser) return;
      signedIn = csrfUser;
      if (!signedIn?.googleSubjectDigest) return reply.code(401).send({ error: "GOOGLE_SIGN_IN_REQUIRED" });
    }
    const invites = await deps.db.query<{
      id: string; trip_id: string; intended_display_name: string; runtime_username: string; state: string; expires_at: Date;
    }>(`SELECT i.id, i.trip_id, i.intended_display_name, i.runtime_username, i.state, i.expires_at FROM control_plane.site_invites i
          JOIN control_plane.trips t ON t.id = i.trip_id AND NOT ${REMOVED_BY_OWNER_SQL}
         WHERE i.token_digest = $1`, [sha256(token)]);
    const invite = invites.rows[0];
    if (!invite || invite.state !== "unused") return reply.code(404).send({ error: "NOT_FOUND" });
    if (invite.expires_at.getTime() < Date.now()) {
      // Only from `unused`: a revoke that landed since the read above stands.
      await deps.db.query("UPDATE control_plane.site_invites SET state = 'expired', updated_at = now() WHERE id = $1 AND state = 'unused'", [invite.id]);
      return reply.code(410).send({ error: "INVITE_EXPIRED" });
    }
    // Stable across a rolled-back redemption: the runtime may already have
    // recorded this invite when the control-plane transaction retries.
    const userId = signedIn?.id ?? `user_${sha256(invite.id).slice(7, 39)}`;
    const portalPasswordHash = method === "password" && password ? await hashPortalPassword(password) : null;
    let passwordSession: { sessionToken: string; csrf: string } | null = null;
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query("SELECT state FROM control_plane.site_invites WHERE id = $1 FOR UPDATE", [invite.id]);
      // Asked again in a statement of its own: the lock above may have waited for the close that removed the trip, which
      // revoked this invite in the same transaction. A removed trip's invite is unknown, not "already used".
      const gone = await client.query(`SELECT 1 FROM control_plane.trips t WHERE t.id = $1 AND ${REMOVED_BY_OWNER_SQL}`, [invite.trip_id]);
      if (gone.rowCount) { await client.query("ROLLBACK"); return reply.code(404).send({ error: "NOT_FOUND" }); }
      if (locked.rows[0]?.state !== "unused") { await client.query("ROLLBACK"); return reply.code(409).send({ error: "INVITE_ALREADY_USED" }); }
      if (!signedIn) await client.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', $2)", [userId, invite.intended_display_name]);
      // The runtime adapter is idempotent by invite id. Holding the invite row
      // lock prevents concurrent redemption; if the database transaction later
      // aborts, the same raw invite may safely retry the runtime enrollment.
      await deps.runtimeAccounts.provisionParticipant({
        tripId: invite.trip_id, inviteId: invite.id, userId, runtimeUsername: invite.runtime_username, displayName: invite.intended_display_name,
      });
      if (portalPasswordHash) {
        await client.query(
          `INSERT INTO control_plane.web_password_credentials(user_id, trip_id, runtime_username, password_hash)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, trip_id) DO UPDATE
             SET runtime_username = EXCLUDED.runtime_username, password_hash = EXCLUDED.password_hash, updated_at = now()`,
          [userId, invite.trip_id, invite.runtime_username, portalPasswordHash],
        );
      }
      await client.query(
        `INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access, runtime_access)
         VALUES ($1, $2, $3, 'member', 'active', false, true)
         ON CONFLICT (trip_id, user_id) DO UPDATE SET status = 'active', runtime_access = true`,
        [opaque("memb"), invite.trip_id, userId]);
      await client.query("UPDATE control_plane.site_invites SET state = 'redeemed', redeemed_by = $1, redeemed_at = now(), updated_at = now() WHERE id = $2", [userId, invite.id]);
      if (!signedIn) passwordSession = await createWebSession(client, userId, deps.sessionTtlSeconds, "invite");
      await recordFunnelEvent(client, "invitation_redeemed", { userId, tripId: invite.trip_id });
      // Phase 2 linking, invite flavour. Only for a brand-new account that has
      // just proved itself by holding the invite and choosing a password — never
      // for a redemption riding an existing cookie session (that is a session,
      // not a credential), and only from our own origin.
      let telegramLink: "linked" | "skipped" | undefined;
      const linkRequest = !signedIn && method === "password" ? telegramLinkRequest(body) : null;
      if (linkRequest) {
        telegramLink = "skipped";
        const cfg = deps.telegramMiniApp;
        const verified = cfg?.enabled() && originIsOurs(request, deps)
          ? verifyMiniAppInitData(linkRequest.initData, cfg.botToken, { maxAgeSeconds: cfg.maxAgeSeconds })
          : null;
        if (cfg && verified?.ok && admitLogin(miniAppUserAttempts, sha256(`miniapp:${verified.data.telegramUserId}`), 20)) {
          telegramLink = await linkMemberOrSkip(client, {
            launch: verified.data, maxAgeSeconds: cfg.maxAgeSeconds, userId, tripId: invite.trip_id,
            accountName: invite.intended_display_name, via: "mini_app_invite_redemption",
          }, miniAppLog);
        }
      }
      await client.query("COMMIT");
      if (passwordSession) setWebSessionCookies(reply, deps, passwordSession);
      return { status: "redeemed", tripId: invite.trip_id, appPath: `/trips/${invite.trip_id}/app`, ...(telegramLink ? { telegramLink } : {}) };
    } catch (error) {
      await client.query("ROLLBACK");
      if (error instanceof RuntimeIdentityConflictError) {
        // Nothing was spent: the invite row, the new account and the membership all rolled back.
        // A signed-in account that is already on this trip (the organizer testing their own link) gets its trip back to open;
        // anyone else is told the traveller is bound elsewhere, with no id.
        const onTrip = signedIn ? await membership(deps, invite.trip_id, signedIn.id) : null;
        if (onTrip?.runtime_access) return reply.code(409).send({ error: "ALREADY_ON_TRIP", tripId: invite.trip_id });
        return reply.code(409).send({ error: "IDENTITY_CONFLICT" });
      }
      throw error;
    } finally { client.release(); }
  });

  app.post("/v1/trips/:id/launch", async (request, reply) => {
    const user = await requireMutation(request, reply, deps);
    if (!user) return;
    const tripId = (request.params as { id?: string }).id ?? "";
    const member = await membership(deps, tripId, user.id);
    if (!member?.runtime_access) return reply.code(404).send({ error: "NOT_FOUND" });
    const token = base64url(32);
    await deps.db.query(
      `INSERT INTO control_plane.runtime_launch_grants(id, trip_id, user_id, token_digest, audience, expires_at, session_id)
       VALUES ($1, $2, $3, $4, 'runtime_gateway', now() + interval '90 seconds', $5)`,
      [opaque("launch"), tripId, user.id, sha256(token), user.sessionId],
    );
    await recordFunnelEvent(deps.db, "runtime_launched", { userId: user.id, tripId });
    return { runtimeOrigin: deps.runtimeOrigin, framePath: `/t/${tripId}/`, launchToken: token, expiresInSeconds: 90 };
  });

  app.post("/internal/runtime-launch/consume", async (request, reply) => {
    if (!exchangeKeyMatches(request.headers["x-api-key"], deps.runtimeExchangeKey)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const token = (request.body as Record<string, unknown>)?.token;
    if (typeof token !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    const result = await deps.db.query<{ id: string; trip_id: string; user_id: string; role: string; dashboard_access: boolean; runtime_username: string | null; session_id: string | null }>(
      `UPDATE control_plane.runtime_launch_grants g SET consumed_at = now()
       FROM control_plane.trip_memberships m
       WHERE g.token_digest = $1 AND g.consumed_at IS NULL AND g.expires_at > now()
         AND m.trip_id = g.trip_id AND m.user_id = g.user_id AND m.status = 'active' AND m.runtime_access = true
       RETURNING g.id, g.trip_id, g.user_id, g.session_id, m.role, m.dashboard_access,
         (SELECT i.runtime_username FROM control_plane.site_invites i
          WHERE i.trip_id = g.trip_id AND i.redeemed_by = g.user_id AND i.state = 'redeemed'
          ORDER BY i.redeemed_at DESC LIMIT 1) AS runtime_username`, [sha256(token)]);
    const row = result.rows[0];
    if (!row) return reply.code(401).send({ error: "LAUNCH_INVALID" });
    // The way back to the dashboard, from this deployment's own configured
    // portal origin (no hostname in code). Only an owner/organizer has a
    // dashboard; the trip still re-checks the role before it serves the URL.
    // A secondary organizer (#523) is an 'organizer' with NO dashboard access: no way back to a dashboard they cannot open.
    const dashboardUrl = row.role === "member" || !row.dashboard_access ? null : `${deps.publicOrigin}/trips/${row.trip_id}/setup`;
    return { tripId: row.trip_id, userId: row.user_id, role: row.role, runtimeUsername: row.runtime_username, dashboardUrl, sessionId: row.session_id, audience: "runtime_gateway" };
  });

  // Asked by the gateway (at most every 30 s per session) before it serves a
  // request on a sealed cookie: is the portal session that opened this trip
  // still live, and is its person still active and still entitled to the trip?
  // Signing out of the portal on one device therefore ends the trip session
  // opened from that device and no other; removal from the trip or disabling
  // ends them all. The role the session was opened with must still be the
  // membership's role: a demotion (or promotion) answers no, so the person has to
  // relaunch and is issued a session for the role they now hold. A grant minted before session binding existed carries no
  // session (null) and keeps the earlier rule: any live portal session of the
  // person. Those grants live 90 seconds, so that rule is a rollback aid only.
  // A session a Telegram link minted is SCOPED (portal-scope.ts): it also has to still have this trip in
  // its scope, re-derived from the live link rows here, so an Unlink ends an open trip page.
  app.post("/internal/runtime-sessions/check", async (request, reply) => {
    if (!exchangeKeyMatches(request.headers["x-api-key"], deps.runtimeExchangeKey)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const { tripId, userId, sessionId, role } = (request.body ?? {}) as Record<string, unknown>;
    const optionalText = (value: unknown) => value === undefined || value === null || typeof value === "string";
    if (typeof tripId !== "string" || typeof userId !== "string" || !optionalText(sessionId) || !optionalText(role)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    const result = await deps.db.query(
      `SELECT 1 FROM control_plane.trip_memberships m
       JOIN control_plane.users u ON u.id = m.user_id AND u.status = 'active'
       WHERE m.trip_id = $1 AND m.user_id = $2 AND m.status = 'active' AND m.runtime_access = true
         AND ($4::text IS NULL OR m.role = $4::text)
         AND EXISTS (SELECT 1 FROM control_plane.web_sessions s
                     WHERE s.user_id = m.user_id AND s.revoked_at IS NULL AND s.expires_at > now()
                       AND ($3::text IS NULL OR s.id = $3::text))`,
      [tripId, userId, sessionId ?? null, role ?? null]);
    if (!result.rows[0]) return reply.code(401).send({ error: "SESSION_REVOKED" });
    // A Telegram-minted (scoped) session stays valid only while the trip is in its scope: an Unlink
    // ends an open trip page as it ends the next portal request. Answered exactly as a revoked session.
    if (!(await sessionMayOpenTrip(deps, { userId, tripId, sessionId: typeof sessionId === "string" ? sessionId : null }))) {
      return reply.code(401).send({ error: "SESSION_REVOKED" });
    }
    return { live: true };
  });

  // The by-trip-ID lookup answers where the gateway SENDS a trip's calls (session exchange, participant
  // provisioning, session checks), not where a browser goes. A wildcard trip's private_url is its PUBLIC
  // hostname, which host mode answers 404 for /api/internal/* - so when the route row registered a LAN
  // upstream_url, that LAN origin is the answer, validated by the same
  // upstreamHostAllowed the by-host lookup uses. A registered upstream that is not on the list, any upstream
  // when there is no list, and one another ready route shares, are RUNTIME_ROUTE_INVALID - never a fall-back
  // to the public URL. With no upstream_url (every row written before R2, every host-routed trip's) the answer
  // is the private_url one it always was. private_url itself is untouched.
  app.get("/internal/runtime-routes/:tripId", async (request, reply) => {
    if (!exchangeKeyMatches(request.headers["x-api-key"], deps.runtimeExchangeKey)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const tripId = (request.params as { tripId?: string }).tripId ?? "";
    // One lookup, shared with the group-line poller (runtime-upstream.ts), so both apply the same host allow-list
    // and both reach a wildcard-routed trip at its registered LAN address. tripKey is the KIND of key, never a key.
    const upstream = await runtimeUpstreamFor(deps.db, tripId, deps.runtimeUpstreamHostSuffixes, deps.runtimeUpstreamAllowedHosts);
    if (!upstream.ok) return reply.code(upstream.status).send({ error: upstream.error });
    return { routeRef: upstream.routeRef, upstreamOrigin: upstream.upstreamOrigin, upstreamBasePath: upstream.upstreamBasePath, tripKey: upstream.tripKey };
  });

  // The gateway's host mode asks "which trip is this Host?" (docs/runtime-session-exchange.md, "Host mode").
  // The static `by-host` segment and the `:tripId` parameter cannot capture each other: this path has one more
  // segment than that one, and a trip id that spelled "by-host" would still reach the other handler.
  // Every "no" is the same 404 with the same body (no such host, not ready, no upstream, not a name), so the
  // answer says nothing about which names exist. upstream_url is returned as an origin only, to the gateway,
  // and only when its host is on the operator's allow-list.
  app.get("/internal/runtime-routes/by-host/:host", async (request, reply) => {
    if (!exchangeKeyMatches(request.headers["x-api-key"], deps.runtimeExchangeKey)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const notReady = () => reply.code(404).send({ error: "RUNTIME_NOT_READY" });
    const host = String((request.params as { host?: string }).host ?? "").toLowerCase();
    if (host.length > 253 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return notReady();
    const result = await deps.db.query<{ trip_id: string; route_ref: string; upstream_url: string; trip_key: string; shared: boolean }>(
      `SELECT r.trip_id, r.route_ref, r.upstream_url, r.trip_key, ${UPSTREAM_SHARED_SQL} AS shared
       FROM control_plane.runtime_routes r
       WHERE r.public_host = $1 AND r.state = 'ready' AND r.upstream_url IS NOT NULL`, [host]);
    const row = result.rows[0];
    if (!row) return notReady();
    // One LAN address, one trip: two ready routes on one address send each other's visitors (and keys) to one
    // container, so neither is answered until an operator fixes the rows (boundary review of #599, F2).
    if (row.shared) return reply.code(503).send({ error: "RUNTIME_ROUTE_INVALID" });
    let upstream: URL;
    try { upstream = new URL(row.upstream_url); } catch { return reply.code(503).send({ error: "RUNTIME_ROUTE_INVALID" }); }
    if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password || upstream.pathname !== "/"
      || upstream.search || upstream.hash || /[?#]/.test(row.upstream_url) || !upstreamHostAllowed(upstream.hostname, deps.runtimeUpstreamAllowedHosts)) {
      return reply.code(503).send({ error: "RUNTIME_ROUTE_INVALID" });
    }
    return { tripId: row.trip_id, routeRef: row.route_ref, upstreamOrigin: upstream.origin, tripKey: row.trip_key };
  });
}
