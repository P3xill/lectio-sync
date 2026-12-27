import { SAFE_ERROR_CODES, type SafeError } from "./types";

export const FALLBACK_MESSAGE = "The action could not be completed safely.";

export function safeErrorCode(value: unknown): SafeError["code"] {
  return SAFE_ERROR_CODES.find(code => code === value) ?? "UNKNOWN";
}

export function toRuntimeSafeError(error: unknown): SafeError {
  if (typeof error !== "object" || error === null) {
    return { code: "UNKNOWN", message: FALLBACK_MESSAGE, occurredAt: new Date().toISOString() };
  }

  const record = error as Record<string, unknown>;
  const occurredAt = typeof record.occurredAt === "string"
    && record.occurredAt.length <= 40
    && Number.isFinite(Date.parse(record.occurredAt))
    ? record.occurredAt
    : new Date().toISOString();
  const result: SafeError = {
    code: safeErrorCode(record.code),
    message: typeof record.message === "string" && record.message.length > 0
      ? record.message.slice(0, 500)
      : FALLBACK_MESSAGE,
    occurredAt
  };
  if (typeof record.technicalDetail === "string") result.technicalDetail = record.technicalDetail.slice(0, 500);
  if (typeof record.calendarMayHaveChanged === "boolean") result.calendarMayHaveChanged = record.calendarMayHaveChanged;
  return result;
}
