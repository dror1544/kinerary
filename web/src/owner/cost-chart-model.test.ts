import { describe, expect, it } from "vitest";
import { axisLabel, buildSlots, dayLabel, labelIndexes, LABEL_GAP, niceScale, slotName, type DayRowInput } from "./cost-chart-model";

const row = (key: string, calls: number, costUsd: string | null, unpricedCalls = 0): DayRowInput => ({ key, calls, costUsd, unpricedCalls });

describe("niceScale", () => {
  it("rounds the top up to a round number with 2 to 4 steps above zero, and starts at zero", () => {
    expect(niceScale(10)).toEqual({ step: 5, max: 10, ticks: [0, 5, 10] });
    expect(niceScale(6.2)).toEqual({ step: 2, max: 8, ticks: [0, 2, 4, 6, 8] });
    expect(niceScale(1234)).toEqual({ step: 500, max: 1500, ticks: [0, 500, 1000, 1500] });
    expect(niceScale(0.003)).toEqual({ step: 0.001, max: 0.003, ticks: [0, 0.001, 0.002, 0.003] });
  });

  it("never divides by zero: no cost at all still gets a scale", () => {
    const scale = niceScale(0);
    expect(scale.max).toBeGreaterThan(0);
    expect(scale.ticks[0]).toBe(0);
    expect(scale.ticks.length).toBeGreaterThanOrEqual(3);
  });

  it("has the biggest value at or under the top, with no more than 5 gridlines, for any size", () => {
    for (const max of [0.0004, 0.05, 0.9, 1, 3.3, 7, 12, 99, 101, 480, 5000, 73000]) {
      const scale = niceScale(max);
      expect(scale.max).toBeGreaterThanOrEqual(max);
      expect(scale.ticks.length).toBeGreaterThanOrEqual(3);
      expect(scale.ticks.length).toBeLessThanOrEqual(5);
      expect(scale.ticks.at(-1)).toBe(scale.max);
    }
  });
});

describe("axisLabel", () => {
  it("says whole dollars when the step is whole, and cents or less when it is not", () => {
    expect(axisLabel(0, 5)).toBe("$0");
    expect(axisLabel(10, 5)).toBe("$10");
    expect(axisLabel(1500, 500)).toBe("$1,500");
    expect(axisLabel(0.05, 0.05)).toBe("$0.05");
    expect(axisLabel(0.5, 0.5)).toBe("$0.50");
    expect(axisLabel(0.003, 0.001)).toBe("$0.003");
  });
});

describe("dayLabel", () => {
  it("reads the day from its text, never through a local time zone", () => {
    expect(dayLabel("2026-12-26")).toBe("26 Dec");
    expect(dayLabel("2026-01-01")).toBe("1 Jan");
    expect(dayLabel("nonsense")).toBe("nonsense");
  });
});

describe("buildSlots", () => {
  it("makes one slot for every day of the range, oldest first, with a gap day as a slot with no calls", () => {
    const slots = buildSlots("2026-12-24", "2026-12-28", [row("2026-12-28", 5, "1.5"), row("2026-12-24", 2, "0.4")]);
    expect(slots.map((s) => s.day)).toEqual(["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"]);
    expect(slots.map((s) => s.calls)).toEqual([2, 0, 0, 0, 5]);
    expect(slots[1]).toMatchObject({ calls: 0, cost: null, unpriced: 0 });
    expect(slots[4]).toMatchObject({ calls: 5, cost: 1.5, costText: "1.5" });
  });

  it("steps over a month end and a year end", () => {
    expect(buildSlots("2026-12-30", "2027-01-02", []).map((s) => s.day)).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(buildSlots("2028-02-28", "2028-03-01", []).map((s) => s.day)).toEqual(["2028-02-28", "2028-02-29", "2028-03-01"]);
  });

  it("is one slot for one day, and keeps a day whose cost is not known as unknown, never zero", () => {
    const slots = buildSlots("2026-12-26", "2026-12-26", [row("2026-12-26", 12, null, 12)]);
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({ calls: 12, cost: null, unpriced: 12 });
  });

  it("ignores rows outside the range and rows with no day", () => {
    const slots = buildSlots("2026-12-25", "2026-12-26", [row("2026-12-01", 9, "9"), { key: null, calls: 3, costUsd: "1", unpricedCalls: 0 }]);
    expect(slots.map((s) => s.calls)).toEqual([0, 0]);
  });

  it("gives no slots for a cleared, reversed or over-long range", () => {
    expect(buildSlots("", "2026-12-26", [])).toEqual([]);
    expect(buildSlots("2026-12-27", "2026-12-26", [])).toEqual([]);
    expect(buildSlots("2026-12-26", "not a day", [])).toEqual([]);
    expect(buildSlots("2020-01-01", "2026-12-26", [])).toEqual([]);
  });

  it("has the right count for 1, 7, 30 and 90 days", () => {
    for (const days of [1, 7, 30, 90]) {
      const to = new Date(Date.UTC(2026, 11, 26));
      const from = new Date(to.getTime() - (days - 1) * 86_400_000);
      expect(buildSlots(from.toISOString().slice(0, 10), "2026-12-26", [])).toHaveLength(days);
    }
  });
});

describe("labelIndexes", () => {
  it("labels every bar when there are few and they fit", () => {
    expect(labelIndexes(7, 600)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(labelIndexes(1, 300)).toEqual([0]);
    expect(labelIndexes(10, 900)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("thins to about six, evenly, ending on the first and last, once there are more than ten", () => {
    for (const n of [11, 30, 90, 400]) {
      const picked = labelIndexes(n, 1100);
      expect(picked).toHaveLength(6);
      expect(picked[0]).toBe(0);
      expect(picked.at(-1)).toBe(n - 1);
    }
  });

  it("thins further on a narrow chart so two labels never touch: ten days on a phone", () => {
    const width = 280;
    const picked = labelIndexes(10, width);
    expect(picked.length).toBeLessThan(10);
    const gaps = picked.slice(1).map((index, i) => ((index - picked[i]!) * width) / 10);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(LABEL_GAP);
  });

  it("never lets labels collide at any count and width", () => {
    for (const n of [2, 3, 5, 8, 10, 12, 30, 90]) {
      for (const width of [200, 280, 600, 1100]) {
        const picked = labelIndexes(n, width);
        picked.slice(1).forEach((index, i) => expect(((index - picked[i]!) * width) / n).toBeGreaterThanOrEqual(LABEL_GAP));
      }
    }
  });
});

describe("slotName", () => {
  it("is the exact figure: day, dollars, calls, and the calls with no known cost", () => {
    expect(slotName({ day: "2026-12-26", calls: 412, cost: 6.2, costText: "6.20", unpriced: 3 })).toBe("26 Dec: $6.20, 412 calls, 3 with unknown cost");
    expect(slotName({ day: "2026-12-26", calls: 1, cost: 0.5, costText: "0.5", unpriced: 0 })).toBe("26 Dec: $0.50, 1 call");
    expect(slotName({ day: "2026-12-26", calls: 1500, cost: 3, costText: "3", unpriced: 0 })).toBe("26 Dec: $3.00, 1,500 calls");
  });

  it("says unknown, not $0, when no call of the day has a cost, and says so plainly for a day with no calls", () => {
    expect(slotName({ day: "2026-12-26", calls: 12, cost: null, costText: null, unpriced: 12 })).toBe("26 Dec: cost unknown, 12 calls");
    expect(slotName({ day: "2026-12-27", calls: 0, cost: null, costText: null, unpriced: 0 })).toBe("27 Dec: no calls");
  });
});
