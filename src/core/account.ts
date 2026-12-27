import type { LectioIdentity } from "./types";

export function schoolIdFromUrl(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.hostname !== "www.lectio.dk" || url.port || url.username || url.password) return undefined;
    return url.pathname.match(/^\/lectio\/(\d+)(?:\/|$)/)?.[1];
  } catch {
    return undefined;
  }
}

export function isLectioActivityPath(pathname: string, schoolId: string): boolean {
  const match = /^\/lectio\/(\d+)\/aktivitet\/aktivitet(?:forside|info)2\.aspx$/i.exec(pathname);
  return match !== null && match[1] === schoolId;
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

export function hasVerifiedLectioBinding(account: { bindingVersion?: number; personalTimetable?: true } | undefined): boolean {
  return account?.bindingVersion === 1 && account.personalTimetable === true;
}

export const personalTimetableTitleId = "s_m_HeaderContent_MainTitle";

export function isLectioFrontPage(rawUrl: string, schoolId: string): boolean {
  return schoolIdFromUrl(rawUrl) === schoolId && new URL(rawUrl).pathname.toLowerCase() === `/lectio/${schoolId}/forside.aspx`;
}

export function isPersonalTimetableEvidence(value: unknown, pageUrl: string, schoolId: string): value is "personal-timetable-v1" {
  return value === "personal-timetable-v1"
    && (isPersonalTimetableUrl(pageUrl, schoolId) || isLectioFrontPage(pageUrl, schoolId));
}

export function isPersonalTimetableUrl(rawUrl: string, schoolId: string, baseUrl?: string): boolean {
  try {
    if (!rawUrl.trim() || rawUrl.trim().startsWith("#")) return false;
    const url = new URL(rawUrl, baseUrl);
    if (schoolIdFromUrl(url.href) !== schoolId || url.hash
      || url.pathname.toLowerCase() !== `/lectio/${schoolId}/skemany.aspx`) return false;
    const seen = new Set<string>();
    for (const [key, value] of url.searchParams) {
      if (seen.has(key) || !((key === "week" && /^\d{6}$/.test(value)) || (key === "showtype" && /^[12]$/.test(value)))) return false;
      seen.add(key);
    }
    return true;
  } catch {
    return false;
  }
}

export function isLectioLogoutLink(href: string, pageUrl: string, schoolId: string): boolean {
  try {
    const url = new URL(href, pageUrl);
    return url.origin === new URL(pageUrl).origin && url.pathname.toLowerCase() === `/lectio/${schoolId}/logout.aspx`;
  } catch {
    return false;
  }
}

export function identityFromTimetableHeader(contextCard?: string | null): LectioIdentity | undefined {
  const match = /^([ST])(\d{1,32})$/.exec(contextCard ?? "");
  if (!match?.[2]) return undefined;
  return match[1] === "S" ? { studentId: match[2] } : { teacherId: match[2] };
}

export function sanitizeLectioDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 120) return undefined;
  const name = value.replace(/\s+/gu, " ").trim();
  return /^(?=.*\p{L})[\p{L}\p{M} .’'\p{Pd}]+$/u.test(name) ? name : undefined;
}

export function personalTimetableLabel(account?: { displayName?: string; schoolName?: string; teacherId?: string }): string {
  if (!account) return "Intet skema er bekræftet";
  const name = sanitizeLectioDisplayName(account.displayName) ?? (account.teacherId ? "Lærerskema" : "Elevskema");
  return account.schoolName ? `${name} · ${account.schoolName}` : name;
}

export function personalTimetableAccountFromDocument(document: Document, pageUrl: string): (LectioIdentity & { displayName?: string }) | undefined {
  const schoolId = schoolIdFromUrl(pageUrl);
  if (!schoolId || !isPersonalTimetableUrl(pageUrl, schoolId)) return undefined;
  const forms = document.querySelectorAll("form#aspnetForm");
  const headings = document.querySelectorAll(`#${personalTimetableTitleId}`);
  const tables = document.querySelectorAll("table.s2skema");
  const form = forms[0];
  const heading = headings[0];
  const table = tables[0];
  if (forms.length !== 1 || headings.length !== 1 || tables.length !== 1 || !form || !heading || !table
    || !form.contains(heading) || !form.contains(table)
    || !isPersonalTimetableUrl(form.getAttribute("action") ?? "", schoolId, pageUrl)) return undefined;
  const identity = identityFromTimetableHeader(heading.getAttribute("data-lectiocontextcard"));
  if (!identity) return undefined;

  // Read only the title that supplied the verified person ID, not other
  // titles, names or links visible in the timetable.
  const text = (heading.textContent ?? "").replace(/\s+/gu, " ").trim();
  const match = identity.teacherId
    ? /^Lærer(?:en)?\s+(.+?)\s+[-–—]\s+Skema$/iu.exec(text)
    : /^Elev(?:en)?\s+(.+?)\s+[-–—]\s+Skema$/iu.exec(text);
  const name = match?.[1]?.split(",")[0];
  const displayName = sanitizeLectioDisplayName(name);
  return displayName ? { ...identity, displayName } : identity;
}

export function schoolNameFromDocument(document: Document): string | undefined {
  const title = (document.title.split(/\s+[-–—]\s+Lectio\s+[-–—]\s+/i).at(-1) ?? "")
    .replace(/^Lectio\s*[-–—:]?\s*/i, "").trim();
  if (!title || /log ind|login|hovedmenu/i.test(title)) return undefined;
  return title.slice(0, 120);
}
