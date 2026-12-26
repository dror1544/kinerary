import { buildApp, type SignupDependencies, type InterviewDependencies, type PlannerDependencies, type ProvisionerDependencies, type ChatRoutingDependencies, type InterviewAgentDependencies, type OperatorDependencies, type AdminDependencies, type AssistantEventsIngestDependencies } from "./app.js";
import { createNotificationAdapter } from "./adapters/notification.js";
import { loadArchitectureProfile, ownerPortalSettings, photoLibraryPortalSettings, validateBeforeProvider, whatsappPortalSettings } from "./config.js";
import { createDatabasePool, databaseReadiness } from "./database.js";
import { dispatchPendingTripNotifications } from "./outbox-dispatcher.js";
import { readSite, startPlanChangePoller } from "./plan-change-poller.js";
import { startAnnouncementWorker } from "./announcement-worker.js";
import { organizerAddressStoreFromRef } from "./organizer-addresses.js";
import type { AnnouncementDeps } from "./announcement-routes.js";
import { announceOwnerLive, ownerLiveSetting } from "./owner-live-health.js";
import type { LiveDeps } from "./owner-live.js";
import { startFlightChangePoller } from "./flight-change-poller.js";
import { startFlightFeedPoller } from "./flight-feed-poller.js";
import type { FlightServiceSetup } from "./owner-flight-service.js";
import { createFlightProvider } from "./flight-provider.js";
import { flightProviderSettings } from "./flight-provider-config.js";
import { setSystemSendPolicy, systemSendPolicy } from "./system-sends.js";
import { createOutboxWebTransport } from "./outbox-web-transport.js";
import { setOutboxTransports } from "./trip-audience.js";
import { startGroupPhotoPoller } from "./group-photo-poller.js";
import { createFeaturePusher } from "./feature-push.js";
import { createPhotoLibraryReporter, startPhotoLibraryPoller } from "./photo-library-poller.js";
import { GROUP_PHOTO_SWITCH, createGroupPhotoReporter } from "./group-photo.js";
import { featureEnabled } from "./feature-switches.js";
import { TelegramNotificationAdapter } from "./adapters/telegram.js";
import { telegramApiRoot } from "./relay/telegram-api.js";
import { createBotUsernameResolver } from "./bot-username.js";
import { recoverStaleLeases, recoverExpiredApprovals } from "./job-queue.js";
import { destinationInfoSearchConfigured, refreshStaleDestinationInfo } from "./destination-info-store.js";
import { venueLinkSearchConfigured } from "./itinerary-extract.js";
import { resolvePendingVenueLinks } from "./venue-links.js";
import { modelRunnerFromEnv } from "./model-runner.js";
import { startProviderCheckLoop } from "./owner-provider-status.js";
import { startAlertLoop } from "./owner-alerts.js";
import { announceOwnerOperations, type OwnerOpsDeps } from "./owner-ops.js";
import { announceOwnerPasswordReset, type OwnerPasswordResetDeps } from "./owner-password-reset.js";
import { modelCredentialStoreFromEnv } from "./model-credentials.js";
import type { OwnerModelsDeps } from "./owner-models.js";
import { databaseUsageLedger, setProcessUsageLedger, usageLedgerFromEnv, withUsageLedger } from "./usage-ledger.js";
import { runPendingPlanReviews } from "./plan-review-store.js";
import { structuredLog } from "./redaction.js";
import { resolveSecretRef } from "./secrets.js";
import { deleteWebhookIfPresent, startTelegramApprovalPoller } from "./telegram-poller.js";
import { GoogleIdTokenClient, HttpRuntimeAccountAdapter, type PortalDependencies } from "./portal.js";
import { LogMailer, ResendMailer, type Mailer } from "./mailer.js";
import { checkBotIdentity } from "./telegram-mini-app.js";
import { configureIdentityMirror, httpMirrorSite } from "./identity/mirror.js";
import { resolveOperatorNoticesChatId } from "./operator-chats.js";
import { createBotCheckRound, createMiniAppStatus, withMiniAppReadiness } from "./mini-app-status.js";

const profilePath = process.env.CONTROL_PLANE_ARCHITECTURE_PROFILE;
if (!profilePath) throw new Error("CONTROL_PLANE_ARCHITECTURE_PROFILE is required");

const profile = await loadArchitectureProfile(profilePath);
// The profile is authoritative for the database too, not only for signup.
// Reading CONTROL_PLANE_DATABASE_URL_FILE directly here would leave
// database.connection_secret_ref validated but never resolved — an env:// or
// vault:// value would pass validation and then be silently ignored.
const connectionString = await resolveSecretRef(profile.database.connection_secret_ref);
const pool = createDatabasePool(connectionString, () => {
  process.stderr.write(`${structuredLog("error", "database.pool_idle_error", {
    safe_error_code: "DATABASE_POOL_IDLE_ERROR",
  })}\n`);
});

// Where this process's own Telegram sender (the approval DM and the outbox dispatcher) talks to the Bot API. Every
// request carries the bot token in its path, so the root goes through the relay's validator: https, or plain http to
// this machine, and anything else stops the API here, before a token is read. Unset is Telegram's own root.
const telegramRoot = telegramApiRoot(process.env.TELEGRAM_API_ROOT);

let signup: SignupDependencies | undefined;
// Hoisted out of the signup block because the approval routes address their
// operator notification to the same chat as the signup DM. One configured
// operator, one chat id, resolved once.
let operatorChatId: string | undefined;
// Where `operator_*` notices are SENT when the profile names a separate ops chat
// (signup.operator_notices_chat_id_secret_ref; issue #649). Deliberately not
// `operatorChatId`: that one is the super-admin's chat, which the approval DM and
// the enqueue gate use, and which must not move.
let operatorNoticesChatId: string | undefined;
if (profile.signup) {
  const signupConfig = profile.signup;
  const [botToken, actionSecret, webhookSecret, superAdminChatId] = await Promise.all([
    resolveSecretRef(signupConfig.telegram_bot_token_secret_ref),
    resolveSecretRef(signupConfig.action_secret_ref),
    resolveSecretRef(signupConfig.webhook_secret_ref),
    signupConfig.super_admin_chat_id_secret_ref
      ? resolveSecretRef(signupConfig.super_admin_chat_id_secret_ref)
      : Promise.resolve(undefined),
  ]);
  // validateBeforeProvider re-checks the already-loaded profile immediately
  // before this build's first provider construction, per the ordering
  // guarantee its own test asserts: an invalid profile must never reach a
  // constructed provider.
  operatorChatId = superAdminChatId;
  operatorNoticesChatId = await resolveOperatorNoticesChatId(signupConfig, superAdminChatId, (line) => process.stderr.write(`${line}\n`));
  const notification = validateBeforeProvider(profile, () => createNotificationAdapter(profile.adapters.messaging, {
    telegram: superAdminChatId ? { botToken, superAdminChatId, db: pool, log: (line) => process.stderr.write(`${line}\n`), apiRoot: telegramRoot } : undefined,
  }));
  signup = {
    db: pool,
    config: {
      superAdminSubjectDigest: signupConfig.super_admin_subject_digest,
      actionSecret,
      actionTtlSeconds: signupConfig.action_ttl_seconds,
      messagingAdapter: profile.adapters.messaging,
      signupRateLimitCooldownSeconds: signupConfig.signup_rate_limit_cooldown_seconds,
      autoApprove: signupConfig.auto_approve,
    },
    botToken,
    webhookSecret,
    notification,
  };
}

// Interview is active whenever signup is configured. The enrollment TTL comes
// from the signup block; a separate interview block would only be needed if the
// TTL ever needs independent tuning.
let interview: InterviewDependencies | undefined;
// The owner's cost ledger for this process (usage-ledger.ts), built once: plan review and the interview sidecar's reports write to
// it, and the Hermes one-shots (venue-link, consular, destination-info searches) the API runs itself record through it. Off unless
// USAGE_LEDGER_ENABLED=1, and it says which, once.
const usageLedger = usageLedgerFromEnv(process.env, pool, (line) => process.stderr.write(`${line}\n`), "api");
setProcessUsageLedger(usageLedger);
if (profile.signup) {
  interview = {
    db: pool,
    config: {
      enrollmentTtlSeconds: profile.signup.enrollment_ttl_seconds ?? 86400,
    },
    // The sidecar's reports go through a queue of their own, one write at a time and 20 waiting (interview-usage.ts): a token holder
    // who floods the route can lose their own rows, never plan review's or the relay's.
    ...(usageLedger ? { usageLedger: databaseUsageLedger(pool, (line) => process.stderr.write(`${line}\n`), { concurrency: 1, maxPending: 20 }) } : {}),
  };
}

// Planner is active whenever signup is configured. Approval TTL defaults to
// 24 hours; add a planner block to the profile to tune it independently.
// generatePlan() also reads CONTROL_PLANE_ALLOW_UNSEALED_RELEASE from the
// environment: unset (the default, and what a real deployment uses) means only
// a manifest-backed, digest-verified release is selectable; "1" lets the
// hand-seeded dev release through for local work. See planner.ts.
let planner: PlannerDependencies | undefined;
if (profile.signup) {
  planner = {
    db: pool,
    config: {
      approvalTtlSeconds: 86400,
      operatorChatId,
    },
  };
}

// Provisioner dependency block: intake correction route requires the same
// pool as the planner. Active whenever signup is configured.
let provisioner: ProvisionerDependencies | undefined;
if (profile.signup) {
  provisioner = { db: pool };
}

// Chat-routing lookup Hermes's gateway calls to pick a profile per chat id.
// A plain env var, not a secrets.ts ref — same tier and pattern as
// interview-mcp.ts's INTERVIEW_MCP_KEY (a process-to-process shared secret,
// not part of the profile's provider-neutral config). Optional: absent env
// var just leaves the route unmounted (503), same as every other dependency
// block here when its prerequisite isn't configured.
let chatRouting: ChatRoutingDependencies | undefined;
const chatRoutingKey = process.env.CONTROL_PLANE_CHAT_ROUTING_KEY;
if (chatRoutingKey) {
  chatRouting = { db: pool, apiKey: chatRoutingKey };
}

// What /readyz says about the Mini App (mini-app-status.ts). Declared outside the
// block below so the readiness check can read it whether or not the block runs.
const miniAppStatus = createMiniAppStatus();

let portal: PortalDependencies | undefined;
if (profile.web) {
  const runtimeExchangeKey = await resolveSecretRef(profile.web.runtime_exchange_key_secret_ref);
  // The client ID is public (the page needs it to draw Google's button), so it is a plain profile string. Unset
  // turns Google sign-in off, and capabilities says so; say it once here for whoever reads the boot log.
  const google = profile.web.google_client_id ? new GoogleIdTokenClient(profile.web.google_client_id) : undefined;
  const miniAppLog = (line: string) => process.stderr.write(`${line}\n`);
  if (!google) miniAppLog(structuredLog("warn", "google_sign_in.disabled", { reason: "web.google_client_id is not set" }));
  let telegramMiniApp: PortalDependencies["telegramMiniApp"];
  if (!profile.web.telegram_bot_token_secret_ref) {
    // UNSET IS A DOWNGRADE, NOT AN ERROR — so say it once, here, where a person
    // reading the boot log will see why the Mini App never signs anyone in.
    miniAppLog(structuredLog("warn", "mini_app.disabled", { reason: "web.telegram_bot_token_secret_ref is not set" }));
  } else {
    let miniAppToken: string | undefined;
    try {
      miniAppToken = await resolveSecretRef(profile.web.telegram_bot_token_secret_ref);
    } catch (error) {
      // A token that cannot be read turns the feature off; it does not stop the API.
      miniAppLog(structuredLog("error", "mini_app.token_unresolved", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN", effect: "Telegram Mini App sign-in stays off" }));
    }
    if (miniAppToken) {
      const token = miniAppToken;
      miniAppStatus.markConfigured();
      let enabled = false;
      telegramMiniApp = { botToken: token, maxAgeSeconds: profile.web.telegram_init_data_max_age_seconds, enabled: () => enabled, log: miniAppLog };
      // The feature is on only once getMe on THIS token names the bot the
      // profile says it is. A network failure is retried (it is not a verdict);
      // a different bot is a mis-wired secret and stays off until a restart.
      const expectedUsername = profile.web.telegram_bot_username;
      const check = createBotCheckRound({
        check: () => checkBotIdentity({ token, expectedUsername, log: miniAppLog }),
        status: miniAppStatus,
        setEnabled: (value) => { enabled = value; },
        // The one step no code can do. Said loudly once, where the other Mini App
        // lines are, and kept on /readyz (telegram_mini_app).
        onMainWebAppMissing: () => miniAppLog(structuredLog("warn", "mini_app.main_web_app_missing", {
          effect: "the Open trip button and /app links open nothing until the bot's Main Mini App is set",
          hint: "BotFather: Bot Settings, Configure Mini App, URL <portal origin>/mini-app (docs/telegram-mini-app.md)",
        })),
      });
      if (!(await check())) {
        const retry = setInterval(() => { check().then((settled) => { if (settled) clearInterval(retry); }).catch(() => {}); }, 60_000);
        retry.unref();
      }
    }
  }
  // Email for the portal's own sign-up and password reset. UNSET IS NOT SILENT: with no mailer the
  // routes answer 503 SIGN_UP_UNAVAILABLE and the page says sign-up is not open yet, and this is the
  // one line that tells whoever reads the boot log why.
  let mailer: Mailer | undefined;
  if (!profile.web.email_provider) {
    miniAppLog(structuredLog("warn", "email_auth.disabled", { reason: "web.email_provider is not set", effect: "sign-up and password reset answer 503 SIGN_UP_UNAVAILABLE" }));
  } else if (profile.web.email_provider === "log") {
    mailer = new LogMailer({ log: miniAppLog, echo: profile.environment === "development" });
    miniAppLog(structuredLog("warn", "email_auth.log_only", { effect: "sign-up and reset links are NOT delivered" }));
  } else {
    try {
      mailer = new ResendMailer(await resolveSecretRef(profile.web.email_api_key_secret_ref!), profile.web.email_from!);
    } catch (error) {
      miniAppLog(structuredLog("error", "email_auth.key_unresolved", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN", effect: "sign-up and password reset answer 503 SIGN_UP_UNAVAILABLE" }));
    }
  }
  portal = { db: pool, google, telegramMiniApp, mailer, emailAuthLog: miniAppLog, runtimeAccounts: new HttpRuntimeAccountAdapter(profile.web.runtime_origin, runtimeExchangeKey), publicOrigin: profile.web.public_origin, runtimeOrigin: profile.web.runtime_origin, runtimeExchangeKey, runtimeUpstreamHostSuffixes: profile.web.runtime_upstream_host_suffixes, runtimeUpstreamAllowedHosts: profile.web.runtime_upstream_allowed_hosts, telegramBotUsername: profile.web.telegram_bot_username, sessionTtlSeconds: profile.web.session_ttl_seconds, enrollmentTtlSeconds: profile.signup?.enrollment_ttl_seconds ?? 86400, approvalTtlSeconds: 86400, operatorChatId };
}

// WhatsApp (spec 625): the deployment's number and the code lifetime, from `relay.whatsapp`, handed to the portal. Absent when
// the profile has no such block (or no `web` block, and so no portal), and then every WhatsApp route answers 404 and no trip
// page shows a section.
if (portal) portal.whatsapp = whatsappPortalSettings(profile);
if (portal) portal.photoLibrary = photoLibraryPortalSettings(profile);
// The organizer dashboard's new My trips (x-dashboard-user-pages D9): `web.dashboard_v2`, reported on GET /v1/me as `ui.dashboardV2`.
if (portal) portal.dashboardV2 = profile.web?.dashboard_v2 === true;

// The owner dashboard (docs/specs/sprint-10/x-owner-dashboard.md, S1): `/v1/owner/*`, only when the profile has an `owner` block. Absent
// or invalid (set aside, logged once by ownerPortalSettings) means the routes are not mounted at all and answer 404.
const ownerSettings = ownerPortalSettings(profile);
// Announcements to users (S6). Built here, completed below once the Telegram sender exists (the routes hold this one object). Every
// channel that cannot work says why, once, in the boot log: an announcement that cannot be sent is refused 409 by the route, never queued to die.
let announcements: AnnouncementDeps | undefined;
if (ownerSettings) {
  const a = ownerSettings.announcements ?? {};
  announcements = {};
  if (a.testEmail || a.testTelegramChatId) announcements.testDestination = { ...(a.testEmail ? { email: a.testEmail } : {}), ...(a.testTelegramChatId ? { telegramChatId: a.testTelegramChatId } : {}) };
  // Organizers' addresses, encrypted, captured at their next sign-in (organizer-addresses.ts). Without a key nothing is stored, and the
  // boot line says why (there is then no address for anyone: email recipients are all reported as no_address).
  const addressStore = await organizerAddressStoreFromRef(pool, a.addressKeySecretRef);
  if (addressStore) {
    announcements.addressFor = (userId) => addressStore.addressFor(userId);
    if (portal) portal.captureOrganizerAddress = (userId, email) => addressStore.capture(userId, email);
  }
  const realMailer = portal?.mailer && (!(portal.mailer instanceof LogMailer) || profile.environment === "development") ? portal.mailer : undefined;
  if (!realMailer) process.stderr.write(`${structuredLog("warn", "announcements.email_off", { reason: "no mailer that delivers (web.email_provider unset or log-only)" })}\n`);
  else if (!a.unsubscribeSecretRef || !portal) process.stderr.write(`${structuredLog("warn", "announcements.email_off", { reason: "owner.announcements.unsubscribe_secret_ref is not set: a bulk mail is never sent without its unsubscribe link" })}\n`);
  else {
    try {
      announcements.unsubscribe = { secret: await resolveSecretRef(a.unsubscribeSecretRef), origin: portal.publicOrigin };
      announcements.mailer = realMailer;
    } catch (error) {
      process.stderr.write(`${structuredLog("error", "announcements.email_off", { reason: "unsubscribe key unresolved", safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })}\n`);
    }
  }
}
if (announcements) {
  // The worker takes a trip's local time through the same gateway road the plan-change poller reads; without that road no zone can be
  // read and every announcement waits (then expires after seven days), so it says so here. It is started whenever the owner surface
  // exists, not inside the bot block below: its deps are read at each tick, so the Telegram sender set later is seen.
  const live = announcements;
  const runtime = portal?.runtimeExchangeKey ? { exchangeKey: portal.runtimeExchangeKey, runtimeOrigin: portal.runtimeOrigin, upstreamHostSuffixes: portal.runtimeUpstreamHostSuffixes, upstreamAllowedHosts: portal.runtimeUpstreamAllowedHosts } : null;
  if (runtime) live.zoneFor = async (tripId) => {
    const site = await readSite({ db: pool, ...runtime }, tripId, null);
    return site.ok ? site.body.time_zone : null;
  };
  else process.stderr.write(`${structuredLog("warn", "announcements.zone_unreadable", { reason: "no web profile with runtime_exchange_key_secret_ref", effect: "announcements are queued but wait: no trip's local time is known" })}\n`);
  startAnnouncementWorker(() => ({ db: pool, ...live, log: (line: string) => process.stderr.write(`${line}\n`) }));
}
// The live view (S4, owner-live.ts): mounted only with the owner surface AND OWNER_LIVE_ENABLED=1. Said either way, once, so a deployment that
// forgot the variable does not get a silent 404 on the page's Live tab. Its messages are the relay's assistant events: the relay says, in its
// own boot log, when the view is on and those are not recorded.
let ownerLive: LiveDeps | undefined;
if (ownerSettings) {
  if (announceOwnerLive(process.env, (line) => process.stderr.write(`${line}\n`), "api")) ownerLive = {};
} else if (ownerLiveSetting(process.env).enabled) {
  process.stderr.write(`${structuredLog("warn", "owner_live.no_owner_block", { effect: "OWNER_LIVE_ENABLED is 1 but the profile has no valid owner block: there is no owner surface to mount the live view on" })}\n`);
}
// The shared flight service's setup, said to the owner dashboard (it is started further down, where the other pollers are).
const flightSettings = flightProviderSettings(process.env);
// What the system may start, and where (x-system-send-channels.md): the same profile block the relay reads, so the outbox audience and the relay agree.
setSystemSendPolicy(systemSendPolicy(profile.relay?.system_sends, profile.relay?.reply_window_seconds, profile.relay?.private_chat_reroute));
// `started` is set where the poller is actually started (below), never guessed from the settings: the poller sits inside the block that also
// needs a notification bot, so a key and a web profile alone do not start it. The reason says which part is missing.
const flightService: FlightServiceSetup = {
  started: false,
  reason: flightSettings.providers.length === 0 ? "no_key" : !portal?.runtimeExchangeKey ? "no_web_profile" : "no_notifications",
  order: flightSettings.order,
  providers: flightSettings.summary,
};
// Model settings (docs/specs/sprint-10/x-owner-model-settings.md): the sealed credential store, when MODEL_CREDENTIAL_KEY_REF names a
// key, and what this process's own environment binds plan review to. Without the key the page still lists everything; saving answers 503.
let ownerModels: OwnerModelsDeps | undefined;
if (ownerSettings) {
  const credentials = await modelCredentialStoreFromEnv(pool, process.env, (line) => process.stderr.write(`${line}\n`));
  let planReview: { provider: string; model: string } | null = null;
  try { planReview = modelRunnerFromEnv()?.describe?.("plan_review") ?? null; } catch { /* an invalid model variable is reported where the runner is built */ }
  ownerModels = { ...(credentials ? { credentials } : {}), planReview };
}
// Operations (owner dashboard F7, owner-ops.ts): `/v1/owner/ops/*`, only with the owner surface AND OWNER_OPERATIONS_ENABLED exactly "1". Said either
// way, once. `featurePush` is built further down, so the site is told through a closure that reads it when a switch changes.
const ownerOps: OwnerOpsDeps | undefined = announceOwnerOperations(process.env, (line) => process.stderr.write(`${line}\n`), ownerSettings !== undefined)
  ? { ...(planner ? { planner: { approvalTtlSeconds: planner.config.approvalTtlSeconds, operatorChatId: planner.config.operatorChatId } } : {}), kick: (tripId: string | null) => featurePush?.kick(tripId), revision: process.env.KINERARY_REV }
  : undefined;
// Sending a person the portal's own password reset (owner dashboard F8, owner-password-reset.ts): `POST /v1/owner/accounts/:id/password-reset`, only with the
// owner surface AND OWNER_PASSWORD_RESET_ENABLED exactly "1". It uses the portal's mailer and `web.public_origin` (the same as the self-service route) and the
// organizers' address reader of the announcements; a part that is missing is said at boot and the route answers 503. Said either way, once.
const ownerPasswordResetDeps: OwnerPasswordResetDeps = {
  // The announcements' rule: a log-only mailer delivers nothing, so it is no mailer here (a false 202 would be a silent failure), except on a development stack.
  mailer: portal?.mailer && (!(portal.mailer instanceof LogMailer) || profile.environment === "development") ? portal.mailer : undefined, publicOrigin: portal?.publicOrigin, addressFor: announcements?.addressFor, emailLog: portal?.emailAuthLog,
};
const ownerPasswordReset: OwnerPasswordResetDeps | undefined = announceOwnerPasswordReset(process.env, (line) => process.stderr.write(`${line}\n`), ownerSettings !== undefined, ownerPasswordResetDeps)
  ? ownerPasswordResetDeps
  : undefined;
const owner = ownerSettings ? { db: pool, origin: ownerSettings.origin, host: ownerSettings.host, secureCookies: ownerSettings.secureCookies, sessionTtlSeconds: ownerSettings.sessionTtlSeconds, ...(announcements ? { announcements } : {}), ...(ownerLive ? { live: ownerLive } : {}), ...(ownerModels ? { models: ownerModels } : {}), ...(ownerOps ? { ops: ownerOps } : {}), ...(ownerPasswordReset ? { passwordReset: ownerPasswordReset } : {}), providerChecksEnabled: process.env.OWNER_PROVIDER_CHECKS_ENABLED === "1", alerts: { enabled: process.env.OWNER_ALERTS_ENABLED === "1", destination: operatorNoticesChatId ? "notices_chat" as const : operatorChatId ? "owner_chat" as const : "none" as const }, flightService } : undefined;

// The interviewer agent's chat-addressed interview routes, which the MCP
// sidecar forwards `get_interview_for_chat` / `submit_answer_for_chat` to.
// Same tier and pattern as chatRouting above, and deliberately the SAME env
// var the sidecar reads for its own gate (interview-mcp.ts's AGENT_KEY): the
// two are the ends of one process-to-process secret, so a deployment that
// sets it on one side and not the other has a sidecar presenting a key the
// API will reject, rather than two independently-named half-configurations.
//
// Optional, like every other block here. Absent, the routes stay unmounted
// and the router keeps answering written messages itself — the state the bot
// shipped in, and what `relay.interviewer_profile` being unset also means.
let interviewAgent: InterviewAgentDependencies | undefined;
const interviewAgentKey = process.env.CONTROL_PLANE_INTERVIEW_AGENT_KEY;
if (interviewAgentKey) {
  interviewAgent = { db: pool, apiKey: interviewAgentKey };
}

// The operator's invitation routes, which create a trip and an interview link
// for someone who has never contacted this deployment. Mounted only where the
// key is set, which means the Mac's stack does not have them because a shell
// was open; it has them because somebody put the key in that host's env file.
//
// The TTL is the signup profile's own enrollment TTL, not a second setting: an
// invited link and an organizer's own link expire the same way, or an operator
// is quoting an expiry the system does not honour.
let operator: OperatorDependencies | undefined;
const operatorKey = process.env.CONTROL_PLANE_OPERATOR_KEY;
if (operatorKey) {
  operator = {
    db: pool,
    apiKey: operatorKey,
    enrollmentTtlSeconds: profile.signup?.enrollment_ttl_seconds ?? 86400,
    // A fallback only. The tool resolves the handle from the bot token itself,
    // which is the one source that cannot be stale after a rename.
    botUsername: profile.web?.telegram_bot_username ?? process.env.TELEGRAM_BOT_USERNAME ?? null,
  };
}

// The super-admin dashboard's routes (Sprint 6 slice 1 + slice 2, decision 23
// in docs/sprint6-tracks.md): read across every trip at once, and mutate
// (retry/suspend/resume) any one of them. One key gates both — see
// `AdminDependencies`'s own comment for why. A key distinct from the
// operator's, on the same reasoning `AdminDependencies` states: this is a
// different kind of power from minting one invitation, and sharing a
// credential between them would make a leak of either a leak of both.
// Absent, like every optional block here, means no `/v1/admin/*` route
// mounts at all.
let admin: AdminDependencies | undefined;
const adminKey = process.env.CONTROL_PLANE_ADMIN_KEY;
if (adminKey) {
  admin = { db: pool, apiKey: adminKey };
}

// The Hermes tool-outcome ingest route (AssistantEventsIngestDependencies,
// app.ts). A key distinct from the admin/operator ones above and from any
// trip's own HERMES_API_KEY — see that interface's own comment for why.
// Absent, like every optional block here, means the route 503s rather than
// accepting or even confirming its own existence.
let assistantEventsIngest: AssistantEventsIngestDependencies | undefined;
const assistantEventsIngestKey = process.env.ASSISTANT_EVENTS_INGEST_KEY;
if (assistantEventsIngestKey) {
  assistantEventsIngest = { db: pool, apiKey: assistantEventsIngestKey };
}

// Every comment above asserts these are distinct keys — nothing checked it.
// An operator who copy-pastes the same value into two of these env vars
// (or a deploy template that defaults more than one to the same secret)
// would silently let one credential pass as another: an ingest key
// granted admin, or an interview-agent key granted the operator's. Fail
// loud at boot rather than discover it from an audit log.
{
  const named: Array<[string, string | undefined]> = [
    ["CONTROL_PLANE_CHAT_ROUTING_KEY", chatRoutingKey],
    ["CONTROL_PLANE_INTERVIEW_AGENT_KEY", interviewAgentKey],
    ["CONTROL_PLANE_OPERATOR_KEY", operatorKey],
    ["CONTROL_PLANE_ADMIN_KEY", adminKey],
    ["ASSISTANT_EVENTS_INGEST_KEY", assistantEventsIngestKey],
  ];
  // The admin and operator keys are never rate-limited when right (app.ts), so their length is what stands between a guesser and the
  // routes. Said once at start, by name and never by value; a warning, so a deployment with a short key still starts.
  for (const [name, value] of [["CONTROL_PLANE_OPERATOR_KEY", operatorKey], ["CONTROL_PLANE_ADMIN_KEY", adminKey]] as const) {
    if (value && value.length < 32) console.log(structuredLog("warn", "control_plane.short_shared_key", { key: name, min_length: 32 }));
  }
  const seen = new Map<string, string>();
  for (const [name, value] of named) {
    if (!value) continue;
    const collidesWith = seen.get(value);
    if (collidesWith) {
      throw new Error(`${name} must not equal ${collidesWith} — each shared secret must be distinct`);
    }
    seen.set(value, name);
  }
}

// The dashboard's feature switch is the one control for a trip's site features: this pushes each trip's resolved site switches to its
// running site through the runtime gateway (feature-push.ts). Needs the gateway road (the web profile's runtime exchange key); without
// it the switches still resolve for the relay and the next rollout, and a site is not told: said once, loudly, below.
const featurePush = portal?.runtimeExchangeKey
  ? createFeaturePusher({
      db: pool,
      exchangeKey: portal.runtimeExchangeKey,
      runtimeOrigin: portal.runtimeOrigin,
      upstreamHostSuffixes: portal.runtimeUpstreamHostSuffixes,
      upstreamAllowedHosts: portal.runtimeUpstreamAllowedHosts,
      log: (line) => process.stderr.write(`${line}\n`),
    })
  : undefined;

// The identity record's site mirror (single-message-identity PR 5), for the writers that run in THIS process: the dashboard's Remove and the
// portal's Release go through `removeMember` / the portal's own writers here, not through the relay, and a push scheduled in a process that never
// configured one is a silent no-op. Same gate as the relay's (the trip's `single_identity` switch is asked when the push runs), same bounds.
const stopIdentityMirror = portal?.runtimeExchangeKey
  ? configureIdentityMirror(pool, { site: httpMirrorSite({ runtimeOrigin: portal.runtimeOrigin, exchangeKey: portal.runtimeExchangeKey }), log: (line) => process.stderr.write(`${line}\n`) })
  : undefined;

const app = buildApp(profile, {
  revision: process.env.KINERARY_REV,
  readiness: withMiniAppReadiness(() => databaseReadiness(pool), miniAppStatus),
  close: () => { stopIdentityMirror?.(); return pool.end(); },
  signup,
  interview,
  planner,
  provisioner,
  chatRouting,
  portal,
  interviewAgent,
  operator,
  admin,
  assistantEventsIngest,
  owner,
  ...(featurePush ? { featurePush } : {}),
});

// Dispatches trip notifications (e.g. "your site is ready") that the worker
// leaves 'pending' in notification_outbox after provisioning completes.
// Guarded against overlap in-process; see outbox-dispatcher.ts for why that's
// sufficient (single API process today).
//
// It also runs where only the web block (the Mini App) is configured: the Mini
// App sign-in notice is an outbox row too, and a deployment with web but no
// signup block would otherwise queue notices that nothing ever sends.
const outboxBotToken = signup?.botToken ?? portal?.telegramMiniApp?.botToken;
const outboxNotification = signup?.notification ?? (outboxBotToken
  ? createNotificationAdapter(profile.adapters.messaging, {
    // `superAdminChatId` is for approval DMs, which a web-only deployment never sends.
    telegram: { botToken: outboxBotToken, superAdminChatId: operatorChatId ?? "", db: pool, log: (line) => process.stderr.write(`${line}\n`), apiRoot: telegramRoot },
  })
  : undefined);
if (outboxNotification && outboxBotToken) {
  const notification = outboxNotification;
  // The trip group's photo (docs/specs/sprint-9/x-trip-group-photo.md) is set with the SAME bot the outbox sends as, which
  // is the bot in the trip's bound group. It needs the real Telegram adapter (the fake one has no group to change) and the
  // gateway road back to the trip's site; without both it is off, and says so once.
  const groupPhotoApi = notification instanceof TelegramNotificationAdapter ? notification : null;
  // Unlinking a Telegram group from the dashboard makes this same bot leave it (#690, spec 690 D6). The portal reads
  // `telegramGroups` on each request, so setting it here, after the app is built, is seen. No adapter, no leave: Unlink then
  // closes the binding and logs `telegram_groups.leave_unavailable`.
  if (groupPhotoApi && portal) portal.telegramGroups = groupPhotoApi;
  else process.stderr.write(`${structuredLog("warn", "telegram_groups.leave_disabled", { reason: "no portal, or the outbox does not send through the Telegram adapter" })}\n`);
  const groupPhoto = groupPhotoApi && portal?.runtimeExchangeKey
    ? {
      api: groupPhotoApi,
      report: createGroupPhotoReporter({ exchangeKey: portal.runtimeExchangeKey, runtimeOrigin: portal.runtimeOrigin }),
      switchOn: (tripId: string) => featureEnabled(pool, tripId, GROUP_PHOTO_SWITCH, (line) => process.stderr.write(`${line}\n`)),
    }
    : undefined;
  if (!groupPhoto) {
    process.stderr.write(`${structuredLog("warn", "group_photo.disabled", {
      reason: !groupPhotoApi ? "the outbox does not send through the Telegram adapter" : "no web profile with runtime_exchange_key_secret_ref",
    })}\n`);
  }
  // Announcements (S6): the same bot sends them, in a direct chat or a bound group (the worker itself is started above, once, whether
  // or not this block exists: an email-only announcement needs no bot).
  if (announcements) announcements.telegram = notification;
  const resolveBotUsername = createBotUsernameResolver({
    configured: profile.web?.telegram_bot_username ?? process.env.TELEGRAM_BOT_USERNAME ?? null,
    botToken: outboxBotToken,
    log: (line) => process.stderr.write(`${line}\n`),
  });
  // The web chat room as a second channel for targeted rows (x-system-send-channels.md, S2): only where this process can reach the sites (the
  // web profile's exchange key). Without it a room is never an audience, whatever the policy says (and the count says so).
  const webOutbox = portal?.runtimeExchangeKey
    ? createOutboxWebTransport({ db: pool, runtimeOrigin: portal.runtimeOrigin, exchangeKey: portal.runtimeExchangeKey, log: (line) => process.stderr.write(`${line}\n`) })
    : undefined;
  if (webOutbox) setOutboxTransports({ web: true });
  let dispatching = false;
  const OUTBOX_POLL_INTERVAL_MS = 10_000;
  const timer = setInterval(() => {
    if (dispatching) return;
    dispatching = true;
    dispatchPendingTripNotifications(
      pool,
      notification,
      (line) => process.stderr.write(`${line}\n`),
      // For the add-to-group link in a companion introduction. Read from the
      // profile rather than stored per outbox row: it belongs to the
      // deployment, and a row written before a bot rename would otherwise hand
      // an organizer a link to a handle that no longer resolves.
      // The profile's `web` block is optional, so on its own the handle was
      // missing from any deployment that omitted it, and the link vanished with
      // nothing logged. The resolver prefers what the deployment states and
      // otherwise asks the bot itself (getMe on the signup token), cached.
      // `publicOrigin` is for the unlink link in the Mini App sign-in notice.
      { resolveBotUsername, publicOrigin: portal?.publicOrigin ?? null, ...(operatorNoticesChatId ? { operatorNoticesChatId } : {}), ...(groupPhoto ? { groupPhoto } : {}), ...(webOutbox ? { webOutbox } : {}) },
    )
      .catch((error) => {
        process.stderr.write(`${structuredLog("error", "outbox.dispatch_loop_error", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        })}\n`);
      })
      .finally(() => { dispatching = false; });
  }, OUTBOX_POLL_INTERVAL_MS);
  timer.unref();

  // The group line's trigger (video Release 1C). It only enqueues; the dispatcher above is the one sender. It reads
  // each trip's plan through the runtime gateway (portal.runtimeOrigin) with the control-plane exchange key, and
  // never calls a trip site itself, so a deployment without a web profile has no group line, and says so once here
  // rather than never sending without a word.
  if (portal?.runtimeExchangeKey) {
    startPlanChangePoller({
      db: pool,
      exchangeKey: portal.runtimeExchangeKey,
      runtimeOrigin: portal.runtimeOrigin,
      upstreamHostSuffixes: portal.runtimeUpstreamHostSuffixes,
      upstreamAllowedHosts: portal.runtimeUpstreamAllowedHosts,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    // The flight line: the same road and the same exchange key. Off per trip until the switch `flight_status_watch` is on.
    startFlightChangePoller({
      db: pool,
      exchangeKey: portal.runtimeExchangeKey,
      runtimeOrigin: portal.runtimeOrigin,
      upstreamHostSuffixes: portal.runtimeUpstreamHostSuffixes,
      upstreamAllowedHosts: portal.runtimeUpstreamAllowedHosts,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    // The shared flight service: the one provider key lives here, never on a trip. Without it the sites that have a key of their own
    // still work and the rest say "no provider" to their organizer.
    if (flightSettings.unknownInOrder > 0) process.stderr.write(`${structuredLog("warn", "flight_feed.order_ignored", { count: flightSettings.unknownInOrder, hint: "FLIGHT_PROVIDER_ORDER names only aerodatabox and aviationstack" })}\n`);
    for (const p of flightSettings.summary) {
      if (p.configured && p.available && p.insecureBase) process.stderr.write(`${structuredLog("error", "flight_feed.insecure_base_url", { provider: p.id, effect: "not used: its base URL is not https, and a key would travel in clear text" })}\n`);
      if (p.configured && !p.available) process.stderr.write(`${structuredLog("warn", "flight_feed.provider_unavailable", { provider: p.id, effect: "a key is set but this build has no adapter for it: it is not used" })}\n`);
    }
    if (flightSettings.providers.length > 0) {
      startFlightFeedPoller({
        db: pool,
        exchangeKey: portal.runtimeExchangeKey,
        runtimeOrigin: portal.runtimeOrigin,
        upstreamHostSuffixes: portal.runtimeUpstreamHostSuffixes,
        upstreamAllowedHosts: portal.runtimeUpstreamAllowedHosts,
        provider: createFlightProvider({ db: pool, providers: flightSettings.providers, log: (line) => process.stderr.write(`${line}\n`) }),
        log: (line) => process.stderr.write(`${line}\n`),
      });
      flightService.started = true;
      flightService.reason = null;
      process.stderr.write(`${structuredLog("info", "flight_feed.started", { providers: flightSettings.providers.map((p) => p.adapter.id).join(","), monthly_calls: flightSettings.providers.map((p) => `${p.adapter.id}:${p.monthlyCalls}`).join(",") })}\n`);
    } else {
      process.stderr.write(`${structuredLog("warn", "flight_feed.disabled", { reason: "no flight provider key is set in the API's environment (AERODATABOX_API_KEY): trips with the flight switch on get no flight updates from the shared service" })}\n`);
    }
  } else {
    process.stderr.write(`${structuredLog("warn", "plan_change_poll.disabled", {
      reason: "no web profile with runtime_exchange_key_secret_ref: the group line cannot reach any trip site",
    })}\n`);
  }

  // The group photo's trigger: claims a trip's pending request through the gateway and enqueues it. Started only with the
  // dispatcher's half (above), so a request is never claimed that this process cannot answer.
  if (groupPhoto && portal?.runtimeExchangeKey) {
    startGroupPhotoPoller({
      db: pool,
      exchangeKey: portal.runtimeExchangeKey,
      runtimeOrigin: portal.runtimeOrigin,
      upstreamHostSuffixes: portal.runtimeUpstreamHostSuffixes,
      upstreamAllowedHosts: portal.runtimeUpstreamAllowedHosts,
      report: groupPhoto.report,
      log: (line) => process.stderr.write(`${line}\n`),
    });
  }
}

// A trip's photos copied into its owner's photo library (#699 S2a). Needs only the profile's `photo_library` block (the key that
// opens a stored credential) and the gateway road to the trip's site; it sends nothing through the outbox, so it does not wait on
// the Telegram adapter. Without them it is off, and says so once: a trip with the switch on would otherwise just never sync.
if (portal?.photoLibrary && portal.runtimeExchangeKey) {
  startPhotoLibraryPoller({
    db: pool,
    settings: portal.photoLibrary,
    exchangeKey: portal.runtimeExchangeKey,
    runtimeOrigin: portal.runtimeOrigin,
    upstreamHostSuffixes: portal.runtimeUpstreamHostSuffixes,
    upstreamAllowedHosts: portal.runtimeUpstreamAllowedHosts,
    report: createPhotoLibraryReporter({
      exchangeKey: portal.runtimeExchangeKey, runtimeOrigin: portal.runtimeOrigin, log: (line) => process.stderr.write(`${line}\n`),
    }),
    log: (line) => process.stderr.write(`${line}\n`),
  });
} else {
  process.stderr.write(`${structuredLog("warn", "photo_library_poll.disabled", {
    reason: !portal ? "no web profile" : !portal.photoLibrary ? "no usable photo_library block with credential_key_secret_ref in the profile" : "no web profile with runtime_exchange_key_secret_ref",
    effect: "no trip's photos are copied to a photo library, whatever its photo_library switch says",
  })}\n`);
}

// Starts the feature-switch push: a first pass at once (so a site that restarted or was down converges), then every PUSH_INTERVAL_MS.
if (featurePush) {
  featurePush.start();
} else {
  process.stderr.write(`${structuredLog("warn", "feature_push.disabled", {
    reason: !portal ? "no web profile" : "no web profile with runtime_exchange_key_secret_ref",
    effect: "a running trip site is not told when a feature switch changes: it learns the switch at its next rollout, whatever the dashboard says",
  })}\n`);
}

// Reclaims jobs whose worker died mid-run. `claimJob` sets a 900s lease
// (provisioner.py's LEASE_SECONDS) renewed by a heartbeat while the worker is
// alive; job-queue.ts's own comments and provisioner.py's call it "the real
// safety net" for a dead worker, but until now nothing ever called it outside
// a test — a worker that crashed left its job `leased` forever, with no
// automatic retry and no terminal failure either. Runs unconditionally, like
// the plan-review loop: lease recovery depends on no optional profile.
{
  let recovering = false;
  const STALE_LEASE_POLL_INTERVAL_MS = 2 * 60_000;
  const timer = setInterval(() => {
    if (recovering) return;
    recovering = true;
    recoverStaleLeases(pool)
      .then((count) => {
        if (count > 0) {
          process.stderr.write(`${structuredLog("warn", "job_queue.stale_leases_recovered", { count })}\n`);
        }
      })
      .catch((error) => {
        process.stderr.write(`${structuredLog("error", "job_queue.stale_lease_recovery_error", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        })}\n`);
      })
      .finally(() => { recovering = false; });
  }, STALE_LEASE_POLL_INTERVAL_MS);
  timer.unref();
}

// Reverts a plan (and its job) whose approval expired before anyone acted on
// it. Same "no production caller" gap as recoverStaleLeases above, found in
// the same PR review (2026-10-06 [P2]): resumeTrip (admin-mutations.ts) now
// does this inline for the one trip it is resuming, but a plan can also sit
// expired without ever being suspended at all — an organizer who approved
// and then did nothing. Runs unconditionally, same reasoning as the lease
// recovery above.
{
  let reverting = false;
  const EXPIRED_APPROVAL_POLL_INTERVAL_MS = 2 * 60_000;
  const timer = setInterval(() => {
    if (reverting) return;
    reverting = true;
    recoverExpiredApprovals(pool)
      .then((count) => {
        if (count > 0) {
          process.stderr.write(`${structuredLog("warn", "job_queue.expired_approvals_reverted", { count })}\n`);
        }
      })
      .catch((error) => {
        process.stderr.write(`${structuredLog("error", "job_queue.expired_approval_revert_error", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        })}\n`);
      })
      .finally(() => { reverting = false; });
  }, EXPIRED_APPROVAL_POLL_INTERVAL_MS);
  timer.unref();
}

// Retries venue ticket/official-URL lookups parked in venue_links because the
// interview-time web search was rate-limited. Same single-process overlap guard
// as the outbox loop. Only runs when a search profile is configured.
if (venueLinkSearchConfigured()) {
  let draining = false;
  const VENUE_LINK_POLL_INTERVAL_MS = 5 * 60_000;
  const timer = setInterval(() => {
    if (draining) return;
    draining = true;
    resolvePendingVenueLinks(pool, undefined, (line) => process.stderr.write(`${line}\n`))
      .catch((error) => {
        process.stderr.write(`${structuredLog("error", "venue_links.drain_loop_error", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        })}\n`);
      })
      .finally(() => { draining = false; });
  }, VENUE_LINK_POLL_INTERVAL_MS);
  timer.unref();
}

// Re-verifies destination info (the Info tab's Health / Money / Communication
// lists) for every destination in country_reference, monthly, and fans each
// answer out to every home-country row for that destination. Migration 0023
// shipped `fetched_at` in 2026-08 and nothing has ever refreshed a row since;
// this is that job for the destination-info half. See destination-info-store.ts
// for why the WRITE lives on a timer here rather than in an interview-time MCP
// tool the way consular contacts do.
//
// The tick is hourly, not monthly: the age test is in the query
// (DESTINATION_INFO_MAX_AGE_DAYS), so the interval only decides how promptly a
// newly-inserted row gets its first fill. A monthly timer in a process that
// restarts on every deploy would in practice never fire.
if (destinationInfoSearchConfigured()) {
  let refreshing = false;
  const DESTINATION_INFO_POLL_INTERVAL_MS = 60 * 60_000;
  const timer = setInterval(() => {
    if (refreshing) return;
    refreshing = true;
    refreshStaleDestinationInfo(pool, undefined, (line) => process.stderr.write(`${line}\n`))
      .catch((error) => {
        process.stderr.write(`${structuredLog("error", "destination_info.refresh_loop_error", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        })}\n`);
      })
      .finally(() => { refreshing = false; });
  }, DESTINATION_INFO_POLL_INTERVAL_MS);
  timer.unref();
} else {
  // UNSET IS A DOWNGRADE, NOT AN ERROR — and this is the line that says so.
  // With no search profile the loop simply does not exist, every Info tab keeps
  // only its API-sourced lines, and nothing anywhere distinguishes that from
  // "every destination is up to date". One startup line is the whole difference
  // between a deployment that knows the prose half is off and one that finds
  // out from a family asking why the Info tab is thin.
  process.stderr.write(`${structuredLog("warn", "destination_info.refresh_disabled", {
    reason: "no HERMES_DESTINATION_INFO_PROFILE or HERMES_SEARCH_PROFILE",
  })}\n`);
}

// Reviews the plan of every trip that has been provisioned (or re-provisioned)
// since its last review, and files what it finds as proposals — never as edits
// to a live trip. See plan-review.ts for what it looks for and plan-review-
// store.ts for the queue's rules.
//
// Runs UNCONDITIONALLY, unlike the venue-link drain above. The deterministic
// half of the review needs no model, and a deployment with no `plan_review`
// runner configured still gets every finding that is arithmetic over the
// config — the missing check-in, the day out of clock order, the place on the
// list that is on no day. Gating the whole loop on a runner would have made
// "no model configured" and "your plan is fine" look identical, which is the
// shape of the downgrade CLAUDE.md's interview section was written about.
{
  let reviewing = false;
  const PLAN_REVIEW_POLL_INTERVAL_MS = 5 * 60_000;
  // The owner's cost ledger (usage-ledger.ts): plan review is the API process's one model call. Off unless USAGE_LEDGER_ENABLED=1.
  const planReviewRunner = modelRunnerFromEnv();
  const recordedPlanReviewRunner = planReviewRunner ? withUsageLedger(planReviewRunner, usageLedger) : undefined;
  const timer = setInterval(() => {
    if (reviewing) return;
    reviewing = true;
    runPendingPlanReviews(pool, {
      runner: recordedPlanReviewRunner,
      log: (line) => process.stderr.write(`${line}\n`),
    })
      .catch((error) => {
        process.stderr.write(`${structuredLog("error", "plan_review.loop_error", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        })}\n`);
      })
      .finally(() => { reviewing = false; });
  }, PLAN_REVIEW_POLL_INTERVAL_MS);
  timer.unref();
}

// Signup-approval callbacks (the super-admin's Approve/Reject tap) arrive via
// Telegram long polling, not the /v1/signup/callback webhook route — see
// telegram-poller.ts's module doc. getUpdates fails while a webhook is still
// registered for this bot, so clear one if present before the first poll.
//
// UNLESS the relay connector already owns this bot's update stream. Telegram
// hands each update to exactly one getUpdates caller and answers a second
// concurrent one with 409, so two loops on one token do not share the work —
// they steal from each other, at random, and an approval tap goes missing
// roughly half the time. The relay's poller subsumes this one in that case
// (see relay/poller.ts's `approvals`).
//
// Detected by comparing the RESOLVED tokens rather than by a flag: a flag is
// something to set wrong, while two secret_refs that happen to name the same
// bot is a fact the process can simply observe. Nothing here is logged that
// would reveal either token.
let relayOwnsBotStream = false;
if (signup && profile.relay) {
  try {
    const relayBotToken = await resolveSecretRef(profile.relay.telegram_bot_token_secret_ref);
    relayOwnsBotStream = relayBotToken.trim() === signup.botToken.trim();
  } catch (error) {
    // A relay block whose token cannot be resolved is a misconfiguration, but
    // not this process's to fail on — the relay runs separately and will fail
    // loudly on its own. Assume no overlap, which is the status quo.
    process.stderr.write(`${structuredLog("warn", "signup.relay_token_unresolved", {
      safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
    })}\n`);
  }
}

if (signup && relayOwnsBotStream) {
  process.stderr.write(`${structuredLog("info", "signup.approval_poller_stood_down", {
    reason: "RELAY_OWNS_BOT_STREAM",
    hint: "the relay connector polls this bot and handles approval callbacks",
  })}\n`);
} else if (signup) {
  await deleteWebhookIfPresent(signup.botToken, (line) => process.stderr.write(`${line}\n`));
  startTelegramApprovalPoller({
    db: pool,
    botToken: signup.botToken,
    config: signup.config,
    log: (line) => process.stderr.write(`${line}\n`),
  });
}

// Owner dashboard F6 (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md): the daily provider check and the alert evaluation. Each starts only
// when its own switch is exactly "1" (the helpers return null otherwise); a pass that fails is logged with a code and the next one runs.
if (ownerSettings) {
  const f6Log = (line: string) => process.stderr.write(`${line}\n`);
  if (ownerModels?.credentials) startProviderCheckLoop({ env: process.env, db: pool, credentials: ownerModels.credentials, now: Date.now, log: f6Log });
  else if (process.env.OWNER_PROVIDER_CHECKS_ENABLED === "1") f6Log(structuredLog("warn", "owner_provider_checks.no_credential_store", { effect: "OWNER_PROVIDER_CHECKS_ENABLED is 1 but MODEL_CREDENTIAL_KEY_REF names no usable key: there is nothing to check" }));
  startAlertLoop({ env: process.env, db: pool, now: Date.now, recipientChatId: operatorNoticesChatId ?? operatorChatId, log: f6Log });
}

await app.listen({ host: profile.public_api.bind_host, port: profile.public_api.port });
