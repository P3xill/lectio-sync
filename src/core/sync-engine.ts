import { hasVerifiedLectioBinding, isPersonalTimetableUrl, lectioIdentityKey } from "./account";
import type { LectioTimetableOwner } from "./types";
import browser from "webextension-polyfill";
import { addWeeks, copenhagenDayStart, formatCopenhagenDateTime, getFetchWeekOffsets, getIsoWeek, isoWeekKey, lectioWeekValue, nextSkippedClockWeeks } from "./date";
import { mapConcurrent } from "./concurrency";
import { withBackgroundActivity } from "./background-activity";
import { fingerprint } from "./crypto";
import { calendarWallTime } from "./calendar-content";
import { toCalendarEvent } from "./calendar-event";
import { reconcileEvents } from "./reconcile";
import { CalendarOwnerMismatch, GoogleApiError, GoogleCalendarAdapter, verifyGoogleOwner } from "./google-calendar";
import { SafariCalendarAdapter } from "./safari-calendar";
import {
  createLectioPageFetcher,
  type LectioPageFetcher,
  LectioPageTooLargeError,
  LectioSessionTabError
} from "./lectio-session";
import type { ParsedSchedule } from "./parser";
import { conflictingFields } from "./conflict";
import { getState, getStateSummary, patchState } from "./storage";
import type {
  CalendarEventInput,
  ExtensionState,
  LectioEvent,
  ManagedCalendarEvent,
  SafeError,
  SourceSnapshotState,
  SyncSummary
} from "./types";

const ALARM_NAME = "lectio-sync-periodic";
const MAX_EVENTS_PER_SYNC = 500;
const STALE_SYNC = Symbol("stale-sync");
const UNKNOWN_ENTRY_MESSAGE = "Dit skema indeholder en post, som Lectio Sync ikke kan læse sikkert endnu. Ingen aftaler blev ændret. Send koden under Vis detaljer til support.";

interface SyncIdentity {
  schoolId: string;
  accountKey: string;
  lectioConnectedAt: string;
  googleCalendarId: string;
  settings: string;
}

type StaleSyncError = SafeError & { [STALE_SYNC]: true };

let maintenanceActive = false;
export function acquireCalendarMaintenance(): () => void {
  if (maintenanceActive || activeSync) throw new Error("Kalenderen bliver opdateret. Vent et øjeblik, og prøv igen.");
  maintenanceActive = true;
  return () => { maintenanceActive = false; };
}

let activeSync: Promise<SyncSummary> | undefined;
let activeSyncCoversFullHorizon = false;
let queuedFullSync: Promise<SyncSummary> | undefined;
let calendarConnectionGeneration = 0;

export function cancelCalendarConnection(): void {
  calendarConnectionGeneration += 1;
}

export function getCalendarConnectionGeneration(): number {
  return calendarConnectionGeneration;
}

export function assertCalendarConnectionGeneration(generation: number): void {
  if (generation !== calendarConnectionGeneration) {
    throw makeSafeError("UNKNOWN", "The calendar connection was cancelled. Close any remaining sign-in window before reconnecting.");
  }
}

function calendarAdapter() {
  return __TARGET_BROWSER__ === "safari" ? new SafariCalendarAdapter() : new GoogleCalendarAdapter();
}

function makeSafeError(code: SafeError["code"], message: string, technicalDetail?: string): SafeError {
  return {
    code,
    message,
    occurredAt: new Date().toISOString(),
    technicalDetail: technicalDetail?.slice(0, 500)
  };
}

function syncIdentity(state: ExtensionState): SyncIdentity | undefined {
  if (!state.lectioAccount || !hasVerifiedLectioBinding(state.lectioAccount) || !state.googleCalendarId || state.calendarReconnectRequired) return undefined;
  return {
    schoolId: state.lectioAccount.schoolId,
    accountKey: lectioIdentityKey(state.lectioAccount),
    lectioConnectedAt: state.lectioAccount.connectedAt,
    googleCalendarId: state.googleCalendarId,
    settings: JSON.stringify(state.settings)
  };
}

function hasSyncIdentity(state: ExtensionState, expected: SyncIdentity): boolean {
  const current = syncIdentity(state);
  return Boolean(
    current
    && current.schoolId === expected.schoolId
    && current.accountKey === expected.accountKey
    && current.lectioConnectedAt === expected.lectioConnectedAt
    && current.googleCalendarId === expected.googleCalendarId
    && current.settings === expected.settings
  );
}

function staleSyncError(calendarMayHaveChanged: boolean): StaleSyncError {
  return {
    ...makeSafeError(
      "UNKNOWN",
      calendarMayHaveChanged
        ? "Synchronization was cancelled because the connected account or calendar changed. The previous calendar may have been updated."
        : "Synchronization was cancelled because the connected account or calendar changed before calendar updates began."
    ),
    ...(calendarMayHaveChanged ? { calendarMayHaveChanged: true } : {}),
    [STALE_SYNC]: true
  };
}

function assertCurrentSyncState(state: ExtensionState, expected: SyncIdentity, calendarMayHaveChanged: boolean): void {
  if (!hasSyncIdentity(state, expected)) throw staleSyncError(calendarMayHaveChanged);
}

async function assertSyncIdentity(expected: SyncIdentity, calendarMayHaveChanged: boolean): Promise<void> {
  assertCurrentSyncState(await getStateSummary(), expected, calendarMayHaveChanged);
}

function markCalendarMayHaveChanged(error: SafeError): SafeError {
  if (error.calendarMayHaveChanged) return error;
  return {
    ...error,
    message: "Calendar synchronization was interrupted. Some changes may have been applied; the next sync will reconcile them.",
    calendarMayHaveChanged: true
  };
}

function lectioParserErrorCode(error: unknown): "AUTH_REQUIRED" | "UNEXPECTED_PAGE" | undefined {
  if (typeof error === "object" && error && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "AUTH_REQUIRED" || code === "UNEXPECTED_PAGE") return code;
  }
  const message = String(error);
  if (/Lectio authentication is required/i.test(message)) return "AUTH_REQUIRED";
  if (/unrecognized activity page|without schedule markers/i.test(message)) return "UNEXPECTED_PAGE";
  return undefined;
}

function groupConsecutive(offsets: number[]): number[][] {
  const sorted = [...new Set(offsets)].sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const offset of sorted) {
    const last = groups.at(-1);
    if (!last || offset !== (last.at(-1) ?? offset) + 1) groups.push([offset]);
    else last.push(offset);
  }
  return groups;
}

function weekWindow(baseMonday: Date, offsets: number[]) {
  const first = offsets[0] ?? 0;
  const last = offsets.at(-1) ?? first;
  return {
    timeMin: copenhagenDayStart(addWeeks(baseMonday, first)),
    timeMax: copenhagenDayStart(addWeeks(baseMonday, last + 1))
  };
}

export function uniqueLectioEvents(events: LectioEvent[]): LectioEvent[] {
  const unique = new Map<string, LectioEvent>();
  for (const event of events) {
    const previous = unique.get(event.sourceId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(event)) {
      throw makeSafeError("LECTIO_UNEXPECTED_PAGE", UNKNOWN_ENTRY_MESSAGE, conflictingFields(previous, event));
    }
    unique.set(event.sourceId, event);
  }
  return [...unique.values()];
}

async function readScheduleWeek(
  account: LectioTimetableOwner, weekDate: Date, fetchLectioPage: LectioPageFetcher, ownerOnly: boolean
): Promise<ParsedSchedule> {
  const params = new URLSearchParams({ week: lectioWeekValue(weekDate) });
  const url = `https://www.lectio.dk/lectio/${encodeURIComponent(account.schoolId)}/SkemaNy.aspx?${params}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetchLectioPage(url, "no-store");
    } catch (error) {
      if (error instanceof LectioPageTooLargeError) {
        throw makeSafeError("LECTIO_UNEXPECTED_PAGE", error.message);
      }
      if (error instanceof LectioSessionTabError) {
        throw makeSafeError("LECTIO_NETWORK", error.message, String(error));
      }
      throw makeSafeError("LECTIO_NETWORK", "Lectio could not be reached.", String(error));
    }

    if (response.type === "opaqueredirect" || response.status === 0 || (response.status >= 300 && response.status < 400)) {
      throw makeSafeError("LECTIO_AUTH_REQUIRED", "Your Lectio login has expired.");
    }
    if (!response.ok) {
      throw makeSafeError("LECTIO_NETWORK", `Lectio returned HTTP ${response.status}.`);
    }

    try {
      // parse5 is substantial; initialize it only when a sync has HTML to parse.
      const { parseLectioSchedule } = await import("./parser");
      // A final URL without a week is accepted only because the dates below
      // must independently place the page in the requested week.
      const finalWeek = isPersonalTimetableUrl(response.url, account.schoolId)
        ? new URL(response.url).searchParams.get("week") : undefined;
      if (finalWeek === undefined || (finalWeek !== null && finalWeek !== params.get("week"))) {
        throw new Error("Lectio returned a different timetable than requested.");
      }
      const parsed = parseLectioSchedule(response.html, response.url, account, { ownerOnly });
      const from = getIsoWeek(weekDate).monday.toISOString().slice(0, 10);
      const through = addWeeks(getIsoWeek(weekDate).monday, 1).toISOString().slice(0, 10);
      if (parsed.dates.length === 0
        || parsed.dates.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date >= through)
        || parsed.events.some(event => event.end <= `${from}T00:00:00` || event.start >= `${through}T00:00:00`)) {
        throw new Error("Lectio returned timetable contents for a different week.");
      }
      return parsed;
    } catch (error) {
      if (lectioParserErrorCode(error) === "AUTH_REQUIRED") {
        throw makeSafeError("LECTIO_AUTH_REQUIRED", "Your Lectio login has expired.");
      }
      if (attempt === 0) continue;
      if (/LS-ENTRY|LS-CONFLICT/.test(String(error))) throw makeSafeError("LECTIO_UNEXPECTED_PAGE", UNKNOWN_ENTRY_MESSAGE, String(error));
      throw makeSafeError("LECTIO_UNEXPECTED_PAGE", "Lectio returned an unexpected page.", String(error));
    }
  }

  throw makeSafeError("LECTIO_UNEXPECTED_PAGE", "Lectio returned an unexpected page.");
}

export function restartMissingCounts(
  snapshots: Record<string, SourceSnapshotState>, ids: ReadonlySet<string>
): Record<string, SourceSnapshotState> {
  if (ids.size === 0) return snapshots;
  const next = { ...snapshots };
  for (const id of ids) {
    if (next[id]?.missingStreak) next[id] = { ...next[id]!, missingStreak: 0 };
  }
  return next;
}

export function scheduleCoverage() {
  return { coveredDates: new Set<string>(), uncertainDates: new Set<string>(), skippedClockWeeks: new Set<string>() };
}

/**
 * Read one week. Dates of a complete read go to coveredDates (evidence that a
 * missing lesson is gone). Days covered by known entries that are not imported
 * go to uncertainDates instead: never evidence for deletion.
 */
export async function fetchScheduleWeek(
  account: LectioTimetableOwner, weekDate: Date, fetchLectioPage: LectioPageFetcher,
  coverage = scheduleCoverage()
): Promise<LectioEvent[]> {
  const parsed = await readScheduleWeek(account, weekDate, fetchLectioPage, false);
  // Keep marker days even when Lectio hides their columns. A Sunday event
  // can extend into a fully read Monday and must still be protected.
  if (parsed.skippedClockRows) coverage.skippedClockWeeks.add(isoWeekKey(weekDate));
  for (const date of parsed.uncertainDates) coverage.uncertainDates.add(date);
  for (const date of parsed.dates) {
    if (!parsed.uncertainDates.includes(date)) coverage.coveredDates.add(date);
  }
  return parsed.events;
}

/** Confirm school, personal timetable, owner/role and week, without reading modules. */
export async function verifyTimetableOwner(account: LectioTimetableOwner, weekDate: Date, fetchLectioPage: LectioPageFetcher): Promise<void> {
  await readScheduleWeek(account, weekDate, fetchLectioPage, true);
}

/** Wall-clock [start, end) of a calendar event, including all-day events. */
function eventSpan(content: ManagedCalendarEvent["content"]): { start: string; end?: string } | undefined {
  const start = content?.start?.date ? `${content.start.date}T00:00:00` : calendarWallTime(content?.start);
  if (!start) return undefined;
  const end = content?.end?.date ? `${content.end.date}T00:00:00` : calendarWallTime(content?.end);
  return { start, end: end && end > start ? end : undefined };
}

/** Monday (YYYY-MM-DD) of the ISO week holding a day. */
function isoWeekMonday(day: string): string {
  const date = new Date(`${day.slice(0, 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function addDays(day: string, count: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

/** Mondays of every ISO week an event's [start, end) touches. */
function eventWeeks(span: { start: string; end?: string }): string[] {
  const first = isoWeekMonday(span.start);
  const lastMoment = span.end ? new Date(Date.parse(`${span.end}Z`) - 1).toISOString() : span.start;
  const last = isoWeekMonday(lastMoment);
  const weeks: string[] = [];
  for (let week = first; week <= last && weeks.length <= 60; ) {
    weeks.push(week);
    week = addDays(week, 7);
  }
  return weeks;
}

/**
 * Stop if a missing managed event lies in a week Lectio did not show. Returns the
 * events reconciliation may act on: events missing on a day of an incomplete
 * read, or on a day a read week does not show, are left untouched and do not count towards deletion. A multi-day
 * event is judged by the read days it overlaps, not only by its first day,
 * because Google lists events that started before the window.
 */
export async function verifyCalendarEvidence(
  account: LectioTimetableOwner, existing: ManagedCalendarEvent[], desired: CalendarEventInput[], dates: Set<string>,
  uncertainDates: Set<string> = new Set(), shown: ReadonlySet<string> = new Set()
): Promise<ManagedCalendarEvent[]> {
  const present = new Set(desired.map(event => event.sourceId));
  if (__TARGET_BROWSER__ !== "safari") await verifyGoogleOwner(account, existing);
  const readDays = [...dates, ...uncertainDates];
  // A week counts as read only when Lectio showed all of its weekdays.
  const readDaySet = new Set(readDays);
  const readWeeks = new Set([...new Set(readDays.map(isoWeekMonday))]
    .filter(monday => [0, 1, 2, 3, 4].every(offset => readDaySet.has(addDays(monday, offset)))));
  const untouched = new Set<ManagedCalendarEvent>();
  for (const event of existing) {
    if (event.status === "cancelled" || present.has(event.sourceId)) continue;
    // Lectio showed this module but it is not wanted (cancelled in "remove"
    // mode). That is positive evidence, not an absence on an uncertain day.
    if (shown.has(event.sourceId)) continue;
    const span = eventSpan(event.content);
    const overlapped = !span ? [] : span.end
      ? readDays.filter(day => span.start < `${day}T24:00:00` && span.end! > `${day}T00:00:00`)
      : readDays.filter(day => day === span.start.slice(0, 10));
    if (overlapped.some(day => uncertainDates.has(day))) {
      untouched.add(event);
      continue;
    }
    if (!overlapped.some(day => dates.has(day))) {
      // On a day Lectio does not show (such as a weekend) in weeks whose
      // weekdays it all showed: no evidence either way, so leave it untouched like an uncertain
      // day instead of blocking every sync until the day has passed.
      if (span && eventWeeks(span).every(week => readWeeks.has(week))) {
        untouched.add(event);
        continue;
      }
      throw makeSafeError("LECTIO_UNEXPECTED_PAGE", "Lectio viste ikke dagen for et manglende modul. Ingen aftaler blev slettet.");
    }
  }
  return existing.filter(event => !untouched.has(event));
}

function trustedActivityUrl(rawUrl: string | undefined, schoolId: string, sourceId: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const url = new URL(rawUrl);
    const expectedPrefix = `/lectio/${encodeURIComponent(schoolId)}/aktivitet/`.toLowerCase();
    const pathname = url.pathname.toLowerCase();
    const allowedPage = pathname === `${expectedPrefix}aktivitetforside2.aspx`
      || pathname === `${expectedPrefix}aktivitetinfo2.aspx`;
    const expectedAbsId = sourceId.startsWith("absid:") ? sourceId.slice("absid:".length) : undefined;
    if (
      url.protocol !== "https:"
      || url.hostname !== "www.lectio.dk"
      || !allowedPage
      || !expectedAbsId
      || url.searchParams.get("absid") !== expectedAbsId
    ) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

async function fetchActivityDetails(event: LectioEvent, schoolId: string, fetchLectioPage: LectioPageFetcher): Promise<LectioEvent> {
  if (event.metadataConflict || !event.sourceId.startsWith("absid:")) return event;
  const url = trustedActivityUrl(event.sourceUrl, schoolId, event.sourceId);
  if (!url) return event;

  let response;
  try {
    response = await fetchLectioPage(url, "no-cache");
  } catch (error) {
    if (error instanceof LectioPageTooLargeError) {
      throw makeSafeError("LECTIO_UNEXPECTED_PAGE", error.message);
    }
    if (error instanceof LectioSessionTabError) {
      throw makeSafeError("LECTIO_NETWORK", error.message, String(error));
    }
    throw makeSafeError("LECTIO_NETWORK", "A Lectio activity page could not be reached.", String(error));
  }

  if (response.type === "opaqueredirect" || response.status === 0 || (response.status >= 300 && response.status < 400)) {
    throw makeSafeError("LECTIO_AUTH_REQUIRED", "Your Lectio login has expired.");
  }
  if (!response.ok) {
    throw makeSafeError("LECTIO_NETWORK", `Lectio returned HTTP ${response.status} for an activity page.`);
  }

  try {
    const { parseLectioActivityDetails } = await import("./parser");
    const details = parseLectioActivityDetails(response.html, response.url || url);
    if (response.url && !trustedActivityUrl(response.url, schoolId, event.sourceId)) {
      throw new Error("Lectio returned a different activity than requested.");
    }
    // Activity pages may describe a former hold. The personal timetable remains
    // authoritative; do not replace its title/notes with another hold's details.
    if (!details.className || !event.className
      || details.className.replace(/\s+/g, " ").trim() !== event.className.replace(/\s+/g, " ").trim()) return event;
    return {
      ...event,
      title: details.title ?? event.title,
      note: details.note ?? event.note
    };
  } catch (error) {
    if (lectioParserErrorCode(error) === "AUTH_REQUIRED") {
      throw makeSafeError("LECTIO_AUTH_REQUIRED", "Your Lectio login has expired.");
    }
    throw makeSafeError("LECTIO_UNEXPECTED_PAGE", "Lectio returned an unexpected activity page.", String(error));
  }
}

export async function enrichActivityDetails(events: LectioEvent[], schoolId: string, fetchLectioPage: LectioPageFetcher): Promise<LectioEvent[]> {
  return mapConcurrent(events, 8, (event) => fetchActivityDetails(event, schoolId, fetchLectioPage));
}

async function notifyError(error: SafeError): Promise<void> {
  if (!browser.notifications?.create) return;
  const title = error.code === "LECTIO_AUTH_REQUIRED" ? "Lectio login expired" : "Lectio Sync paused safely";
  await browser.notifications.create(`lectio-sync-${error.code}`, {
    type: "basic",
    iconUrl: browser.runtime.getURL("icons/icon-128.png"),
    title,
    message: error.message
  }).catch(() => undefined);
}

function isNewCancellation(
  event: CalendarEventInput,
  previous: SourceSnapshotState | undefined,
  hasCompletedSync: boolean
): boolean {
  if (event.lectioStatus !== "cancelled" || !hasCompletedSync) return false;
  if (!previous) return true;
  if (previous.lectioStatus) return previous.lectioStatus !== "cancelled";
  // Older stored snapshots did not include status. Comparing fingerprints avoids
  // announcing modules that were already marked as cancelled before an upgrade.
  return previous.fingerprint !== event.fingerprint;
}

async function notifyCancellations(events: CalendarEventInput[]): Promise<void> {
  if (!browser.notifications?.create) return;
  for (const event of events) {
    const moduleName = event.summary.replace(/^AFLYST\s*·\s*/i, "");
    const startsAt = event.start.replace("T", " ").slice(0, 16);
    await browser.notifications.create(`lectio-cancelled-${event.id}`, {
      type: "basic",
      iconUrl: browser.runtime.getURL("icons/icon-128.png"),
      title: "Module cancelled",
      message: `${moduleName} on ${startsAt} was cancelled in Lectio.`
    }).catch(() => undefined);
  }
}

function errorFromUnknown(error: unknown): SafeError {
  if (error instanceof GoogleApiError && error.status === 401) {
    return makeSafeError("GOOGLE_AUTH_REQUIRED", error.message, error.technicalDetail);
  }
  if (error instanceof GoogleApiError) {
    return makeSafeError("GOOGLE_API", "Google Calendar could not be updated.", error.message);
  }
  if (typeof error === "object" && error && "code" in error && "occurredAt" in error) {
    return error as SafeError;
  }
  if (__TARGET_BROWSER__ === "safari" && /calendar bridge|permission|calendar/i.test(String(error))) {
    return makeSafeError("SAFARI_CALENDAR_REQUIRED", "Allow calendar access in the Lectio Sync app.", String(error));
  }
  return makeSafeError("UNKNOWN", "Synchronization stopped before changing your calendar.", String(error));
}

function isMissingGoogleCalendar(error: unknown): error is GoogleApiError {
  return error instanceof GoogleApiError && (error.status === 404 || error.status === 410);
}

async function resetSyncAlarm(intervalMinutes: number): Promise<string> {
  await browser.alarms.clear(ALARM_NAME);
  await browser.alarms.create(ALARM_NAME, { periodInMinutes: intervalMinutes });
  return new Date(Date.now() + intervalMinutes * 60_000).toISOString();
}

export async function scheduleNextSync(state?: ExtensionState): Promise<void> {
  const current = state ?? await getState();
  const nextSyncAt = await resetSyncAlarm(current.settings.intervalMinutes);
  await patchState({
    nextSyncAt
  });
}

export async function connectCalendar(interactive = true, existingCalendarId?: string): Promise<ExtensionState> {
  const generation = calendarConnectionGeneration;
  const state = await getState();
  assertCalendarConnectionGeneration(generation);
  if (existingCalendarId && __TARGET_BROWSER__ === "safari") throw new Error("Use Apple Calendar setup in Safari.");
  if (state.calendarReconnectRequired && (!interactive || !state.lectioAccount)) {
    throw new Error("Confirm your new timetable before reconnecting its calendar.");
  }
  if (!state.lectioAccount || !hasVerifiedLectioBinding(state.lectioAccount)) {
    throw new Error("Bekræft dit personlige skema, før du forbinder kalenderen.");
  }
  const owner = await fingerprint([state.lectioAccount.schoolId, lectioIdentityKey(state.lectioAccount)]);
  const adapter = __TARGET_BROWSER__ === "safari" ? new SafariCalendarAdapter() : new GoogleCalendarAdapter(state.lectioAccount);
  assertCalendarConnectionGeneration(generation);
  const connected = existingCalendarId
    ? await new GoogleCalendarAdapter(state.lectioAccount).useExistingCalendar(existingCalendarId, interactive)
    : await adapter.ensureConnected(interactive, state.calendarReconnectRequired ? undefined : state.googleCalendarId,
      state.settings.calendarColor, owner);
  assertCalendarConnectionGeneration(generation);
  const nextStatus = state.lectioAccount ? "ready" as const : state.status;
  return patchState({
    googleCalendarId: connected.calendarId,
    googleCalendarName: connected.calendarName,
    calendarReconnectRequired: undefined,
    ...(connected.calendarId !== state.googleCalendarId ? { fullSyncThrough: undefined, sourceSnapshots: {}, lastSuccessAt: undefined, rotationCursor: 0 } : {}),
    status: nextStatus,
    lastError: undefined
  }, () => assertCalendarConnectionGeneration(generation));
}

export async function updateCalendarColor(calendarId: string, calendarColor: string): Promise<void> {
  await calendarAdapter().setColor(calendarId, calendarColor);
}

/** Whether a wall-clock [start, end) span, or a point without end, overlaps any of the given ISO weeks. */
function overlapsWeeks(span: { start: string; end?: string }, mondays: ReadonlySet<string>): boolean {
  for (const monday of mondays) {
    const from = `${monday}T00:00:00`;
    const until = `${addDays(monday, 7)}T00:00:00`;
    if (span.start < until && (span.end ? span.end > from : span.start >= from)) return true;
  }
  return false;
}

/** The instant of a timed calendar value; for a Copenhagen wall time that occurs twice, the earliest or latest. */
function entryInstant(value: { dateTime?: unknown; date?: unknown; timeZone?: unknown } | undefined, latest: boolean): number | undefined {
  const raw = value?.dateTime;
  if (typeof raw !== "string" || value?.date !== undefined) return undefined;
  const parts = raw.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/i);
  if (!parts) return undefined;
  const [, wallTime = "", digits, zone] = parts;
  const time = wallTime.slice(11);
  if (!isCalendarDate(wallTime.slice(0, 10)) || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)) return undefined;
  // Fractions finer than a millisecond round away from the read window's inside.
  const milliseconds = Number(`0.${digits ?? "0"}`) * 1000;
  const fraction = latest ? Math.ceil(milliseconds) : Math.floor(milliseconds);
  if (zone) {
    const instant = Date.parse(`${wallTime}${zone}`);
    return Number.isFinite(instant) ? instant + fraction : undefined;
  }
  if (value?.timeZone !== "Europe/Copenhagen") return undefined;
  const wall = Date.parse(`${wallTime}Z`);
  if (!Number.isFinite(wall)) return undefined;
  // Copenhagen is one or two hours ahead of UTC.
  const candidates = [3_600_000, 7_200_000].map(offset => wall - offset)
    .filter(instant => formatCopenhagenDateTime(new Date(instant)) === wallTime);
  if (candidates.length === 0) return undefined;
  return (latest ? Math.max(...candidates) : Math.min(...candidates)) + fraction;
}

function isCalendarDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
}

/**
 * Whether Google may list a calendar entry for any of the given ISO weeks;
 * undefined when its times cannot be read safely. Timed values are compared
 * as instants. All-day entries are filtered in the calendar's own time zone,
 * which the user may have changed, so they are widened by the largest offset.
 */
function entryMayOverlapWeeks(content: ManagedCalendarEvent["content"], mondays: ReadonlySet<string>): boolean | undefined {
  const start = content?.start;
  const end = content?.end;
  const weekStart = (monday: string) => Date.parse(copenhagenDayStart(new Date(`${monday}T12:00:00Z`)));
  const overlaps = (from: number, until: number) =>
    [...mondays].some(monday => from < weekStart(addDays(monday, 7)) && until > weekStart(monday));
  if ((start?.date !== undefined && start?.dateTime !== undefined) || (end?.date !== undefined && end?.dateTime !== undefined)) return undefined;
  if (start?.date !== undefined || end?.date !== undefined) {
    if (!isCalendarDate(start?.date) || !isCalendarDate(end?.date) || end.date <= start.date) return undefined;
    const widen = 14 * 3_600_000;
    return overlaps(Date.parse(`${start.date}T00:00:00Z`) - widen, Date.parse(`${end.date}T00:00:00Z`) + widen);
  }
  const from = entryInstant(start, false);
  const until = entryInstant(end, true);
  return from !== undefined && until !== undefined && until > from ? overlaps(from, until) : undefined;
}

/** An absence count a rotating read could not confirm, with what that read saw. */
interface CarriedCount { count: number; shownUnwanted: boolean; listed: boolean }

async function performSync(
  fullHorizon = false, carried: Readonly<Record<string, CarriedCount>> = {}, rotationWeeks: ReadonlySet<string> = new Set()
): Promise<SyncSummary> {
  const state = await getState();
  if (!state.lectioAccount) throw makeSafeError("LECTIO_AUTH_REQUIRED", "Connect Lectio first.");
  if (!state.googleCalendarId || state.calendarReconnectRequired) throw makeSafeError("GOOGLE_AUTH_REQUIRED", "Connect Google Calendar first.");
  if (!hasVerifiedLectioBinding(state.lectioAccount)) {
    const error = makeSafeError("LECTIO_IDENTITY_REQUIRED", "Confirm your personal Lectio timetable before synchronization. Open Lectio Sync and choose Verify timetable.");
    await patchState({ status: "safe_error", lastError: error });
    throw error;
  }
  const lectioAccount = state.lectioAccount;
  const activeCalendarId = state.googleCalendarId;
  const identity = syncIdentity(state)!;
  let calendarMutationStarted = false;
  let calendarMissing = false;

  try {
    await patchState({ status: "syncing", lastAttemptAt: new Date().toISOString(), lastError: undefined },
      current => assertCurrentSyncState(current, identity, false));
    const baseMonday = getIsoWeek(new Date()).monday;
    const requiredFullSyncThrough = addWeeks(baseMonday, state.settings.horizonWeeks + 1).toISOString();
    const initialSync = !state.lastSuccessAt;
    const coverageIncomplete = !state.fullSyncThrough
      || Date.parse(state.fullSyncThrough) < Date.parse(requiredFullSyncThrough);
    const completeHorizon = initialSync || fullHorizon || coverageIncomplete;
    const offsets = getFetchWeekOffsets(
      completeHorizon,
      state.settings.horizonWeeks,
      state.rotationCursor
    );
    const fetchLectioPage = createLectioPageFetcher();
    const coverage = scheduleCoverage();
    const weeks = await mapConcurrent(offsets, 4, (offset) => fetchScheduleWeek(
      lectioAccount,
      addWeeks(baseMonday, offset),
      fetchLectioPage, coverage
    ));
    const desiredSource = weeks.flat();

    const uniqueDesiredSource = uniqueLectioEvents(desiredSource);
    if (uniqueDesiredSource.length > MAX_EVENTS_PER_SYNC) {
      throw makeSafeError("LECTIO_UNEXPECTED_PAGE", "Lectio returned too many events in one synchronization.");
    }
    const enrichedSource = state.settings.includeTitle || state.settings.includeDescription
      ? await enrichActivityDetails(uniqueDesiredSource, lectioAccount.schoolId, fetchLectioPage)
      : uniqueDesiredSource;
    const calendarSource = await mapConcurrent(enrichedSource, 16, (event) =>
      toCalendarEvent(event, lectioAccount, state.settings)
    );
    const newlyCancelled = calendarSource.filter((event) =>
      isNewCancellation(event, state.sourceSnapshots[event.sourceId], Boolean(state.lastSuccessAt))
    );
    const desired = state.settings.cancellationMode === "remove"
      ? calendarSource.filter((event) => event.lectioStatus !== "cancelled")
      : calendarSource;

    await assertSyncIdentity(identity, false);
    const adapter = calendarAdapter();
    const listExisting = async (calendarId: string) => {
      const groups = await mapConcurrent(groupConsecutive(offsets), 2, (group) =>
        adapter.listManaged(calendarId, weekWindow(baseMonday, group))
      );
      return groups.flat();
    };

    let existing;
    try {
      existing = await listExisting(activeCalendarId);
    } catch (error) {
      if (__TARGET_BROWSER__ === "safari" || !isMissingGoogleCalendar(error)) throw error;

      // A 404 can also mean that OAuth is now using a different Google
      // account. Never redirect background writes to an inferred calendar.
      calendarMissing = true;
      throw makeSafeError("GOOGLE_AUTH_REQUIRED", "The connected calendar is unavailable. Reconnect your calendar before synchronization.");
    }
    const uniqueExisting = [...new Map(existing.map((event) => [event.id, event])).values()];
    let reconcilable: ManagedCalendarEvent[];
    try {
      reconcilable = await verifyCalendarEvidence(lectioAccount, uniqueExisting, desired, coverage.coveredDates, coverage.uncertainDates,
        new Set(calendarSource.map(event => event.sourceId)));
    } catch (error) {
      if (error instanceof CalendarOwnerMismatch) {
        calendarMissing = true;
        await new GoogleCalendarAdapter().forgetDestination(activeCalendarId).catch(() => undefined);
      }
      throw error;
    }
    const nowIso = new Date().toISOString();
    const wanted = new Set(desired.map(event => event.sourceId));
    const listed = new Set(uniqueExisting.filter(event => event.status !== "cancelled").map(event => event.sourceId));
    const shown = new Map(calendarSource.map(event => [event.sourceId, event]));
    // A complete re-read continues a count the rotating read could not
    // confirm only for a module Lectio still shows as unwanted (cancelled in
    // "remove" mode), with a live calendar entry, and only where the rotating
    // read had no contrary or uncertain evidence: it showed the module as
    // unwanted too, or read none of the weeks the module spans. The entry must
    // have been listed by the rotating read, or lie outside the weeks it
    // read: an entry missing there was removed, and a restored one starts over.
    const previous = { ...state.sourceSnapshots };
    for (const [id, carry] of Object.entries(carried)) {
      const snapshot = previous[id];
      const event = shown.get(id);
      if (!snapshot || !event || wanted.has(id) || !listed.has(id) || carry.count <= snapshot.missingStreak) continue;
      const moduleOutOfSight = !overlapsWeeks(event, rotationWeeks);
      const entryOutOfSight = uniqueExisting.filter(entry => entry.sourceId === id && entry.status !== "cancelled")
        .every(entry => entryMayOverlapWeeks(entry.content, rotationWeeks) === false);
      if ((carry.shownUnwanted || moduleOutOfSight) && (carry.listed || entryOutOfSight)) {
        previous[id] = { ...snapshot, missingStreak: carry.count };
      }
    }
    const reconciliation = reconcileEvents(desired, reconcilable, previous, nowIso);

    const covered = new Set([
      ...calendarSource.map((event) => event.sourceId),
      ...reconcilable.map((event) => event.sourceId)
    ]);
    const nextSnapshots: Record<string, SourceSnapshotState> = { ...state.sourceSnapshots };
    for (const sourceId of covered) delete nextSnapshots[sourceId];
    Object.assign(nextSnapshots, reconciliation.nextSnapshots);
    // An incomplete read restarts the absence count instead of continuing it.
    const reconciled = new Set(reconcilable);
    for (const event of uniqueExisting) {
      const snapshot = nextSnapshots[event.sourceId];
      if (!reconciled.has(event) && snapshot?.missingStreak) nextSnapshots[event.sourceId] = { ...snapshot, missingStreak: 0 };
    }
    for (const event of calendarSource) {
      const snapshot = nextSnapshots[event.sourceId];
      nextSnapshots[event.sourceId] = {
        fingerprint: event.fingerprint,
        missingStreak: snapshot?.missingStreak ?? 0,
        lastSeenAt: nowIso,
        lectioStatus: event.lectioStatus
      };
    }
    // After a complete read, a count without a live calendar entry in the
    // horizon has nothing left to count: the entry is gone or long past.
    if (completeHorizon) {
      for (const [id, snapshot] of Object.entries(nextSnapshots)) {
        if (snapshot.missingStreak && !listed.has(id)) nextSnapshots[id] = { ...snapshot, missingStreak: 0 };
      }
    }
    const restarted = new Set(Object.entries(state.sourceSnapshots)
      .filter(([id, snapshot]) => snapshot.missingStreak > 0 && !nextSnapshots[id]?.missingStreak).map(([id]) => id));

    if (!completeHorizon) {
      // In "remove" mode, a module Lectio shows as cancelled may have its
      // calendar entry in a week this rotating read did not list, or in a
      // protected week, while the module itself is shown in a week this read
      // did not cover. A rotating read never deletes and cannot settle those
      // counts. It switches to a complete read when it sees such a module
      // without its entry, either with a count or for the first time after it
      // was wanted (so it had an entry), or when it would restart the count of
      // a protected entry of a module shown as cancelled since the last
      // complete read. Other counts behave as in 0.4.5.
      const removing = state.settings.cancellationMode === "remove";
      const deleting = new Set(reconciliation.operations.flatMap(operation => operation.kind === "delete" ? [operation.sourceId] : []));
      const unconfirmed = new Set<string>();
      for (const event of calendarSource) {
        const snapshot = state.sourceSnapshots[event.sourceId];
        if (!wanted.has(event.sourceId) && !listed.has(event.sourceId) && snapshot
          && (snapshot.missingStreak > 0 || snapshot.lectioStatus !== "cancelled")) unconfirmed.add(event.sourceId);
      }
      for (const id of restarted) {
        const snapshot = state.sourceSnapshots[id]!;
        // Only a module shown as cancelled since the last complete read: one
        // that a complete read no longer found is settled as in 0.4.5.
        const shownSinceComplete = !state.lastCompleteSyncAt || Date.parse(snapshot.lastSeenAt) >= Date.parse(state.lastCompleteSyncAt);
        if (removing && !wanted.has(id) && snapshot.lectioStatus === "cancelled" && shownSinceComplete) unconfirmed.add(id);
      }
      for (const id of deleting) unconfirmed.delete(id);
      if (unconfirmed.size > 0 || deleting.size > 0) {
        // Record this read first, so a row or module that disappears between
        // the two reads, or a failed re-read, cannot shorten the two complete
        // observations required for deletion. Planned deletions keep their
        // count for the complete read to confirm.
        const recorded = new Set([...restarted].filter(id => !deleting.has(id)));
        await patchState(current => ({ sourceSnapshots: restartMissingCounts(current.sourceSnapshots, recorded) }),
          current => assertCurrentSyncState(current, identity, false));
        // An entry Google lists as deleted starts over.
        const deletedEntries = new Set(uniqueExisting.filter(event => event.status === "cancelled").map(event => event.sourceId));
        const carry = Object.fromEntries([...unconfirmed]
          .filter(id => state.sourceSnapshots[id]!.missingStreak > 0 && (listed.has(id) || !deletedEntries.has(id)))
          .map(id => [id, { count: state.sourceSnapshots[id]!.missingStreak, shownUnwanted: shown.has(id), listed: listed.has(id) }]));
        return performSync(true, carry, new Set(offsets.map(offset => isoWeekKey(addWeeks(baseMonday, offset)))));
      }
    }
    if (reconciliation.operations.length > MAX_EVENTS_PER_SYNC) {
      throw makeSafeError("LECTIO_UNEXPECTED_PAGE", "Too many calendar changes were required in one synchronization.");
    }
    // Save every count this sync restarts before the first calendar write. If
    // the update or a later step fails, an older count can then not shorten
    // the two observations required before a later deletion, for example of
    // a restored entry.
    if (restarted.size > 0) {
      await patchState(current => ({ sourceSnapshots: restartMissingCounts(current.sourceSnapshots, restarted) }),
        current => assertCurrentSyncState(current, identity, false));
    }
    await assertSyncIdentity(identity, false);
    let summary: SyncSummary;
    try {
      summary = await adapter.apply(activeCalendarId, reconciliation.operations, async () => {
        await assertSyncIdentity(identity, calendarMutationStarted);
        calendarMutationStarted = true;
      });
    } catch (error) {
      if (__TARGET_BROWSER__ === "safari" || !calendarMutationStarted) throw error;
      const interrupted = errorFromUnknown(error);
      throw {
        ...interrupted,
        message: "Calendar synchronization was interrupted. Some changes may have been applied; the next sync will reconcile them.",
        calendarMayHaveChanged: true
      } satisfies SafeError;
    }
    await assertSyncIdentity(identity, calendarMutationStarted);

    const nextSyncAt = await resetSyncAlarm(state.settings.intervalMinutes);
    await assertSyncIdentity(identity, calendarMutationStarted);
    await patchState({
      status: "healthy",
      lastSuccessAt: nowIso,
      // Rotating syncs read only some weeks; keep the notice for the others.
      skippedClockWeeks: nextSkippedClockWeeks(
        state.skippedClockWeeks, offsets.map(offset => isoWeekKey(addWeeks(baseMonday, offset))), coverage.skippedClockWeeks,
        isoWeekKey(baseMonday), isoWeekKey(new Date(requiredFullSyncThrough))
      ),
      ...(completeHorizon ? { fullSyncThrough: requiredFullSyncThrough, lastCompleteSyncAt: nowIso } : {}),
      lastAttemptAt: nowIso,
      lastError: undefined,
      nextSyncAt,
      rotationCursor: initialSync ? 0 : state.rotationCursor + 1,
      sourceSnapshots: nextSnapshots
    }, current => assertCurrentSyncState(current, identity, calendarMutationStarted));
    await notifyCancellations(newlyCancelled);
    return summary;
  } catch (error) {
    let safeError = errorFromUnknown(error);
    if (calendarMutationStarted) safeError = markCalendarMayHaveChanged(safeError);
    if (typeof error === "object" && error !== null && STALE_SYNC in error) {
      throw safeError;
    }
    const status = safeError.code === "LECTIO_AUTH_REQUIRED"
      ? "lectio_expired" as const
      : safeError.code === "GOOGLE_AUTH_REQUIRED"
        ? "google_disconnected" as const
        : "safe_error" as const;
    const recorded = await patchState({
      status, lastError: safeError, nextSyncAt: undefined,
      ...(calendarMissing ? {
        googleCalendarId: undefined, googleCalendarName: undefined, calendarReconnectRequired: true as const, fullSyncThrough: undefined
      } : {})
    },
      current => assertCurrentSyncState(current, identity, calendarMutationStarted)).catch(() => undefined);
    if (recorded) await notifyError(safeError).catch(() => undefined);
    throw safeError;
  }
}

export function runSync(fullHorizon = false): Promise<SyncSummary> {
  if (maintenanceActive) return Promise.reject(new Error("Calendar repair is running. Automatic sync will resume afterwards."));
  if (activeSync) {
    if (!fullHorizon || activeSyncCoversFullHorizon) return activeSync;
    if (queuedFullSync) return queuedFullSync;

    const precedingSync = activeSync;
    const queued = precedingSync.then(
      () => {
        clearActiveSync(precedingSync);
        return runSync(true);
      },
      () => {
        clearActiveSync(precedingSync);
        return runSync(true);
      }
    );
    queuedFullSync = queued;
    void queued.then(
      () => { if (queuedFullSync === queued) queuedFullSync = undefined; },
      () => { if (queuedFullSync === queued) queuedFullSync = undefined; }
    );
    return queued;
  }

  const sync = __TARGET_BROWSER__ === "firefox"
    ? withBackgroundActivity(() => performSync(fullHorizon), () => browser.runtime.getPlatformInfo())
    : performSync(fullHorizon);
  activeSync = sync;
  activeSyncCoversFullHorizon = fullHorizon;
  void sync.then(
    () => clearActiveSync(sync),
    () => clearActiveSync(sync)
  );
  return sync;
}

function clearActiveSync(sync: Promise<SyncSummary>): void {
  if (activeSync !== sync) return;
  activeSync = undefined;
  activeSyncCoversFullHorizon = false;
}

export { ALARM_NAME };
