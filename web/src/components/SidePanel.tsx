import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Info, X } from "lucide-react";

/**
 * The side panel of the organizer dashboard's new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1).
 *
 * A dialog that slides in from the right. Focus moves into it when it opens (onto the panel itself, which is named by its
 * title); Tab stays inside while it is open; Escape, the Close button and a click on the dimmed page close it; and focus goes back
 * to the control that opened it. The page behind does not scroll while it is open.
 *
 * Explanations live behind the (i) button: a sentence wrapped in `<Hint>` is shown in full outside a panel (so the same
 * component renders exactly as before on the old page) and only after the (i) is pressed inside one. The (i) appears only when
 * the panel holds at least one hint. A sentence that says what an action will DO to something is never a hint: it stays where the
 * person decides (the spec's "consequences stay").
 */
type PanelInfo = { open: boolean; register: () => () => void };
const PanelInfoContext = createContext<PanelInfo | null>(null);

/** An explanation: always visible outside a panel, behind the panel's (i) inside one. */
export function Hint({ children }: { children: ReactNode }) {
  const info = useContext(PanelInfoContext);
  const register = info?.register;
  useEffect(() => register?.(), [register]);
  if (!info) return <>{children}</>;
  return info.open ? <div className="panel-info" role="note">{children}</div> : null;
}

/** True inside a side panel. The page's own banner says what a locked session may not do, so a panel need not say it again. */
export function useInPanel(): boolean {
  return useContext(PanelInfoContext) !== null;
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

export function SidePanel({ title, onClose, returnFocusTo, children }: {
  title: string; onClose: () => void;
  /** The control that opened the panel. Safari does not focus a button on click, so the page says which one, rather than the panel guessing from `activeElement`. */
  returnFocusTo?: HTMLElement | null; children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(returnFocusTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const titleId = useId();
  const [infoOpen, setInfoOpen] = useState(false);
  const [hints, setHints] = useState(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const register = useCallback(() => { setHints((count) => count + 1); return () => setHints((count) => count - 1); }, []);
  const info = useMemo(() => ({ open: infoOpen, register }), [infoOpen, register]);

  useLayoutEffect(() => {
    const target = opener.current;
    panel.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      if (target?.isConnected) target.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onCloseRef.current(); return; }
      if (event.key !== "Tab" || !panel.current) return;
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) { event.preventDefault(); panel.current.focus(); return; }
      const first = items[0]!, last = items[items.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === panel.current || !panel.current.contains(active))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (active === last || !panel.current.contains(active))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return createPortal(
    <div className="side-panel-layer">
      <div className="side-panel-backdrop" onClick={onClose} aria-hidden="true" />
      <aside ref={panel} className="side-panel" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="side-panel-head">
          <h2 id={titleId}>{title}</h2>
          {hints > 0 && (
            <button type="button" className="icon-button" aria-label="How this works" aria-expanded={infoOpen} onClick={() => setInfoOpen((open) => !open)}>
              <Info size={20} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose}><X size={20} aria-hidden="true" /></button>
        </div>
        <div className="side-panel-body">
          <PanelInfoContext.Provider value={info}>{children}</PanelInfoContext.Provider>
        </div>
      </aside>
    </div>,
    document.body,
  );
}
