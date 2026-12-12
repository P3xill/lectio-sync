import { lectioIdentityKey } from "./account";
import { COPENHAGEN_TIME_ZONE } from "./date";
import { fingerprint, stableGoogleEventId } from "./crypto";
import type { CalendarEventInput, LectioAccount, LectioEvent, SyncSettings } from "./types";

export async function toCalendarEvent(
  source: LectioEvent,
  account: LectioAccount,
  settings: SyncSettings
): Promise<CalendarEventInput> {
  const cancelled = source.status === "cancelled";
  // Lectio sometimes uses the combined class/teacher/room row as the title.
  // Honour field preferences even when no separate activity title exists.
  const row = source.title.split(/\s*[•·]\s*/u);
  const isMetadata = row.length === 3 && row[0] === source.className
    && row[1] === source.teacher && row[2] === source.location;
  const title = isMetadata && (!settings.includeClass || !settings.includeTeacher)
    ? [settings.includeClass && source.className, settings.includeTeacher && source.teacher, source.location].filter(Boolean).join(" • ")
    : source.title === source.className && !settings.includeClass ? undefined : source.title;
  const baseSummary = (settings.includeTitle && title) || (settings.includeClass && source.className) || "Lectio module";
  const summary = cancelled ? `AFLYST · ${baseSummary}` : baseSummary;
  const descriptionLines = [
    settings.includeDescription && source.note ? `Description:\n${source.note}` : undefined,
    settings.includeClass && source.className ? `Class: ${source.className}` : undefined,
    settings.includeTeacher && source.teacher ? `Teacher: ${source.teacher}` : undefined,
    settings.includeHomework && source.homework ? `Homework:\n${source.homework}` : undefined,
    "Synced privately by Lectio Sync."
  ].filter((value): value is string => Boolean(value));

  const comparable = {
    summary,
    description: descriptionLines.join("\n\n"),
    location: source.location,
    start: source.start,
    end: source.end,
    colorId: cancelled ? "11" : source.status === "changed" ? "5" : undefined,
    transparency: cancelled ? "transparent" as const : "opaque" as const,
    timeZone: COPENHAGEN_TIME_ZONE
  };

  const [id, eventFingerprint] = await Promise.all([
    stableGoogleEventId(account.schoolId, lectioIdentityKey(account), source.sourceId),
    fingerprint(comparable)
  ]);
  return {
    id,
    ...comparable,
    sourceId: source.sourceId,
    fingerprint: eventFingerprint,
    lectioStatus: source.status
  };
}
