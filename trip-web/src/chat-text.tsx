// A chat message's text, with its web addresses tappable and copyable (owner's ask, 2026-12-04: "when asked for a site or url it
// should be clickable and copiable on the web chat").
//
// The text is still drawn as TEXT, never as markup (ChatDock.tsx header): React text nodes for every run, and an <a> only for an
// address that parses as http(s) with no user name in it. Any other scheme (javascript:, data:, file:) stays text. `www.` with no
// scheme links to https. Sentence punctuation after an address, and a closing bracket the address did not open, stay outside it.
import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

type Lang = "he" | "en";
export type TextPart = { kind: "text"; text: string } | { kind: "link"; text: string; href: string };

const CANDIDATE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/giu;
const TRAILING = /[.,;:!?'"»”’…]+$/u;

function trimAddress(raw: string): string {
  let text = raw;
  for (;;) {
    const before = text;
    text = text.replace(TRAILING, "");
    // A closing bracket the address did not open is the sentence's ("(see https://x.example/a)").
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]] as const) {
      while (text.endsWith(close) && text.split(close).length > text.split(open).length) text = text.slice(0, -1);
    }
    if (text === before) return text;
  }
}

function hrefOf(text: string): string | null {
  const candidate = /^www\./i.test(text) ? `https://${text}` : text;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password || !url.hostname.includes(".")) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let at = 0;
  const push = (run: string) => {
    if (!run) return;
    const last = parts[parts.length - 1];
    if (last?.kind === "text") last.text += run;
    else parts.push({ kind: "text", text: run });
  };
  for (const match of text.matchAll(CANDIDATE)) {
    const start = match.index ?? 0;
    const address = trimAddress(match[0]);
    const href = address ? hrefOf(address) : null;
    push(text.slice(at, start));
    if (href) {
      parts.push({ kind: "link", text: address, href: /^www\./i.test(address) ? href : address });
      at = start + address.length;
    } else {
      at = start;
    }
  }
  push(text.slice(at));
  return parts;
}

function CopyLink({ href, lang }: { href: string; lang: Lang }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const label = copied ? (lang === "he" ? "הקישור הועתק" : "Link copied") : (lang === "he" ? "העתקת הקישור" : "Copy link");
  const onClick = async () => {
    try {
      await navigator.clipboard.writeText(href);
    } catch {
      // No clipboard (an old browser, a refused permission): select the address so the member can copy it by hand.
      const range = document.createRange();
      const anchor = document.querySelector(`a.chat-link[href="${CSS.escape(href)}"]`);
      if (anchor) { range.selectNodeContents(anchor); const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(range); }
      return;
    }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1800);
  };
  return (
    <button type="button" className={`chat-link-copy${copied ? " is-copied" : ""}`} aria-label={label} title={label} onClick={onClick}>
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
    </button>
  );
}

/**
 * The direction the browser's `dir="auto"` would give a whole text: that of its first letter with a direction. A message drawn in
 * several paragraphs (blocks between them) resolves it once, so a Hebrew message whose second place has a Latin name does not flip.
 */
export function textDirection(text: string): "rtl" | "ltr" | "auto" {
  const first = /\p{L}/u.exec(text)?.[0];
  if (!first) return "auto";
  return /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u.test(first) ? "rtl" : "ltr";
}

export function ChatText({ text, lang, dir = "auto" }: { text: string; lang: Lang; dir?: "rtl" | "ltr" | "auto" }) {
  const parts = splitLinks(text);
  return (
    <p className="chat-text" dir={dir}>
      {parts.map((part, i) => part.kind === "text"
        ? part.text
        : (
          <span key={i} className="chat-link-wrap">
            <a className="chat-link" href={part.href} target="_blank" rel="noopener noreferrer nofollow" dir="ltr">{part.text}</a>
            <CopyLink href={part.href} lang={lang} />
          </span>
        ))}
    </p>
  );
}
