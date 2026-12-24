const COPENHAGEN_TIME_ZONE = "Europe/Copenhagen";
const COPENHAGEN_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: COPENHAGEN_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

let COPENHAGEN_DATETIME_FORMATTER: Intl.DateTimeFormat | undefined;

let DISPLAY_TIME_FORMATTER: Intl.DateTimeFormat | undefined;

let DISPLAY_DATETIME_FORMATTER: Intl.DateTimeFormat | undefined;

export interface IsoWeek {
  week: number;
  year: number;
  monday: Date;
}

export function getIsoWeek(date: Date): IsoWeek {
  const parts = COPENHAGEN_DATE_FORMATTER.formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const utc = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  const monday = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
  const originalDay = monday.getUTCDay() || 7;
  monday.setUTCDate(monday.getUTCDate() - originalDay + 1);
  return { week, year: utc.getUTCFullYear(), monday };
}

export function addWeeks(date: Date, weeks: number): Date {
  return new Date(date.getTime() + weeks * 7 * 86_400_000);
}

export function lectioWeekValue(date: Date): string {
  const { week, year } = getIsoWeek(date);
  return `${String(week).padStart(2, "0")}${year}`;
}

/** Monday (YYYY-MM-DD) of the Copenhagen ISO week holding a date. */
export function isoWeekKey(date: Date): string {
  return getIsoWeek(date).monday.toISOString().slice(0, 10);
}

export const MAX_SKIPPED_CLOCK_WEEKS = 60;

/**
 * Weeks whose latest read contained a skipped multi-clock row. A sync only
 * replaces the result for the weeks it read, so a rotating sync keeps the
 * notice for weeks it did not read. Weeks before `from` or from `through`
 * on are no longer synchronized and are dropped.
 */
export function nextSkippedClockWeeks(
  previous: readonly string[] | undefined, read: Iterable<string>, found: Iterable<string>, from: string, through: string
): string[] | undefined {
  const readWeeks = new Set(read);
  const weeks = new Set([...(previous ?? []).filter(week => !readWeeks.has(week)), ...found]);
  const result = [...weeks].filter(week => week >= from && week < through).sort().slice(0, MAX_SKIPPED_CLOCK_WEEKS);
  return result.length > 0 ? result : undefined;
}

/**
 * Popup text naming the weeks with skipped multi-clock rows. Weeks that have
 * passed or lie beyond the horizon are hidden before the next sync drops them.
 */
export function skippedClockWeeksNotice(
  weeks: readonly string[] | undefined, horizonWeeks: number, now = new Date()
): string | undefined {
  const monday = getIsoWeek(now).monday;
  const from = isoWeekKey(monday);
  const through = isoWeekKey(addWeeks(monday, horizonWeeks + 1));
  const current = (weeks ?? []).filter(week => week >= from && week < through);
  if (current.length === 0) return undefined;
  const numbers = [...new Set([...current].sort().map(week => String(getIsoWeek(new Date(`${week}T12:00:00Z`)).week)))];
  const list = new Intl.ListFormat("da", { style: "long", type: "conjunction" }).format(numbers);
  return `Skemaposter med flere tidspunkter og uden aktivitetslink blev sprunget over i uge ${list}. Se dem i Lectio.`;
}

export function getFetchWeekOffsets(initialSync: boolean, horizonWeeks: number, rotationCursor: number): number[] {
  if (initialSync) {
    return Array.from({ length: horizonWeeks + 1 }, (_, offset) => offset);
  }

  const near = [0, 1, 2];
  if (horizonWeeks <= 2) return near.filter((offset) => offset <= horizonWeeks);
  const distantCount = horizonWeeks - 2;
  const rotating = 3 + (rotationCursor % distantCount);
  return [...near, rotating];
}

export function formatCopenhagenDateTime(date: Date): string {
  const formatter = COPENHAGEN_DATETIME_FORMATTER ??= new Intl.DateTimeFormat("en-CA", {
    timeZone: COPENHAGEN_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const parts = formatter.formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}`;
}

export function formatDisplayTime(date: Date): string {
  const formatter = DISPLAY_TIME_FORMATTER ??= new Intl.DateTimeFormat("en-GB", {
    timeZone: COPENHAGEN_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  return formatter.format(date);
}

export function formatDisplayDateTime(date: Date): string {
  const formatter = DISPLAY_DATETIME_FORMATTER ??= new Intl.DateTimeFormat("en-GB", {
    timeZone: COPENHAGEN_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  return formatter.format(date);
}

export { COPENHAGEN_TIME_ZONE };

/** UTC instant for a Copenhagen calendar-day boundary (including DST). */
export function copenhagenDayStart(date: Date): string {
  const midnight = new Date(`${date.toISOString().slice(0, 10)}T00:00:00Z`);
  const local = formatCopenhagenDateTime(midnight);
  const offset = Date.parse(`${local}Z`) - midnight.getTime();
  return new Date(midnight.getTime() - offset).toISOString();
}
