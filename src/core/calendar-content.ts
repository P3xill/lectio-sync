import { COPENHAGEN_TIME_ZONE, formatCopenhagenDateTime } from "./date";
import type { CalendarContent, CalendarEventInput } from "./types";

export function calendarWallTime(value: CalendarContent["start"]): string | undefined {
  if (!value?.dateTime || value.date) return undefined;
  const raw = value.dateTime;
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw)) {
    const date = new Date(raw);
    return Number.isFinite(date.getTime()) ? formatCopenhagenDateTime(date) : undefined;
  }
  if (value.timeZone === COPENHAGEN_TIME_ZONE && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.0+)?$/.test(raw)) return raw.slice(0, 19);
  return undefined;
}

export function calendarContentMatches(expected: CalendarEventInput, actual: CalendarContent | undefined): boolean {
  if (!actual) return false;
  return (actual.summary ?? "") === expected.summary
    && (actual.description ?? "").replace(/\r\n/g, "\n") === expected.description.replace(/\r\n/g, "\n")
    && (actual.location ?? "") === (expected.location ?? "")
    && calendarWallTime(actual.start) === expected.start
    && calendarWallTime(actual.end) === expected.end
    && (actual.colorSupported === false || (actual.colorId ?? "") === (expected.colorId ?? ""))
    && (actual.transparency ?? "opaque") === expected.transparency;
}
