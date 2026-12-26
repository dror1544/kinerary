// The sender's choice to put a photo of a private message into the trip album (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S4a;
// owner, 2026-12-23: "on the chat they stay private but they might be uploaded to the trip album which is available to all the trip members",
// and, asked whether a private photo goes to the album on its own: "only when the sender chooses to share it").
//
// Drawn only under the member's OWN private message. The site decides again (only the author, only a photo of a private message) and answers the
// same as for a file that does not exist to anybody else: this component is a courtesy, never the check. What is shared is the photo, never the
// words, and the member is told so before it happens. The mark "In the trip album" is the row's own (`inAlbum`, which only the site sets), or the
// site's own 200 a moment ago; it is never assumed.
import { useRef, useState } from "react";
import { Images } from "lucide-react";
import { ApiError } from "./api";
import { shareChatPhotoToAlbum, type ChatAttachment } from "./chat-api";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

const isPhoto = (file: ChatAttachment) => file.mime.startsWith("image/");

export const shareLabel = (lang: Lang, name: string | null) => (name
  ? copy(lang, `Share ${name} to the trip album`, `שיתוף ${name} לאלבום הטיול`)
  : copy(lang, "Share to the trip album", "שיתוף לאלבום הטיול"));
export const shareConfirmLine = (lang: Lang) => copy(lang,
  "Everyone on the trip will see this photo, not your words.",
  "כולם בטיול יראו את התמונה, לא את הטקסט שנכתב איתה.");
export const inAlbumMark = (lang: Lang) => copy(lang, "In the trip album", "באלבום הטיול");
const confirmWords = (lang: Lang) => copy(lang, "Share the photo", "לשתף את התמונה");
const cancelWords = (lang: Lang) => copy(lang, "Cancel", "ביטול");
const sharingWords = (lang: Lang) => copy(lang, "Sharing…", "שיתוף…");
const failedLine = (lang: Lang, error: unknown) => {
  if (error instanceof ApiError && error.message === "not_added_to_album") {
    return copy(lang, "The trip album did not take this photo. It may already be there, or adding chat photos to the album is off.", "האלבום לא קיבל את התמונה. ייתכן שהיא כבר שם, או שהוספת תמונות מהצ'אט לאלבום כבויה.");
  }
  if (error instanceof ApiError && (error.status === 403 || error.status === 404 || error.status === 409)) {
    return copy(lang, "This photo can't be shared.", "אי אפשר לשתף את התמונה הזו.");
  }
  return copy(lang, "Could not share the photo. Please try again.", "השיתוף נכשל. לנסות שוב.");
};

function SharePhoto({ file, lang, named }: { file: ChatAttachment; lang: Lang; named: boolean }) {
  const [phase, setPhase] = useState<"idle" | "asking" | "sending" | "done">(file.inAlbum ? "done" : "idle");
  const [error, setError] = useState<string | null>(null);
  const open = useRef<HTMLButtonElement>(null);
  const mark = useRef<HTMLElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const shared = file.inAlbum === true || phase === "done";
  const label = shareLabel(lang, named ? file.filename : null);

  if (shared) {
    return (
      <small ref={mark} className="chat-album-mark" tabIndex={-1}><Images size={12} aria-hidden="true" /><span>{inAlbumMark(lang)}</span></small>
    );
  }

  const submit = async () => {
    setPhase("sending");
    setError(null);
    try {
      await shareChatPhotoToAlbum(file.id);
      setPhase("done");
      // The button that had focus is gone; the mark that replaces it takes it, so a keyboard or a screen reader stays where it was.
      setTimeout(() => mark.current?.focus({ preventScroll: true }), 0);
    } catch (failure) {
      setPhase("asking");
      setError(failedLine(lang, failure));
      confirm.current?.focus({ preventScroll: true });
    }
  };

  return (
    <div className="chat-album-share">
      {phase === "idle" ? (
        <button ref={open} type="button" className="chat-album-open" aria-label={label} aria-haspopup="true"
          onClick={() => { setPhase("asking"); setTimeout(() => confirm.current?.focus({ preventScroll: true }), 0); }}>
          <Images size={14} aria-hidden="true" /><span>{copy(lang, "Share to the trip album", "שיתוף לאלבום הטיול")}</span>
        </button>
      ) : (
        <div className="chat-album-confirm" role="group" aria-label={label}
          onKeyDown={(event) => { if (event.key === "Escape" && phase === "asking") { event.stopPropagation(); setPhase("idle"); setError(null); setTimeout(() => open.current?.focus({ preventScroll: true }), 0); } }}>
          <p className="chat-album-line">{shareConfirmLine(lang)}</p>
          <div className="chat-album-actions">
            <button ref={confirm} type="button" className="chat-album-go" disabled={phase === "sending"} onClick={() => void submit()}>{phase === "sending" ? sharingWords(lang) : confirmWords(lang)}</button>
            <button type="button" className="chat-album-cancel" disabled={phase === "sending"}
              onClick={() => { setPhase("idle"); setError(null); setTimeout(() => open.current?.focus({ preventScroll: true }), 0); }}>{cancelWords(lang)}</button>
          </div>
        </div>
      )}
      {error ? <small className="chat-album-error" role="alert">{error}</small> : null}
    </div>
  );
}

/**
 * Under a member's own private message: for each photo it holds, "Share to the trip album" (with a confirm line that the photo, not the words, will
 * be seen by everyone on the trip) or, once it is there, "In the trip album". Nothing for a file that is not a photo.
 */
export function AlbumShare({ files, lang }: { files: ChatAttachment[]; lang: Lang }) {
  const photos = files.filter(isPhoto);
  if (!photos.length) return null;
  return <>{photos.map((file) => <SharePhoto key={file.id} file={file} lang={lang} named={photos.length > 1} />)}</>;
}

/** The mark alone, for a viewer who is a party but not the sender: they see that the photo is in the album, and are offered nothing. */
export function AlbumMarks({ files, lang }: { files: ChatAttachment[]; lang: Lang }) {
  if (!files.some((file) => file.inAlbum)) return null;
  return <small className="chat-album-mark"><Images size={12} aria-hidden="true" /><span>{inAlbumMark(lang)}</span></small>;
}
