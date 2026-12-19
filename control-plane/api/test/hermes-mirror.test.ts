/**
 * The relay's Hermes-specific assumptions, asserted against ONE fixture
 * captured from a pinned Hermes revision (#380).
 *
 * `test/fixtures/hermes-mirror.json` is written by
 * `scripts/capture-hermes-mirror.py` from Hermes SOURCE (never by running
 * Hermes). Before this file the same knowledge was copied by hand into six
 * places and each copy said "if Hermes changes, change the mirror" - a promise
 * nothing enforced, so a Hermes upgrade could change companion behaviour with
 * every test green. Now a moved revision, or a recapture whose wording or
 * classifier changed, fails HERE and says which assumption broke.
 *
 * This is a tripwire, not an import: the relay's runtime code does not read the
 * fixture. Hermes stays a black box at runtime.
 *
 * One test per acceptance criterion of docs/specs/sprint-8/380-hermes-mirror-fixture.md.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import type { ChatRoute } from "../src/chat-router.js";
import { CHAT_NOT_IN_SCOPE, SCOPE_CHECK_FAILED } from "../src/relay/outbound-scope.js";
import { GATEWAY_TIMEOUT_ERROR, RelayConnector } from "../src/relay/connector.js";
import { detectInternalLeak } from "../src/relay/internal-leak.js";
import {
  CONTRACT_VERSION,
  makeUpgradeToken,
  parseOutboundAction,
  TELEGRAM_DESCRIPTOR,
} from "../src/relay/protocol.js";
import { REQUEST_TIMEOUT_MS, RETRY_AFTER_CAP_SECONDS } from "../src/relay/telegram-api.js";
import type { ChatInfo, SendResult } from "../src/relay/telegram-api.js";
import {
  BASE_REV_FILE,
  CAPTURE_COMMAND,
  hermesIsRetryable,
  hermesIsTimeout,
  hermesMirror as mirror,
  renderTemplate,
  revisionMismatch,
  type HermesMirror,
} from "./support/hermes-mirror.js";

const SECRET = "mirror-test-secret";

// ---------------------------------------------------------------------------------------------------
// AC-5 (#493): which config keys a template may set. A key is accounted for when it is one of:
//   1. in the fixture's `config_keys` (Hermes' DEFAULT_CONFIG);
//   2. under an OPEN MAP, where the keys are the template's own (a model name, a server name);
//   3. provided by a PLUGIN the install enables (core ignores the key, the plugin reads it);
//   4. read by Hermes core from somewhere other than DEFAULT_CONFIG (each entry says where).
// Anything else is a key Hermes would ignore without a word.
// ---------------------------------------------------------------------------------------------------
const OVERLAY_FILE = new URL("../../../profile-templates/familytrip-companion/templates/config.overlay.yaml.tpl", import.meta.url);
const INTERVIEWER_TEMPLATE_FILE = new URL("../../../.agents/skills/trip-intake-interviewer/config.yaml.template", import.meta.url);
const PLUGIN_LIST_FILE = new URL("../../../profile-templates/familytrip-companion/hermes-plugins.txt", import.meta.url);
const NOTICE_STEMS_FILE = new URL("../../../profile-templates/familytrip-companion/hermes-notice-stems.txt", import.meta.url);
const PLUGIN_SOURCES_DIR = new URL("../../../.agents/hermes-plugins/", import.meta.url);

/** `model.*` is Hermes' own model block, but its children are not listed in DEFAULT_CONFIG (the value is a string there). */
const COMPANION_OPEN_MAPS = ["model.", "fallback_providers.", "mcp_servers.", "onboarding.seen."];
const INTERVIEWER_OPEN_MAPS = ["mcp_servers."];
/** Core reads no `session_reset` at this revision; the plugin below reads the block unchanged (`notify` is read by nobody). */
const PLUGIN_PROVIDED_KEYS: Record<string, string> = { "session_reset.": "hermes-session-reset-policy" };
/**
 * Keys core DOES read, but not through DEFAULT_CONFIG, so the fixture cannot show them.
 * `gateway.standalone`: hermes_cli/gateway_multiplex_mode.py `standalone_launcher_decision` reads it off the gateway
 * config (the overlay sets it so each companion is its own gateway; test_companion_profile.py pins the value).
 * It is not drift-checked here, which is a known gap: capture it (#380) before relying on this entry.
 */
const READ_OUTSIDE_DEFAULTS: Record<string, string> = { "gateway.standalone": "hermes_cli/gateway_multiplex_mode.py standalone_launcher_decision" };

/** Every leaf key path a YAML template sets, with its 1-based line. Line-based: the templates are plain block YAML. */
function overlayLeafKeys(file: URL): Map<string, number> {
  const rows: Array<{ line: number; indent: number; path: string }> = [];
  const stack: Array<{ indent: number; key: string }> = [];
  readFileSync(file, "utf8").split("\n").forEach((text, i) => {
    const m = /^( *)([A-Za-z0-9_$.-]+):(.*)$/.exec(text);
    if (!m || text.trimStart().startsWith("#")) return;
    const indent = m[1]!.length;
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    stack.push({ indent, key: m[2]! });
    rows.push({ line: i + 1, indent, path: stack.map((s) => s.key).join(".") });
  });
  const leaves = new Map<string, number>();
  rows.forEach((row, i) => {
    const next = rows[i + 1];
    if (!(next && next.indent > row.indent)) leaves.set(row.path, row.line);
  });
  return leaves;
}

function unrecognisedKeys(
  file: URL,
  openMaps: string[],
  plugins: Record<string, string> = PLUGIN_PROVIDED_KEYS,
  outside: Record<string, string> = READ_OUTSIDE_DEFAULTS,
): string[] {
  const known = new Set(mirror.config_keys);
  const problems: string[] = [];
  for (const [key, line] of overlayLeafKeys(file)) {
    if (known.has(key)) continue;
    if (openMaps.some((p) => key.startsWith(p))) continue;
    if (Object.keys(plugins).some((p) => key.startsWith(p))) continue;
    if (key in outside) continue;
    problems.push(`${key}: ${fileURLToPath(file)} line ${line} sets a key the fixture's Hermes config defaults do not have, and no open map or plugin accounts for it (Hermes would ignore it)`);
  }
  return problems;
}

/** Records what the connector asked Telegram to do. Same shape as relay-connector.test.ts' double. */
class FakeTelegram {
  readonly sent: { chatId: string; text: string; replyTo?: string }[] = [];
  async sendMessage(p: { chatId: string; text: string; replyTo?: string }): Promise<SendResult> {
    this.sent.push(p);
    return { ok: true, messageId: "555" };
  }
  async editMessageText(): Promise<SendResult> {
    return { ok: true };
  }
  async sendChatAction(): Promise<void> {}
  async answerCallbackQuery(): Promise<void> {}
  async getChatInfo(): Promise<ChatInfo | null> {
    return { name: "Japan Trip", type: "group" };
  }
  async getUpdates(): Promise<unknown[]> {
    return [];
  }
  async deleteWebhookIfPresent(): Promise<void> {}
}

/** One outbound frame, sent the way the gateway sends it (`json.dumps(frame) + "\n"`). */
async function outbound(
  frame: Record<string, unknown>,
  // The chat is the calling gateway's own unless a test says otherwise.
  resolveRoute: (chatId: string) => Promise<ChatRoute> = async () => ({ kind: "companion", tripId: "trip-1", hermesProfile: "gw_1", assistantNames: [] }),
): Promise<{ result: Record<string, unknown> | null; telegram: FakeTelegram }> {
  const telegram = new FakeTelegram();
  const connector = new RelayConnector({ gatewaySecrets: [SECRET], telegram: telegram as never, port: 0, resolveRoute });
  await connector.listen();
  const port = connector.address;
  assert.ok(port, "connector should have bound a port");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`, {
    headers: { authorization: `Bearer ${makeUpgradeToken("gw_1", SECRET, 300)}` },
  });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => {
    for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "outbound", requestId: "req_1", ...frame }) + "\n");
    const deadline = Date.now() + 2000;
    for (;;) {
      const found = frames.find((f) => f.type === "outbound_result");
      if (found) return { result: found.result as Record<string, unknown>, telegram };
      if (Date.now() > deadline) return { result: null, telegram };
      await new Promise((r) => setTimeout(r, 10));
    }
  } finally {
    ws.close();
    await connector.close();
  }
}

describe("the Hermes mirror fixture (#380)", () => {
  test("AC-1: the phrase the relay answers a timed-out send with is a timeout to Hermes, and not retryable; NETWORK is retried", () => {
    // Hermes returns a timeout as-is (the send may have landed); a retryable error is retried with
    // backoff; anything else falls to the plain-text fallback, which RE-SENDS the reply prefixed
    // "(Response formatting failed, plain text:)" - the family would see it twice.
    assert.equal(
      hermesIsTimeout(GATEWAY_TIMEOUT_ERROR),
      true,
      `fixture error_classifier.timeout_substrings ${JSON.stringify(mirror.error_classifier.timeout_substrings)} no longer match connector.ts GATEWAY_TIMEOUT_ERROR "${GATEWAY_TIMEOUT_ERROR}"`,
    );
    assert.equal(
      hermesIsRetryable(GATEWAY_TIMEOUT_ERROR),
      false,
      `fixture error_classifier.retryable_substrings ${JSON.stringify(mirror.error_classifier.retryable_substrings)} now match GATEWAY_TIMEOUT_ERROR "${GATEWAY_TIMEOUT_ERROR}": Hermes would retry a send that may have landed`,
    );
    // Why the phrase: the client's bare word is neither, so Hermes would re-send the reply.
    assert.equal(hermesIsTimeout("TIMEOUT"), false);
    assert.equal(hermesIsRetryable("TIMEOUT"), false);
    // NETWORK is the client's other fixed word, and Hermes retries it.
    assert.equal(hermesIsRetryable("NETWORK"), true, "fixture no longer lists a pattern matching the client's NETWORK");
    assert.equal(hermesIsTimeout("NETWORK"), false);
  });

  test("AC-2: every approval-prompt string and gateway status string in the fixture is caught by detectInternalLeak()", () => {
    // `status_strings` entries that Hermes writes only to its log, never to a chat. Each carries the
    // reason; the test below fails if one is removed from the fixture without being removed here.
    const NOT_CHAT_FACING: Record<string, string> = {
      "agent/prompt_builder.py:_truncate_content:remedy#1":
        "queue_warning=False: 'the truncation is logged with the marker as the only disclosure, never queued for the chat status line'",
    };
    const all: Array<[string, string]> = [
      ...Object.entries(mirror.approval_prompt_strings).map(([k, v]) => [`approval_prompt_strings["${k}"]`, v] as [string, string]),
      ...Object.entries(mirror.status_strings).map(([k, v]) => [`status_strings["${k}"]`, v] as [string, string]),
    ];
    assert.ok(all.length >= 15, `the fixture lost its strings (${all.length} left)`);
    const missed = all
      .filter(([name]) => !Object.keys(NOT_CHAT_FACING).some((k) => name.includes(`"${k}"`)))
      .filter(([, template]) => !detectInternalLeak(renderTemplate(template)).leaks)
      .map(([name, template]) => `${name} = ${JSON.stringify(template)}`);
    assert.deepEqual(
      missed,
      [],
      "Hermes (at the fixture's revision) emits these into a chat and internal-leak.ts does not catch them",
    );
    for (const key of Object.keys(NOT_CHAT_FACING)) {
      assert.ok(key in mirror.status_strings, `NOT_CHAT_FACING names ${key}, which the fixture no longer records: remove it here`);
    }
  });

  test("AC-2: the compaction notice (#65) and the context-file truncation warning (#481) are in the fixture, so they are covered", () => {
    const keys = Object.keys(mirror.status_strings).join("\n");
    assert.match(keys, /_build_codex_gpt5_autoraise_notice/, "the Codex auto-compaction notice (#65) is no longer captured");
    assert.match(keys, /_truncate_content:msg/, "the context-file truncation warning (#481) is no longer captured");
  });

  test("AC-5 (#493): every leaf key the companion overlay sets is one Hermes' config defaults have, an open map, or one an enabled plugin honours", () => {
    // Hermes ignores an unknown key, so a key it stopped reading silently undoes the setting at the source:
    // `session_reset` was retired in this very revision (core "reads nothing under session_reset") and the overlay
    // kept setting it, so every companion's conversation grew without bound and nothing said so (#493).
    assert.deepEqual(unrecognisedKeys(OVERLAY_FILE, COMPANION_OPEN_MAPS), []);
  });

  test("AC-5 (#493): the interviewer's own config template is held to the same rule, with its own open maps", () => {
    assert.deepEqual(unrecognisedKeys(INTERVIEWER_TEMPLATE_FILE, INTERVIEWER_OPEN_MAPS), []);
  });

  test("AC-5 (#493): the check can fail: a key Hermes does not know is named with its line, and a plugin entry is not a free pass", () => {
    const dir = mkdtempSync(join(tmpdir(), "overlay-"));
    const file = join(dir, "overlay.yaml");
    writeFileSync(file, "display:\n  show_cost: true\nsession_reset:\n  mode: both\nmade_up:\n  key: 1\n");
    const problem = (key: string, line: number) =>
      `${key}: ${file} line ${line} sets a key the fixture's Hermes config defaults do not have, and no open map or plugin accounts for it (Hermes would ignore it)`;
    // Before the plugin entry existed this is what the real overlay did: session_reset.mode, named with its line.
    assert.deepEqual(unrecognisedKeys(pathToFileURL(file), [], {}, {}), [problem("session_reset.mode", 4), problem("made_up.key", 6)]);
    // With the plugin named, session_reset.* is accounted for, and the other key still is not.
    assert.deepEqual(unrecognisedKeys(pathToFileURL(file), [], PLUGIN_PROVIDED_KEYS, {}), [problem("made_up.key", 6)]);
  });

  test("trip memory S1: a made-up 'keep this tool visible' key under tools.tool_search is caught, and the real key set is pinned", () => {
    // 2026-12-04: the Alsace companion could not caption photos because its album tools sat behind tool_search (22 tools
    // visible, 85 deferred). The fix first reached for a per-tool "never defer" key. At this revision there is none:
    // tools/tool_search.py `is_deferrable_tool_name` defers every tool in an `mcp-*` toolset, and `tools.tool_search.defer`
    // only ADDS built-in names to what is deferred (`defer: []` still defers MCP tools). A key Hermes ignores would undo the
    // setting without a word, so an invented one must fail here, by name and line.
    const dir = mkdtempSync(join(tmpdir(), "overlay-"));
    const file = join(dir, "overlay.yaml");
    writeFileSync(file, "tools:\n  tool_search:\n    enabled: \"off\"\n    never_defer:\n      - mcp__trip_mcp__get_photos\n");
    assert.deepEqual(unrecognisedKeys(pathToFileURL(file), COMPANION_OPEN_MAPS), [
      `tools.tool_search.never_defer: ${file} line 4 sets a key the fixture's Hermes config defaults do not have, and no open map or plugin accounts for it (Hermes would ignore it)`,
    ]);
    // The keys Hermes has under tools.tool_search at BASE_REV. None pins a tool as visible. When a Hermes bump adds one, this
    // fails: read the new key, and revisit docs/specs/sprint-10/x-trip-memory.md S1 (the album tools) before adopting it.
    assert.deepEqual(
      mirror.config_keys.filter((k) => k.startsWith("tools.tool_search.")),
      ["tools.tool_search.defer", "tools.tool_search.enabled", "tools.tool_search.listing", "tools.tool_search.listing_max_tokens",
        "tools.tool_search.max_search_limit", "tools.tool_search.search_default_limit", "tools.tool_search.threshold_pct"],
    );
  });

  test("AC-5 (#493): every list that excuses a key is still needed, so a list cannot rot into a free pass", () => {
    const companion = [...overlayLeafKeys(OVERLAY_FILE).keys()];
    const interviewer = [...overlayLeafKeys(INTERVIEWER_TEMPLATE_FILE).keys()];
    const uses = (keys: string[], prefix: string) => keys.some((k) => k === prefix || k.startsWith(prefix));
    for (const prefix of COMPANION_OPEN_MAPS) assert.ok(uses(companion, prefix), `open map ${prefix} is no longer set by the companion overlay: drop it`);
    for (const prefix of INTERVIEWER_OPEN_MAPS) assert.ok(uses(interviewer, prefix), `open map ${prefix} is no longer set by the interviewer template: drop it`);
    for (const prefix of Object.keys(PLUGIN_PROVIDED_KEYS)) assert.ok(uses(companion, prefix), `plugin-provided ${prefix} is no longer set by the companion overlay: drop it`);
    for (const key of Object.keys(READ_OUTSIDE_DEFAULTS)) assert.ok(uses(companion, key), `${key} is no longer set by the companion overlay: drop it`);
    // What a plugin is said to provide must not ALSO be a key Hermes core has: then the entry is stale.
    for (const prefix of Object.keys(PLUGIN_PROVIDED_KEYS)) {
      assert.deepEqual(mirror.config_keys.filter((k) => k.startsWith(prefix)), [], `Hermes core now has ${prefix}*: the plugin entry is stale`);
    }
  });

  test("AC-6 (#493): every plugin that honours a key the overlay sets is in the install's plugin list, and vendored with a pin", () => {
    const listed = readFileSync(PLUGIN_LIST_FILE, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    assert.ok(listed.length > 0, "the install's plugin list is empty");
    for (const [prefix, plugin] of Object.entries(PLUGIN_PROVIDED_KEYS)) {
      assert.ok(listed.includes(plugin), `${prefix}* is honoured only by ${plugin}, which companion-install-host.sh does not install (profile-templates/familytrip-companion/hermes-plugins.txt)`);
    }
    for (const plugin of listed) {
      const dirs = readdirSync(PLUGIN_SOURCES_DIR).filter((d) => {
        try {
          return readFileSync(new URL(`${d}/plugin.yaml`, PLUGIN_SOURCES_DIR), "utf8").split("\n").includes(`name: ${plugin}`);
        } catch {
          return false;
        }
      });
      assert.equal(dirs.length, 1, `${plugin} is listed for install but is not vendored exactly once under .agents/hermes-plugins/`);
      const pin = readFileSync(new URL(`${dirs[0]}/PIN`, PLUGIN_SOURCES_DIR), "utf8");
      assert.match(pin, /^sha=[0-9a-f]{40}$/m, `${plugin}: PIN names no upstream commit`);
      assert.match(pin, /^files_sha256=[0-9a-f]{64}$/m, `${plugin}: PIN carries no digest`);
    }
  });

  test("AC-7 (#493): the retirement notice's stem is captured from Hermes and is the one the install looks for", () => {
    assert.ok(mirror.retired_config_notice_stems.length > 0, "the fixture lost retired_config_notice_stems");
    const rows = readFileSync(NOTICE_STEMS_FILE, "utf8")
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split("\t") as [string, string]);
    const ignored = rows.filter(([kind]) => kind === "ignored").map(([, text]) => text);
    const started = rows.filter(([kind]) => kind === "started").map(([, text]) => text);
    assert.deepEqual(ignored.sort(), [...mirror.retired_config_notice_stems].sort(), "hermes-notice-stems.txt `ignored` differs from the fixture's retired_config_notice_stems");
    assert.equal(started.length, 1);
    assert.ok(
      mirror.log_formats.gateway_startup.includes(started[0]!),
      `the install waits for "${started[0]}", which is no longer in Hermes' startup log line "${mirror.log_formats.gateway_startup}"`,
    );
  });

  test("AC-3: the worst-case sendMessage is shorter than the gateway's outbound wait", () => {
    // The arithmetic in telegram-api.ts: a connector MarkdownV2 send gets a 429, waits the cap, then a
    // parse error; the plain-text fallback gets a 429, waits the cap, then hangs for the request bound.
    // (Round trips excluded: only the hang is a full bound.) A timed-out attempt is never retried.
    const worstSeconds = 2 * RETRY_AFTER_CAP_SECONDS + REQUEST_TIMEOUT_MS / 1000;
    assert.ok(
      worstSeconds < mirror.outbound_timeout_seconds,
      `worst-case sendMessage ${worstSeconds}s (2 x RETRY_AFTER_CAP_SECONDS=${RETRY_AFTER_CAP_SECONDS} + REQUEST_TIMEOUT_MS=${REQUEST_TIMEOUT_MS}/1000) is not below the gateway's outbound wait outbound_timeout_seconds=${mirror.outbound_timeout_seconds}: Hermes would give up on a send that is still going`,
    );
  });

  test("AC-4: the descriptor advertises only fields and ops the fixture knows, at the fixture's contract version", () => {
    assert.equal(
      CONTRACT_VERSION,
      mirror.relay_contract.contract_version,
      "protocol.ts CONTRACT_VERSION differs from the fixture's: read the contract diff before changing either",
    );
    assert.equal(TELEGRAM_DESCRIPTOR.contract_version, mirror.relay_contract.contract_version);
    const unknownFields = Object.keys(TELEGRAM_DESCRIPTOR).filter((f) => !mirror.relay_contract.descriptor_fields.includes(f));
    assert.deepEqual(unknownFields, [], "TELEGRAM_DESCRIPTOR fields the gateway's CapabilityDescriptor does not have (it drops unknown keys)");
    const unknownOps = (TELEGRAM_DESCRIPTOR.supported_ops ?? []).filter((op) => !mirror.relay_contract.ops.includes(op));
    assert.deepEqual(unknownOps, [], "TELEGRAM_DESCRIPTOR.supported_ops names ops the gateway never sends");
  });

  test("AC-4: every op the gateway can send is answered - parsed, or UNSUPPORTED_OP - never dropped", async () => {
    const advertised = new Set(TELEGRAM_DESCRIPTOR.supported_ops ?? []);
    const dropped: string[] = [];
    const wrong: string[] = [];
    for (const op of mirror.relay_contract.ops) {
      const action = { op, chat_id: "900", content: "hello", message_id: "7" };
      const { result } = await outbound({ action });
      if (!result) {
        dropped.push(op);
        continue;
      }
      const unsupported = result.success === false && result.error === "UNSUPPORTED_OP";
      const parsed = parseOutboundAction(action) !== null;
      if (advertised.has(op) && (unsupported || !parsed)) wrong.push(`${op}: advertised but answered UNSUPPORTED_OP`);
      if (!advertised.has(op) && !unsupported) wrong.push(`${op}: not advertised but handled`);
    }
    assert.deepEqual(dropped, [], "ops that got no outbound_result: the gateway would block until its 30 s wait");
    assert.deepEqual(wrong, []);
  });

  test("AC-4: a frame carrying fields the connector does not use (the routed-profile echo) is accepted unchanged", async () => {
    const plain = await outbound({ action: { op: "send", chat_id: "900", content: "hello" } });
    // Every frame-level field the gateway can add, and every metadata field the gateway stamps, at once.
    const used = new Set(["type", "requestId", "action"]);
    const extraFrame = Object.fromEntries(
      mirror.relay_contract.outbound_frame_fields.filter((f) => !used.has(f)).map((f) => [f, f === "platform" ? "telegram" : `${f}-value`]),
    );
    const metadata = Object.fromEntries(mirror.relay_contract.outbound_metadata_fields.map((f) => [f, `${f}-value`]));
    assert.ok(Object.keys(metadata).includes("profile"), "the fixture no longer lists the routed profile among outbound metadata");
    const echoed = await outbound({ ...extraFrame, action: { op: "send", chat_id: "900", content: "hello", metadata } });
    assert.deepEqual(echoed.result, plain.result);
    assert.deepEqual(echoed.telegram.sent, plain.telegram.sent, "the extra fields changed what reached Telegram");
  });

  test("outbound scope (AC-9): the refusal words the gateway receives are neither a timeout nor retryable to Hermes, so a refused action is not retried or re-sent", async () => {
    const refusals: Array<[string, (chatId: string) => Promise<ChatRoute>]> = [
      [CHAT_NOT_IN_SCOPE, async () => ({ kind: "unbound" })],
      [SCOPE_CHECK_FAILED, async () => { throw new Error("lookup failed"); }],
    ];
    for (const [word, resolveRoute] of refusals) {
      for (const op of ["send", "edit", "typing", "get_chat_info"]) {
        const { result, telegram } = await outbound({ action: { op, chat_id: "900", content: "hello", message_id: "7" } }, resolveRoute);
        assert.deepEqual(result, { success: false, error: word }, `${op}: the word on the wire`);
        assert.equal(hermesIsTimeout(word), false, `${word} must not read as a timeout`);
        assert.equal(hermesIsRetryable(word), false, `${word} must not be retried (fixture retryable_substrings ${JSON.stringify(mirror.error_classifier.retryable_substrings)})`);
        assert.equal(telegram.sent.length, 0);
      }
    }
  });

  test("AC-5: the fixture describes the revision the patch set is based on (hermes-patches/BASE_REV)", () => {
    const base = readFileSync(BASE_REV_FILE, "utf8");
    assert.equal(revisionMismatch(mirror.revision, base), null);
  });

  test("AC-5: a moved revision fails, naming both revisions and the capture command", () => {
    const message = revisionMismatch("4097709b0c", "5aa0000000");
    assert.ok(message, "a mismatch must be reported");
    assert.match(message, /4097709b0c/);
    assert.match(message, /5aa0000000/);
    assert.match(message, /capture-hermes-mirror\.py/);
    assert.equal(revisionMismatch("", "5aa0000000") !== null, true, "an empty fixture revision is a mismatch, not a match");
    assert.equal(revisionMismatch("4097709b0c\n", "4097709b0c") , null, "a trailing newline in BASE_REV is not a difference");
  });

  test("the fixture's own structure is whole, so an empty section cannot pass a test vacuously", () => {
    const m: HermesMirror = mirror;
    assert.equal(m.schema, 1);
    assert.match(m.revision, /^[0-9a-f]{10}$/);
    assert.ok(m.error_classifier.timeout_substrings.length > 0);
    assert.ok(m.error_classifier.retryable_substrings.length > 0);
    assert.ok(m.outbound_timeout_seconds > 0);
    assert.ok(Object.keys(m.approval_prompt_strings).length > 0);
    assert.ok(Object.keys(m.status_strings).length > 0);
    assert.ok(m.relay_contract.ops.includes("send") && m.relay_contract.ops.includes("edit"));
    assert.ok(m.relay_contract.descriptor_fields.includes("supported_ops"));
    assert.ok(Object.keys(m.source_files).length > 0);
    assert.ok(m.config_keys.length > 100);
    assert.match(CAPTURE_COMMAND, /capture-hermes-mirror\.py/);
  });
});
