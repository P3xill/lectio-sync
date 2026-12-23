import { lectioIdentity, sanitizeLectioDisplayName } from "./account";
import browser from "webextension-polyfill";
import { MAX_SKIPPED_CLOCK_WEEKS } from "./date";
import { sanitizeCalendarColor, sanitizeIntervalMinutes } from "./settings";
import {
  DEFAULT_STATE,
  MAX_SYNC_HORIZON_WEEKS,
  MIN_SYNC_HORIZON_WEEKS,
  type ExtensionState,
  type LectioAccount,
  type SafeError,
  type SourceSnapshotState,
  type SyncSettings,
  type SyncStatus
} from "./types";

// All state reads/updates share one queue in the background context. This
// prevents installation, identity confirmation and sync bookkeeping from
// overwriting one another with snapshots read before a concurrent change.
let stateQueue: Promise<unknown> = Promise.resolve();
function withStateQueue<T>(work: () => Promise<T>): Promise<T> {
  const result = stateQueue.then(work);
  stateQueue = result.then(() => undefined, () => undefined);
  return result;
}

const STATE_KEY = "lectioSyncStateV1";
const MAX_STORED_SNAPSHOTS = 2_000;
const MAX_IDENTIFIER_LENGTH = 512;
const MAX_SOURCE_ID_LENGTH = 500;
const MAX_FINGERPRINT_LENGTH = 128;
const MAX_TIMESTAMP_LENGTH = 40;
const MAX_ERROR_LENGTH = 500;
const LEGACY_DEFAULT_HORIZON_WEEKS = 8;

const SYNC_STATUSES = new Set<SyncStatus>([
  "not_configured",
  "ready",
  "syncing",
  "healthy",
  "lectio_expired",
  "google_disconnected",
  "safe_error"
]);

const SAFE_ERROR_CODES = new Set<SafeError["code"]>([
  "LECTIO_IDENTITY_REQUIRED",
  "LECTIO_AUTH_REQUIRED",
  "LECTIO_UNEXPECTED_PAGE",
  "LECTIO_NETWORK",
  "GOOGLE_AUTH_REQUIRED",
  "GOOGLE_API",
  "SAFARI_CALENDAR_REQUIRED",
  "UNKNOWN"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maximum) : undefined;
}

function boundedIdentifier(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maximum ? trimmed : undefined;
}

function validTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_TIMESTAMP_LENGTH) return undefined;
  const match = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?Z$/);
  if (!match) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === match[1]
    ? value
    : undefined;
}

function sanitizeSettings(value: unknown): SyncSettings {
  const input = isRecord(value) ? value : {};
  const storedHorizon = Number.isInteger(input.horizonWeeks)
    && Number(input.horizonWeeks) >= MIN_SYNC_HORIZON_WEEKS
    && Number(input.horizonWeeks) <= MAX_SYNC_HORIZON_WEEKS
    ? Number(input.horizonWeeks)
    : DEFAULT_STATE.settings.horizonWeeks;
  return {
    intervalMinutes: sanitizeIntervalMinutes(input.intervalMinutes, DEFAULT_STATE.settings.intervalMinutes),
    horizonWeeks: storedHorizon === LEGACY_DEFAULT_HORIZON_WEEKS
      ? MAX_SYNC_HORIZON_WEEKS
      : storedHorizon,
    calendarColor: sanitizeCalendarColor(input.calendarColor, DEFAULT_STATE.settings.calendarColor),
    cancellationMode: input.cancellationMode === "mark" || input.cancellationMode === "remove"
      ? input.cancellationMode
      : DEFAULT_STATE.settings.cancellationMode,
    includeHomework: typeof input.includeHomework === "boolean"
      ? input.includeHomework
      : DEFAULT_STATE.settings.includeHomework,
    includeTitle: typeof input.includeTitle === "boolean"
      ? input.includeTitle
      : DEFAULT_STATE.settings.includeTitle,
    includeDescription: typeof input.includeDescription === "boolean"
      ? input.includeDescription
      : DEFAULT_STATE.settings.includeDescription,
    includeClass: typeof input.includeClass === "boolean"
      ? input.includeClass
      : DEFAULT_STATE.settings.includeClass,
    includeTeacher: typeof input.includeTeacher === "boolean"
      ? input.includeTeacher
      : DEFAULT_STATE.settings.includeTeacher
  };
}

function sanitizeLectioAccount(value: unknown, fallbackConnectedAt?: string): LectioAccount | undefined {
  if (!isRecord(value)) return undefined;
  const schoolId = typeof value.schoolId === "string" && /^\d{1,32}$/.test(value.schoolId)
    ? value.schoolId
    : undefined;
  const identity = lectioIdentity(value);
  if (!schoolId || !identity) return undefined;

  const schoolName = boundedString(value.schoolName, 120);
  const displayName = sanitizeLectioDisplayName(value.displayName);
  return {
    schoolId,
    ...identity,
    ...(value.bindingVersion === 1 ? { bindingVersion: 1 as const } : {}),
    ...(value.personalTimetable === true ? { personalTimetable: true as const } : {}),
    ...(schoolName ? { schoolName } : {}),
    ...(displayName ? { displayName } : {}),
    connectedAt: validTimestamp(value.connectedAt)
      ?? fallbackConnectedAt
      ?? new Date().toISOString()
  };
}

function sanitizeLastError(value: unknown, fallbackOccurredAt?: string): SafeError | undefined {
  if (!isRecord(value)) return undefined;
  const code = typeof value.code === "string" && SAFE_ERROR_CODES.has(value.code as SafeError["code"])
    ? value.code as SafeError["code"]
    : "UNKNOWN";
  const message = boundedString(value.message, MAX_ERROR_LENGTH)
    ?? "The action could not be completed safely.";
  const technicalDetail = boundedString(value.technicalDetail, MAX_ERROR_LENGTH);
  return {
    code,
    message,
    occurredAt: validTimestamp(value.occurredAt)
      ?? fallbackOccurredAt
      ?? new Date().toISOString(),
    ...(technicalDetail ? { technicalDetail } : {}),
    ...(typeof value.calendarMayHaveChanged === "boolean"
      ? { calendarMayHaveChanged: value.calendarMayHaveChanged }
      : {})
  };
}

function validSourceId(value: string): boolean {
  return value.length > 0
    && value.length <= MAX_SOURCE_ID_LENGTH
    && !["__proto__", "constructor", "prototype"].includes(value)
    && /^[A-Za-z0-9_./?=&:%+-]+$/.test(value);
}

function sanitizeSnapshots(value: unknown): Record<string, SourceSnapshotState> {
  if (!isRecord(value)) return {};
  const entries: Array<[string, SourceSnapshotState]> = [];
  const timestamps = new Map<string, string | undefined>();
  const snapshotTimestamp = (value: unknown): string | undefined => {
    if (typeof value !== "string" || value.length > MAX_TIMESTAMP_LENGTH) return undefined;
    if (timestamps.has(value)) return timestamps.get(value);
    const validated = validTimestamp(value);
    if (timestamps.size < MAX_STORED_SNAPSHOTS) timestamps.set(value, validated);
    return validated;
  };
  for (const [sourceId, candidate] of Object.entries(value)) {
    if (!validSourceId(sourceId) || !isRecord(candidate)) continue;
    const fingerprint = boundedIdentifier(candidate.fingerprint, MAX_FINGERPRINT_LENGTH);
    const lastSeenAt = snapshotTimestamp(candidate.lastSeenAt);
    if (!fingerprint || !lastSeenAt) continue;
    const missingStreak = candidate.missingStreak === 0 || candidate.missingStreak === 1
      ? candidate.missingStreak
      : 0;
    const lectioStatus = candidate.lectioStatus === "confirmed"
      || candidate.lectioStatus === "changed"
      || candidate.lectioStatus === "cancelled"
      ? candidate.lectioStatus
      : undefined;
    entries.push([sourceId, {
      fingerprint,
      missingStreak,
      lastSeenAt,
      ...(lectioStatus ? { lectioStatus } : {})
    }]);
  }
  if (entries.length > MAX_STORED_SNAPSHOTS) {
    const timestamps = new Map(entries.map(([id, snapshot]) => [id, Date.parse(snapshot.lastSeenAt)]));
    entries.sort((left, right) => timestamps.get(right[0])! - timestamps.get(left[0])!);
  }
  return Object.fromEntries(entries.slice(0, MAX_STORED_SNAPSHOTS));
}

function isMondayKey(week: string): boolean {
  const date = new Date(`${week}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === week && date.getUTCDay() === 1;
}

function sanitizeWeekKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const weeks = [...new Set(value.filter((week): week is string =>
    typeof week === "string" && /^\d{4}-\d{2}-\d{2}$/.test(week) && isMondayKey(week)))]
    .sort().slice(0, MAX_SKIPPED_CLOCK_WEEKS);
  return weeks.length > 0 ? weeks : undefined;
}

function sanitizeState(value: unknown, trustedSnapshots?: Record<string, SourceSnapshotState>): ExtensionState {
  const stored = isRecord(value) ? value : {};
  const lastAttemptAt = validTimestamp(stored.lastAttemptAt);
  const lastSuccessAt = validTimestamp(stored.lastSuccessAt);
  const fullSyncThrough = validTimestamp(stored.fullSyncThrough);
  const lastCompleteSyncAt = validTimestamp(stored.lastCompleteSyncAt);
  const nextSyncAt = validTimestamp(stored.nextSyncAt);
  const googleCalendarId = boundedIdentifier(stored.googleCalendarId, MAX_IDENTIFIER_LENGTH);
  const googleCalendarName = boundedString(stored.googleCalendarName, 120);
  const status = typeof stored.status === "string" && SYNC_STATUSES.has(stored.status as SyncStatus)
    ? stored.status as SyncStatus
    : DEFAULT_STATE.status;
  const rotationCursor = Number.isSafeInteger(stored.rotationCursor)
    && Number(stored.rotationCursor) >= 0
    && Number(stored.rotationCursor) < Number.MAX_SAFE_INTEGER
    ? Number(stored.rotationCursor)
    : DEFAULT_STATE.rotationCursor;
  const lectioAccount = sanitizeLectioAccount(stored.lectioAccount, lastSuccessAt ?? lastAttemptAt);
  const lastError = sanitizeLastError(stored.lastError, lastAttemptAt ?? lastSuccessAt);
  const skippedClockWeeks = sanitizeWeekKeys(stored.skippedClockWeeks);

  return {
    status,
    rotationCursor,
    settings: sanitizeSettings(stored.settings),
    sourceSnapshots: trustedSnapshots ?? sanitizeSnapshots(stored.sourceSnapshots),
    ...(lectioAccount ? { lectioAccount } : {}),
    ...(googleCalendarId ? { googleCalendarId } : {}),
    ...(stored.calendarReconnectRequired === true ? { calendarReconnectRequired: true as const } : {}),
    ...(googleCalendarId && googleCalendarName ? { googleCalendarName } : {}),
    ...(lastAttemptAt ? { lastAttemptAt } : {}),
    ...(lastSuccessAt ? { lastSuccessAt } : {}),
    ...(lastSuccessAt && skippedClockWeeks ? { skippedClockWeeks } : {}),
    ...(lastSuccessAt && lastCompleteSyncAt ? { lastCompleteSyncAt } : {}),
    // 0.4.5 stored one flag without its weeks. Read the whole horizon once to
    // find them instead of letting a rotating sync drop the notice.
    ...(fullSyncThrough && stored.lastSyncSkippedMarkers !== true ? { fullSyncThrough } : {}),
    ...(nextSyncAt ? { nextSyncAt } : {}),
    ...(lastError ? { lastError } : {})
  };
}

async function readState(includeSnapshots: boolean): Promise<ExtensionState> {
  // Remove obsolete pairing data when upgrading to the standalone extension.
  const credentialKey = "lectioSyncNativeBridgeCredentialV1";
  const stored = await browser.storage.local.get([STATE_KEY, credentialKey]);
  const rawState = stored[STATE_KEY];
  const state = sanitizeState(rawState, includeSnapshots ? undefined : {});
  if (isRecord(rawState) && [
    "nativeBridgeMode", "nativeBridgePaired", "nativeAppAvailable",
    "isMacOS", "nativePromotionDismissedAt"
  ].some((key) => key in rawState)) {
    await browser.storage.local.set({ [STATE_KEY]: includeSnapshots ? state : sanitizeState(rawState) });
  }
  if (credentialKey in stored) await browser.storage.local.remove(credentialKey);
  return state;
}

export function getState(): Promise<ExtensionState> {
  return withStateQueue(() => readState(true));
}

/** Popup/identity checks never use reconciliation snapshots. */
export function getStateSummary(): Promise<ExtensionState> {
  return withStateQueue(() => readState(false));
}

export async function setState(state: ExtensionState): Promise<void> {
  await withStateQueue(() => browser.storage.local.set({ [STATE_KEY]: sanitizeState(state) }));
}

/** `patch` may be computed from the current state inside the state queue. */
export function patchState(
  update: Partial<ExtensionState> | ((current: ExtensionState) => Partial<ExtensionState>),
  beforeWrite?: (current: ExtensionState) => void
): Promise<ExtensionState> {
  return withStateQueue(async () => {
    const current = await readState(true);
    const patch = typeof update === "function" ? update(current) : update;
    const next: ExtensionState = {
      ...current,
      ...patch,
      settings: patch.settings ? { ...current.settings, ...patch.settings } : current.settings,
      sourceSnapshots: patch.sourceSnapshots ?? current.sourceSnapshots
    };
    // getState already validated unchanged snapshots. Revalidate only a supplied
    // replacement; avoid scanning thousands of entries for a status/settings patch.
    const sanitized = sanitizeState(next, patch.sourceSnapshots === undefined ? current.sourceSnapshots : undefined);
    beforeWrite?.(current);
    await browser.storage.local.set({ [STATE_KEY]: sanitized });
    return sanitized;
  });
}

export async function clearState(requireCalendarConfirmation = false): Promise<void> {
  await withStateQueue(async () => {
    if (requireCalendarConfirmation) {
      // Reset all account data without allowing a cached destination to be
      // automatically picked up by an unrelated owner after the reset.
      await browser.storage.local.set({ [STATE_KEY]: { calendarReconnectRequired: true } });
    } else await browser.storage.local.remove(STATE_KEY);
  });
}
