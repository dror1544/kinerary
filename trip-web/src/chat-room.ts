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
import { useCallback, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";
import {
  getChatChanges, getEarlierMessages, getNewestMessages, newNonce, postChatMessage, postChatRead,
  type ChatFix, type ChatPage, type ChatRow, type ChatStatus, type RoomStatusKey, type UploadedFile,
} from "./chat-api";

/** A message this browser has written and the server has not yet answered for. */
export type Outgoing = {
  nonce: string;
  text: string;
  addressed: boolean;
  /** The files this message claims (S7), already uploaded. */
  files: UploadedFile[];
  /** `sending` until the server answers; `failed` keeps the text for another try. */
  status: "sending" | "failed";
  /** Why it failed: too many messages in a minute, the nonce was taken by another message, or the network. */
  why?: "rate" | "nonce" | "network";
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

/** The first write of a message is mine, the same text with a later seq: the pending copy is no longer needed. */
function settleOutgoing(outgoing: Outgoing[], rows: ChatRow[], me: string | undefined): Outgoing[] {
  if (!me) return outgoing;
  let left = outgoing;
  const used = new Set<number>();
  for (const pending of outgoing) {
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

  /** `fix`: the location being taken for this message (S11). Awaited here, after the message is already on screen as "sending". */
  const deliver = useCallback(async (entry: Outgoing, fix?: Promise<ChatFix | undefined>) => {
    try {
      // Only the first try carries a location (S11): the fix is taken for it, and a retry never resends an old one.
      const location = entry.addressed && fix ? await fix : undefined;
      const row = await postChatMessage({
        text: entry.text, addressed: entry.addressed, client_nonce: entry.nonce,
        ...(entry.files.length ? { attachments: entry.files.map((file) => file.id) } : {}),
        ...(location ? { location } : {}),
      });
      patch((current) => ({
        ...current,
        rows: upsertRows(current.rows, [row], true),
        outgoing: current.outgoing.filter((pending) => pending.nonce !== entry.nonce),
      }));
    } catch (error) {
      noteFailure(error);
      const why = error instanceof ApiError
        ? (error.status === 429 ? "rate" : error.status === 409 && error.message === "client_nonce_in_use" ? "nonce" : "network")
        : "network";
      patch((current) => ({
        ...current,
        outgoing: current.outgoing.map((pending) => pending.nonce === entry.nonce ? { ...pending, status: "failed", why } : pending),
      }));
    }
  }, [patch, noteFailure]);

  /**
   * Write a message: it shows at once as "sending" and is settled by the server's answer. `files` are uploads already made (S7);
   * `fix` is the location being taken (S11) and only an addressed message ever uses it.
   */
  const send = useCallback((text: string, addressed: boolean, extras: { files?: UploadedFile[]; fix?: Promise<ChatFix | undefined> } = {}) => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    const files = extras.files ?? [];
    if (!state || (!text.trim() && !files.length)) return;
    const entry: Outgoing = {
      nonce: newNonce(), text, addressed, files, status: "sending",
      afterSeq: state.rows.length ? state.rows[state.rows.length - 1]!.seq : 0,
      created_at: new Date().toISOString(),
    };
    patch((current) => ({ ...current, outgoing: [...current.outgoing, entry] }));
    void deliver(entry, extras.fix);
  }, [client, patch, deliver]);

  /** Try a failed message again. The same nonce is safe (a stored message is returned, not stored twice), except when
   *  the server says that nonce belongs to another message: then it is a new message with a new nonce. */
  const retry = useCallback((nonce: string) => {
    const state = client.getQueryData<RoomState>(ROOM_KEY);
    const entry = state?.outgoing.find((pending) => pending.nonce === nonce);
    if (!entry) return;
    const next: Outgoing = { ...entry, nonce: entry.why === "nonce" ? newNonce() : entry.nonce, status: "sending", why: undefined };
    patch((current) => ({ ...current, outgoing: current.outgoing.map((pending) => pending.nonce === nonce ? next : pending) }));
    void deliver(next);
  }, [client, patch, deliver]);

  const discard = useCallback((nonce: string) => {
    patch((current) => ({ ...current, outgoing: current.outgoing.filter((pending) => pending.nonce !== nonce) }));
  }, [patch]);

  return { state: off ? undefined : query.data, off, loadingEarlier, loadEarlier, markRead, send, retry, discard };
}
