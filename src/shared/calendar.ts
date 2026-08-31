/**
 * Calendar arithmetic for the date and time popovers.
 *
 * Chromium draws a perfectly good calendar for `input[type="date"]`, in its own
 * light theme, at its own size, with its own typography - and offers no way to
 * change any of it. Drawing one here means doing the arithmetic here.
 *
 * Everything in this module works in *local* civil time and never in UTC. The
 * meeting date a person picks is the date on their wall, and going through
 * `toISOString` would hand back the previous day for anyone west of Greenwich
 * for most of their afternoon - a bug that only appears for some users, in some
 * timezones, some of the time.
 */

/** A civil date with no time and no zone: exactly what a date field holds. */
export interface CivilDate {
  readonly year: number;
  /** 1-12, not the 0-11 `Date` uses. Off-by-one months are not worth the risk. */
  readonly month: number;
  readonly day: number;
}

/** One cell in the month grid. */
export interface DayCell {
  readonly date: CivilDate;
  /** False for the leading and trailing days borrowed from adjacent months. */
  readonly inMonth: boolean;
  readonly iso: string;
}

export const WEEKDAY_INITIALS: readonly string[] = ["M", "T", "W", "T", "F", "S", "S"];

const MONTH_NAMES: readonly string[] = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
];

function pad(value: number, width = 2): string {
  return String(Math.abs(value)).padStart(width, "0");
}

/** `yyyy-mm-dd`, the format the field stores and the one `input[type=date]` used. */
export function formatIsoDate({ year, month, day }: CivilDate): string {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/**
 * Parse `yyyy-mm-dd`, rejecting dates that do not exist.
 *
 * `new Date("2025-02-30")` rolls into March rather than failing, which is how a
 * typo becomes a wrong answer instead of an error. The round trip through
 * `daysInMonth` is what refuses it.
 */
export function parseIsoDate(input: string): CivilDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
  if (match === null) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** Days in a month, with the Gregorian leap rule rather than a modulo-4 guess. */
export function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Step a month, carrying the year. Used by the popover's two arrows. */
export function addMonths({ year, month }: { year: number; month: number }, delta: number): {
  readonly year: number;
  readonly month: number;
} {
  const zeroBased = year * 12 + (month - 1) + delta;
  return { year: Math.floor(zeroBased / 12), month: (((zeroBased % 12) + 12) % 12) + 1 };
}

export function monthName(month: number): string {
  return MONTH_NAMES[month - 1] ?? "";
}

/**
 * The six-week grid a month is drawn on, Monday first.
 *
 * Always six rows, so the popover does not change height as the person pages
 * through months - a calendar that grows and shrinks under the cursor makes the
 * next arrow move while it is being clicked.
 */
export function monthGrid(year: number, month: number): readonly DayCell[] {
  // getDay() is Sunday-first; this app's week starts on Monday.
  const firstWeekday = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const previous = addMonths({ year, month }, -1);
  const previousLength = daysInMonth(previous.year, previous.month);
  const length = daysInMonth(year, month);

  const cells: DayCell[] = [];
  for (let index = 0; index < 42; index += 1) {
    const offset = index - firstWeekday;

    let date: CivilDate;
    let inMonth = true;
    if (offset < 0) {
      date = { ...previous, day: previousLength + offset + 1 };
      inMonth = false;
    } else if (offset >= length) {
      date = { ...addMonths({ year, month }, 1), day: offset - length + 1 };
      inMonth = false;
    } else {
      date = { year, month, day: offset + 1 };
    }

    cells.push({ date, inMonth, iso: formatIsoDate(date) });
  }
  return cells;
}

/** Today, read from the local clock rather than from a UTC instant. */
export function todayLocal(now: Date = new Date()): CivilDate {
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

/**
 * Minutes since midnight, from `hh:mm`.
 *
 * The stored shape for a schedule is a minute count, so this is the boundary
 * where a typed or picked string becomes one.
 */
export function parseClock(input: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(input.trim());
  if (match === null) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/** `hh:mm` from minutes since midnight, wrapping a value outside the day. */
export function formatClock(minuteOfDay: number): string {
  const wrapped = ((Math.round(minuteOfDay) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(wrapped / 60))}:${pad(wrapped % 60)}`;
}

/**
 * The minute options the picker offers.
 *
 * Quarter hours, not sixty minutes. A schedule this application can honour only
 * while it is open does not need a precision it cannot keep, and four rows are
 * scannable where sixty are a scroll.
 */
export const QUARTER_MINUTES: readonly number[] = [0, 15, 30, 45];

/** Every hour, as the popover's left column. */
export const HOURS: readonly number[] = Array.from({ length: 24 }, (_, hour) => hour);
