import type { LectioIdentity } from "./types";

export interface DiscoveredLectioAccount {
  schoolId?: string;
  studentId?: string;
  teacherId?: string;
  schoolName?: string;
}

export function schoolIdFromUrl(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.hostname !== "www.lectio.dk") return undefined;
    return url.pathname.match(/^\/lectio\/(\d+)(?:\/|$)/)?.[1];
  } catch {
    return undefined;
  }
}

/** Reject ambiguous identities instead of guessing which timetable to sync. */
export function lectioIdentity(value: { studentId?: unknown; teacherId?: unknown }): LectioIdentity | undefined {
  const valid = (id: unknown): id is string => typeof id === "string" && /^\d{1,32}$/.test(id);
  if (valid(value.studentId) && value.teacherId === undefined) return { studentId: value.studentId };
  if (valid(value.teacherId) && value.studentId === undefined) return { teacherId: value.teacherId };
  return undefined;
}

/** Keep legacy student event IDs unchanged, and namespace teacher IDs. */
export function lectioIdentityKey(identity: LectioIdentity): string {
  return identity.teacherId !== undefined ? `teacher:${identity.teacherId}` : identity.studentId;
}

export function identityFromTimetableUrl(rawUrl: string, schoolId: string, baseUrl?: string): LectioIdentity | undefined {
  try {
    if (!rawUrl.trim() || rawUrl.trim().startsWith("#")) return undefined;
    const url = new URL(rawUrl, baseUrl);
    if (schoolIdFromUrl(url.href) !== schoolId
      || url.pathname.toLowerCase() !== `/lectio/${schoolId}/skemany.aspx`) return undefined;
    const params = new Map(Array.from(url.searchParams, ([key, value]) => [key.toLowerCase(), value]));
    // Repeated identity parameters are ambiguous even if one is well-formed.
    if (["elevid", "laererid", "type"].some(key => Array.from(url.searchParams.keys()).filter(k => k.toLowerCase() === key).length > 1)) return undefined;
    const identity = lectioIdentity({ studentId: params.get("elevid"), teacherId: params.get("laererid") });
    const type = params.get("type")?.toLowerCase();
    return identity && (!type || type === (identity.teacherId !== undefined ? "laerer" : "elev")) ? identity : undefined;
  } catch { return undefined; }
}

export function personalIdentityFromLinks(links: Array<{ href: string; text: string }>, baseUrl: string): LectioIdentity | undefined {
  const schoolId = schoolIdFromUrl(baseUrl);
  if (!schoolId) return undefined;
  const identities = links.filter(link => /^(?:mit skema|skema)$/i.test(link.text.trim()))
    .map(link => identityFromTimetableUrl(link.href, schoolId, baseUrl)).filter((id): id is LectioIdentity => Boolean(id));
  if (!identities.length || new Set(identities.map(lectioIdentityKey)).size !== 1) return undefined;
  return identities[0];
}

export function accountFromDocument(document: Document): LectioIdentity | undefined {
  // A viewed timetable URL is never evidence of the signed-in user's identity.
  return personalIdentityFromLinks(Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
    .map(anchor => ({ href: anchor.getAttribute?.("href") ?? anchor.href, text: anchor.textContent ?? "" })), document.baseURI);
}

export function studentIdFromDocument(document: Document): string | undefined {
  return accountFromDocument(document)?.studentId;
}

export function schoolNameFromDocument(document: Document): string | undefined {
  const title = document.title.replace(/^Lectio\s*[-–—:]?\s*/i, "").trim();
  if (!title || /log ind|login|hovedmenu/i.test(title)) return undefined;
  return title.slice(0, 120);
}
