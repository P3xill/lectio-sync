import browser from "webextension-polyfill";
import { withBackgroundActivity } from "./background-activity";
import { hasVerifiedLectioBinding, lectioIdentityKey, personalTimetableLabel } from "./account";
import { toCalendarEvent } from "./calendar-event";
import { calendarWallTime } from "./calendar-content";
import { addWeeks, copenhagenDayStart, getIsoWeek, isoWeekKey, nextSkippedClockWeeks } from "./date";
import { fingerprint } from "./crypto";
import { mapConcurrent } from "./concurrency";
import { createLectioPageFetcher } from "./lectio-session";
import { GoogleCalendarAdapter } from "./google-calendar";
import { SafariCalendarAdapter } from "./safari-calendar";
import { reconcileEvents } from "./reconcile";
import { getState, getStateSummary, patchState } from "./storage";
import { acquireCalendarMaintenance, enrichActivityDetails, fetchScheduleWeek, restartMissingCounts, scheduleCoverage, uniqueLectioEvents, verifyCalendarEvidence } from "./sync-engine";
import type { ExtensionState, ReconciliationOperation, RepairPreview, SyncSummary } from "./types";

const MAX_REPAIR_EVENTS = 2_000;
const LOOKBACK_WEEKS = 12;
const PLAN_LIFETIME_MS = 10 * 60_000;
let pendingPlan: { token: string; digest: string; expiresAt: number } | undefined;

function binding(state: ExtensionState): string {
  if (!state.lectioAccount || !hasVerifiedLectioBinding(state.lectioAccount) || !state.googleCalendarId || state.calendarReconnectRequired) {
    throw new Error("Confirm your personal timetable and connect your calendar before checking repairs.");
  }
  return JSON.stringify([state.lectioAccount.schoolId, lectioIdentityKey(state.lectioAccount), state.lectioAccount.connectedAt, state.googleCalendarId]);
}
const adapter = () => __TARGET_BROWSER__ === "safari" ? new SafariCalendarAdapter() : new GoogleCalendarAdapter();

async function readRepair() {
  const state = await getStateSummary();
  const key = binding(state);
  const account = state.lectioAccount!;
  const base = getIsoWeek(new Date()).monday;
  const offsets = Array.from({ length: LOOKBACK_WEEKS + state.settings.horizonWeeks + 1 }, (_, index) => index - LOOKBACK_WEEKS);
  const window = { timeMin: copenhagenDayStart(addWeeks(base, -LOOKBACK_WEEKS)), timeMax: copenhagenDayStart(addWeeks(base, state.settings.horizonWeeks + 1)) };
  const fetchPage = createLectioPageFetcher();
  const coverage = scheduleCoverage();
  const weeks = await mapConcurrent(offsets, 4, offset => fetchScheduleWeek(account, addWeeks(base, offset), fetchPage, coverage));
  const sources = uniqueLectioEvents(weeks.flat());
  if (sources.length > MAX_REPAIR_EVENTS) throw new Error("Too many modules to repair safely in one review.");
  const enriched = state.settings.includeTitle || state.settings.includeDescription
    ? await enrichActivityDetails(sources, account.schoolId, fetchPage) : sources;
  const calendar = await mapConcurrent(enriched, 16, event => toCalendarEvent(event, account, state.settings));
  const desired = state.settings.cancellationMode === "remove" ? calendar.filter(event => event.lectioStatus !== "cancelled") : calendar;
  const listed = await adapter().listManaged(state.googleCalendarId!, window);
  if (listed.length > MAX_REPAIR_EVENTS) throw new Error("Too many calendar events to repair safely in one review.");
  // Reconciliation keeps the first matching duplicate. Use the same order
  // for selection and the digest even if the calendar reorders its results.
  const existing = [...listed].sort((a, b) => a.id.localeCompare(b.id));
  // Events missing from an incomplete week are neither proposed nor changed.
  const reconcilable = await verifyCalendarEvidence(account, existing, desired, coverage.coveredDates, coverage.uncertainDates,
    new Set(calendar.map(event => event.sourceId)));
  const reconciliation = reconcileEvents(desired, reconcilable, "reviewed-repair", new Date().toISOString());
  if (reconciliation.operations.length > MAX_REPAIR_EVENTS) throw new Error("Too many changes to repair safely in one review.");
  const byId = new Map(existing.map(event => [event.id, event]));
  const changes: RepairPreview["changes"] = [];
  for (const operation of reconciliation.operations) {
    if (operation.kind === "noop") continue;
    const previous = operation.kind === "insert" ? undefined : byId.get(operation.eventId);
    changes.push({
      kind: operation.kind,
      title: operation.kind === "delete" ? previous?.content?.summary ?? "Untitled managed module" : operation.event.summary,
      start: operation.kind === "delete" ? calendarWallTime(previous?.content?.start) ?? "Unknown time" : operation.event.start,
      ...(operation.kind === "update" && previous ? { previousTitle: previous.content?.summary ?? "Untitled managed module", previousStart: calendarWallTime(previous.content?.start) ?? "Unknown time" } : {})
    });
  }
  if (__TARGET_BROWSER__ === "safari" && changes.length > SafariCalendarAdapter.maxWrites) {
    throw new Error(`Safari can apply at most ${SafariCalendarAdapter.maxWrites} calendar changes in one repair.`);
  }
  // A marker can disappear without changing any imported event, making a
  // previously protected deletion possible. Bind the review to eligibility too.
  const digest = await fingerprint({ key, settings: state.settings, window,
    reconcilableIds: reconcilable.map(event => event.id).sort(),
    desired: [...desired].sort((a,b) => a.sourceId.localeCompare(b.sourceId)),
    existing });
  const covered = new Set([...calendar.map(event => event.sourceId), ...reconcilable.map(event => event.sourceId)]);
  const protectedIds = existing.map(event => event.sourceId).filter(id => !covered.has(id));
  // The review reads every synchronized week, so the notice is recomputed for all of
  // them. Earlier lookback weeks are no longer synchronized and are not reported.
  const skippedClockWeeks = nextSkippedClockWeeks(undefined, [], coverage.skippedClockWeeks,
    isoWeekKey(base), isoWeekKey(addWeeks(base, state.settings.horizonWeeks + 1)));
  const liveIds = new Set(existing.filter(event => event.status !== "cancelled").map(event => event.sourceId));
  return { state, key, digest, window, reconciliation, changes, skippedClockWeeks, covered, protectedIds, liveIds };
}

async function performRepairPreview(): Promise<RepairPreview> {
  const release = acquireCalendarMaintenance();
  pendingPlan = undefined;
  try {
    const read = await readRepair();
    if (binding(await getStateSummary()) !== read.key) throw new Error("The timetable or calendar changed. Check repairs again.");
    const preview: RepairPreview = {
      token: crypto.randomUUID(), from: read.window.timeMin, through: read.window.timeMax,
      accountLabel: personalTimetableLabel(read.state.lectioAccount),
      changes: read.changes, unchanged: read.reconciliation.operations.length - read.changes.length
    };
    pendingPlan = { token: preview.token, digest: read.digest, expiresAt: Date.now() + PLAN_LIFETIME_MS };
    return preview;
  } finally { release(); }
}

async function performRepairApply(token: string): Promise<SyncSummary> {
  const release = acquireCalendarMaintenance();
  const plan = pendingPlan;
  pendingPlan = undefined; // one use, including failed attempts
  let writesStarted = false;
  let writeBinding: string | undefined;
  try {
    if (!plan || token !== plan.token || Date.now() > plan.expiresAt) throw new Error("Repair review expired. Check repairs again before applying changes.");
    // Fresh Lectio and calendar reads catch moves, account/settings changes,
    // remote edits and browser restarts since the user reviewed the plan.
    const read = await readRepair();
    const current = await getState();
    if (binding(current) !== read.key || JSON.stringify(current.settings) !== JSON.stringify(read.state.settings) || read.digest !== plan.digest) {
      throw new Error("The timetable, settings or calendar changed since review. Check repairs again; nothing was changed.");
    }
    const operations: ReconciliationOperation[] = read.reconciliation.operations;
    // The repair restarts the count of every module it reviewed, and of every
    // module without a live calendar entry in its window, which is wider than
    // the synchronized horizon. Save that before the first write, so an
    // interrupted repair cannot leave an older count that lets a later sync
    // delete after a single observation.
    const stale = Object.entries(current.sourceSnapshots).filter(([id, snapshot]) => snapshot.missingStreak && !read.liveIds.has(id)).map(([id]) => id);
    const reviewed = new Set([...read.covered, ...read.protectedIds, ...stale]);
    if ([...reviewed].some(id => current.sourceSnapshots[id]?.missingStreak)) {
      await patchState(latest => ({ sourceSnapshots: restartMissingCounts(latest.sourceSnapshots, reviewed) }), latest => {
        if (binding(latest) !== read.key || JSON.stringify(latest.settings) !== JSON.stringify(read.state.settings)) throw new Error("The timetable or settings changed during repair.");
      });
    }
    writeBinding = read.key;
    const summary = await adapter().apply(read.state.googleCalendarId!, operations, async () => {
      const latest = await getStateSummary();
      if (binding(latest) !== read.key || JSON.stringify(latest.settings) !== JSON.stringify(read.state.settings)) throw new Error("The timetable or settings changed during repair.");
      writesStarted = true;
    });
    if (binding(await getStateSummary()) !== read.key) throw new Error("The connected timetable changed during repair. Check the calendar again.");
    // Keep snapshots outside the reviewed window. Repaired entries can safely
    // start a fresh absence history during subsequent automatic checks.
    const snapshots = { ...current.sourceSnapshots };
    for (const sourceId of read.covered) delete snapshots[sourceId];
    Object.assign(snapshots, read.reconciliation.nextSnapshots);
    // As in normal sync, an incomplete read breaks consecutive absences.
    for (const id of [...read.protectedIds, ...stale]) {
      const snapshot = snapshots[id];
      if (snapshot?.missingStreak) snapshots[id] = { ...snapshot, missingStreak: 0 };
    }
    await patchState({
      sourceSnapshots: snapshots, status: "healthy", lastError: undefined, lastSuccessAt: new Date().toISOString(),
      skippedClockWeeks: read.skippedClockWeeks, fullSyncThrough: undefined
    }, current => {
      if (binding(current) !== read.key || JSON.stringify(current.settings) !== JSON.stringify(read.state.settings)) throw new Error("The timetable or settings changed during repair.");
    });
    return summary;
  } catch (error) {
    if (writesStarted) {
      const safeError = { code: "UNKNOWN" as const, occurredAt: new Date().toISOString(), message: "Calendar repair was interrupted. Some changes may have been applied. Check repairs again to review what remains.", calendarMayHaveChanged: true };
      try {
        await patchState({ status: "safe_error", lastError: safeError }, current => {
          if (binding(current) !== writeBinding) throw new Error("The timetable or calendar changed.");
        });
      } catch { /* Never restore a disconnected or changed connection. */ }
      throw safeError;
    }
    throw error;
  } finally { release(); }
}

function withRepairActivity<T>(work: () => Promise<T>): Promise<T> {
  return __TARGET_BROWSER__ === "firefox" ? withBackgroundActivity(work, () => browser.runtime.getPlatformInfo()) : work();
}

export function previewCalendarRepair(): Promise<RepairPreview> {
  return withRepairActivity(performRepairPreview);
}

export function applyCalendarRepair(token: string): Promise<SyncSummary> {
  return withRepairActivity(() => performRepairApply(token));
}
