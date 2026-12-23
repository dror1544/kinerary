// The room's state in the browser: what has been read, what is still being sent, and how it follows the server.
//
// One React Query entry, ['chat', 'room'], mounted whenever the trip's `web_chat` switch is on and a member is signed in
// (not only while the dock is open: the button's badge and the new-message card need it closed too). The live stream's
// `chat` revision invalidates ['chat'] (live-updates.ts); the query then asks for `changes?after=<cursor>` and merges
// what it gets, so a new message never reloads the room.
//
//  - The cursor comes from the first page and from `changes`, and nowhere else. A "load earlier" page carries the room's
//    NEWEST change_seq; taking it would skip every update that has not been fetched yet.
//  - Rows are keyed by `seq`. `changes` hands back an edited row again, and a live refetch can deliver a member's own row
//    before the POST that wrote it has answered (a row carries no nonce), so the same message arriving twice is normal.
//  - The unread badge is whatever the server last said (`changes`, `messages`, the answer to `read`). Reading does not move
//    the `chat` revision, so no event would correct it.
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";
import { CLAIM_REFRESH_MS, STALL_MS, UploadQueue, isRefusalCode, type UploadJob } from "./chat-outbox";
import { KEEP_MS, outboxScope, outboxStore, type StoredFile } from "./chat-outbox-store";
import { rememberPreview } from "./chat-previews";
import {
  REPLY_REFUSALS, deleteChatAttachment, getChatChanges, getEarlierMessages, getNewestMessages, newNonce, postChatMessage, postChatRead,
  type ChatFix, type ChatPage, type ChatRow, type ChatStatus, type RoomStatusKey, type UploadedFile,
} from "./chat-api";

/** A message this browser has written and the server has not yet answered for. */
export type Outgoing = {
  nonce: string;
  text: string;
  addressed: boolean;
  /** The file this message claims (S7; one photo is one message). Set when the message is posted, or at once for one that was already up when the chat was opened again: before that it is still going up (`jobs`). */
  files: UploadedFile[];
  /** The upload job (chat-outbox.ts) of the file this message waits for. Never more than one: each photo stands on its own. */
  jobs: string[];
  /** The send this message came from: the words of a send go with the first of its photos that is posted. */
  group: string;
  /** The order the photos were picked in, across sends (what the browser's storage sorts by). */
  order: number;
  /** Came back from the browser's storage after a reload or a killed app: the row says it is being resumed. */
  resumed?: boolean;
  /** When the server stored the file (browser clock): a file older than CLAIM_REFRESH_MS is not claimed from a stored id, it is gone. */
  uploadedAt?: number;
  /** `uploading` while its files go up or an earlier message has not been posted yet, `sending` until the server answers; `failed` keeps the text for another try. */
  status: "uploading" | "sending" | "failed";
  /** The message this one replies to (D-7), by seq. Every message of a send carries it (a send of three photos is three replies), so it survives the words moving between them, a retry and a reload. */
  replyTo?: number;
  /** The private conversation this message is for (S2), by the id the site gave. Every message of a send carries it, it is kept in the outbox record across a reload, and it is sent exactly as it is: nothing here infers an audience. */
  conversationId?: number;
  /** Why it failed: too many messages in a minute, the nonce was taken by another message, the network, a file that did not go up, files the server no longer holds, or the message it replies to is not there for this member (`reply`: "Send without the quote" or remove), or the private conversation is no longer there for this member (`private`: remove only: it is never offered to the room instead). */
  why?: "rate" | "nonce" | "network" | "upload" | "attachments" | "reply" | "private";
  /** The newest seq when it was written: a row of mine with this text and a later seq IS this message. */
  afterSeq: number;
  created_at: string;
};

/** The room's status line as the browser holds it: the key, and the moment (browser clock) it stops being true. */
export type RoomStatus = { key: RoomStatusKey; until: number } | null;

/** Adopts the server's status, which says how long is left: the browser counts it down itself, because a read never moves the revision. */
export function statusFrom(page: ChatStatus, now: number = Date.now()): RoomStatus {
  return page ? { key: page.key, until: now + page.secondsLeft * 1000 } : null;
}

export type RoomState = {
  rows: ChatRow[]; // oldest first
  cursor: number;
  hasEarlier: boolean;
  unread: number;
  outgoing: Outgoing[];
  /** The newest row somebody else wrote that arrived after the first load: the new-message card shows it. */
  incoming: ChatRow | null;
  /** The room's status line, or null: "the companion is checking" is drawn from this on the asker's own row. */
  status: RoomStatus;
};

export const ROOM_KEY = ["chat", "room"] as const;
const CHANGE_PAGES = 10; // pages of changes followed in one refetch before the room is reloaded from its newest page

export function upsertRows(rows: ChatRow[], incoming: ChatRow[], replace: boolean): ChatRow[] {
  const bySeq = new Map(rows.map((row) => [row.seq, row]));
  for (const row of incoming) if (replace || !bySeq.has(row.seq)) bySeq.set(row.seq, row);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * A message of mine is only the pending one once it has been POSTed: one that still waits for its files (or for an earlier message)
 * has not been written, so a row with the same words is another message and must not settle it.
 */
const mayBeSettled = (entry: Outgoing) => entry.status === "sending" || (entry.status === "failed" && entry.why !== "upload");
const sameFiles = (row: ChatRow, entry: Outgoing) => row.attachments.length === entry.files.length && entry.files.every((file) => row.attachments.some((a) => a.id === file.id));

/** The first write of a message is mine, the same text with a later seq: the pending copy is no longer needed. */
function settleOutgoing(outgoing: Outgoing[], rows: ChatRow[], me: string | undefined): Outgoing[] {
  if (!me) return outgoing;
  let left = outgoing;
  const used = new Set<number>();
  for (const pending of outgoing) {
    if (!mayBeSettled(pending)) continue;
    const match = rows.find((row) => row.author_kind === "member" && row.author === me && row.text === pending.text.trim()
      && sameFiles(row, pending) && (row.private?.conversationId ?? null) === (pending.conversationId ?? null) && !row.private === !pending.conversationId
      && row.seq > pending.afterSeq && !used.has(row.seq));
    if (match) { used.add(match.seq); left = left.filter((entry) => entry !== pending); }
  }
  return left;
}

export function applyChanges(state: RoomState, changed: ChatRow[], cursor: number, unread: number, me: string | undefined, status: RoomStatus = null): RoomState {
  const known = new Set(state.rows.map((row) => row.seq));
  const fresh = changed.filter((row) => !known.has(row.seq) && row.author_kind !== "system" && !(row.author_kind === "member" && row.author === me));
  return {
    ...state,
    rows: upsertRows(state.rows, changed, true),
    cursor: Math.max(state.cursor, cursor),
    unread,
    outgoing: settleOutgoing(state.outgoing, changed, me),
    incoming: fresh.length ? fresh[fresh.length - 1]! : state.incoming,
    // The newest answer of the server wins, including "none": that is how a cleared line goes.
    status,
  };
}

function firstState(page: ChatPage): RoomState {
  return { rows: upsertRows([], page.rows, true), cursor: page.cursor, hasEarlier: page.hasMore, unread: page.unread, outgoing: [], incoming: null, status: statusFrom(page.status) };
}

const permanent = (error: unknown) => error instanceof ApiError && [401, 403, 404, 409].includes(error.status);

/** `tripKey`: what tells this trip's site from another's in the browser's storage (its address). */
export function useChatRoom({ enabled, me, tripKey }: { enabled: boolean; me?: string; tripKey?: string }) {
  const client = useQueryClient();
  const [off, setOff] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const busy = useRef(false);
  const read = useRef(0);

  const patch = useCallback((change: (state: RoomState) => RoomState) => {
    client.setQueryData<RoomState>(ROOM_KEY, (state) => (state ? change(state) : state));
  }, [client]);
  const noteFailure = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 409 && error.message === "feature_off") setOff(true);
  }, []);

  const query = useQuery<RoomState>({
    queryKey: ROOM_KEY,
    enabled: enabled && !off,
    retry: (count, error) => !permanent(error) && count < 2,
    queryFn: async () => {
      try {
        const before = client.getQueryData<RoomState>(ROOM_KEY);
        if (!before) return firstState(await getNewestMessages());
        let cursor = before.cursor;
        let unread = before.unread;
        let status: RoomStatus = before.status ?? null;
        const collected: ChatRow[] = [];
        for (let page = 0; page < CHANGE_PAGES; page += 1) {
          const batch = await getChatChanges(cursor);
          collected.push(...batch.rows);
          cursor = batch.cursor;
          unread = batch.unread;
          status = statusFrom(batch.status);
          if (!batch.hasMore) {
            return applyChanges(client.getQueryData<RoomState>(ROOM_KEY) ?? before, collected, cursor, unread, me, status);
          }
        }
        // Far behind (a long sleep): start again from the newest page, keeping what is still being sent.
        const fresh = firstState(await getNewestMessages());
        return { ...fresh, outgoing: (client.getQueryData<RoomState>(ROOM_KEY) ?? before).outgoing };
      } catch (error) {
        noteFailure(error);
        throw error;
      }
    },
  });

  const loadEarlier = useCallback(async () => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    if (!state || !state.hasEarlier || busy.current || !state.rows.length) return;
    busy.current = true;
    setLoadingEarlier(true);
    try {
      const page = await getEarlierMessages(state.rows[0]!.seq);
      patch((current) => ({ ...current, rows: upsertRows(current.rows, page.rows, false), hasEarlier: page.hasMore }));
    } catch (error) {
      noteFailure(error);
    } finally {
      busy.current = false;
      setLoadingEarlier(false);
    }
  }, [client, patch, noteFailure]);

  const markRead = useCallback(async (seq: number) => {
    if (seq <= read.current) return;
    read.current = seq;
    try {
      const unread = await postChatRead(seq);
      if (unread !== null) patch((current) => ({ ...current, unread }));
    } catch (error) {
      read.current = 0; // not marked: try again at the next chance
      noteFailure(error);
    }
  }, [patch, noteFailure]);

  // ── Sending: a message is written at once and posted when it can be ──────────────────────────────────────────────────────────
  // Each photo (any file) stands on its own: a send of N photos is N messages. Each shows in the room at once as the member's own pending
  // row, goes up in the background (chat-outbox.ts) and is POSTed as soon as ITS file is up, in the order the photos were picked and
  // behind the message before it (one still going up holds the ones after it; one that failed does not). The words go with the first photo
  // that is posted; with no photo they are an ordinary message. A photo that fails shows "try again / remove" on its own row and holds
  // nobody back.
  //
  // What must survive a reload or a killed app is kept in the browser's storage (chat-outbox-store.ts), and written BEFORE the step it
  // protects: a photo's bytes at send time, its id the moment its upload ends (the bytes are dropped in the same write), the words with the
  // photo they were bound to before that photo is POSTed. A record goes only after the server answered. The nonce is made once, at send
  // time, and kept: posting the same message again after a reload is answered with the stored row, never a second message.
  // When the chat opens again (page load, and whenever the page returns to the screen) `resume` posts what is up, uploads again from the
  // first byte what was not (the server has no chunked upload), and shows the rows as "Resuming n photos…".
  const queue = useRef<UploadQueue | null>(null);
  if (!queue.current) queue.current = new UploadQueue();
  const uploads = queue.current;
  // An upload nobody will claim is let go of at the server (best effort: its sweep takes it in a day in any case).
  uploads.onForget = (file) => { void deleteChatAttachment(file.id).catch(() => {}); };
  // React's development double-mount runs the cleanup once between two mounts: the queue is reopened, not rebuilt.
  useEffect(() => { uploads.reopen(); return () => uploads.dispose(); }, [uploads]);
  /** The location a send asks for, taken when its first message is POSTed (a fix is only good for two minutes: not when the button was pressed). Once per send. */
  const fixes = useRef(new Map<string, () => Promise<ChatFix | undefined>>());
  /** Messages whose file was already uploaded again once after the server said it no longer held it. */
  const refreshed = useRef(new Set<string>());
  /** Photos that are in the room as "sending" and when that began (a request the system froze never answers: the page asks again when it is back). */
  const sendingSince = useRef(new Map<string, number>());
  /** Messages this page has had the server answer for: a record read from storage a moment later is not one to post again. */
  const posted = useRef(new Set<string>());
  /** Messages waiting out a "too many messages" answer. */
  const rateWaits = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; tries: number }>());
  /** Photos that came back from storage and could not be sent: the room says so. */
  const [lost, setLost] = useState(0);
  const scope = me ? outboxScope(tripKey ?? "", me) : null;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const advanceRef = useRef<() => void>(() => {});
  const syncRef = useRef<() => void>(() => {});
  useEffect(() => () => { for (const wait of rateWaits.current.values()) clearTimeout(wait.timer); rateWaits.current.clear(); }, []);

  const setStatus = useCallback((nonce: string, change: Partial<Outgoing>) => {
    patch((current) => ({ ...current, outgoing: current.outgoing.map((pending) => pending.nonce === nonce ? { ...pending, ...change } : pending) }));
  }, [patch]);

  /** The record that keeps `entry` across a reload, or null when there is nothing to keep (words only; a photo the server refuses for what it is). */
  const recordOf = useCallback((entry: Outgoing, owner: string): StoredFile | null => {
    const job = entry.jobs.length === 1 ? uploads.get(entry.jobs[0]!) : undefined;
    const base = { id: entry.nonce, trip: tripKey ?? "", scope: owner, group: entry.group, order: entry.order, text: entry.text, addressed: entry.addressed, createdAt: entry.created_at, savedAt: Date.now(), ...(entry.replyTo ? { replyTo: entry.replyTo } : {}), ...(entry.conversationId ? { conversationId: entry.conversationId } : {}) };
    if (job) {
      if (job.status === "failed" && isRefusalCode(job.error)) return null; // too large, empty, the wrong kind: the same bytes get the same answer
      if (job.status === "done" && job.uploaded) return { ...base, name: job.name, type: job.file.type, size: job.size, uploaded: job.uploaded, uploadedAt: job.uploadedAt };
      return { ...base, name: job.name, type: job.file.type, size: job.size, blob: job.file };
    }
    const file = entry.files[0];
    if (file && entry.files.length === 1) return { ...base, name: file.filename, type: file.mime, size: file.size, uploaded: file, uploadedAt: entry.uploadedAt };
    return null;
  }, [uploads, tripKey]);

  const written = useRef(new Map<string, string>());
  const writtenScope = useRef<string | null>(null);
  /** Makes the browser's storage say what the room says: a record for each photo that is waiting, none for one that is gone. */
  const sync = useCallback(() => {
    const store = outboxStore();
    const owner = scopeRef.current;
    if (!store.available || !owner) return;
    if (writtenScope.current !== owner) { written.current.clear(); writtenScope.current = owner; }
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    if (!state) return;
    const live = new Set<string>();
    for (const entry of state.outgoing) {
      const record = recordOf(entry, owner);
      if (!record) continue;
      live.add(entry.nonce);
      const mark = `${record.text}|${record.addressed}|${record.group}|${record.order}|${record.uploaded?.id ?? "bytes"}|${record.uploadedAt ?? ""}|${record.replyTo ?? ""}|${record.conversationId ?? ""}`;
      if (written.current.get(entry.nonce) === mark) continue;
      written.current.set(entry.nonce, mark);
      void store.put(record);
    }
    for (const nonce of [...written.current.keys()]) {
      if (live.has(nonce)) continue;
      written.current.delete(nonce);
      void store.remove(nonce);
    }
  }, [client, recordOf]);
  syncRef.current = sync;

  /** A photo that will not be posted from this page (taken off): let the queue, and with it the server, go of it. */
  const forgetFile = useCallback((entry: Outgoing) => {
    if (entry.status === "sending") return;
    for (const key of entry.jobs) uploads.release(key); // tells the queue's `onForget` if it was up
    if (!entry.jobs.length) for (const file of entry.files) void deleteChatAttachment(file.id).catch(() => {});
  }, [uploads]);

  /** `fix`: the location being taken for this send (S11). Awaited here, after the message is already on screen as "sending". */
  const deliver = useCallback(async (entry: Outgoing): Promise<void> => {
    sendingSince.current.set(entry.nonce, Date.now());
    try {
      // Only the first message of a send carries a location (S11): the fix is taken for it, and neither another photo of the send nor a retry resends one.
      const takeFix = fixes.current.get(entry.group);
      fixes.current.delete(entry.group);
      const location = entry.addressed && takeFix ? await takeFix() : undefined;
      // What this message is has been written down before it is posted, so a page that dies in the next second finds the same message, the same nonce.
      if (entry.files.length) await Promise.race([outboxStore().flush(), new Promise<void>((resolve) => setTimeout(resolve, 1500))]);
      const row = await postChatMessage({
        text: entry.text, addressed: entry.addressed, client_nonce: entry.nonce,
        ...(entry.files.length ? { attachments: entry.files.map((file) => file.id) } : {}),
        ...(location ? { location } : {}),
        ...(entry.replyTo ? { reply_to_seq: entry.replyTo } : {}),
        ...(entry.conversationId ? { conversation_id: entry.conversationId } : {}),
      });
      sendingSince.current.delete(entry.nonce);
      rateWaits.current.delete(entry.nonce);
      posted.current.add(entry.nonce);
      // The pictures this browser sent are shown from its own copies (no second download, no flash when the pending row becomes the real one).
      entry.jobs.forEach((key, index) => {
        const job = uploads.get(key);
        if (job && entry.files[index]) rememberPreview(entry.files[index]!.id, job.preview);
        uploads.release(key, true);
      });
      patch((current) => ({
        ...current,
        rows: upsertRows(current.rows, [row], true),
        outgoing: current.outgoing.filter((pending) => pending.nonce !== entry.nonce),
      }));
      syncRef.current(); // the record goes now that the server has answered
      advanceRef.current(); // the message after this one was waiting for it
    } catch (error) {
      sendingSince.current.delete(entry.nonce);
      noteFailure(error);
      const live = client.getQueryData<RoomState>(ROOM_KEY)?.outgoing.find((pending) => pending.nonce === entry.nonce);
      if (!live) return; // taken off while it was being sent
      if (error instanceof ApiError && error.status === 400 && error.message === "invalid_attachments") {
        // The server no longer holds the file this message names (it waited past the claim window, or was swept): upload it again, once, from the photo.
        if (entry.jobs.length && !refreshed.current.has(entry.nonce)) {
          refreshed.current.add(entry.nonce);
          for (const key of entry.jobs) uploads.refresh(key);
          setStatus(entry.nonce, { status: "uploading", files: [], why: undefined });
          advanceRef.current();
          return;
        }
        // Came back from storage as an id alone and the server does not hold it: there is nothing to upload again. Said, not hidden.
        if (!entry.jobs.length && entry.resumed) {
          patch((current) => ({ ...current, outgoing: current.outgoing.filter((pending) => pending.nonce !== entry.nonce) }));
          setLost((count) => count + 1);
          syncRef.current();
          advanceRef.current();
          return;
        }
      }
      // A limit on messages (many photos in a burst) is waited out for a photo, not shown as a failure; words alone still ask for a tap.
      if (error instanceof ApiError && error.status === 429 && entry.files.length) {
        const tries = (rateWaits.current.get(entry.nonce)?.tries ?? 0) + 1;
        if (tries <= RATE_TRIES) {
          const said = Number(error.payload?.retry_after);
          const wait = Math.min(RATE_MAX_MS, Number.isFinite(said) && said > 0 ? said * 1000 : RATE_FALLBACK_MS);
          const timer = setTimeout(() => {
            const still = client.getQueryData<RoomState>(ROOM_KEY)?.outgoing.find((pending) => pending.nonce === entry.nonce);
            if (still && still.status === "sending") void deliver(still);
          }, wait);
          rateWaits.current.set(entry.nonce, { timer, tries });
          return; // stays "sending", and holds the ones after it: they would only be refused too
        }
        rateWaits.current.delete(entry.nonce);
      }
      // A private message the site will not take (the conversation is not there for this member, the switch went off, an organizer turned private
      // conversations off): trying again says the same, and it is never offered to the room instead. Its own failure, with Remove only.
      const refusedPrivate = Boolean(entry.conversationId) && error instanceof ApiError && (error.status === 404 || (error.status === 409 && error.message === "private_chats_off"));
      const why = refusedPrivate ? "private" : error instanceof ApiError
        ? (error.status === 429 ? "rate" : error.status === 409 && error.message === "client_nonce_in_use" ? "nonce"
          : error.status === 400 && error.message === "invalid_attachments" ? "attachments"
          // The site will not take the reply (the message is not there for this member, or replies are off): trying again says the same, so it is its own failure.
          : error.status === 400 && REPLY_REFUSALS.includes(error.message) ? "reply" : "network")
        : "network";
      setStatus(entry.nonce, { status: "failed", why });
      advanceRef.current();
    }
  }, [patch, noteFailure, setStatus, uploads, client]);

  /**
   * Moves the messages along: an entry whose file is up and that has no message before it still going up or being sent is posted;
   * one whose file failed shows as failed (and holds nobody back); a file that has waited too long is uploaded again first. The words of
   * a send move to the next photo when the first one failed, so they are posted with the first photo that is.
   */
  const advance = useCallback(() => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    if (!state || !state.outgoing.length) return;
    let blocked = false;
    const ready: Outgoing[] = [];
    const result: Outgoing[] = [];
    for (const entry of state.outgoing) {
      if (entry.status === "sending") { blocked = true; result.push(entry); continue; }
      const waiting = entry.status === "uploading" || (entry.status === "failed" && entry.why === "upload");
      if (!waiting) { result.push(entry); continue; }
      const jobs = entry.jobs.map((key) => uploads.get(key)).filter((job): job is UploadJob => Boolean(job));
      // Nothing to send and nothing written (the file was taken off): there is no message any more, and an empty one is never posted.
      if (!entry.text.trim() && !jobs.length && !entry.files.length) continue;
      if (jobs.some((job) => job.status === "failed")) { result.push(entry.status === "failed" && entry.why === "upload" ? entry : { ...entry, status: "failed", why: "upload" }); continue; }
      const back: Outgoing = entry.status === "failed" ? { ...entry, status: "uploading", why: undefined } : entry;
      if (jobs.some((job) => job.status !== "done")) { blocked = true; result.push(back); continue; }
      if (blocked) { result.push(back); continue; }
      // The file is up and nothing before it is waiting. A file the server may have forgotten is uploaded again before the claim.
      const stale = jobs.filter((job) => job.uploadedAt !== undefined && Date.now() - job.uploadedAt > CLAIM_REFRESH_MS);
      if (stale.length) { for (const job of stale) uploads.refresh(job.key); blocked = true; result.push(back); continue; }
      let sending: Outgoing = { ...back, files: entry.jobs.length ? jobs.map((job) => job.uploaded!) : entry.files, status: "sending", why: undefined };
      if (!sending.text.trim()) {
        // The words of this send are on a photo before this one that did not go up: they ride with the first photo that is posted.
        let holder = -1;
        for (let at = result.length - 1; at >= 0 && holder < 0; at -= 1) {
          const earlier = result[at]!;
          if (earlier.group === sending.group && earlier.text.trim() && earlier.status === "failed" && earlier.why === "upload" && earlier.jobs.length > 0) holder = at;
        }
        if (holder >= 0) { sending = { ...sending, text: result[holder]!.text }; result[holder] = { ...result[holder]!, text: "" }; }
      }
      blocked = true;
      ready.push(sending);
      result.push(sending);
    }
    if (result.length !== state.outgoing.length || result.some((entry, index) => entry !== state.outgoing[index])) patch((current) => ({ ...current, outgoing: result }));
    syncRef.current(); // written before the network step it protects
    for (const entry of ready) void deliver(entry);
  }, [client, patch, deliver, uploads]);
  advanceRef.current = advance;
  // Every change of an upload (a file done, one failed) may let a message go.
  useEffect(() => uploads.subscribe(() => advanceRef.current()), [uploads]);

  /**
   * Write a message: it shows at once and is settled by the server's answer. `jobs` are the files of the composer (chat-outbox.ts),
   * still going up or already up; `files` are uploads already made. Each is a message of its own, the words on the first; with no file it
   * is the words alone. `fix` is the location being asked for (S11): a function is called when the first of them is posted, and only an
   * addressed message ever uses it.
   */
  const send = useCallback((text: string, addressed: boolean, extras: { files?: UploadedFile[]; jobs?: string[]; replyTo?: number; conversationId?: number; fix?: Promise<ChatFix | undefined> | (() => Promise<ChatFix | undefined>) } = {}) => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    const files = extras.files ?? [];
    const jobs = extras.jobs ?? [];
    if (!state || (!text.trim() && !files.length && !jobs.length)) return;
    const group = newNonce();
    const afterSeq = state.rows.length ? state.rows[state.rows.length - 1]!.seq : 0;
    const created_at = new Date().toISOString();
    const base = Date.now() * 100;
    const parts: Array<Pick<Outgoing, "files" | "jobs">> = [...files.map((file) => ({ files: [file], jobs: [] as string[] })), ...jobs.map((key) => ({ files: [] as UploadedFile[], jobs: [key] }))];
    const entries: Outgoing[] = (parts.length ? parts : [{ files: [], jobs: [] }]).map((part, index) => ({
      nonce: newNonce(), text: index === 0 ? text : "", addressed, ...part, group, order: base + index, status: "uploading", afterSeq, created_at,
      ...(extras.replyTo ? { replyTo: extras.replyTo } : {}),
      ...(extras.conversationId ? { conversationId: extras.conversationId } : {}),
    }));
    if (extras.fix) { const fix = extras.fix; fixes.current.set(group, typeof fix === "function" ? fix : () => fix); }
    patch((current) => ({ ...current, outgoing: [...current.outgoing, ...entries] }));
    advance();
  }, [client, patch, advance]);

  /** Try a failed message again. The same nonce is safe (a stored message is returned, not stored twice), except when
   *  the server says that nonce belongs to another message: then it is a new message with a new nonce. A message whose file did not
   *  go up tries that file again. */
  const retry = useCallback((nonce: string) => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    const entry = state?.outgoing.find((pending) => pending.nonce === nonce);
    if (!entry) return;
    if (entry.why === "upload" || entry.why === "attachments") {
      for (const key of entry.jobs) { const job = uploads.get(key); if (job?.status === "failed") uploads.retry(key); else if (entry.why === "attachments" && job) uploads.refresh(key); }
      setStatus(nonce, { status: "uploading", why: undefined, files: [] });
      advance();
      return;
    }
    const next: Outgoing = { ...entry, nonce: entry.why === "nonce" ? newNonce() : entry.nonce, status: "sending", why: undefined };
    patch((current) => ({ ...current, outgoing: current.outgoing.map((pending) => pending.nonce === nonce ? next : pending) }));
    syncRef.current();
    void deliver(next);
  }, [client, patch, deliver, advance, setStatus, uploads]);

  /** A message whose reply the site refused: send it again as an ordinary message (the same nonce is safe: nothing was stored). */
  const dropReply = useCallback((nonce: string) => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    const entry = state?.outgoing.find((pending) => pending.nonce === nonce);
    if (!entry) return;
    const { replyTo: _dropped, ...rest } = entry;
    const next: Outgoing = { ...rest, status: "sending", why: undefined };
    patch((current) => ({ ...current, outgoing: current.outgoing.map((pending) => pending.nonce === nonce ? next : pending) }));
    syncRef.current();
    void deliver(next);
  }, [client, patch, deliver]);

  const discard = useCallback((nonce: string) => {
    const entry = client.getQueryData<RoomState>(ROOM_KEY)?.outgoing.find((pending) => pending.nonce === nonce);
    const wait = rateWaits.current.get(nonce);
    if (wait) { clearTimeout(wait.timer); rateWaits.current.delete(nonce); }
    patch((current) => {
      // The words of a send stay with the next of its photos that is still to go, not with the photo that was taken off.
      const outgoing = current.outgoing.filter((pending) => pending.nonce !== nonce);
      const next = entry && entry.text.trim() ? outgoing.findIndex((pending) => pending.group === entry.group && pending.status !== "sending" && !pending.text.trim()) : -1;
      return { ...current, outgoing: next >= 0 ? outgoing.map((pending, index) => index === next ? { ...pending, text: entry!.text } : pending) : outgoing };
    });
    if (entry) forgetFile(entry);
    syncRef.current();
    advance();
  }, [client, patch, advance, forgetFile]);

  /** Take the file off a message that has not been posted (one that failed to upload, or that was picked by mistake). */
  const removeFile = useCallback((nonce: string, key: string) => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    const entry = state?.outgoing.find((pending) => pending.nonce === nonce);
    if (!entry || entry.status === "sending") return;
    // A photo's message is the photo: taking the photo off takes the message off, and its words go to the next photo of the send. Words with
    // no other photo behind them are kept as a message of their own, as before.
    const later = state!.outgoing.some((pending) => pending.group === entry.group && pending.nonce !== nonce && pending.status !== "sending");
    if (!entry.text.trim() || later) { discard(nonce); return; }
    patch((current) => ({ ...current, outgoing: current.outgoing.map((pending) => pending.nonce === nonce ? { ...pending, jobs: pending.jobs.filter((job) => job !== key), files: [] } : pending) }));
    uploads.release(key);
    syncRef.current();
    advance();
  }, [client, patch, advance, discard, uploads]);

  // ── Coming back: what the browser kept is put back in the room ───────────────────────────────────────────────────────────────
  const resuming = useRef(false);
  const again = useRef(false);
  const resume = useCallback(async () => {
    const store = outboxStore();
    const owner = scopeRef.current;
    if (!owner || !store.available || !client.getQueryData<RoomState>(ROOM_KEY)) return;
    if (resuming.current) { again.current = true; return; }
    resuming.current = true;
    try {
      await store.removeOthers(tripKey ?? "", owner); // another member's photos, or another trip's, are not this member's to see or to post
      const records = (await store.list(owner)).sort((a, b) => a.order - b.order);
      const state = client.getQueryData<RoomState>(ROOM_KEY);
      if (!state || scopeRef.current !== owner) return;
      const known = new Set(state.outgoing.map((entry) => entry.nonce));
      const back: Outgoing[] = [];
      let dropped = 0;
      const now = Date.now();
      for (const record of records) {
        if (known.has(record.id)) continue;
        if (posted.current.has(record.id)) { void store.remove(record.id); continue; }
        const base = { nonce: record.id, text: record.text, addressed: record.addressed, group: record.group, order: record.order, status: "uploading" as const, afterSeq: 0, created_at: record.createdAt, resumed: true, ...(record.replyTo ? { replyTo: record.replyTo } : {}), ...(record.conversationId ? { conversationId: record.conversationId } : {}) };
        // A record that names a conversation with something that is not an id the site could have given is not posted at all: it could only become the room's.
        if (record.conversationId !== undefined && !(Number.isSafeInteger(record.conversationId) && record.conversationId >= 1)) { dropped += 1; void store.remove(record.id); continue; }
        if (now - record.savedAt > KEEP_MS) { dropped += 1; void store.remove(record.id); continue; }
        if (record.uploaded) {
          // Up, and only its id was kept. Older than the server's claim window it cannot be claimed and there are no bytes to send again.
          if (record.uploadedAt === undefined || now - record.uploadedAt > CLAIM_REFRESH_MS) { dropped += 1; void store.remove(record.id); continue; }
          back.push({ ...base, files: [record.uploaded], jobs: [], uploadedAt: record.uploadedAt });
        } else if (record.blob) {
          const file = new File([record.blob], record.name, { type: record.type });
          back.push({ ...base, files: [], jobs: [uploads.add(file).key] });
        } else { dropped += 1; void store.remove(record.id); }
      }
      if (back.length) patch((current) => ({ ...current, outgoing: [...back, ...current.outgoing.filter((entry) => !back.some((restored) => restored.nonce === entry.nonce))] }));
      if (dropped) setLost((count) => count + dropped);
      advanceRef.current();
    } finally {
      resuming.current = false;
      if (again.current) { again.current = false; void resume(); }
    }
  }, [client, patch, uploads, tripKey]);

  const hasRoom = Boolean(query.data);
  // The chat opens (the page loaded, the dock mounted, the member known): the photos that were waiting come back.
  useEffect(() => { if (hasRoom && scope) void resume(); }, [hasRoom, scope, resume]);
  // The page returns to the screen (a locked phone unlocked, the app switched back to): what the system froze is started again.
  useEffect(() => {
    const wake = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      uploads.recover();
      const state = client.getQueryData<RoomState>(ROOM_KEY);
      const now = Date.now();
      for (const entry of state?.outgoing ?? []) {
        // A request the system froze never answers: ask again with the same nonce (a stored message is returned, not stored twice).
        if (entry.status === "sending" && !rateWaits.current.has(entry.nonce) && now - (sendingSince.current.get(entry.nonce) ?? now) > STALL_MS) void deliver(entry);
        else if (entry.status === "failed" && entry.why === "network" && entry.files.length) retry(entry.nonce);
      }
      void resume();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    return () => { document.removeEventListener("visibilitychange", wake); window.removeEventListener("pageshow", wake); };
  }, [client, uploads, deliver, retry, resume]);

  const dismissLost = useCallback(() => setLost(0), []);

  return { state: off ? undefined : query.data, off, loadingEarlier, loadEarlier, markRead, send, retry, dropReply, discard, removeFile, uploads, lost, dismissLost };
}

/** Photos in a burst can reach the server's limit on messages (30 a minute): wait it out this many times before it is the member's problem. */
const RATE_TRIES = 6;
const RATE_FALLBACK_MS = 5_000;
const RATE_MAX_MS = 30_000;
