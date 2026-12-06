import { useEffect, useRef, useState } from "react";
import { Download, Share2 } from "lucide-react";
import { runtimeUrl } from "./api";

type Lang = "he" | "en";

export type SharablePhoto = {
  filename: string;
  originalName?: string;
  /** Short-lived signed link to the file: used to fetch the bytes here, never handed to anybody else. */
  url?: string;
  /** The public /photo/<id> capability page: the only thing that is shared. */
  shareUrl?: string;
};

type Notice = { kind: "copied" | "manual" | "error"; text: string };

const isCancel = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

/**
 * Share and Download for one photo. Share hands the public share page (never the signed file link, which is member-grade and expires)
 * to the system share sheet, or copies it. Download fetches the file and offers it to the phone's own sheet (Save to Photos / Files)
 * where the device can share files, and saves it with its own name everywhere else. Every failure is said out loud.
 */
export function PhotoShareActions({ photo, lang, title }: { photo: SharablePhoto; lang: Lang; title: string }) {
  const he = lang === "he";
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { if (notice?.kind === "manual") field.current?.select(); }, [notice]);

  const shareLabel = he ? "שיתוף תמונה" : "Share photo";
  const downloadLabel = he ? "הורדת תמונה" : "Download photo";

  const say = (next: Notice, forMs?: number) => {
    setNotice(next);
    window.clearTimeout(timer.current);
    if (forMs) timer.current = window.setTimeout(() => setNotice(null), forMs);
  };

  async function copyLink(link: string) {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // No clipboard (an old browser, a refused permission): show the link selected so it can be copied by hand.
      say({ kind: "manual", text: link });
      return;
    }
    say({ kind: "copied", text: he ? "הקישור הועתק" : "Link copied" }, 2400);
  }

  async function share() {
    if (!photo.shareUrl) return;
    const link = new URL(runtimeUrl(photo.shareUrl), window.location.origin).href;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ url: link, title });
        return;
      } catch (err) {
        if (isCancel(err)) return; // the person closed the sheet: nothing went wrong
      }
    }
    await copyLink(link);
  }

  function saveWithAnchor(blob: Blob, name: string) {
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = name;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor); // Firefox only follows a click on an attached anchor
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(href), 30000);
  }

  async function download() {
    if (!photo.url || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(runtimeUrl(photo.url));
      if (!response.ok) throw new Error(`photo file ${response.status}`);
      const blob = await response.blob();
      const name = photo.originalName || photo.filename;
      const file = new File([blob], name, { type: blob.type || "image/jpeg" });
      if (typeof navigator.canShare === "function" && typeof navigator.share === "function" && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file] });
          return;
        } catch (err) {
          if (isCancel(err)) return;
          // The tap's permission can lapse during a slow fetch: save it the plain way instead.
        }
      }
      saveWithAnchor(file, name);
    } catch {
      say({ kind: "error", text: he ? "לא ניתן להוריד את התמונה. נסו שוב." : "Could not download the photo. Try again." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="photo-actions">
      <div className="photo-actions-buttons">
        {photo.shareUrl ? <button type="button" onClick={share} aria-label={shareLabel} title={shareLabel}><Share2 size={16} aria-hidden="true" /> <span>{he ? "שיתוף" : "Share"}</span></button> : null}
        {photo.url ? <button type="button" onClick={download} disabled={busy} aria-label={downloadLabel} title={downloadLabel}><Download size={16} aria-hidden="true" /> <span>{he ? "הורדה" : "Download"}</span></button> : null}
      </div>
      {notice?.kind === "copied" ? <small className="photo-actions-note" role="status">{notice.text}</small> : null}
      {notice?.kind === "error" ? <small className="photo-actions-note form-error" role="alert">{notice.text}</small> : null}
      {notice?.kind === "manual" ? (
        <label className="photo-actions-manual">
          <small>{he ? "העתיקו את הקישור:" : "Copy the link:"}</small>
          <input ref={field} readOnly dir="ltr" value={notice.text} aria-label={he ? "קישור לתמונה" : "Photo link"} onFocus={(event) => event.currentTarget.select()} />
        </label>
      ) : null}
    </div>
  );
}
