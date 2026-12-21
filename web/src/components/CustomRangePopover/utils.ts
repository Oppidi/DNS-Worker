/**
 * @file utils.ts
 * @description Pure date/time parsing, formatting, and calendar grid helpers for CustomRangePopover.
 */

export interface DateTimeRangeValue {
  start: string;
  end: string;
}

export interface CalendarCell {
  dateStr: string;
  day: number;
  inCurrentMonth: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Formats a `Date` as `YYYY-MM-DD`.
 */
export function formatDatePart(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Formats a `Date` as `HH:mm`.
 */
export function formatTimePart(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Formats a `Date` as local `datetime-local` format (`YYYY-MM-DDTHH:mm`).
 */
export function formatDateTimeLocal(d: Date): string {
  return `${formatDatePart(d)}T${formatTimePart(d)}`;
}

/**
 * Parses a local `YYYY-MM-DDTHH:mm` or `YYYY-MM-DD HH:mm` string into a `Date`.
 * Returns `null` for malformed or out-of-range inputs.
 */
export function parseDateTimeLocal(input: string): Date | null {
  const trimmed = input.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }

  const parsed = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed;
}

/**
 * Extracts the `YYYY-MM-DD` portion of a `datetime-local` string.
 */
export function extractDatePart(value: string): string {
  return value.length >= 10 ? value.slice(0, 10) : "";
}

/**
 * Extracts the `HH:mm` portion of a `datetime-local` string.
 */
export function extractTimePart(value: string, fallback = "00:00"): string {
  return value.length >= 16 ? value.slice(11, 16) : fallback;
}

/**
 * Formats `{ start, end }` for display inside the single range input.
 */
export function formatDisplayRange(start: string, end: string): string {
  const cleanStart = start.replace("T", " ").slice(0, 16);
  const cleanEnd = end.replace("T", " ").slice(0, 16);
  if (!cleanStart && !cleanEnd) return "";
  return `${cleanStart} ~ ${cleanEnd}`;
}

/**
 * Parses a single-line range input string separated by `~`, `→`, `->`, or ` to `.
 * Automatically orders start <= end when the user enters them reversed.
 */
export function parseRangeTextInput(text: string): DateTimeRangeValue | null {
  const parts = text.split(/\s*(?:~|→|->|\bto\b)\s*/i);
  if (parts.length !== 2) return null;

  const first = parseDateTimeLocal(parts[0]);
  const second = parseDateTimeLocal(parts[1]);
  if (!first || !second) return null;

  const [startDate, endDate] =
    first.getTime() <= second.getTime() ? [first, second] : [second, first];

  return {
    start: formatDateTimeLocal(startDate),
    end: formatDateTimeLocal(endDate),
  };
}

/**
 * Clamps a `{ start, end }` pair so neither exceeds `maxStr` and `start <= end`.
 */
export function normalizeRange(
  start: string,
  end: string,
  maxStr: string
): DateTimeRangeValue | null {
  const startDate = parseDateTimeLocal(start);
  const endDate = parseDateTimeLocal(end);
  const maxDate = parseDateTimeLocal(maxStr);
  if (!startDate || !endDate || !maxDate) return null;

  let s = startDate;
  let e = endDate;
  if (s.getTime() > e.getTime()) {
    const tmp = s;
    s = e;
    e = tmp;
  }
  if (e.getTime() > maxDate.getTime()) {
    e = maxDate;
  }
  if (s.getTime() > e.getTime()) {
    s = e;
  }

  return {
    start: formatDateTimeLocal(s),
    end: formatDateTimeLocal(e),
  };
}

/**
 * Builds a default `{ start, end }` window ending at `maxStr`.
 */
export function buildDefaultRange(
  maxStr: string,
  durationSeconds: number
): DateTimeRangeValue {
  const endDate = parseDateTimeLocal(maxStr) ?? new Date();
  const safeDurationMs = Math.max(60, durationSeconds) * 1000;
  const startDate = new Date(endDate.getTime() - safeDurationMs);
  return {
    start: formatDateTimeLocal(startDate),
    end: formatDateTimeLocal(endDate),
  };
}

/**
 * Returns localized short weekday names starting from Sunday.
 */
export function getWeekdayLabels(locale: string): string[] {
  const formatter = new Intl.DateTimeFormat(locale, { weekday: "short" });
  // 2024-01-07 is a Sunday
  return Array.from({ length: 7 }, (_, i) =>
    formatter.format(new Date(2024, 0, 7 + i))
  );
}

/**
 * Generates a 42-cell (6 × 7) Sunday-first calendar grid for the given month.
 */
export function getMonthGrid(year: number, monthIndex: number): CalendarCell[] {
  const firstDay = new Date(year, monthIndex, 1);
  const startWeekday = firstDay.getDay();
  const gridStart = new Date(year, monthIndex, 1 - startWeekday);

  const cells: CalendarCell[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(
      gridStart.getFullYear(),
      gridStart.getMonth(),
      gridStart.getDate() + i
    );
    cells.push({
      dateStr: formatDatePart(d),
      day: d.getDate(),
      inCurrentMonth: d.getMonth() === monthIndex,
    });
  }
  return cells;
}
