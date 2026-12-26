#!/usr/bin/env node
/**
 * Runnable entrypoint for the relay connector and the Trip Bot poll loop.
 *
 * Deliberately its own process rather than a mount inside the control-plane
 * API: it owns a long-lived WebSocket server, the only getUpdates loop on the
 * shared trip bot, and the bot token itself. Keeping the process separate
 * keeps that blast radius separate too.
 *
 * Two ways to start, and they are not interchangeable:
 *
 *   SERVE (normal).  Set CONTROL_PLANE_ARCHITECTURE_PROFILE. The `relay` block
 *     supplies the bind address, the gateway secret list and the bot token, all
 *     through the same secret_ref indirection every other secret in the profile
 *     uses. This is the only mode that routes anything, because routing needs
 *     the database.
 *
 *   CONFORMANCE (diagnostic).  Set RELAY_GATEWAY_SECRET with no profile. Serves
 *     the relay socket and nothing else — no database, no bot token, no poll
 *     loop — so relay-conformance-check.py can validate the wire protocol
 *     against a process that cannot touch a real trip. Deliberately NOT a
 *     fallback for a misconfigured deployment: it refuses to start if a profile
 *     path is also set, so a typo'd profile can never silently degrade into a
 *     connector that answers handshakes and routes nothing.
 */
import { systemSendPolicy, setSystemSendPolicy, type SystemSendPolicy } from "../system-sends.js";
import { loadArchitectureProfile } from "../config.js";
import { createDatabasePool } from "../database.js";
import { modelRunnerFromEnv } from "../model-runner.js";
import { setProcessUsageLedger, usageLedgerFromEnv, withUsageLedger } from "../usage-ledger.js";
import { structuredLog } from "../redaction.js";
import { resolveSecretRef } from "../secrets.js";
import { resolveOperatorNoticesChatId } from "../operator-chats.js";
import type { SignupConfig } from "../signup.js";
import { RelayConnector } from "./connector.js";
import { gatewayKeyMasterProblem, type GatewayKeyMode } from "./protocol.js";
import { companionIntroFacts, renewCompanionConversation, resolveTripPerson, setCompanionExpectsReply, tripLanguage } from "../chat-router.js";
import { outboundScopeOptions } from "./outbound-scope.js";
import { sayForChat,
  agentAlreadySpokeThisTurn,
  getSessionForChat,
} from "../interview.js";
import { agentTextIsInLanguage } from "./internal-leak.js";
import { awaitExpectedGateways, expectedGatewayProfiles, gatewayWaitMsFromEnv } from "./gateway-wait.js";
import { MediaStore } from "./media-store.js";
import type { BotIdentity } from "./dispatch.js";
import { publishCommandMenu } from "./command-menu.js";
import { createTripAppReadiness, type TripAppReadiness } from "./trip-app-readiness.js";
import { checkBotIdentity } from "../telegram-mini-app.js";
import { documentCorrectionsInFlight, startTripBotPoller } from "./poller.js";
import { RelayActivity } from "./activity.js";
import { startStoreSelfHeal } from "./store-self-heal.js";
import { checkDocumentStore, documentStoreFromEnv } from "../document-store.js";
import { documentStoreNotice } from "./document-store-notice.js";
import { startDocumentSweeper } from "../document-sweeper.js";
import { codexIsolationProblem, judgeTimeoutMs, runnerForBinding, taskTimeoutMs } from "../model-runner.js";
import { startTaskOverrideRefresh, switchableRunner, verifyCodexOverrides } from "../model-task-settings.js";
import { limitGate, profileChainsOf, strategyProfilesSetting, strategyTick, STRATEGY_PROFILES_SETTING } from "../model-limits.js";
import { modelCredentialStoreFromEnv } from "../model-credentials.js";
import { modelSettingsSync, withCredentialScrub } from "./model-settings-sync.js";
import { HttpTelegramClient, TELEGRAM_API_ROOT, telegramApiRoot, type TelegramClient } from "./telegram-api.js";
import { assistantEventsFromEnv, assistantEventsSetting } from "../analytics/emitter.js";
import { announceOwnerLive, startRelayHealthBeat } from "../owner-live-health.js";
import { HealthRecordings, recordedDocumentStore, setSystemSendRefusalSink } from "./health-recordings.js";
import { startAssistantEventsPurge } from "../analytics/purge-schedule.js";
import { organizerDocumentRouteFromEnv } from "../document-correction.js";
import { groupJudgeFromEnv } from "./group-judge.js";
import { OutageNoticeLimiter } from "./dispatch.js";
import { resolveWhatsAppPerson } from "../chat-binding-codes.js";
import { identityShadow } from "../identity/shadow.js";
import { fetchWhatsAppPhoto } from "./whatsapp/photo-fetch.js";
import { startWhatsAppLoop } from "./whatsapp/poller.js";
import { httpSenderSite } from "./whatsapp/identity-claim.js";
import { WhatsAppIdentityPrompt } from "./whatsapp/identity-prompt.js";
import { WhatsAppPresence } from "./whatsapp/presence.js";
import { startWhatsAppPresenceSweep } from "./whatsapp/presence-sweep.js";
import { httpSiteReader } from "../identity/backfill.js";
import { startIdentityBackfillSweep } from "../identity/backfill-sweep.js";
import { configureIdentityMirror, httpMirrorSite } from "../identity/mirror.js";
import { WhatsAppConfigError, createWhatsAppTransport, whatsappRuntimeConfig, type WhatsAppRuntimeConfig, type WhatsAppTransport } from "./whatsapp/runtime.js";
import { GroupContext } from "./group-context.js";
import { HttpTripPhotoGateway } from "./trip-photo-gateway.js";
import { TripMoments } from "./trip-moments.js";
import { TelegramIdentityLink, httpIdentitySite } from "./telegram-identity.js";
import { findSwitch } from "../../../../shared/feature-switches.js";
import { HttpWebRoomClient } from "./web/client.js";
import { WebOutbound } from "./web/outbound.js";
import { storedMapPlaces, storedMapPng } from "./map-tokens.js";
import { startWebLoop, webChatPrivateSwitchOn, webChatSwitchOn, WEB_CHAT_SWITCH } from "./web/poller.js";
import { WebRooms } from "./web/rooms.js";
import { WebChatConfigError, webChatRuntimeConfig, type WebChatRuntimeConfig } from "./web/runtime.js";

const log = (line: string) => process.stderr.write(`${line}\n`);

/** How long an orderly shutdown may take before the process exits anyway. */
const SHUTDOWN_DEADLINE_MS = 15_000;
/** The relay's own restart first lets work that began after its last look at the chats finish, for at most this long. */
const SELF_RESTART_DRAIN_MS = 10_000;

const profilePath = process.env.CONTROL_PLANE_ARCHITECTURE_PROFILE;
const envSecret = process.env.RELAY_GATEWAY_SECRET ?? "";

if (profilePath && envSecret) {
  log(structuredLog("error", "relay.ambiguous_config", {
    hint: "set CONTROL_PLANE_ARCHITECTURE_PROFILE to serve, or RELAY_GATEWAY_SECRET alone for a conformance check — not both",
  }));
  process.exit(1);
}
if (!profilePath && !envSecret) {
  log(structuredLog("error", "relay.no_config", {
    hint: "CONTROL_PLANE_ARCHITECTURE_PROFILE (serve) or RELAY_GATEWAY_SECRET (conformance) is required",
  }));
  process.exit(1);
}

/**
 * Stands in when no bot token is configured — the conformance mode. Every op
 * fails explicitly rather than silently succeeding, so a misconfigured
 * deployment shows up in the gateway's own outbound results instead of looking
 * like a delivered message.
 */
const unconfigured: TelegramClient = {
  async sendMessage() { return { ok: false, error: "TELEGRAM_NOT_CONFIGURED" }; },
  async editMessageText() { return { ok: false, error: "TELEGRAM_NOT_CONFIGURED" }; },
  async sendChatAction() { /* no-op */ },
  async answerCallbackQuery() { /* no-op */ },
  async getChatInfo() { return null; },
  async getMe() { return null; },
  async getUpdates() { return []; },
  async deleteWebhookIfPresent() { /* no-op */ },
  // Conformance mode has no bot token, so there is nothing to fetch a file with.
  async fetchFile() { return null; },
};

interface Runtime {
  /** `relay.gateway_secret_refs`, resolved: what a `shared`-mode gateway signs with. */
  gatewaySecrets: string[];
  /**
   * `relay.gateway_key_master_refs`, resolved: the derivation masters, which no
   * gateway profile has held. Required, like the mode, so both ways of building
   * a Runtime must say (empty is right for `shared`).
   */
  gatewayKeyMasters: string[];
  /** `relay.gateway_key_mode`. Required, so both ways of building a Runtime must say. */
  gatewayKeyMode: GatewayKeyMode;
  port: number;
  host: string;
  telegram: TelegramClient;
  /** Set only in serve mode; its absence is what disables the poll loop. */
  db?: ReturnType<typeof createDatabasePool>;
  botIdentity?: BotIdentity;
  /**
   * `web.telegram_bot_username`: the bot whose Main Mini App the "Open trip"
   * button opens. Absent when the profile has no `web` block - then there is no
   * Mini App and the relay does not offer one.
   */
  tripAppBotUsername?: string;
  /** Whether the Mini App is ready for that bot, re-evaluated over time. */
  tripApp?: TripAppReadiness;
  /** From `relay.interviewer_profile`; absent disables interview forwarding. */
  interviewerProfile?: string;
  /**
   * From `signup.super_admin_subject_digest`, whether or not signup shares this
   * bot: it names a Telegram user, not a bot. Absent disables `/model`.
   */
  superAdminSubjectDigest?: string;
  /**
   * From `signup.operator_notices_chat_id_secret_ref`, resolved: the ops group the
   * relay never answers in. Absent when the profile does not name one.
   */
  opsChatId?: string;
  /**
   * From `relay.multiplex_gateway_id`. Absent means routing is exact and a
   * trip with no gateway of its own is reported unreachable rather than
   * served by somebody else's process.
   */
  multiplexGatewayId?: string;
  /** From `relay.system_sends` and `relay.reply_window_seconds` (docs/specs/sprint-9/x-system-send-channels.md): which services may receive what the system starts. */
  systemSends?: SystemSendPolicy;
  /**
   * Present only when this relay's bot IS the signup bot. Telegram gives each
   * update to exactly one getUpdates caller, so in that topology this loop has
   * to carry the approval callbacks too — the API stands its own poller down
   * on the same comparison.
   */
  approvals?: { config: SignupConfig };
  /**
   * From `relay.whatsapp`, validated and with both secrets resolved. ABSENT when the
   * profile has no such block: then no WhatsApp loop runs and no bridge is contacted
   * (spec 625, AC-20).
   */
  whatsapp?: WhatsAppRuntimeConfig;
  /**
   * Where the relay reaches a trip's site for photos (trip-moments.ts): the runtime gateway's origin and the control-plane exchange
   * key, from the profile's `web` block exactly as the portal and the group-line poller read them. Absent when the profile has
   * no `web` block or its key does not resolve; said loudly at start, because then no photo is saved and no moment is sent
   * whatever a trip's switches say.
   */
  tripPhotos?: { runtimeOrigin: string; exchangeKey: string };
  /**
   * From `relay.web_chat` plus the `web` block's gateway origin and exchange key, validated. ABSENT when the profile has no such
   * block, or one that cannot work (said loudly at start): then no web loop runs, no trip site is polled, and every action for a
   * web room is answered PLATFORM_UNAVAILABLE.
   */
  webChat?: WebChatRuntimeConfig;
}

/** The one line a web chat block that cannot work leaves, naming the field and the rule (never a value). */
function webChatDisabled(error: unknown): void {
  const known = error instanceof WebChatConfigError;
  log(structuredLog("error", "relay.web_chat_disabled", {
    field: known ? error.field : "relay.web_chat",
    reason: known ? error.reason : (error instanceof Error ? error.name : "UNKNOWN"),
    effect: "the trip site's chat room is off on this relay: no site is polled, web rooms answered PLATFORM_UNAVAILABLE; Telegram and WhatsApp unaffected",
  }));
}

/** The one line a WhatsApp block that cannot work leaves, naming the field and the rule (never a value). */
function whatsappDisabled(error: unknown): void {
  const known = error instanceof WhatsAppConfigError;
  log(structuredLog("error", "relay.whatsapp_disabled", {
    field: known ? error.field : "relay.whatsapp",
    reason: known ? error.reason : (error instanceof Error ? error.name : "UNKNOWN"),
    effect: "WhatsApp is off on this relay: no bridge connection, WhatsApp chats answered PLATFORM_UNAVAILABLE; Telegram unaffected",
  }));
}

async function serveRuntime(path: string): Promise<Runtime> {
  const profile = await loadArchitectureProfile(path);
  if (!profile.relay) {
    log(structuredLog("error", "relay.not_configured", {
      hint: "the architecture profile has no `relay` block",
    }));
    process.exit(1);
  }
  const relay = profile.relay;
  const [connectionString, botToken, sharedValues, masterValues] = await Promise.all([
    resolveSecretRef(profile.database.connection_secret_ref),
    resolveSecretRef(relay.telegram_bot_token_secret_ref),
    Promise.all(relay.gateway_secret_refs.map((ref) => resolveSecretRef(ref))),
    Promise.all((relay.gateway_key_master_refs ?? []).map((ref) => resolveSecretRef(ref))),
  ]);

  const resolved = sharedValues.map((s) => s.trim()).filter(Boolean);
  if (resolved.length === 0) {
    // Every ref resolved to whitespace. Continuing would serve a connector
    // that accepts no upgrade token at all and looks healthy doing it.
    log(structuredLog("error", "relay.empty_gateway_secrets", {}));
    process.exit(1);
  }
  const masters = masterValues.map((s) => s.trim()).filter(Boolean);
  // The derivation master must be one no gateway profile has held; every profile
  // holds a shared-mode secret, so a master equal to one is refused. Fields are
  // named, values never.
  const masterProblem = gatewayKeyMasterProblem(relay.gateway_key_mode, resolved, masters);
  if (masterProblem) {
    log(structuredLog("error", "relay.gateway_key_master_invalid", { problem: masterProblem }));
    process.exit(1);
  }
  // The mode changes what the relay accepts and nothing else shows it, so it is
  // said at boot. `both` is transitional and says so.
  log(structuredLog(relay.gateway_key_mode === "both" ? "warn" : "info", "relay.gateway_key_mode", {
    mode: relay.gateway_key_mode,
    ...(relay.gateway_key_mode === "both" ? { hint: "accepts shared and derived keys; move to derived once every gateway is re-keyed" } : {}),
  }));

  // WhatsApp (#625 S3): absent block, nothing built and nothing read. A present block that
  // cannot work disables WHATSAPP ONLY (owner's decision 2026-11-24): one error line naming the
  // field and the rule, never a value; no loop, no bridge connection; every action for a
  // WhatsApp chat answers PLATFORM_UNAVAILABLE (the connector has no client); Telegram as ever.
  let whatsapp: WhatsAppRuntimeConfig | null = null;
  try {
    whatsapp = await whatsappRuntimeConfig(relay.whatsapp, resolveSecretRef, relay.whatsapp_invalid);
  } catch (error) {
    whatsappDisabled(error);
  }
  log(structuredLog("info", "relay.whatsapp", { configured: whatsapp !== null }));

  const db = createDatabasePool(connectionString, () => {
    log(structuredLog("error", "database.pool_idle_error", {
      safe_error_code: "DATABASE_POOL_IDLE_ERROR",
    }));
  });

  // Said loudly when it is not Telegram's own: a relay left pointed at the
  // e2e stand-in answers nobody real, and the log is where that shows first.
  const telegramRoot = telegramApiRoot(process.env.TELEGRAM_API_ROOT);
  if (telegramRoot !== TELEGRAM_API_ROOT) {
    log(structuredLog("warn", "relay.telegram_api_root_overridden", { root: telegramRoot }));
  }
  const telegram = new HttpTelegramClient(botToken, log, telegramRoot);

  // Ask Telegram who we are rather than configuring it. The username and id
  // drive the group relevance gate (@mention detection, and telling a reply to
  // US from a reply to some other bot in the room), and a hand-written value
  // that drifts from the actual token would fail silently — the gate would
  // simply stop recognising mentions.
  const identity = await telegram.getMe();
  if (identity) {
    log(structuredLog("info", "relay.bot_identity", {
      username: identity.username, bot_id: identity.id,
    }));
  } else {
    log(structuredLog("warn", "relay.bot_identity_unavailable", {
      hint: "group gating falls back to trip names only; @mentions unrecognised",
    }));
  }

  // The Mini App's "Open trip" button, the pin, /app in the menus and the plain
  // words appear ONLY when the Mini App is ready for its bot (owner decision
  // 2026-10-20; relay/trip-app-readiness.ts): a `web` block with a bot token that
  // getMe confirms is the bot the profile names, AND getMe says that bot has its
  // Main Mini App. Unknown is not ready. No fallback to this relay's own handle.
  const tripAppBotUsername = profile.web?.telegram_bot_username;
  let tripAppToken: string | null = null;
  if (profile.web?.telegram_bot_token_secret_ref) {
    try {
      tripAppToken = await resolveSecretRef(profile.web.telegram_bot_token_secret_ref);
    } catch (error) {
      log(structuredLog("warn", "relay.trip_app_token_unresolved", {
        safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        effect: "no Open trip button and no /app",
      }));
    }
  }
  const expectedUsername = tripAppBotUsername;
  const tripApp = createTripAppReadiness({
    check: tripAppToken && expectedUsername
      ? () => checkBotIdentity({ token: tripAppToken!, expectedUsername, log })
      : null,
    onChange: (ready) => {
      log(structuredLog("info", "relay.trip_app_readiness_changed", { ready }));
      // The menus follow readiness: republished when it flips, never per message.
      void publishCommandMenu(telegram, log, { tripApp: ready }).catch(() => {});
    },
  });
  await tripApp.start();
  if (tripApp.ready()) {
    log(structuredLog("info", "relay.trip_app_ready", { bot_username: tripAppBotUsername }));
  } else {
    log(structuredLog("info", "relay.trip_app_not_ready", {
      configured: Boolean(tripAppToken && expectedUsername),
      hint: "Open trip button, /app and the plain-word replies stay off until the Mini App is configured and the bot's Main Mini App is set (docs/telegram-mini-app.md)",
    }));
  }

  // Publish the ⌘ menu here — once, at boot, beside the other call that asks
  // Telegram about ourselves — rather than per message. Awaited so the log
  // lines stay in order, and deliberately not guarded: publishCommandMenu owns
  // its own failure and never throws, because an undiscoverable menu must not
  // cost the deployment a relay.
  await publishCommandMenu(telegram, log, { tripApp: tripApp.ready() });

  // Same bot as signup? Then this loop owns the approval callbacks too.
  let approvals: { config: SignupConfig } | undefined;
  if (profile.signup) {
    const signupToken = await resolveSecretRef(profile.signup.telegram_bot_token_secret_ref);
    if (signupToken.trim() === botToken.trim()) {
      const [actionSecret] = await Promise.all([
        resolveSecretRef(profile.signup.action_secret_ref),
      ]);
      approvals = {
        config: {
          superAdminSubjectDigest: profile.signup.super_admin_subject_digest,
          actionSecret,
          actionTtlSeconds: profile.signup.action_ttl_seconds,
          messagingAdapter: profile.adapters.messaging,
          signupRateLimitCooldownSeconds: profile.signup.signup_rate_limit_cooldown_seconds,
        },
      };
      log(structuredLog("info", "relay.subsumes_approval_poller", {
        hint: "this relay's bot is also the signup bot; the API stands its poller down",
      }));
    }
  }

  // The ops chat the relay stays silent in. Named but unresolvable is said loudly
  // (error level, with the effect): the relay still serves interviews, but it would
  // answer in the ops group, and nothing else would show that.
  let opsChatId: string | undefined;
  if (profile.signup?.operator_notices_chat_id_secret_ref) {
    try {
      const superAdminChatId = profile.signup.super_admin_chat_id_secret_ref
        ? await resolveSecretRef(profile.signup.super_admin_chat_id_secret_ref).catch(() => undefined)
        : undefined;
      opsChatId = await resolveOperatorNoticesChatId(profile.signup, superAdminChatId, log);
    } catch (error) {
      log(structuredLog("error", "relay.ops_chat_unresolved", {
        safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        effect: "the relay is NOT silent in the operator-notices group",
      }));
    }
  }
  log(structuredLog("info", "relay.ops_chat", { configured: Boolean(opsChatId) }));

  // Trip photos and moments reach a trip's site through the runtime gateway, with the control-plane exchange key (the same one the
  // portal and the group-line poller hold). Without both the relay cannot save a photo or read a setting, and a trip with the
  // switches on would look fine and keep nothing, so the absence is said here, at start, with its effect.
  let tripPhotos: { runtimeOrigin: string; exchangeKey: string } | undefined;
  if (profile.web?.runtime_exchange_key_secret_ref) {
    try {
      const exchangeKey = (await resolveSecretRef(profile.web.runtime_exchange_key_secret_ref)).trim();
      if (exchangeKey) tripPhotos = { runtimeOrigin: profile.web.runtime_origin, exchangeKey };
    } catch (error) {
      log(structuredLog("error", "relay.trip_photos_key_unresolved", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    }
  }
  if (!tripPhotos) {
    log(structuredLog("error", "relay.trip_photos_unavailable", {
      reason: profile.web ? "web.runtime_exchange_key_secret_ref did not resolve to a key" : "the architecture profile has no web block",
      effect: "group photos are NOT saved and no trip moment is sent, whatever a trip's switches say",
    }));
  }

  // The trip site's live group chat (x-web-group-chat S6): absent block, nothing built. A present block that cannot work disables
  // web chat ONLY, with one error line naming the field and the rule, as WhatsApp's does.
  let webChat: WebChatRuntimeConfig | null = null;
  try {
    webChat = await webChatRuntimeConfig(relay.web_chat, tripPhotos, resolveSecretRef, relay.web_chat_invalid);
  } catch (error) {
    webChatDisabled(error);
  }
  log(structuredLog("info", "relay.web_chat", { configured: webChat !== null }));
  if (webChat && !findSwitch(WEB_CHAT_SWITCH)) {
    // A relay that is configured for web chat and a registry that does not know its switch: the switch reads off for every trip
    // (an unregistered name is off), so nothing is polled and nothing says why. Said here.
    log(structuredLog("error", "relay.web_chat_switch_unregistered", {
      switch: WEB_CHAT_SWITCH,
      effect: "web_chat is not in this build's feature-switch registry, so it is off for every trip and the room loop polls nothing",
    }));
  }

  return {
    gatewaySecrets: resolved,
    gatewayKeyMasters: masters,
    gatewayKeyMode: relay.gateway_key_mode,
    port: relay.port,
    host: relay.bind_host,
    telegram,
    db,
    botIdentity: identity ? { username: identity.username, id: identity.id } : undefined,
    ...(tripAppBotUsername ? { tripAppBotUsername } : {}),
    tripApp,
    interviewerProfile: relay.interviewer_profile,
    multiplexGatewayId: relay.multiplex_gateway_id,
    systemSends: systemSendPolicy(relay.system_sends, relay.reply_window_seconds, relay.private_chat_reroute),
    approvals,
    ...(whatsapp ? { whatsapp } : {}),
    ...(tripPhotos ? { tripPhotos } : {}),
    ...(webChat ? { webChat } : {}),
    ...(opsChatId ? { opsChatId } : {}),
    ...(profile.signup?.super_admin_subject_digest
      ? { superAdminSubjectDigest: profile.signup.super_admin_subject_digest }
      : {}),
  };
}

function conformanceRuntime(secret: string): Runtime {
  const gatewaySecrets = secret.split(",").map((s) => s.trim()).filter(Boolean);
  if (gatewaySecrets.length === 0) {
    log(structuredLog("error", "relay.empty_gateway_secrets", {}));
    process.exit(1);
  }
  log(structuredLog("warn", "relay.conformance_mode", {
    hint: "no database and no bot token — the socket serves, nothing routes",
  }));
  return {
    gatewaySecrets,
    // The conformance harness stands in for a gateway signing with the secret itself.
    gatewayKeyMasters: [],
    gatewayKeyMode: "shared",
    port: Number(process.env.RELAY_PORT ?? "4312"),
    host: process.env.RELAY_HOST ?? "127.0.0.1",
    telegram: unconfigured,
  };
}

async function main(): Promise<void> {
  const runtime = profilePath ? await serveRuntime(profilePath) : conformanceRuntime(envSecret);

  // Inbound attachments are downloaded with the bot token and re-hosted here,
  // so the platform credential never reaches the wire. The gateway fetches
  // each reference back with its own bearer.
  const mediaStore = new MediaStore();
  // Undefined unless DOCUMENT_STORE_DIR is set. Documents are then still read
  // and registered; their bytes are simply not kept.
  // Originals cannot be rebuilt, so a store that is not a real, writable,
  // mounted volume is refused - at each WRITE, not at start (#733): the relay
  // stays up for the family chats whether or not the share is mounted, says so
  // at error level here when the deployment requires it
  // (DOCUMENT_STORE_REQUIRED=1, compose.vm.yml), and `guardedDocumentStore`
  // re-checks the volume before every original it puts. The worker, which has
  // no chats to keep, is the one that refuses to start.
  //
  // CHECKED EVEN WHEN UNSET (#544): unset is the case that drops every original,
  // so it is the one that has to say so at start - it used to be the one case
  // with no line at all.
  const storeReadiness = await checkDocumentStore(process.env);
  const storeNotice = documentStoreNotice(storeReadiness);
  log(structuredLog(storeNotice.level, storeNotice.event, storeNotice.fields));
  // What the owner's pages read about this relay (x-owner-f7-operations.md, section 6): the store check's result and the refused system
  // sends, recorded fire-and-forget (health-recordings.ts) and never allowed to change what either does. Counters: no switch.
  const recordings = runtime.db ? new HealthRecordings(runtime.db, log) : undefined;
  recordings?.noteDocumentStore(storeReadiness);
  setSystemSendRefusalSink(recordings ? (channel) => recordings.systemSendRefused(channel) : null);
  // Configured is enough: the store is guarded per write, so a share that is
  // missing now (or mounted later) is judged at each original, not once here.
  const guardedStore = documentStoreFromEnv();
  const documentStore = guardedStore && recordings ? recordedDocumentStore(guardedStore, recordings) : guardedStore;
  // The environment's pinned models, overridable per task at runtime by the
  // super admin (/model) — see model-task-settings.ts. Undefined when nothing is
  // configured, which keeps the no-runner behaviour exactly as it was.
  // Codex runs with its tools switched off by feature name, and those names are
  // version-specific. Checked once here, only when some task is bound to codex;
  // a mismatch refuses codex bindings loudly instead of failing every call.
  const codexBound = Object.entries(process.env).some(([key, value]) => /_RUNNER$/.test(key) && value?.trim().toLowerCase() === "codex");
  if (codexBound) {
    const problem = await codexIsolationProblem(process.env.CODEX_BIN || "codex");
    if (problem) {
      process.env.KINERARY_CODEX_ISOLATION_UNVERIFIED = "1";
      log(structuredLog("error", "relay.codex_isolation_unverified", {
        detail: problem,
        hint: "codex bindings are refused until the isolation list in model-runner.ts matches this codex",
      }));
    }
  }
  // Provider credentials the owner saved in the dashboard (model-credentials.ts), laid over this process's environment for the
  // bindings only. Off (no MODEL_CREDENTIAL_KEY_REF): `modelEnv.env()` is the process's environment and nothing below differs.
  // Read once here, before the environment's runner is built, so a relay whose only OpenRouter key is a saved one has a runner.
  const modelEnv = modelSettingsSync(runtime.db, runtime.db ? await modelCredentialStoreFromEnv(runtime.db, process.env, log) : undefined, log);
  await modelEnv.load();
  const envRunner = modelRunnerFromEnv(modelEnv.env());
  // The owner's cost ledger (usage-ledger.ts): wrapped OUTSIDE the switchable runner so a `/model` override is recorded under the
  // model that served it, and `apply`/`canServe`/`effective` still reach the switchable one. Off unless USAGE_LEDGER_ENABLED=1.
  const usageLedger = usageLedgerFromEnv(process.env, runtime.db, log, "relay");
  // The Hermes one-shots this process runs (the extraction fallback) have no runner to wrap: they record through the process's ledger.
  setProcessUsageLedger(usageLedger);
  // Strategy profiles and usage limits (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md). OFF unless STRATEGY_PROFILES_ENABLED=1, and
  // said either way: off, no gate exists, nothing is loaded and nothing is read from the ledger for a limit, and every call is served as
  // it was before. On, the gate reads the ledger, so it also needs USAGE_LEDGER_ENABLED=1 (without it no limit is enforced, and the
  // owner's pages say so: the enforcement state below carries `ledger_on`).
  const strategySetting = strategyProfilesSetting(process.env);
  if (strategySetting.unrecognized) {
    log(structuredLog("warn", "strategy_profiles.setting_unrecognized", { setting: STRATEGY_PROFILES_SETTING, hint: "only 1 enables strategy profiles; treating this as off" }));
  }
  const strategyOn = strategySetting.enabled && runtime.db !== undefined;
  log(structuredLog(strategyOn ? "info" : "warn", strategyOn ? "strategy_profiles.enabled" : "strategy_profiles.disabled", {
    process: "relay",
    ...(strategySetting.enabled && !runtime.db ? { reason: "no database in this process" } : {}),
    ...(strategyOn && !usageLedger ? { effect: "no limit is enforced: USAGE_LEDGER_ENABLED is not 1 in this relay" } : {}),
  }));
  const limits = strategyOn && runtime.db ? limitGate(runtime.db, { ledgerOn: () => usageLedger !== undefined, log }) : undefined;
  const modelRunner = envRunner
    ? withUsageLedger(withCredentialScrub(switchableRunner(
        envRunner,
        (task, binding) => runnerForBinding(binding.runner, binding.model, taskTimeoutMs(task), task, modelEnv.env()),
        // The judge's entries each get their own clock (an HTTP entry's 3 s is no budget for a CLI entry behind it).
        (task, entry) => (task === "group_judge" ? judgeTimeoutMs(modelEnv.env(), entry.runner).ms : undefined),
        limits ? { limits, profileChains: profileChainsOf } : {},
      ), modelEnv.values), usageLedger)
    : undefined;
  // The companion's gate asks the same limits, for the turn it is about to hand over (F4-7). Absent when strategy profiles are off.
  const companionLimits = limits ? { decide: (tripId: string) => limits.decideService("companion", { tripId }, new Date()) } : undefined;
  // The group judge: asked, last of all, whether an unaddressed group message
  // is meant for the assistant. Its model is the `group_judge` task
  // (JUDGE_RUNNER / JUDGE_MODEL / JUDGE_TIMEOUT_MS / JUDGE_MIN_CONFIDENCE);
  // unset it is OFF, said once here, never an error.
  const groupJudge = groupJudgeFromEnv(modelRunner, process.env, log);
  const mediaBaseUrl = `http://${runtime.host === "0.0.0.0" ? "127.0.0.1" : runtime.host}:${runtime.port}`;

  // Assistant events (#177): metadata-only facts about each trip's
  // conversation, written to the control-plane database. OFF unless
  // ASSISTANT_EVENTS_ENABLED=1 — and unset is deliberately off, the opposite
  // of INTERPRET_*: shipping this code must never be what switches recording
  // on. Undefined here means every hook below records nothing.
  const assistantEvents = assistantEventsFromEnv(process.env, runtime.db, log);

  // #327 precondition 1: the ONE line a restart script — or a person reading
  // logs — can grep for to know whether THIS process records anything, so a
  // deployment can never turn recording on silently. Deliberately its own
  // fixed event name, separate from assistantEventsFromEnv's own log line
  // (which the emitter owns and which also reports "no database" as
  // effectively off): this one names only the boolean and the word "env" —
  // never the raw setting value, which is not a secret but is also not
  // anything a boot line needs to repeat.
  const eventsSetting = assistantEventsSetting(process.env);
  log(structuredLog("info", eventsSetting.enabled ? "assistant_events.enabled" : "assistant_events.disabled", {
    enabled: eventsSetting.enabled,
    source: "env",
  }));

  // The organizer's private-chat document route (#178): a file they send
  // after confirmation is read here and proposed back, and an Approve
  // re-provisions the site — a redeploy, for a live trip. OFF unless
  // ORGANIZER_DOCUMENT_ROUTE_ENABLED=1 (exactly), so shipping this code never
  // switches it on; off, such a file goes to the companion as before. Read
  // once, and its state logged either way (`relay.organizer_document_route`).
  const organizerDocumentRoute = organizerDocumentRouteFromEnv(process.env, log);

  // One client, ledger and state line shared by the connector (outbound) and the loop
  // (inbound); only with a `relay.whatsapp` block AND a database (serve mode).
  let whatsapp: WhatsAppTransport | null = null;
  if (runtime.whatsapp && runtime.db) {
    try {
      whatsapp = createWhatsAppTransport(runtime.whatsapp, log);
    } catch (error) {
      // The client re-checks what whatsappRuntimeConfig checked; a refusal here is still WhatsApp's alone.
      whatsappDisabled(error);
    }
  }

  // The trip site's chat room (relay/web/): the client, the rooms and the outbound transport are built here, before the connector that
  // routes a room's outbound through them; the loop that fills the rooms starts below, once the connector is listening. Only with a
  // working `relay.web_chat` block AND a database (serve mode).
  let webRooms: WebRooms | undefined;
  let webClient: HttpWebRoomClient | undefined;
  let webOutbound: WebOutbound | undefined;
  if (runtime.webChat && runtime.db) {
    webRooms = new WebRooms();
    webClient = new HttpWebRoomClient({ runtimeOrigin: runtime.webChat.runtimeOrigin, exchangeKey: runtime.webChat.exchangeKey, log });
    webOutbound = new WebOutbound({
      client: webClient, rooms: webRooms, switchOn: webChatSwitchOn(runtime.db, log), privateSwitchOn: webChatPrivateSwitchOn(runtime.db, log), log,
      // The phrase that replaces a scrubbed location, in the trip's language (S7/S11 review, M1).
      language: async (tripId) => (runtime.db ? tripLanguage(runtime.db, tripId) : "en"),
      // A map picture the companion stored (render_map), only when it is this trip's.
      mapImage: async (tripId, id) => (runtime.db ? storedMapPng(runtime.db, tripId, id) : null),
      // The places behind it (#879), by the same (id, trip): posted with the picture, so the trip's chat can draw the interactive card.
      mapPlaces: async (tripId, id) => (runtime.db ? storedMapPlaces(runtime.db, tripId, id) : null),
    });
  }

  // Trip photos and moments (trip-moments.ts): built after the connector, which it hands turns to, so the connector's send guard
  // reads it through this holder. Absent - no database, or no way to reach the sites - the guard delivers everything.
  let moments: TripMoments | undefined;
  // What the relay is in the middle of, for the document store's self-restart to wait on (store-self-heal.ts, #753).
  const activity = new RelayActivity();
  activity.addProbe(documentCorrectionsInFlight);
  let identityLink: TelegramIdentityLink | undefined;
  const systemSends = runtime.systemSends ?? systemSendPolicy(undefined);
  setSystemSendPolicy(systemSends);
  log(structuredLog("info", "relay.system_sends", {
    telegram: systemSends.services.telegram, web: systemSends.services.web, whatsapp: systemSends.services.whatsapp,
    reply_window_seconds: systemSends.replyWindowMs / 1000,
    effect: "a message the system starts (not an answer to a person who just wrote) is refused to a service that is off",
    ...(systemSends.unknownNames > 0 ? { unknown_names_ignored: systemSends.unknownNames } : {}),
  }));
  const connector = new RelayConnector({
    activity,
    outboundGuard: (chatId, replyTo, latestTurnId, content) => moments?.guard(chatId, replyTo, latestTurnId, content) ?? { kind: "deliver" },
    gatewaySecrets: runtime.gatewaySecrets,
    gatewayKeyMasters: runtime.gatewayKeyMasters,
    gatewayKeyMode: runtime.gatewayKeyMode,
    telegram: runtime.telegram,
    port: runtime.port,
    host: runtime.host,
    mediaStore,
    log,
    ...(recordings ? { recordSystemSendRefusal: (channel: string) => recordings.systemSendRefused(channel) } : {}),
    ...(assistantEvents ? { assistantEvents } : {}),
    ...(runtime.multiplexGatewayId ? { fallbackGatewayId: runtime.multiplexGatewayId } : {}),
    systemSends,
    // Outbound actions are scoped to the caller's own chats, and on an
    // interview chat the agent's words reach the organizer only through
    // `say_for_chat` / `ask_question_for_chat`, so the router keeps the
    // keyboard, the record and the order. Both are decided from the chat's
    // route (binding or live session), never from anything the gateway says
    // about itself — same rule as inbound routing. No database, no resolver:
    // every outbound action is refused.
    // (The switch read inside it logs through feature-switches' own default, which is
    // this process's stderr too: the same sink as `log`.)
    ...outboundScopeOptions(runtime.db, runtime.interviewerProfile),
    ...(whatsapp ? { whatsapp: whatsapp.client, whatsappLedger: whatsapp.ledger, whatsappState: whatsapp.state } : {}),
    ...(webOutbound ? { web: webOutbound } : {}),
    ...(runtime.db
      ? {
          // Anything the agent writes to an organizer mid-interview is routed
          // through `say`, not dropped. The router still delivers it, so it
          // keeps the keyboard, the record and the order — and a turn that
          // spoke is no longer mistaken for a stall by the watchdog.
          interviewSay: async (chatId: string, text: string) => {
            // Prose INSTEAD of speaking is a message worth rescuing — that is
            // why this conversion exists, and dropping it once cost an
            // organizer 17 lost sends and a watchdog re-asking the same
            // question. Prose AFTER the agent has already used a real speaking
            // tool is a different thing: it is the agent thinking out loud,
            // and delivering it is how an organizer gets told the assistant is
            // "waiting for your answer" to a question the router never sent
            // (2026-09-07, live). Migration 0047 lets the two be told apart.
            if (await agentAlreadySpokeThisTurn(runtime.db!, chatId)) return false;
            // ...and prose BEFORE it speaks, in the wrong language, is the same
            // thinking-out-loud arriving through the one door that guard leaves
            // open. Run 2026-09-09 got both halves of one thought: "I'll read
            // the document and check the interview state simultaneously",
            // in English, immediately followed by the real Hebrew reply saying
            // the same thing. `agentTextIsInLanguage` already existed for this
            // and its own docstring claims `say` — it was only ever wired to
            // the phrasing on a nominated question. This is the other half.
            const session = await getSessionForChat(runtime.db!, chatId);
            if (session.ok && !agentTextIsInLanguage(text, session.view.language)) {
              log(structuredLog("warn", "relay.agent_wrong_language_suppressed", {
                chat_id: chatId,
                language: session.view.language,
                length: text.length,
              }));
              return false;
            }
            const said = await sayForChat(runtime.db!, chatId, text);
            return said.ok;
          },
          // Migration 0053: lets a companion send that's a question open the
          // one-shot reply-capture window on its chat's binding.
          setExpectsReply: async (chatId: string, expects: boolean) => {
            await setCompanionExpectsReply(runtime.db!, chatId, expects);
          },
          // The per-person conversation window: any delivered companion send
          // renews it, so the member it is talking with can keep going unnamed.
          renewConversation: async (chatId: string) => {
            await renewCompanionConversation(runtime.db!, chatId);
          },
          // The language of the relay's own reply to `/new` (start-fresh.ts); English if the lookup fails.
          languageOf: (tripId: string) => tripLanguage(runtime.db!, tripId),
          // The trip site's address, for the links a Telegram or WhatsApp message gets in place of the companion's tokens (S8).
          // The same field the group intro and /help read; nothing else is ever used as a host.
          siteUrlOf: async (tripId: string) => {
            const facts = await companionIntroFacts(runtime.db!, tripId);
            return typeof facts?.private_url === "string" ? facts.private_url : null;
          },
        }
      : {}),
  });

  // Listen BEFORE polling. The gateway reconnects on its own every 30s, so a
  // socket that is not up yet costs a delay; an update pulled off Telegram
  // before the socket is up would be routed to a gateway that is not there and
  // lost outright, since nothing queues.
  await connector.listen();

  let stopPolling: (() => void) | undefined;
  let stopSweeping: (() => void) | undefined;
  let stopOverrides: (() => void) | undefined;
  let stopEventsPurge: (() => void) | undefined;
  let stopPresenceSweep: (() => void) | undefined;
  let stopIdentityBackfill: (() => void) | undefined;
  let stopIdentityMirror: (() => void) | undefined;
  let stopWhatsApp: (() => void) | undefined;
  let stopWebChat: (() => void) | undefined;
  let stopHealthBeat: (() => void) | undefined;
  if (runtime.db) {
    // …and poll only once the companions are back. Every restart (upgrade,
    // rollback, reboot, runner switch) otherwise answers the messages Telegram
    // held for live trips with COMPANION_PENDING and consumes them, because
    // their gateways are still in reconnect backoff. Not polling is the queue.
    const timeoutMs = gatewayWaitMsFromEnv(process.env);
    if (timeoutMs > 0) {
      let expected: string[] = [];
      try {
        expected = await expectedGatewayProfiles(runtime.db);
      } catch {
        // Never let the wait cost the bot: an unreadable list means no wait.
        log(structuredLog("warn", "relay.gateways_await_skipped", { safe_error_code: "EXPECTED_GATEWAYS_UNREADABLE" }));
      }
      const waited = await awaitExpectedGateways({
        expected,
        canReach: (profile) => connector.canReachProfile(profile),
        timeoutMs,
      });
      log(structuredLog(waited.timedOut ? "warn" : "info", "relay.gateways_awaited", {
        expected: waited.expected,
        connected: waited.connected,
        missing: waited.missing,
        waited_ms: waited.waitedMs,
      }));
    }

    // The same store the poller keeps for context lines, shared so the moment turn can read what the group wrote around the photos.
    const groupContext = new GroupContext();
    if (runtime.tripPhotos) {
      const db = runtime.db;
      moments = new TripMoments({
        db,
        gateway: new HttpTripPhotoGateway({ runtimeOrigin: runtime.tripPhotos.runtimeOrigin, exchangeKey: runtime.tripPhotos.exchangeKey, log }),
        groupContext,
        // Dual read (single_identity): the OLD answers, always; with the switch on the new resolver is also asked and a difference is logged by kind.
        resolvePerson: identityShadow(db, { log }).wrapResolver("telegram", (tripId, senderId) => resolveTripPerson(db, tripId, senderId)),
        ...(whatsapp ? { resolveWhatsAppPerson: identityShadow(db, { log }).wrapResolver("whatsapp", (tripId: string, senderId: string) => resolveWhatsAppPerson(db, tripId, senderId)) } : {}),
        fetchAttachment: async (ref, maxBytes, job) => {
          if (job.platform !== "whatsapp") return runtime.telegram.fetchFile(ref, maxBytes);
          return whatsapp ? fetchWhatsAppPhoto(db, whatsapp.client, job, ref, maxBytes) : null;
        },
        pushInbound: (event, turn) => connector.pushInbound(event, turn),
        botUsername: () => runtime.botIdentity?.username,
        log,
      });
      log(structuredLog("info", "relay.trip_moments", { enabled: true, hint: "inert for a trip until its chat_photos_to_album / trip_moments_capture switches are on" }));
      // A group member says who they are on the trip (x-telegram-identity-link): inert for a trip until `telegram_identity_link` is on.
      const siteGateway = new HttpTripPhotoGateway({ runtimeOrigin: runtime.tripPhotos.runtimeOrigin, exchangeKey: runtime.tripPhotos.exchangeKey, log });
      identityLink = new TelegramIdentityLink({
        db,
        telegram: runtime.telegram,
        site: httpIdentitySite({ runtimeOrigin: runtime.tripPhotos.runtimeOrigin, runtimeExchangeKey: runtime.tripPhotos.exchangeKey, gateway: siteGateway, log }),
        botUsername: () => runtime.botIdentity?.username,
        recentGuestPhotos: (tripId, senderId) => moments?.guestPhotosOf(tripId, senderId) ?? [],
        dropTripConfig: (tripId) => moments?.dropTripConfig(tripId),
        log,
      });
    }
    // One line, once, whichever way it went: the link is built only when the relay can reach the trip sites, and a link that was never
    // built sees no group message at all (nothing downstream can then say why nobody was asked), so its absence is said here, loudly.
    log(identityLink
      ? structuredLog("info", "relay.identity_link.built", { built: true, reason: "trip_site_reachable" })
      : structuredLog("warn", "relay.identity_link.built", {
          built: false,
          reason: "no_trip_site",
          effect: "group members are NOT asked who they are, whatever a trip's telegram_identity_link switch says",
        }));
    stopPolling = startTripBotPoller({
      db: runtime.db,
      groupContext,
      ...(moments ? { moments } : {}),
      ...(identityLink ? { identityLink } : {}),
      telegram: runtime.telegram,
      connector,
      botIdentity: runtime.botIdentity,
      ...(runtime.tripAppBotUsername ? { tripAppBotUsername: runtime.tripAppBotUsername } : {}),
      ...(runtime.tripApp ? { tripAppReady: () => runtime.tripApp!.ready() } : {}),
      interviewerProfile: runtime.interviewerProfile,
      approvals: runtime.approvals,
      media: { telegram: runtime.telegram, store: mediaStore, baseUrl: mediaBaseUrl, log },
      documentStore,
      activity,
      superAdminSubjectDigest: runtime.superAdminSubjectDigest,
      ...(runtime.opsChatId ? { opsChatId: runtime.opsChatId } : {}),
      // The switchable runner computed above, so a super admin's `/model`
      // override reaches the trip bot poller too — not a fresh
      // `modelRunnerFromEnv()` that would silently ignore it. Undefined unless
      // INTERPRET_RUNNER is set. A session flagged onto the interpret path
      // without one still works: the router asks its own questions from
      // intake-copy.ts, which is slower, not broken.
      modelRunner,
      ...(assistantEvents ? { assistantEvents } : {}),
      ...(groupJudge ? { groupJudge } : {}),
      ...(companionLimits ? { companionLimits } : {}),
      ...(organizerDocumentRoute ? { organizerDocumentRoute: true } : {}),
      log,
    });
    // The WhatsApp loop (#625 S3), beside the Telegram one and independent of it: a
    // bridge that is down pauses WhatsApp and nothing else (AC-32).
    if (whatsapp) {
      // A group sender is recognised as a traveller (x-whatsapp-identity-link): inert for a trip until `whatsapp_identity_link` is on, and
      // the bot only speaks when `whatsapp_identity_prompt` is on as well. The prompt needs the trip site (the claim writes there too).
      const presence = new WhatsAppPresence({ db: runtime.db, log });
      const identityPrompt = runtime.tripPhotos
        ? new WhatsAppIdentityPrompt({
            db: runtime.db, client: whatsapp.client, state: whatsapp.state, ledger: whatsapp.ledger, presence,
            site: httpSenderSite({ runtimeOrigin: runtime.tripPhotos.runtimeOrigin, runtimeExchangeKey: runtime.tripPhotos.exchangeKey, log }),
            dropTripConfig: (tripId) => moments?.dropTripConfig(tripId),
            log,
          })
        : undefined;
      const loop = startWhatsAppLoop({
        db: runtime.db,
        client: whatsapp.client,
        senderKey: whatsapp.senderKey,
        connector,
        ledger: whatsapp.ledger,
        state: whatsapp.state,
        codeLimiter: whatsapp.codeLimiter,
        log,
        media: { store: mediaStore, baseUrl: mediaBaseUrl, log },
        ...(moments ? { moments } : {}),
        ...(groupJudge ? { groupJudge } : {}),
        ...(companionLimits ? { companionLimits } : {}),
        ...(assistantEvents ? { assistantEvents } : {}),
        outageNotices: new OutageNoticeLimiter(),
        identity: { presence, ...(identityPrompt ? { prompt: identityPrompt } : {}) },
      });
      stopWhatsApp = () => loop.stop();
      activity.addProbe(() => loop.busy());
    }
    // The trip site's chat room (x-web-group-chat S6), beside the others and independent of them: a site that is down pauses its own
    // room and nothing else. One loop per trip whose `web_chat` switch is on; the list is re-read every minute.
    if (webClient && webRooms && runtime.webChat) {
      const loop = startWebLoop({
        db: runtime.db,
        client: webClient,
        roomKey: runtime.webChat.roomKey,
        rooms: webRooms,
        connector,
        groupContext,
        switchOn: webChatSwitchOn(runtime.db, log),
        privateSwitchOn: webChatPrivateSwitchOn(runtime.db, log),
        // Files a member attaches reach the companion through the same media plane as WhatsApp and Telegram (S7).
        media: { store: mediaStore, baseUrl: mediaBaseUrl, log },
        // The same judge the groups use: asked only in a room whose Bot behavior is `judge` (relay/web/behavior.ts).
        ...(groupJudge ? { groupJudge } : {}),
        ...(companionLimits ? { companionLimits } : {}),
        ...(assistantEvents ? { assistantEvents } : {}),
        log,
      });
      stopWebChat = () => loop.stop();
      activity.addProbe(() => webRooms!.busy());
    }
    // Clears interrupted document writes and claims — see document-sweeper.ts.
    stopSweeping = startDocumentSweeper(runtime.db, documentStore, log);
    // Retention for assistant events (#186): a daily purge, scheduled only
    // when recording is on (`ASSISTANT_EVENTS_ENABLED=1`) — otherwise no timer
    // exists. Undefined when off.
    stopEventsPurge = startAssistantEventsPurge(process.env, runtime.db, log);
    // The WhatsApp identity link's two standing chores (x-whatsapp-identity-link; PR #841 follow-ups), started wherever there is a database and
    // NOT only where WhatsApp is on: the 60-day purge of who-spoke rows must not wait for a presence write (a relay whose switches are all off
    // writes none), and the trip site's "not a member" is followed here so a linked sender the organizer ruled out there stops being that
    // traveller here. The site is read only for a trip whose `whatsapp_identity_link` switch is on; without a trip site only the purge runs.
    // The new identity record's site half (single-message-identity PR 5): the site's mirror is pushed after an identity write and by this same sweep as
    // repair, and a site-only assignment on the Photo senders page becomes an identity row. Only for a trip whose `single_identity` switch is on; with it
    // off neither runs. Without a trip site there is nothing to push to or to read.
    const identitySiteReader = runtime.tripPhotos ? httpSiteReader({ runtimeOrigin: runtime.tripPhotos.runtimeOrigin, exchangeKey: runtime.tripPhotos.exchangeKey, log }) : null;
    const identityMirrorSite = runtime.tripPhotos ? httpMirrorSite({ runtimeOrigin: runtime.tripPhotos.runtimeOrigin, exchangeKey: runtime.tripPhotos.exchangeKey }) : null;
    if (identityMirrorSite) stopIdentityMirror = configureIdentityMirror(runtime.db, { site: identityMirrorSite, log });
    stopPresenceSweep = startWhatsAppPresenceSweep({
      db: runtime.db,
      ...(runtime.tripPhotos ? { site: httpSenderSite({ runtimeOrigin: runtime.tripPhotos.runtimeOrigin, runtimeExchangeKey: runtime.tripPhotos.exchangeKey, log }) } : {}),
      identity: { siteReader: identitySiteReader, mirror: identityMirrorSite },
      log,
    });
    // The identity backfill's standing chore (single-message-identity PR 4): for each trip whose `single_identity` switch is on, copy what the old
    // identity tables hold into `trip_identities` once as soon as the switch is seen on, and again every hour. A trip whose switch is off is never
    // listed (nothing of the new table is read or written for it, and the trip site is not asked). Best effort: a failure is one fixed-word line.
    stopIdentityBackfill = startIdentityBackfillSweep({
      db: runtime.db,
      siteReader: identitySiteReader,
      log,
    });
    // The owner dashboard's live view (S4): this relay's heartbeat and its WhatsApp bridge's state, for the API to read. OFF unless
    // OWNER_LIVE_ENABLED=1, and said either way. The view's message feed is the assistant events above, so it is also said here when the
    // two do not agree: a view switched on over events that are not recorded is empty, and nothing else would say why.
    if (announceOwnerLive(process.env, log, "relay", { assistant_events: eventsSetting.enabled })) {
      if (!eventsSetting.enabled) {
        log(structuredLog("warn", "owner_live.no_events", { effect: "the live view has no messages to show: ASSISTANT_EVENTS_ENABLED is not 1 in this relay" }));
      }
      stopHealthBeat = startRelayHealthBeat(runtime.db, { whatsappBridge: () => whatsapp?.state.state ?? null }, log, recordings ? { afterBeat: () => recordings.flushDocumentStore() } : {});
    }
    // Keeps a super admin's `/model` override actually in force. Without this,
    // `/model` writes the override to the database and the switchable runner
    // never reads it back — the command reports success and changes nothing.
    if (modelRunner) {
      const credentialHooks = modelEnv.hooks(modelRunner, (env) => modelRunnerFromEnv(env));
      // The strategy rides the same tick as the overrides, after them: loaded and applied when the switch is on, and in every case the
      // relay's own word on whether limits are enforced is written (the owner's pages read it).
      const strategyStep = strategyTick({
        db: runtime.db, enabled: strategyOn, ledgerOn: usageLedger !== undefined, ...(limits ? { gate: limits } : {}),
        apply: (strategy) => modelRunner.applyStrategy(strategy),
        // A codex entry of a profile or of a limit's chain is probed like any other before it can serve.
        verify: (chains) => verifyCodexOverrides(chains, log),
        log,
      });
      stopOverrides = startTaskOverrideRefresh(runtime.db, modelRunner, log, undefined, undefined, {
        before: credentialHooks.before,
        after: async () => { try { await credentialHooks.after(); } finally { await strategyStep(); } },
      });
    }
  }

  log(structuredLog("info", "relay.ready", {
    port: runtime.port,
    host: runtime.host,
    polling: Boolean(runtime.db),
    whatsapp: Boolean(whatsapp),
    web_chat: Boolean(webOutbound),
    // Says out loud which routing regime this process is in. "Exact" is the
    // destination state; a named multiplex gateway is the transition.
    routing: runtime.multiplexGatewayId ? "fallback" : "exact",
  }));

  // One orderly shutdown, entered once whoever asks: a signal (exit 0), or the document store's self-restart (#753, its own exit code).
  let stopStoreSelfHeal: (() => void) | undefined;
  let shuttingDown = false;
  const shutdown = (code: number, why: Record<string, unknown>): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    // If the loops drain and nothing calls exit, the process still ends with the code that was asked for.
    process.exitCode = code;
    log(structuredLog("info", "relay.shutting_down", why));
    stopStoreSelfHeal?.();
    stopPolling?.();
    stopWhatsApp?.();
    stopWebChat?.();
    runtime.tripApp?.stop();
    stopSweeping?.();
    stopOverrides?.();
    stopEventsPurge?.();
    stopPresenceSweep?.();
    stopIdentityBackfill?.();
    stopIdentityMirror?.();
    stopHealthBeat?.();
    // A signal's shutdown is bounded by the container runtime's stop timeout; one the relay starts itself is not. If a close stalls the
    // relay would sit with every loop stopped and no exit, which is worse than the state the self-restart cures, so there is a deadline.
    setTimeout(() => process.exit(code === 0 ? 1 : code), SHUTDOWN_DEADLINE_MS + (code === 0 ? 0 : SELF_RESTART_DRAIN_MS)).unref();
    // Nothing new is taken from here on (the loops above are stopped); a self-restart waits for what is still open, within the deadline.
    const drained = code === 0
      ? Promise.resolve()
      : (async () => {
          const until = Date.now() + SELF_RESTART_DRAIN_MS;
          while (activity.busy() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 200));
        })();
    // One last bounded write of what is queued; a failure only drops events.
    void drained
      .then(() => assistantEvents?.stop() ?? Promise.resolve())
      .catch(() => {})
      .then(() => connector.close())
      .then(() => runtime.db?.end())
      .then(() => process.exit(code))
      // A failed close keeps the code the shutdown was asked for, so a self-restart is still told apart from a crash.
      .catch(() => process.exit(code === 0 ? 1 : code));
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => shutdown(0, { signal }));
  }

  // A store that was not ready at start and mounts later is picked up by one restart, not by hand (#753, store-self-heal.ts).
  // Armed only when the start check failed and the deployment requires a store; a ready store gets no timer.
  const selfHeal = await startStoreSelfHeal({
    readiness: storeReadiness,
    // The same check the self-heal runs by default, with its result noted for the owner's page on the way past (it changes nothing).
    ...(recordings ? { check: async () => { const readiness = await checkDocumentStore(process.env); recordings.noteDocumentStore(readiness); return readiness; } } : {}),
    activity,
    log,
    exit: (code) => shutdown(code, { reason: "document_store_self_restart", exit_code: code }),
  });
  stopStoreSelfHeal = selfHeal?.stop;
}

main().catch((error) => {
  log(structuredLog("error", "relay.start_failed", {
    safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
  }));
  process.exit(1);
});
