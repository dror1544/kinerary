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
import { CLAIM_REFRESH_MS, UploadQueue } from "./chat-outbox";
import { rememberPreview } from "./chat-previews";
import {
  getChatChanges, getEarlierMessages, getNewestMessages, newNonce, postChatMessage, postChatRead,
  type ChatFix, type ChatPage, type ChatRow, type ChatStatus, type RoomStatusKey, type UploadedFile,
} from "./chat-api";

/** A message this browser has written and the server has not yet answered for. */
export type Outgoing = {
  nonce: string;
  text: string;
  addressed: boolean;
  /** The files this message claims (S7). Set when the message is posted: before that they are still going up (`jobs`). */
  files: UploadedFile[];
  /** The upload jobs (chat-outbox.ts) of the files this message waits for, in the order they were picked. */
  jobs: string[];
  /** `uploading` while its files go up or an earlier message has not been posted yet, `sending` until the server answers; `failed` keeps the text for another try. */
  status: "uploading" | "sending" | "failed";
  /** Why it failed: too many messages in a minute, the nonce was taken by another message, the network, a file that did not go up, or files the server no longer holds. */
  why?: "rate" | "nonce" | "network" | "upload" | "attachments";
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

/** The first write of a message is mine, the same text with a later seq: the pending copy is no longer needed. */
function settleOutgoing(outgoing: Outgoing[], rows: ChatRow[], me: string | undefined): Outgoing[] {
  if (!me) return outgoing;
  let left = outgoing;
  const used = new Set<number>();
  for (const pending of outgoing) {
    if (!mayBeSettled(pending)) continue;
    const match = rows.find((row) => row.author_kind === "member" && row.author === me && row.text === pending.text.trim()
      && row.attachments.length === pending.files.length && row.seq > pending.afterSeq && !used.has(row.seq));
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

export function useChatRoom({ enabled, me }: { enabled: boolean; me?: string }) {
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
  // A message with files shows in the room immediately as the member's own pending row (the pictures from their own files); its
  // files go up in the background (chat-outbox.ts) and it is POSTed when they are all up. Messages are posted in the order they were
  // sent: one waits for the one before it, unless that one failed (a failure never holds up what came after). A reload loses what has
  // not been posted.
  const queue = useRef<UploadQueue | null>(null);
  if (!queue.current) queue.current = new UploadQueue();
  const uploads = queue.current;
  // React's development double-mount runs the cleanup once between two mounts: the queue is reopened, not rebuilt.
  useEffect(() => { uploads.reopen(); return () => uploads.dispose(); }, [uploads]);
  /** The location a message asks for, taken when the message is POSTed (a fix is only good for two minutes: not when the button was pressed). */
  const fixes = useRef(new Map<string, () => Promise<ChatFix | undefined>>());
  /** Messages whose files were already uploaded again once after the server said it no longer held them. */
  const refreshed = useRef(new Set<string>());

  const advanceRef = useRef<() => void>(() => {});

  const setStatus = useCallback((nonce: string, change: Partial<Outgoing>) => {
    patch((current) => ({ ...current, outgoing: current.outgoing.map((pending) => pending.nonce === nonce ? { ...pending, ...change } : pending) }));
  }, [patch]);

  /** `fix`: the location being taken for this message (S11). Awaited here, after the message is already on screen as "sending". */
  const deliver = useCallback(async (entry: Outgoing) => {
    try {
      // Only the first try carries a location (S11): the fix is taken for it, and a retry never resends an old one.
      const takeFix = fixes.current.get(entry.nonce);
      fixes.current.delete(entry.nonce);
      const location = entry.addressed && takeFix ? await takeFix() : undefined;
      const row = await postChatMessage({
        text: entry.text, addressed: entry.addressed, client_nonce: entry.nonce,
        ...(entry.files.length ? { attachments: entry.files.map((file) => file.id) } : {}),
        ...(location ? { location } : {}),
      });
      // The pictures this browser sent are shown from its own copies (no second download, no flash when the pending row becomes the real one).
      entry.jobs.forEach((key, index) => {
        const job = uploads.get(key);
        if (job && entry.files[index]) rememberPreview(entry.files[index]!.id, job.preview);
        uploads.release(key, true);
      });
      fixes.current.delete(entry.nonce);
      patch((current) => ({
        ...current,
        rows: upsertRows(current.rows, [row], true),
        outgoing: current.outgoing.filter((pending) => pending.nonce !== entry.nonce),
      }));
      advanceRef.current(); // the message after this one was waiting for it
    } catch (error) {
      noteFailure(error);
      // The server no longer holds a file this message names (it waited past the claim window): upload them again, once, by themselves.
      if (error instanceof ApiError && error.status === 400 && error.message === "invalid_attachments" && entry.jobs.length && !refreshed.current.has(entry.nonce)) {
        refreshed.current.add(entry.nonce);
        for (const key of entry.jobs) uploads.refresh(key);
        setStatus(entry.nonce, { status: "uploading", files: [], why: undefined });
        advanceRef.current();
        return;
      }
      const why = error instanceof ApiError
        ? (error.status === 429 ? "rate" : error.status === 409 && error.message === "client_nonce_in_use" ? "nonce"
          : error.status === 400 && error.message === "invalid_attachments" ? "attachments" : "network")
        : "network";
      setStatus(entry.nonce, { status: "failed", why });
      advanceRef.current();
    }
  }, [patch, noteFailure, setStatus, uploads]);

  /**
   * Moves the messages along: an entry whose files have all gone up and that has no unposted message before it is posted; one with a
   * file that failed shows as failed (its text and the other files kept); a file that has waited too long is uploaded again first.
   */
  const advance = useCallback(() => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    if (!state || !state.outgoing.length) return;
    let blocked = false;
    const ready: Outgoing[] = [];
    const next = state.outgoing.flatMap((entry): Outgoing[] => {
      if (entry.status === "sending") { blocked = true; return [entry]; }
      const waiting = entry.status === "uploading" || (entry.status === "failed" && entry.why === "upload");
      if (!waiting) return [entry];
      const jobs = entry.jobs.map((key) => uploads.get(key)).filter((job): job is NonNullable<typeof job> => Boolean(job));
      // Nothing to send and nothing written (every file was taken off): there is no message any more, and an empty one is never posted.
      if (!entry.text.trim() && !jobs.length && !entry.files.length) return [];
      if (jobs.some((job) => job.status === "failed")) return [entry.status === "failed" && entry.why === "upload" ? entry : { ...entry, status: "failed", why: "upload" }];
      const back: Outgoing = entry.status === "failed" ? { ...entry, status: "uploading", why: undefined } : entry;
      if (jobs.some((job) => job.status !== "done")) { blocked = true; return [back]; }
      if (blocked) return [back];
      // Every file is up and nothing before it is waiting. A file the server may have forgotten is uploaded again before the claim.
      const stale = jobs.filter((job) => job.uploadedAt !== undefined && Date.now() - job.uploadedAt > CLAIM_REFRESH_MS);
      if (stale.length) { for (const job of stale) uploads.refresh(job.key); blocked = true; return [back]; }
      const files = entry.jobs.length ? jobs.map((job) => job.uploaded!) : entry.files;
      blocked = true;
      const sending: Outgoing = { ...back, files, status: "sending", why: undefined };
      ready.push(sending);
      return [sending];
    });
    if (next.length !== state.outgoing.length || next.some((entry, index) => entry !== state.outgoing[index])) patch((current) => ({ ...current, outgoing: next }));
    for (const entry of ready) void deliver(entry);
  }, [client, patch, deliver, uploads]);
  advanceRef.current = advance;
  // Every change of an upload (a file done, one failed) may let a message go.
  useEffect(() => uploads.subscribe(() => advanceRef.current()), [uploads]);

  /**
   * Write a message: it shows at once and is settled by the server's answer. `jobs` are the files of the composer (chat-outbox.ts),
   * still going up or already up; `files` are uploads already made. `fix` is the location being asked for (S11): a function is called
   * when the message is posted, and only an addressed message ever uses it.
   */
  const send = useCallback((text: string, addressed: boolean, extras: { files?: UploadedFile[]; jobs?: string[]; fix?: Promise<ChatFix | undefined> | (() => Promise<ChatFix | undefined>) } = {}) => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    const files = extras.files ?? [];
    const jobs = extras.jobs ?? [];
    if (!state || (!text.trim() && !files.length && !jobs.length)) return;
    const entry: Outgoing = {
      nonce: newNonce(), text, addressed, files, jobs, status: "uploading",
      afterSeq: state.rows.length ? state.rows[state.rows.length - 1]!.seq : 0,
      created_at: new Date().toISOString(),
    };
    if (extras.fix) { const fix = extras.fix; fixes.current.set(entry.nonce, typeof fix === "function" ? fix : () => fix); }
    patch((current) => ({ ...current, outgoing: [...current.outgoing, entry] }));
    advance();
  }, [client, patch, advance]);

  /** Try a failed message again. The same nonce is safe (a stored message is returned, not stored twice), except when
   *  the server says that nonce belongs to another message: then it is a new message with a new nonce. A message whose files did not
   *  go up tries those files again. */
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
    void deliver(next);
  }, [client, patch, deliver, advance, setStatus, uploads]);

  const discard = useCallback((nonce: string) => {
    const entry = client.getQueryData<RoomState>(ROOM_KEY)?.outgoing.find((pending) => pending.nonce === nonce);
    fixes.current.delete(nonce);
    patch((current) => ({ ...current, outgoing: current.outgoing.filter((pending) => pending.nonce !== nonce) }));
    entry?.jobs.forEach((key) => uploads.release(key));
    advance();
  }, [client, patch, advance, uploads]);

  /** Take one file off a message that has not been posted (one that failed to upload, or that was picked by mistake). */
  const removeFile = useCallback((nonce: string, key: string) => {
    const entry = client.getQueryData<RoomState>(ROOM_KEY)?.outgoing.find((pending) => pending.nonce === nonce);
    if (!entry || entry.status === "sending") return;
    // The message forgets the file first, then the queue lets it go: the queue's change must never find a message naming a file that is gone.
    if (!entry.text.trim() && entry.jobs.length <= 1 && !entry.files.length) { discard(nonce); return; }
    patch((current) => ({ ...current, outgoing: current.outgoing.map((pending) => pending.nonce === nonce ? { ...pending, jobs: pending.jobs.filter((job) => job !== key) } : pending) }));
    uploads.release(key);
    advance();
  }, [client, patch, advance, discard, uploads]);

  return { state: off ? undefined : query.data, off, loadingEarlier, loadEarlier, markRead, send, retry, discard, removeFile, uploads };
}
