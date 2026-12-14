import type { LectioEvent } from "./types";

/** Anonymous diagnostic: the names of the fields that differ, never their values. */
export function conflictingFields(previous: LectioEvent, next: LectioEvent): string {
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])] as Array<keyof LectioEvent>;
  const fields = keys.filter(key => JSON.stringify(previous[key]) !== JSON.stringify(next[key])).sort();
  return `LS-CONFLICT ${fields.join(",") || "ORDER"}`;
}
