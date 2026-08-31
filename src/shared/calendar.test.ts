import { describe, expect, it } from "vitest";

import {
  addMonths,
  daysInMonth,
  formatClock,
  formatIsoDate,
  monthGrid,
  monthName,
  parseClock,
  parseIsoDate,
  todayLocal
} from "./calendar.js";

describe("parseIsoDate", () => {
  it("reads a well-formed date", () => {
    expect(parseIsoDate("2026-08-31")).toEqual({ year: 2026, month: 8, day: 31 });
  });

  it("refuses a date that does not exist rather than rolling it forward", () => {
    // `new Date("2025-02-30")` silently becomes 2 March. A typo must not become
    // a different valid answer.
    expect(parseIsoDate("2025-02-30")).toBeNull();
    expect(parseIsoDate("2025-04-31")).toBeNull();
    expect(parseIsoDate("2025-13-01")).toBeNull();
    expect(parseIsoDate("2025-00-10")).toBeNull();
    expect(parseIsoDate("2025-01-00")).toBeNull();
  });

  it("accepts 29 February only in a leap year", () => {
    expect(parseIsoDate("2024-02-29")).not.toBeNull();
    expect(parseIsoDate("2025-02-29")).toBeNull();
    expect(parseIsoDate("2000-02-29")).not.toBeNull();
    expect(parseIsoDate("1900-02-29")).toBeNull();
  });

  it("refuses shapes that are not yyyy-mm-dd", () => {
    for (const bad of ["", "2026-8-31", "31/08/2026", "2026-08-31T00:00", "nonsense"]) {
      expect(parseIsoDate(bad)).toBeNull();
    }
  });
});

describe("daysInMonth", () => {
  it("knows the short months", () => {
    expect(daysInMonth(2025, 4)).toBe(30);
    expect(daysInMonth(2025, 6)).toBe(30);
    expect(daysInMonth(2025, 9)).toBe(30);
    expect(daysInMonth(2025, 11)).toBe(30);
    expect(daysInMonth(2025, 1)).toBe(31);
  });

  it("applies the full Gregorian leap rule, not modulo four", () => {
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2025, 2)).toBe(28);
    expect(daysInMonth(1900, 2)).toBe(28);
    expect(daysInMonth(2000, 2)).toBe(29);
  });
});

describe("addMonths", () => {
  it("steps within a year", () => {
    expect(addMonths({ year: 2026, month: 8 }, 1)).toEqual({ year: 2026, month: 9 });
    expect(addMonths({ year: 2026, month: 8 }, -1)).toEqual({ year: 2026, month: 7 });
  });

  it("carries the year at both ends", () => {
    expect(addMonths({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
    expect(addMonths({ year: 2026, month: 1 }, -1)).toEqual({ year: 2025, month: 12 });
  });

  it("carries across several years", () => {
    expect(addMonths({ year: 2026, month: 6 }, 30)).toEqual({ year: 2028, month: 12 });
    expect(addMonths({ year: 2026, month: 6 }, -30)).toEqual({ year: 2023, month: 12 });
  });
});

describe("monthGrid", () => {
  it("always returns six weeks, so the popover never changes height", () => {
    for (const month of [1, 2, 6, 12]) {
      expect(monthGrid(2026, month)).toHaveLength(42);
    }
    // February 2026 starts on a Sunday, the worst case for row count.
    expect(monthGrid(2026, 2)).toHaveLength(42);
  });

  it("starts the week on Monday", () => {
    // 1 August 2026 is a Saturday, so the row begins with 27 July.
    const grid = monthGrid(2026, 8);
    expect(grid[0]?.iso).toBe("2026-07-27");
    expect(grid[5]?.iso).toBe("2026-08-01");
  });

  it("marks borrowed days as outside the month", () => {
    const grid = monthGrid(2026, 8);
    expect(grid[0]?.inMonth).toBe(false);
    expect(grid[5]?.inMonth).toBe(true);
    expect(grid.at(-1)?.inMonth).toBe(false);
  });

  it("contains every day of the month exactly once", () => {
    const inside = monthGrid(2026, 8).filter((cell) => cell.inMonth);
    expect(inside).toHaveLength(31);
    expect(new Set(inside.map((cell) => cell.iso)).size).toBe(31);
  });

  it("borrows correctly across a year boundary", () => {
    const january = monthGrid(2026, 1);
    expect(january[0]?.date.year).toBe(2025);
    expect(january[0]?.date.month).toBe(12);

    const december = monthGrid(2026, 12);
    expect(december.at(-1)?.date.year).toBe(2027);
    expect(december.at(-1)?.date.month).toBe(1);
  });
});

describe("formatIsoDate", () => {
  it("pads to a fixed width so values sort as text", () => {
    expect(formatIsoDate({ year: 2026, month: 8, day: 1 })).toBe("2026-08-01");
    expect(formatIsoDate({ year: 999, month: 12, day: 31 })).toBe("0999-12-31");
  });

  it("round trips through parseIsoDate", () => {
    const date = { year: 2026, month: 2, day: 29 - 1 };
    expect(parseIsoDate(formatIsoDate(date))).toEqual(date);
  });
});

describe("monthName", () => {
  it("names a month, and answers empty for one that is not", () => {
    expect(monthName(8)).toBe("August");
    expect(monthName(0)).toBe("");
    expect(monthName(13)).toBe("");
  });
});

describe("todayLocal", () => {
  it("reads the local calendar rather than a UTC instant", () => {
    // Late evening local time is already tomorrow in UTC for eastern zones and
    // still yesterday for western ones. The wall date is what a date field means.
    const evening = new Date(2026, 7, 31, 23, 30);
    expect(todayLocal(evening)).toEqual({ year: 2026, month: 8, day: 31 });

    const earlyMorning = new Date(2026, 0, 1, 0, 15);
    expect(todayLocal(earlyMorning)).toEqual({ year: 2026, month: 1, day: 1 });
  });
});

describe("parseClock", () => {
  it("reads hh:mm into minutes since midnight", () => {
    expect(parseClock("00:00")).toBe(0);
    expect(parseClock("09:00")).toBe(540);
    expect(parseClock("23:59")).toBe(1439);
    expect(parseClock("9:05")).toBe(545);
  });

  it("refuses times outside the day", () => {
    expect(parseClock("24:00")).toBeNull();
    expect(parseClock("12:60")).toBeNull();
    expect(parseClock("")).toBeNull();
    expect(parseClock("9")).toBeNull();
    expect(parseClock("09:5")).toBeNull();
  });
});

describe("formatClock", () => {
  it("pads both halves", () => {
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(540)).toBe("09:00");
    expect(formatClock(1439)).toBe("23:59");
  });

  it("wraps a value outside the day instead of printing an impossible time", () => {
    expect(formatClock(1440)).toBe("00:00");
    expect(formatClock(-60)).toBe("23:00");
  });

  it("round trips with parseClock", () => {
    for (const minute of [0, 1, 540, 725, 1439]) {
      expect(parseClock(formatClock(minute))).toBe(minute);
    }
  });
});
