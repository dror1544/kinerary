import type { ReactNode } from "react";
import { ChevronRight, Lock } from "lucide-react";

/**
 * One tile per service on the organizer dashboard's new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1): the service's
 * mark, its name, ONE short line and ONE state. Everything else opens in a side panel.
 *
 * The five states of the design's "One tile, five states": `on`, `connect` (not connected, and the person can), `attention`
 * (connected but needs them), `soon` (not available yet) and `locked` (signed in through Telegram: the thing needs a password).
 * A tile with an `onOpen` is a real button; one without (`soon`, `locked`) is plain text, never a dead control.
 */
export type TileState = "on" | "connect" | "attention" | "soon" | "locked" | "plain";

const STATE_LABEL: Record<Exclude<TileState, "plain">, string> = { on: "On", connect: "Connect", attention: "Needs attention", soon: "Soon", locked: "Locked" };

export function ServiceTile({ mark, name, line, state, label, onOpen }: {
  mark: ReactNode; name: string; line: string; state: TileState;
  /** Overrides the state's own word ("Active" for a companion that is on). */
  label?: string;
  /** Receives the tile itself so the panel can give focus back to it. */
  onOpen?: (opener: HTMLElement) => void;
}) {
  const word = label ?? (state === "plain" ? "" : STATE_LABEL[state]);
  const body = (
    <>
      <span className="service-tile-mark">{mark}</span>
      <span className="service-tile-text"><span className="service-tile-name">{name}</span><span className="service-tile-line">{line}</span></span>
      {word && (
        <span className={`state-pill state-pill-${state}`}>
          {state === "locked" ? <Lock size={12} aria-hidden="true" /> : state !== "soon" && state !== "connect" ? <span className="state-dot" aria-hidden="true" /> : null}
          {word}
        </span>
      )}
      {onOpen && <ChevronRight className="service-tile-chevron" size={18} aria-hidden="true" />}
    </>
  );
  if (!onOpen) return <div className={`service-tile service-tile-${state}`}>{body}</div>;
  return (
    <button type="button" className={`service-tile service-tile-${state}`} aria-haspopup="dialog" onClick={(event) => onOpen(event.currentTarget)}>
      {body}
    </button>
  );
}
