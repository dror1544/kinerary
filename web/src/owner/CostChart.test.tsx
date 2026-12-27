import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CostChart } from "./CostChart";
import type { DayRowInput } from "./cost-chart-model";

const row = (key: string, calls: number, costUsd: string | null, unpricedCalls = 0): DayRowInput => ({ key, calls, costUsd, unpricedCalls });
const dayBefore = (to: string, back: number) => new Date(Date.parse(`${to}T00:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);

describe("CostChart", () => {
  it("is an image-group called 'Cost per day' with one focusable bar per day, oldest left, each named with its exact figure", () => {
    render(<CostChart from="2026-12-24" to="2026-12-28" rows={[row("2026-12-24", 2, "0.4"), row("2026-12-26", 412, "6.2", 3), row("2026-12-28", 1, "0.05")]} />);
    expect(screen.getByRole("group", { name: "Cost per day" })).toBeInTheDocument();
    const bars = screen.getAllByRole("img");
    expect(bars.map((bar) => bar.getAttribute("aria-label"))).toEqual([
      "24 Dec: $0.40, 2 calls", "25 Dec: no calls", "26 Dec: $6.20, 412 calls, 3 with unknown cost", "27 Dec: no calls", "28 Dec: $0.05, 1 call",
    ]);
    expect(screen.getByRole("img", { name: /26 Dec: \$6\.20, 412 calls, 3 with unknown cost/ })).toHaveAttribute("tabindex");
  });

  it("keeps a zero day as a slot, so the bars after it do not move up", () => {
    const { container } = render(<CostChart from="2026-12-01" to="2026-12-03" rows={[row("2026-12-01", 1, "1"), row("2026-12-03", 1, "1")]} />);
    const xs = [...container.querySelectorAll("rect.cost-chart-bar")].map((el) => Number(el.getAttribute("x")));
    expect(xs).toHaveLength(2);
    const slotWidth = Number(container.querySelector("rect.cost-chart-hit")!.getAttribute("width"));
    expect(xs[1]! - xs[0]!).toBeCloseTo(2 * slotWidth, 3);
  });

  it("has a value axis in dollars, with 3 to 5 light gridlines and no vertical ones", () => {
    const { container } = render(<CostChart from="2026-12-24" to="2026-12-26" rows={[row("2026-12-25", 4, "9.5")]} />);
    expect([...container.querySelectorAll("text.cost-chart-axis")].map((el) => el.textContent)).toEqual(["$0", "$5", "$10"]);
    const lines = [...container.querySelectorAll("line.cost-chart-grid")];
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line.getAttribute("y1")).toBe(line.getAttribute("y2"));
  });

  it("writes every day name under the bars up to ten days, and about six after that, in the form '26 Dec'", () => {
    const week = render(<CostChart from="2026-12-20" to="2026-12-26" rows={[row("2026-12-26", 1, "1")]} />);
    expect([...week.container.querySelectorAll("text.cost-chart-day")].map((el) => el.textContent)).toEqual(["20 Dec", "21 Dec", "22 Dec", "23 Dec", "24 Dec", "25 Dec", "26 Dec"]);
    week.unmount();
    const month = render(<CostChart from={dayBefore("2026-12-26", 29)} to="2026-12-26" rows={[row("2026-12-26", 1, "1")]} />);
    const names = [...month.container.querySelectorAll("text.cost-chart-day")].map((el) => el.textContent);
    expect(names).toHaveLength(6);
    expect(names[0]).toBe("27 Nov");
    expect(names.at(-1)).toBe("26 Dec");
  });

  it("marks a day with calls of unknown cost with a neutral dot and explains it in one line under the chart", () => {
    const { container } = render(<CostChart from="2026-12-24" to="2026-12-26" rows={[row("2026-12-25", 10, "2", 4), row("2026-12-26", 3, null, 3)]} />);
    expect(container.querySelectorAll("circle.cost-chart-unknown")).toHaveLength(2);
    expect(screen.getByText(/some calls that day have no known cost/i)).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "26 Dec: cost unknown, 3 calls" })).toBeInTheDocument();
    // The marked day is the same colour as the rest: one series, one colour.
    expect(container.querySelectorAll("rect.cost-chart-bar")).toHaveLength(1);
  });

  it("shows no marker and no legend when every call has a known cost", () => {
    const { container } = render(<CostChart from="2026-12-24" to="2026-12-26" rows={[row("2026-12-25", 10, "2")]} />);
    expect(container.querySelector("circle.cost-chart-unknown")).toBeNull();
    expect(screen.queryByText(/no known cost/i)).not.toBeInTheDocument();
  });

  it("shows the same words in one fixed line above the chart on hover and on focus", () => {
    render(<CostChart from="2026-12-24" to="2026-12-26" rows={[row("2026-12-25", 412, "6.2", 3)]} />);
    const readout = screen.getByTestId("cost-chart-readout");
    expect(readout).toHaveTextContent("Choose a bar for the exact figure.");
    const bar = screen.getByRole("img", { name: /25 Dec/ });
    fireEvent.mouseEnter(bar);
    expect(readout).toHaveTextContent("25 Dec: $6.20, 412 calls, 3 with unknown cost");
    fireEvent.mouseLeave(bar);
    expect(readout).toHaveTextContent("Choose a bar for the exact figure.");
    fireEvent.focus(screen.getByRole("img", { name: /24 Dec/ }));
    expect(readout).toHaveTextContent("24 Dec: no calls");
    fireEvent.blur(screen.getByRole("img", { name: /24 Dec/ }));
    expect(readout).toHaveTextContent("Choose a bar for the exact figure.");
  });

  it("a tap or a click on a bar shows its figure and keeps it (a phone has no hover), until another bar is chosen", () => {
    render(<CostChart from="2026-12-24" to="2026-12-26" rows={[row("2026-12-25", 412, "6.2", 3)]} />);
    const readout = screen.getByTestId("cost-chart-readout");
    fireEvent.click(screen.getByRole("img", { name: /25 Dec/ }));
    expect(readout).toHaveTextContent("25 Dec: $6.20, 412 calls, 3 with unknown cost");
    fireEvent.click(screen.getByRole("img", { name: /24 Dec/ }));
    expect(readout).toHaveTextContent("24 Dec: no calls");
  });

  it("has one tab stop and moves between days with the arrow keys", () => {
    render(<CostChart from="2026-12-24" to="2026-12-26" rows={[row("2026-12-26", 1, "1")]} />);
    const bars = screen.getAllByRole("img");
    expect(bars.filter((bar) => bar.getAttribute("tabindex") === "0")).toHaveLength(1);
    bars[1]!.focus();
    fireEvent.keyDown(bars[1]!, { key: "ArrowRight" });
    expect(bars[2]).toHaveFocus();
    fireEvent.keyDown(bars[2]!, { key: "ArrowLeft" });
    expect(bars[1]).toHaveFocus();
    fireEvent.keyDown(bars[1]!, { key: "Home" });
    expect(bars[0]).toHaveFocus();
    fireEvent.keyDown(bars[0]!, { key: "End" });
    expect(bars[2]).toHaveFocus();
  });

  it("draws nothing for no rows (the page says its own empty sentence), a cleared date, or a truncated report, and says why in the last case", () => {
    const empty = render(<CostChart from="2026-12-24" to="2026-12-26" rows={[]} />);
    expect(empty.container).toBeEmptyDOMElement();
    empty.unmount();
    const cleared = render(<CostChart from="" to="2026-12-26" rows={[row("2026-12-26", 1, "1")]} />);
    expect(cleared.container).toBeEmptyDOMElement();
    cleared.unmount();
    render(<CostChart from="2026-12-24" to="2026-12-26" rows={[row("2026-12-26", 1, "1")]} truncated />);
    expect(screen.queryByRole("group", { name: "Cost per day" })).not.toBeInTheDocument();
    expect(screen.getByText(/more days than can be charted/i)).toBeInTheDocument();
  });

  it.each([1, 7, 30, 90])("draws %i day(s): one slot each, bars never wider than a limit and never overlapping", (days) => {
    const to = "2026-12-26";
    const from = dayBefore(to, days - 1);
    const { container } = render(<CostChart from={from} to={to} rows={[row(to, 5, "3"), row(from, 2, "1", 1)]} />);
    expect(within(container).getAllByRole("img")).toHaveLength(days);
    const bars = [...container.querySelectorAll("rect.cost-chart-bar")].map((el) => ({ x: Number(el.getAttribute("x")), w: Number(el.getAttribute("width")) }));
    for (const bar of bars) { expect(bar.w).toBeGreaterThan(0); expect(bar.w).toBeLessThanOrEqual(40); }
    if (bars.length === 2) expect(bars[0]!.x + bars[0]!.w).toBeLessThanOrEqual(bars[1]!.x);
  });

  it("keeps a bar's colour out of the markup: it comes from the stylesheet's accent, so there is one series and one colour", () => {
    const { container } = render(<CostChart from="2026-12-25" to="2026-12-26" rows={[row("2026-12-26", 1, "1")]} />);
    expect(container.querySelector("rect.cost-chart-bar")!.getAttribute("fill")).toBeNull();
  });
});
