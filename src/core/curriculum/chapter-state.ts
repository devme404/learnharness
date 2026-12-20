/**
 * Chapter learning state derived from the stored curriculum facts only.
 *
 * Personal completion (`completedAt`), lecture coverage (`externallyCoveredAt`)
 * and concept materialization are separate facts; none is inferred from
 * another or from sessions. Overdue is a separate schedule flag computed on
 * the Asia/Shanghai learning day so undated and completed chapters never read
 * as overdue. Pure and side-effect free.
 */

import type { NaturalChapter } from "../contracts/curriculum.ts";
import { learningDateIso } from "../learning-date.ts";

const DAY_MS = 86_400_000;

export type ChapterLearningState =
  | "done"
  | "lecture_covered"
  | "concepts_ready"
  | "skipped"
  | "outline";

export const CHAPTER_STATE_LABELS: Record<ChapterLearningState, string> = {
  done: "Done",
  lecture_covered: "Lecture covered",
  concepts_ready: "Concepts ready",
  skipped: "Skipped",
  outline: "Outline",
};

/** Normalizes a stored calendar date (`YYYY-MM-DD` or ISO with time) to the
 *  date-only string; malformed or impossible dates return null. */
export function normalizeCalendarDate(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const parsed = new Date(ms);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** Whole-day difference `targetDate - todayIso`; null when either is malformed. */
export function calendarDayDiff(
  targetDate: string | null | undefined,
  todayIso: string | null | undefined,
): number | null {
  const target = normalizeCalendarDate(targetDate);
  const today = normalizeCalendarDate(todayIso);
  if (!target || !today) return null;
  return Math.round(
    (Date.parse(`${target}T00:00:00.000Z`) -
      Date.parse(`${today}T00:00:00.000Z`)) /
      DAY_MS,
  );
}

export interface LearningCountdown {
  label: string;
  urgent: boolean;
  overdue: boolean;
  days: number | null;
}

/** Human countdown labels against the shared Asia/Shanghai learning day.
 *  Malformed dates stay neutral (no overdue claim). */
export function formatLearningCountdown(
  dueDate: string | null | undefined,
  todayIso: string = learningDateIso(),
): LearningCountdown {
  const raw = typeof dueDate === "string" ? dueDate : "";
  const days = calendarDayDiff(raw, todayIso);
  if (days === null) {
    return { label: raw.slice(0, 10), urgent: false, overdue: false, days: null };
  }
  if (days < 0) {
    return {
      label: `${Math.abs(days)}d overdue`,
      urgent: true,
      overdue: true,
      days,
    };
  }
  if (days === 0) {
    return { label: "Due today", urgent: true, overdue: false, days };
  }
  if (days === 1) {
    return { label: "Due tomorrow", urgent: true, overdue: false, days };
  }
  return {
    label: `In ${days}d`,
    urgent: days <= 7,
    overdue: false,
    days,
  };
}

export interface ChapterState {
  chapterId: string;
  state: ChapterLearningState;
  label: string;
  completed: boolean;
  lectureCovered: boolean;
  /** Lecture was followed/attended, but the chapter is still studied normally. */
  lectureFollowed: boolean;
  materialized: boolean;
  skipped: boolean;
  /** Separate schedule flag: dated, before today, and not personally done. */
  overdue: boolean;
  overdueDays: number;
  targetDateIso: string | null;
  daysUntilTarget: number | null;
}

export type ChapterStateInput = Pick<
  NaturalChapter,
  | "chapterId"
  | "completedAt"
  | "externallyCoveredAt"
  | "lectureFollowAt"
  | "materializationStatus"
  | "targetDate"
>;

function hasTimestamp(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** Derives the displayed chapter state from stored facts only. Precedence:
 *  personally done → lecture covered → concepts ready → skipped → outline. */
export function deriveChapterState(
  chapter: ChapterStateInput,
  todayIso: string = learningDateIso(),
): ChapterState {
  const completed = hasTimestamp(chapter.completedAt);
  const lectureFollowed = hasTimestamp(chapter.lectureFollowAt);
  const lectureCovered = !lectureFollowed && hasTimestamp(chapter.externallyCoveredAt);
  const materialized = chapter.materializationStatus === "materialized";
  const skipped = chapter.materializationStatus === "skipped";

  let state: ChapterLearningState;
  if (completed) state = "done";
  else if (lectureCovered) state = "lecture_covered";
  else if (materialized) state = "concepts_ready";
  else if (skipped) state = "skipped";
  else state = "outline";

  const targetDateIso = normalizeCalendarDate(chapter.targetDate);
  const today = normalizeCalendarDate(todayIso) ?? learningDateIso();
  const daysUntilTarget =
    targetDateIso === null ? null : calendarDayDiff(targetDateIso, today);
  const overdue =
    !completed && daysUntilTarget !== null && daysUntilTarget < 0;

  return {
    chapterId: chapter.chapterId,
    state,
    label: CHAPTER_STATE_LABELS[state],
    completed,
    lectureCovered,
    lectureFollowed,
    materialized,
    skipped,
    overdue,
    overdueDays: overdue ? Math.abs(daysUntilTarget ?? 0) : 0,
    targetDateIso,
    daysUntilTarget,
  };
}
