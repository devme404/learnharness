/**
 * Read-only learning summary export (B1.2).
 *
 * Dtudy is the only writer. It publishes one small JSON file under
 * `$XDG_DATA_HOME/dtudy/learning-summary.json` (or
 * `~/.local/share/dtudy/learning-summary.json`) so Personal System can show
 * today's study plan without reading Dtudy's chats, curriculum files, internal
 * Electron data or random ports. The file carries only ids, titles, counts and
 * plan minutes: no paths, conversations, answers, graph state or model settings.
 *
 * A refresh reuses the existing queue and curriculum calculations. Refreshes
 * coalesce per batch so one curriculum edit does not write the file three
 * times, and the write never emits a queue event (which would loop). A failed
 * export keeps the last complete file and records a diagnostic for the route.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  courseDisplayTitle,
  courseProgress,
  resolveCurrentChapter,
  type CourseScope,
  type NaturalChapter,
  type QueueItem,
} from "../core/index.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { getCurriculumOverview } from "./curriculum-service.ts";
import { getTodayQueue } from "./queue-service.ts";
import { decodeActivityReference } from "../core/learning-activity.ts";
import { learningDateIso, nextLearningMidnightMs } from "./learning-date.ts";
import {
  exportAssignmentAssociations,
  type LearningSummaryAssociation,
} from "./learning-association.ts";

export const SUMMARY_VERSION = 1;
export const SUMMARY_LANGUAGE = "Asia/Shanghai";

export interface LearningSummaryCourse {
  id: string;
  title: string;
  lifecycle: CourseScope["lifecycle"];
  completed: number;
  total: number;
  currentChapter?: string;
  canvasCourseId?: string;
}

export interface LearningSummaryTodayItem {
  courseId?: string;
  title: string;
  action: QueueItem["actionKind"];
  minutes: number;
  /** Opaque single-segment reference to this queue activity for deep links. */
  activityRef?: string;
}

export interface LearningSummaryFile {
  version: typeof SUMMARY_VERSION;
  generatedAt: string;
  date: string;
  budgetMinutes: number;
  courses: LearningSummaryCourse[];
  today: LearningSummaryTodayItem[];
  associations?: LearningSummaryAssociation[];
}

export type LearningSummaryStatus = "current" | "stale" | "missing" | "invalid";

export interface LearningSummaryReadResult {
  status: LearningSummaryStatus;
  summary: LearningSummaryFile | null;
  error?: string;
}

/** `$XDG_DATA_HOME/dtudy/learning-summary.json`, else `~/.local/share/dtudy/…`. */
export function learningSummaryPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const dataHome = env.XDG_DATA_HOME?.trim()
    ? env.XDG_DATA_HOME.trim()
    : path.join(env.HOME?.trim() || os.homedir(), ".local", "share");
  return path.join(dataHome, "dtudy", "learning-summary.json");
}

/** The local calendar day the summary describes (Asia/Shanghai). */
export function summaryDate(nowMs: number = nowProvider()): string {
  return learningDateIso(nowMs);
}

/** ISO timestamp with the zone offset, so the reader never guesses the clock. */
export function summaryTimestamp(nowMs: number = Date.now()): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: SUMMARY_LANGUAGE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(new Date(nowMs))
      .map((part) => [part.type, part.value]),
  );
  const offsetName = new Intl.DateTimeFormat("en-US", {
    timeZone: SUMMARY_LANGUAGE,
    timeZoneName: "longOffset",
  })
    .formatToParts(new Date(nowMs))
    .find((part) => part.type === "timeZoneName")?.value;
  const offset = offsetName?.replace("GMT", "") || "+00:00";
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

function summaryCourse(
  course: CourseScope,
  chapters: NaturalChapter[],
): LearningSummaryCourse {
  const progress = courseProgress(chapters, course.courseId);
  const current = resolveCurrentChapter(course, chapters);
  return {
    id: course.courseId,
    title: courseDisplayTitle(course),
    lifecycle: course.lifecycle,
    completed: progress.completed,
    total: progress.total,
    ...(current ? { currentChapter: current.title } : {}),
    ...(course.canvasCourseId ? { canvasCourseId: course.canvasCourseId } : {}),
  };
}

function summaryItem(item: QueueItem): LearningSummaryTodayItem {
  return {
    ...(item.courseId ? { courseId: item.courseId } : {}),
    title: item.title,
    action: item.actionKind,
    minutes: Math.max(0, Math.round(item.estimatedMinutes)),
    ...(item.activityRef ? { activityRef: item.activityRef } : {}),
  };
}

/**
 * Computes the summary from the same curriculum and queue the app shows.
 * The queue read runs without the inbox hook: an export must never consume
 * inbox work as a side effect of reading.
 */
export async function computeLearningSummary(
  nowMs: number = Date.now(),
): Promise<LearningSummaryFile> {
  const curriculum = getCurriculumOverview();
  // A no-op hook for the same reason `GET /api/queue` may take one: the export
  // is a read, not another consumer of the inbox check.
  const queue = await getTodayQueue({ nowMs, onBeforeQueueRead: () => {} });
  return {
    version: SUMMARY_VERSION,
    generatedAt: summaryTimestamp(nowMs),
    date: summaryDate(nowMs),
    budgetMinutes: queue.budgetMinutes,
    courses: curriculum.courses.map((course) =>
      summaryCourse(course, curriculum.chapters),
    ),
    today: queue.items.map(summaryItem),
    associations: exportAssignmentAssociations(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ACTIONS = new Set([
  "warmup_review",
  "new_encode",
  "review_recall",
  "practice_interleave",
  "l2_probe",
  "micro_repair",
  "closed_book_drill",
]);

function parseSummary(value: unknown): LearningSummaryFile | null {
  if (!isRecord(value)) return null;
  if (value.version !== SUMMARY_VERSION) return null;
  if (
    typeof value.generatedAt !== "string" ||
    !Number.isFinite(Date.parse(value.generatedAt))
  ) {
    return null;
  }
  if (typeof value.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.date))
    return null;
  if (
    typeof value.budgetMinutes !== "number" ||
    !Number.isInteger(value.budgetMinutes)
  )
    return null;
  if (!Array.isArray(value.courses) || !Array.isArray(value.today)) return null;

  const ids = new Set<string>();
  const courses: LearningSummaryCourse[] = [];
  for (const raw of value.courses) {
    if (!isRecord(raw)) return null;
    const { id, title, lifecycle, completed, total } = raw;
    if (typeof id !== "string" || !id.trim() || ids.has(id)) return null;
    ids.add(id);
    if (typeof title !== "string") return null;
    if (
      lifecycle !== "planned" &&
      lifecycle !== "active" &&
      lifecycle !== "paused" &&
      lifecycle !== "archived"
    ) {
      return null;
    }
    if (
      typeof completed !== "number" ||
      typeof total !== "number" ||
      !Number.isInteger(completed) ||
      !Number.isInteger(total) ||
      completed < 0 ||
      total < 0 ||
      completed > total
    ) {
      return null;
    }
    if (
      raw.currentChapter !== undefined &&
      typeof raw.currentChapter !== "string"
    )
      return null;
    if (
      raw.canvasCourseId !== undefined &&
      typeof raw.canvasCourseId !== "string"
    )
      return null;
    courses.push({
      id,
      title,
      lifecycle,
      completed,
      total,
      ...(typeof raw.currentChapter === "string"
        ? { currentChapter: raw.currentChapter }
        : {}),
      ...(typeof raw.canvasCourseId === "string"
        ? { canvasCourseId: raw.canvasCourseId }
        : {}),
    });
  }

  const today: LearningSummaryTodayItem[] = [];
  const activityRefs = new Set<string>();
  for (const raw of value.today) {
    if (!isRecord(raw)) return null;
    if (typeof raw.title !== "string" || !raw.title.trim()) return null;
    if (typeof raw.action !== "string" || !ACTIONS.has(raw.action)) return null;
    if (
      typeof raw.minutes !== "number" ||
      !Number.isFinite(raw.minutes) ||
      raw.minutes < 0
    ) {
      return null;
    }
    if (raw.courseId !== undefined && typeof raw.courseId !== "string")
      return null;
    if (raw.activityRef !== undefined) {
      const decoded = decodeActivityReference(raw.activityRef);
      if (
        !decoded ||
        decoded.date !== value.date ||
        (decoded.courseId ?? undefined) !==
          (typeof raw.courseId === "string" ? raw.courseId : undefined) ||
        activityRefs.has(raw.activityRef as string)
      ) {
        return null;
      }
      activityRefs.add(raw.activityRef as string);
    }
    today.push({
      ...(typeof raw.courseId === "string" ? { courseId: raw.courseId } : {}),
      title: raw.title,
      action: raw.action as QueueItem["actionKind"],
      minutes: Math.round(raw.minutes),
      ...(typeof raw.activityRef === "string"
        ? { activityRef: raw.activityRef }
        : {}),
    });
  }

  let associations: LearningSummaryAssociation[] | undefined;
  if (value.associations !== undefined) {
    if (!Array.isArray(value.associations)) return null;
    associations = [];
    const seenAssignments = new Set<string>();
    const seenMilestones = new Set<string>();
    for (const raw of value.associations) {
      if (!isRecord(raw)) return null;
      const milestoneId = raw.milestoneId;
      const courseId = raw.courseId;
      const canvasCourseId = raw.canvasCourseId;
      const assignmentId = raw.assignmentId;
      const title = raw.title;
      const goalDate = raw.goalDate;
      const sourceVersion = raw.sourceVersion;
      const state = raw.state;
      if (
        typeof milestoneId !== "string" ||
        !milestoneId.trim() ||
        typeof courseId !== "string" ||
        !courseId.trim() ||
        typeof canvasCourseId !== "string" ||
        !canvasCourseId.trim() ||
        typeof assignmentId !== "string" ||
        !assignmentId.trim() ||
        typeof title !== "string" ||
        !title.trim() ||
        typeof goalDate !== "string" ||
        !goalDate.trim() ||
        typeof sourceVersion !== "string" ||
        !sourceVersion.trim() ||
        (state !== "active" && state !== "paused")
      ) {
        return null;
      }
      const nullableText = (key: string): string | null | undefined => {
        const field = raw[key];
        if (field === null) return null;
        if (typeof field === "string") return field;
        return undefined;
      };
      const sourceObservedAt = nullableText("sourceObservedAt");
      const officialDueAt = nullableText("officialDueAt");
      const submissionState = nullableText("submissionState");
      if (
        sourceObservedAt === undefined ||
        officialDueAt === undefined ||
        submissionState === undefined
      ) {
        return null;
      }
      const assignmentKey = `${canvasCourseId}:${assignmentId}`;
      if (seenAssignments.has(assignmentKey) || seenMilestones.has(milestoneId)) {
        return null;
      }
      seenAssignments.add(assignmentKey);
      seenMilestones.add(milestoneId);
      let pendingChange: LearningSummaryAssociation["pendingChange"];
      if (raw.pendingChange !== undefined) {
        if (!isRecord(raw.pendingChange)) return null;
        const change = raw.pendingChange;
        const kind = change.kind;
        if (
          kind !== "due_changed" &&
          kind !== "submitted" &&
          kind !== "resubmitted" &&
          kind !== "withdrawn" &&
          kind !== "source_unavailable" &&
          kind !== "source_incomplete"
        ) {
          return null;
        }
        if (typeof change.detectedAt !== "string" || !change.detectedAt.trim()) {
          return null;
        }
        const changeNullable = (key: string): string | null | undefined => {
          const field = change[key];
          if (field === null) return null;
          if (typeof field === "string") return field;
          return undefined;
        };
        const changeVersion = changeNullable("sourceVersion");
        const changeDue = changeNullable("officialDueAt");
        const changeSubmission = changeNullable("submissionState");
        const changeObserved = changeNullable("observedAt");
        if (
          changeVersion === undefined ||
          changeDue === undefined ||
          changeSubmission === undefined ||
          changeObserved === undefined
        ) {
          return null;
        }
        pendingChange = {
          kind,
          sourceVersion: changeVersion,
          officialDueAt: changeDue,
          submissionState: changeSubmission,
          observedAt: changeObserved,
          detectedAt: change.detectedAt,
        };
      }
      associations.push({
        milestoneId,
        courseId,
        canvasCourseId,
        assignmentId,
        title,
        goalDate,
        sourceVersion,
        sourceObservedAt,
        officialDueAt,
        submissionState,
        state,
        ...(pendingChange ? { pendingChange } : {}),
      });
    }
  }

  return {
    version: SUMMARY_VERSION,
    generatedAt: value.generatedAt,
    date: value.date,
    budgetMinutes: value.budgetMinutes,
    courses,
    today,
    ...(associations !== undefined ? { associations } : {}),
  };
}

/**
 * Reads the file and classifies it. A valid file from an earlier day is
 * `stale` — the reader keeps the courses but must not show its plan or budget
 * as today's.
 */
export function readLearningSummary(
  nowMs: number = nowProvider(),
): LearningSummaryReadResult {
  let raw: string;
  try {
    raw = fs.readFileSync(learningSummaryPath(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", summary: null };
    }
    return {
      status: "invalid",
      summary: null,
      error: "The learning summary could not be read",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "invalid",
      summary: null,
      error: "The learning summary is not valid JSON",
    };
  }
  const summary = parseSummary(parsed);
  if (!summary) {
    return {
      status: "invalid",
      summary: null,
      error: "The learning summary has an unsupported shape or version",
    };
  }
  const date = summaryDate(nowMs);
  if (summary.date > date) {
    // Keep the course list visible across an app clock mismatch; the plan and
    // budget from another day remain unavailable.
    return {
      status: "invalid",
      summary,
      error: "The learning summary is dated in the future",
    };
  }
  return { status: summary.date === date ? "current" : "stale", summary };
}

// ─── Publisher ──────────────────────────────────────────────────────────────

let lastError: string | null = null;
let pendingRefresh: ReturnType<typeof setTimeout> | null = null;
let midnightTimer: ReturnType<typeof setTimeout> | null = null;
let refreshChain: Promise<void> = Promise.resolve();
let subscribed = false;
let unsubscribeEvents: (() => void) | null = null;
let nowProvider: () => number = () => Date.now();

/** Test seam: install a deterministic clock; omitted resets to Date.now. */
export function setLearningSummaryClock(now?: (() => number) | null): void {
  nowProvider = now ?? (() => Date.now());
}

export function nextLearningMidnightDelay(
  nowMs: number = nowProvider(),
): number {
  return Math.max(0, nextLearningMidnightMs(nowMs) - nowMs);
}

/** The last export failure, for the route to surface honestly. */
export function lastLearningSummaryError(): string | null {
  return lastError;
}

function writeSummary(summary: LearningSummaryFile): void {
  const file = learningSummaryPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify(summary, null, "\t")}\n`);
}

/**
 * Serializes one export batch. Concurrent callers share the same chain, so a
 * burst of curriculum/queue events produces at most one trailing write.
 */
export function refreshLearningSummary(nowMs?: number): Promise<void> {
  const explicit = nowMs !== undefined;
  refreshChain = refreshChain
    .catch(() => {})
    .then(async () => {
      try {
        const startedAt = nowMs ?? nowProvider();
        let summary = await computeLearningSummary(startedAt);
        // A compute that started before midnight must not publish the old day
        // after the clock has already advanced.
        if (!explicit) {
          const current = summaryDate(nowProvider());
          if (summary.date !== current)
            summary = await computeLearningSummary(nowProvider());
        }
        writeSummary(summary);
        lastError = null;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        console.error(
          "[learning-summary] export failed; keeping the last complete file:",
          err,
        );
      }
    });
  return refreshChain;
}

/** Coalesces refreshes triggered by events into one trailing write. */
export function scheduleLearningSummary(delayMs = 250): void {
  if (pendingRefresh) return;
  pendingRefresh = setTimeout(() => {
    pendingRefresh = null;
    void refreshLearningSummary();
  }, delayMs);
  pendingRefresh.unref?.();
}

function scheduleMidnightRefresh(): void {
  if (midnightTimer) clearTimeout(midnightTimer);
  midnightTimer = setTimeout(() => {
    midnightTimer = null;
    void refreshLearningSummary();
    scheduleMidnightRefresh();
  }, nextLearningMidnightDelay());
  midnightTimer.unref?.();
}

/** Whether the one midnight timer is installed (test/shutdown observation). */
export function learningSummaryMidnightScheduled(): boolean {
  return midnightTimer !== null;
}

/** Clears the one timer and event subscription; used by tests and shutdown. */
export function stopLearningSummaryExport(): void {
  if (midnightTimer) clearTimeout(midnightTimer);
  midnightTimer = null;
  if (pendingRefresh) clearTimeout(pendingRefresh);
  pendingRefresh = null;
  unsubscribeEvents?.();
  unsubscribeEvents = null;
  subscribed = false;
}

/**
 * Wires the export to the events that can change it. Idempotent per process.
 * Only queue/curriculum/epistemic changes are watched: session settlement emits
 * epistemic + queue events, a budget change emits queue, and the midnight
 * timer owns the day boundary.
 */
export function startLearningSummaryExport(): void {
  if (subscribed) return;
  subscribed = true;
  scheduleMidnightRefresh();
  void import("../core/events.ts").then(({ subscribe }) => {
    if (!subscribed) return;
    unsubscribeEvents = subscribe((event) => {
      if (
        event.type === "curriculum-changed" ||
        event.type === "queue-changed" ||
        event.type === "epistemic-changed"
      ) {
        scheduleLearningSummary();
      }
    });
    void refreshLearningSummary();
  });
}
