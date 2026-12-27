import { DEFAULT_CALENDAR_COLOR } from "./settings";

export const SYNC_STATUSES = [
  "not_configured", "ready", "syncing", "healthy", "lectio_expired", "google_disconnected", "safe_error"
] as const;
export type SyncStatus = typeof SYNC_STATUSES[number];

export type CancellationMode = "mark" | "remove";

export type LectioIdentity =
  | { studentId: string; teacherId?: never }
  | { teacherId: string; studentId?: never };

export type LectioTimetableOwner = LectioIdentity & { schoolId: string };

export type LectioAccount = LectioTimetableOwner & {
  schoolName?: string;
  displayName?: string;
  bindingVersion?: 1;
  personalTimetable?: true;
  connectedAt: string;
};

export interface SyncSettings {
  intervalMinutes: number;
  horizonWeeks: number;
  calendarColor: string;
  cancellationMode: CancellationMode;
  includeHomework: boolean;
  includeTitle: boolean;
  includeDescription: boolean;
  includeClass: boolean;
  includeTeacher: boolean;
}

export interface ExtensionState {
  lectioAccount?: LectioAccount;
  googleCalendarId?: string;
  googleCalendarName?: string;
  calendarReconnectRequired?: true;
  status: SyncStatus;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  /** Mondays (YYYY-MM-DD) of synchronized weeks whose latest read skipped a multi-clock row. */
  skippedClockWeeks?: string[];
  fullSyncThrough?: string;
  /** When the latest successful synchronization read the whole horizon. */
  lastCompleteSyncAt?: string;
  nextSyncAt?: string;
  lastError?: SafeError;
  rotationCursor: number;
  settings: SyncSettings;
  sourceSnapshots: Record<string, SourceSnapshotState>;
}

export const SAFE_ERROR_CODES = [
  "LECTIO_IDENTITY_REQUIRED", "LECTIO_AUTH_REQUIRED", "LECTIO_UNEXPECTED_PAGE", "LECTIO_NETWORK",
  "GOOGLE_AUTH_REQUIRED", "GOOGLE_API", "SAFARI_CALENDAR_REQUIRED", "UNKNOWN"
] as const;

export interface SafeError {
  code: typeof SAFE_ERROR_CODES[number];
  message: string;
  occurredAt: string;
  technicalDetail?: string;
  calendarMayHaveChanged?: boolean;
}

export interface LectioEvent {
  sourceId: string;
  title: string;
  note?: string;
  start: string;
  end: string;
  className?: string;
  location?: string;
  teacher?: string;
  homework?: string;
  status: "confirmed" | "changed" | "cancelled";
  sourceUrl?: string;
  metadataConflict?: boolean;
}

export interface SourceSnapshotState {
  fingerprint: string;
  missingStreak: number;
  lastSeenAt: string;
  lectioStatus?: LectioEvent["status"];
}

export interface CalendarEventInput {
  id: string;
  summary: string;
  description: string;
  location?: string;
  start: string;
  end: string;
  colorId?: string;
  transparency: "opaque" | "transparent";
  sourceId: string;
  fingerprint: string;
  lectioStatus: LectioEvent["status"];
}

export interface ManagedCalendarEvent {
  id: string;
  sourceId: string;
  fingerprint?: string;
  status?: string;
  lectioStatus?: LectioEvent["status"];
  etag?: string;
  content?: CalendarContent;
}

export interface CalendarContent {
  summary?: string;
  description?: string;
  location?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  colorId?: string;
  transparency?: string;
  colorSupported?: boolean;
}

export interface LectioCandidate {
  token: string;
  schoolId: string;
  studentId?: string;
  teacherId?: string;
  schoolName?: string;
  displayName?: string;
  personalTimetable?: true;
}

export interface RepairChange {
  kind: "insert" | "update" | "delete";
  title: string;
  start: string;
  previousTitle?: string;
  previousStart?: string;
}

export interface RepairPreview {
  token: string;
  from: string;
  through: string;
  accountLabel: string;
  changes: RepairChange[];
  unchanged: number;
}

export type ReconciliationOperation =
  | { kind: "insert"; event: CalendarEventInput }
  | { kind: "update"; event: CalendarEventInput; eventId: string; expectedEtag?: string }
  | { kind: "delete"; eventId: string; sourceId: string; expectedEtag?: string }
  | { kind: "noop"; eventId: string; sourceId: string };

export interface ReconciliationResult {
  operations: ReconciliationOperation[];
  nextSnapshots: Record<string, SourceSnapshotState>;
}

export interface SyncSummary {
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
  fetched: number;
  completedAt: string;
}

export const MIN_SYNC_HORIZON_WEEKS = 2;
export const MAX_SYNC_HORIZON_WEEKS = 12;

export type RuntimeMessage =
  | { type: "GET_STATE" }
  | { type: "GET_POPUP_STATE" }
  | { type: "START_LECTIO_SETUP" }
  | { type: "CANCEL_LECTIO_CONFIRMATION" }
  | { type: "CONFIRM_LECTIO_ACCOUNT"; token: string }
  | { type: "PREVIEW_REPAIR" }
  | { type: "APPLY_REPAIR"; token: string }
  | { type: "LECTIO_PAGE_SEEN"; url: string; studentId?: string; teacherId?: string; schoolName?: string; displayName?: string; identityEvidence?: string }
  | { type: "CONNECT_GOOGLE"; calendarId?: string }
  | { type: "SYNC_NOW" }
  | { type: "CHECK_LECTIO" }
  | { type: "UPDATE_SETTINGS"; settings: Partial<SyncSettings> }
  | { type: "DISCONNECT"; target: "lectio" | "google" | "all" };

export interface RuntimeResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: SafeError;
}

export const DEFAULT_SETTINGS: SyncSettings = {
  intervalMinutes: 10,
  horizonWeeks: MAX_SYNC_HORIZON_WEEKS,
  calendarColor: DEFAULT_CALENDAR_COLOR,
  cancellationMode: "mark",
  includeHomework: false,
  includeTitle: true,
  includeDescription: true,
  includeClass: true,
  includeTeacher: true
};

export const DEFAULT_STATE: ExtensionState = {
  status: "not_configured",
  rotationCursor: 0,
  settings: DEFAULT_SETTINGS,
  sourceSnapshots: {}
};
