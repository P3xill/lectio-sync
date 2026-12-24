import { applyCalendarRepair, previewCalendarRepair } from "./core/repair";
import { hasVerifiedLectioBinding, isPersonalTimetableEvidence, lectioIdentity, lectioIdentityKey, sanitizeLectioDisplayName, schoolIdFromUrl } from "./core/account";
import type { LectioIdentity } from "./core/types";
import browser from "webextension-polyfill";
import { sanitizeCalendarColor, sanitizeIntervalMinutes } from "./core/settings";
import { clearState, getState, getStateSummary, patchState } from "./core/storage";
import { acquireCalendarMaintenance, ALARM_NAME, assertCalendarConnectionGeneration, cancelCalendarConnection, connectCalendar, getCalendarConnectionGeneration, runSync, scheduleNextSync, updateCalendarColor, verifyTimetableOwner } from "./core/sync-engine";
import { GoogleCalendarAdapter } from "./core/google-calendar";
import { SafariCalendarAdapter } from "./core/safari-calendar";
import { toRuntimeSafeError } from "./core/runtime-error";
import { createLectioPageFetcher, type LectioDiscoveryRequest, type LectioDiscoveryResponse } from "./core/lectio-session";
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
  tab?: { id?: number; url?: string };
}

interface LectioTab {
  id?: number;
  url?: string;
  windowId?: number;
  active?: boolean;
}

let lectioCandidate: (LectioCandidate & { expiresAt: number }) | undefined;
let setupRequested = false;
let lectioSetupGeneration = 0;
const SETUP_LOGIN_KEY = "lectioSetupLogin";
let setupLogin: { tabId: number; expiresAt: number; notified?: boolean } | undefined;
let setupLoginLoaded: Promise<void> | undefined;
// Set by "← Tilbage". A timetable reported later by an open Lectio tab must not
// reappear as a suggestion until the user starts setup again.
const SETUP_DISMISSED_KEY = "lectioSetupDismissed";
let setupDismissed: boolean | undefined;

async function isSetupDismissed(): Promise<boolean> {
  if (setupDismissed === undefined) {
    const saved = await browser.storage.session?.get(SETUP_DISMISSED_KEY).catch(() => undefined);
    setupDismissed ??= saved?.[SETUP_DISMISSED_KEY] === true;
  }
  return setupDismissed;
}

async function setSetupDismissed(dismissed: boolean): Promise<void> {
  setupDismissed = dismissed;
  if (dismissed) await browser.storage.session?.set({ [SETUP_DISMISSED_KEY]: true }).catch(() => undefined);
  else await browser.storage.session?.remove(SETUP_DISMISSED_KEY).catch(() => undefined);
}

function loadSetupLogin(): Promise<void> {
  return setupLoginLoaded ??= (async () => {
    const saved = (await browser.storage.session?.get(SETUP_LOGIN_KEY))?.[SETUP_LOGIN_KEY];
    if (typeof saved !== "object" || saved === null || !("tabId" in saved) || !("expiresAt" in saved)) return;
    const { tabId, expiresAt } = saved;
    if (typeof tabId === "number" && Number.isInteger(tabId) && typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
      setupLogin = { tabId, expiresAt, notified: "notified" in saved && saved.notified === true };
    }
  })().catch(() => undefined);
}

async function setSetupLogin(tabId?: number): Promise<void> {
  setupLogin = tabId === undefined ? undefined : { tabId, expiresAt: Date.now() + 15 * 60_000 };
  await saveSetupLogin();
}

async function saveSetupLogin(): Promise<void> {
  if (setupLogin) {
    await browser.storage.session?.set({ [SETUP_LOGIN_KEY]: setupLogin }).catch(() => undefined);
  } else {
    await browser.storage.session?.remove(SETUP_LOGIN_KEY).catch(() => undefined);
  }
}

function currentSetupLogin() {
  return setupLogin && setupLogin.expiresAt > Date.now() ? setupLogin : undefined;
}

function actionToolbar() {
  return browser.action ?? browser.browserAction;
}

async function setLectioConfirmationBadge(text: string): Promise<void> {
  await actionToolbar()?.setBadgeText?.({ text }).catch(() => undefined);
}

async function finishSetupLogin(tabId: number, pending: NonNullable<typeof setupLogin>): Promise<void> {
  const candidate = currentCandidate();
  if (currentSetupLogin() !== pending || pending.tabId !== tabId || pending.notified || !candidate) return;
  pending.notified = true;
  await saveSetupLogin();
  if (currentCandidate()?.token !== candidate.token) return;
  // Chrome's native action API opens the same popup as the toolbar button.
  // If a browser cannot open it without a gesture, leave the candidate ready
  // behind that button. Never put account confirmation in a browser tab.
  await setLectioConfirmationBadge("1");
  if (currentCandidate()?.token !== candidate.token) return;
  try {
    if (typeof chrome !== "undefined" && chrome.action?.openPopup) await chrome.action.openPopup();
    else await actionToolbar()?.openPopup?.();
  } catch {
    // The toolbar badge indicates that confirmation is ready on manual open.
  }
}

function currentCandidate(): LectioCandidate | undefined {
  if (!lectioCandidate || lectioCandidate.expiresAt < Date.now()) return undefined;
  const { expiresAt: _, ...candidate } = lectioCandidate;
  return candidate;
}
async function offerLectioAccount(schoolId: string, identity: LectioIdentity, schoolName?: string, displayName?: string): Promise<void> {
  const generation = lectioSetupGeneration;
  const dismissed = await isSetupDismissed();
  const state = await getState();
  if (generation !== lectioSetupGeneration || dismissed || setupDismissed) return;
  if (hasVerifiedLectioBinding(state.lectioAccount) && !setupRequested) return;
  displayName = sanitizeLectioDisplayName(displayName);
  const key = `${schoolId}:${lectioIdentityKey(identity)}`;
  const current = currentCandidate();
  if (current && `${current.schoolId}:${lectioIdentityKey(current as LectioIdentity)}` === key) {
    if (displayName && !current.displayName && lectioCandidate) lectioCandidate.displayName = displayName;
    return;
  }
  lectioCandidate = { schoolId, ...identity, schoolName, displayName, personalTimetable: true, token: crypto.randomUUID(), expiresAt: Date.now() + 5 * 60_000 };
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
        identityEvidence: message.identityEvidence === "personal-timetable-v1" ? message.identityEvidence : undefined,
        schoolName: message.schoolName as string | undefined,
        displayName: sanitizeLectioDisplayName(message.displayName)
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
      case "GET_POPUP_STATE": {
        const state = await refreshLectioConnection(false);
        const candidate = currentCandidate();
        if (candidate) await setLectioConfirmationBadge("");
        return { ok: true, data: { ...state, sourceSnapshots: {}, calendarConnectionPending: Boolean(calendarConnectionRequest), lectioCandidate: candidate, lectioSetupPending: Boolean(currentSetupLogin()) } };
      }
      case "CANCEL_LECTIO_CONFIRMATION": {
        const dismissing = setSetupDismissed(true);
        await cancelLectioSetup();
        await dismissing;
        return { ok: true, data: await getState() };
      }
      case "START_LECTIO_SETUP": {
        if (lectioSenderUrl(sender)) throw new Error("Open Lectio setup from the extension.");
        await startLectioSetup();
        return { ok: true, data: { ...await getStateSummary(), lectioCandidate: currentCandidate(), lectioSetupPending: Boolean(currentSetupLogin()) } };
      }
      case "CONFIRM_LECTIO_ACCOUNT": {
        if (lectioSenderUrl(sender)) throw new Error("Confirm your timetable in the extension popup.");
        const candidate = currentCandidate();
        if (!candidate || message.token !== candidate.token) throw new Error("Timetable confirmation expired. Open your own Skema and try again.");
        const identity = lectioIdentity(candidate)!;
        const generation = lectioSetupGeneration;
        // A tab can show the previous login's timetable even after the live
        // session changes. Never persist an owner based on that tab alone.
        // Modules are read by sync; one unknown entry must not block this check.
        await verifyTimetableOwner({ schoolId: candidate.schoolId, ...identity }, new Date(), createLectioPageFetcher());
        if (generation !== lectioSetupGeneration || currentCandidate()?.token !== candidate.token) {
          throw new Error("Timetable confirmation expired. Open your own Skema and try again.");
        }
        const cancelling = cancelLectioSetup();
        const commitGeneration = lectioSetupGeneration;
        await cancelling;
        return { ok: true, data: await connectLectioAccount(candidate.schoolId, identity, commitGeneration, candidate.schoolName, candidate.displayName) };
      }
      case "LECTIO_PAGE_SEEN": {
        const senderUrl = lectioSenderUrl(sender);
        const schoolId = senderUrl ? schoolIdFromUrl(senderUrl) : undefined;
        if (!senderUrl || senderUrl !== message.url) {
          throw new Error("Lectio account discovery came from an untrusted page.");
        }
        const identity = lectioIdentity(message);
        if (!schoolId || !identity || !isPersonalTimetableEvidence(message.identityEvidence, senderUrl, schoolId)) return { ok: true };
        await loadSetupLogin();
        const tabId = sender.tab?.id;
        const pending = currentSetupLogin();
        if (pending && pending.tabId !== tabId) return { ok: true };
        if (pending) setupRequested = true;
        await offerLectioAccount(schoolId, identity, message.schoolName, message.displayName);
        if (pending && tabId !== undefined) await finishSetupLogin(tabId, pending);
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
        const release = acquireCalendarMaintenance();
        try {
          const current = await getState();
          const allowed = sanitizeSettings(message.settings, current.settings);
          if (
            current.googleCalendarId
            && allowed.calendarColor !== current.settings.calendarColor
          ) {
            await updateCalendarColor(current.googleCalendarId, allowed.calendarColor);
          }
          const next = await patchState({ settings: allowed, fullSyncThrough: undefined });
          await scheduleNextSync(next);
          return { ok: true, data: next };
        } finally {
          release();
        }
      }
      case "DISCONNECT": {
        if (message.target === "google" || message.target === "all") {
          cancelCalendarConnection();
          await connectCalendarAdapterDisconnect();
        }
        if (message.target === "all") {
          await cancelLectioSetup();
          await browser.alarms.clear(ALARM_NAME);
          await clearState(true);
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
  generation: number,
  schoolName?: string,
  displayName?: string
) {
  const assertCurrent = () => {
    if (generation !== lectioSetupGeneration) throw new Error("Timetable confirmation was cancelled.");
  };
  const state = await getState();
  assertCurrent();
  const currentAccount = state.lectioAccount;
  const accountChanged = currentAccount?.schoolId !== schoolId
    || !currentAccount || lectioIdentityKey(currentAccount) !== lectioIdentityKey(identity);
  const bindingChanged = accountChanged || !hasVerifiedLectioBinding(currentAccount);
  const replacingOwner = accountChanged && Boolean(currentAccount || state.googleCalendarId);
  // A page variant without a name must not erase a previously confirmed name.
  const nextDisplayName = sanitizeLectioDisplayName(displayName) ?? (accountChanged ? undefined : currentAccount?.displayName);
  if (replacingOwner) cancelCalendarConnection();
  if (!bindingChanged && state.status !== "lectio_expired" && currentAccount?.schoolName === schoolName && currentAccount?.displayName === nextDisplayName) {
    return state;
  }
  const account = {
    schoolId,
    ...identity,
    bindingVersion: 1 as const,
    personalTimetable: true as const,
    schoolName,
    displayName: nextDisplayName,
    connectedAt: bindingChanged
      ? new Date().toISOString()
      : (currentAccount?.connectedAt ?? new Date().toISOString())
  };
  const next = await patchState(bindingChanged ? {
    ...lectioAccountHistoryReset(),
    lectioAccount: account,
    ...(replacingOwner ? {
      googleCalendarId: undefined, googleCalendarName: undefined, calendarReconnectRequired: true as const
    } : {}),
    status: !replacingOwner && state.googleCalendarId ? "ready" : "not_configured"
  } : {
    lectioAccount: {
      ...account,
      connectedAt: currentAccount!.connectedAt
    },
    ...(state.status === "lectio_expired" ? {
      status: state.googleCalendarId ? "ready" as const : "not_configured" as const,
      lastError: undefined
    } : {})
  }, assertCurrent);
  if (bindingChanged) await scheduleNextSync(next);
  return next;
}

function lectioAccountHistoryReset(): Pick<
  ExtensionState,
  "lastAttemptAt" | "lastSuccessAt" | "skippedClockWeeks" | "fullSyncThrough" | "lastCompleteSyncAt" | "nextSyncAt" | "lastError" | "rotationCursor" | "sourceSnapshots"
> {
  return {
    lastAttemptAt: undefined,
    lastSuccessAt: undefined,
    skippedClockWeeks: undefined,
    fullSyncThrough: undefined,
    lastCompleteSyncAt: undefined,
    nextSyncAt: undefined,
    lastError: undefined,
    rotationCursor: 0,
    sourceSnapshots: {}
  };
}

async function disconnectLectioAccount() {
  await cancelLectioSetup();
  await browser.alarms.clear(ALARM_NAME);
  cancelCalendarConnection();
  return patchState({
    ...lectioAccountHistoryReset(),
    lectioAccount: undefined,
    googleCalendarId: undefined,
    googleCalendarName: undefined,
    calendarReconnectRequired: true,
    status: "not_configured"
  });
}

async function cancelLectioSetup(): Promise<void> {
  lectioSetupGeneration += 1;
  lectioCandidate = undefined;
  setupRequested = false;
  await loadSetupLogin();
  await setSetupLogin();
  await setLectioConfirmationBadge("");
}

async function discoverLectioAccount(tab: LectioTab | undefined, onMissingReceiver?: (tabId: number) => void): Promise<boolean> {
  if (tab?.id === undefined || !tab.url) return false;
  const schoolId = schoolIdFromUrl(tab.url);
  if (!schoolId) return false;
  const generation = lectioSetupGeneration;
  try {
    const response = await browser.tabs.sendMessage(tab.id, {
      type: "LECTIO_DISCOVER_ACCOUNT"
    } satisfies LectioDiscoveryRequest) as LectioDiscoveryResponse;
    if (
      generation !== lectioSetupGeneration
      || !response
      || response.url !== tab.url
      || !lectioIdentity(response)
      || !isPersonalTimetableEvidence(response.identityEvidence, response.url, schoolId)
      || (response.schoolName !== undefined && (typeof response.schoolName !== "string" || response.schoolName.length > 120))
    ) return false;
    await offerLectioAccount(schoolId, lectioIdentity(response)!, response.schoolName, response.displayName);
    return true;
  } catch {
    // A personal schedule or home page left open before installation may not
    // have our content script yet. Never refresh a login form.
    if (generation === lectioSetupGeneration && isPersonalTimetableEvidence("personal-timetable-v1", tab.url, schoolId)) {
      onMissingReceiver?.(tab.id);
    }
    return false;
  }
}

async function refreshLectioConnection(includeSnapshots = true) {
  const readState = includeSnapshots ? getState : getStateSummary;
  const state = await readState();
  const isSafari = __TARGET_BROWSER__ === "safari";
  if (!includeSnapshots || isSafari) await loadSetupLogin();
  const pending = currentSetupLogin();
  // The popup can recover a missed page notification or a restarted background worker.
  const needsPopupDiscovery = !includeSnapshots && !currentCandidate()
    && (!hasVerifiedLectioBinding(state.lectioAccount) || setupRequested || Boolean(pending));
  if (!isSafari && !needsPopupDiscovery) return state;

  const candidates = await queryLectioTabs(state.lectioAccount?.schoolId);

  for (const candidate of candidates) {
    if (pending && candidate.id !== pending.tabId) continue;
    if (pending) setupRequested = true;
    if (await discoverLectioAccount(candidate)) {
      return isSafari ? restoreSafariCalendarConnection(await readState()) : state;
    }
  }

  // Closed or different tabs must never disconnect or silently replace a binding.
  return state;
}

async function restoreSafariCalendarConnection(state: Awaited<ReturnType<typeof getState>>) {
  if (__TARGET_BROWSER__ !== "safari" || !hasVerifiedLectioBinding(state.lectioAccount) || state.googleCalendarId || state.calendarReconnectRequired) return state;
  try {
    return await connectCalendar(false);
  } catch {
    // Calendar permission may not have been granted yet. Setup remains available.
    return state;
  }
}

async function openLectioTab(): Promise<LectioTab | undefined> {
  const state = await getStateSummary();
  const [existing] = await queryLectioTabs(state.lectioAccount?.schoolId);
  return activateLectioTab(existing);
}

async function startLectioSetup(): Promise<void> {
  await setSetupDismissed(false);
  await loadSetupLogin();
  const resuming = currentSetupLogin();
  await cancelLectioSetup();
  setupRequested = true;
  const state = await getStateSummary();
  const tabs = await queryLectioTabs(state.lectioAccount?.schoolId);
  const missingReceivers = new Set<number>();
  for (const tab of tabs) {
    if (resuming && tab.id !== resuming.tabId) continue;
    if (await discoverLectioAccount(tab, id => missingReceivers.add(id))) return;
  }
  // The content script can report an already signed-in page during discovery.
  // Return it to the initiating popup before focusing or opening Lectio.
  if (currentCandidate()) return;

  const [focused] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  const existing = tabs.find(tab => tab.id === resuming?.tabId) ?? tabs.find(tab => tab.active && tab.id === focused?.id) ?? tabs[0];
  const tab = existing?.id === undefined
    ? await browser.tabs.create({ url: "https://www.lectio.dk/lectio/login_list.aspx", active: false })
    : existing;
  if (tab.id === undefined) throw new Error("Lectio-fanen kunne ikke åbnes. Prøv igen.");
  await setSetupLogin(tab.id);
  await setLectioConfirmationBadge("…");
  if (missingReceivers.has(tab.id)) await browser.tabs.reload?.(tab.id).catch(() => undefined);
  // Focusing a tab/window closes Chrome's native popup, even when it is
  // already on that tab. Only move focus when we have to.
  if (!tab.active || focused?.id !== tab.id) await activateLectioTab(tab);

  // The page can finish loading while the tab is being activated.
  await checkSetupLoginTab(tab);
}

async function checkSetupLoginTab(tab: LectioTab): Promise<void> {
  if (tab.id === undefined || !tab.url || !schoolIdFromUrl(tab.url)) return;
  await loadSetupLogin();
  const pending = currentSetupLogin();
  if (!pending || pending.tabId !== tab.id) return;
  setupRequested = true;
  if (await discoverLectioAccount(tab)) await finishSetupLogin(tab.id, pending);
}

async function queryLectioTabs(schoolId?: string): Promise<LectioTab[]> {
  const tabs = await browser.tabs.query({});
  return lectioTabs(tabs, schoolId ? `/lectio/${encodeURIComponent(schoolId)}/`.toLowerCase() : undefined);
}

async function activateLectioTab(existing?: LectioTab): Promise<LectioTab> {
  if (existing?.id !== undefined) {
    if (existing.windowId !== undefined) {
      await browser.windows.update(existing.windowId, { focused: true }).catch(() => undefined);
    }
    const updated = await browser.tabs.update(existing.id, { active: true });
    return { ...existing, ...updated };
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

browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete") {
    void checkSetupLoginTab({ id: tabId, url: tab?.url }).catch(() => undefined);
  }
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
