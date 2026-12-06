/**
 * Thin Telegram Bot API client for the connector.
 *
 * Kept behind an interface so the connector's dispatch logic can be tested
 * without a bot token or a network — the routing and trust rules are the part
 * worth testing, and they should not need Telegram to be exercised.
 *
 * The connector is the ONLY holder of the bot token. Per the relay contract's
 * Appendix A, the gateway holds zero platform secrets and performs no platform
 * crypto; everything that needs the token happens here, at the edge.
 */
import { structuredLog } from "../redaction.js";
import type { InlineKeyboard } from "../chat-router.js";
import { toTelegramMarkdownV2 } from "./markdown.js";

export const TELEGRAM_API_ROOT = "https://api.telegram.org";

/**
 * Where the Bot API lives. Telegram's own, unless the operator points it
 * elsewhere — a self-hosted telegram-bot-api server, or the end-to-end
 * harness's stand-in (tools/fake-telegram.ts), which is what lets a whole
 * signup-to-companion cycle run with no human thumbs on a phone.
 *
 * Every request to this root carries the BOT TOKEN in its path, so the root is
 * refused unless it is https, or plain http to this machine. Anything else
 * would put the token on the wire, readable, to another host.
 */
export function telegramApiRoot(configured: string | undefined): string {
  const value = (configured ?? "").trim();
  if (!value) return TELEGRAM_API_ROOT;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("TELEGRAM_API_ROOT is not a URL");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("TELEGRAM_API_ROOT must be https, or http to 127.0.0.1 — it receives the bot token");
  }
  return value.replace(/\/+$/, "");
}

export interface SendResult {
  ok: boolean;
  messageId?: string;
  error?: string;
  /**
   * True only when Telegram refused THIS request as malformed (HTTP 400, "Bad
   * Request: …" - a text it will not take, a chat it cannot find): sending the
   * same thing again fails the same way. Absent for everything that may pass on
   * a later try - a rate limit (429), a 5xx, the network - and for a client that
   * cannot tell. A caller that gives up on something for good must ask for this,
   * never for `!ok` alone: a 429 in a burst of messages is not a verdict (#225).
   */
  permanent?: boolean;
}

/**
 * The longest `retry_after` a 429 is waited out for, inside the one call, before
 * it is retried ONCE. Longer than this and the call fails at once as transient,
 * and the caller's own way to try again applies.
 *
 * Small on purpose: the relay's poll loop handles every chat's updates one after
 * another and awaits each send, so a wait here holds all of them. Telegram's
 * per-chat burst limit asks for a second or two - which is what the up-to-five
 * messages of a Confirm tap run into; a flood wait of tens of seconds is not
 * something to sit out in-process.
 */
export const RETRY_AFTER_CAP_SECONDS = 3;

/**
 * How long ONE Bot API method call may take - request and response body -
 * before it is abandoned as a transient failure (#225 item 8).
 *
 * Without it a half-open connection is waited on until undici's own default
 * (minutes), and the relay's poll loop awaits every send in turn: one hung
 * socket silenced every chat behind it - the interview and the live trips'
 * companions alike.
 *
 * Ten seconds: every method that goes through `post` is a small JSON call
 * Telegram answers in well under a second (sendMessage, editMessageText,
 * answerCallbackQuery, getFile's metadata, getMe, setMyCommands...). File BYTES
 * are downloaded by `fetchFile`'s own fetch and long polls by `getUpdates`'s;
 * neither goes through here. Ten, not more, because every second of a hang is a
 * second the relay's sequential loops hold everything behind it.
 *
 * The longest one `sendMessage` can now take: a timed-out attempt is never
 * retried (only a short 429 is), and a timeout is not a parse error, so nothing
 * follows a hang. The worst is a connector MarkdownV2 send - a 429, a 3 s wait,
 * then a parse error; then the plain-text fallback with a 429, a 3 s wait and a
 * 10 s hang - about 16 s plus round trips. That is under the 30 s a Hermes gateway
 * waits for an outbound send (`_OUTBOUND_TIMEOUT_S = 30.0`). That figure is not
 * re-read by hand: it is captured from Hermes' source into
 * `test/fixtures/hermes-mirror.json` (`outbound_timeout_seconds`, at the revision
 * `hermes-patches/BASE_REV` pins), and `test/hermes-mirror.test.ts` (AC-3) fails
 * if this arithmetic stops being below it.
 *
 * A constant, not a setting: nothing about a deployment makes Telegram slower.
 */
export const REQUEST_TIMEOUT_MS = 10_000;

/** The error of a call abandoned at REQUEST_TIMEOUT_MS. Fixed, like "NETWORK": never the URL, which carries the token. */
export const TIMEOUT_ERROR = "TIMEOUT";

/** Is this a refusal Telegram will repeat for the same request? (Not `!ok`: see `SendResult.permanent`.) */
export function isPermanentRefusal(result: Pick<SendResult, "ok" | "permanent"> | undefined | null): boolean {
  return result?.ok === false && result.permanent === true;
}

export interface ChatInfo {
  name: string;
  type: string;
}

/**
 * The message a chat currently has pinned on top, reduced to what is needed to
 * recognise one of OUR own: who sent it, its text, and the URLs on its inline
 * buttons. Never the rest of the message.
 */
export interface PinnedMessage {
  messageId: string;
  /** The sender's Telegram id, or null when Telegram did not say. */
  fromId: string | null;
  text: string;
  buttonUrls: string[];
}

/** Who this token actually belongs to, per Telegram itself. */
export interface BotSelf {
  id: string;
  username: string;
}

export interface TelegramClient {
  /**
   * Resolves a Telegram `file_id` to its bytes.
   *
   * Two calls: `getFile` yields a `file_path`, and the download URL that path
   * belongs to embeds the bot token. That URL is why inbound media is
   * re-hosted rather than referenced — the contract requires the platform
   * credential never to cross the wire, and this is where it would.
   *
   * Returns null on any failure, including a file over the size cap. A missing
   * attachment degrades the turn to its caption; it must not fail the update.
   */
  fetchFile(fileId: string, maxBytes: number): Promise<{ bytes: Buffer; mime?: string; path?: string } | null>;

  sendMessage(params: {
    chatId: string;
    text: string;
    replyMarkup?: InlineKeyboard;
    replyTo?: string;
    /**
     * Set for AGENT-authored content, which is formatted in the dialect our
     * capability descriptor advertises (markdown_v2). Left unset for the
     * router's own replies, which are plain prose — asking Telegram to parse
     * them as MarkdownV2 would only invite a parse error over an ordinary
     * full stop.
     */
    parseMode?: "MarkdownV2";
  }): Promise<SendResult>;
  editMessageText(params: {
    chatId: string;
    messageId: string;
    text: string;
    parseMode?: "MarkdownV2";
    /** Redraws the keyboard alongside the text — a re-ticked multi-select. */
    replyMarkup?: InlineKeyboard;
  }): Promise<SendResult>;
  sendChatAction(params: { chatId: string; action?: string }): Promise<void>;
  /**
   * The same call, but says whether Telegram took it, and never throws. The relay's own "typing..." keep-alive (interim.ts) needs to
   * count failures to stop after a few; `sendChatAction` discards the answer. Optional like `deleteMessage`, so a fake that predates it
   * is still a TelegramClient (the keep-alive then calls `sendChatAction` and counts only a throw).
   */
  sendChatActionChecked?(params: { chatId: string; action?: string }): Promise<boolean>;
  /**
   * Pins a message. Needs the `can_pin_messages` admin right.
   *
   * Returns whether it worked, and never throws: an unpinned introduction is a
   * worse introduction, not a failed provisioning. Every caller so far treats
   * `false` as "carry on".
   */
  pinChatMessage?(params: { chatId: string; messageId: string }): Promise<boolean>;
  /**
   * The chat's top pinned message (`getChat.pinned_message`), or null when there
   * is none or Telegram would not say. Used only to find our own "Open trip"
   * message before replacing it; never throws.
   */
  getPinnedMessage?(chatId: string): Promise<PinnedMessage | null>;
  /** Unpins ONE message by id. Needs the pin right; returns whether it worked, never throws. */
  unpinChatMessage?(params: { chatId: string; messageId: string }): Promise<boolean>;
  /**
   * Deletes ONE message by id: the relay's "one moment, checking" line once the turn it was for has ended (interim.ts). Returns
   * whether it worked and never throws: a line that stays is a cosmetic loss, never a failed turn. Optional like `unpinChatMessage`,
   * so a test fake that predates it is still a TelegramClient.
   */
  deleteMessage?(params: { chatId: string; messageId: string }): Promise<boolean>;
  /**
   * The group's own invite link, or null when the bot cannot read one (it needs
   * `can_invite_users`, and the chat must not be a private one).
   */
  exportChatInviteLink?(chatId: string): Promise<string | null>;
  answerCallbackQuery(params: { callbackQueryId: string; text?: string }): Promise<void>;
  /**
   * Whether `userId` is in `chatId` right now, as Telegram says it (`getChatMember`): `in` for creator, administrator, member and a
   * restricted member who is still in; `out` for left, kicked and a restricted member who is not; `unknown` for EVERYTHING else (an
   * error, a timeout, a status this code does not know, a chat the bot cannot see). Never throws. The identity link
   * (x-telegram-identity-link) writes nothing on `unknown`: only `in` lets a claim through, and only `out` says the person left.
   * Optional so a client that predates it is still a TelegramClient (the identity link then does nothing).
   */
  getChatMemberState?(chatId: string, userId: string): Promise<"in" | "out" | "unknown">;
  getChatInfo(chatId: string): Promise<ChatInfo | null>;
  /**
   * The bot's own identity. Asked rather than configured: the group relevance
   * gate keys @mention detection and "is this a reply to US" off it, and a
   * hand-written value that drifted from the token would fail silently.
   */
  getMe(): Promise<BotSelf | null>;
  getUpdates(params: { offset: number; timeoutSeconds: number; allowedUpdates: string[] }): Promise<unknown[]>;
  deleteWebhookIfPresent(): Promise<void>;
  /**
   * Publishes the typed-command menu Telegram shows behind the ⌘ button.
   *
   * Optional so a client that predates it — the conformance stub, a test fake
   * — is still a TelegramClient. A missing menu is an undiscoverable but fully
   * working command surface, which is the pre-existing state, not a regression.
   */
  setMyCommands?(params: {
    commands: { command: string; description: string }[];
    scope?: { type: string };
    languageCode?: string;
  }): Promise<boolean>;
}

export class HttpTelegramClient implements TelegramClient {
  private readonly apiRoot: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(
    private readonly botToken: string,
    private readonly log: (line: string) => void = () => {},
    apiRoot: string = TELEGRAM_API_ROOT,
    /**
     * Tests only: how a 429's `retry_after` is waited out, and how long one call
     * may hang (REQUEST_TIMEOUT_MS otherwise) - a suite must not sit out ten
     * real seconds to prove a timeout.
     */
    options: { sleep?: (ms: number) => Promise<void>; timeoutMs?: number } = {},
  ) {
    this.apiRoot = telegramApiRoot(apiRoot);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private url(method: string): string {
    return `${this.apiRoot}/bot${this.botToken}/${method}`;
  }

  /**
   * One Bot API call. A 429 whose `retry_after` is at most
   * RETRY_AFTER_CAP_SECONDS is waited out and retried ONCE; anything else is
   * returned as it came, with `permanent` saying whether it would come again.
   */
  private async post(method: string, body: unknown): Promise<{ ok: boolean; result?: unknown; error?: string; permanent?: boolean }> {
    const first = await this.postOnce(method, body);
    const wait = first.retryAfter;
    if (first.ok || wait === undefined) return first.res;
    const retried = wait <= RETRY_AFTER_CAP_SECONDS;
    this.log(structuredLog("warn", "telegram_api.rate_limited", { method, retry_after: wait, retried }));
    if (!retried) return first.res;
    await this.sleep(wait * 1000);
    return (await this.postOnce(method, body)).res;
  }

  private async postOnce(
    method: string,
    body: unknown,
  ): Promise<{ ok: boolean; res: { ok: boolean; result?: unknown; error?: string; permanent?: boolean }; retryAfter?: number }> {
    // THE BOUND (#225 item 8). The signal aborts a fetch that honours it, as
    // undici does, and the race below ends the wait even for one that does not:
    // the relay must get its turn back whatever the connection is doing.
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(TIMEOUT_ERROR));
      }, this.timeoutMs);
    });
    // Never an unhandled rejection when the call settles first and the timer is cleared.
    expired.catch(() => {});
    try {
      const response = await Promise.race([
        fetch(this.url(method), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        }),
        expired,
      ]);
      // The body is part of the call: a connection can hang after the headers.
      const text = await Promise.race([response.text(), expired]);
      let parsed: { ok?: boolean; result?: unknown; description?: string; error_code?: number; parameters?: { retry_after?: unknown } } = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        /* fall through to the !ok branch */
      }
      if (!response.ok || !parsed.ok) {
        // Telegram's `description` is safe to log verbatim: it never echoes the
        // bot token or chat contents, only shapes like "Bad Request: chat not
        // found". Same judgement adapters/telegram.ts already makes.
        this.log(
          structuredLog("warn", "telegram_api.call_failed", {
            method,
            status: response.status,
            detail: (parsed.description ?? text).slice(0, 300),
          }),
        );
        // Telegram puts the code in the body as well as the status line; the body
        // wins when it is there (a proxy in front can change the status).
        const code = typeof parsed.error_code === "number" ? parsed.error_code : response.status;
        const retryAfter = Number(parsed.parameters?.retry_after);
        return {
          ok: false,
          res: { ok: false, error: parsed.description ?? `HTTP ${response.status}`, ...(code === 400 ? { permanent: true } : {}) },
          ...(code === 429 && Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfter } : {}),
        };
      }
      return { ok: true, res: { ok: true, result: parsed.result } };
    } catch (error) {
      if (timedOut) {
        // Transient (no `permanent`), and not retried here: only a short 429 is.
        // The caller's own way to try again applies. The method and the bound
        // only - the error's own text could carry the URL, and the URL the token.
        this.log(structuredLog("warn", "telegram_api.call_timed_out", { method, timeout_ms: this.timeoutMs }));
        return { ok: false, res: { ok: false, error: TIMEOUT_ERROR } };
      }
      this.log(
        structuredLog("warn", "telegram_api.call_threw", {
          method,
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        }),
      );
      return { ok: false, res: { ok: false, error: "NETWORK" } };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Telegram refuses the WHOLE message when MarkdownV2 does not parse, and
   * MarkdownV2 is strict — a bare `.`, `-` or `!` outside an entity is enough.
   * The agent formats in that dialect because our descriptor advertises it, but
   * "formats in" is not "always emits valid".
   *
   * So a parse failure retries once as plain text. The asterisks show, which is
   * ugly; the alternative is the organizer's answer vanishing entirely, which
   * is worse and much harder to notice.
   */
  private isParseError(error: string | undefined): boolean {
    return (error ?? "").toLowerCase().includes("can't parse entities");
  }

  async sendMessage(params: {
    chatId: string;
    text: string;
    replyMarkup?: InlineKeyboard;
    replyTo?: string;
    parseMode?: "MarkdownV2";
  }): Promise<SendResult> {
    const body: Record<string, unknown> = { chat_id: params.chatId, text: params.text };
    if (params.replyMarkup) body.reply_markup = params.replyMarkup;
    if (params.replyTo) body.reply_parameters = { message_id: Number(params.replyTo) };
    if (params.parseMode) {
      // The agent emits CommonMark despite the dialect we advertise, so convert
      // rather than forward. Sending it raw fails on the first unescaped "." —
      // see markdown.ts.
      body.text = toTelegramMarkdownV2(params.text);
      body.parse_mode = params.parseMode;
    }

    let res = await this.post("sendMessage", body);
    if (!res.ok && params.parseMode && this.isParseError(res.error)) {
      this.log(structuredLog("warn", "telegram_api.markdown_fallback", { method: "sendMessage" }));
      delete body.parse_mode;
      body.text = params.text;
      res = await this.post("sendMessage", body);
    }
    if (!res.ok) return { ok: false, error: res.error, ...(res.permanent ? { permanent: true } : {}) };
    const messageId = (res.result as { message_id?: number } | undefined)?.message_id;
    return { ok: true, messageId: messageId !== undefined ? String(messageId) : undefined };
  }

  async editMessageText(params: {
    chatId: string;
    messageId: string;
    text: string;
    parseMode?: "MarkdownV2";
    replyMarkup?: InlineKeyboard;
  }): Promise<SendResult> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      text: params.text,
    };
    // Omitted rather than sent empty when there is no keyboard: Telegram reads
    // an absent reply_markup as "leave it alone" and an empty one as "remove
    // it", and removing a live question's buttons is not what an edit means.
    if (params.replyMarkup) body.reply_markup = params.replyMarkup;
    if (params.parseMode) {
      body.text = toTelegramMarkdownV2(params.text);
      body.parse_mode = params.parseMode;
    }

    let res = await this.post("editMessageText", body);
    if (!res.ok && params.parseMode && this.isParseError(res.error)) {
      this.log(structuredLog("warn", "telegram_api.markdown_fallback", { method: "editMessageText" }));
      delete body.parse_mode;
      body.text = params.text;
      res = await this.post("editMessageText", body);
    }
    return res.ok
      ? { ok: true, messageId: params.messageId }
      : { ok: false, error: res.error, ...(res.permanent ? { permanent: true } : {}) };
  }

  async sendChatAction(params: { chatId: string; action?: string }): Promise<void> {
    await this.post("sendChatAction", { chat_id: params.chatId, action: params.action ?? "typing" });
  }

  async sendChatActionChecked(params: { chatId: string; action?: string }): Promise<boolean> {
    const res = await this.post("sendChatAction", { chat_id: params.chatId, action: params.action ?? "typing" });
    return res.ok;
  }

  async pinChatMessage(params: { chatId: string; messageId: string }): Promise<boolean> {
    // `disable_notification` on purpose: the introduction has already been sent
    // to this chat as a message, and pinning it should not buzz everyone twice.
    const res = await this.post("pinChatMessage", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      disable_notification: true,
    });
    if (!res.ok) {
      // Not an error path worth escalating: the overwhelmingly common cause is
      // simply that nobody made the bot an admin.
      this.log(structuredLog("info", "telegram_api.pin_unavailable", {}));
      return false;
    }
    return true;
  }

  async unpinChatMessage(params: { chatId: string; messageId: string }): Promise<boolean> {
    const res = await this.post("unpinChatMessage", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
    });
    if (!res.ok) this.log(structuredLog("info", "telegram_api.unpin_unavailable", {}));
    return res.ok;
  }

  async deleteMessage(params: { chatId: string; messageId: string }): Promise<boolean> {
    const res = await this.post("deleteMessage", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
    });
    // Fixed words only: the method and the outcome, never the chat or the message.
    if (!res.ok) this.log(structuredLog("info", "telegram_api.delete_unavailable", {}));
    return res.ok;
  }

  async getPinnedMessage(chatId: string): Promise<PinnedMessage | null> {
    const res = await this.post("getChat", { chat_id: chatId });
    if (!res.ok) return null;
    const pinned = (res.result as { pinned_message?: {
      message_id?: number;
      from?: { id?: number };
      text?: string;
      reply_markup?: { inline_keyboard?: { url?: unknown }[][] };
    } } | undefined)?.pinned_message;
    if (!pinned || typeof pinned.message_id !== "number") return null;
    const buttonUrls: string[] = [];
    for (const row of pinned.reply_markup?.inline_keyboard ?? []) {
      for (const button of row ?? []) if (typeof button?.url === "string") buttonUrls.push(button.url);
    }
    return {
      messageId: String(pinned.message_id),
      fromId: typeof pinned.from?.id === "number" ? String(pinned.from.id) : null,
      text: typeof pinned.text === "string" ? pinned.text : "",
      buttonUrls,
    };
  }

  async exportChatInviteLink(chatId: string): Promise<string | null> {
    const res = await this.post("exportChatInviteLink", { chat_id: chatId });
    if (!res.ok || typeof res.result !== "string") {
      this.log(structuredLog("info", "telegram_api.invite_link_unavailable", {}));
      return null;
    }
    return res.result;
  }

  async answerCallbackQuery(params: { callbackQueryId: string; text?: string }): Promise<void> {
    await this.post("answerCallbackQuery", {
      callback_query_id: params.callbackQueryId,
      text: params.text,
      show_alert: false,
    });
  }

  async getChatMemberState(chatId: string, userId: string): Promise<"in" | "out" | "unknown"> {
    if (!/^-[0-9]{1,20}$/.test(chatId) || !/^[0-9]{1,20}$/.test(userId)) return "unknown";
    try {
      const res = await this.post("getChatMember", { chat_id: chatId, user_id: Number(userId) });
      if (!res.ok) return "unknown";
      const member = res.result as { status?: unknown; is_member?: unknown } | null;
      const status = typeof member?.status === "string" ? member.status : "";
      if (status === "creator" || status === "administrator" || status === "member") return "in";
      if (status === "left" || status === "kicked") return "out";
      // A restricted member is in the group only while `is_member` says so; without that field it is not known.
      if (status === "restricted" && typeof member?.is_member === "boolean") return member.is_member ? "in" : "out";
      return "unknown";
    } catch {
      return "unknown";
    }
  }

  async getChatInfo(chatId: string): Promise<ChatInfo | null> {
    const res = await this.post("getChat", { chat_id: chatId });
    if (!res.ok) return null;
    const chat = res.result as { title?: string; username?: string; first_name?: string; type?: string };
    return {
      name: chat.title ?? chat.username ?? chat.first_name ?? chatId,
      type: chat.type ?? "private",
    };
  }

  async setMyCommands(params: {
    commands: { command: string; description: string }[];
    scope?: { type: string };
    languageCode?: string;
  }): Promise<boolean> {
    const res = await this.post("setMyCommands", {
      commands: params.commands,
      ...(params.scope ? { scope: params.scope } : {}),
      // Telegram treats an ABSENT language_code as the fallback menu and an
      // empty string as a language — so the key is omitted rather than sent
      // blank, or the default menu would be filed under a language nobody has.
      ...(params.languageCode ? { language_code: params.languageCode } : {}),
    });
    return res.ok;
  }

  async getMe(): Promise<BotSelf | null> {
    const res = await this.post("getMe", {});
    if (!res.ok) return null;
    const me = res.result as { id?: number; username?: string };
    if (me?.id === undefined || !me.username) return null;
    return { id: String(me.id), username: me.username };
  }

  async fetchFile(fileId: string, maxBytes: number): Promise<{ bytes: Buffer; mime?: string; path?: string } | null> {
    try {
      const res = await this.post("getFile", { file_id: fileId });
      const meta = (res.ok ? res.result : null) as { file_path?: string; file_size?: number } | null;
      if (!meta) return null;
      const filePath = meta?.file_path;
      if (!filePath) return null;
      // Cheap pre-check so an oversize file is refused before it is streamed.
      if (typeof meta.file_size === "number" && meta.file_size > maxBytes) {
        this.log(structuredLog("warn", "telegram_api.file_too_large", { size: meta.file_size }));
        return null;
      }
      // File downloads hang off a different path root than the method API.
      const response = await fetch(`${this.apiRoot}/file/bot${this.botToken}/${filePath}`);
      if (!response.ok) {
        this.log(structuredLog("warn", "telegram_api.file_download_failed", { status: response.status }));
        return null;
      }
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > maxBytes) {
        this.log(structuredLog("warn", "telegram_api.file_too_large", { size: buf.length }));
        return null;
      }
      return {
        bytes: buf,
        mime: response.headers.get("content-type") ?? undefined,
        path: filePath,
      };
    } catch {
      // Never surface the URL or the error text: both carry the bot token.
      this.log(structuredLog("warn", "telegram_api.file_fetch_error", {}));
      return null;
    }
  }

  async getUpdates(params: {
    offset: number;
    timeoutSeconds: number;
    allowedUpdates: string[];
  }): Promise<unknown[]> {
    const query = new URLSearchParams({
      offset: String(params.offset),
      timeout: String(params.timeoutSeconds),
      allowed_updates: JSON.stringify(params.allowedUpdates),
    });
    try {
      const response = await fetch(`${this.url("getUpdates")}?${query.toString()}`);
      if (!response.ok) {
        // 409 Conflict means something else is already polling this bot token
        // — the failure mode the single-loop rule exists to prevent. Surface it
        // loudly rather than as a generic poll failure.
        this.log(
          structuredLog(response.status === 409 ? "error" : "warn", "telegram_api.get_updates_failed", {
            status: response.status,
            ...(response.status === 409
              ? { hint: "another process is polling this bot token" }
              : {}),
          }),
        );
        return [];
      }
      const body = (await response.json()) as { ok: boolean; result?: unknown[] };
      return body.ok && body.result ? body.result : [];
    } catch (error) {
      this.log(
        structuredLog("warn", "telegram_api.get_updates_threw", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        }),
      );
      return [];
    }
  }

  /**
   * Telegram refuses getUpdates while a webhook is registered for the same
   * token, so clear one if present before the first poll. Same reasoning as
   * telegram-poller.ts's own helper.
   */
  async deleteWebhookIfPresent(): Promise<void> {
    try {
      const info = await fetch(this.url("getWebhookInfo"));
      const body = (await info.json()) as { ok: boolean; result?: { url?: string } };
      if (!body.ok || !body.result?.url) return;
      this.log(structuredLog("info", "telegram_api.deleting_existing_webhook", {}));
      await fetch(this.url("deleteWebhook"), { method: "POST" });
    } catch (error) {
      this.log(
        structuredLog("warn", "telegram_api.delete_webhook_failed", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        }),
      );
    }
  }
}
