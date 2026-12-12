import browser from "webextension-polyfill";
import {
  schoolIdFromUrl, schoolNameFromDocument, isLectioFrontPage, isLectioLogoutLink,
  isPersonalTimetableUrl, personalTimetableAccountFromDocument
} from "./core/account";
import {
  parseLectioPageRequest,
  readLimitedLectioText,
  responseFromLectioFetch,
  type LectioDiscoveryResponse
} from "./core/lectio-session";
import type { RuntimeMessage } from "./core/types";

const schoolId = schoolIdFromUrl(location.href);
let discovery: Promise<LectioDiscoveryResponse> | undefined;

async function discoverAccount(): Promise<LectioDiscoveryResponse> {
  const url = location.href;
  const schoolName = schoolNameFromDocument(document);
  let personal = personalTimetableAccountFromDocument(document, url);
  if (!personal && schoolId && isLectioFrontPage(url, schoolId)) {
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"));
    if (links.some(anchor => isLectioLogoutLink(anchor.href, url, schoolId))) {
      try {
        // Ask Lectio for the signed-in user's own schedule. The page can contain
        // links to other schedules, including links labeled "Skema".
        const timetable = new URL(`/lectio/${schoolId}/SkemaNy.aspx`, url);
        const response = await fetch(timetable, { credentials: "same-origin", cache: "no-store", redirect: "error" });
        if (response.ok && isPersonalTimetableUrl(response.url, schoolId)) {
          const schedule = new DOMParser().parseFromString(await readLimitedLectioText(response), "text/html");
          personal = personalTimetableAccountFromDocument(schedule, response.url);
        }
      } catch {
        // The user can open Skema directly if the authenticated request fails.
      }
    }
  }
  return personal
    ? { url, schoolName, ...personal, identityEvidence: "personal-timetable-v1" }
    : { url, schoolName };
}

function requestDiscovery(): Promise<LectioDiscoveryResponse> {
  return discovery ??= discoverAccount().finally(() => { discovery = undefined; });
}

if (schoolId) void requestDiscovery().then(result => {
  if (!result.identityEvidence) return;
  const message: RuntimeMessage = {
    type: "LECTIO_PAGE_SEEN",
    ...result
  };
  return browser.runtime.sendMessage(message);
}).catch(() => undefined);

browser.runtime.onMessage.addListener((value: unknown) => {
  if (typeof value === "object" && value !== null && (value as { type?: unknown }).type === "LECTIO_DISCOVER_ACCOUNT") {
    return requestDiscovery();
  }

  const request = parseLectioPageRequest(value, location.href);
  if (!request) return undefined;

  return fetch(request.url, {
    method: "GET",
    credentials: "include",
    cache: request.cache,
    redirect: "manual",
    referrerPolicy: "no-referrer",
    headers: { Accept: "text/html,application/xhtml+xml" }
  }).then(responseFromLectioFetch);
});
