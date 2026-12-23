#!/usr/bin/env node
/**
 * Companion control MCP — the one narrow way a trip's companion reaches the
 * control plane.
 *
 * A companion's only other connection is `trip-mcp`, which speaks to its trip
 * SITE. Some facts about a trip live in the control plane instead, and the one
 * that bit on 2026-09-13 is the assistant's own name: the router decides which
 * group messages reach a companion by matching `trips.assistant_names`, so a
 * companion that agrees to a new name in conversation — and even saves it to
 * memory — still never hears it. This server gives the companion the write that
 * makes a rename real. Deliberately nothing else: every tool added here is a new
 * way for an AI runtime to change the control plane.
 *
 * AUTHENTICATION — NO NEW SECRET. Every companion is already enrolled with the
 * relay: its profile holds the relay's gateway key (the shared secret, or the
 * key derived for its id when `relay.gateway_key_mode` says so) and its gateway id, and
 * the relay proves identity with a signed `id:expiry:signature` token checked by
 * `verifyUpgradeToken`. The companion's token here is that exact format (minted
 * by the installer with no expiry), verified by that exact function. So the
 * trust boundary is the relay's own — whoever can connect to the relay as a
 * gateway can already act as that gateway — and this adds none.
 *
 * SCOPE — FROM THE TOKEN, NEVER FROM AN ARGUMENT. The verified gateway id IS the
 * Hermes profile (connector.ts: "a gateway's authenticated id IS the Hermes
 * profile it serves"), and the trip is the one that profile's open chat bindings
 * point at. No tool takes a trip id, so no argument can reach another family's
 * trip. A profile bound to no trip, or to more than one, is refused.
 */
import { randomBytes } from "node:crypto";
import express, { type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { z } from "zod";
import { getAssistantNames, parseAssistantNames, setAssistantNames } from "./assistant-names.js";
import { loadArchitectureProfile } from "./config.js";
import { createDatabasePool } from "./database.js";
import { checkMapRequest, renderMap, sharedMapDeps, type MapDeps } from "./map-snapshot.js";
import { structuredLog } from "./redaction.js";
import { gatewayKeyMasterProblem, verifyUpgradeToken, type GatewayKeyMode } from "./relay/protocol.js";
import { resolveSecretRef } from "./secrets.js";

const log = (line: string) => process.stderr.write(`${line}\n`);

/** The gateway id a request proves, or null. Bearer only — never a query string. */
export function gatewayFromAuthorization(
  header: unknown,
  secrets: readonly string[],
  mode: GatewayKeyMode = "shared",
  derivationMasters: readonly string[] = [],
): string | null {
  const value = typeof header === "string" ? header : "";
  const token = value.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() : "";
  if (!token || (secrets.length === 0 && derivationMasters.length === 0)) return null;
  return verifyUpgradeToken(token, secrets, undefined, mode, derivationMasters);
}

export type CompanionTrip =
  | { ok: true; tripId: string }
  | { ok: false; reason: "NO_TRIP" | "AMBIGUOUS_TRIP" };

/** The one trip a companion profile serves, through its open chat bindings. */
export async function tripForCompanion(db: pg.Pool, profile: string): Promise<CompanionTrip> {
  const { rows } = await db.query<{ trip_id: string }>(
    `SELECT DISTINCT trip_id
       FROM control_plane.telegram_chat_bindings
      WHERE hermes_profile = $1 AND closed_at IS NULL`,
    [profile],
  );
  if (rows.length === 0) return { ok: false, reason: "NO_TRIP" };
  if (rows.length > 1) return { ok: false, reason: "AMBIGUOUS_TRIP" };
  return { ok: true, tripId: rows[0]!.trip_id };
}

export type RenameResult =
  | { ok: true; names: string[] }
  | { ok: false; reason: "NO_TRIP" | "AMBIGUOUS_TRIP" | "EMPTY" | "TOO_MANY" | "TOO_LONG" | "INVALID" };

/** Renames the assistant of the trip this profile serves — and only that trip. */
export async function renameFromCompanion(
  db: pg.Pool,
  profile: string,
  names: readonly string[],
): Promise<RenameResult> {
  const trip = await tripForCompanion(db, profile);
  if (!trip.ok) return trip;
  const parsed = parseAssistantNames(names);
  if (!parsed.ok) return parsed;
  const now = await setAssistantNames(db, trip.tripId, parsed.names);
  if (!now) return { ok: false, reason: "NO_TRIP" };
  log(structuredLog("info", "companion_mcp.renamed", { profile, names: now.length }));
  return { ok: true, names: now };
}

/* ------------------------------------------------- companion bug reports --- */

export type BugReportInput = {
  kind: "user-reported" | "companion-observed";
  summary: string;
  detail?: string;
  quote?: string;
  surface?: string;
};

export type BugReportResult =
  | { ok: true; id: string; duplicateOf?: string }
  | { ok: false; reason: "NO_TRIP" | "AMBIGUOUS_TRIP" | "SUMMARY" | "RATE_LIMITED" };

/** A companion may file this many reports per trip per hour, and no more. */
export const BUG_REPORT_LIMIT_PER_HOUR = 5;

/**
 * Records a companion's bug report against the one trip its identity resolves
 * to. The companion never names the trip — see this file's header.
 *
 * Two floods are possible and both are handled here rather than left to the
 * monitor, because the monitor costs a model call to notice them:
 *
 *  - the SAME report again (a companion re-reading its own memory each turn)
 *    returns the existing row rather than inserting a near-identical one;
 *  - DIFFERENT reports in a loop hit a per-trip hourly ceiling, which refuses
 *    with a reason the companion can relay to the family instead of retrying.
 */
export async function reportBugFromCompanion(
  db: pg.Pool,
  profile: string,
  input: BugReportInput,
): Promise<BugReportResult> {
  const trip = await tripForCompanion(db, profile);
  if (!trip.ok) return trip;

  const summary = input.summary.trim().replace(/\s+/g, " ");
  if (summary.length < 10 || summary.length > 300) return { ok: false, reason: "SUMMARY" };

  // Same words, same trip, still recent: hand back what is already filed.
  const existing = await db.query<{ id: string }>(
    `SELECT id FROM control_plane.companion_bug_reports
      WHERE trip_id = $1 AND summary = $2 AND reported_at > now() - interval '24 hours'
      ORDER BY reported_at DESC LIMIT 1`,
    [trip.tripId, summary],
  );
  if (existing.rowCount) {
    return { ok: true, id: existing.rows[0]!.id, duplicateOf: existing.rows[0]!.id };
  }

  const recent = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM control_plane.companion_bug_reports
      WHERE trip_id = $1 AND reported_at > now() - interval '1 hour'`,
    [trip.tripId],
  );
  if ((recent.rows[0]?.count ?? 0) >= BUG_REPORT_LIMIT_PER_HOUR) {
    return { ok: false, reason: "RATE_LIMITED" };
  }

  const id = `cbr_${randomBytes(16).toString("hex")}`;
  await db.query(
    `INSERT INTO control_plane.companion_bug_reports
       (id, trip_id, hermes_profile, kind, summary, detail, quote, surface)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      trip.tripId,
      profile,
      input.kind,
      summary,
      input.detail?.trim().slice(0, 4000) || null,
      input.quote?.trim().slice(0, 2000) || null,
      input.surface?.trim().slice(0, 40) || null,
    ],
  );
  // Never the summary, the detail or the quote: all three are free text a
  // traveller may have written, and logs are not the place for it.
  log(structuredLog("info", "companion_mcp.bug_reported", { profile, kind: input.kind, id }));
  return { ok: true, id };
}

/* --------------------------------------------- what the relay can tell a companion --- */

export type PhotoSavesResult =
  | { ok: true; minutes: number; saved: number; refused: number; lost: number; by_place: Array<{ platform: string; kind: "group" | "private"; saved: number; refused: number; lost: number }>; latest: string | null }
  | { ok: false; reason: "NO_TRIP" | "AMBIGUOUS_TRIP" };

/** How the photos posted in this trip's chats ended in the last `minutes` (counts only), from the relay's own history. */
export async function photoSavesForCompanion(db: pg.Pool, profile: string, minutes = 60): Promise<PhotoSavesResult> {
  const trip = await tripForCompanion(db, profile);
  if (!trip.ok) return trip;
  const window = Math.max(1, Math.min(1440, Math.trunc(minutes) || 60));
  const { rows } = await db.query<{ platform: string; group_chat: boolean; outcome: string; n: number; latest: Date }>(
    `SELECT platform, group_chat, outcome, count(*)::int AS n, max(recorded_at) AS latest
       FROM control_plane.photo_save_log
      WHERE trip_id = $1 AND recorded_at > now() - ($2::int * interval '1 minute')
      GROUP BY platform, group_chat, outcome`,
    [trip.tripId, window],
  );
  const places = new Map<string, { platform: string; kind: "group" | "private"; saved: number; refused: number; lost: number }>();
  const totals = { saved: 0, refused: 0, lost: 0 };
  let latest: Date | null = null;
  for (const row of rows) {
    const key = `${row.platform}:${row.group_chat}`;
    const place = places.get(key) ?? { platform: row.platform, kind: row.group_chat ? ("group" as const) : ("private" as const), saved: 0, refused: 0, lost: 0 };
    if (row.outcome === "saved" || row.outcome === "refused" || row.outcome === "lost") {
      place[row.outcome] += row.n;
      totals[row.outcome] += row.n;
    }
    places.set(key, place);
    if (!latest || row.latest > latest) latest = row.latest;
  }
  return { ok: true, minutes: window, ...totals, by_place: [...places.values()], latest: latest ? latest.toISOString() : null };
}

export type LinkedChatsResult =
  | { ok: true; whatsapp_groups: number; whatsapp_private: number; telegram_groups: number; telegram_private: number; reachability: string; reachability_checked_at: string | null }
  | { ok: false; reason: "NO_TRIP" | "AMBIGUOUS_TRIP" };

/** Which kinds of chats are linked to this trip (counts only: no title, id or member) and whether the trip answers. */
export async function linkedChatsForCompanion(db: pg.Pool, profile: string): Promise<LinkedChatsResult> {
  const trip = await tripForCompanion(db, profile);
  if (!trip.ok) return trip;
  const chats = await db.query<{ platform: string; chat_id: string }>(
    "SELECT platform, chat_id FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND closed_at IS NULL",
    [trip.tripId],
  );
  const counts = { whatsapp_groups: 0, whatsapp_private: 0, telegram_groups: 0, telegram_private: 0 };
  for (const chat of chats.rows) {
    if (chat.platform === "whatsapp") counts[chat.chat_id.endsWith("@g") ? "whatsapp_groups" : "whatsapp_private"] += 1;
    else counts[chat.chat_id.startsWith("-") ? "telegram_groups" : "telegram_private"] += 1;
  }
  const row = (await db.query<{ reachability: string; reachability_checked_at: Date | null }>(
    "SELECT reachability, reachability_checked_at FROM control_plane.trips WHERE id = $1",
    [trip.tripId],
  )).rows[0];
  return { ok: true, ...counts, reachability: row?.reachability ?? "unknown", reachability_checked_at: row?.reachability_checked_at ? row.reachability_checked_at.toISOString() : null };
}

/* ------------------------------------------------------------- map pictures --- */

/** A companion may have this many maps made per trip per hour, and no more. */
export const MAP_LIMIT_PER_HOUR = 10;
/** A stored picture is kept this long; older ones are removed as the next is stored. */
export const MAP_KEEP_DAYS = 14;

/** Trips that have a render running in this process: one at a time each. */
const mapsInFlight = new Set<string>();

export type MapInput = { places: readonly string[]; mode?: "walk" | "drive"; origin_lat?: number; origin_lng?: number };

export type RenderMapResult =
  | {
      ok: true;
      mapId: string;
      token: string;
      order: Array<{ n: number; name: string; km: number; approximate?: true }>;
      missing: string[];
      links: { route: string; first: string; waze: string };
      note: string;
    }
  | { ok: false; error: string };

/**
 * Makes a map picture of the places a companion names, for the one trip its identity resolves to, and stores it.
 *
 * The order of work is the point. The trip first; then every refusal that costs nothing (the count, the place text, the
 * origin pair and ranges, the hourly limit); only then the outbound requests. The row is written last, so a render that
 * failed leaves no row and spends none of the hour's allowance. The asker's position is used for the picture and is not stored.
 */
export async function renderMapForCompanion(
  db: pg.Pool,
  profile: string,
  input: MapInput,
  deps: MapDeps = sharedMapDeps(),
): Promise<RenderMapResult> {
  const trip = await tripForCompanion(db, profile);
  if (!trip.ok) return { ok: false, error: trip.reason };
  if ((input.origin_lat === undefined) !== (input.origin_lng === undefined)) return { ok: false, error: "ORIGIN_INCOMPLETE" };
  const origin = input.origin_lat !== undefined && input.origin_lng !== undefined ? { lat: input.origin_lat, lng: input.origin_lng } : undefined;
  const request = { places: input.places, origin, mode: input.mode ?? ("walk" as const) };
  const checked = checkMapRequest(request);
  if (!checked.ok) return { ok: false, error: checked.error };

  // One render per trip at a time: a trip cannot hold the shared geocoding line with several at once.
  if (mapsInFlight.has(trip.tripId)) return { ok: false, error: "BUSY" };
  mapsInFlight.add(trip.tripId);
  try {
  // The attempt is recorded BEFORE anything goes out, under a per-trip lock, so the hourly limit counts every attempt (a render that
  // finds nothing still cost requests) and two calls at once cannot both pass the count.
  const id = `map_${randomBytes(12).toString("hex")}`;
  try {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`map:${trip.tripId}`]);
      await client.query("DELETE FROM control_plane.map_snapshots WHERE created_at < now() - ($1::int * interval '1 day')", [MAP_KEEP_DAYS]);
      const recent = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM control_plane.map_snapshots WHERE trip_id = $1 AND created_at > now() - interval '1 hour'",
        [trip.tripId],
      );
      if ((recent.rows[0]?.count ?? 0) >= MAP_LIMIT_PER_HOUR) {
        await client.query("ROLLBACK");
        return { ok: false, error: "RATE_LIMITED" };
      }
      await client.query(
        "INSERT INTO control_plane.map_snapshots (id, trip_id, status, expires_at) VALUES ($1, $2, 'pending', now() + ($3::int * interval '1 day'))",
        [id, trip.tripId, MAP_KEEP_DAYS],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch {
    return { ok: false, error: "STORE_FAILED" };
  }

  const result = await renderMap(request, deps);
  if (!result.ok) {
    await db.query("UPDATE control_plane.map_snapshots SET status = 'failed' WHERE id = $1", [id]).catch(() => undefined);
    return { ok: false, error: result.error };
  }
  try {
    // The places behind the pins ride with the picture (#879): what the trip chat's card lists. Never the asker's position or a distance.
    // They are the one part that may be refused by the database (an old schema before the column, a string it cannot hold): the picture
    // is stored without them rather than lost, and one fixed word says so.
    try {
      await db.query("UPDATE control_plane.map_snapshots SET png = $2, places = $4::jsonb, status = 'ok' WHERE id = $1 AND trip_id = $3", [id, result.png, trip.tripId, JSON.stringify(result.places)]);
    } catch {
      log(structuredLog("warn", "companion_mcp.map_places_not_stored", { profile }));
      await db.query("UPDATE control_plane.map_snapshots SET png = $2, status = 'ok' WHERE id = $1 AND trip_id = $3", [id, result.png, trip.tripId]);
    }
  } catch {
    return { ok: false, error: "STORE_FAILED" };
  }
  // Counts and the id only: the place names are what a traveller asked about, the position is theirs.
  log(structuredLog("info", "companion_mcp.map_rendered", { profile, stops: result.order.length, missing: result.missing.length, bytes: result.png.length, tilesFailed: result.tilesFailed }));
  return {
    ok: true,
    mapId: id,
    token: `[[map:${id}]]`,
    order: result.order,
    missing: result.missing,
    links: { route: result.links.googleRoute, first: result.links.googleFirst, waze: result.links.waze },
    note:
      "straight lines, approximate" +
      (result.order.some((o) => o.approximate) ? "; a pin marked approximate is only the area of that place (the place itself was not found): say so" : "") +
      (result.tilesFailed > 0 ? "; part of the map background could not be loaded" : ""),
  };
  } finally {
    mapsInFlight.delete(trip.tripId);
  }
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

export function buildCompanionMcpServer(db: pg.Pool, profile: string): McpServer {
  const mcp = new McpServer({ name: "trip-control", version: "1.0.0" });

  mcp.tool(
    "get_photo_saves",
    "Ask the relay what became of the photos posted in your trip's chats. Call this whenever anyone asks whether photos were " +
      "uploaded, saved or added to the trip album. The relay saves group photos to the album itself and does not pass them to you (only a photo a member replies to comes with " +
      "that reply), so you do not see them: this is how you know. It returns counts only (saved, refused, lost) for the last `minutes` (default 60), by " +
      "platform and group or private chat. Say what it says; do not say you did not receive the photos.",
    { minutes: z.number().int().min(1).max(1440).optional().describe("How far back, in minutes. Default 60.") },
    async ({ minutes }) => ok(await photoSavesForCompanion(db, profile, minutes)),
  );

  mcp.tool(
    "get_linked_chats",
    "Ask which chats are linked to your trip right now, as counts (WhatsApp and Telegram groups and private chats) and whether the " +
      "trip answers. Use it when someone asks whether you are connected to a group, or why a group is not reaching you.",
    {},
    async () => ok(await linkedChatsForCompanion(db, profile)),
  );

  mcp.tool(
    "get_assistant_names",
    "The names you currently answer to in the family group. In a group, a message reaches you only when " +
      "it uses one of these names, replies to one of your messages, or tags the bot.",
    {},
    async () => {
      const trip = await tripForCompanion(db, profile);
      if (!trip.ok) return ok(trip);
      return ok({ ok: true, names: await getAssistantNames(db, trip.tripId) });
    },
  );

  mcp.tool(
    "set_assistant_names",
    "Change what you are called. Call this whenever anyone in the family asks you to take a new name — " +
      "agreeing in the chat is not enough, because group messages reach you only by names registered here. " +
      "Replaces the current names. Give both languages when the group writes in two, e.g. [\"סולו\", \"Solo\"].",
    {
      names: z.array(z.string()).min(1).max(3)
        .describe("The new name, or up to three spellings of it. Each 2–40 characters, no @ or markup."),
    },
    async ({ names }) => ok(await renameFromCompanion(db, profile, names)),
  );

  mcp.tool(
    "report_bug",
    "Report something broken in the product to the people who maintain it. Use this when the family hits a " +
      "real defect — the site shows the wrong thing, a document came back unread, a booking renders blank — " +
      "not for a question, a preference, or anything you can fix yourself. You are not filing a ticket: a " +
      "monitoring agent reads these, decides which are real, and escalates. Report once and say you have " +
      "passed it on; do not promise a fix or a timeline.",
    {
      kind: z.enum(["user-reported", "companion-observed"])
        .describe("'user-reported' if a person said it — put their exact words in `quote`. 'companion-observed' if you noticed it yourself and nobody complained."),
      summary: z.string().min(10).max(300)
        .describe("One line stating what is broken. English, even when the group speaks another language — the people who read this work in English."),
      detail: z.string().max(4000).optional()
        .describe("What you saw, where, and what it stops the family doing."),
      quote: z.string().max(2000).optional()
        .describe("For kind='user-reported': the person's exact words, in their own language. Never paraphrase into this field, and never write your own words here."),
      surface: z.string().max(40).optional()
        .describe("Where it showed up: site, companion, booking, plan, document, other."),
    },
    async (input) => ok(await reportBugFromCompanion(db, profile, input)),
  );

  // Off unless MAP_SNAPSHOT_TOOL=1 in the companion-control service. The web chat draws the picture (relay/web/outbound.ts); Telegram and
  // WhatsApp drop the token (relay/connector.ts) until slice 3 carries the picture there.
  if (process.env.MAP_SNAPSHOT_TOOL === "1") mcp.tool(
    "render_map",
    "Make a small map picture of places for the people in the chat: pins numbered in the order to visit them, a dashed route " +
      "line, and links that open the same route in a navigation app. Use it when someone asks to see where things are or how to get " +
      "between them (up to 8 places). Name each place so it can be found: when the trip's data (the plan, a booking, a stop) gives " +
      "the place's coordinates, pass them as \"lat, lng\" (for example \"9.7568959, 99.9664853\"), which is exact and looks nothing " +
      "up; pass the pair alone, never together with a name (a name with coordinates in it is not looked up and is not found); otherwise the place's name, then its area, then its city (\"Fisherman's Restaurant, Baan Tai, Koh Phangan\"). If the full " +
      "name is not found the area is tried, and that pin is marked `approximate: true` in `order`: say that pin is an approximate " +
      "location, only the area. Pass `origin_lat` " +
      "and `origin_lng` ONLY when the person asking has shared their position in this conversation, never a guess and never a " +
      "position from earlier or from someone else: the map then starts from them and shows a blue dot. Coordinates in `places` are " +
      "only ever a PLACE's, from the trip's data, never a person's position. Put the returned `token` " +
      "on its own line in your reply, once. In the trip's web chat it becomes the picture, posted under your words; in Telegram and " +
      "WhatsApp it is removed for now, so never rely on the picture: always give the numbered order and the links in words too, and " +
      "do not write the token any other way or tell people to look for it. The route is straight lines " +
      "between the places, not roads, so say it is approximate. `missing` lists places that could not be found: tell them which, " +
      "and ask where it is (the area or the city, or its coordinates if you have them). `mode` (walk or drive) only changes the navigation links. A refusal is final for that call: say " +
      "so, and do not retry in a loop.",
    {
      places: z.array(z.string().min(2).max(90)).min(1).max(8)
        .describe("1 to 8 places, each 2-90 characters, no markup: a place's coordinates as \"lat, lng\", or its name with its area and city. Only these words are looked up."),
      mode: z.enum(["walk", "drive"]).default("walk").describe("How they will get around. Default walk."),
      origin_lat: z.number().min(-90).max(90).optional().describe("The asker's shared latitude. With origin_lng, or neither."),
      origin_lng: z.number().min(-180).max(180).optional().describe("The asker's shared longitude. With origin_lat, or neither."),
    },
    async (input) => ok(await renderMapForCompanion(db, profile, input)),
  );

  return mcp;
}

async function main(): Promise<void> {
  const profilePath = process.env.CONTROL_PLANE_ARCHITECTURE_PROFILE;
  const port = Number(process.env.COMPANION_MCP_PORT || "4313");
  if (!profilePath) {
    log(structuredLog("error", "companion_mcp.not_configured", { hint: "CONTROL_PLANE_ARCHITECTURE_PROFILE is unset" }));
    process.exit(1);
  }
  const architecture = await loadArchitectureProfile(profilePath);
  if (!architecture.relay) {
    log(structuredLog("error", "companion_mcp.not_configured", { hint: "the architecture profile has no relay block" }));
    process.exit(1);
  }
  const [connectionString, secretValues, masterValues] = await Promise.all([
    resolveSecretRef(architecture.database.connection_secret_ref),
    Promise.all(architecture.relay.gateway_secret_refs.map((ref) => resolveSecretRef(ref))),
    Promise.all((architecture.relay.gateway_key_master_refs ?? []).map((ref) => resolveSecretRef(ref))),
  ]);
  const secrets = secretValues.map((s) => s.trim()).filter(Boolean);
  const masters = masterValues.map((s) => s.trim()).filter(Boolean);
  if (secrets.length === 0) {
    // Serving with no secret would accept no token and look healthy doing it.
    log(structuredLog("error", "companion_mcp.empty_gateway_secrets", {}));
    process.exit(1);
  }
  // The same `relay.gateway_key_mode` the relay connector reads: one setting,
  // two checkers, so the companion's token is judged by the scheme the relay
  // judges the gateway's own.
  const keyMode = architecture.relay.gateway_key_mode;
  // The derivation master must be one no gateway profile has held: refuse a
  // master that equals a shared secret, as the relay does. Fields named, never values.
  const masterProblem = gatewayKeyMasterProblem(keyMode, secrets, masters);
  if (masterProblem) {
    log(structuredLog("error", "companion_mcp.gateway_key_master_invalid", { problem: masterProblem }));
    process.exit(1);
  }
  log(structuredLog("info", "companion_mcp.gateway_key_mode", { mode: keyMode }));
  const db = createDatabasePool(connectionString);

  const sessions = new Map<string, { transport: SSEServerTransport; server: McpServer }>();
  const dispose = async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    try { await session.server.close(); } catch { /* best-effort */ }
  };

  const app = express();
  app.get("/sse", async (req: Request, res: Response) => {
    const profile = gatewayFromAuthorization(req.headers.authorization, secrets, keyMode, masters);
    if (!profile) { res.status(401).json({ error: "unauthorized" }); return; }
    const transport = new SSEServerTransport("/messages", res);
    const server = buildCompanionMcpServer(db, profile);
    sessions.set(transport.sessionId, { transport, server });
    transport.onclose = () => { dispose(transport.sessionId).catch(() => {}); };
    req.on("close", () => { dispose(transport.sessionId).catch(() => {}); });
    await server.connect(transport);
  });
  // The session id is the capability for the message channel, as in
  // interview-mcp.ts: it exists only for a /sse that authenticated.
  app.post("/messages", express.json(), async (req: Request, res: Response) => {
    const session = sessions.get(String(req.query.sessionId || ""));
    if (!session) { res.status(404).json({ error: "session_not_found" }); return; }
    await session.transport.handlePostMessage(req, res, req.body);
  });
  app.listen(port, "127.0.0.1", () => {
    log(structuredLog("info", "companion_mcp.listening", { port }));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
