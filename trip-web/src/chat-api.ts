// The trip's group chat, as the browser talks to it (docs/specs/sprint-9/x-web-group-chat.md, slice S3).
// The routes are server/trip-chat.js; this file is the contract's client half and nothing else: no React.
//
// A row is data from other people. `readRow` takes what the server sent and returns a row the page can draw
// without checking again: text is a string (and is only ever drawn as text), an author kind or delivery state
// it does not know is read as the most restrained one, and `blocks` (the companion's cards and actions, slice S8) are kept only
// on a companion row and only when each is exactly what the closed registry (chat-actions.ts) knows.
import { ApiError, api, readChatMap, runtimeUrl, tokenStore, type ChatMapData } from "./api";
import { readBlocks, type ChatBlock } from "./chat-actions";

export type ChatAuthorKind = "member" | "companion" | "system";
export type ChatRelayState = "pending" | "delivered" | "answered" | "unanswered" | "expired" | "local";

/** A file on a message (S7): the descriptor only; the bytes come from `fetchChatAttachment` (the member route applies the audience rule). */
export type ChatAttachment = {
  id: string; filename: string; mime: string; size: number; read: boolean;
  /** The picture's stored size in pixels, when the site sends it (it reserves the space before the image loads). Absent for older rows. */
  width?: number; height?: number;
  /** A photo of a private message that its sender shared to the trip album (S4a): only the site says so, on the row's own descriptor. */
  inAlbum?: true;
};
/** What the server answers to an upload. */
export type UploadedFile = { id: string; filename: string; mime: string; size: number };
/** The phone's location as a message carries it (S11): 3 decimals, a fix at most two minutes old. Never read back from the server. */
export type ChatFix = { lat: number; lng: number; accuracy_m: number; taken_at: string };

export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_ID = /^[0-9a-f]{32}$/;

/**
 * The message a reply answers, as the site serves it (D-7, `reply_to`). A quote of a message the viewer may not read, or one that is gone, is
 * `{ unavailable: true }` with nothing else; a value this build does not understand is no quote at all (readQuote returns null).
 */
export type ChatQuote =
  | { unavailable: true }
  | { unavailable?: false; seq: number; author_kind: ChatAuthorKind; author: string | null; text: string; attached: boolean };
/** How much of the original's line the page keeps: the site already cuts it, this is the page's own limit on what it was sent. */
export const QUOTE_TEXT_MAX = 200;

/** A person in a private conversation, as the site names them (a name the member already sees on the people row). */
export type ChatParty = { username: string; name: string | null; name_en: string | null };

/**
 * A private conversation exactly as the site served it (S1 contract, x-web-chat-private-conversations.md). The browser never builds one and never
 * infers one from a set of people: the `id` it sends is the one the site gave (POST/GET /conversations, or a served row's `conversation_id`).
 * `parties` includes the caller; the companion is not in it (`with_bot` says it is a party).
 */
export type ChatConversation = { id: number; parties: ChatParty[]; with_bot: boolean; started_at: string; last_used_at: string };

/**
 * What marks a row as private (S2, AC-16). `conversationId` is null for a row that claims to be private and cannot be resolved (only its author is
 * ever served one): drawn private, never replied to, never an audience.
 */
export type ChatPrivate = { conversationId: number | null; parties: ChatParty[]; withBot: boolean };

export type ChatRow = {
  seq: number;
  change_seq: number;
  author_kind: ChatAuthorKind;
  author: string | null;
  text: string;
  addressed: boolean;
  relay_state: ChatRelayState;
  created_at: string;
  /** The companion's cards and actions for this message (S8). Empty for every other row. */
  blocks: ChatBlock[];
  /** The files a member attached (S7). Empty for a row from a site that predates attachments. */
  attachments: ChatAttachment[];
  /** The places of a companion's map message (#879), next to its picture. Only on a companion row and only when it parses; otherwise the picture is all there is. */
  map?: ChatMapData;
  /** Present only in an organizer's responses; anything but "all" is for organizers alone. */
  audience?: string;
  /** Set when this message is a reply (D-7) and the site serves the quote: the original's first line, or "not available". */
  replyTo?: ChatQuote;
  /** Set only on a private row (D-1): the conversation, who is in it, and whether the companion is. A room row has none of it. */
  private?: ChatPrivate;
};

/**
 * The room's status line (the relay's "one moment, checking", server/trip-chat.js `status`): a KEY from a closed set, never words, and
 * how long it has left. The page chooses the wording. A key this build does not know is no status: it promises nothing to draw.
 */
export type RoomStatusKey = "checking";
export type ChatStatus = { key: RoomStatusKey; secondsLeft: number } | null;
const STATUS_KEYS: readonly string[] = ["checking"];
const STATUS_MAX_SECONDS = 180;

export function readStatus(raw: unknown): ChatStatus {
  if (!raw || typeof raw !== "object") return null;
  const status = raw as Record<string, unknown>;
  if (typeof status.key !== "string" || !STATUS_KEYS.includes(status.key)) return null;
  const left = status.seconds_left;
  if (typeof left !== "number" || !Number.isFinite(left) || left < 1) return null;
  return { key: status.key as RoomStatusKey, secondsLeft: Math.min(Math.trunc(left), STATUS_MAX_SECONDS) };
}

export type ChatPage = { rows: ChatRow[]; hasMore: boolean; cursor: number; unread: number; status: ChatStatus };

const KINDS: readonly string[] = ["member", "companion", "system"];
const STATES: readonly string[] = ["pending", "delivered", "answered", "unanswered", "expired", "local"];

const wholeNumber = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const dimension = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 20000;

/** The files a row names: only well-formed ones, so an id is always safe to put in a route. */
export function readAttachments(raw: unknown): ChatAttachment[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): ChatAttachment[] => {
    if (!item || typeof item !== "object") return [];
    const a = item as Record<string, unknown>;
    if (typeof a.id !== "string" || !ATTACHMENT_ID.test(a.id)) return [];
    return [{
      id: a.id,
      filename: typeof a.filename === "string" && a.filename ? a.filename : "file",
      mime: typeof a.mime === "string" ? a.mime : "application/octet-stream",
      size: wholeNumber(a.size) ? a.size as number : 0,
      read: a.read === true,
      ...(dimension(a.width) && dimension(a.height) ? { width: a.width as number, height: a.height as number } : {}),
      ...(a.in_album === true ? { inAlbum: true as const } : {}),
    }];
  });
}

/** The quote a row carries, or null: not a reply, or something this build does not understand (fail safe: no quote is drawn). */
export function readQuote(raw: unknown): ChatQuote | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const quote = raw as Record<string, unknown>;
  if (quote.unavailable === true) return { unavailable: true };
  if (!wholeNumber(quote.seq) || (quote.seq as number) < 1 || typeof quote.text !== "string" || !KINDS.includes(quote.author_kind as string)) return null;
  return {
    seq: quote.seq as number,
    author_kind: quote.author_kind as ChatAuthorKind,
    author: typeof quote.author === "string" ? quote.author : null,
    text: quote.text.slice(0, QUOTE_TEXT_MAX),
    attached: quote.attached === true,
  };
}

const positiveId = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null);

/** The people of a conversation: only well-formed ones (a username is what the page may later send back). */
export function readParties(raw: unknown): ChatParty[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): ChatParty[] => {
    if (!item || typeof item !== "object") return [];
    const party = item as Record<string, unknown>;
    if (typeof party.username !== "string" || !party.username || party.username.length > 64) return [];
    return [{ username: party.username, name: typeof party.name === "string" && party.name ? party.name : null, name_en: typeof party.name_en === "string" && party.name_en ? party.name_en : null }];
  });
}

/** A conversation as the site serves it, or null when it has no usable id (it could never be sent to). */
export function readConversation(raw: unknown): ChatConversation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = positiveId(value.id);
  if (!id) return null;
  return {
    id, parties: readParties(value.parties), with_bot: value.with_bot === true,
    started_at: typeof value.started_at === "string" ? value.started_at : "", last_used_at: typeof value.last_used_at === "string" ? value.last_used_at : "",
  };
}

/** The private mark of a served row. A row that names a conversation at all is private, whatever else it says (fail safe: drawn marked, never as the room's). */
function readPrivate(row: Record<string, unknown>): ChatPrivate | null {
  const names = row.conversation_id !== undefined && row.conversation_id !== null;
  if (row.private !== true && !names) return null;
  return { conversationId: positiveId(row.conversation_id), parties: readParties(row.parties), withBot: row.with_bot === true };
}

/** A row the page can draw, or null for something that is not a row at all. */
export function readRow(raw: unknown): ChatRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (!wholeNumber(row.seq) || (row.seq as number) < 1 || typeof row.text !== "string") return null;
  const author_kind: ChatAuthorKind = KINDS.includes(row.author_kind as string) ? row.author_kind as ChatAuthorKind : "system";
  return {
    seq: row.seq as number,
    change_seq: wholeNumber(row.change_seq) ? (row.change_seq as number) : 0,
    // An author kind nobody knows is drawn as a system line: no name, no avatar, nothing that looks like a person.
    author_kind,
    author: typeof row.author === "string" ? row.author : null,
    text: row.text,
    // Anything but a plain "not addressed" counts as addressed (the server's own reading).
    addressed: !(row.addressed === 0 || row.addressed === false),
    // A state nobody knows promises nothing: "local" has no status line.
    relay_state: STATES.includes(row.relay_state as string) ? row.relay_state as ChatRelayState : "local",
    created_at: typeof row.created_at === "string" ? row.created_at : "",
    blocks: readBlocks(row.blocks, author_kind),
    attachments: readAttachments(row.attachments),
    ...(author_kind === "companion" && readChatMap(row.map) ? { map: readChatMap(row.map)! } : {}),
    ...(typeof row.audience === "string" ? { audience: row.audience } : {}),
    ...(readQuote(row.reply_to) ? { replyTo: readQuote(row.reply_to)! } : {}),
    ...(readPrivate(row) ? { private: readPrivate(row)! } : {}),
  };
}

function readPage(payload: unknown, key: "changes" | "messages"): ChatPage {
  const body = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const list = Array.isArray(body[key]) ? body[key] as unknown[] : [];
  return {
    rows: list.flatMap((raw) => { const row = readRow(raw); return row ? [row] : []; }),
    hasMore: body.has_more === true,
    cursor: wholeNumber(body.cursor) ? body.cursor as number : 0,
    unread: wholeNumber(body.unread) ? body.unread as number : 0,
    // A site from before the status line sends none: that is no status.
    status: readStatus(body.status),
  };
}

export const CHAT_PAGE = 50;

/** The newest page of the room, oldest first. Its cursor is where `getChatChanges` starts. */
export async function getNewestMessages(): Promise<ChatPage> {
  return readPage(await api<unknown>(`/api/chat/messages?limit=${CHAT_PAGE}`), "messages");
}

/** The page before `before` (a seq). The cursor it carries is NOT adopted by the caller: it is the room's newest. */
export async function getEarlierMessages(before: number): Promise<ChatPage> {
  return readPage(await api<unknown>(`/api/chat/messages?before=${before}&limit=${CHAT_PAGE}`), "messages");
}

/** Rows added or edited after `after` (a change_seq). */
export async function getChatChanges(after: number): Promise<ChatPage> {
  return readPage(await api<unknown>(`/api/chat/changes?after=${after}`), "changes");
}

/** What the site answers when it refuses a reply (D-7): the message answered is not there for this member, or replies are not on. */
export const REPLY_REFUSALS: readonly string[] = ["invalid_reply_to", "reply_not_enabled", "reply_audience_wider"];

/** `conversation_id` is the id the site gave (a private message, S1); the site decides who may read it and refuses one the caller is not a party of (404). */
export async function postChatMessage(input: { text: string; addressed: boolean; client_nonce: string; attachments?: string[]; location?: ChatFix; reply_to_seq?: number; conversation_id?: number }): Promise<ChatRow> {
  const row = readRow(await api<unknown>("/api/chat/messages", { method: "POST", body: JSON.stringify(input) }));
  if (!row) throw new Error("Unreadable chat message");
  return row;
}

// ── Private conversations (S2; the routes are S1's) ────────────────────────────────────────────────────────────────────────
// Off (`web_chat_private` not the literal true) every one of these is a 404 `not_found` from the site; the page makes none of the calls then.

/** Open or find the conversation of these people (the caller is always one; `parties` names the others). 201 new, 200 found. */
export async function openConversation(parties: string[], withBot: boolean): Promise<ChatConversation> {
  const conversation = readConversation(await api<unknown>("/api/chat/conversations", { method: "POST", body: JSON.stringify({ parties, with_bot: withBot }) }));
  if (!conversation) throw new Error("Unreadable conversation");
  return conversation;
}

/** The member's own conversations, most recently used first (the site's order is kept). */
export async function getConversations(): Promise<ChatConversation[]> {
  const body = await api<unknown>("/api/chat/conversations");
  const list = body && typeof body === "object" && Array.isArray((body as Record<string, unknown>).conversations) ? (body as Record<string, unknown>).conversations as unknown[] : [];
  return list.flatMap((raw) => { const conversation = readConversation(raw); return conversation ? [conversation] : []; });
}

export async function postChatRead(seq: number): Promise<number | null> {
  const body = await api<{ unread?: unknown }>("/api/chat/read", { method: "POST", body: JSON.stringify({ seq }) });
  return wholeNumber(body?.unread) ? body.unread as number : null;
}

// ── The room's Bot behavior (spec D11) ───────────────────────────────────────────────────────────────────────────────────
// One three-way setting for how the companion takes part in the room, held by the site and written by an organizer only. `default`:
// "Ask companion" starts on (on is a turn, off is the family only). `judge`: it starts off, and a message sent with it off is read by the
// companion's group judge, which may join in. `quiet`: it starts off, and the companion answers only when it is turned on or named.
// FAIL SAFE, the same rule the site and the relay apply (server/trip-chat.js, control-plane/api/src/relay/web/behavior.ts): absent is
// `default` (a site from before the setting), a value that is present and unknown is `quiet`, the most restrictive.
export const BOT_BEHAVIORS = ["default", "judge", "quiet"] as const;
export type BotBehavior = (typeof BOT_BEHAVIORS)[number];

export function resolveBotBehavior(value: unknown): BotBehavior {
  if (value === undefined || value === null) return "default";
  return value === "default" || value === "judge" || value === "quiet" ? value : "quiet";
}

/**
 * The room's setting. A read that FAILS throws: it is never turned into `default`. The dock keeps the last answer it had (a phone on a bad
 * network that misses one refresh must not move a `quiet` room to ON), and only a dock that has never had an answer reads as `default`
 * (chat-behavior.ts), which is what a site from before the setting, or one that cannot answer, has always been.
 * What the companion DOES is decided by the relay from the site's own value, never by this read.
 */
export async function getBotBehavior(): Promise<BotBehavior> {
  const body = await api<unknown>("/api/chat/settings");
  return resolveBotBehavior(body && typeof body === "object" ? (body as Record<string, unknown>).bot_behavior : undefined);
}

/** Organizers only (the site answers a member 403 `organizer_only`, which throws here). Only one of the three values is ever sent. */
export async function putBotBehavior(value: BotBehavior): Promise<BotBehavior> {
  if (!BOT_BEHAVIORS.includes(value)) throw new Error("Unknown bot behavior");
  const body = await api<unknown>("/api/chat/settings", { method: "PUT", body: JSON.stringify({ bot_behavior: value }) });
  return resolveBotBehavior(body && typeof body === "object" ? (body as Record<string, unknown>).bot_behavior : undefined);
}

/** One nonce per message the person writes: the server stores a message once per author and nonce (AC-9). */
export function newNonce(): string {
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
  return `w-${id}`.slice(0, 64); // the server's pattern: [A-Za-z0-9_.:-]{1,64}
}

// ── The organizer layer (slice S9) ───────────────────────────────────────────────────────────────────────────────────────
// What needs an organizer, as GET /api/chat/organizer derives it (server/trip-chat.js). It is never part of the room: no row, no
// seq, no cursor. A member's browser never calls it (the strip asks only for a signed-in organizer, and the server refuses anyone
// else with 403). Everything is read through a closed shape: an item of a kind this file does not know is dropped, and the browser
// builds each Approve path itself from the kind and an id it has checked, so the server never hands the page a URL.

export type OrganizerItem =
  | { kind: "draft_booking"; id: number; name: string; type: string }
  | { kind: "plan_change"; target: "item"; id: number; phaseId: string; label: string; fields: string[] }
  | { kind: "plan_change"; target: "booking"; id: number; label: string; fields: string[] }
  | { kind: "unanswered"; seq: number; author: string | null; text: string; state: "unanswered" | "expired"; createdAt: string };

export type CompanionStatus = "connected" | "disconnected" | "unknown";
export type OrganizerState = { items: OrganizerItem[]; companion: CompanionStatus; lastPullAt: string | null };

const PHASE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FIELD_NAME = /^[a-z_]{1,32}$/;
const rowId = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null);
const clipText = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");

export function readOrganizerItem(raw: unknown): OrganizerItem | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (item.kind === "draft_booking") {
    const id = rowId(item.id);
    return id ? { kind: "draft_booking", id, name: clipText(item.name, 160), type: clipText(item.type, 32) } : null;
  }
  if (item.kind === "plan_change") {
    const id = rowId(item.id);
    if (!id) return null;
    const fields = Array.isArray(item.fields) ? item.fields.filter((f): f is string => typeof f === "string" && FIELD_NAME.test(f)).slice(0, 12) : [];
    if (item.target === "item") {
      return typeof item.phase_id === "string" && PHASE_ID.test(item.phase_id)
        ? { kind: "plan_change", target: "item", id, phaseId: item.phase_id, label: clipText(item.label, 160), fields } : null;
    }
    if (item.target === "booking") return { kind: "plan_change", target: "booking", id, label: clipText(item.label, 160), fields };
    return null;
  }
  if (item.kind === "unanswered") {
    const seq = rowId(item.seq);
    return seq ? {
      kind: "unanswered", seq, author: typeof item.author === "string" ? item.author : null, text: clipText(item.text, 200),
      state: item.state === "unanswered" ? "unanswered" : "expired", createdAt: clipText(item.created_at, 40),
    } : null;
  }
  return null; // a kind nobody here knows is not drawn
}

export async function getChatOrganizer(): Promise<OrganizerState> {
  const body = ((await api<unknown>("/api/chat/organizer")) ?? {}) as Record<string, unknown>;
  const companion = (body.companion && typeof body.companion === "object" ? body.companion : {}) as Record<string, unknown>;
  return {
    items: (Array.isArray(body.items) ? body.items : []).flatMap((raw) => { const item = readOrganizerItem(raw); return item ? [item] : []; }),
    // Anything but a plain "connected" or "unknown" reads as not connected.
    companion: companion.status === "connected" || companion.status === "unknown" ? companion.status : "disconnected",
    lastPullAt: typeof companion.last_pull_at === "string" ? companion.last_pull_at : null,
  };
}

/** Where Approve goes: the organizer routes that already exist, never a path the server sent. */
export function approvePath(item: OrganizerItem): string | null {
  if (item.kind === "draft_booking") return `/api/bookings/${item.id}/approve`;
  if (item.kind === "plan_change" && item.target === "item") return `/api/phases/${encodeURIComponent(item.phaseId)}/plan/${item.id}/accept-seed`;
  if (item.kind === "plan_change") return `/api/bookings/${item.id}/accept-seed`;
  return null;
}

export async function approveOrganizerItem(item: OrganizerItem): Promise<void> {
  const path = approvePath(item);
  if (!path) throw new Error("Nothing to approve");
  await api<unknown>(path, { method: "POST" });
}

/**
 * One file to the room (S7). XMLHttpRequest, because `fetch` cannot report how much of an upload has gone. The server decides what the
 * file is and whether it may stay: a refusal comes back as an ApiError whose message is the server's code (`file_too_large`,
 * `unsupported_file_type`, `rate_limited`, `too_many_unsent_files`) and whose status is the HTTP status.
 */
export function uploadChatAttachment(file: File, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<UploadedFile> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("file", file, file.name);
    const request = new XMLHttpRequest();
    request.open("POST", runtimeUrl("/api/chat/attachments"));
    const token = tokenStore.get();
    if (token) request.setRequestHeader("Authorization", `Bearer ${token}`);
    request.upload.onprogress = (event) => { if (event.lengthComputable && event.total > 0) onProgress(Math.min(1, event.loaded / event.total)); };
    request.onerror = () => reject(new ApiError("network", 0, {}));
    request.onabort = () => reject(new ApiError("aborted", 0, {}));
    request.onload = () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(request.responseText) as Record<string, unknown>; } catch { /* not JSON */ }
      if (request.status >= 200 && request.status < 300 && typeof body.id === "string" && ATTACHMENT_ID.test(body.id)) {
        onProgress(1);
        resolve({
          id: body.id,
          filename: typeof body.filename === "string" ? body.filename : file.name,
          mime: typeof body.mime === "string" ? body.mime : "application/octet-stream",
          size: wholeNumber(body.size) ? body.size as number : file.size,
        });
        return;
      }
      // A limit says how long to wait (Retry-After, in seconds): the queue (chat-outbox.ts) goes again after it.
      const wait = typeof request.getResponseHeader === "function" ? Number(request.getResponseHeader("Retry-After")) : NaN;
      if (request.status === 429 && Number.isFinite(wait) && wait > 0) body = { ...body, retry_after: wait };
      reject(new ApiError(typeof body.error === "string" ? body.error : `HTTP_${request.status}`, request.status, body));
    };
    signal?.addEventListener("abort", () => request.abort(), { once: true });
    request.send(form);
  });
}

/** The uploader lets go of an upload no message holds (a photo taken off a pending message). Best effort: the server's sweep takes it in any case. */
export async function deleteChatAttachment(id: string): Promise<void> {
  if (!ATTACHMENT_ID.test(id)) return;
  await api<unknown>(`/api/chat/attachments/${id}`, { method: "DELETE" });
}

/**
 * The sender of a private message shares one of its photos to the trip album (S4a; owner, 2026-12-23: "only when the sender chooses to share it").
 * What reaches the album is the photo, never the words. Idempotent: sharing it again answers the same. Refused words, as the site says them:
 * `not_added_to_album` (the album did not take it), `not_author`, `not_private`, `not_a_photo`, and 404 (it is not theirs to share).
 */
export async function shareChatPhotoToAlbum(id: string): Promise<void> {
  if (!ATTACHMENT_ID.test(id)) throw new ApiError("not_found", 404, {});
  const body = await api<{ in_album?: unknown }>(`/api/chat/attachments/${id}/share-to-album`, { method: "POST" });
  if (!body || body.in_album !== true) throw new Error("Unreadable answer");
}

/** A file's bytes, through the member route (the Authorization header cannot ride an <img src>, so the page fetches and shows a blob). */
export async function fetchChatAttachment(id: string): Promise<Blob> {
  if (!ATTACHMENT_ID.test(id)) throw new ApiError("not_found", 404, {});
  const headers = new Headers();
  const token = tokenStore.get();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(runtimeUrl(`/api/chat/attachments/${id}`), { headers });
  if (!response.ok) throw new ApiError(`HTTP_${response.status}`, response.status, {});
  return response.blob();
}
