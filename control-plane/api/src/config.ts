import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { z } from "zod";
import { GATEWAY_KEY_MODES } from "./relay/protocol.js";
import { structuredLog } from "./redaction.js";

const secretReference = z.string().regex(
  // vault:// carries a #field selector because a KV secret holds several
  // pairs — without it the reference would not say which one it means, and
  // "the only field" is not a property the schema can enforce.
  /^(?:env:\/\/[A-Z][A-Z0-9_]*|file:\/\/[A-Za-z0-9_./-]+|vault:\/\/[A-Za-z0-9_./-]+#[A-Za-z0-9_.-]+)$/,
  "must be an opaque env://, file://, or vault://<path>#<field> secret reference",
).refine(
  // The character class above allows dots, so file://../../etc/passwd would
  // otherwise satisfy it.
  (value) => !value.slice(value.indexOf("://") + 3).split("/").includes(".."),
  "secret reference must not traverse parent directories",
);

const privateHost = z.enum(["127.0.0.1", "::1"]);

/** `new URL(x).origin`; an origin the URL parser calls opaque ("null") is not a usable origin. */
function originOf(value: string, ctx: z.RefinementCtx): string {
  const origin = new URL(value).origin;
  if (origin === "null") {
    ctx.addIssue({ code: "custom", message: "must be an http(s) origin" });
    return z.NEVER;
  }
  return origin;
}

/**
 * One entry of `web.runtime_upstream_allowed_hosts`: an exact hostname, an IPv4 address, or an IPv4 CIDR
 * block (`10.0.0.0/16`). IPv6 is not supported: an IPv6 entry is refused at load rather than ignored, and
 * a CIDR prefix shorter than /8 is refused because it would allow most of the address space. Lower-cased.
 */
const upstreamAllowedHost = z.string().trim().min(1).max(253).transform((value) => value.toLowerCase()).superRefine((value, ctx) => {
  const cidr = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(value);
  const address = cidr?.[1] ?? value;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) {
    if (!address.split(".").every((octet) => Number(octet) <= 255 && String(Number(octet)) === octet)) ctx.addIssue({ code: "custom", message: `${value} is not a dotted-quad IPv4 address` });
    else if (cidr && (Number(cidr[2]) < 8 || Number(cidr[2]) > 32)) ctx.addIssue({ code: "custom", message: `${value}: the CIDR prefix must be between /8 and /32` });
    return;
  }
  if (value.includes(":") || value.includes("/")) {
    ctx.addIssue({ code: "custom", message: `${value}: only exact hostnames, IPv4 addresses and IPv4 CIDR blocks are supported` });
    return;
  }
  // An IPv4 lookalike (octal or hex octets, fewer than four parts, one big number) is how a URL parser
  // reads a host whose last label is numeric. Loaded as a hostname it would match nothing, so refuse it
  // here and say what to write instead.
  const labels = value.split(".");
  const numericLabel = /^(?:\d+|0x[0-9a-f]*)$/;
  if (numericLabel.test(labels[labels.length - 1] ?? "") || labels.every((label) => numericLabel.test(label))) {
    ctx.addIssue({
      code: "custom",
      message: `${value} looks like an IPv4 address but is not a canonical dotted quad; write it as four decimal octets without leading zeros, for example 192.0.2.10`,
    });
    return;
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value)) ctx.addIssue({ code: "custom", message: `${value} is not a hostname` });
});

export const GOOGLE_CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.apps\.googleusercontent\.com$/;

/** A key the profile used to carry, now refused with the instruction instead of a bare "unrecognized key". */
function removedGoogleField(name: string) {
  return z.unknown().superRefine((value, ctx) => {
    if (value === undefined) return;
    ctx.addIssue({
      code: "custom",
      message: `web.${name} is no longer supported: Google sign-in now uses Google Identity Services and needs only the public OAuth client ID. `
        + `Remove web.google_client_id_secret_ref and web.google_client_secret_ref, and set web.google_client_id to the client ID `
        + `(a string ending in .apps.googleusercontent.com, not a secret reference).`,
    });
  }).optional();
}

/**
 * The WhatsApp bridge's address: loopback only, and http. The bridge is a sidecar of the relay that holds a logged-in
 * WhatsApp session, so this URL is never a place to send anything off the machine (`telegramApiRoot` is not reused: it
 * accepts https to any host). Normalised to the origin.
 */
export function loopbackBridgeUrl(value: string, ctx: z.RefinementCtx): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    ctx.addIssue({ code: "custom", message: "must be an http URL on a loopback address" });
    return z.NEVER;
  }
  const host = url.hostname === "[::1]" ? "::1" : url.hostname;
  if (url.protocol !== "http:" || !["127.0.0.1", "::1", "localhost"].includes(host) || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    ctx.addIssue({ code: "custom", message: "must be http://127.0.0.1:<port>, http://[::1]:<port> or http://localhost:<port> with no path" });
    return z.NEVER;
  }
  return url.origin;
}

/**
 * WhatsApp through the relay (docs/specs/sprint-9/625-whatsapp-via-relay.md). ABSENT means the feature is not
 * present on this deployment: no WhatsApp loop, no bridge connection, no dashboard section. The portal reads
 * `number` and `code_ttl_seconds` from the same profile; the relay reads the rest.
 */
export const whatsappBlockSchema = z.object({
  /** The bridge sidecar, loopback only. How a containerised relay shares loopback with it is the deployment's concern. */
  bridge_url: z.string().transform(loopbackBridgeUrl),
  bridge_secret_ref: secretReference,
  /** The key of the opaque sender id. Its own secret; rotating it orphans every WhatsApp private binding. */
  sender_id_secret_ref: secretReference,
  /** The deployment's WhatsApp number, digits only, country code first: what the dashboard's wa.me links open. Never in this repository. */
  number: z.string().regex(/^[0-9]{6,15}$/, "must be digits only, country code first, no plus sign or spaces"),
  code_ttl_seconds: z.number().int().min(60).max(86400).default(900),
  code_attempts_per_hour: z.number().int().min(1).max(100).default(5),
}).strict();

/**
 * A PRESENT `relay.whatsapp` BLOCK THE SCHEMA REFUSES DISABLES WHATSAPP ONLY (owner's decision 2026-11-24; boundary
 * review of #655, F1). Refusing it with the rest of the profile stopped the relay, and every trip's Telegram companion
 * with it, for a typo in a feature that may not even be switched on. So the block is checked on its own first: if it
 * fails, it is set aside and replaced by `whatsapp_invalid` — the first failing field and a fixed rule wording, never a
 * value — which the relay logs once as `relay.whatsapp_disabled` and the portal treats as absent. A `whatsapp_invalid`
 * the profile itself carries is renamed so the strict schema refuses it.
 */
function setAsideInvalidWhatsapp(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const relay: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if ("whatsapp_invalid" in relay) {
    relay["whatsapp_invalid (not a profile key)"] = relay.whatsapp_invalid;
    delete relay.whatsapp_invalid;
  }
  if (relay.whatsapp === undefined) return relay;
  const parsed = whatsappBlockSchema.safeParse(relay.whatsapp);
  if (parsed.success) return relay;
  const issue = parsed.error.issues[0];
  const path = (issue?.path ?? []).filter((part) => typeof part === "string" || typeof part === "number");
  const field = ["relay", "whatsapp", ...path.map(String)].join(".");
  const reason = issue?.code === "unrecognized_keys" ? "has a key the schema does not know"
    : issue?.code === "invalid_type" ? "is missing or of the wrong type"
    : issue?.code === "too_small" || issue?.code === "too_big" ? "is out of range"
    : "is invalid";
  delete relay.whatsapp;
  relay.whatsapp_invalid = { field, reason };
  return relay;
}

/**
 * The trip site's live group chat through the relay (docs/specs/sprint-9/x-web-group-chat.md, S6). ABSENT means this
 * deployment has no web chat: the relay starts no loop for it and a web room's outbound is refused PLATFORM_UNAVAILABLE.
 * The relay reaches each trip's site through the runtime gateway with the control-plane exchange key, so the origin and the
 * key come from the profile's `web` block (as the photo gateway's do); the one value this block adds is the key of the room's
 * chat id and of the members' opaque sender ids. Its own secret: rotating it orphans every room binding.
 */
export const webChatBlockSchema = z.object({
  /** At least 32 bytes once resolved (`WEB_ROOM_MIN_KEY_BYTES`); the relay checks that, never this schema. */
  room_id_secret_ref: secretReference,
}).strict();

/**
 * A PRESENT `relay.web_chat` BLOCK THE SCHEMA REFUSES DISABLES WEB CHAT ONLY, as `relay.whatsapp` does (`setAsideInvalidWhatsapp`):
 * a typo in a feature that may not be switched on anywhere must not stop the relay and every trip's Telegram companion with it.
 * The block is set aside and replaced by `web_chat_invalid` (the first failing field and a fixed rule wording, never a value),
 * which the relay logs once. A `web_chat_invalid` the profile itself carries is renamed so the strict schema refuses it.
 */
function setAsideInvalidWebChat(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const relay: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if ("web_chat_invalid" in relay) {
    relay["web_chat_invalid (not a profile key)"] = relay.web_chat_invalid;
    delete relay.web_chat_invalid;
  }
  if (relay.web_chat === undefined) return relay;
  const parsed = webChatBlockSchema.safeParse(relay.web_chat);
  if (parsed.success) return relay;
  const issue = parsed.error.issues[0];
  const path = (issue?.path ?? []).filter((part) => typeof part === "string" || typeof part === "number");
  const field = ["relay", "web_chat", ...path.map(String)].join(".");
  const reason = issue?.code === "unrecognized_keys" ? "has a key the schema does not know"
    : issue?.code === "invalid_type" ? "is missing or of the wrong type"
    : "is invalid";
  delete relay.web_chat;
  relay.web_chat_invalid = { field, reason };
  return relay;
}

/** Both optional relay blocks that disable only their own feature when invalid, set aside in turn. */
const setAsideInvalidRelayBlocks = (raw: unknown): unknown => setAsideInvalidWebChat(setAsideInvalidWhatsapp(raw));

/**
 * One entry of `photo_library.allowed_private_hosts`: a hostname, an IPv4 address or an IPv6 address (no brackets),
 * compared exactly with the host of the address a user typed. No CIDR blocks and no wildcards: the list opens a
 * private network to user-typed addresses, so it names hosts one by one.
 */
const photoLibraryAllowedHost = z.string().trim().min(1).max(253).transform((value) => value.toLowerCase()).refine(
  (value) => isIP(value) !== 0 || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value),
  "must be a hostname or an IP address, with no scheme, port, path or wildcard",
);

/**
 * The address Google sends the browser back to after "Connect Google Photos" (#699 S3a). Fixed here, never taken from a request. https,
 * or http on a loopback name for a developer's own machine; no credentials, query or fragment (Google matches it exactly).
 */
const googlePhotosRedirectUri = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  } catch { return false; }
}, "must be an https address (http only for localhost) with no credentials, query or fragment");

/** The `photo_library` block, checked on its own first (`setAsideInvalidPhotoLibrary`) and then again in the profile. */
const photoLibraryBlockSchema = z.object({
  credential_key_secret_ref: secretReference.optional(),
  allowed_private_hosts: z.array(photoLibraryAllowedHost).max(64).optional(),
  /**
   * Google Photos (S3a), all optional and all three needed together: without every one, Google is dark (the routes answer 503
   * `google_photos_not_configured`). References and ids only (hard rule 6). The client id is public; the secret is a reference.
   */
  google_photos_client_id: z.string().max(256).regex(GOOGLE_CLIENT_ID_PATTERN, "must be an OAuth client ID ending in .apps.googleusercontent.com").optional(),
  google_photos_client_secret_ref: secretReference.optional(),
  google_photos_redirect_uri: googlePhotosRedirectUri.optional(),
}).strict();

/**
 * A PRESENT `photo_library` BLOCK THE SCHEMA REFUSES TURNS THE PHOTO LIBRARY OFF, NOT THE CONTROL PLANE (Dror, #699
 * regression plan decision 5, 2026-11-27; the same shape as `setAsideInvalidWhatsapp`). A typo in an optional feature's
 * block must not stop the API, and every trip with it. So the block is checked on its own: if it fails it is dropped WHOLE
 * (never partly kept, so nothing an invalid allow-list names is ever opened) and replaced by `photo_library_invalid`, the
 * first failing field and a fixed rule wording, never a value. `photoLibraryPortalSettings` then answers absent (the routes
 * answer 503 `photo_library_not_configured`) and logs that one line. A `photo_library_invalid` the profile itself carries
 * is renamed so the strict schema refuses it.
 */
function setAsideInvalidPhotoLibrary(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const profile: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if ("photo_library_invalid" in profile) {
    profile["photo_library_invalid (not a profile key)"] = profile.photo_library_invalid;
    delete profile.photo_library_invalid;
  }
  if (!("photo_library" in profile) || profile.photo_library === undefined) return profile;
  const parsed = photoLibraryBlockSchema.safeParse(profile.photo_library);
  if (parsed.success) return profile;
  const issue = parsed.error.issues[0];
  const path = (issue?.path ?? []).filter((part) => typeof part === "string" || typeof part === "number");
  const field = ["photo_library", ...path.map(String)].join(".");
  const reason = issue?.code === "unrecognized_keys" ? "has a key the schema does not know"
    : issue?.code === "invalid_type" ? "is missing or of the wrong type"
    : issue?.code === "too_small" || issue?.code === "too_big" ? "is out of range"
    : "is invalid";
  delete profile.photo_library;
  profile.photo_library_invalid = { field, reason };
  return profile;
}

/**
 * The `owner` block: the owner dashboard's address (docs/specs/sprint-10/x-owner-dashboard.md, slice S1). ABSENT means the owner
 * surface does not exist on this control plane: no `/v1/owner/*` route is registered, so every one answers 404 like any unknown path.
 *
 * `origin` is the ONE value that decides three things: which `Host` the owner routes answer on, which `Origin` a sign-in or a
 * state-changing request may carry, and whether the session cookie is `Secure` (https). It is an origin and not a bare host so those
 * cannot drift apart. It names a place, never this deployment's own (hard rule 6): the deployment's profile supplies it.
 *
 * The block is only honoured when `public_api.trust_proxy` is set too (`ownerPortalSettings`): the sign-in limit is per client address.
 */
const ownerBlockSchema = z.object({
  origin: z.string().max(300).superRefine((value, ctx) => {
    let url: URL;
    try { url = new URL(value); } catch { ctx.addIssue({ code: "custom", message: "must be an origin" }); return; }
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ctx.addIssue({ code: "custom", message: "must be https (http only for localhost)" });
    if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) ctx.addIssue({ code: "custom", message: "must be an origin with no path, credentials, query or fragment" });
  }).transform((value) => new URL(value).origin),
  /** How long an owner sign-in lasts before it must be done again. Short on purpose: 15 minutes to 12 hours, default 2 hours. */
  session_ttl_seconds: z.number().int().min(900).max(43200).optional(),
  /**
   * Announcements to users (slice S6). `unsubscribe_secret_ref` is the key that signs the unsubscribe link in every announcement email (no
   * key, no email channel: a bulk mail without its unsubscribe link is never sent). `test_email` and `test_telegram_chat_id` are the OWNER'S
   * OWN destinations for a test send: the request never names where a test goes. The chat id must be a private chat (digits only), so a test
   * can never be pointed at a group.
   */
  announcements: z.object({
    unsubscribe_secret_ref: secretReference.optional(),
    /** 32 random bytes, written base64 (the photo-library credential key's format): the key organizers' email addresses are sealed under. Unset: none is stored. */
    address_key_secret_ref: secretReference.optional(),
    test_email: z.string().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "must be an email address").optional(),
    test_telegram_chat_id: z.string().regex(/^\d{1,20}$/, "must be a private chat id (digits only)").optional(),
  }).strict().optional(),
}).strict();

/**
 * A PRESENT `owner` BLOCK THE SCHEMA REFUSES TURNS THE OWNER SURFACE OFF, NOT THE CONTROL PLANE (the shape of
 * `setAsideInvalidPhotoLibrary`). The block is dropped whole and replaced by `owner_invalid`: the first failing field and a fixed rule
 * wording, never a value. `ownerPortalSettings` then answers absent and logs `owner.disabled` once. An `owner_invalid` the profile
 * itself carries is renamed so the strict schema refuses it.
 *
 * WHAT THIS DOES NOT PROTECT: an OLDER release refuses a profile with an `owner` key at all (the top level is strict). Before a rollback
 * to a release without the owner dashboard, remove the `owner` block (docs/control-plane-vm-deployment.md, "Owner dashboard").
 */
function setAsideInvalidOwner(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const profile: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if ("owner_invalid" in profile) {
    profile["owner_invalid (not a profile key)"] = profile.owner_invalid;
    delete profile.owner_invalid;
  }
  if (!("owner" in profile) || profile.owner === undefined) return profile;
  const parsed = ownerBlockSchema.safeParse(profile.owner);
  if (parsed.success) return profile;
  const issue = parsed.error.issues[0];
  const path = (issue?.path ?? []).filter((part) => typeof part === "string" || typeof part === "number");
  const field = ["owner", ...path.map(String)].join(".");
  const reason = issue?.code === "unrecognized_keys" ? "has a key the schema does not know"
    : issue?.code === "invalid_type" ? "is missing or of the wrong type"
    : issue?.code === "too_small" || issue?.code === "too_big" ? "is out of range"
    : "is invalid";
  delete profile.owner;
  profile.owner_invalid = { field, reason };
  return profile;
}

export const architectureProfileSchema = z.preprocess((raw) => setAsideInvalidPhotoLibrary(setAsideInvalidOwner(raw)), z.object({
  version: z.literal(1),
  environment: z.enum(["test", "development", "production"]),
  public_api: z.object({
    bind_host: z.string().min(1),
    port: z.number().int().min(1024).max(65535),
    /**
     * Which proxies in front of this API may speak for the client's address.
     * OFF (absent) is the default and means `request.ip` is the socket peer —
     * correct for a direct deployment, and for one behind a proxy it means every
     * client shares the proxy's address, so the per-IP sign-in limits
     * (/v1/auth/email-password, /v1/auth/password, /v1/auth/telegram-mini-app)
     * become one global budget. Set it to the proxy's address(es) or CIDR(s) —
     * or a hop count when the chain is fixed — and Fastify takes the client's
     * address from `X-Forwarded-For` ONLY for requests arriving from them. A
     * wrong list is worse than none: it lets a caller pick their own address.
     */
    trust_proxy: z.union([
      z.number().int().min(1).max(8),
      z.array(z.string().min(1).max(64)).min(1).max(16),
    ]).optional(),
  }).strict(),
  worker: z.object({
    queue: z.literal("postgres"),
    health_bind_host: privateHost,
    health_port: z.number().int().min(1024).max(65535),
  }).strict(),
  database: z.object({
    connection_secret_ref: secretReference,
  }).strict(),
  adapters: z.object({
    compute: z.string().min(1),
    ingress: z.string().min(1),
    agent_runtime: z.string().min(1),
    messaging: z.string().min(1),
    secrets: z.string().min(1),
  }).strict(),
  test_resources: z.discriminatedUnion("enabled", [
    z.object({
      enabled: z.literal(true),
      label_key: z.literal("kinerary.test_run_id"),
      allowed_name_prefix: z.string().regex(/^kinerary-test-[a-z0-9-]+$/),
    }).strict(),
    z.object({ enabled: z.literal(false) }).strict(),
  ]),
  signup: z.object({
    telegram_bot_token_secret_ref: secretReference,
    /** SHA256 digest of the super-admin's Telegram numeric ID — not the raw ID. */
    super_admin_subject_digest: z.string().regex(
      /^sha256:[a-f0-9]{64}$/,
      "must be sha256:hex of the super-admin Telegram numeric ID",
    ),
    /**
     * The super-admin's raw Telegram numeric ID, used only as the outbound
     * sendMessage chat_id — the digest above cannot be reversed to find where
     * to deliver the DM. Independent of super_admin_subject_digest: this
     * value is never used to authenticate an inbound sender, only to address
     * an outbound one. Required when adapters.messaging is "telegram".
     */
    super_admin_chat_id_secret_ref: secretReference.optional(),
    /**
     * Optional. Where the `operator_*` NOTICES go (provisioning approved / complete /
     * failed): a Telegram group or channel containing the bot, so monitoring
     * does not land in the super-admin's own chat with the bot. Unset: notices go
     * to the super-admin chat, as before. The approval DM with its buttons is NOT
     * affected and stays on `super_admin_chat_id_secret_ref`. The relay also
     * reads this value and stays silent in that chat. Use the group's `-100…` id:
     * Telegram changes a group's id when it is upgraded to a supergroup.
     */
    operator_notices_chat_id_secret_ref: secretReference.optional(),
    action_secret_ref: secretReference,
    action_ttl_seconds: z.number().int().min(60).max(86400).default(3600),
    signup_rate_limit_cooldown_seconds: z.number().int().min(0).max(86400).default(3600),
    /**
     * Grant the trip at signup rather than waiting for the super-admin's
     * approve tap. This is the front-door admission gate, so it defaults to
     * FALSE and a profile that omits it keeps the operator in the loop.
     * Intended for a local stack whose API binds to 127.0.0.1; on anything
     * reachable it means whoever can POST /v1/signup gets a trip.
     */
    auto_approve: z.boolean().default(false),
    /** Seconds until an issued enrollment link expires. Default 24 hours. */
    enrollment_ttl_seconds: z.number().int().min(60).max(604800).default(86400),
    // Registered with Telegram via setWebhook's secret_token param. The
    // callback route verifies this header instead of trusting a client-
    // supplied sender identity — see identity.ts's verifyTelegramWebhookSecret.
    webhook_secret_ref: secretReference,
  }).strict().optional(),
  web: z.object({
    // Normalised to the WHATWG origin (scheme://host[:port], lower case, default port dropped, no
    // trailing slash or path): the browser's Origin header is always in that form, so a profile written
    // "https://Portal.example/" must still equal it, or every mutation would be refused as a foreign origin.
    public_origin: z.string().url().transform(originOf),
    runtime_origin: z.string().url().transform(originOf),
    /**
     * The OAuth client ID for "Sign in with Google" (Google Identity Services), a plain string. It is PUBLIC:
     * the page needs it to draw Google's button, so it is served by GET /v1/auth/capabilities and is not a
     * secret reference. The sign-in is the ID-token flow (POST /v1/auth/google verifies Google's signed token
     * against this audience), so there is no client secret anywhere. ABSENT means Google sign-in is off.
     * Create the client as type "Web application" with the portal origin under "Authorized JavaScript origins"
     * (docs/control-plane-vm-deployment.md).
     */
    google_client_id: z.string().max(256).regex(GOOGLE_CLIENT_ID_PATTERN, "must be an OAuth client ID ending in .apps.googleusercontent.com").optional(),
    // The two fields the server-side OIDC redirect flow used. They are REFUSED rather than ignored: a profile
    // that still names them would otherwise boot with Google sign-in silently off (unset is a downgrade, not
    // an error), or fail with a bare "unrecognized key" that does not say what to do.
    google_client_id_secret_ref: removedGoogleField("google_client_id_secret_ref"),
    google_client_secret_ref: removedGoogleField("google_client_secret_ref"),
    runtime_exchange_key_secret_ref: secretReference,
    runtime_upstream_host_suffixes: z.array(z.string().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/)).min(1),
    /**
     * Where the host-mode route lookup (`GET /internal/runtime-routes/by-host/:host`) may send the gateway:
     * exact hostnames, IPv4 addresses and IPv4 CIDR blocks (IPv6 is not supported), matched against the
     * registered upstream's host. ABSENT or empty allows nothing, so that endpoint answers 503
     * RUNTIME_ROUTE_INVALID for every host until an operator names the addresses trips live at. Separate from
     * `runtime_upstream_host_suffixes`, which the per-trip-id endpoint keeps using unchanged.
     */
    runtime_upstream_allowed_hosts: z.array(upstreamAllowedHost).max(256).optional(),
    telegram_bot_username: z.string().regex(/^[A-Za-z0-9_]{5,32}$/),
    /**
     * The token of the bot whose Mini App signs people in. OPTIONAL, and absent
     * means the feature is OFF (logged at boot, and `capabilities` says so) — it
     * never falls back to some other configured bot token. At boot `getMe` on
     * this token must name `telegram_bot_username`, or the feature stays off:
     * a token for a different bot would otherwise verify that bot's launches.
     */
    telegram_bot_token_secret_ref: secretReference.optional(),
    /** How old a Mini App launch's `auth_date` may be. Telegram's own guidance is minutes, not hours. */
    telegram_init_data_max_age_seconds: z.number().int().min(60).max(3600).default(300),
    // There is deliberately no provisioning-admin allowlist here. Provisioning
    // is approved by the trip's own organizer; the operator is notified, not
    // asked. See docs/landing-page-plan.md.
    session_ttl_seconds: z.number().int().min(3600).max(2592000).default(604800),
    /**
     * Email for the portal's own sign-up and password reset (verification and
     * reset links). All three ABSENT means "email is not configured": the
     * sign-up and forgot-password routes answer 503 SIGN_UP_UNAVAILABLE, the
     * page says sign-up is not open yet, and nothing is ever "sent" into the
     * void. `resend` posts to Resend's HTTP API with the key behind
     * `email_api_key_secret_ref`; `log` sends nothing and is for tests and a
     * development stack (refused in production, where it would swallow every
     * link). The address, domain and key belong in the deployment's profile,
     * never in this repository.
     */
    email_provider: z.enum(["resend", "log"]).optional(),
    email_api_key_secret_ref: secretReference.optional(),
    email_from: z.string().email().max(254).optional(),
    /**
     * The organizer dashboard's new account-level pages (docs/specs/sprint-9/x-dashboard-user-pages.md, D9): My trips now, the
     * account and trip-preference pages in later slices. OFF by default, and an absent key is off: `GET /v1/me` carries it as
     * `ui.dashboardV2` and the web app renders today's page unless it is exactly true. The per-trip pages have their own trip
     * switch, `dashboard_v2` (shared/feature-switches.js).
     */
    dashboard_v2: z.boolean().default(false),
  }).strict().refine((web) => web.email_provider !== undefined || (web.email_api_key_secret_ref === undefined && web.email_from === undefined), {
    message: "email_api_key_secret_ref and email_from need email_provider",
    path: ["email_provider"],
  }).refine((web) => web.email_provider !== "resend" || (web.email_api_key_secret_ref !== undefined && web.email_from !== undefined), {
    message: "email_provider \"resend\" needs both email_api_key_secret_ref and email_from",
    path: ["email_provider"],
  }).optional(),
  /**
   * A photo library per user (#699, docs/specs/sprint-9/699-user-photo-library.md). The whole block is OPTIONAL, and so
   * is each field: without `credential_key_secret_ref` every `/v1/photo-connections` route answers 503
   * `photo_library_not_configured` and stores nothing (there is no key to seal a credential with, and no fallback).
   * A block that is PRESENT BUT INVALID does not refuse the profile: it is set aside whole (`setAsideInvalidPhotoLibrary`),
   * the feature is off exactly as if it were absent, and one boot line (`photo_library.disabled`) names the field and rule.
   *
   * `credential_key_secret_ref` names 32 random bytes, written base64 (photo-credentials.ts); it is resolved on each use.
   * `allowed_private_hosts` names the hosts, exactly as a user types them in a library address, that may resolve to a
   * private or loopback address (a deployment whose Immich is on its own network). Absent or empty, only public
   * addresses are reachable. The metadata address is never reachable, listed or not (photo-library-guard.ts).
   *
   * Google Photos (S3a) adds `google_photos_client_id`, `google_photos_client_secret_ref` and `google_photos_redirect_uri`, all optional
   * and needed together; with all three absent Google is dark (503 `google_photos_not_configured`), with only some set it is dark and
   * `photoLibraryPortalSettings` says which are missing. They sit inside this block, so a typo in one sets the WHOLE block aside
   * (Immich too), the existing rule for an invalid `photo_library`.
   */
  photo_library: photoLibraryBlockSchema.optional(),
  /** NOT A PROFILE KEY: the loader's note that a `photo_library` block was present and set aside. A profile that spells it is refused. */
  photo_library_invalid: z.object({ field: z.string(), reason: z.string() }).strict().optional(),
  /** The owner dashboard's address (see `ownerBlockSchema`). Absent: no owner route exists. */
  owner: ownerBlockSchema.optional(),
  /** NOT A PROFILE KEY: the loader's note that an `owner` block was present and set aside. A profile that spells it is refused. */
  owner_invalid: z.object({ field: z.string(), reason: z.string() }).strict().optional(),
  /**
   * The Trip Bot relay connector — the WebSocket server Hermes's gateway dials
   * OUT to, plus the shared bot token the connector polls.
   *
   * Runs as its own process (relay/server.ts), so this block is optional: an
   * API-only deployment simply omits it. Its absence is what keeps the bot
   * dark, which is a supported state, not a broken one.
   */
  relay: z.preprocess(setAsideInvalidRelayBlocks, z.object({
    /**
     * Private hosts only, and not merely by convention. The gateway
     * authenticates with an HMAC upgrade token and the connector holds the bot
     * token; binding this to a public interface would expose the socket that
     * sends as the trip bot to anything that can reach the port.
     */
    bind_host: privateHost,
    port: z.number().int().min(1024).max(65535),
    /**
     * Accepted upgrade-token signing secrets, newest first. A LIST because
     * rotation has to be able to overlap: the gateway may still be presenting
     * a token signed with the previous secret when this side restarts, and a
     * single-valued field would drop those connections rather than carry them
     * through the change.
     */
    gateway_secret_refs: z.array(secretReference).min(1),
    /**
     * The DERIVATION masters (#597 K1; `deriveGatewayKey`), newest first: a
     * rotation list like `gateway_secret_refs`, but a different secret that no
     * gateway profile has ever held. `gateway_secret_refs` means "the
     * shared-mode secrets" and nothing else; per-gateway keys are derived from
     * these. Required when `gateway_key_mode` is `both` or `derived` (config
     * load fails without it), and the relay and the companion control MCP
     * refuse to start when one of these resolves to the same value as a
     * `gateway_secret_refs` secret.
     */
    gateway_key_master_refs: z.array(secretReference).min(1).optional(),
    /**
     * Which key a gateway holds (#597 K1; `deriveGatewayKey`).
     * `shared`: a gateway signs its token with a `gateway_secret_refs` secret
     * itself, so a credential held for one gateway id is valid for every id.
     * `derived`: a gateway holds `derive(gateway_key_master_refs[0], its id)`;
     * `gateway_secret_refs` is not consulted, so a token signed with the shared
     * secret is refused. `both`: either, for the changeover.
     *
     * One setting, read by both checkers: the relay connector (WebSocket
     * upgrade and media plane) and the companion control MCP. A value that is
     * not one of the three fails config load: an unknown mode quietly meaning
     * "accept" is the failure to avoid. Absent is `shared`, today's behaviour,
     * so shipping this switches nothing on.
     */
    gateway_key_mode: z.enum(GATEWAY_KEY_MODES).default("shared"),
    /**
     * The shared trip bot's token, kept as its own ref because signup and trip
     * are distinct ROLES — not because they are guaranteed to be distinct bots.
     *
     * On this deployment they are in fact the SAME bot, and an earlier version
     * of this comment asserted the opposite. That mattered: Telegram hands each
     * update to exactly one getUpdates caller, so two loops on one token steal
     * from each other at random rather than sharing the work. The relay poller
     * therefore subsumes the approval poller when the two refs resolve to the
     * same token — detected by comparing the resolved values, since that is a
     * fact the process can observe rather than a flag someone can set wrong.
     */
    telegram_bot_token_secret_ref: secretReference,
    /**
     * The Hermes profile that serves written interview answers.
     *
     * One shared profile, not one per trip: an inbound chat with no live
     * binding is routed to the interviewer by design, so the same profile
     * fronts every newcomer.
     *
     * OPTIONAL, and its absence is a working state rather than a broken one.
     * With no profile configured the router keeps answering a written mid-
     * interview message itself, which means saying plainly that it cannot
     * record one. Forwarding only begins once there is somewhere to forward
     * to.
     */
    interviewer_profile: z.string().min(1).optional(),
    /**
     * The authenticated id of the ONE gateway still serving many profiles from
     * a single process, if there is one.
     *
     * Turns are addressed to the gateway whose id matches the trip's Hermes
     * profile (`docs/per-trip-gateway-architecture.md`). A multiplexing gateway
     * serves every profile under one id, so nothing it serves would ever match
     * and it would go silent the moment routing became exact. Declaring it here
     * says "send this gateway anything no trip's own gateway claims".
     *
     * TRANSITIONAL, and meant to be deleted. It is unset once every active trip
     * has its own gateway process; at that point routing is exact with no code
     * change, and an unreachable trip is reported rather than absorbed.
     */
    multiplex_gateway_id: z.string().min(1).optional(),
    /**
     * WhatsApp through the relay (docs/specs/sprint-9/625-whatsapp-via-relay.md). ABSENT means the feature is not
     * present on this deployment: no WhatsApp loop, no bridge connection, no dashboard section. The portal reads
     * `number` and `code_ttl_seconds` from the same profile; the relay reads the rest.
     */
    whatsapp: whatsappBlockSchema.optional(),
    /**
     * NOT A PROFILE KEY: the loader's own note that a `whatsapp` block was present and refused (see
     * `setAsideInvalidWhatsapp`). A profile that spells it is refused like any unknown key.
     */
    whatsapp_invalid: z.object({ field: z.string(), reason: z.string() }).strict().optional(),
    /**
     * The trip site's live group chat through the relay (docs/specs/sprint-9/x-web-group-chat.md, S6). ABSENT means no web chat on
     * this deployment. Its origin and exchange key are the profile's `web` block's; this adds the room-id key only.
     */
    web_chat: webChatBlockSchema.optional(),
    /**
     * Which message services may receive what the SYSTEM starts (docs/specs/sprint-9/x-system-send-channels.md): a scheduled message, a plan-change
     * or flight line, a notification. A map from service (`telegram`, `web`, `whatsapp`) to a boolean; CLOSED and fail-safe: a service not named is
     * off, a value that is not exactly `true` is off. Absent: Telegram and the web chat on, WhatsApp off (the owner's decision, 2026-12-09). Values
     * are not typed here on purpose: a malformed entry is OFF for that service, never a refusal of the whole profile (systemSendPolicy).
     */
    system_sends: z.record(z.string(), z.unknown()).optional(),
    private_chat_reroute: z.unknown().optional(),
    /** How long after a person wrote in a chat a message to it is an ANSWER, not system-started (seconds; default 900). */
    reply_window_seconds: z.number().int().min(60).max(86400).optional(),
    /** NOT A PROFILE KEY: the loader's note that a `web_chat` block was present and refused (`setAsideInvalidWebChat`). */
    web_chat_invalid: z.object({ field: z.string(), reason: z.string() }).strict().optional(),
  }).strict()).optional(),
}).strict().superRefine((profile, ctx) => {
  if (profile.relay) {
    // All three services default into the same 431x range, and a collision
    // surfaces as EADDRINUSE at boot on whichever loses the race — or, worse,
    // as one service quietly never starting.
    const taken = new Map<number, string>([
      [profile.public_api.port, "public_api.port"],
      [profile.worker.health_port, "worker.health_port"],
    ]);
    if (profile.relay.gateway_key_mode !== "shared") {
      const masterRefs = profile.relay.gateway_key_master_refs;
      if (!masterRefs || masterRefs.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["relay", "gateway_key_master_refs"],
          message: `relay.gateway_key_master_refs is required when relay.gateway_key_mode is ${profile.relay.gateway_key_mode}: `
            + "per-gateway keys are derived from a secret no gateway profile has held, not from gateway_secret_refs",
        });
      } else if (masterRefs.some((ref) => profile.relay!.gateway_secret_refs.includes(ref))) {
        ctx.addIssue({
          code: "custom",
          path: ["relay", "gateway_key_master_refs"],
          message: "relay.gateway_key_master_refs must not name a reference that is also in relay.gateway_secret_refs",
        });
      }
    }
    const clash = taken.get(profile.relay.port);
    if (clash) {
      ctx.addIssue({
        code: "custom",
        path: ["relay", "port"],
        message: `relay.port must not collide with ${clash}`,
      });
    }
  }
  if (profile.environment === "production" && profile.test_resources.enabled) {
    ctx.addIssue({ code: "custom", path: ["test_resources"], message: "test resource selection must be disabled in production" });
  }
  if (profile.environment === "production" && profile.signup && profile.adapters.messaging === "fake") {
    ctx.addIssue({
      code: "custom",
      path: ["adapters", "messaging"],
      message: "a production profile with signup configured must not select the fake messaging adapter — the super-admin would never receive a real approval notification",
    });
  }
  if (profile.adapters.messaging === "telegram" && profile.signup && !profile.signup.super_admin_chat_id_secret_ref) {
    ctx.addIssue({
      code: "custom",
      path: ["signup", "super_admin_chat_id_secret_ref"],
      message: "the telegram messaging adapter needs super_admin_chat_id_secret_ref to know where to send the approval DM",
    });
  }
  if (profile.web && profile.web.public_origin === profile.web.runtime_origin) {
    ctx.addIssue({ code: "custom", path: ["web", "runtime_origin"], message: "runtime origin must be isolated from the organizer origin" });
  }
  if (profile.environment === "production" && profile.web?.email_provider === "log") {
    ctx.addIssue({
      code: "custom",
      path: ["web", "email_provider"],
      message: "email_provider \"log\" sends nothing; a production profile must use a real provider or leave email unconfigured (sign-up then answers 503)",
    });
  }
  if (profile.environment === "production" && profile.web) {
    for (const [key, value] of [["public_origin", profile.web.public_origin], ["runtime_origin", profile.web.runtime_origin]] as const) {
      if (!value.startsWith("https://")) ctx.addIssue({ code: "custom", path: ["web", key], message: "production web origins must use https" });
    }
  }
}));

export type ArchitectureProfile = z.infer<typeof architectureProfileSchema>;

export function validateArchitectureProfile(raw: unknown): ArchitectureProfile {
  return architectureProfileSchema.parse(raw);
}

export async function loadArchitectureProfile(path: string): Promise<ArchitectureProfile> {
  const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
  return validateArchitectureProfile(raw);
}

export function validateBeforeProvider<T>(raw: unknown, providerFactory: () => T): T {
  validateArchitectureProfile(raw);
  return providerFactory();
}

/**
 * What the portal needs of the profile's `relay.whatsapp` block: the deployment's number and the code lifetime. ABSENT when
 * the profile has no such block (the deployment has no WhatsApp number): the portal then answers 404 on every WhatsApp
 * route and shows no section. server.ts passes this as `PortalDependencies.whatsapp`.
 */
export function whatsappPortalSettings(profile: ArchitectureProfile): { number: string; codeTtlSeconds: number } | undefined {
  const block = profile.relay?.whatsapp;
  return block ? { number: block.number, codeTtlSeconds: block.code_ttl_seconds } : undefined;
}

/**
 * What the portal needs of the profile's `photo_library` block (#699). ABSENT when the block or its key reference is
 * missing, or when the block was set aside as invalid: every photo-connection route then answers 503
 * `photo_library_not_configured`. server.ts calls this once at boot and passes it as `PortalDependencies.photoLibrary`;
 * for a set-aside block it writes the one `photo_library.disabled` line (field and rule, never a value) to `log`.
 */
export function photoLibraryPortalSettings(
  profile: ArchitectureProfile,
  log: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); },
): { credentialKeySecretRef: string; allowedPrivateHosts: readonly string[]; google?: { clientId: string; clientSecretRef: string; redirectUri: string } } | undefined {
  if (profile.photo_library_invalid) {
    log(structuredLog("error", "photo_library.disabled", {
      field: profile.photo_library_invalid.field,
      reason: profile.photo_library_invalid.reason,
      effect: "photo libraries are off on this control plane: every /v1/photo-connections route answers 503 photo_library_not_configured",
    }));
    return undefined;
  }
  const block = profile.photo_library;
  if (!block?.credential_key_secret_ref) return undefined;
  // Google Photos: all three or none. Some but not all is a typo that would otherwise leave Google quietly dark: say which are missing.
  const googleFields = {
    google_photos_client_id: block.google_photos_client_id,
    google_photos_client_secret_ref: block.google_photos_client_secret_ref,
    google_photos_redirect_uri: block.google_photos_redirect_uri,
  };
  const present = Object.values(googleFields).filter((value) => value !== undefined).length;
  if (present > 0 && present < 3) {
    log(structuredLog("error", "photo_library.google_incomplete", {
      missing: Object.entries(googleFields).filter(([, value]) => value === undefined).map(([name]) => name),
      effect: "Google Photos is off on this control plane: its routes answer 503 google_photos_not_configured until all three photo_library.google_photos_* values are set",
    }));
  }
  const google = block.google_photos_client_id && block.google_photos_client_secret_ref && block.google_photos_redirect_uri
    ? { clientId: block.google_photos_client_id, clientSecretRef: block.google_photos_client_secret_ref, redirectUri: block.google_photos_redirect_uri }
    : undefined;
  return { credentialKeySecretRef: block.credential_key_secret_ref, allowedPrivateHosts: block.allowed_private_hosts ?? [], ...(google ? { google } : {}) };
}

/**
 * `owner` from the profile, for the owner routes (owner-routes.ts). Undefined when the block is absent OR was set aside as invalid; the
 * invalid case says so once, with the field and the rule and never a value, because an owner who typed the block and finds no dashboard
 * has no other place to learn why.
 */
export function ownerPortalSettings(
  profile: ArchitectureProfile,
  log: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); },
): { origin: string; host: string; secureCookies: boolean; sessionTtlSeconds: number; announcements?: { unsubscribeSecretRef?: string; addressKeySecretRef?: string; testEmail?: string; testTelegramChatId?: string } } | undefined {
  if (profile.owner_invalid) {
    log(structuredLog("error", "owner.disabled", {
      field: profile.owner_invalid.field,
      reason: profile.owner_invalid.reason,
      effect: "the owner dashboard is off on this control plane: every /v1/owner route answers 404",
    }));
    return undefined;
  }
  if (!profile.owner) return undefined;
  // The same origin as the organizer portal would put the owner surface on the organizer host, which is exactly what this block is
  // for keeping apart: refused the way an invalid block is (off, one line, no value).
  if (profile.web?.public_origin === profile.owner.origin) {
    log(structuredLog("error", "owner.disabled", {
      field: "owner.origin",
      reason: "is the same origin as web.public_origin: the owner dashboard needs a host of its own",
      effect: "the owner dashboard is off on this control plane: every /v1/owner route answers 404",
    }));
    return undefined;
  }
  // The sign-in routes keep a budget per client address (`request.ip`). Behind the portal's nginx that is the proxy's address unless
  // `public_api.trust_proxy` names it, and then every caller, including an anonymous guesser, shares ONE budget: twenty requests a minute
  // from anyone keep the owner out. Refused the same way: off, one line, loud.
  if (profile.public_api.trust_proxy === undefined) {
    log(structuredLog("error", "owner.disabled", {
      field: "public_api.trust_proxy",
      reason: "is not set: the owner sign-in limit is per client address, and without it every caller behind the proxy shares one budget; set it to the proxy's address or CIDR (or a hop count)",
      effect: "the owner dashboard is off on this control plane: every /v1/owner route answers 404",
    }));
    return undefined;
  }
  const url = new URL(profile.owner.origin);
  const a = profile.owner.announcements;
  return {
    origin: profile.owner.origin, host: url.host, secureCookies: url.protocol === "https:", sessionTtlSeconds: profile.owner.session_ttl_seconds ?? 7200,
    // Only when the block names it, so a profile without one reads exactly as it did before S6.
    ...(a ? { announcements: { ...(a.unsubscribe_secret_ref ? { unsubscribeSecretRef: a.unsubscribe_secret_ref } : {}), ...(a.address_key_secret_ref ? { addressKeySecretRef: a.address_key_secret_ref } : {}), ...(a.test_email ? { testEmail: a.test_email } : {}), ...(a.test_telegram_chat_id ? { testTelegramChatId: a.test_telegram_chat_id } : {}) } } : {}),
  };
}
