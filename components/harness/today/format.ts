import type {
  CurriculumOverviewData,
  NaturalChapter,
  QueueActionKind,
  QueueItem,
} from "@/src/core";
import { isChapterCompleted, isChapterLectureCovered, learningDateIso } from "@/src/core";

/** A readable course label. The queue carries ids; the page never shows a
 *  raw slug — a missing catalog entry falls back to the humanized id. */
export function humanizeCourseId(courseId: string): string {
  const words = courseId.replace(/[_\-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : courseId;
}

const MS_PER_DAY = 86_400_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** UTC day number for a YYYY-MM-DD date, or null for malformed/calendar-invalid dates. */
function isoDayNumber(value: string | undefined | null): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_DAY.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(ms / MS_PER_DAY);
}

/** Signed day difference (target − today) on the shared Asia/Shanghai learning day. */
export function learningDayDiff(
  targetDate: string | undefined | null,
  nowMs: number = Date.now(),
): number | null {
  const target = isoDayNumber(targetDate);
  if (target === null) return null;
  const today = isoDayNumber(learningDateIso(nowMs));
  if (today === null) return null;
  return target - today;
}

/** Days until a milestone, as the rail states it. Overdue is NEGATIVE by
 *  definition — the old badge could show "2d overdue" beside a green
 *  ON TRACK because feasibility and lateness were conflated. Uses the shared
 *  Asia/Shanghai learning day so Today and Courses agree around midnight. */
export function dueState(
  dueDate: string,
  now: Date | number = new Date(),
): { label: string; overdue: boolean } {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const days = learningDayDiff(dueDate, Number.isFinite(nowMs) ? nowMs : Date.now());
  if (days === null) return { label: "no due date", overdue: false };
  if (days < 0) return { label: `${Math.abs(days)}d overdue`, overdue: true };
  if (days === 0) return { label: "due today", overdue: false };
  return { label: `in ${days} day${days === 1 ? "" : "s"}`, overdue: false };
}

export function formatBriefDate(nowMs: number = Date.now()): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(nowMs));
}

/** "Last active" stamp in the learning time zone — never a study duration. */
export function formatLastActive(
  updatedAt: string | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!updatedAt) return null;
  const updatedMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedMs)) return null;
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(updatedMs));
  if (learningDateIso(updatedMs) === learningDateIso(nowMs)) {
    return `Last active today, ${time}`;
  }
  const sameYear =
    learningDateIso(updatedMs).slice(0, 4) === learningDateIso(nowMs).slice(0, 4);
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(new Date(updatedMs));
  return `Last active ${date}, ${time}`;
}

export const ACTION_LABEL: Record<QueueActionKind, string> = {
  warmup_review: "Warmup Review",
  new_encode: "New Concept",
  review_recall: "Recall Review",
  practice_interleave: "Interleaved Practice",
  l2_probe: "Prereq Probe",
  micro_repair: "Micro Repair",
  closed_book_drill: "Closed-Book Drill",
};

/** Action kinds carry one quiet tone; only repair/probe kinds warn. */
export function actionTone(
  kind: QueueActionKind,
): "neutral" | "success" | "warning" | "info" {
  if (kind === "new_encode") return "success";
  if (kind === "warmup_review" || kind === "l2_probe" || kind === "micro_repair") {
    return "warning";
  }
  return "info";
}

/** Review-kind queue items are surfaced distinctly from new work and probes. */
export const REVIEW_ACTION_KINDS: ReadonlySet<QueueActionKind> = new Set([
  "warmup_review",
  "review_recall",
  "micro_repair",
  "closed_book_drill",
]);

export function isReviewItem(item: Pick<QueueItem, "actionKind">): boolean {
  return REVIEW_ACTION_KINDS.has(item.actionKind);
}

/** Targeted reteaching is labelled as its own lesson, never as generic New. */
export function formatActionLabel(item: {
  actionKind: QueueActionKind;
  reasons?: readonly string[];
}): string {
  if (
    item.actionKind === "new_encode" &&
    Array.isArray(item.reasons) &&
    item.reasons.includes("targeted_teaching")
  ) {
    return "Targeted lesson";
  }
  return ACTION_LABEL[item.actionKind];
}

/** Count of atomic items inside a grouped study block; null for single rows. */
export function formatStudyBlockCount(item: QueueItem): string | null {
  const block = (
    item as QueueItem & {
      studyBlock?: { members?: ReadonlyArray<unknown>; itemIds?: ReadonlyArray<unknown> };
    }
  ).studyBlock;
  const count = Array.isArray(block?.members) && block.members.length >= 2
    ? block.members.length
    : Array.isArray(block?.itemIds) && block.itemIds.length >= 2
      ? block.itemIds.length
      : null;
  return count === null ? null : `${count} items`;
}

export const REASON_LABELS: Record<string, string> = {
  outer_fringe_ready: "Prerequisites satisfied — ready to learn",
  prerequisite_decay_warmup: "Quick prerequisite refresh before continuing",
  external_coverage_probe: "Quick check on covered course material",
  active_misconception: "Targeted repair for a recent misconception",
  unverified_regime: "Verify conceptual edge cases",
  fsrs_due: "Ideal review window",
  retention_below_band: "Memory strength dipping below target",
  low_energy_suppressed: "Adjusted for Recovery pacing",
  targeted_teaching: "Targeted lesson for a diagnosed gap",
  verified_external_gap: "Verified gap in covered material",
  extra_plan: "Extra study time",
  extra_new_teaching: "Extra new lesson",
  extra_repair_teaching: "Extra targeted lesson",
  extra_auto_teaching: "Extra lesson",
  extra_exam_teaching: "Extra exam lesson",
  extra_mixed_teaching: "Extra lesson",
  extra_new_practice: "Extra new practice",
  extra_repair_practice: "Extra repair practice",
  extra_auto_practice: "Extra practice",
  extra_exam_practice: "Extra exam practice",
  extra_mixed_practice: "Extra mixed practice",
};

export function formatHumanReason(reason: string): string {
  return REASON_LABELS[reason] ?? reason.replace(/_/g, " ");
}

export function formatReasonList(reasons: readonly string[]): string {
  return reasons.map(formatHumanReason).join(" · ");
}

export function formatMemoryStrengthLabel(item: QueueItem): string {
  if (item.retrievability <= 0) return "Not yet encoded";
  const pct = Math.round(item.retrievability * 100);
  if (pct >= 85) return `Strong (${pct}%)`;
  if (pct >= 65) return `Settling (${pct}%)`;
  return `Needs reinforcement (${pct}%)`;
}

export function chapterHref(courseId: string, chapterId: string): string {
  return `/courses?course=${encodeURIComponent(courseId)}&chapter=${encodeURIComponent(chapterId)}`;
}

export function courseHref(courseId: string): string {
  return `/courses?course=${encodeURIComponent(courseId)}`;
}

export function resolveCourseName(
  courseId: string | undefined,
  queueCourseTitles: Record<string, string> | undefined,
  curriculum: CurriculumOverviewData | null,
): string {
  if (!courseId) return "";
  const fromQueue = queueCourseTitles?.[courseId]?.trim();
  if (fromQueue) return fromQueue;
  const course = curriculum?.courses.find((candidate) => candidate.courseId === courseId);
  const title = course?.title?.trim();
  if (title) return title;
  return humanizeCourseId(courseId);
}

export function resolveChapterTitle(
  chapterId: string | undefined,
  curriculum: CurriculumOverviewData | null,
): string | null {
  if (!chapterId) return null;
  const title = curriculum?.chapters.find((chapter) => chapter.chapterId === chapterId)?.title?.trim();
  return title || null;
}

export interface ChapterPersonalState {
  label: "Done" | "Lecture covered" | "Concepts ready" | "Outline" | "Skipped";
  tone: "neutral" | "success" | "warning" | "danger" | "info";
}

/** Personal chapter state (Today's week rail vocabulary; completion stays manual). */
export function chapterPersonalState(
  chapter: Pick<
    NaturalChapter,
    | "completedAt"
    | "externallyCoveredAt"
    | "lectureFollowAt"
    | "lectureCoverageRevertedAt"
    | "materializationStatus"
  >,
): ChapterPersonalState {
  if (isChapterCompleted(chapter)) return { label: "Done", tone: "success" };
  if (isChapterLectureCovered(chapter)) {
    return { label: "Lecture covered", tone: "info" };
  }
  if (chapter.materializationStatus === "materialized") return { label: "Concepts ready", tone: "neutral" };
  if (chapter.materializationStatus === "skipped") return { label: "Skipped", tone: "neutral" };
  return { label: "Outline", tone: "neutral" };
}
