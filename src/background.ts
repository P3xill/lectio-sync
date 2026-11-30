import { applyCalendarRepair, previewCalendarRepair } from "./core/repair";
import { lectioIdentity, lectioIdentityKey } from "./core/account";
import type { LectioIdentity } from "./core/types";
import browser from "webextension-polyfill";
import { schoolIdFromUrl } from "./core/account";
import { sanitizeCalendarColor, sanitizeIntervalMinutes } from "./core/settings";
import { clearState, getState, getStateSummary, patchState } from "./core/storage";
import { ALARM_NAME, assertCalendarConnectionGeneration, cancelCalendarConnection, connectCalendar, getCalendarConnectionGeneration, runSync, scheduleNextSync, updateCalendarColor } from "./core/sync-engine";
import { GoogleCalendarAdapter } from "./core/google-calendar";
import { SafariCalendarAdapter } from "./core/safari-calendar";
import { toRuntimeSafeError } from "./core/runtime-error";
import type { LectioDiscoveryRequest, LectioDiscoveryResponse } from "./core/lectio-session";
import {
  MAX_SYNC_HORIZON_WEEKS,
  MIN_SYNC_HORIZON_WEEKS,
  type ExtensionState,
  type RuntimeMessage,
  type RuntimeResponse,
  type LectioCandidate,
  type SyncSettings
} from "./core/types";

interface RuntimeSender {
  url?: string;
  tab?: { url?: string };
}

interface LectioTab {
  id?: number;
  url?: string;
  windowId?: number;
}

let lectioCandidate: (LectioCandidate & { expiresAt: number }) | undefined;
let setupRequested = false;
function currentCandidate(): LectioCandidate | undefined {
  if (!lectioCandidate || lectioCandidate.expiresAt < Date.now()) return undefined;
  const { expiresAt: _, ...candidate } = lectioCandidate;
  return candidate;
}
async function offerLectioAccount(schoolId: string, identity: LectioIdentity, schoolName?: string): Promise<void> {
  const state = await getState();
  if (state.lectioAccount?.bindingVersion === 1 && !setupRequested) return;
  const key = `${schoolId}:${lectioIdentityKey(identity)}`;
  const current = currentCandidate();
  if (current && `${current.schoolId}:${lectioIdentityKey(current as LectioIdentity)}` === key) return;
  lectioCandidate = { schoolId, ...identity, schoolName, token: crypto.randomUUID(), expiresAt: Date.now() + 5 * 60_000 };
}

let calendarConnectionRequest: { calendarId?: string; request: Promise<RuntimeResponse> } | undefined;

function connectGoogle(calendarId?: string): Promise<RuntimeResponse> {
  if (calendarConnectionRequest) {
    if (calendarConnectionRequest.calendarId === calendarId) return calendarConnectionRequest.request;
    return Promise.resolve({ ok: false, error: toRuntimeSafeError(new Error(
      "A calendar connection is already in progress. Complete or close Google sign-in before choosing another calendar."
    )) });
  }
  const generation = getCalendarConnectionGeneration();
  const request = (async (): Promise<RuntimeResponse> => {
    try {
      return { ok: true, data: await connectCalendar(true, calendarId) };
    } catch (error) {
      const safeError = toRuntimeSafeError(error);
      // A late result must not overwrite a disconnect or a full reset.
      if (generation === getCalendarConnectionGeneration()) {
        await patchState({ status: "google_disconnected", lastError: safeError }, () => assertCalendarConnectionGeneration(generation));
      }
      return { ok: false, error: safeError };
    }
  })().finally(() => {
    if (calendarConnectionRequest?.request === request) calendarConnectionRequest = undefined;
  });
  calendarConnectionRequest = { calendarId, request };
  return request;
}

function parseRuntimeMessage(value: unknown): RuntimeMessage | undefined {
  if (typeof value !== "object" || value === null || !("type" in value)) return undefined;
  const message = value as Record<string, unknown>;
  switch (message.type) {
    case "GET_STATE":
    case "GET_POPUP_STATE":
    case "CANCEL_LECTIO_CONFIRMATION":
    case "START_LECTIO_SETUP":
    case "SYNC_NOW":
    case "CHECK_LECTIO":
    case "OPEN_SETTINGS":
      return { type: message.type };
    case "PREVIEW_REPAIR":
      return { type: message.type };
    case "CONFIRM_LECTIO_ACCOUNT":
    case "APPLY_REPAIR":
      if (typeof message.token !== "string" || !/^[0-9a-f-]{36}$/i.test(message.token)) return undefined;
      return { type: message.type, token: message.token };
    case "CONNECT_GOOGLE":
      if (message.calendarId === undefined) return { type: message.type };
      if (
        __TARGET_BROWSER__ === "safari"
        || typeof message.calendarId !== "string"
        || message.calendarId.length > 512
        || !/^[a-z0-9._-]+@group\.calendar\.google\.com$/iu.test(message.calendarId)
      ) return undefined;
      return { type: message.type, calendarId: message.calendarId };
    case "LECTIO_PAGE_SEEN":
      if (
        typeof message.url !== "string"
        || message.url.length > 2_048
        || (message.studentId !== undefined && (typeof message.studentId !== "string" || !/^\d{1,32}$/.test(message.studentId)))
        || (message.teacherId !== undefined && (typeof message.teacherId !== "string" || !/^\d{1,32}$/.test(message.teacherId)))
        || (message.studentId !== undefined && message.teacherId !== undefined)
        || (message.schoolName !== undefined && (typeof message.schoolName !== "string" || message.schoolName.length > 120))
      ) return undefined;
      return {
        type: message.type,
        url: message.url,
        studentId: message.studentId as string | undefined,
        teacherId: message.teacherId as string | undefined,
        identityEvidence: message.identityEvidence === "personal-navigation-v1" ? message.identityEvidence : undefined,
        schoolName: message.schoolName as string | undefined
      };
    case "UPDATE_SETTINGS":
      if (typeof message.settings !== "object" || message.settings === null) return undefined;
      return { type: message.type, settings: message.settings as Partial<SyncSettings> };
    case "DISCONNECT":
      if (message.target !== "lectio" && message.target !== "google" && message.target !== "all") return undefined;
      return { type: message.type, target: message.target };
    default:
      return undefined;
  }
}

function lectioSenderUrl(sender: RuntimeSender): string | undefined {
  const rawUrl = sender.url ?? sender.tab?.url;
  if (!rawUrl || !schoolIdFromUrl(rawUrl)) return undefined;
  return rawUrl;
}

async function handleMessage(message: RuntimeMessage, sender: RuntimeSender = {}): Promise<RuntimeResponse> {
  try {
    switch (message.type) {
      case "GET_STATE":
        return { ok: true, data: await refreshLectioConnection() };
      case "GET_POPUP_STATE":
        return { ok: true, data: { ...await refreshLectioConnection(false), sourceSnapshots: {}, calendarConnectionPending: Boolean(calendarConnectionRequest), lectioCandidate: currentCandidate() } };
      case "CANCEL_LECTIO_CONFIRMATION":
        lectioCandidate = undefined;
        setupRequested = false;
        return { ok: true, data: await getState() };
      case "START_LECTIO_SETUP":
        setupRequested = true;
        lectioCandidate = undefined;
        await discoverLectioAccount(await openLectioTab());
        return { ok: true, data: { ...await getState(), lectioCandidate: currentCandidate() } };
      case "CONFIRM_LECTIO_ACCOUNT": {
        if (lectioSenderUrl(sender)) throw new Error("Confirm your timetable in the extension popup.");
        const candidate = currentCandidate();
        if (!candidate || message.token !== candidate.token) throw new Error("Timetable confirmation expired. Open your own Skema and try again.");
        lectioCandidate = undefined;
        setupRequested = false;
        return { ok: true, data: await connectLectioAccount(candidate.schoolId, lectioIdentity(candidate)!, candidate.schoolName) };
      }
      case "LECTIO_PAGE_SEEN": {
        const senderUrl = lectioSenderUrl(sender);
        const schoolId = senderUrl ? schoolIdFromUrl(senderUrl) : undefined;
        if (!senderUrl || schoolId !== schoolIdFromUrl(message.url)) {
          throw new Error("Lectio account discovery came from an untrusted page.");
        }
        const identity = lectioIdentity(message);
        if (!schoolId || !identity || message.identityEvidence !== "personal-navigation-v1") return { ok: true };
        await offerLectioAccount(schoolId, identity, message.schoolName);
        return { ok: true, data: await getState() };
      }
      case "PREVIEW_REPAIR":
        if (lectioSenderUrl(sender)) throw new Error("Review repairs in the extension popup.");
        return { ok: true, data: await previewCalendarRepair() };
      case "APPLY_REPAIR":
        if (lectioSenderUrl(sender)) throw new Error("Apply repairs in the extension popup.");
        return { ok: true, data: await applyCalendarRepair(message.token) };
      case "CONNECT_GOOGLE": {
        return await connectGoogle(message.calendarId);
      }
      case "SYNC_NOW":
      case "CHECK_LECTIO": {
        const state = await refreshLectioConnection();
        if (__TARGET_BROWSER__ === "safari" && !state.lectioAccount) {
          return { ok: true, data: state };
        }
        return { ok: true, data: await runSync(true) };
      }
      case "UPDATE_SETTINGS": {
        const current = await getState();
        const allowed = sanitizeSettings(message.settings, current.settings);
        if (
          current.googleCalendarId
          && allowed.calendarColor !== current.settings.calendarColor
        ) {
          await updateCalendarColor(current.googleCalendarId, allowed.calendarColor);
        }
        const next = await patchState({ settings: allowed });
        await scheduleNextSync(next);
        return { ok: true, data: next };
      }
      case "DISCONNECT": {
        if (message.target === "google" || message.target === "all") {
          cancelCalendarConnection();
          await connectCalendarAdapterDisconnect();
        }
        if (message.target === "all") {
          lectioCandidate = undefined;
          setupRequested = false;
          await browser.alarms.clear(ALARM_NAME);
          await clearState();
          return { ok: true, data: await getState() };
        }
        const next = message.target === "lectio"
          ? await disconnectLectioAccount()
          : await patchState({
            googleCalendarId: undefined,
            googleCalendarName: undefined,
            fullSyncThrough: undefined,
            status: "google_disconnected"
          });
        return { ok: true, data: next };
      }
      case "OPEN_SETTINGS":
        return { ok: true };
    }
  } catch (error) {
    return { ok: false, error: toRuntimeSafeError(error) };
  }
}

async function connectLectioAccount(
  schoolId: string,
  identity: LectioIdentity,
  schoolName?: string
) {
  const state = await getState();
  const currentAccount = state.lectioAccount;
  const accountChanged = currentAccount?.schoolId !== schoolId
    || !currentAccount || lectioIdentityKey(currentAccount) !== lectioIdentityKey(identity);
  const bindingChanged = accountChanged || currentAccount?.bindingVersion !== 1;
  if (!accountChanged && currentAccount?.bindingVersion === 1 && state.status !== "lectio_expired" && currentAccount?.schoolName === schoolName) {
    return state;
  }
  const account = {
    schoolId,
    ...identity,
    bindingVersion: 1 as const,
    schoolName,
    connectedAt: bindingChanged
      ? new Date().toISOString()
      : (currentAccount?.connectedAt ?? new Date().toISOString())
  };
  const next = await patchState(bindingChanged ? {
    ...lectioAccountHistoryReset(),
    lectioAccount: account,
    status: state.googleCalendarId ? "ready" : "not_configured"
  } : {
    lectioAccount: {
      ...account,
      connectedAt: currentAccount!.connectedAt
    },
    ...(state.status === "lectio_expired" ? {
      status: state.googleCalendarId ? "ready" as const : "not_configured" as const,
      lastError: undefined
    } : {})
  });
  if (bindingChanged) await scheduleNextSync(next);
  return next;
}

function lectioAccountHistoryReset(): Pick<
  ExtensionState,
  "lastAttemptAt" | "lastSuccessAt" | "fullSyncThrough" | "nextSyncAt" | "lastError" | "rotationCursor" | "sourceSnapshots"
> {
  return {
    lastAttemptAt: undefined,
    lastSuccessAt: undefined,
    fullSyncThrough: undefined,
    nextSyncAt: undefined,
    lastError: undefined,
    rotationCursor: 0,
    sourceSnapshots: {}
  };
}

async function disconnectLectioAccount() {
  lectioCandidate = undefined;
  setupRequested = false;
  await browser.alarms.clear(ALARM_NAME);
  return patchState({
    ...lectioAccountHistoryReset(),
    lectioAccount: undefined,
    status: "not_configured"
  });
}

async function discoverLectioAccount(tab: LectioTab | undefined): Promise<boolean> {
  if (tab?.id === undefined || !tab.url) return false;
  const schoolId = schoolIdFromUrl(tab.url);
  if (!schoolId) return false;
  try {
    const response = await browser.tabs.sendMessage(tab.id, {
      type: "LECTIO_DISCOVER_ACCOUNT"
    } satisfies LectioDiscoveryRequest) as LectioDiscoveryResponse;
    if (
      !response
      || schoolIdFromUrl(response.url) !== schoolId
      || !lectioIdentity(response)
      || response.identityEvidence !== "personal-navigation-v1"
      || (response.schoolName !== undefined && (typeof response.schoolName !== "string" || response.schoolName.length > 120))
    ) return false;
    await offerLectioAccount(schoolId, lectioIdentity(response)!, response.schoolName);
    return true;
  } catch {
    // The tab may predate this extension build. Reloading it injects the current content script.
    return false;
  }
}

async function refreshLectioConnection(includeSnapshots = true) {
  const readState = includeSnapshots ? getState : getStateSummary;
  const state = await readState();
  if (__TARGET_BROWSER__ !== "safari") return state;

  const tabs = await browser.tabs.query({});
  const schoolPrefix = state.lectioAccount
    ? `/lectio/${encodeURIComponent(state.lectioAccount.schoolId)}/`.toLowerCase()
    : undefined;
  const candidates = lectioTabs(tabs, schoolPrefix);

  for (const candidate of candidates) {
    if (await discoverLectioAccount(candidate)) {
      return restoreSafariCalendarConnection(await readState());
    }
  }

  // Closed or different tabs must never disconnect or silently replace a binding.
  return state;
}

async function restoreSafariCalendarConnection(state: Awaited<ReturnType<typeof getState>>) {
  if (__TARGET_BROWSER__ !== "safari" || !state.lectioAccount || state.googleCalendarId) return state;
  try {
    return await connectCalendar(false);
  } catch {
    // Calendar permission may not have been granted yet. Setup remains available.
    return state;
  }
}

async function openLectioTab(): Promise<LectioTab | undefined> {
  const state = await getState();
  const tabs = await browser.tabs.query({});
  const schoolPrefix = state.lectioAccount
    ? `/lectio/${encodeURIComponent(state.lectioAccount.schoolId)}/`.toLowerCase()
    : undefined;

  const candidates = lectioTabs(tabs, schoolPrefix);

  const existing = candidates[0];
  if (existing?.id !== undefined) {
    if (existing.windowId !== undefined) {
      await browser.windows.update(existing.windowId, { focused: true }).catch(() => undefined);
    }
    await browser.tabs.update(existing.id, { active: true });
    return existing;
  }

  return browser.tabs.create({ url: "https://www.lectio.dk/lectio/login_list.aspx", active: true });
}

function lectioTabs(tabs: LectioTab[], schoolPrefix: string | undefined): LectioTab[] {
  return tabs
    .filter((tab) => {
      if (!tab.url) return false;
      try {
        const url = new URL(tab.url);
        return url.protocol === "https:" && url.hostname === "www.lectio.dk" && url.pathname.toLowerCase().startsWith("/lectio/");
      } catch {
        return false;
      }
    })
    .map((tab) => ({ tab, score: lectioTabScore(tab.url, schoolPrefix) }))
    .sort((left, right) => right.score - left.score)
    .map(({ tab }) => tab);
}

function lectioTabScore(rawUrl: string | undefined, schoolPrefix: string | undefined): number {
  if (!rawUrl) return 0;
  try {
    const path = new URL(rawUrl).pathname.toLowerCase();
    let score = 1;
    if (schoolPrefix && path.startsWith(schoolPrefix)) score += 100;
    if (path.endsWith("/skemany.aspx")) score += 20;
    if (path.endsWith("/forside.aspx")) score += 10;
    if (path.endsWith("/login_list.aspx")) score -= 50;
    return score;
  } catch {
    return 0;
  }
}

function sanitizeSettings(input: Partial<SyncSettings>, current: SyncSettings): SyncSettings {
  return {
    intervalMinutes: sanitizeIntervalMinutes(input.intervalMinutes, current.intervalMinutes),
    horizonWeeks: Number.isInteger(input.horizonWeeks)
      && Number(input.horizonWeeks) >= MIN_SYNC_HORIZON_WEEKS
      && Number(input.horizonWeeks) <= MAX_SYNC_HORIZON_WEEKS
      ? Number(input.horizonWeeks)
      : current.horizonWeeks,
    calendarColor: sanitizeCalendarColor(input.calendarColor, current.calendarColor),
    cancellationMode: input.cancellationMode === "remove" ? "remove" : input.cancellationMode === "mark" ? "mark" : current.cancellationMode,
    includeHomework: typeof input.includeHomework === "boolean" ? input.includeHomework : current.includeHomework,
    includeTitle: typeof input.includeTitle === "boolean" ? input.includeTitle : current.includeTitle,
    includeDescription: typeof input.includeDescription === "boolean" ? input.includeDescription : current.includeDescription,
    includeClass: typeof input.includeClass === "boolean" ? input.includeClass : current.includeClass,
    includeTeacher: typeof input.includeTeacher === "boolean" ? input.includeTeacher : current.includeTeacher
  };
}

async function connectCalendarAdapterDisconnect(): Promise<void> {
  const adapter = __TARGET_BROWSER__ === "safari" ? new SafariCalendarAdapter() : new GoogleCalendarAdapter();
  await adapter.disconnect();
}

browser.runtime.onMessage.addListener((value: unknown, sender: RuntimeSender) => {
  const message = parseRuntimeMessage(value);
  if (!message) {
    return Promise.resolve({
      ok: false,
      error: { code: "UNKNOWN", message: "The extension rejected an invalid request.", occurredAt: new Date().toISOString() }
    } satisfies RuntimeResponse);
  }
  return handleMessage(message, sender);
});

browser.runtime.onInstalled.addListener(() => {
  // Re-read the complete horizon after an update so parser fixes also repair
  // previously synchronized future modules rather than waiting for rotation.
  void patchState({ fullSyncThrough: undefined }).then(scheduleNextSync);
});

browser.runtime.onStartup.addListener(() => {
  void refreshLectioConnection().then((state) => {
    if (state.lectioAccount) return scheduleNextSync(state);
  });
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    return refreshLectioConnection().then((state) => {
      if (state.lectioAccount) return runSync();
    }).catch(() => undefined);
  }
});

browser.tabs.onRemoved.addListener(() => {
  if (__TARGET_BROWSER__ === "safari") void refreshLectioConnection().catch(() => undefined);
});

browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (
    __TARGET_BROWSER__ === "safari"
    && (changeInfo.url !== undefined || changeInfo.status === "complete")
  ) {
    void refreshLectioConnection().catch(() => undefined);
  }
});

browser.notifications?.onClicked.addListener((notificationId) => {
  if (notificationId.startsWith("lectio-cancelled-")) {
    void browser.tabs.create({ url: "https://calendar.google.com/calendar/u/0/r", active: true });
  } else {
    void openLectioTab();
  }
});
