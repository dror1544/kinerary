// Files in the trip chat (docs/specs/sprint-9/x-web-group-chat.md, slice S7; AC-25 to AC-27a): the composer's "+", its chips with
// progress and a remove, and the chips a message shows (an image as a thumbnail, any other file as a file chip, and "Read by the
// companion" once the relay has taken the file in).
//
// The browser refuses what the server would refuse, for the reason (a file over 25 MB never starts an upload), and the server refuses
// it again: the page is a courtesy, never the check. A file is shown only through the member route, fetched with the session's own
// header and drawn from a blob, so no token is ever put in an address.
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, FileText, Plus, X } from "lucide-react";
import { ApiError } from "./api";
import { ATTACHMENT_MAX_BYTES, fetchChatAttachment, uploadChatAttachment, type ChatAttachment, type UploadedFile } from "./chat-api";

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
  uploaded?: UploadedFile;
  /** The server's or the browser's code for a failure; `refusalText` says it. */
  error?: string;
};

/** The files being attached to the message being written. */
export function useComposerFiles() {
  const [items, setItems] = useState<ComposerFile[]>([]);
  const controllers = useRef(new Map<string, AbortController>());
  const counter = useRef(0);
  const live = useRef(items);
  live.current = items;

  const patch = useCallback((key: string, change: Partial<ComposerFile>) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...change } : item)));
  }, []);

  const add = useCallback((files: File[]) => {
    for (const file of files) {
      counter.current += 1;
      const key = `f${counter.current}`;
      const held = live.current.filter((item) => item.status !== "failed").length;
      const base: ComposerFile = { key, name: file.name || "file", size: file.size, progress: 0, status: "uploading" };
      if (file.size > ATTACHMENT_MAX_BYTES) { setItems((current) => [...current, { ...base, status: "failed", error: "file_too_large" }]); continue; }
      if (file.size === 0) { setItems((current) => [...current, { ...base, status: "failed", error: "no_file" }]); continue; }
      if (held + 1 > FILES_PER_MESSAGE) { setItems((current) => [...current, { ...base, status: "failed", error: "too_many_files" }]); continue; }
      const controller = new AbortController();
      controllers.current.set(key, controller);
      live.current = [...live.current, base]; // so a burst of files in one pick counts itself
      setItems((current) => [...current, base]);
      uploadChatAttachment(file, (fraction) => patch(key, { progress: fraction }), controller.signal)
        .then((uploaded) => patch(key, { status: "done", progress: 1, uploaded }))
        .catch((error: unknown) => {
          if (error instanceof ApiError && error.message === "aborted") return;
          patch(key, { status: "failed", error: error instanceof ApiError ? error.message : "failed" });
        })
        .finally(() => { controllers.current.delete(key); });
    }
  }, [patch]);

  const remove = useCallback((key: string) => {
    controllers.current.get(key)?.abort();
    controllers.current.delete(key);
    setItems((current) => current.filter((item) => item.key !== key));
  }, []);

  /** After the message is sent: the files belong to it now. */
  const clear = useCallback(() => { setItems([]); }, []);
  useEffect(() => () => { for (const controller of controllers.current.values()) controller.abort(); }, []);

  return {
    items, add, remove, clear,
    uploaded: items.flatMap((item) => (item.status === "done" && item.uploaded ? [item.uploaded] : [])),
    busy: items.some((item) => item.status === "uploading"),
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
function MessageFile({ file, lang }: { file: ChatAttachment; lang: Lang }) {
  const image = INLINE_IMAGES.has(file.mime) && typeof URL.createObjectURL === "function";
  const [thumb, setThumb] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!image) return;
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
      {file.read ? <small className="chat-file-read"><Check size={12} aria-hidden="true" />{copy(lang, "Read by the companion", "נקרא על ידי העוזר")}</small> : null}
    </li>
  );
}

/** The files of a message, under its text. */
export function MessageFiles({ files, lang }: { files: ChatAttachment[]; lang: Lang }) {
  if (!files.length) return null;
  return <ul className="chat-files">{files.map((file) => <MessageFile key={file.id} file={file} lang={lang} />)}</ul>;
}
