// The upload queue behind the chat composer: files go up in the background, two at a time, while the member keeps writing.
// No React here (the hook that owns one is chat-room.ts, the views are chat-attachments.tsx and ChatDock.tsx).
//
//  - The server lets one member hold two uploads in flight (UPLOAD_INFLIGHT_PER_MEMBER), 20 a minute and 20 unclaimed, and answers 429
//    with a Retry-After when a limit is reached. A 429 is "wait", never "failed": the job goes back to the queue and is tried again after
//    the wait, a few times, and only then is it a failure the member sees.
//  - A file an upload made can be claimed by a message for a day (the server's ATTACHMENT_CLAIM_WINDOW_MS). A file that waits longer than
//    CLAIM_REFRESH_MS to be claimed is uploaded again first (`refresh`).
//  - The queue itself lives as long as the page does. What must outlive it (a photo not yet up, a photo up and not yet posted) is kept by
//    chat-room.ts in the browser's storage (chat-outbox-store.ts) and put back in a new queue when the chat opens again. The server has no
//    chunked upload: a photo that was mid-upload goes up again from its first byte.
//  - A request that dies with the network (status 0: the phone went to sleep, the signal went) is tried again a few times before it is
//    a failure the member sees, and `recover` starts what the operating system froze when the page comes back to the screen.
import { ApiError } from "./api";
import { ATTACHMENT_MAX_BYTES, uploadChatAttachment, type UploadedFile } from "./chat-api";

/** What one member may have in flight at the server. */
export const UPLOAD_CONCURRENCY = 2;
/** Older than this, an uploaded file is uploaded again before its message claims it (the server's window is 24 hours). */
export const CLAIM_REFRESH_MS = 23.5 * 60 * 60_000;
/** An upload that has made no progress for this long when the page comes back is taken for one the system froze, and started again. */
export const STALL_MS = 15_000;
const TRANSIENT_TRIES = 8;
const NETWORK_TRIES = 3;
const NETWORK_WAIT_MS = 2_000;
const RETRY_FALLBACK_MS = 3_000;
const RETRY_MAX_MS = 30_000;
const PROGRESS_STEP = 0.02;

export type UploadStatus = "queued" | "uploading" | "done" | "failed";
export type UploadJob = {
  key: string;
  file: File;
  name: string;
  size: number;
  /** An object URL of the member's own file, for a picture: what the pending message shows while the upload goes on. */
  preview: string | null;
  progress: number;
  status: UploadStatus;
  /** The server's or the browser's code for a failure. */
  error?: string;
  uploaded?: UploadedFile;
  /** When the server stored it (ms): the claim window runs from here. */
  uploadedAt?: number;
  tries: number;
  /** The last time the upload did anything (ms): a frozen request is one that has not for a while. */
  activity: number;
  /** Set when the queue itself stops a request to start it again; that is not a failure. */
  restart?: boolean;
};

/** An error that is the road, not the file: the same bytes may well go through next time. */
export const isTransientCode = (code: string | undefined) => code === "network" || code === "failed" || /^HTTP_5\d\d$/.test(code ?? "");
/** A refusal for what the file is: the same bytes get the same answer, so it is not tried again and not kept across a reload. */
export const isRefusalCode = (code: string | undefined) => code === "file_too_large" || code === "no_file" || code === "unsupported_file_type";

type Uploader = (file: File, onProgress: (fraction: number) => void, signal: AbortSignal) => Promise<UploadedFile>;

function defaultPreview(file: File): string | null {
  if (!/^image\/(jpeg|png|gif|webp)$/i.test(file.type) || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
  try { return URL.createObjectURL(file); } catch { return null; }
}
const revoke = (url: string | null) => { if (url && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url); };

export class UploadQueue {
  private readonly table = new Map<string, UploadJob>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly waiting = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<() => void>();
  private running = 0;
  private counter = 0;
  private closed = false;
  /** Bumped on every change: what a view compares to know it must draw again. */
  version = 0;

  /** Told of an upload that was made and will not be claimed (taken off, or uploaded again): the room asks the server to let it go. */
  onForget: (file: UploadedFile) => void = () => {};

  constructor(private readonly upload: Uploader = uploadChatAttachment, private readonly previewOf: (file: File) => string | null = defaultPreview) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private touch() { this.version += 1; for (const listener of [...this.listeners]) listener(); }

  get(key: string): UploadJob | undefined { return this.table.get(key); }

  /** A file to upload. Over 25 MB or empty is a failed job at once (the server would refuse it for the same reason). */
  add(file: File, refuse?: string): UploadJob {
    this.counter += 1;
    const job: UploadJob = { key: `u${this.counter}`, file, name: file.name || "file", size: file.size, preview: null, progress: 0, status: "queued", tries: 0, activity: Date.now() };
    const code = refuse ?? (file.size > ATTACHMENT_MAX_BYTES ? "file_too_large" : file.size === 0 ? "no_file" : undefined);
    if (code) { job.status = "failed"; job.error = code; } else job.preview = this.previewOf(file);
    this.table.set(job.key, job);
    this.touch();
    this.pump();
    return job;
  }

  /** Try a failed job again (a refused file is not retried: the same bytes get the same answer). */
  retry(key: string) {
    const job = this.table.get(key);
    if (!job || job.status !== "failed" || isRefusalCode(job.error)) return;
    job.status = "queued"; job.error = undefined; job.progress = 0; job.tries = 0;
    this.touch();
    this.pump();
  }

  /** The upload is too old to be claimed: upload the same file again. */
  refresh(key: string) {
    const job = this.table.get(key);
    if (!job || job.status !== "done") return;
    if (job.uploaded) this.onForget(job.uploaded);
    job.status = "queued"; job.uploaded = undefined; job.uploadedAt = undefined; job.progress = 0; job.tries = 0;
    this.touch();
    this.pump();
  }

  /** Forget a job. `keepPreview`: the picture stays in use somewhere else (the message that was sent), so its object URL is not revoked. */
  release(key: string, keepPreview = false) {
    const job = this.table.get(key);
    if (!job) return;
    this.controllers.get(key)?.abort();
    clearTimeout(this.waiting.get(key));
    this.waiting.delete(key);
    this.table.delete(key);
    if (!keepPreview) {
      revoke(job.preview);
      if (job.uploaded) this.onForget(job.uploaded); // up and never claimed
    }
    this.touch();
    this.pump();
  }

  /**
   * The page is back on the screen. A request that has done nothing for `stallMs` was frozen with the page (the operating system may never
   * tell it so): stop it and start it again. A job that failed because of the road, not the file, is tried again. Returns how many moved.
   */
  recover(now = Date.now(), stallMs = STALL_MS): number {
    let moved = 0;
    for (const job of this.table.values()) {
      if (job.status === "uploading" && now - job.activity > stallMs && this.controllers.has(job.key)) {
        job.restart = true;
        this.controllers.get(job.key)?.abort();
        moved += 1;
      } else if (job.status === "failed" && isTransientCode(job.error)) {
        job.status = "queued"; job.error = undefined; job.progress = 0; job.tries = 0;
        moved += 1;
      }
    }
    if (moved) { this.touch(); this.pump(); }
    return moved;
  }

  /** The page is going away: nothing more is sent. `reopen` undoes it (React's development double-mount). */
  dispose() {
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort();
    for (const timer of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
  }
  reopen() { if (this.closed) { this.closed = false; this.pump(); } }

  private pump() {
    if (this.closed) return;
    for (const job of this.table.values()) {
      if (this.running >= UPLOAD_CONCURRENCY) return;
      if (job.status === "queued" && !this.waiting.has(job.key) && !this.controllers.has(job.key)) this.start(job);
    }
  }

  private start(job: UploadJob) {
    const controller = new AbortController();
    this.controllers.set(job.key, controller);
    this.running += 1;
    job.status = "uploading";
    job.progress = 0;
    job.activity = Date.now();
    this.touch();
    let last = 0;
    const onProgress = (fraction: number) => {
      job.activity = Date.now();
      if (!this.table.has(job.key) || (fraction < 1 && fraction - last < PROGRESS_STEP)) return;
      last = fraction; job.progress = fraction; this.touch();
    };
    this.upload(job.file, onProgress, controller.signal)
      .then((uploaded) => {
        if (!this.table.has(job.key)) return;
        job.status = "done"; job.progress = 1; job.uploaded = uploaded; job.uploadedAt = Date.now(); job.error = undefined;
      })
      .catch((error: unknown) => {
        if (!this.table.has(job.key)) return;
        if (error instanceof ApiError && error.message === "aborted") {
          // Stopped by `recover` to be started again; stopped by anything else (the job was let go, the page is closing): nothing to do.
          if (job.restart) { job.restart = false; job.status = "queued"; job.progress = 0; }
          return;
        }
        if (error instanceof ApiError && error.status === 0 && error.message === "network" && job.tries < NETWORK_TRIES) {
          // The road went (a locked phone, a lost signal): not yet the member's problem. Go again after a short wait.
          job.status = "queued"; job.progress = 0;
          const wait = NETWORK_WAIT_MS * 2 ** job.tries;
          job.tries += 1;
          this.waiting.set(job.key, setTimeout(() => { this.waiting.delete(job.key); this.pump(); this.touch(); }, wait));
          return;
        }
        if (error instanceof ApiError && error.status === 429 && job.tries < TRANSIENT_TRIES) {
          // A limit, not a refusal: wait as long as the server said (at most 30 s) and go again.
          job.tries += 1;
          const said = Number(error.payload?.retry_after);
          const wait = Math.min(RETRY_MAX_MS, Number.isFinite(said) && said > 0 ? said * 1000 : RETRY_FALLBACK_MS);
          job.status = "queued"; job.progress = 0;
          this.waiting.set(job.key, setTimeout(() => { this.waiting.delete(job.key); this.pump(); this.touch(); }, wait));
          return;
        }
        job.status = "failed"; job.error = error instanceof ApiError ? error.message : "failed";
      })
      .finally(() => {
        this.controllers.delete(job.key);
        this.running -= 1;
        this.touch();
        this.pump();
      });
  }
}
