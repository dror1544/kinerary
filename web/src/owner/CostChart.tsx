import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { axisLabel, buildSlots, dayLabel, labelIndexes, niceScale, slotName, type DayRowInput } from "./cost-chart-model";

/**
 * Cost per day, as plain SVG: the Cost page's "Over time" view, above the table that stays. One series in one colour (the owner shell's
 * accent, set in the stylesheet), one slot for every day of the chosen range, a dollar axis with a few light gridlines, and the exact
 * figure of each day in one fixed line above the chart (on hover and on focus; there is no floating tooltip). The table below the chart
 * carries the same numbers and is the text alternative.
 *
 * It is drawn in real pixels: the width is measured and the picture is exactly that wide, so the text stays one size on a phone and a
 * desktop alike, and only the number of day names and the height change.
 */

const FALLBACK_WIDTH = 640;
const MAX_BAR = 36;
const TOP = 10;
const BOTTOM = 24;
const RIGHT = 6;

/** The width of the element the callback ref is given, kept current. The element is state, so a chart that first rendered nothing still measures once it has a box. */
function useWidth(): [number, (element: HTMLDivElement | null) => void] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) return undefined;
    const read = () => setWidth(element.clientWidth);
    read();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [width, setElement];
}

const HINT = "Choose a bar for the exact figure.";

export function CostChart({ from, to, rows, truncated = false }: { from: string; to: string; rows: DayRowInput[]; truncated?: boolean }) {
  const slots = useMemo(() => buildSlots(from, to, rows), [from, to, rows]);
  const [measured, holder] = useWidth();
  const bars = useRef<Array<SVGGElement | null>>([]);
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const [rovingChoice, setRoving] = useState<number | null>(null);
  // A tap or a click chooses a bar and keeps it: a phone has no hover, and a tapped bar may not take focus.
  const [picked, setPicked] = useState<number | null>(null);

  if (rows.length === 0 || slots.length === 0) return null;
  if (truncated) return <p className="subtle">This range has more days than can be charted here. Choose a shorter period; the table below lists every day it has.</p>;

  const width = measured > 0 ? measured : FALLBACK_WIDTH;
  const height = width < 520 ? 180 : 220;
  const costs = slots.map((slot) => slot.cost ?? 0);
  const scale = niceScale(Math.max(0, ...costs));
  const labels = scale.ticks.map((tick) => axisLabel(tick, scale.step));
  const left = Math.ceil(Math.max(...labels.map((label) => label.length)) * 6.6) + 12;
  const plotWidth = Math.max(40, width - left - RIGHT);
  const plotHeight = height - TOP - BOTTOM;
  const base = TOP + plotHeight;
  const slotWidth = plotWidth / slots.length;
  const gap = slotWidth < 2 ? 0 : Math.max(1, Math.min(slotWidth * 0.25, 10));
  const barWidth = Math.max(0.75, Math.min(slotWidth - gap, MAX_BAR));
  const named = new Set(labelIndexes(slots.length, plotWidth));
  const lastWithCalls = slots.reduce((found, slot, index) => (slot.calls > 0 ? index : found), 0);
  const roving = Math.min(rovingChoice ?? lastWithCalls, slots.length - 1);
  const shown = hovered ?? focused ?? picked;
  const anyUnknown = slots.some((slot) => slot.unpriced > 0);
  const yOf = (value: number) => base - (value / scale.max) * plotHeight;

  function move(event: KeyboardEvent, index: number) {
    const target = event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? slots.length - 1 : null;
    if (target === null) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(slots.length - 1, target));
    bars.current[next]?.focus();
  }

  return (
    <div className="cost-chart">
      <p className="cost-chart-readout" data-testid="cost-chart-readout">{shown !== null && slots[shown] ? slotName(slots[shown]) : HINT}</p>
      <div className="cost-chart-plot" ref={holder}>
        <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="group" aria-label="Cost per day">
          <title>Cost per day</title>
          {scale.ticks.map((tick, index) => (
            <g key={tick}>
              <line className="cost-chart-grid" x1={left} x2={width - RIGHT} y1={yOf(tick)} y2={yOf(tick)} />
              <text className="cost-chart-axis" x={left - 8} y={yOf(tick)} dy="0.32em" textAnchor="end">{labels[index]}</text>
            </g>
          ))}
          {slots.map((slot, index) => {
            const x = left + index * slotWidth;
            const middle = x + slotWidth / 2;
            const barHeight = slot.cost !== null && slot.cost > 0 ? Math.max(1, (slot.cost / scale.max) * plotHeight) : 0;
            const top = base - barHeight;
            return (
              <g
                key={slot.day} ref={(element) => { bars.current[index] = element; }} className="cost-chart-slot" role="img" aria-label={slotName(slot)}
                tabIndex={index === roving ? 0 : -1} onKeyDown={(event) => move(event, index)}
                onFocus={() => { setFocused(index); setRoving(index); }} onBlur={() => setFocused(null)}
                onMouseEnter={() => setHovered(index)} onMouseLeave={() => setHovered(null)} onClick={() => { setPicked(index); setRoving(index); }}
              >
                <rect className="cost-chart-hit" x={x} y={TOP} width={slotWidth} height={plotHeight} />
                {barHeight > 0 ? <rect className="cost-chart-bar" x={middle - barWidth / 2} y={top} width={barWidth} height={barHeight} rx={Math.min(2, barWidth / 2)} /> : null}
                {slot.unpriced > 0 ? <circle className="cost-chart-unknown" cx={middle} cy={Math.max(TOP + 3, top - 6)} r={slotWidth < 6 ? 2 : 3} /> : null}
              </g>
            );
          })}
          {slots.map((slot, index) => {
            if (!named.has(index)) return null;
            const middle = left + index * slotWidth + slotWidth / 2;
            // A name never runs past the plot: the first and last lean inward when their bar is too near the edge.
            const anchor = middle - 18 < left ? "start" : middle + 18 > width - RIGHT ? "end" : "middle";
            const x = anchor === "start" ? left : anchor === "end" ? width - RIGHT : middle;
            return <text key={slot.day} className="cost-chart-day" x={x} y={base + 16} textAnchor={anchor}>{dayLabel(slot.day)}</text>;
          })}
        </svg>
      </div>
      {anyUnknown ? <p className="cost-chart-legend"><span className="cost-chart-legend-dot" aria-hidden="true">•</span> some calls that day have no known cost</p> : null}
    </div>
  );
}
