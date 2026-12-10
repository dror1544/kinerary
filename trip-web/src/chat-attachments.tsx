// Files in the trip chat (docs/specs/sprint-9/x-web-group-chat.md, slice S7; AC-25 to AC-27a): the composer's "+", its chips with
// progress and a remove, and the chips a message shows (an image as a thumbnail, any other file as a file chip, and "Read by the
// companion" once the relay has taken the file in).
//
// The browser refuses what the server would refuse, for the reason (a file over 25 MB never starts an upload), and the server refuses
// it again: the page is a courtesy, never the check. A file is shown only through the member route, fetched with the session's own
// header and drawn from a blob, so no token is ever put in an address.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, FileText, Plus, RotateCcw, X } from "lucide-react";
import { fetchChatAttachment, type ChatAttachment } from "./chat-api";
import type { UploadJob, UploadQueue } from "./chat-outbox";
import { previewFor } from "./chat-previews";
import { botWho, enName, heName, type BotWho } from "./chat-bot-copy";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

/** The most files one message holds (the server's own limit). */
export const FILES_PER_MESSAGE = 10;
/** What the picker offers. The server decides again from the bytes. */
export const ACCEPT = "image/*,application/pdf,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.txt,.csv,.md";
const INLINE_IMAGES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function readableSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

/** Why an upload did not go, in words (the server's code, or the browser's own check). */
export function refusalText(code: string, lang: Lang): string {
  switch (code) {
    case "file_too_large": return copy(lang, "Larger than 25 MB", "גדול מ-25 מ״ב");
    case "unsupported_file_type": return copy(lang, "This kind of file can't be sent", "אי אפשר לשלוח סוג קובץ כזה");
    case "rate_limited": case "too_many_unsent_files": return copy(lang, "Too many files at once. Wait a moment.", "יותר מדי קבצים בבת אחת. המתינו רגע.");
    case "too_many_files": return copy(lang, `At most ${FILES_PER_MESSAGE} files in a message`, `עד ${FILES_PER_MESSAGE} קבצים בהודעה`);
    case "no_file": return copy(lang, "The file is empty", "הקובץ ריק");
    default: return copy(lang, "Could not upload", "ההעלאה נכשלה");
  }
}

export type ComposerFile = {
  key: string;
  name: string;
  size: number;
  progress: number;
  status: "uploading" | "done" | "failed";
  /** The server's or the browser's code for a failure; `refusalText` says it. */
  error?: string;
};

/** Draws again whenever an upload of the queue changes. */
export function useQueueVersion(queue: UploadQueue) {
  return useSyncExternalStore(queue.subscribe, () => queue.version);
}

const chip = (job: UploadJob): ComposerFile => ({
  key: job.key, name: job.name, size: job.size, progress: job.progress, error: job.error,
  status: job.status === "failed" ? "failed" : job.status === "done" ? "done" : "uploading",
});

/**
 * The files being attached to the message being written. They go up in the background as soon as they are picked (the queue, two at a
 * time). Pressing send hands them to the room: each file is a message of its own (the words on the first), shown at once and posted as
 * soon as its own upload is done (chat-room.ts).
 */
export function useComposerFiles(queue: UploadQueue) {
  useQueueVersion(queue);
  const [keys, setKeys] = useState<string[]>([]);
  const live = useRef(keys);
  live.current = keys;

  const add = useCallback((files: File[]) => {
    const added: string[] = [];
    for (const file of files) {
      const held = [...live.current, ...added].filter((key) => queue.get(key) && queue.get(key)!.status !== "failed").length;
      added.push(queue.add(file, held + 1 > FILES_PER_MESSAGE ? "too_many_files" : undefined).key);
    }
    live.current = [...live.current, ...added];
    setKeys(live.current);
  }, [queue]);

  const remove = useCallback((key: string) => {
    queue.release(key);
    live.current = live.current.filter((item) => item !== key);
    setKeys(live.current);
  }, [queue]);

  /** After the message is sent: the files belong to it now (a refused one stays behind and is let go). */
  const clear = useCallback(() => {
    for (const key of live.current) if (queue.get(key)?.status === "failed") queue.release(key);
    live.current = [];
    setKeys([]);
  }, [queue]);

  const jobs = keys.flatMap((key) => { const job = queue.get(key); return job ? [job] : []; });
  return {
    items: jobs.map(chip), add, remove, clear,
    /** The files the message would take: everything that did not fail. */
    sendable: jobs.filter((job) => job.status !== "failed").map((job) => job.key),
  };
}

/** The "+" and the picker it opens. */
export function AttachButton({ lang, disabled, onPick }: { lang: Lang; disabled?: boolean; onPick: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const label = copy(lang, "Attach files", "צירוף קבצים");
  return (
    <>
      <button type="button" className="chat-attach" aria-label={label} title={label} disabled={disabled} onClick={() => input.current?.click()}>
        <Plus size={20} aria-hidden="true" />
      </button>
      <input ref={input} type="file" multiple hidden accept={ACCEPT} className="chat-file-input" aria-label={label} tabIndex={-1}
        onChange={(event) => {
          const picked = [...(event.target.files ?? [])];
          event.target.value = ""; // the same file can be picked again
          if (picked.length) onPick(picked);
        }} />
    </>
  );
}

/** The chips above the composer: name, size, progress or the reason, and a remove. */
export function ComposerFiles({ lang, items, onRemove }: { lang: Lang; items: ComposerFile[]; onRemove: (key: string) => void }) {
  if (!items.length) return null;
  return (
    <ul className="chat-chips" aria-label={copy(lang, "Files to send", "קבצים לשליחה")}>
      {items.map((item) => (
        <li key={item.key} className={`chat-chip is-${item.status}`}>
          <FileText size={14} aria-hidden="true" />
          <span className="chat-chip-name" dir="auto">{item.name}</span>
          {item.status === "uploading"
            ? <progress className="chat-chip-progress" max={1} value={item.progress} aria-label={copy(lang, `Uploading ${item.name}`, `מעלה ${item.name}`)} />
            : item.status === "failed"
              ? <span className="chat-chip-note is-error" role="status">{refusalText(item.error ?? "failed", lang)}</span>
              : <span className="chat-chip-note"><bdi dir="ltr">{readableSize(item.size)}</bdi></span>}
          <button type="button" className="chat-chip-x" aria-label={copy(lang, `Remove ${item.name}`, `הסרת ${item.name}`)} onClick={() => onRemove(item.key)}>
            <X size={12} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** One file on a message. An image shows as a thumbnail; anything else as a chip that downloads. */
function MessageFile({ file, lang, bot }: { file: ChatAttachment; lang: Lang; bot: BotWho }) {
  const image = INLINE_IMAGES.has(file.mime) && typeof URL.createObjectURL === "function";
  // A picture this browser sent shows from its own copy (chat-previews.ts); any other is fetched through the member route.
  const [thumb, setThumb] = useState<string | null>(() => (image ? previewFor(file.id) : null));
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!image || previewFor(file.id)) return;
    let url: string | null = null;
    let gone = false;
    fetchChatAttachment(file.id)
      .then((blob) => { if (gone) return; url = URL.createObjectURL(blob); setThumb(url); })
      .catch(() => { if (!gone) setFailed(true); });
    return () => { gone = true; if (url) URL.revokeObjectURL(url); };
  }, [file.id, image]);

  const open = async () => {
    try {
      const blob = await fetchChatAttachment(file.id);
      const url = URL.createObjectURL(blob);
      if (image) {
        window.open(url, "_blank", "noopener");
      } else {
        const link = document.createElement("a");
        link.href = url;
        link.download = file.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch { setFailed(true); }
  };

  return (
    <li className="chat-file-item">
      <button type="button" className={`chat-file${thumb ? " is-image" : ""}`} onClick={() => void open()}
        aria-label={copy(lang, `Open ${file.filename}`, `פתיחת ${file.filename}`)}>
        {thumb
          ? <img className="chat-file-thumb" src={thumb} alt={file.filename} />
          : <><FileText size={16} aria-hidden="true" /><span className="chat-file-name" dir="auto">{file.filename}</span><small><bdi dir="ltr">{readableSize(file.size)}</bdi></small></>}
      </button>
      {failed ? <small className="chat-file-note is-error">{copy(lang, "Could not load the file", "לא ניתן לטעון את הקובץ")}</small> : null}
      {file.read ? <small className="chat-file-read"><Check size={12} aria-hidden="true" />{copy(lang, `Read by ${enName(bot)}`, `נקרא על ידי ${heName(bot)}`)}</small> : null}
    </li>
  );
}

/** The files of a message, under its text. */
export function MessageFiles({ files, lang, bot = botWho(undefined) }: { files: ChatAttachment[]; lang: Lang; bot?: BotWho }) {
  if (!files.length) return null;
  return <ul className="chat-files">{files.map((file) => <MessageFile key={file.id} file={file} lang={lang} bot={bot} />)}</ul>;
}

/**
 * The files of a message that has not been posted yet, from the member's own files: a picture as a thumbnail with its progress, any
 * other file as a chip. A file that did not go up says why and can be tried again or taken off; the message's words are kept either way.
 */
export function PendingFiles({ lang, queue, jobs, onRetry, onRemove }: { lang: Lang; queue: UploadQueue; jobs: string[]; onRetry: (key: string) => void; onRemove: (key: string) => void }) {
  useQueueVersion(queue);
  const items = jobs.flatMap((key) => { const job = queue.get(key); return job ? [job] : []; });
  if (!items.length) return null;
  return (
    <ul className="chat-files">
      {items.map((job) => (
        <li key={job.key} className={`chat-file-item is-${job.status}`}>
          <span className={`chat-file${job.preview ? " is-image" : ""}`}>
            {job.preview
              ? <img className="chat-file-thumb" src={job.preview} alt={job.name} />
              : <><FileText size={16} aria-hidden="true" /><span className="chat-file-name" dir="auto">{job.name}</span><small><bdi dir="ltr">{readableSize(job.size)}</bdi></small></>}
          </span>
          {job.status === "uploading" || job.status === "queued"
            ? <progress className="chat-chip-progress" max={1} value={job.progress} aria-label={copy(lang, `Uploading ${job.name}`, `מעלה ${job.name}`)} />
            : null}
          {job.status === "failed" ? (
            <small className="chat-file-note is-error" role="status">
              {refusalText(job.error ?? "failed", lang)}
              {job.error !== "file_too_large" && job.error !== "no_file" && job.error !== "unsupported_file_type" ? <>
                {" · "}<button type="button" className="chat-link" aria-label={copy(lang, `Try ${job.name} again`, `ניסיון חוזר ל-${job.name}`)} onClick={() => onRetry(job.key)}><RotateCcw size={11} aria-hidden="true" /> {copy(lang, "Try again", "ניסיון חוזר")}</button>
              </> : null}
              {" · "}<button type="button" className="chat-link" aria-label={copy(lang, `Remove ${job.name}`, `הסרת ${job.name}`)} onClick={() => onRemove(job.key)}>{copy(lang, "Remove", "הסרה")}</button>
            </small>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
