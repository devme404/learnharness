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

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  calibrateActivityDurations,
  courseDisplayTitle,
  courseProgress,
  findTodayContinueSession,
  resolveCurrentChapter,
  type BudgetAssumption,
  type DurationCalibrationResult,
  type DurationCalibrationSample,
  type CourseScope,
  type NaturalChapter,
  type QueueItem,
  type TodayContinueCandidate,
} from "../core/index.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { isBuildInert, isIsolatedRuntime } from "../../config.ts";
import { projectNativePoseMessages } from "./antigravity-pose.ts";
import { getCurriculumOverview } from "./curriculum-service.ts";
import { stores } from "./stores.ts";
import { getTodayQueue } from "./queue-service.ts";
import { decodeActivityReference } from "../core/learning-activity.ts";
import { studyBlockItemIds } from "../core/study-blocks.ts";
import { readPracticeTiming } from "./practice-timing.ts";
import {
  cachedCalibrationResult,
  practiceTimingRevision,
  readPracticeTimingCached,
} from "./learning-summary-cache.ts";
import { learningDateIso, nextLearningMidnightMs } from "./learning-date.ts";
import {
  exportAssignmentAssociations,
  type LearningSummaryAssociation,
} from "./learning-association.ts";

export const SUMMARY_VERSION = 1;
export const SUMMARY_LANGUAGE = "Asia/Shanghai";

export type LearningSummaryBudgetAssumption = Exclude<
  BudgetAssumption,
  "scenario_override"
>;

export type LearningSummaryNextAction =
  | { kind: "continue"; title: string; courseId?: string }
  | {
      kind: "activity";
      title: string;
      courseId?: string;
      activityRef: string;
    };

export interface LearningSummaryCourse {
  id: string;
  title: string;
  /** Readable term name when the course belongs to a curriculum term. */
  term?: string;
  lifecycle: CourseScope["lifecycle"];
  completed: number;
  total: number;
  currentChapter?: string;
  canvasCourseId?: string;
  goal?: string;
}

export interface LearningSummaryTodayItem {
  courseId?: string;
  title: string;
  action: QueueItem["actionKind"];
  minutes: number;
  /** Opaque single-segment reference to this queue activity for deep links. */
  activityRef?: string;
  /** Reasons carried by the queue item (e.g. outer_fringe_ready, fsrs_due). */
  reasons?: string[];
}

export interface LearningSummaryActivity {
  id: string;
  title: string;
  courseId?: string;
  chapterId?: string;
  activityRef?: string;
  status: "in_progress" | "completed";
  startedAt: string;
  completedAt?: string;
  /** Null when no trusted measured activity duration exists; never a span. */
  durationMinutes: null;
  durationSource: null;
}

export interface LearningSummaryGoalRisk {
  milestoneId: string;
  courseId: string;
  title: string;
  dueDate: string;
  status: string;
  riskStatus: string;
  scopeStatus: string;
  evidenceStatus: string;
  deadlineStatus: string;
  timeAssumption: string;
  riskReasons: string[];
  targetRetention: number;
}

export interface LearningSummaryForecastAssumption {
  date: string;
  budgetMinutes: number;
  plannedMinutes: number;
  assumption: string;
  hardBlocked: boolean;
  blockedByConstraints: string[];
  slotsConfirmed?: boolean;
}

export interface LearningSummaryFile {
  version: typeof SUMMARY_VERSION;
  generatedAt: string;
  date: string;
  /** Raw resolved budget before confirmed-slot or authorization-cap clipping. */
  budgetMinutes: number;
  /** Budget actually available after slots/caps; never exceeds budgetMinutes. */
  availableMinutes?: number;
  budgetAssumption?: LearningSummaryBudgetAssumption;
  courses: LearningSummaryCourse[];
  today: LearningSummaryTodayItem[];
  nextAction?: LearningSummaryNextAction;
  associations?: LearningSummaryAssociation[];
  timeSource?: "ps-follow-slots" | "dtudy-autonomous";
  goalRisks?: LearningSummaryGoalRisk[];
  forecastAssumptions?: LearningSummaryForecastAssumption[];
  inProgressActivities?: LearningSummaryActivity[];
  completedActivities?: LearningSummaryActivity[];
  durationCalibration?: DurationCalibrationResult;
}

export type LearningSummaryStatus = "current" | "stale" | "missing" | "invalid";

export interface LearningSummaryReadResult {
  status: LearningSummaryStatus;
  summary: LearningSummaryFile | null;
  error?: string;
}

function privateIsolatedRoot(env: NodeJS.ProcessEnv): string | null {
  const root = env.LH_ISOLATED_RUNTIME_ROOT?.trim();
  if (!root || !path.isAbsolute(root)) return null;
  try {
    const stat = fs.lstatSync(root);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    if ((stat.mode & 0o077) !== 0) return null;
    if (uid !== null && stat.uid !== uid) return null;
    return root;
  } catch {
    return null;
  }
}

/** `$XDG_DATA_HOME/dtudy/learning-summary.json`, else `~/.local/share/dtudy/…`.
 *  In an isolated runtime a missing XDG_DATA_HOME falls back only to the
 *  helper's private runtime root, never to a real user home. */
export function learningSummaryPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.XDG_DATA_HOME?.trim();
  if (configured) return path.join(/* turbopackIgnore: true */ configured, "dtudy", "learning-summary.json");
  if (isIsolatedRuntime(env)) {
    const root = privateIsolatedRoot(env);
    if (!root) {
      throw new Error("Isolated runtime requires XDG_DATA_HOME or a private runtime root");
    }
    return path.join(/* turbopackIgnore: true */ root, "xdg-data", "dtudy", "learning-summary.json");
  }
  const dataHome = path.join(/* turbopackIgnore: true */ env.HOME?.trim() || os.homedir(), ".local", "share");
  return path.join(/* turbopackIgnore: true */ dataHome, "dtudy", "learning-summary.json");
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
  termsById: ReadonlyMap<string, string>,
): LearningSummaryCourse {
  const progress = courseProgress(chapters, course.courseId);
  const current = resolveCurrentChapter(course, chapters);
  const termName = course.termId ? termsById.get(course.termId)?.trim() : undefined;
  return {
    id: course.courseId,
    title: courseDisplayTitle(course),
    ...(termName ? { term: termName } : {}),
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
    ...(item.reasons.length > 0 ? { reasons: [...item.reasons] } : {}),
  };
}

/**
 * The one next-action projection shared with Today's Continue rule.
 * A real pending question/problem wins; otherwise only the first queue item
 * with a valid opaque, date-bound activity reference becomes actionable.
 */
export function nextAction<
  T extends TodayContinueCandidate & { title?: string },
>(
  chats: readonly T[],
  items: readonly Pick<
    LearningSummaryTodayItem,
    "title" | "courseId" | "activityRef"
  >[],
): LearningSummaryNextAction | undefined {
  const candidate = findTodayContinueSession(chats);
  if (candidate) {
    const title = candidate.title?.trim() || "Untitled session";
    const courseId = candidate.learningContext?.courseId?.trim();
    return {
      kind: "continue",
      title,
      ...(courseId ? { courseId } : {}),
    };
  }
  const first = items[0];
  if (!first?.activityRef) return undefined;
  const title = first.title.trim();
  if (!title) return undefined;
  const courseId = first.courseId?.trim();
  return {
    kind: "activity",
    title,
    ...(courseId ? { courseId } : {}),
    activityRef: first.activityRef,
  };
}

type LearningSummaryChat = ReturnType<typeof stores.chatStore.listChats>[number];

const CALIBRATION_ACTION_KINDS = new Set([
  "warmup_review",
  "new_encode",
  "review_recall",
  "practice_interleave",
  "l2_probe",
  "micro_repair",
  "closed_book_drill",
]);

const SYNTHETIC_MARKER = /synthetic/i;

function calibrationActivityType(itemId: string | undefined): string | null {
  if (!itemId) return null;
  const parts = itemId.split(":");
  if (parts[0] !== "q" || parts.length < 3) return null;
  const kind = parts[1];
  if (kind === "warmup") return parts.length >= 3 ? "warmup_review" : null;
  return kind && CALIBRATION_ACTION_KINDS.has(kind) ? kind : null;
}

function isGroupedQueueItemId(itemId: string): boolean {
  try {
    if (studyBlockItemIds(itemId).length > 1) return true;
  } catch {
    // Treat a malformed block-looking id as grouped/unusable rather than a
    // single-topic sample.
  }
  return itemId.startsWith("sb1_");
}

function isSyntheticQueueActivity(
  chat: LearningSummaryChat,
  decoded: ReturnType<typeof decodeActivityReference>,
): boolean {
  if (chat.kind === "code_defense" || chat.kind === "free_explore") return true;
  const model = chat.settings?.model;
  if (
    model &&
    (model.provider === "synthetic" || model.id.startsWith("synthetic"))
  ) {
    return true;
  }
  const fields: Array<string | undefined> = [
    chat.id,
    chat.title,
    chat.activityRef,
    chat.learningContext?.courseId,
    chat.learningContext?.chapterId,
    chat.learningContext?.goal,
    typeof chat.learningContext?.source === "string"
      ? chat.learningContext.source
      : undefined,
    decoded?.courseId,
    decoded?.itemId,
  ];
  return fields.some(
    (value) => typeof value === "string" && SYNTHETIC_MARKER.test(value),
  );
}

interface CalibrationMeasurement {
  actualMinutes: number | null;
  synthetic: boolean;
  readFailed: boolean;
}

interface CalibrationCandidate {
  chat: LearningSummaryChat;
  decoded: ReturnType<typeof decodeActivityReference>;
  courseId: string;
}

/** Reads only the separate classroom-timer store (never chat transcripts).
 *  Every measured question must be learner-submitted with a valid activeMs;
 *  paused/unsubmitted or malformed rows leave the activity unmeasured. */
function readCalibrationMeasurement(chatId: string): CalibrationMeasurement {
  let timings: ReturnType<typeof readPracticeTiming>;
  try {
    timings = readPracticeTimingCached(chatId, readPracticeTiming);
  } catch {
    return { actualMinutes: null, synthetic: false, readFailed: true };
  }
  if (!Array.isArray(timings) || timings.length === 0) {
    return { actualMinutes: null, synthetic: false, readFailed: false };
  }
  let totalMs = 0;
  let complete = true;
  for (const timing of timings) {
    if (!timing || typeof timing.problemCallId !== "string") {
      complete = false;
      continue;
    }
    if (
      SYNTHETIC_MARKER.test(timing.problemCallId) ||
      timing.problemCallId.startsWith("call_conc_")
    ) {
      return { actualMinutes: null, synthetic: true, readFailed: false };
    }
    if (timing.submitted !== true) {
      complete = false;
      continue;
    }
    const activeMs = timing.activeMs;
    if (
      typeof activeMs !== "number" ||
      !Number.isFinite(activeMs) ||
      !Number.isSafeInteger(activeMs) ||
      activeMs < 0
    ) {
      complete = false;
      continue;
    }
    totalMs += activeMs;
  }
  if (!complete) {
    return { actualMinutes: null, synthetic: false, readFailed: false };
  }
  return { actualMinutes: totalMs / 60_000, synthetic: false, readFailed: false };
}

function calibrationCandidates(
  chats: ReadonlyArray<LearningSummaryChat>,
  courseLifecycleById: ReadonlyMap<string, CourseScope["lifecycle"]>,
): CalibrationCandidate[] {
  const completed = chats
    .filter(
      (chat) =>
        typeof chat.activityRef === "string" &&
        chat.activityRef.trim().length > 0 &&
        typeof chat.completedAt === "string" &&
        chat.completedAt.length > 0,
    )
    .sort(
      (a, b) =>
        (b.completedAt ?? "").localeCompare(a.completedAt ?? "") ||
        a.id.localeCompare(b.id),
    );
  const candidates: CalibrationCandidate[] = [];
  for (const chat of completed) {
    const decoded = decodeActivityReference(chat.activityRef);
    if (decoded && isGroupedQueueItemId(decoded.itemId)) {
      // Grouped blocks carry per-question budget metadata and multiple
      // questions; skip them until member-level timing is supported.
      continue;
    }
    if (isSyntheticQueueActivity(chat, decoded)) continue;
    const courseId =
      chat.learningContext?.courseId?.trim() ||
      decoded?.courseId?.trim() ||
      "";
    const lifecycle = courseId
      ? courseLifecycleById.get(courseId)
      : undefined;
    if (lifecycle !== undefined && lifecycle !== "active") continue;
    candidates.push({ chat, decoded, courseId });
  }
  return candidates;
}

function calibrationSamplesFromCandidates(
  candidates: ReadonlyArray<CalibrationCandidate>,
): { samples: DurationCalibrationSample[]; timingReadFailed: boolean } {
  const byTopic = new Map<
    string,
    { sample: DurationCalibrationSample; trusted: boolean }
  >();
  let timingReadFailed = false;
  for (const { chat, decoded, courseId } of candidates) {
    const measurement = readCalibrationMeasurement(chat.id);
    if (measurement.readFailed) timingReadFailed = true;
    if (measurement.synthetic) continue;
    const budget = chat.learningContext?.budgetMinutes;
    const estimatedMinutes =
      typeof budget === "number" &&
      Number.isInteger(budget) &&
      budget > 0 &&
      budget <= 1440
        ? budget
        : null;
    const activityType = calibrationActivityType(decoded?.itemId);
    const actualMinutes = measurement.actualMinutes;
    const trusted =
      activityType !== null &&
      estimatedMinutes !== null &&
      actualMinutes !== null;
    const sample: DurationCalibrationSample = {
      courseId: courseId || "unknown",
      activityType: activityType ?? "unknown",
      estimatedMinutes,
      actualMinutes,
      trusted,
    };
    const topicKey = decoded
      ? `${courseId}\u0000${decoded.itemId}`
      : `invalid\u0000${chat.id}`;
    const existing = byTopic.get(topicKey);
    if (!existing || (!existing.trusted && trusted)) {
      byTopic.set(topicKey, { sample, trusted });
    }
  }
  return {
    samples: [...byTopic.values()].map((entry) => entry.sample),
    timingReadFailed,
  };
}

function calibrationCacheKey(
  candidates: ReadonlyArray<CalibrationCandidate>,
  courseLifecycleById: ReadonlyMap<string, CourseScope["lifecycle"]>,
  timingRevisions: ReadonlyArray<string>,
): string {
  const rows = candidates.map(({ chat, decoded, courseId }, index) => [
    chat.id,
    chat.title,
    chat.kind ?? null,
    chat.activityRef ?? null,
    chat.completedAt ?? null,
    chat.settings?.model?.provider ?? null,
    chat.settings?.model?.id ?? null,
    chat.learningContext?.courseId ?? null,
    chat.learningContext?.chapterId ?? null,
    chat.learningContext?.goal ?? null,
    typeof chat.learningContext?.source === "string"
      ? chat.learningContext.source
      : null,
    typeof chat.learningContext?.budgetMinutes === "number"
      ? chat.learningContext.budgetMinutes
      : null,
    courseId,
    decoded
      ? [decoded.date, decoded.courseId ?? null, decoded.itemId]
      : null,
    timingRevisions[index] ?? null,
  ]);
  const lifecycles = [...courseLifecycleById.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const hash = createHash("sha256");
  hash.update(JSON.stringify({ rows, lifecycles }));
  return hash.digest("hex");
}

function computeDurationCalibration(
  chats: ReadonlyArray<LearningSummaryChat>,
  courseLifecycleById: ReadonlyMap<string, CourseScope["lifecycle"]>,
): DurationCalibrationResult {
  const candidates = calibrationCandidates(chats, courseLifecycleById);
  const timingRevisions: string[] = [];
  let timingRevisionsAvailable = true;
  for (const candidate of candidates) {
    const revision = practiceTimingRevision(candidate.chat.id);
    if (revision === null) timingRevisionsAvailable = false;
    timingRevisions.push(revision ?? "unavailable");
  }
  if (!timingRevisionsAvailable) {
    const sampled = calibrationSamplesFromCandidates(candidates);
    return calibrateActivityDurations(sampled.samples);
  }
  const key = calibrationCacheKey(
    candidates,
    courseLifecycleById,
    timingRevisions,
  );
  return cachedCalibrationResult(key, () => {
    const sampled = calibrationSamplesFromCandidates(candidates);
    let stable = !sampled.timingReadFailed;
    if (stable) {
      for (let index = 0; index < candidates.length; index += 1) {
        const current = practiceTimingRevision(candidates[index]!.chat.id);
        if (current === null || current !== timingRevisions[index]) {
          stable = false;
          break;
        }
      }
    }
    return {
      result: calibrateActivityDurations(sampled.samples),
      cacheable: stable,
    };
  });
}

function expandedReferenceItemIds(rawRef: string): {
  date: string;
  courseId?: string;
  itemIds: Set<string>;
} | null {
  const decoded = decodeActivityReference(rawRef);
  if (!decoded) return null;
  const itemIds = new Set<string>([decoded.itemId]);
  try {
    for (const id of studyBlockItemIds(decoded.itemId)) itemIds.add(id);
  } catch {
    // Keep the raw id only.
  }
  return {
    date: decoded.date,
    ...(decoded.courseId ? { courseId: decoded.courseId } : {}),
    itemIds,
  };
}

/** Compare opaque refs while expanding grouped block ids to their members. */
function activityRefsMatch(leftRef: string, rightRef: string): boolean {
  if (leftRef === rightRef) return true;
  const left = expandedReferenceItemIds(leftRef);
  const right = expandedReferenceItemIds(rightRef);
  if (!left || !right) return false;
  if (left.date !== right.date) return false;
  if (
    left.courseId &&
    right.courseId &&
    left.courseId !== right.courseId
  ) {
    return false;
  }
  for (const id of left.itemIds) {
    if (right.itemIds.has(id)) return true;
  }
  return false;
}

function progressActivityRefs(progress: unknown): string[] {
  if (!progress || typeof progress !== "object" || Array.isArray(progress)) {
    return [];
  }
  const record = progress as Record<string, unknown>;
  const refs = new Set<string>();
  for (const key of ["completed", "active"] as const) {
    const rows = record[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const ref = (row as Record<string, unknown>).activityRef;
      if (typeof ref === "string" && ref.trim().length > 0) refs.add(ref);
    }
  }
  return [...refs];
}

function finishedActivityRefsForToday(
  queue: { progress?: unknown },
  chats: ReadonlyArray<LearningSummaryChat>,
  dateIso: string,
): string[] {
  if (queue.progress !== undefined && queue.progress !== null) {
    return progressActivityRefs(queue.progress);
  }
  const refs = new Set<string>();
  for (const chat of chats) {
    if (typeof chat.activityRef !== "string") continue;
    const decoded = decodeActivityReference(chat.activityRef);
    if (!decoded || decoded.date !== dateIso) continue;
    refs.add(chat.activityRef);
  }
  return [...refs];
}

function summaryActivity(
  chat: LearningSummaryChat,
): LearningSummaryActivity | null {
  const context = chat.learningContext;
  if (!chat.activityRef && !context?.courseId) return null;
  return {
    id: chat.id,
    title: chat.title,
    ...(context?.courseId ? { courseId: context.courseId } : {}),
    ...(context?.chapterId ? { chapterId: context.chapterId } : {}),
    ...(chat.activityRef ? { activityRef: chat.activityRef } : {}),
    status: chat.completedAt ? "completed" : "in_progress",
    startedAt: chat.createdAt,
    ...(chat.completedAt ? { completedAt: chat.completedAt } : {}),
    // Session timestamps are not trusted study duration; no other collection.
    durationMinutes: null,
    durationSource: null,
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
  const budgetMinutes = Math.max(0, Math.round(queue.rawBudgetMinutes));
  const availableMinutes = Math.max(0, Math.round(queue.budgetMinutes));
  const budgetAssumption: LearningSummaryBudgetAssumption =
    queue.budgetAssumption === "scenario_override"
      ? "fallback_default"
      : queue.budgetAssumption;
  const chats = stores.chatStore.listChats((record) =>
    projectNativePoseMessages(record),
  );
  const activities = chats
    .map(summaryActivity)
    .filter((activity): activity is LearningSummaryActivity => activity !== null);
  const completedActivities = activities
    .filter((activity) => activity.status === "completed")
    .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? "") || a.id.localeCompare(b.id))
    .slice(0, 20);
  const inProgressActivities = activities
    .filter((activity) => activity.status === "in_progress")
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 20);
  const termsById = new Map(
    curriculum.terms.map((term) => [term.termId, term.name]),
  );
  const courseLifecycleById = new Map(
    curriculum.courses.map((course) => [course.courseId, course.lifecycle]),
  );
  const finishedRefs = finishedActivityRefsForToday(
    queue,
    chats,
    summaryDate(nowMs),
  );
  const todayItems =
    finishedRefs.length === 0
      ? queue.items
      : queue.items.filter(
          (item) =>
            !item.activityRef ||
            !finishedRefs.some((ref) => activityRefsMatch(item.activityRef!, ref)),
        );
  const today = todayItems.map(summaryItem);
  const action = nextAction(chats, today);
  const durationCalibration = computeDurationCalibration(
    chats,
    courseLifecycleById,
  );
  return {
    version: SUMMARY_VERSION,
    generatedAt: summaryTimestamp(nowMs),
    date: summaryDate(nowMs),
    budgetMinutes,
    availableMinutes,
    budgetAssumption,
    courses: curriculum.courses.map((course) => ({
      ...summaryCourse(course, curriculum.chapters, termsById),
      ...(course.goal ? { goal: course.goal } : {}),
    })),
    today,
    ...(action ? { nextAction: action } : {}),
    associations: exportAssignmentAssociations(),
    timeSource: queue.timeSource,
    goalRisks: queue.milestoneForecasts.map((forecast) => ({
      milestoneId: forecast.milestoneId,
      courseId: forecast.courseId,
      title: forecast.title,
      dueDate: forecast.dueDate,
      status: forecast.status,
      riskStatus: forecast.riskStatus,
      scopeStatus: forecast.scopeStatus,
      evidenceStatus: forecast.evidenceStatus,
      deadlineStatus: forecast.deadlineStatus,
      timeAssumption: forecast.timeAssumption,
      riskReasons: [...forecast.riskReasons],
      targetRetention: forecast.targetRetention,
    })),
    forecastAssumptions: queue.dayBudgets.map((day) => ({
      date: day.date,
      budgetMinutes: day.budgetMinutes,
      plannedMinutes: day.plannedMinutes,
      assumption: day.assumption,
      hardBlocked: day.hardBlocked,
      blockedByConstraints: [...day.blockedByConstraints],
      ...(day.slotsConfirmed ? { slotsConfirmed: true } : {}),
    })),
    inProgressActivities,
    completedActivities,
    durationCalibration,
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

const BUDGET_ASSUMPTIONS = new Set([
  "manual_today",
  "adopted",
  "term_default",
  "fallback_default",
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
    !Number.isInteger(value.budgetMinutes) ||
    value.budgetMinutes < 0 ||
    value.budgetMinutes > 1440
  )
    return null;
  let availableMinutes: number | undefined;
  if (value.availableMinutes !== undefined) {
    if (
      typeof value.availableMinutes !== "number" ||
      !Number.isInteger(value.availableMinutes) ||
      value.availableMinutes < 0 ||
      value.availableMinutes > 1440 ||
      value.availableMinutes > value.budgetMinutes
    ) {
      return null;
    }
    availableMinutes = value.availableMinutes;
  }
  let budgetAssumption: LearningSummaryBudgetAssumption | undefined;
  if (value.budgetAssumption !== undefined) {
    if (
      typeof value.budgetAssumption !== "string" ||
      !BUDGET_ASSUMPTIONS.has(value.budgetAssumption)
    ) {
      return null;
    }
    budgetAssumption =
      value.budgetAssumption as LearningSummaryBudgetAssumption;
  }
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
    if (raw.term !== undefined && typeof raw.term !== "string") return null;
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
    if (raw.goal !== undefined && typeof raw.goal !== "string") return null;
    courses.push({
      id,
      title,
      lifecycle,
      completed,
      total,
      ...(typeof raw.term === "string" ? { term: raw.term } : {}),
      ...(typeof raw.currentChapter === "string"
        ? { currentChapter: raw.currentChapter }
        : {}),
      ...(typeof raw.canvasCourseId === "string"
        ? { canvasCourseId: raw.canvasCourseId }
        : {}),
      ...(typeof raw.goal === "string" ? { goal: raw.goal } : {}),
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
    if (
      raw.reasons !== undefined &&
      (!Array.isArray(raw.reasons) ||
        raw.reasons.some((reason) => typeof reason !== "string" || !reason.trim()))
    ) {
      return null;
    }
    today.push({
      ...(typeof raw.courseId === "string" ? { courseId: raw.courseId } : {}),
      title: raw.title,
      action: raw.action as QueueItem["actionKind"],
      minutes: Math.round(raw.minutes),
      ...(typeof raw.activityRef === "string"
        ? { activityRef: raw.activityRef }
        : {}),
      ...(Array.isArray(raw.reasons) ? { reasons: [...raw.reasons] as string[] } : {}),
    });
  }

  let parsedNextAction: LearningSummaryNextAction | undefined;
  if (value.nextAction !== undefined) {
    if (!isRecord(value.nextAction)) return null;
    const raw = value.nextAction;
    if (typeof raw.title !== "string" || !raw.title.trim()) return null;
    if (
      raw.courseId !== undefined &&
      (typeof raw.courseId !== "string" || !raw.courseId.trim())
    ) {
      return null;
    }
    const courseId = typeof raw.courseId === "string" ? raw.courseId : undefined;
    if (raw.kind === "continue") {
      if (raw.activityRef !== undefined) return null;
      parsedNextAction = {
        kind: "continue",
        title: raw.title,
        ...(courseId ? { courseId } : {}),
      };
    } else if (raw.kind === "activity") {
      if (typeof raw.activityRef !== "string") return null;
      const decoded = decodeActivityReference(raw.activityRef);
      if (!decoded || decoded.date !== value.date) return null;
      const matched = today.find(
        (item) => item.activityRef === raw.activityRef,
      );
      if (!matched) return null;
      const itemCourseId = matched.courseId;
      if ((decoded.courseId ?? undefined) !== itemCourseId) return null;
      if (courseId !== undefined && courseId !== itemCourseId) return null;
      parsedNextAction = {
        kind: "activity",
        title: raw.title,
        ...(courseId ? { courseId } : {}),
        activityRef: raw.activityRef,
      };
    } else {
      return null;
    }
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

  let timeSource: LearningSummaryFile["timeSource"];
  if (value.timeSource !== undefined) {
    if (
      value.timeSource !== "ps-follow-slots" &&
      value.timeSource !== "dtudy-autonomous"
    ) {
      return null;
    }
    timeSource = value.timeSource;
  }
  let goalRisks: LearningSummaryGoalRisk[] | undefined;
  if (value.goalRisks !== undefined) {
    if (!Array.isArray(value.goalRisks)) return null;
    goalRisks = [];
    for (const raw of value.goalRisks) {
      if (!isRecord(raw)) return null;
      const strings = [
        "milestoneId",
        "courseId",
        "title",
        "dueDate",
        "status",
        "riskStatus",
        "scopeStatus",
        "evidenceStatus",
        "deadlineStatus",
        "timeAssumption",
      ] as const;
      if (strings.some((key) => typeof raw[key] !== "string" || !(raw[key] as string).trim()))
        return null;
      if (
        !Array.isArray(raw.riskReasons) ||
        raw.riskReasons.some((reason) => typeof reason !== "string") ||
        typeof raw.targetRetention !== "number" ||
        !Number.isFinite(raw.targetRetention)
      ) {
        return null;
      }
      goalRisks.push({
        milestoneId: raw.milestoneId as string,
        courseId: raw.courseId as string,
        title: raw.title as string,
        dueDate: raw.dueDate as string,
        status: raw.status as string,
        riskStatus: raw.riskStatus as string,
        scopeStatus: raw.scopeStatus as string,
        evidenceStatus: raw.evidenceStatus as string,
        deadlineStatus: raw.deadlineStatus as string,
        timeAssumption: raw.timeAssumption as string,
        riskReasons: [...(raw.riskReasons as string[])],
        targetRetention: raw.targetRetention,
      });
    }
  }
  let forecastAssumptions: LearningSummaryForecastAssumption[] | undefined;
  if (value.forecastAssumptions !== undefined) {
    if (!Array.isArray(value.forecastAssumptions)) return null;
    forecastAssumptions = [];
    for (const raw of value.forecastAssumptions) {
      if (!isRecord(raw)) return null;
      if (
        typeof raw.date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(raw.date) ||
        typeof raw.budgetMinutes !== "number" ||
        !Number.isInteger(raw.budgetMinutes) ||
        typeof raw.plannedMinutes !== "number" ||
        !Number.isInteger(raw.plannedMinutes) ||
        typeof raw.assumption !== "string" ||
        !raw.assumption.trim() ||
        typeof raw.hardBlocked !== "boolean" ||
        !Array.isArray(raw.blockedByConstraints) ||
        raw.blockedByConstraints.some((item) => typeof item !== "string")
      ) {
        return null;
      }
      forecastAssumptions.push({
        date: raw.date,
        budgetMinutes: raw.budgetMinutes,
        plannedMinutes: raw.plannedMinutes,
        assumption: raw.assumption,
        hardBlocked: raw.hardBlocked,
        blockedByConstraints: [...(raw.blockedByConstraints as string[])],
        ...(raw.slotsConfirmed === true ? { slotsConfirmed: true } : {}),
      });
    }
  }
  const parseActivities = (
    key: "inProgressActivities" | "completedActivities",
  ): LearningSummaryActivity[] | undefined => {
    const rawList = value[key];
    if (rawList === undefined) return undefined;
    if (!Array.isArray(rawList)) return undefined;
    const parsed: LearningSummaryActivity[] = [];
    const seen = new Set<string>();
    for (const raw of rawList) {
      if (!isRecord(raw)) return undefined;
      const id = raw.id;
      const title = raw.title;
      const startedAt = raw.startedAt;
      if (
        typeof id !== "string" ||
        !id.trim() ||
        typeof title !== "string" ||
        !title.trim() ||
        typeof startedAt !== "string" ||
        seen.has(id)
      ) {
        return undefined;
      }
      seen.add(id);
      if (raw.status !== "in_progress" && raw.status !== "completed") return undefined;
      if (
        raw.durationMinutes !== null ||
        raw.durationSource !== null
      ) {
        return undefined;
      }
      for (const optional of ["courseId", "chapterId", "activityRef", "completedAt"]) {
        if (raw[optional] !== undefined && typeof raw[optional] !== "string")
          return undefined;
      }
      parsed.push({
        id,
        title,
        ...(typeof raw.courseId === "string" ? { courseId: raw.courseId } : {}),
        ...(typeof raw.chapterId === "string" ? { chapterId: raw.chapterId } : {}),
        ...(typeof raw.activityRef === "string" ? { activityRef: raw.activityRef } : {}),
        status: raw.status,
        startedAt,
        ...(typeof raw.completedAt === "string" ? { completedAt: raw.completedAt } : {}),
        durationMinutes: null,
        durationSource: null,
      });
    }
    return parsed;
  };
  const inProgressActivities = parseActivities("inProgressActivities");
  const completedActivities = parseActivities("completedActivities");
  if (value.inProgressActivities !== undefined && inProgressActivities === undefined)
    return null;
  if (value.completedActivities !== undefined && completedActivities === undefined)
    return null;
  let durationCalibration: DurationCalibrationResult | undefined;
  if (value.durationCalibration !== undefined) {
    const raw = value.durationCalibration;
    if (!isRecord(raw) || !Array.isArray(raw.groups)) return null;
    if (
      (raw.status !== "insufficient_data" && raw.status !== "calibrated") ||
      typeof raw.minSamples !== "number" ||
      !Number.isInteger(raw.minSamples) ||
      raw.minSamples < 1 ||
      typeof raw.sampleCount !== "number" ||
      !Number.isInteger(raw.sampleCount) ||
      raw.sampleCount < 0 ||
      typeof raw.missingCount !== "number" ||
      !Number.isInteger(raw.missingCount) ||
      raw.missingCount < 0
    ) {
      return null;
    }
    const groups = [];
    for (const group of raw.groups) {
      if (!isRecord(group)) return null;
      if (
        typeof group.courseId !== "string" ||
        !group.courseId.trim() ||
        typeof group.activityType !== "string" ||
        !group.activityType.trim() ||
        typeof group.sampleCount !== "number" ||
        !Number.isInteger(group.sampleCount) ||
        group.sampleCount < 0 ||
        typeof group.missingCount !== "number" ||
        !Number.isInteger(group.missingCount) ||
        group.missingCount < 0 ||
        (group.status !== "insufficient_data" && group.status !== "calibrated")
      ) {
        return null;
      }
      const numeric = ["meanEstimatedMinutes", "meanActualMinutes", "biasMinutes"] as const;
      const values: Record<string, number | null> = {};
      for (const key of numeric) {
        const entry = group[key];
        if (entry !== null && (typeof entry !== "number" || !Number.isFinite(entry))) {
          return null;
        }
        values[key] = entry as number | null;
      }
      groups.push({
        courseId: group.courseId,
        activityType: group.activityType,
        sampleCount: group.sampleCount,
        missingCount: group.missingCount,
        status: group.status as "insufficient_data" | "calibrated",
        meanEstimatedMinutes: values.meanEstimatedMinutes ?? null,
        meanActualMinutes: values.meanActualMinutes ?? null,
        biasMinutes: values.biasMinutes ?? null,
      });
    }
    durationCalibration = {
      status: raw.status,
      minSamples: raw.minSamples,
      sampleCount: raw.sampleCount,
      missingCount: raw.missingCount,
      groups,
    };
  }
  return {
    version: SUMMARY_VERSION,
    generatedAt: value.generatedAt,
    date: value.date,
    budgetMinutes: value.budgetMinutes,
    ...(availableMinutes !== undefined ? { availableMinutes } : {}),
    ...(budgetAssumption !== undefined ? { budgetAssumption } : {}),
    courses,
    today,
    ...(parsedNextAction !== undefined ? { nextAction: parsedNextAction } : {}),
    ...(associations !== undefined ? { associations } : {}),
    ...(timeSource !== undefined ? { timeSource } : {}),
    ...(goalRisks !== undefined ? { goalRisks } : {}),
    ...(forecastAssumptions !== undefined ? { forecastAssumptions } : {}),
    ...(inProgressActivities !== undefined ? { inProgressActivities } : {}),
    ...(completedActivities !== undefined ? { completedActivities } : {}),
    ...(durationCalibration !== undefined ? { durationCalibration } : {}),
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
let subscribed = false;
let exportStartup: Promise<void> | null = null;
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

const PS_FOLLOW_FRESHNESS_MS = 30 * 60 * 1000;

function courseMappingKey(summary: LearningSummaryFile): string {
  return JSON.stringify(
    [...summary.courses]
      .map((course) => [course.id, course.canvasCourseId ?? null] as const)
      .sort((a, b) => a[0].localeCompare(b[0])),
  );
}

/** The mapping Personal System could actually use from the previously published file. */
function psVisibleCourseMapping(
  result: LearningSummaryReadResult,
  nowMs: number,
): string | null {
  if (result.status !== "current" || !result.summary) return null;
  const generated = Date.parse(result.summary.generatedAt);
  if (!Number.isFinite(generated)) return null;
  if (nowMs - generated > PS_FOLLOW_FRESHNESS_MS) return null;
  return courseMappingKey(result.summary);
}

interface RefreshBatch {
  key: string;
  nowMs: number | undefined;
  waiters: Array<() => void>;
}

const pendingRefreshBatches: RefreshBatch[] = [];
let refreshPumpRunning = false;
let refreshPumpScheduled = false;

function cancelPendingScheduledRefresh(): void {
  if (!pendingRefresh) return;
  clearTimeout(pendingRefresh);
  pendingRefresh = null;
}

async function performLearningSummaryRefresh(nowMs?: number): Promise<void> {
  const explicit = nowMs !== undefined;
  try {
    const startedAt = nowMs ?? nowProvider();
    const previousMapping = psVisibleCourseMapping(
      readLearningSummary(startedAt),
      startedAt,
    );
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
    const mapping = courseMappingKey(summary);
    const mappingEstablishedOrChanged =
      mapping !== previousMapping &&
      (summary.courses.length > 0 || previousMapping !== null);
    if (
      summary.timeSource === "ps-follow-slots" &&
      mappingEstablishedOrChanged
    ) {
      // Publishing this summary may establish or change the course
      // mapping Personal System uses to scope follow slots. Re-read its
      // follow input once now that the summary is visible, then publish
      // the corrected result before this refresh settles (including cold
      // start, which awaits this before reporting ready).
      const recheckAt = explicit ? startedAt : nowProvider();
      let rechecked = await computeLearningSummary(recheckAt);
      if (!explicit && summaryDate(nowProvider()) !== rechecked.date)
        rechecked = await computeLearningSummary(nowProvider());
      writeSummary(rechecked);
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    console.error(
      "[learning-summary] export failed; keeping the last complete file:",
      err,
    );
  }
}

async function pumpRefreshQueue(): Promise<void> {
  try {
    while (pendingRefreshBatches.length > 0) {
      const batch = pendingRefreshBatches.shift()!;
      try {
        await performLearningSummaryRefresh(batch.nowMs);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      for (const resolve of batch.waiters) resolve();
    }
  } finally {
    refreshPumpRunning = false;
    if (pendingRefreshBatches.length > 0) scheduleRefreshPump();
  }
}

function scheduleRefreshPump(): void {
  if (refreshPumpRunning || refreshPumpScheduled) return;
  refreshPumpScheduled = true;
  queueMicrotask(() => {
    refreshPumpScheduled = false;
    if (refreshPumpRunning) return;
    refreshPumpRunning = true;
    void pumpRefreshQueue();
  });
}

function enqueueLearningSummaryRefresh(nowMs?: number): Promise<void> {
  const key = nowMs === undefined ? "clock" : `fixed:${nowMs}`;
  let batch: RefreshBatch | undefined;
  for (let index = pendingRefreshBatches.length - 1; index >= 0; index -= 1) {
    const candidate = pendingRefreshBatches[index]!;
    if (candidate.key === key) {
      batch = candidate;
      break;
    }
  }
  return new Promise<void>((resolve) => {
    if (batch) {
      batch.waiters.push(resolve);
      return;
    }
    pendingRefreshBatches.push({ key, nowMs, waiters: [resolve] });
    scheduleRefreshPump();
  });
}

/**
 * Serializes one export batch. Concurrent callers share the same chain, so a
 * burst of curriculum/queue events produces at most one trailing write.
 * Pending requests that have not started yet (including a burst of concurrent
 * callers without a fixed clock) share one fresh compute; a request arriving
 * while a compute is in flight always waits for a compute that starts after it.
 */
export function refreshLearningSummary(nowMs?: number): Promise<void> {
  cancelPendingScheduledRefresh();
  return enqueueLearningSummaryRefresh(nowMs);
}

/** Coalesces refreshes triggered by events into one trailing write. */
export function scheduleLearningSummary(delayMs = 250): void {
  if (pendingRefresh) return;
  pendingRefresh = setTimeout(() => {
    pendingRefresh = null;
    void enqueueLearningSummaryRefresh();
  }, delayMs);
  pendingRefresh.unref?.();
}

/**
 * Publish the current summary immediately, cancelling any coalesced timer.
 * Completion uses this so the summary is already current when Finish returns
 * (Personal System then sees it on the first tab return, not a later focus).
 */
export async function flushLearningSummary(): Promise<void> {
  cancelPendingScheduledRefresh();
  await refreshLearningSummary();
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
  cancelPendingScheduledRefresh();
  unsubscribeEvents?.();
  unsubscribeEvents = null;
  subscribed = false;
  exportStartup = null;
}

/**
 * Wires the export to the events that can change it. Idempotent per process.
 * Queue/curriculum/epistemic/record/chat changes are watched: a budget change
 * emits queue, lesson and practice completion emits record-changed (and may
 * emit epistemic/queue), session creation/title changes emit chats-changed,
 * and the midnight timer owns the day boundary.
 */
export function startLearningSummaryExport(): Promise<void> {
  if (isBuildInert()) return Promise.resolve();
  if (subscribed) return exportStartup ?? Promise.resolve();
  subscribed = true;
  scheduleMidnightRefresh();
  exportStartup = import("../core/events.ts")
    .then(({ subscribe }) => {
      if (!subscribed) return;
      unsubscribeEvents = subscribe((event) => {
        if (
          event.type === "curriculum-changed" ||
          event.type === "queue-changed" ||
          event.type === "epistemic-changed" ||
          event.type === "record-changed" ||
          event.type === "chats-changed"
        ) {
          scheduleLearningSummary();
        }
      });
      return refreshLearningSummary();
    })
    .catch((err) => {
      lastError = err instanceof Error ? err.message : String(err);
      console.error("[learning-summary] export failed to start:", err);
    });
  return exportStartup;
}
