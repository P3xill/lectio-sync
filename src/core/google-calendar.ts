import { COPENHAGEN_TIME_ZONE } from "./date";
import browser from "webextension-polyfill";
import type { CalendarAdapter, CalendarWindow } from "./calendar-adapter";
import { toGoogleResource } from "./calendar-adapter";
import {
  disconnectBraveGoogle,
  getBraveGoogleToken,
  invalidateBraveAccessToken,
  isBraveBrowser,
  isValidBraveWebClientId
} from "./brave-oauth";
import {
  disconnectFirefoxGoogle,
  getFirefoxGoogleToken,
  invalidateFirefoxAccessToken
} from "./firefox-oauth";
import { lectioIdentityKey } from "./account";
import { fingerprint, stableGoogleEventId } from "./crypto";
import { mapConcurrent } from "./concurrency";
import type { LectioTimetableOwner, CalendarEventInput, ManagedCalendarEvent, ReconciliationOperation, SyncSummary } from "./types";

const API_ROOT = "https://www.googleapis.com/calendar/v3";
const GOOGLE_OAUTH_CLIENT_ID_PATTERN = /^\d{6,}-[a-z0-9_-]+\.apps\.googleusercontent\.com$/iu;
const WRITE_INTERVAL_MS = 175;
const RATE_LIMIT_RETRY_DELAYS_MS = [350, 700, 1_400];
const OWNED_CALENDAR_KEY = "lectioSyncOwnedGoogleCalendarV1";
const RECONNECTED_CALENDAR_KEY = "lectioSyncReconnectedCalendarV1";
let calendarConnectionQueue: Promise<unknown> = Promise.resolve();
let authorizationGeneration = 0;
let interactiveTokenRequest: Promise<string> | undefined;
let nonInteractiveTokenRequest: Promise<string> | undefined;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

interface GoogleEventResource {
  id: string;
  status?: string;
  etag?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  colorId?: string;
  transparency?: string;
  extendedProperties?: { private?: Record<string, string> };
}

interface GoogleListResponse {
  items?: GoogleEventResource[];
  nextPageToken?: string;
}

export class GoogleApiError extends Error {
  readonly code: "GOOGLE_AUTH_REQUIRED" | "GOOGLE_API";
  readonly occurredAt = new Date().toISOString();

  constructor(public readonly status: number, message: string, public readonly technicalDetail?: string) {
    super(message);
    this.name = "GoogleApiError";
    this.code = status === 401 ? "GOOGLE_AUTH_REQUIRED" : "GOOGLE_API";
  }
}

export function isValidGoogleOAuthClientId(clientId: string): boolean {
  return GOOGLE_OAUTH_CLIENT_ID_PATTERN.test(clientId);
}

function googleAuthenticationError(error: unknown): GoogleApiError {
  const detail = String(error);
  if (/Only one web auth flow is allowed at a time/iu.test(detail)) {
    return new GoogleApiError(401,
      "A Google sign-in window is already open. Complete or close that window before reconnecting. If you cannot find it, fully quit and restart your browser, then reconnect Google Calendar once.",
      detail.slice(0, 500)
    );
  }
  if (/has not completed.*(?:Google )?verification|app.*(?:in testing|being tested)|only.*(?:approved|developer-approved) testers/iu.test(detail)) {
    return new GoogleApiError(401,
      "Google blocked access to Lectio Sync because the app is in testing or has not completed verification. Contact Lectio Sync support; the developer must enable access in Google Cloud before you can connect."
    );
  }
  if (/\bredirect_uri_mismatch\b/iu.test(detail)) {
    return new GoogleApiError(401,
      "Google Calendar rejected this build’s sign-in callback. Use the store version or a test build with a Google OAuth client registered for its extension ID.",
      "redirect_uri_mismatch"
    );
  }
  if (/\baccess_denied\b/iu.test(detail)) {
    return new GoogleApiError(401,
      "Google Calendar access was denied. If you declined permission, reconnect and allow access. If Google says Lectio Sync is blocked or unverified, contact Lectio Sync support so the developer can fix the app's Google Cloud configuration."
    );
  }
  return new GoogleApiError(401,
    "Google Calendar could not renew access. Reconnect Google Calendar and allow access to resume synchronization.",
    detail.slice(0, 500)
  );
}

async function obtainGoogleToken(interactive: boolean, assertCurrent: () => void): Promise<string> {
  if (__TARGET_BROWSER__ === "firefox") {
    try {
      return await getFirefoxGoogleToken(interactive);
    } catch (error) {
      throw googleAuthenticationError(error);
    }
  } else {
    if (await isBraveBrowser()) {
      assertCurrent();
      if (!isValidBraveWebClientId(__GOOGLE_BRAVE_OAUTH_CLIENT_ID__)) {
        throw new GoogleApiError(401, "Brave Google OAuth is not configured with a valid Web application client ID.");
      }
      try {
        return await getBraveGoogleToken(interactive);
      } catch (error) {
        throw googleAuthenticationError(error);
      }
    }
    if (!chrome.identity?.getAuthToken) throw new GoogleApiError(401, "Google authentication is unavailable.");
    const clientId = chrome.runtime?.getManifest?.().oauth2?.client_id;
    if (typeof clientId !== "string" || !isValidGoogleOAuthClientId(clientId)) {
      throw new GoogleApiError(401, "Chrome/Brave Google OAuth is not configured with a valid Chrome Extension client ID.");
    }
    let result: { token?: string } | string;
    try {
      assertCurrent();
      result = await chrome.identity.getAuthToken({ interactive });
    } catch (error) {
      throw googleAuthenticationError(error);
    }
    // Brave has shipped Chromium identity implementations that preserve the
    // legacy string result while current Chrome returns GetAuthTokenResult.
    const token = typeof result === "string" ? result : result.token;
    if (!token) throw new GoogleApiError(401, "Google authentication is required.");
    return token;
  }
}

function getGoogleToken(interactive: boolean): Promise<string> {
  // Coordinate across adapter instances as well as popup/background callers.
  if (interactiveTokenRequest) return interactiveTokenRequest;
  if (!interactive && nonInteractiveTokenRequest) return nonInteractiveTokenRequest;
  const generation = authorizationGeneration;
  const silent = nonInteractiveTokenRequest;
  const assertCurrent = () => {
    if (generation !== authorizationGeneration) {
      throw new GoogleApiError(401, "The Google Calendar connection was cancelled. Close any remaining sign-in window before reconnecting.");
    }
  };
  const obtain = async () => {
    if (silent) {
      try {
        const token = await silent;
        assertCurrent();
        return token;
      } catch { /* A user request may escalate after silent renewal settles. */ }
    }
    assertCurrent();
    const token = await obtainGoogleToken(interactive, assertCurrent);
    if (generation !== authorizationGeneration) {
      await invalidateGoogleToken(token);
      assertCurrent();
    }
    return token;
  };
  const request = obtain().finally(() => {
    if (interactiveTokenRequest === request) interactiveTokenRequest = undefined;
    if (nonInteractiveTokenRequest === request) nonInteractiveTokenRequest = undefined;
  });
  if (interactive) interactiveTokenRequest = request;
  else nonInteractiveTokenRequest = request;
  return request;
}

async function invalidateGoogleToken(token: string): Promise<void> {
  if (__TARGET_BROWSER__ === "firefox") {
    invalidateFirefoxAccessToken(token);
  } else {
    invalidateBraveAccessToken(token);
    if (!await isBraveBrowser() && chrome.identity?.removeCachedAuthToken) await chrome.identity.removeCachedAuthToken({ token });
  }
}

export class CalendarOwnerMismatch extends Error {
  readonly code = "GOOGLE_AUTH_REQUIRED";
  readonly occurredAt = new Date().toISOString();
  constructor() {
    super("Kalenderen indeholder Lectio-aftaler, der ikke kan knyttes til dit skema. Forbind en ny kalender.");
  }
}

// Source IDs can be shared across classmates. Google event IDs also encode
// the school, role and person, including on installations predating this check.
export async function verifyGoogleOwner(account: LectioTimetableOwner, events: ManagedCalendarEvent[]): Promise<void> {
  await mapConcurrent(events, 16, async event => {
    const expected = await stableGoogleEventId(account.schoolId, lectioIdentityKey(account), event.sourceId);
    if (event.id !== expected) {
      throw new CalendarOwnerMismatch();
    }
  });
}

export class GoogleCalendarAdapter implements CalendarAdapter {
  constructor(private readonly account?: LectioTimetableOwner) {}

  async forgetDestination(calendarId: string): Promise<void> {
    const cache = await browser.storage.local.get([OWNED_CALENDAR_KEY]);
    if (cache[OWNED_CALENDAR_KEY] === calendarId) await browser.storage.local.remove(RECONNECTED_CALENDAR_KEY);
  }

  private tokenRequest: Promise<string> | undefined;
  private tokenRecovery: { rejectedToken: string; request: Promise<string> } | undefined;

  private token(interactive: boolean): Promise<string> {
    // Share only in-flight silent authentication; do not cache an access token.
    if (interactive) return getGoogleToken(true);
    if (this.tokenRequest) return this.tokenRequest;
    const pending = getGoogleToken(false);
    this.tokenRequest = pending;
    void pending.then(
      () => { if (this.tokenRequest === pending) this.tokenRequest = undefined; },
      () => { if (this.tokenRequest === pending) this.tokenRequest = undefined; }
    );
    return pending;
  }

  private recoverToken(rejectedToken: string, interactive: boolean): Promise<string> {
    // Late 401 responses for the same token reuse the recovery already started.
    if (this.tokenRecovery?.rejectedToken === rejectedToken) return this.tokenRecovery.request;
    const request = invalidateGoogleToken(rejectedToken).then(() => this.token(interactive));
    const recovery = { rejectedToken, request };
    this.tokenRecovery = recovery;
    void request.catch(() => {
      if (this.tokenRecovery === recovery) this.tokenRecovery = undefined;
    });
    return request;
  }

  private async request<T>(path: string, init: RequestInit = {}, interactive = false, beforeDispatch?: () => Promise<void>): Promise<T> {
    let token = await this.token(interactive);
    let authenticationRetried = false;
    let rateLimitAttempt = 0;
    for (;;) {
      if (beforeDispatch) await beforeDispatch();
      const response = await fetch(`${API_ROOT}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...init.headers
        }
      });

      if (!response.ok) {
        const body = await response.text();
        if (response.status === 401) {
          if (!authenticationRetried) {
            authenticationRetried = true;
            token = await this.recoverToken(token, interactive);
            continue;
          }
          await invalidateGoogleToken(token);
          this.tokenRecovery = undefined;
          throw new GoogleApiError(401,
            "Google Calendar access has expired or was revoked. Reconnect Google Calendar and allow access to resume synchronization.",
            body.slice(0, 500) || "Google Calendar returned 401 Invalid Credentials."
          );
        }
        const retryDelay = RATE_LIMIT_RETRY_DELAYS_MS[rateLimitAttempt];
        const rateLimited = (response.status === 403 || response.status === 429)
          && /rateLimitExceeded|userRateLimitExceeded|Rate Limit Exceeded/i.test(body);
        if (rateLimited && retryDelay !== undefined) {
          rateLimitAttempt += 1;
          await delay(retryDelay);
          continue;
        }
        if (response.status === 403 && init.method === "POST" && path.split("?")[0] === "/calendars"
          && /quotaExceeded|Calendar usage limits exceeded/iu.test(body)) {
          throw new GoogleApiError(403,
            "Google has temporarily blocked new calendar creation. Use an existing Lectio calendar, or try again later. Reconnecting Google does not reset this limit.",
            body.slice(0, 500));
        }
        throw new GoogleApiError(response.status, body.slice(0, 500) || `Google Calendar returned ${response.status}.`);
      }
      if (response.status === 204) return undefined as T;
      return response.json() as Promise<T>;
    }
  }

  ensureConnected(interactive: boolean, currentCalendarId?: string, calendarColor?: string, reconnectedOwner?: string): Promise<{ calendarId: string; calendarName: string }> {
    // Connections can come from separate adapter instances (popup and sync).
    const pending = calendarConnectionQueue.then(() => this.ensureCalendar(interactive, currentCalendarId, calendarColor, reconnectedOwner));
    calendarConnectionQueue = pending.catch(() => undefined);
    return pending;
  }

  useExistingCalendar(calendarId: string, interactive: boolean): Promise<{ calendarId: string; calendarName: string }> {
    // Recovery is explicit and restricted to secondary calendars. Never fall
    // back to creating another calendar when a supplied ID is unavailable.
    if (calendarId.length > 512 || !/^[a-z0-9._-]+@group\.calendar\.google\.com$/iu.test(calendarId)) {
      return Promise.reject(new GoogleApiError(400, "Paste the Calendar ID of a secondary Lectio calendar from Google Calendar settings."));
    }
    const pending = calendarConnectionQueue.then(async () => {
      await this.verifyEventAccess(calendarId, interactive);
      const owner = this.account && await fingerprint([this.account.schoolId, lectioIdentityKey(this.account)]);
      await this.rememberDestination(calendarId, owner);
      return { calendarId, calendarName: "Lectio" };
    });
    calendarConnectionQueue = pending.catch(() => undefined);
    return pending;
  }

  private async rememberDestination(calendarId: string, owner?: string): Promise<void> {
    await browser.storage.local.set({
      [OWNED_CALENDAR_KEY]: calendarId,
      ...(owner ? { [RECONNECTED_CALENDAR_KEY]: JSON.stringify([owner, calendarId]) } : {})
    });
  }

  private async verifyEventAccess(calendarId: string, interactive: boolean): Promise<void> {
    if (this.account) {
      // Recovery can point at a calendar with no events in the current horizon.
      // Check all managed IDs before saving it or changing its colour.
      await verifyGoogleOwner(this.account, await this.listManaged(calendarId, undefined, interactive));
      return;
    }
    // Verify the capability we need. Calendar metadata endpoints can reject
    // calendar.app.created credentials even when event access succeeds.
    await this.request(`/calendars/${encodeURIComponent(calendarId)}/events?maxResults=1&fields=kind`, {}, interactive);
  }

  private async ensureCalendar(interactive: boolean, currentCalendarId?: string, calendarColor?: string, reconnectedOwner?: string): Promise<{ calendarId: string; calendarName: string }> {
    const cache = await browser.storage.local.get([OWNED_CALENDAR_KEY, RECONNECTED_CALENDAR_KEY]);
    const stored = cache[OWNED_CALENDAR_KEY];
    // After an owner change, the old calendar can only be chosen explicitly.
    // Retry an earlier creation for this owner if a subsequent setup step failed.
    const reuseStored = typeof stored === "string" && (!reconnectedOwner
      || cache[RECONNECTED_CALENDAR_KEY] === JSON.stringify([reconnectedOwner, stored]));
    const identifiers = [...new Set([currentCalendarId, reuseStored ? stored as string : undefined])];
    for (const identifier of identifiers) {
      if (!identifier) continue;
      try {
        await this.verifyEventAccess(identifier, interactive);
      } catch (error) {
        if (!(error instanceof GoogleApiError) || (error.status !== 404 && error.status !== 410)) throw error;
        continue;
      }
      await this.rememberDestination(identifier, reconnectedOwner);
      if (calendarColor && identifier !== currentCalendarId) await this.setInitialColor(identifier, calendarColor);
      return { calendarId: identifier, calendarName: "Lectio" };
    }

    const calendar = await this.request<{ id: string }>("/calendars?fields=id", {
      method: "POST",
      body: JSON.stringify({ summary: "Lectio", timeZone: COPENHAGEN_TIME_ZONE })
    }, interactive);
    // Persist ownership before optional colour writes: a failed PATCH must not
    // cause the next connection attempt to POST another calendar.
    await this.rememberDestination(calendar.id, reconnectedOwner);
    if (calendarColor) await this.setInitialColor(calendar.id, calendarColor);
    return { calendarId: calendar.id, calendarName: "Lectio" };
  }

  private async setInitialColor(calendarId: string, calendarColor: string): Promise<void> {
    try {
      await this.setColor(calendarId, calendarColor);
    } catch (error) {
      // Colour is optional. A denial on CalendarList must not make a calendar
      // we successfully created or read appear disconnected. Explicit colour
      // changes still report their errors through setColor.
      if (!(error instanceof GoogleApiError) || (error.status !== 401 && error.status !== 403)) throw error;
    }
  }

  async setColor(calendarId: string, calendarColor: string): Promise<void> {
    if (!/^#[0-9A-Fa-f]{6}$/.test(calendarColor)) {
      throw new GoogleApiError(400, "The calendar colour was invalid.");
    }
    const red = Number.parseInt(calendarColor.slice(1, 3), 16);
    const green = Number.parseInt(calendarColor.slice(3, 5), 16);
    const blue = Number.parseInt(calendarColor.slice(5, 7), 16);
    const foregroundColor = (red * 299 + green * 587 + blue * 114) / 1_000 >= 150
      ? "#000000"
      : "#FFFFFF";
    await this.request(
      `/users/me/calendarList/${encodeURIComponent(calendarId)}?colorRgbFormat=true&fields=id`,
      {
        method: "PATCH",
        body: JSON.stringify({ backgroundColor: calendarColor.toUpperCase(), foregroundColor })
      }
    );
  }

  async listManaged(calendarId: string, window?: CalendarWindow, interactive = false): Promise<ManagedCalendarEvent[]> {
    const events: ManagedCalendarEvent[] = [];
    let pageToken: string | undefined;
    const pageTokens = new Set<string>();
    do {
      const query = new URLSearchParams({
        privateExtendedProperty: "lectioSync=true",
        showDeleted: "true",
        singleEvents: window ? "true" : "false",
        ...(window ? { timeMin: window.timeMin, timeMax: window.timeMax } : {}),
        maxResults: "2500",
        fields: window ? "nextPageToken,items(id,status,etag,summary,description,location,start,end,colorId,transparency,extendedProperties/private)"
          : "nextPageToken,items(id,extendedProperties/private)"
      });
      if (pageToken) query.set("pageToken", pageToken);
      const response = await this.request<GoogleListResponse>(
        `/calendars/${encodeURIComponent(calendarId)}/events?${query}`, {}, interactive
      );
      for (const item of response.items ?? []) {
        const privateProperties = item.extendedProperties?.private;
        const sourceId = privateProperties?.sourceId;
        if (!sourceId || privateProperties?.lectioSync !== "true") continue;
        events.push({
          id: item.id,
          sourceId,
          etag: item.etag,
          content: { summary: item.summary, description: item.description, location: item.location, start: item.start, end: item.end, colorId: item.colorId, transparency: item.transparency },
          fingerprint: privateProperties?.fingerprint,
          status: item.status,
          lectioStatus: privateProperties?.lectioStatus === "confirmed"
            || privateProperties?.lectioStatus === "changed"
            || privateProperties?.lectioStatus === "cancelled"
            ? privateProperties.lectioStatus
            : undefined
        });
      }
      pageToken = response.nextPageToken;
      if (events.length > 10_000 || pageTokens.size >= 100 || pageToken && pageTokens.has(pageToken)) throw new GoogleApiError(502, "Calendar returned an incomplete or excessively large event listing. No changes were made.");
      if (pageToken) pageTokens.add(pageToken);
    } while (pageToken);
    return events;
  }

  async apply(calendarId: string, operations: ReconciliationOperation[], beforeWrite?: () => Promise<void>): Promise<SyncSummary> {
    const summary = {
      inserted: 0,
      updated: 0,
      deleted: 0,
      unchanged: 0,
      fetched: operations.length
    };

    let cursor = 0;
    let failure: { reason: unknown } | undefined;
    let nextWriteAt = 0;
    let writeSlot = Promise.resolve();
    // Pace every dispatch, including retries and conflict recovery. Only the
    // slot and identity check are serialized, so requests can overlap.
    const assertBatchActive = () => {
      if (failure) throw failure.reason;
    };
    const prepareWrite = () => {
      writeSlot = writeSlot.then(async () => {
        const wait = nextWriteAt - Date.now();
        if (wait > 0) await delay(wait);
        assertBatchActive();
        await beforeWrite?.();
        // Another request may have failed while the identity check was pending.
        assertBatchActive();
        nextWriteAt = Date.now() + WRITE_INTERVAL_MS;
      });
      return writeSlot;
    };
    const workerCount = Math.min(3, operations.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < operations.length && failure === undefined) {
        const operation = operations[cursor++]!;
        try {
          if (operation.kind === "noop") {
            summary.unchanged += 1;
            continue;
          }
          if (operation.kind === "insert") {
            try {
              await this.request(`/calendars/${encodeURIComponent(calendarId)}/events?fields=id`, {
                method: "POST",
                body: JSON.stringify(toGoogleResource(operation.event))
              }, false, prepareWrite);
              summary.inserted += 1;
            } catch (error) {
              if (!(error instanceof GoogleApiError) || error.status !== 409) throw error;
              const current = await this.request<GoogleEventResource>(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(operation.event.id)}?fields=id,etag,status,extendedProperties/private`);
              // Deleted records may retain only their ID. A deleted record with
              // our deterministic account/source ID can be restored; an active
              // unmarked event must always be left untouched.
              const deletedOwnId = current.status === "cancelled" && current.id === operation.event.id;
              const managedOwnSource = current.extendedProperties?.private?.lectioSync === "true"
                && current.extendedProperties.private.sourceId === operation.event.sourceId;
              if (!deletedOwnId && !managedOwnSource) {
                throw new GoogleApiError(409, "An existing calendar event has the same identifier but is not this managed Lectio module. It was left untouched.");
              }
              await this.update(calendarId, operation.event.id, operation.event, current.etag, prepareWrite);
              summary.updated += 1;
            }
          } else if (operation.kind === "update") {
            await this.update(calendarId, operation.eventId, operation.event, operation.expectedEtag, prepareWrite);
            summary.updated += 1;
          } else {
            try {
              await this.request(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(operation.eventId)}`, {
                method: "DELETE",
                ...(operation.expectedEtag ? { headers: { "If-Match": operation.expectedEtag } } : {})
              }, false, prepareWrite);
            } catch (error) {
              // Another sync or the user may have deleted it since listing.
              // Google's 410 on DELETE means the desired state is already met.
              if (!(error instanceof GoogleApiError) || error.status !== 410) throw error;
            }
            summary.deleted += 1;
          }
        } catch (error) {
          failure ??= { reason: error };
        }
      }
    }));
    if (failure) throw failure.reason;
    return { ...summary, completedAt: new Date().toISOString() };
  }

  private async update(calendarId: string, eventId: string, event: CalendarEventInput, expectedEtag?: string, beforeWrite?: () => Promise<void>): Promise<void> {
    await this.request(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?fields=id`, {
      method: "PUT",
      ...(expectedEtag ? { headers: { "If-Match": expectedEtag } } : {}),
      body: JSON.stringify(toGoogleResource(event))
    }, false, beforeWrite);
  }

  async disconnect(): Promise<void> {
    authorizationGeneration += 1;
    this.tokenRecovery = undefined;
    if (__TARGET_BROWSER__ === "firefox") {
      await disconnectFirefoxGoogle();
    } else {
      await disconnectBraveGoogle();
      if (!await isBraveBrowser() && chrome.identity?.clearAllCachedAuthTokens) await chrome.identity.clearAllCachedAuthTokens();
    }
  }
}
