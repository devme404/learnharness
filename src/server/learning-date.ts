/**
 * The one learning-day clock (F3).
 *
 * Dtudy's learning day is Asia/Shanghai regardless of the host clock. The
 * summary publisher and the explicit daily budget must agree on the date and
 * on the next midnight; this module owns both calculations and has no side
 * effects.
 */

export const LEARNING_TIME_ZONE = "Asia/Shanghai";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface LearningDateParts {
  year: number;
  month: number;
  day: number;
}

export function learningDateParts(
  nowMs: number = Date.now(),
): LearningDateParts {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: LEARNING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const value = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  return { year: value("year"), month: value("month"), day: value("day") };
}

export function learningDateIso(nowMs: number = Date.now()): string {
  const { year, month, day } = learningDateParts(nowMs);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Epoch milliseconds of the next 00:00 in Shanghai, after `nowMs`. */
export function nextLearningMidnightMs(nowMs: number = Date.now()): number {
  const { year, month, day } = learningDateParts(nowMs);
  // Asia/Shanghai has had no DST since 1991; a fixed +08:00 is the current
  // legal offset and keeps the calculation free of host-timezone behavior.
  return Date.UTC(year, month - 1, day + 1) - SHANGHAI_OFFSET_MS;
}
