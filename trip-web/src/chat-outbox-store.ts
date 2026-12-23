// What the chat keeps on the member's own device between one page and the next, so a photo that was picked and sent is not lost when the
// phone locks the page, the app is killed or the page is reloaded before the message that claims it was posted
// (docs/specs/sprint-9/x-web-group-chat.md, S7: "Photos that wait to be sent").
//
// Only what is needed, only until it is not:
//  - a photo not yet uploaded, or mid-upload, is kept as its bytes (a Blob in IndexedDB) until its upload succeeds; the record is then
//    REPLACED by one without the bytes, in the same write;
//  - a photo that is up and not yet posted is kept as its attachment id and what the message needs (the words if they are not posted
//    yet, addressed or not, the nonce, the order, when it was written). No bytes;
//  - a record goes the moment its message is posted, the photo is taken off, or the member signs out.
// Everything is filed under a trip (the site's address and its gateway path; a gateway serves several trips from one origin and IndexedDB is
// per origin) and a scope (that trip and the signed-in member): a record of another scope is never listed, and the ones of this trip that
// are not the current member's are deleted when the chat opens. Another trip's records are never touched from here.
//
// Storage is never allowed to be a reason for the chat not to work. A browser without IndexedDB, private browsing that refuses it, a full
// disk, a database that will not open: every call here still answers, with nothing, and the chat goes on with what is in memory, as it
// did before this file existed. Nothing here throws.
import { runtimeUrl } from "./api";
import type { UploadedFile } from "./chat-api";

export type StoredFile = {
  /** The message's nonce: the server stores a message once per author and nonce, so posting it again after a reload is safe. */
  id: string;
  trip: string;
  scope: string;
  /** The send this photo came from; the words go with the first photo of the group that is posted. */
  group: string;
  /** The order the member picked the photos in, across sends. */
  order: number;
  text: string;
  addressed: boolean;
  /** The seq of the message this one replies to (D-7), when it is a reply. */
  replyTo?: number;
  /** The private conversation this message is for (S2), the id the site gave. Kept so a reload never turns a private message into the room's. */
  conversationId?: number;
  createdAt: string;
  name: string;
  type: string;
  size: number;
  /** The bytes: present until the upload succeeds, never after. */
  blob?: Blob;
  /** Present once the upload succeeded: the attachment id and the moment (browser clock) the server stored it. */
  uploaded?: UploadedFile;
  uploadedAt?: number;
  /** When this record was last written: a record nobody came back for is dropped after KEEP_MS. */
  savedAt: number;
};

/** A record nobody came back for is dropped after this long (the server's own copy is gone by then). */
export const KEEP_MS = 7 * 24 * 60 * 60_000;

/** Where records live. The real one is IndexedDB; a test brings its own. */
export interface OutboxBackend {
  list(scope: string): Promise<StoredFile[]>;
  put(record: StoredFile): Promise<void>;
  remove(id: string): Promise<void>;
  /** Everything of this trip that is not filed under `scope`: another member's. */
  removeOthers(trip: string, scope: string): Promise<void>;
  /** Everything of this trip. */
  clearTrip(trip: string): Promise<void>;
}

/** A backend in memory: what a test uses, and what stands in the tests of the real thing's failures. */
export class MemoryBackend implements OutboxBackend {
  readonly records = new Map<string, StoredFile>();
  async list(scope: string) { return [...this.records.values()].filter((record) => record.scope === scope).map((record) => ({ ...record })); }
  async put(record: StoredFile) { this.records.set(record.id, { ...record }); }
  async remove(id: string) { this.records.delete(id); }
  async removeOthers(trip: string, scope: string) { for (const [id, record] of [...this.records]) if (record.trip === trip && record.scope !== scope) this.records.delete(id); }
  async clearTrip(trip: string) { for (const [id, record] of [...this.records]) if (record.trip === trip) this.records.delete(id); }
}

const DB_NAME = "kinerary-chat-outbox";
const STORE = "files";

const asPromise = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("indexeddb"));
});
const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error ?? new Error("indexeddb"));
  tx.onabort = () => reject(tx.error ?? new Error("indexeddb"));
});

/** The browser's IndexedDB, or null in a browser that has none. Opening can still fail later: the store above swallows that. */
export function indexedDbBackend(factory: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB): OutboxBackend | null {
  if (!factory) return null;
  let opened: Promise<IDBDatabase> | null = null;
  const open = () => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("scope", "scope");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("indexeddb"));
      request.onblocked = () => reject(new Error("indexeddb blocked"));
    });
    opened.catch(() => { opened = null; }); // a failed open is tried again next time, not remembered
    return opened;
  };
  const store = async (mode: IDBTransactionMode) => {
    const tx = (await open()).transaction(STORE, mode);
    return { tx, files: tx.objectStore(STORE) };
  };
  return {
    async list(scope) {
      const { tx, files } = await store("readonly");
      const all = await asPromise(files.index("scope").getAll(scope));
      await done(tx);
      return all as StoredFile[];
    },
    async put(record) {
      const { tx, files } = await store("readwrite");
      files.put(record);
      await done(tx);
    },
    async remove(id) {
      const { tx, files } = await store("readwrite");
      files.delete(id);
      await done(tx);
    },
    async removeOthers(trip, scope) {
      const { tx, files } = await store("readwrite");
      const all = await asPromise(files.getAll()) as StoredFile[];
      for (const record of all) if (record.trip === trip && record.scope !== scope) files.delete(record.id);
      await done(tx);
    },
    async clearTrip(trip) {
      const { tx, files } = await store("readwrite");
      const all = await asPromise(files.getAll()) as StoredFile[];
      for (const record of all) if (record.trip === trip) files.delete(record.id);
      await done(tx);
    },
  };
}

/**
 * Calls in order, never throwing. `available` is false with no backend at all; an open or a write that fails only costs that one call
 * (a full disk refuses one big photo and still keeps the small ones), and the next call tries again. It is not silent: the first time the
 * storage is missing or fails, one line goes to the console (`degraded`), because a chat that quietly keeps nothing is how a photo is lost
 * again without anybody knowing why.
 */
export class OutboxStore {
  private chain: Promise<unknown> = Promise.resolve();
  private noted = false;
  /** Trips signed out of: nothing more is written for them, so an upload that ends after the sign-out cannot put its record back. */
  private readonly sealed = new Set<string>();
  constructor(private readonly backend: OutboxBackend | null) {}
  get available() { return this.backend !== null; }
  /** Why the storage is not being used, once it has failed or been found missing; null while it works. */
  degraded: string | null = null;

  private note(reason: string) {
    if (this.degraded === null) this.degraded = reason;
    if (this.noted) return;
    this.noted = true;
    try { console.warn(`chat outbox: browser storage ${reason}; photos waiting to be sent are kept in memory only and will not survive a reload`); } catch { /* no console */ }
  }

  private run<T>(work: (backend: OutboxBackend) => Promise<T>, fallback: T): Promise<T> {
    const backend = this.backend;
    if (!backend) { this.note("is not available in this browser"); return Promise.resolve(fallback); }
    const next = this.chain.then(() => work(backend)).catch((error: unknown) => {
      const name = (error as { name?: unknown } | null)?.name;
      this.note(`failed (${typeof name === "string" && name ? name : "error"})`);
      return fallback;
    });
    this.chain = next;
    return next as Promise<T>;
  }

  list(scope: string) { return this.run((backend) => backend.list(scope), [] as StoredFile[]); }
  put(record: StoredFile) { return this.sealed.has(record.trip) ? Promise.resolve() : this.run((backend) => backend.put(record), undefined); }
  remove(id: string) { return this.run((backend) => backend.remove(id), undefined); }
  removeOthers(trip: string, scope: string) { return this.run((backend) => backend.removeOthers(trip, scope), undefined); }
  clearTrip(trip: string) { return this.run((backend) => backend.clearTrip(trip), undefined); }
  /** Signing out: clear this trip's records and refuse any write for it from now on (`reopen` undoes it, when the sign-out did not happen). */
  async signOut(trip: string) { this.sealed.add(trip); await this.clearTrip(trip); }
  reopen(trip: string) { this.sealed.delete(trip); }
  /** Resolves when every call made so far has finished (the chat waits for it before it posts a message). */
  flush(): Promise<void> { return this.chain.then(() => undefined, () => undefined); }
}

let current: OutboxStore | null = null;
/** The store this page uses: IndexedDB where there is one. */
export function outboxStore(): OutboxStore {
  current ??= new OutboxStore(indexedDbBackend());
  return current;
}
/** A test's own store (null puts the real one back). */
export function useOutboxStoreForTests(store: OutboxStore | null) { current = store; }

/**
 * Signing out of a trip: nothing of it waiting to be sent stays on this device, and nothing is written for it afterwards (the room is still
 * mounted while the sign-out waits on the network). Never throws, and never waits long. `reopenOutbox` if the sign-out failed.
 */
export async function clearOutbox(trip: string, waitMs = 1500): Promise<void> {
  try {
    await Promise.race([outboxStore().signOut(trip), new Promise<void>((resolve) => setTimeout(resolve, waitMs))]);
  } catch { /* storage is never a reason to fail */ }
}
export function reopenOutbox(trip: string) { outboxStore().reopen(trip); }

/** What tells this trip's site from another's in the browser's storage: its address, with the gateway's path for it when one serves several. */
export const outboxTrip = () => `${window.location.host}${runtimeUrl("/")}`;
export const outboxScope = (trip: string, member: string) => `${trip}\u0000${member}`;
