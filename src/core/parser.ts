import { parse, type DefaultTreeAdapterMap } from "parse5";
import type { LectioEvent, LectioTimetableOwner } from "./types";
import { conflictingFields } from "./conflict";
import {
  identityFromTimetableHeader, isPersonalTimetableUrl, lectioIdentityKey, personalTimetableTitleId
} from "./account";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
const MAX_SCHEDULE_EVENTS = 500;
const MAX_DOCUMENT_NODES = 50_000;
const MAX_DOCUMENT_DEPTH = 200;

export class LectioParserError extends Error {
  constructor(
    public readonly code: "AUTH_REQUIRED" | "UNEXPECTED_PAGE",
    message: string
  ) {
    super(message);
    this.name = "LectioParserError";
  }
}

export interface ParsedSchedule {
  events: LectioEvent[];
  dates: string[];
  structuralMarkers: number;
  /** Undated row entries without an activity reference, counted but not imported. */
  untrackedMarkers: number;
  /** A multi-clock row with no reliable interval or activity reference. */
  skippedClockRows: boolean;
  /** The days those markers cover. Only these days are uncertain evidence. */
  uncertainDates: string[];
}

export interface ParseScheduleOptions {
  /** Verify school, page, owner and dates only; do not read the modules. */
  ownerOnly?: boolean;
}

export interface ParsedActivityDetails {
  title?: string;
  note?: string;
  className?: string;
  structuralMarkers: number;
}

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

function children(node: Node): Node[] {
  return "childNodes" in node ? (node.childNodes as Node[]) : [];
}

function validateDocumentComplexity(document: Node): number {
  const pending: Array<{ node: Node; depth: number }> = [{ node: document, depth: 0 }];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    visited += 1;
    if (visited > MAX_DOCUMENT_NODES || current.depth > MAX_DOCUMENT_DEPTH) {
      throw new LectioParserError("UNEXPECTED_PAGE", "Lectio returned a page that was too complex.");
    }
    for (const child of children(current.node)) {
      pending.push({ node: child, depth: current.depth + 1 });
    }
  }
  return visited;
}

function getAttr(node: Element, name: string): string | undefined {
  return node.attrs.find((attribute) => attribute.name === name)?.value;
}

function hasClass(node: Element, className: string): boolean {
  const value = getAttr(node, "class");
  return value === className || Boolean(value && value.split(/\s+/).includes(className));
}

function walk(node: Node, callback: (node: Node, ancestors: Element[], depth: number) => void, ancestors: Element[] = [], depth = 0): void {
  callback(node, ancestors, depth);
  const element = isElement(node);
  if (element) ancestors.push(node);
  for (const child of children(node)) walk(child, callback, ancestors, depth + 1);
  if (element) ancestors.pop();
}

function textContent(node: Node): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  return children(node).map(textContent).join("");
}

// Activity fields inspect overlapping subtrees. Index text once; each lookup
// is a substring rather than another traversal of every descendant.
function indexText(document: Node): (node: Node) => string {
  const ranges = new WeakMap<Node, [number, number]>();
  const chunks: string[] = [];
  let offset = 0;
  const visit = (node: Node): void => {
    const start = offset;
    if ("value" in node && typeof node.value === "string") {
      chunks.push(node.value);
      offset += node.value.length;
    } else {
      for (const child of children(node)) visit(child);
    }
    ranges.set(node, [start, offset]);
  };
  visit(document);
  const text = chunks.join("");
  return (node) => {
    const range = ranges.get(node)!;
    return text.slice(range[0], range[1]);
  };
}

function findFirst(node: Node, predicate: (element: Element) => boolean): Element | undefined {
  if (isElement(node) && predicate(node)) return node;
  for (const child of children(node)) {
    const match = findFirst(child, predicate);
    if (match) return match;
  }
  return undefined;
}

function findAll(node: Node, predicate: (element: Element) => boolean): Element[] {
  const matches: Element[] = [];
  walk(node, (candidate) => {
    if (isElement(candidate) && predicate(candidate)) matches.push(candidate);
  });
  return matches;
}

function cleanText(value: string): string {
  return value.replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

function boundedText(value: string | undefined, maximum: number): string | undefined {
  const cleaned = value ? cleanText(value) : "";
  return cleaned ? cleaned.slice(0, maximum) : undefined;
}

function elementIdentity(node: Element): string {
  return [getAttr(node, "id"), getAttr(node, "class"), getAttr(node, "data-field"), getAttr(node, "aria-label")]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function directText(node: Element, readText = textContent): string {
  return cleanText(children(node)
    .filter((child) => !isElement(child))
    .map(readText)
    .join(" "));
}

function valueByIdentity(document: Node, pattern: RegExp, readText = textContent): string | undefined {
  const element = findFirst(document, (candidate) => pattern.test(elementIdentity(candidate)));
  return boundedText(element ? readText(element) : undefined, 5_000);
}

function valueBesideLabel(document: Node, pattern: RegExp, readText = textContent): string | undefined {
  let value: string | undefined;
  walk(document, (node, ancestors) => {
    if (value || !isElement(node) || !pattern.test(cleanText(readText(node)))) return;
    const parent = ancestors.at(-1);
    if (!parent) return;
    const siblings = children(parent);
    const index = siblings.indexOf(node);
    for (const sibling of siblings.slice(index + 1)) {
      const candidate = boundedText(readText(sibling), 5_000);
      if (candidate && !pattern.test(candidate)) {
        value = candidate;
        return;
      }
    }
  });
  return value;
}

function parseCompositeActivityTitle(value: string): string | undefined {
  const marker = value.match(/\b\d{1,2}\/\d{1,2}\s+\d+\.\s*modul\s*-\s*/i);
  if (marker?.index === undefined) return undefined;
  const remainder = value.slice(marker.index + marker[0].length);
  const parts = remainder.split(/\s+-\s+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return undefined;
  return boundedText(parts.slice(1).join(" – "), 300);
}

function compositeActivityFields(document: Node, readText = textContent, normalize = cleanText): { title?: string; note?: string; found: boolean } {
  const elements = findAll(document, () => true);
  const headingIndex = elements.findIndex((element) => {
    const value = normalize(readText(element));
    if (value.length > 500 || !/\bmodul\b/i.test(value)) return false;
    if (!parseCompositeActivityTitle(value)) return false;
    return !children(element).some((child) => isElement(child) && parseCompositeActivityTitle(normalize(readText(child))));
  });
  if (headingIndex < 0) return { found: false };

  const heading = normalize(readText(elements[headingIndex]!));
  const title = parseCompositeActivityTitle(heading);
  let note: string | undefined;
  for (const element of elements.slice(headingIndex + 1)) {
    const candidate = directText(element, readText);
    if (!candidate) continue;
    if (/^(Lektier|Øvrigt indhold|Materiale|Dokumenter)$/i.test(candidate)) break;
    if (candidate === heading || heading.includes(candidate)) continue;
    if (candidate.length >= 3) {
      note = boundedText(candidate, 5_000);
      break;
    }
  }
  return { title, note, found: true };
}

function isRecognizedLectioActivityPage(document: Node, finalUrl: string): boolean {
  try {
    const url = new URL(finalUrl);
    const trustedPath = /^\/lectio\/\d+\/aktivitet\/(?:aktivitetforside2|aktivitetinfo2)\.aspx$/i.test(url.pathname);
    if (url.protocol !== "https:" || url.hostname !== "www.lectio.dk" || !trustedPath) return false;

    return Boolean(findFirst(document, (element) =>
      getAttr(element, "id") === "NiceFeaturesForAktivitetDialog"
      || hasClass(element, "prepend-fonticon-activity")
    ));
  } catch {
    return false;
  }
}

function valueAfterLabel(lines: string[], pattern: RegExp): string | undefined {
  const line = lines.find((candidate) => pattern.test(candidate));
  return line?.split(":", 2)[1]?.trim() || undefined;
}

function sectionAfterLabel(lines: string[], pattern: RegExp, stopPatterns: RegExp[]): string | undefined {
  const index = lines.findIndex((candidate) => pattern.test(candidate));
  if (index < 0) return undefined;

  const label = lines[index]!;
  const colon = label.indexOf(":");
  const values = colon >= 0 && label.slice(colon + 1).trim() ? [label.slice(colon + 1).trim()] : [];
  for (const line of lines.slice(index + 1)) {
    if (stopPatterns.some((stopPattern) => stopPattern.test(line))) break;
    values.push(line);
  }
  return boundedText(values.join("\n"), 5_000);
}

function titleBeforeDate(lines: string[]): string | undefined {
  const dateIndex = lines.findIndex((line) => /^\d{1,2}\/\d{1,2}-\d{4}\b/.test(line));
  if (dateIndex <= 0) return undefined;
  const candidates = lines.slice(0, dateIndex).filter((line) => !/^(Aflyst!|Ændret!)$/i.test(line));
  return boundedText(candidates.at(-1), 300);
}

function parseSourceId(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, "https://www.lectio.dk");
    if (url.protocol !== "https:" || url.hostname !== "www.lectio.dk") return undefined;
    for (const key of ["absid", "aftaleid", "ProeveholdId", "proeveholdid", "aktivitetid"]) {
      const value = url.searchParams.get(key);
      if (value && /^\d{1,32}$/.test(value)) return `${key.toLowerCase()}:${value}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The activity link without page state such as Lectio's prevurl, which names
 * the week it was shown in. The same activity seen in two weeks must be equal.
 */
function canonicalActivityUrl(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, "https://www.lectio.dk");
    if (url.protocol !== "https:" || url.hostname !== "www.lectio.dk") return undefined;
    for (const key of ["absid", "aftaleid", "ProeveholdId", "proeveholdid", "aktivitetid"]) {
      const value = url.searchParams.get(key);
      if (value && /^\d{1,32}$/.test(value)) return `${url.origin}${url.pathname}?${key}=${value}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || year < 1 || year > 9_999 || month < 1 || month > 12 || day < 1) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day <= daysInMonth;
}

function isValidTime(hour: number, minute: number): boolean {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
    && Number.isInteger(minute) && minute >= 0 && minute <= 59;
}

function parseDateTime(tooltip: string, fallbackDay?: string): { start: string; end: string } | undefined {
  const formatDate = (year: string, month: string, day: string) =>
    isValidGregorianDate(Number(year), Number(month), Number(day))
      ? `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}` : undefined;
  const makeRange = (startDay: string | undefined, endDay: string | undefined,
    startHour: string, startMinute: string, endHour: string, endMinute: string) => {
    if (!startDay || !endDay || !isValidTime(Number(startHour), Number(startMinute))
      || !isValidTime(Number(endHour), Number(endMinute))) return undefined;
    const start = `${startDay}T${startHour.padStart(2, "0")}:${startMinute}:00`;
    const end = `${endDay}T${endHour.padStart(2, "0")}:${endMinute}:00`;
    return start < end ? { start, end } : undefined;
  };

  // Lectio includes the ending date when a module spans more than one day.
  // Read the entire date range before trying the same-day time-only fallback.
  const explicit = /(?<day>\d{1,2})\/(?<month>\d{1,2})-(?<year>\d{4})\s+(?<startHour>\d{1,2}):(?<startMinute>\d{2})\s+til\s+(?:(?<endDay>\d{1,2})\/(?<endMonth>\d{1,2})-(?<endYear>\d{4})\s+)?(?<endHour>\d{1,2}):(?<endMinute>\d{2})/i.exec(tooltip)?.groups;
  if (explicit) {
    const startDay = formatDate(explicit.year!, explicit.month!, explicit.day!);
    const endDay = explicit.endYear === undefined
      ? startDay : formatDate(explicit.endYear, explicit.endMonth!, explicit.endDay!);
    return makeRange(startDay, endDay, explicit.startHour!, explicit.startMinute!, explicit.endHour!, explicit.endMinute!);
  }

  const timeOnly = tooltip.match(/(?:^|\s)(\d{1,2}):(\d{2})\s+til\s+(\d{1,2}):(\d{2})/i);
  if (!timeOnly || !fallbackDay || !/^\d{4}-\d{2}-\d{2}$/.test(fallbackDay)) return undefined;
  const [year, month, day] = fallbackDay.split("-");
  const date = formatDate(year!, month!, day!);
  return makeRange(date, date, timeOnly[1]!, timeOnly[2]!, timeOnly[3]!, timeOnly[4]!);
}

function eventTitle(node: Element, lines: string[]): string {
  const explicitTitle = valueAfterLabel(lines, /^(?:Aktivitets)?Titel\s*:/i);
  if (explicitTitle) return boundedText(explicitTitle, 300) ?? "Lectio module";
  const tooltipTitle = titleBeforeDate(lines);
  if (tooltipTitle) return tooltipTitle;
  const content = findFirst(node, (element) => hasClass(element, "s2skemabrikcontent"));
  const fromContent = content ? cleanText(textContent(content)) : "";
  if (fromContent) return boundedText(fromContent.split("\n").at(-1), 300) ?? "Lectio module";

  const hold = valueAfterLabel(lines, /^Hold\s*:/i);
  if (hold) return boundedText(hold, 300) ?? "Lectio module";

  const titleLine = lines.find((line) =>
    !/^(Aflyst!|Ændret!|\d{1,2}\/\d{1,2}-\d{4}|Hold\s*:|Lærer.*:|Lokale.*:|Lektier\s*:)/i.test(line)
  );
  return boundedText(titleLine, 300) ?? "Lectio module";
}

// Prefer the row the user sees when tooltip and visible metadata disagree.
// Read hold/teacher/room together so fields from different holds are not mixed.
function visibleBrickFields(node: Element): { title: string; className: string; teacher: string; location: string } | undefined {
  const content = findFirst(node, (element) => hasClass(element, "s2skemabrikcontent"));
  if (!content) return undefined;
  const renderedText = (part: Node): string => {
    if (isElement(part) && part.tagName === "br") return "\n";
    if ("value" in part) return part.value;
    return children(part).map(renderedText).join("");
  };
  const lines = cleanText(renderedText(content)).split("\n").filter(Boolean);
  const row = lines[0]?.split(/\s*[•·]\s*/);
  if (!row || row.length !== 3 || row.some((value) => !value.trim())) return undefined;
  const [className, teacher, location] = row as [string, string, string];
  return {
    title: boundedText(lines.slice(1).join("\n"), 300) ?? boundedText(lines[0], 300)!,
    className: boundedText(className, 300)!,
    teacher: boundedText(teacher, 300)!,
    location: boundedText(location, 300)!
  };
}

const ACTIVITY_ID_PATTERN = /absid|aftaleid|proeveholdid|aktivitetid/i;
const EXPLICIT_RANGE_PATTERN = /\d{1,2}\/\d{1,2}-\d{4}\s+\d{1,2}:\d{2}\s+til\s+/i;

/**
 * More different unlinked multi-clock rows than this in one week no longer
 * look like notes. It may be a layout change that moved real lessons out of
 * the dated columns, so the read stops. Rows with identical tooltip and visible
 * text count once: Lectio can repeat a multi-day entry on every day it covers.
 */
const MAX_AMBIGUOUS_CLOCK_ROWS = 30;

const TOOLTIP_DATE = /(\d{1,2})\/(\d{1,2})-(\d{4})/g;
const TOOLTIP_CLOCK = /(?:^|[^\d:])(\d{1,2}):(\d{2})(?![\d:])/g;

type TooltipShape = "FULL" | "DATE-CLOCK" | "DATE" | "DATES" | "CLOCK" | "CLOCKS" | "NONE";

/** Describe an entry's structure only. Never include its text, link or IDs. */
function entryLinkShape(node: Element): "LINK-ID" | "LINK-NOID" | "ID-ATTR" | "NO-LINK" {
  const href = getAttr(node, "href");
  if (href !== undefined) return parseSourceId(href) ? "LINK-ID" : "LINK-NOID";
  const idAttribute = node.attrs.some(({ name, value }) =>
    !["class", "data-tooltip", "data-additionalinfo"].includes(name)
    && (ACTIVITY_ID_PATTERN.test(name) || ACTIVITY_ID_PATTERN.test(value)));
  return idAttribute ? "ID-ATTR" : "NO-LINK";
}

function tooltipShape(tooltip: string): TooltipShape {
  if (EXPLICIT_RANGE_PATTERN.test(tooltip)) return "FULL";
  const dates = tooltip.match(TOOLTIP_DATE)?.length ?? 0;
  const clocks = tooltip.match(TOOLTIP_CLOCK)?.length ?? 0;
  if (dates > 1) return "DATES";
  if (clocks > 1) return "CLOCKS";
  if (dates === 1) return clocks === 1 ? "DATE-CLOCK" : "DATE";
  return clocks === 1 ? "CLOCK" : "NONE";
}

function entryTooltip(node: Element): string {
  return cleanText(getAttr(node, "data-tooltip") ?? getAttr(node, "data-additionalinfo") ?? "");
}

function entryLayout(zone: "ROW" | "CELL", node: Element): string {
  const kind = hasClass(node, "s2skemabrik") ? "BRICK" : "BGBOX";
  return `${zone}.${kind}.${entryLinkShape(node)}.TT.${tooltipShape(entryTooltip(node))}`;
}

function markerDay(match: RegExpMatchArray): string | undefined {
  const [, day, month, year] = match.map(Number) as number[];
  if (!isValidGregorianDate(year!, month!, day!)) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function weekDays(week: { from: string; through: string }): string[] {
  const start = Date.parse(`${week.from}T00:00:00Z`);
  return Array.from({ length: 7 }, (_, index) => new Date(start + index * 86_400_000).toISOString().slice(0, 10));
}

/** Only handle markers in the undated row when there is no activity reference. */
function classifyUndatedEntry(node: Element, dates: Set<string>): { marker: true; days: string[]; ambiguous?: true } | { marker: false; layout: string } {
  const layout = entryLayout("ROW", node);
  if (!hasClass(node, "s2skemabrik") || entryLinkShape(node) !== "NO-LINK") return { marker: false, layout };
  const tooltip = entryTooltip(node);
  const shape = tooltipShape(tooltip);
  const week = shownWeek(dates);
  if (!week) return { marker: false, layout };
  if (shape === "FULL") {
    const range = parseDateTime(tooltip);
    if (!range) return { marker: false, layout: `${layout}.INVALID` };
    if (!overlapsWeek(range, week)) return { marker: false, layout: `${layout}.OUTSIDE-WEEK` };
    return { marker: true, days: weekDays(week).filter(day => range.start < `${day}T24:00:00` && range.end > `${day}T00:00:00`) };
  }
  // Several clocks without an activity reference never establish an event:
  // they can come from a note, a title, a span over midnight or a multi-day
  // entry that starts or ends in another week, and the "date" or "clock" may
  // be any number in the text. The text is not imported, and the shown week is
  // verified independently by its dated columns. Protect the whole week
  // without inventing an event, whatever the text contains.
  if (shape === "CLOCKS") return { marker: true, days: weekDays(week), ambiguous: true };
  if (shape !== "DATE-CLOCK" && shape !== "DATE") return { marker: false, layout };
  for (const match of tooltip.matchAll(TOOLTIP_CLOCK)) {
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!isValidTime(hour, minute) && !(hour === 24 && minute === 0)) {
      return { marker: false, layout: `${layout}.BAD-CLOCK` };
    }
  }
  const match = tooltip.matchAll(TOOLTIP_DATE).next().value;
  const day = match && markerDay(match);
  if (!day) return { marker: false, layout: `${layout}.BAD-DATE` };
  if (day < week.from || day >= week.through) return { marker: false, layout: `${layout}.OUTSIDE-WEEK` };
  return { marker: true, days: [day] };
}

function layoutError(problems: string[]): LectioParserError {
  const counts = new Map<string, number>();
  for (const problem of problems) counts.set(problem, (counts.get(problem) ?? 0) + 1);
  const summary = [...counts].sort(([a], [b]) => a.localeCompare(b)).slice(0, 6)
    .map(([layout, count]) => `LS-ENTRY ${layout} ×${count}`).join("; ");
  return new LectioParserError("UNEXPECTED_PAGE", `Lectio returned malformed schedule events. ${summary}`);
}

/**
 * A real activity (a link with an activity ID and an explicit date and time
 * interval) that Lectio shows in the undated row, e.g. a multi-day trip. It is
 * imported from its own interval, which must overlap the verified week.
 */
function parseUndatedActivity(node: Element, dates: Set<string>): LectioEvent | undefined {
  if (!hasClass(node, "s2skemabrik") || entryLinkShape(node) !== "LINK-ID") return undefined;
  const tooltip = entryTooltip(node);
  if (tooltipShape(tooltip) !== "FULL") return undefined;
  const range = parseDateTime(tooltip);
  const week = shownWeek(dates);
  if (!range || !week || !overlapsWeek(range, week)) return undefined;
  return parseBrick(node, range.start.slice(0, 10));
}

/** Monday through Sunday of the week whose dated columns the page shows. */
function shownWeek(dates: Set<string>): { from: string; through: string } | undefined {
  const first = [...dates].sort()[0];
  if (!first || !/^\d{4}-\d{2}-\d{2}$/.test(first)) return undefined;
  const day = new Date(`${first}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return undefined;
  const monday = day.getTime() - ((day.getUTCDay() || 7) - 1) * 86_400_000;
  const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
  return { from: iso(monday), through: iso(monday + 7 * 86_400_000) };
}

/** Multi-day entries can start in an earlier week and still be shown in this one. */
function overlapsWeek(range: { start: string; end: string }, week: { from: string; through: string }): boolean {
  return range.start < `${week.through}T00:00:00` && range.end > `${week.from}T00:00:00`;
}

function parseBrick(node: Element, date: string | undefined): LectioEvent | undefined {
  const tooltip = cleanText(getAttr(node, "data-tooltip") ?? getAttr(node, "data-additionalinfo") ?? "");
  const lines = tooltip.split("\n").map((line) => line.trim()).filter(Boolean);
  const dateTime = parseDateTime(tooltip, date);
  const href = getAttr(node, "href");
  const sourceId = parseSourceId(href);
  if (!dateTime || !sourceId || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  // A continuation brick can be visible on a later day, but never outside
  // the interval attested by that brick and the verified timetable.
  if (dateTime.start >= `${date}T24:00:00` || dateTime.end <= `${date}T00:00:00`) return undefined;

  const rawStatus = `${lines[0] ?? ""} ${getAttr(node, "class") ?? ""}`;
  const status: LectioEvent["status"] = /aflyst|cancelled/i.test(rawStatus)
    ? "cancelled"
    : /ændret|changed/i.test(rawStatus)
      ? "changed"
      : "confirmed";

  const homework = sectionAfterLabel(lines, /^Lektier\s*:/i, [
    /^(?:Aktivitets)?Note\s*:/i,
    /^Øvrigt indhold\s*:/i
  ]);
  const note = sectionAfterLabel(lines, /^(?:Aktivitets)?Note\s*:/i, [
    /^Lektier\s*:/i,
    /^Øvrigt indhold\s*:/i
  ]);
  const visible = visibleBrickFields(node);
  const tooltipHold = boundedText(valueAfterLabel(lines, /^Hold\s*:/i), 300);
  const metadataConflict = Boolean(visible && tooltipHold && visible.className !== tooltipHold);

  return {
    sourceId,
    title: visible?.title ?? eventTitle(node, lines),
    note: metadataConflict ? undefined : note,
    ...(metadataConflict ? { metadataConflict: true } : {}),
    start: dateTime.start,
    end: dateTime.end,
    className: visible?.className ?? boundedText(valueAfterLabel(lines, /^Hold\s*:/i), 300),
    location: visible?.location ?? boundedText(valueAfterLabel(lines, /^Lokale(?:r)?\s*:/i), 300),
    teacher: visible?.teacher ?? boundedText(valueAfterLabel(lines, /^Lærer(?:e)?\s*:/i), 300),
    homework: metadataConflict ? undefined : homework,
    status,
    sourceUrl: canonicalActivityUrl(href)
  };
}

export function parseLectioActivityDetails(
  html: string,
  finalUrl = "https://www.lectio.dk/lectio/"
): ParsedActivityDetails {
  if (/broker\.unilogin\.dk|nemlog-in\.mitid\.dk|login\.aspx/i.test(finalUrl)) {
    throw new LectioParserError("AUTH_REQUIRED", "Lectio authentication is required.");
  }
  if (/Loginvælger|Vælg login|Du er ikke logget ind|Log ind med MitID/i.test(html)) {
    throw new LectioParserError("AUTH_REQUIRED", "Lectio authentication is required.");
  }

  const document = parse(html) as Node;
  const nodeCount = validateDocumentComplexity(document);
  const readText = nodeCount > 128 ? indexText(document) : textContent;
  const normalizedText = new Map<string, string>();
  let cachedCharacters = 0;
  const normalize = (value: string): string => {
    const cached = normalizedText.get(value);
    if (cached !== undefined) return cached;
    const cleaned = cleanText(value);
    // Bound retained strings even on deeply nested pages near the input limit.
    if (cachedCharacters + value.length + cleaned.length <= 2_000_000) {
      normalizedText.set(value, cleaned);
      cachedCharacters += value.length + cleaned.length;
    }
    return cleaned;
  };
  const composite = compositeActivityFields(document, readText, nodeCount > 128 ? normalize : cleanText);
  const recognizedActivityPage = isRecognizedLectioActivityPage(document, finalUrl);
  const title = valueByIdentity(document, /(?:aktivitet|activity)[-_ ]*(?:s)?titel|activity[-_ ]*title/i, readText)
    ?? valueBesideLabel(document, /^(?:Aktivitets)?titel\s*:?$/i, readText)
    ?? composite.title;
  const note = valueByIdentity(document, /(?:aktivitet|activity)[-_ ]*note/i, readText)
    ?? valueBesideLabel(document, /^(?:Aktivitets)?note\s*:?$/i, readText)
    ?? composite.note;
  const bodyText = cleanText(readText(document));
  const structuralMarkers = Number(recognizedActivityPage)
    + Number(composite.found)
    + Number(Boolean(title || note))
    + Number(/\bLektier\b/i.test(bodyText) && /\bmodul\b/i.test(bodyText));

  if (structuralMarkers === 0) {
    throw new LectioParserError("UNEXPECTED_PAGE", "Lectio returned an unrecognized activity page.");
  }
  return {
    title: boundedText(title, 300),
    note: boundedText(note, 5_000),
    className: valueBesideLabel(document, /^hold\s*:?$/i, readText),
    structuralMarkers
  };
}

export function parseLectioSchedule(
  html: string, finalUrl = "https://www.lectio.dk/lectio/", expectedAccount?: LectioTimetableOwner, options: ParseScheduleOptions = {}
): ParsedSchedule {
  if (/broker\.unilogin\.dk|nemlog-in\.mitid\.dk|login\.aspx/i.test(finalUrl)) {
    throw new LectioParserError("AUTH_REQUIRED", "Lectio authentication is required.");
  }
  if (/Loginvælger|Vælg login|Du er ikke logget ind|Log ind med MitID/i.test(html)) {
    throw new LectioParserError("AUTH_REQUIRED", "Lectio authentication is required.");
  }

  const document = parse(html) as Node;
  const events: LectioEvent[] = [];
  let structuralMarkers = 0;
  let scheduleTables = 0;
  let datedCells = 0;
  const dates = new Set<string>();
  const undatedEntries: Element[] = [];
  const problems: string[] = [];
  let untrackedMarkers = 0;
  const ambiguousClockRows = new Set<string>();
  const uncertainDates = new Set<string>();
  let personalForm: Element | undefined;
  let formCount = 0;
  let headingCount = 0;
  let ownerHeading: Element | undefined;

  let visited = 0;
  walk(document, (node, ancestors, depth) => {
    if (++visited > MAX_DOCUMENT_NODES || depth > MAX_DOCUMENT_DEPTH) {
      throw new LectioParserError("UNEXPECTED_PAGE", "Lectio returned a page that was too complex.");
    }
    if (!isElement(node)) return;
    if (expectedAccount && node.tagName === "form" && getAttr(node, "id") === "aspnetForm") formCount += 1;
    if (expectedAccount && getAttr(node, "id") === personalTimetableTitleId) {
      headingCount += 1;
      ownerHeading = node;
    }
    if (node.tagName === "table" && hasClass(node, "s2skema")) {
      scheduleTables += 1;
      if (expectedAccount) {
        const form = ancestors.findLast(ancestor => ancestor.tagName === "form");
        if (!form || getAttr(form, "id") !== "aspnetForm"
          || !isPersonalTimetableUrl(getAttr(form, "action") ?? "", expectedAccount.schoolId, finalUrl)) {
          throw new LectioParserError("UNEXPECTED_PAGE", "A timetable appeared outside the verified personal timetable form.");
        }
        personalForm = form;
      }
      structuralMarkers += 1;
    }
    if (node.tagName === "td" && getAttr(node, "data-date")) {
      const table = ancestors.findLast(ancestor => ancestor.tagName === "table");
      if (table && hasClass(table, "s2skema")) {
        datedCells += 1;
        dates.add(getAttr(node, "data-date")!);
        structuralMarkers += 1;
      }
    }
    if (node.tagName === "a" && (hasClass(node, "s2skemabrik") || hasClass(node, "s2bgbox"))) {
      if (options.ownerOnly) return;
      // Only the nearest cell may date an entry. An undated cell nested in a
      // dated one is a layout we have not seen, so its entry does not borrow
      // the outer date: it is classified as undated, where it is imported
      // only from its own full interval or stops the read with a layout code.
      const cellIndex = ancestors.findLastIndex(ancestor => ancestor.tagName === "td");
      const nearestCell = ancestors[cellIndex];
      const dayCell = nearestCell && getAttr(nearestCell, "data-date") ? nearestCell : undefined;
      if (!ancestors.some(element => element.tagName === "table" && hasClass(element, "s2skema"))) return;
      if (!dayCell) {
        // Classified after the walk, once all verified dates are known.
        undatedEntries.push(node);
        return;
      }
      const table = ancestors.findLast((ancestor, index) => index < cellIndex && ancestor.tagName === "table");
      // Ignoring a brick inside the timetable can turn a layout change into
      // evidence for deleting a lesson on an otherwise covered date.
      if (!table || !hasClass(table, "s2skema")) {
        problems.push(`NESTED.${entryLayout("CELL", node)}`);
        return;
      }
      const event = parseBrick(node, getAttr(dayCell, "data-date"));
      if (event) {
        events.push(event);
        if (events.length > MAX_SCHEDULE_EVENTS) {
          throw new LectioParserError("UNEXPECTED_PAGE", "Lectio returned too many schedule events.");
        }
      } else {
        problems.push(entryLayout("CELL", node));
      }
    }
  });

  if (scheduleTables === 0 || datedCells === 0) {
    throw new LectioParserError("UNEXPECTED_PAGE", "Lectio returned a page without schedule markers.");
  }

  if (expectedAccount) {
    const owner = ownerHeading && identityFromTimetableHeader(getAttr(ownerHeading, "data-lectiocontextcard"));
    if (scheduleTables !== 1 || formCount !== 1 || headingCount !== 1 || !personalForm
      || !findFirst(personalForm, element => element === ownerHeading)
      || !isPersonalTimetableUrl(finalUrl, expectedAccount.schoolId) || !owner
      || lectioIdentityKey(owner) !== lectioIdentityKey(expectedAccount)) {
      throw new LectioParserError("UNEXPECTED_PAGE", "Lectio did not confirm the signed-in timetable owner. Open your own Skema and reconnect Lectio.");
    }
  }

  for (const entry of undatedEntries) {
    const activity = parseUndatedActivity(entry, dates);
    if (activity) {
      events.push(activity);
      if (events.length > MAX_SCHEDULE_EVENTS) {
        throw new LectioParserError("UNEXPECTED_PAGE", "Lectio returned too many schedule events.");
      }
      continue;
    }
    const result = classifyUndatedEntry(entry, dates);
    if (result.marker) {
      untrackedMarkers += 1;
      // Visible text is part of the key: different entries can share a tooltip.
      if (result.ambiguous) ambiguousClockRows.add(JSON.stringify([entryTooltip(entry), cleanText(textContent(entry))]));
      for (const day of result.days) uncertainDates.add(day);
    } else problems.push(result.layout);
  }
  if (ambiguousClockRows.size > MAX_AMBIGUOUS_CLOCK_ROWS) {
    for (let row = 0; row < ambiguousClockRows.size; row += 1) problems.push("ROW.BRICK.NO-LINK.TT.CLOCKS.TOO-MANY");
  }
  if (problems.length > 0) throw layoutError(problems);
  const skippedClockRows = ambiguousClockRows.size > 0;

  const deduplicated = new Map<string, LectioEvent>();
  for (const event of events) {
    const previous = deduplicated.get(event.sourceId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(event)) {
      throw new LectioParserError("UNEXPECTED_PAGE", `Lectio returned conflicting information for the same module. ${conflictingFields(previous, event)}`);
    }
    deduplicated.set(event.sourceId, event);
  }
  return { events: [...deduplicated.values()], dates: [...dates], structuralMarkers, untrackedMarkers, skippedClockRows, uncertainDates: [...uncertainDates] };
}
