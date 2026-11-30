/**
 * Web chat S6 at the REAL relay entrypoint (`src/relay/server.ts`, the file the relay container runs): a web loop that only a test
 * builds would prove nothing. Boots it against a loopback Telegram stand-in and a loopback "runtime gateway" that records what it
 * is asked, and checks, by the lines the relay logs and the requests it makes:
 *
 *   - no `relay.web_chat` block: the relay serves, says web chat is not configured, contacts no site, and a room is PLATFORM_UNAVAILABLE;
 *   - a block that cannot work (a key under 32 bytes, one equal to the exchange key, no `web` block to reach sites through, a block
 *     the schema refuses): web chat ALONE is disabled, with one `relay.web_chat_disabled` line naming the field and never a value;
 *     Telegram is served, no site is contacted, a room is PLATFORM_UNAVAILABLE;
 *   - a valid block: `relay.web_chat` says so. Whether a trip is then polled depends on its `web_chat` switch, and a build whose
 *     registry does not know the switch says so LOUDLY (`relay.web_chat_switch_unregistered`) instead of polling nothing in silence.
 *     When the registry does know it (S1 merged), the switch is turned on for a trip and the relay's request at the site is checked.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { WebSocket } from "ws";
import { findSwitch } from "../../../shared/feature-switches.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { makeUpgradeToken } from "../src/relay/protocol.js";
import { ensureWebRoomBinding } from "../src/web-room.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkTrip, openBinding } from "./support/whatsapp-fixture.js";

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const relayEntrypoint = fileURLToPath(new URL("../src/relay/server.ts", import.meta.url));
const examplePath = fileURLToPath(new URL("../../config/architecture.example.json", import.meta.url));
const GATEWAY_SECRET = "boot-gateway-secret-boot-gateway";
const ROOM_KEY = `boot-room-key-${randomBytes(16).toString("hex")}`;
const EXCHANGE_KEY = `boot-exchange-${randomBytes(16).toString("hex")}`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") { probe.close(() => reject(new Error("no port"))); return; }
      probe.close(() => resolve(address.port));
    });
  });
}

interface Stand { origin: string; requests: Array<{ method: string; url: string; key: unknown }>; methods: string[]; sent: Array<Record<string, unknown>>; close(): Promise<void> }
/** A loopback server that answers anything with a harmless JSON body and records the requests (key included) and Telegram methods. */
async function stand(): Promise<Stand> {
  const requests: Stand["requests"] = [];
  const methods: string[] = [];
  const sent: Array<Record<string, unknown>> = []; // the bodies of Telegram's sendMessage calls (S8: what the family would read)
  const server: Server = createHttpServer((req, res) => {
    const url = req.url ?? "";
    if (url.endsWith("/sendMessage")) {
      let raw = "";
      req.on("data", (chunk) => { raw += String(chunk); });
      req.on("end", () => { try { sent.push(JSON.parse(raw) as Record<string, unknown>); } catch { /* not JSON: not recorded */ } });
    }
    requests.push({ method: req.method ?? "", url, key: req.headers["x-api-key"] });
    const method = url.split("?")[0]!.split("/").at(-1) ?? "";
    methods.push(method);
    const result = method === "getMe" ? { id: 4242, is_bot: true, first_name: "Boot", username: "boot_test_bot" }
      : method === "getUpdates" ? [] : method === "sendMessage" ? { message_id: methods.length, chat: { id: 0 }, date: 0 } : true;
    const reply = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(url.includes("/internal/") ? { messages: [], cursor: 0, has_more: false } : { ok: true, result })); };
    if (method === "getUpdates") setTimeout(reply, 200); else reply();
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  return { origin: `http://127.0.0.1:${port}`, requests, methods, sent, close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

async function profileWith(site: Stand, options: { webChat?: Record<string, unknown> | null; withWebBlock?: boolean }): Promise<Record<string, unknown>> {
  const base = JSON.parse(await readFile(examplePath, "utf8")) as Record<string, unknown>;
  delete base.signup;
  delete base.web;
  return {
    ...base,
    ...(options.withWebBlock === false ? {} : {
      web: {
        public_origin: "http://portal.boot.test", runtime_origin: site.origin,
        runtime_exchange_key_secret_ref: "env://BOOT_EXCHANGE_KEY", runtime_upstream_host_suffixes: ["boot.test"], telegram_bot_username: "boot_test_bot",
      },
    }),
    relay: {
      bind_host: "127.0.0.1", port: await freePort(), gateway_secret_refs: ["env://BOOT_GATEWAY_SECRET"],
      telegram_bot_token_secret_ref: "env://BOOT_TELEGRAM_TOKEN",
      ...(options.webChat ? { web_chat: options.webChat } : {}),
    },
  };
}

interface Booted { stderr: () => string; exited: () => number | null; stop: () => Promise<void> }
async function boot(profile: Record<string, unknown>, telegramRoot: string): Promise<Booted> {
  const directory = await mkdtemp(join(tmpdir(), "kinerary-web-relay-boot-"));
  const profilePath = join(directory, "architecture.json");
  await writeFile(profilePath, JSON.stringify(profile), "utf8");
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", relayEntrypoint], {
    cwd: apiDirectory,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp",
      CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath, CONTROL_PLANE_DATABASE_URL: databaseUrl!,
      BOOT_GATEWAY_SECRET: GATEWAY_SECRET, BOOT_TELEGRAM_TOKEN: "123456:boot-test-token",
      BOOT_ROOM_KEY: ROOM_KEY, BOOT_EXCHANGE_KEY: EXCHANGE_KEY, BOOT_SHORT_KEY: "short-key",
      TELEGRAM_API_ROOT: telegramRoot, RELAY_GATEWAY_WAIT_SECONDS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  child.stdout?.on("data", () => {});
  let exitCode: number | null = null;
  child.on("exit", (code) => { exitCode = code ?? 0; });
  return {
    stderr: () => stderr, exited: () => exitCode,
    async stop() {
      if (exitCode === null) { child.kill("SIGTERM"); await new Promise((resolve) => (exitCode !== null ? resolve(null) : child.once("exit", resolve))); }
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function act(port: number, profile: string, action: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(profile, GATEWAY_SECRET, 300)}` } });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => { for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line)); });
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  ws.send(`${JSON.stringify({ type: "outbound", requestId: "req_boot", action })}\n`);
  await until(() => frames.some((f) => f.type === "outbound_result"), 5000, "outbound_result");
  ws.close();
  return frames.find((f) => f.type === "outbound_result")!.result as Record<string, unknown>;
}

const events = (stderr: string) => stderr.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);

describe("web chat at the real relay entrypoint", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  /** A trip with a Telegram group and a room binding, as a switched-on trip has. */
  async function tripWithRoom(): Promise<{ tripId: string; profile: string; room: string; group: string }> {
    const profile = `gw-boot-${randomBytes(4).toString("hex")}`;
    const tripId = await mkTrip(pool, { profile });
    const room = await ensureWebRoomBinding(pool, tripId, ROOM_KEY);
    assert.ok(room.ok);
    const group = `-100${Math.floor(1e9 + Math.random() * 8e9)}`;
    await openBinding(pool, { tripId, chatId: group, profile });
    return { tripId, profile, room: room.ok ? room.chatId : "", group };
  }

  test("no relay.web_chat block: the relay serves, says web chat is not configured, contacts no site, and a room is PLATFORM_UNAVAILABLE", async () => {
    const site = await stand();
    const { profile, room, group } = await tripWithRoom();
    const prof = await profileWith(site, { webChat: null });
    const relay = await boot(prof, site.origin);
    try {
      await until(() => relay.stderr().includes('"event":"relay.ready"') || relay.exited() !== null, 30_000, "relay.ready");
      assert.equal(relay.exited(), null, relay.stderr());
      await until(() => site.methods.includes("getUpdates"), 10_000, "Telegram polling");
      const port = (prof.relay as { port: number }).port;
      const roomResult = await act(port, profile, { op: "send", chat_id: room, content: "hello" });
      const groupResult = await act(port, profile, { op: "send", chat_id: group, content: "hello" });
      await new Promise((r) => setTimeout(r, 1200));
      const lines = events(relay.stderr());
      console.log(`EVIDENCE web-chat no block: boot=${JSON.stringify(lines.find((l) => l.event === "relay.web_chat"))} ready=${JSON.stringify(lines.find((l) => l.event === "relay.ready"))} room send -> ${JSON.stringify(roomResult)}; site chat requests=${JSON.stringify(site.requests.filter((r) => r.url.includes("/chat/")))}`);
      assert.equal(lines.find((l) => l.event === "relay.web_chat")?.configured, false);
      assert.equal(lines.find((l) => l.event === "relay.ready")?.web_chat, false);
      assert.deepEqual(roomResult, { success: false, error: "PLATFORM_UNAVAILABLE" });
      assert.equal(groupResult.success, true, "Telegram served");
      assert.deepEqual(site.requests.filter((r) => r.url.includes("/internal/")), [], "no site contacted");
      assert.ok(!lines.some((l) => String(l.event).startsWith("relay.web_chat_")), "no web chat line at all");
    } finally { await relay.stop(); await site.close(); }
  });

  const unusable: Array<{ name: string; webChat: Record<string, unknown>; withWebBlock?: boolean; field: RegExp }> = [
    { name: "a room key under 32 bytes", webChat: { room_id_secret_ref: "env://BOOT_SHORT_KEY" }, field: /^relay\.web_chat\.room_id_secret_ref$/ },
    { name: "a room key that does not resolve", webChat: { room_id_secret_ref: "env://BOOT_NOT_SET" }, field: /^relay\.web_chat\.room_id_secret_ref$/ },
    { name: "a room key equal to the exchange key", webChat: { room_id_secret_ref: "env://BOOT_EXCHANGE_KEY" }, field: /^relay\.web_chat\.room_id_secret_ref$/ },
    { name: "no web block to reach sites through", webChat: { room_id_secret_ref: "env://BOOT_ROOM_KEY" }, withWebBlock: false, field: /^web\.runtime_exchange_key_secret_ref$/ },
    { name: "a block the schema refuses (unknown key)", webChat: { room_id_secret_ref: "env://BOOT_ROOM_KEY", key: "boot-literal-value" }, field: /^relay\.web_chat$/ },
    { name: "a block the schema refuses (no ref)", webChat: {}, field: /^relay\.web_chat\.room_id_secret_ref$/ },
  ];
  for (const bad of unusable) {
    test(`${bad.name}: web chat alone is disabled - one line naming the field, Telegram served, no site contacted, the room PLATFORM_UNAVAILABLE`, async () => {
      const site = await stand();
      const { profile, room, group } = await tripWithRoom();
      const prof = await profileWith(site, { webChat: bad.webChat, ...(bad.withWebBlock === false ? { withWebBlock: false } : {}) });
      const relay = await boot(prof, site.origin);
      try {
        await until(() => relay.stderr().includes('"event":"relay.ready"') || relay.exited() !== null, 30_000, "relay.ready");
        assert.equal(relay.exited(), null, `the relay must not exit:\n${relay.stderr()}`);
        await until(() => site.methods.includes("getUpdates"), 10_000, "Telegram polling");
        const port = (prof.relay as { port: number }).port;
        const roomResult = await act(port, profile, { op: "send", chat_id: room, content: "hello" });
        const groupResult = await act(port, profile, { op: "send", chat_id: group, content: "hello" });
        await new Promise((r) => setTimeout(r, 800));
        const lines = events(relay.stderr());
        const disabled = lines.filter((l) => l.event === "relay.web_chat_disabled");
        console.log(`EVIDENCE web-chat ${bad.name}: disabled=${JSON.stringify(disabled)} ready=${JSON.stringify(lines.find((l) => l.event === "relay.ready"))} room send -> ${JSON.stringify(roomResult)} group send -> ${JSON.stringify(groupResult)}`);
        assert.equal(disabled.length, 1, "one line");
        assert.match(String(disabled[0]!.field), bad.field);
        assert.equal(typeof disabled[0]!.reason, "string");
        assert.equal(lines.find((l) => l.event === "relay.ready")?.web_chat, false);
        assert.deepEqual(roomResult, { success: false, error: "PLATFORM_UNAVAILABLE" });
        assert.equal(groupResult.success, true, "Telegram served");
        assert.deepEqual(site.requests.filter((r) => r.url.includes("/internal/")), [], "no site contacted");
        for (const secret of [ROOM_KEY, EXCHANGE_KEY, "boot-literal-value", "boot-test-token"]) assert.ok(!relay.stderr().includes(secret), "never a value");
      } finally { await relay.stop(); await site.close(); }
    });
  }

  test("a valid block: web chat is on, and a trip is polled with the exchange key only once its web_chat switch is on (a build that does not know the switch says so loudly)", async () => {
    const site = await stand();
    const { tripId, profile, room } = await tripWithRoom();
    const registered = Boolean(findSwitch("web_chat"));
    if (registered) {
      const set = await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" });
      assert.ok(set.ok, JSON.stringify(set));
    }
    const prof = await profileWith(site, { webChat: { room_id_secret_ref: "env://BOOT_ROOM_KEY" } });
    const relay = await boot(prof, site.origin);
    try {
      await until(() => relay.stderr().includes('"event":"relay.ready"') || relay.exited() !== null, 30_000, "relay.ready");
      assert.equal(relay.exited(), null, relay.stderr());
      const lines = events(relay.stderr());
      console.log(`EVIDENCE web-chat valid block: switch registered=${registered} boot=${JSON.stringify(lines.find((l) => l.event === "relay.web_chat"))} ready=${JSON.stringify(lines.find((l) => l.event === "relay.ready"))}`);
      assert.equal(lines.find((l) => l.event === "relay.web_chat")?.configured, true);
      assert.equal(lines.find((l) => l.event === "relay.ready")?.web_chat, true);
      assert.ok(!relay.stderr().includes(ROOM_KEY) && !relay.stderr().includes(EXCHANGE_KEY), "no secret is logged");
      if (registered) {
        await until(() => site.requests.some((r) => r.url.includes(`/internal/t/${tripId}/chat/pending`)), 15_000, "the relay's poll at the site");
        const polls = site.requests.filter((r) => r.url.includes("/chat/pending"));
        console.log(`EVIDENCE web-chat poll request=${JSON.stringify(polls[0])}`);
        assert.ok(polls.every((r) => r.key === EXCHANGE_KEY), "the exchange key rides the poll");
        assert.match(polls[0]!.url, /^\/internal\/t\/trip_[^/]+\/chat\/pending\?after=0&wait=25$/);
      } else {
        assert.ok(lines.some((l) => l.event === "relay.web_chat_switch_unregistered"), "the missing switch is said, not silent");
        await new Promise((r) => setTimeout(r, 1500));
        assert.deepEqual(site.requests.filter((r) => r.url.includes("/internal/")), [], "and nothing is polled");
      }
      // the room still has a transport: with the switch off (or unknown) an action is refused, never sent to Telegram
      const port = (prof.relay as { port: number }).port;
      if (!registered) {
        const result = await act(port, profile, { op: "send", chat_id: room, content: "hello" });
        assert.deepEqual(result, { success: false, error: "CHAT_NOT_IN_SCOPE" });
        assert.ok(!site.methods.includes("sendMessage"), "never to Telegram");
      }
    } finally { await relay.stop(); await site.close(); }
  });

  // S8 (AC-32), at the real entrypoint: the trip's own site address, read from the trip row the way the group intro reads it, is the
  // host of the links a Telegram message gets in place of the companion's tokens; a trip with none gets the tokens removed and one warning.
  test("S8/AC-32: a Telegram send's tokens become links to the trip's own site address (companion_intro.private_url); with none, they are removed with one warning", async () => {
    const site = await stand();
    const withSite = await tripWithRoom();
    const withoutSite = await tripWithRoom();
    await pool.query("UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1", [withSite.tripId, JSON.stringify({ private_url: "https://colmar.trips.boot.test", language: "en" })]);
    const prof = await profileWith(site, { webChat: { room_id_secret_ref: "env://BOOT_ROOM_KEY" } });
    const relay = await boot(prof, site.origin);
    try {
      await until(() => relay.stderr().includes('"event":"relay.ready"') || relay.exited() !== null, 30_000, "relay.ready");
      assert.equal(relay.exited(), null, relay.stderr());
      const port = (prof.relay as { port: number }).port;
      const text = "Dinner is at 20:30. [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]]";
      assert.equal((await act(port, withSite.profile, { op: "send", chat_id: withSite.group, content: text })).success, true);
      assert.equal((await act(port, withoutSite.profile, { op: "send", chat_id: withoutSite.group, content: text })).success, true);
      await until(() => site.sent.length >= 2, 5000, "both sends");
      const byChat = new Map(site.sent.map((body) => [String(body.chat_id), String(body.text)]));
      console.log(`EVIDENCE S8 telegram: with site -> ${JSON.stringify(byChat.get(withSite.group))}; without -> ${JSON.stringify(byChat.get(withoutSite.group))}`);
      // What reached Telegram is MarkdownV2 (its escapes of reserved characters, e.g. `20:30\.`): read it as Telegram does, without them.
      const linked = byChat.get(withSite.group)!.replace(/\\(.)/g, "$1");
      assert.ok(linked.includes("[Open in the plan](https://colmar.trips.boot.test/#/plan/item/itm_8f2c)"), linked);
      assert.ok(linked.includes("[Navigate](https://colmar.trips.boot.test/#/plan/item/itm_8f2c)"), linked);
      assert.ok(!linked.includes("[[") && !linked.includes("itm_8f2c]]"), "no raw token reaches the chat");
      assert.equal(byChat.get(withoutSite.group)!.replace(/\\(.)/g, "$1"), "Dinner is at 20:30.");
      const warns = events(relay.stderr()).filter((l) => l.event === "relay.chat_tokens_without_site_url");
      assert.equal(warns.length, 1, "said once");
    } finally { await relay.stop(); await site.close(); }
  });
});
