/**
 * Continuous chapter preparation for Today.
 *
 * Keeps up to two concepts-ready chapters at/after each active course's
 * progression frontier by running the existing `chapter_materialize`
 * maintenance task sequentially (concurrency 1). Material comes only from the
 * chapter's own title and outline keyPoints; nothing is invented and no
 * completion or mastery fact is ever written. Automatic preparation defaults
 * on, can be opted out persistently, and failures back off persistently so
 * remounting Today never loops duplicate model calls.
 *
 * Automatic preparation is triggered server-side by an event watcher subscribed
 * to curriculum/epistemic changes; the HTTP route exposes read-only status GET
 * plus explicit manual retry/opt-out POST actions.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import {
  isChapterLectureCovered,
  isCourseSchedulable,
  isStateGrounded,
  learningDateIso,
  resolveTombstoneChain,
  type CourseScope,
  type DerivedNodeState,
  type EpistemicStore,
  type HypergraphStore,
  type NaturalChapter,
  type CurriculumStore,
  type ScheduleConstraint,
  type TombstoneEntry,
} from "../core/index.ts";
import { emit, subscribe } from "../core/events.ts";
import type { ChapterExtractFn } from "../agent/consolidation/chapter-materialize.ts";
import { runMaintenanceTask } from "./maintenance-scheduler.ts";
import type { ChapterMaterializeResult } from "../agent/consolidation/chapter-materialize.ts";
import { stores } from "./stores.ts";
import {
  buildCourseScopedStates,
  readHypergraphData,
} from "./course-scoped-state.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

export const CHAPTER_PREPARATION_LOOKAHEAD = 2;
export const CHAPTER_PREPARATION_STATE_VERSION = 1;
export const DEFAULT_CHAPTER_PREPARATION_ENABLED = true;
export const CHAPTER_PREPARATION_FAILURE_BACKOFF_BASE_MS = 5 * 60_000;
export const CHAPTER_PREPARATION_FAILURE_BACKOFF_MAX_MS = 6 * 60 * 60_000;
export const CHAPTER_PREPARATION_COST_NOTICE =
  "Automatic preparation calls your configured Strong model at most once per uncovered chapter, up to 2 chapters ahead per active course. It uses only the chapter title and existing outline key points and never marks a chapter done or demonstrates mastery.";

export interface ChapterPreparationFailure {
  chapterId: string;
  courseId: string;
  order: number;
  title: string;
  attempts: number;
  failedAt: string;
  nextRetryAt: number;
  code: string;
  message: string;
}

export interface ChapterPreparationPersistedState {
  version: 1;
  enabled: boolean;
  failures: Record<string, ChapterPreparationFailure>;
}

export type ChapterPreparationCandidateState =
  | "ready"
  | "pending"
  | "preparing"
  | "backoff"
  | "insufficient_material";

export interface ChapterPreparationCandidateStatus {
  courseId: string;
  courseTitle: string;
  chapterId: string;
  order: number;
  title: string;
  status: ChapterPreparationCandidateState;
  reason?: string;
  attempts?: number;
  nextRetryAt?: number;
}

export interface ChapterPreparationStatus {
  enabled: boolean;
  running: boolean;
  lookahead: number;
  activeChapterId: string | null;
  costNotice: string;
  chapters: ChapterPreparationCandidateStatus[];
  failures: ChapterPreparationFailure[];
  lastRun: ChapterPreparationRunSummary | null;
}

export type ChapterPreparationOutcomeStatus =
  | "materialized"
  | "already_ready"
  | "failed"
  | "skipped"
  | "backoff"
  | "insufficient_material";

export interface ChapterPreparationOutcome {
  courseId: string;
  chapterId: string;
  order: number;
  title: string;
  status: ChapterPreparationOutcomeStatus;
  reason?: string;
  code?: string;
  addedNodeIds?: string[];
  linkedNodeIds?: string[];
  attempts?: number;
  nextRetryAt?: number;
}

export interface ChapterPreparationRunSummary {
  at: string;
  trigger: "auto" | "manual_retry";
  preparedCount: number;
  failedCount: number;
  skippedCount: number;
  ran: boolean;
}

export interface ChapterPreparationRunResult {
  status: ChapterPreparationStatus;
  outcomes: ChapterPreparationOutcome[];
  preparedCount: number;
  failedCount: number;
  skippedCount: number;
  ran: boolean;
}

export interface ChapterPreparationMaterializeInput {
  chapter: NaturalChapter;
  sourceText: string;
}

export type ChapterPreparationMaterializeFn = (
  input: ChapterPreparationMaterializeInput,
) => Promise<ChapterMaterializeResult> | ChapterMaterializeResult;

export interface ChapterPreparationDeps {
  curriculumStore?: CurriculumStore;
  graphStore?: HypergraphStore;
  epistemicStore?: EpistemicStore;
  /** Direct replacement for the whole maintenance materialization call (tests). */
  materializeChapter?: ChapterPreparationMaterializeFn;
  /** Alias for `materializeChapter`. */
  materialize?: ChapterPreparationMaterializeFn;
  /** Existing maintenance extraction seam; routes through the real job write. */
  extractFn?: ChapterExtractFn;
  /** Direct replacement for runMaintenanceTask (tests). */
  runMaintenanceTask?: typeof runMaintenanceTask;
  /** Clock override for deterministic backoff/status tests. */
  nowMs?: number;
  now?: () => number;
}

export interface ChapterPreparationRunOptions {
  nowMs?: number;
  force?: boolean;
  chapterIds?: ReadonlyArray<string>;
  chapterId?: string;
}

interface ChapterPreparationRuntime {
  inFlight: Promise<ChapterPreparationRunResult> | null;
  currentChapterId: string | null;
  lastRun: ChapterPreparationRunSummary | null;
  lastFailureCleanupChapterId?: string;
}

const RUNTIME_KEY = Symbol.for("lh.chapter.preparation.runtime.v1");

function runtime(): ChapterPreparationRuntime {
  const g = globalThis as typeof globalThis & {
    __lhChapterPreparationRuntime?: ChapterPreparationRuntime;
  };
  return (g.__lhChapterPreparationRuntime ??= {
    inFlight: null,
    currentChapterId: null,
    lastRun: null,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateFilePath(): string {
  return path.join(
    /* turbopackIgnore: true */ PATHS.data,
    "chapter-preparation.json",
  );
}

function emptyPersistedState(): ChapterPreparationPersistedState {
  return {
    version: CHAPTER_PREPARATION_STATE_VERSION,
    enabled: DEFAULT_CHAPTER_PREPARATION_ENABLED,
    failures: {},
  };
}

function sanitizeFailure(raw: unknown): ChapterPreparationFailure | null {
  if (!isRecord(raw)) return null;
  const chapterId = typeof raw.chapterId === "string" ? raw.chapterId.trim() : "";
  const courseId = typeof raw.courseId === "string" ? raw.courseId.trim() : "";
  if (!chapterId || !courseId) return null;
  const attempts =
    typeof raw.attempts === "number" && Number.isFinite(raw.attempts)
      ? Math.max(1, Math.round(raw.attempts))
      : 1;
  const nextRetryAt =
    typeof raw.nextRetryAt === "number" && Number.isFinite(raw.nextRetryAt)
      ? raw.nextRetryAt
      : 0;
  return {
    chapterId,
    courseId,
    order:
      typeof raw.order === "number" && Number.isFinite(raw.order)
        ? raw.order
        : 0,
    title: typeof raw.title === "string" ? raw.title : chapterId,
    attempts,
    failedAt:
      typeof raw.failedAt === "string" ? raw.failedAt : new Date(0).toISOString(),
    nextRetryAt,
    code: typeof raw.code === "string" ? raw.code : "preparation_failed",
    message:
      typeof raw.message === "string" ? raw.message : "Chapter preparation failed.",
  };
}

/** Read the persisted automatic-preparation preference and failure ledger. */
export function readChapterPreparationState(): ChapterPreparationPersistedState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(stateFilePath(), "utf8"));
  } catch {
    return emptyPersistedState();
  }
  if (!isRecord(parsed)) return emptyPersistedState();
  const enabled =
    typeof parsed.enabled === "boolean"
      ? parsed.enabled
      : DEFAULT_CHAPTER_PREPARATION_ENABLED;
  const failures: Record<string, ChapterPreparationFailure> = {};
  if (isRecord(parsed.failures)) {
    for (const [key, raw] of Object.entries(parsed.failures)) {
      const failure = sanitizeFailure(raw);
      if (failure) failures[key] = failure;
    }
  }
  return {
    version: CHAPTER_PREPARATION_STATE_VERSION,
    enabled,
    failures,
  };
}

function writeChapterPreparationState(
  state: ChapterPreparationPersistedState,
): void {
  const file = stateFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(
    file,
    `${JSON.stringify(
      {
        version: CHAPTER_PREPARATION_STATE_VERSION,
        enabled: state.enabled,
        failures: state.failures,
      },
      null,
      "\t",
    )}\n`,
    { allowInPlaceFallback: true },
  );
}

function updateChapterPreparationState(
  updater: (state: ChapterPreparationPersistedState) => void,
): ChapterPreparationPersistedState {
  const state = readChapterPreparationState();
  updater(state);
  writeChapterPreparationState(state);
  return state;
}

export function chapterPreparationBackoffMs(attempts: number): number {
  const exponent = Math.max(0, Math.max(1, Math.round(attempts)) - 1);
  return Math.min(
    CHAPTER_PREPARATION_FAILURE_BACKOFF_MAX_MS,
    CHAPTER_PREPARATION_FAILURE_BACKOFF_BASE_MS * 2 ** exponent,
  );
}

function resolveNowMs(
  optionsNowMs: number | undefined,
  deps: ChapterPreparationDeps,
): number {
  if (typeof optionsNowMs === "number" && Number.isFinite(optionsNowMs)) {
    return optionsNowMs;
  }
  if (typeof deps.nowMs === "number" && Number.isFinite(deps.nowMs)) {
    return deps.nowMs;
  }
  if (deps.now) return deps.now();
  return Date.now();
}

function resolveStores(deps: ChapterPreparationDeps) {
  return {
    curriculumStore: deps.curriculumStore ?? stores.curriculumStore,
    graphStore: deps.graphStore ?? stores.graphStore,
    epistemicStore: deps.epistemicStore ?? stores.epistemicStore,
  };
}

function isActiveConstraintOnDate(
  constraint: ScheduleConstraint,
  dateIso: string,
): boolean {
  if (!constraint.active) return false;
  const start = constraint.startDate?.slice(0, 10);
  if (start && dateIso < start) return false;
  const end = constraint.endDate?.slice(0, 10);
  if (end && dateIso > end) return false;
  return true;
}

function courseFrozenOrBlocked(
  courseId: string,
  activeConstraints: ReadonlyArray<ScheduleConstraint>,
): boolean {
  for (const constraint of activeConstraints) {
    if (
      constraint.kind === "blackout_dates" &&
      constraint.courseId === courseId
    ) {
      return true;
    }
    if (
      constraint.kind === "freeze_new" &&
      (!constraint.courseId || constraint.courseId === courseId)
    ) {
      return true;
    }
  }
  return false;
}

/** Builds the real extraction source from actual chapter outline facts only.
 *  No title/key points means insufficient material and no model call. */
export function buildChapterPreparationSourceText(
  chapter: Pick<NaturalChapter, "title" | "keyPoints">,
): { sufficient: boolean; sourceText: string; reason?: string } {
  const title = typeof chapter.title === "string" ? chapter.title.trim() : "";
  const points: string[] = [];
  const seen = new Set<string>();
  for (const rawPoint of chapter.keyPoints ?? []) {
    if (typeof rawPoint !== "string") continue;
    const point = rawPoint.trim();
    if (!point || seen.has(point)) continue;
    seen.add(point);
    points.push(point);
  }
  if (!title) {
    return {
      sufficient: false,
      sourceText: "",
      reason: "The chapter has no title.",
    };
  }
  if (points.length === 0) {
    return {
      sufficient: false,
      sourceText: "",
      reason: "Add outline key points before concepts can be prepared.",
    };
  }
  const lines = [`# ${title}`, "", ...points.map((p) => `- ${p}`)];
  return {
    sufficient: true,
    sourceText: lines.join("\n").trim(),
  };
}

export function isChapterMaterialSufficient(
  chapter: Pick<NaturalChapter, "title" | "keyPoints">,
): boolean {
  return buildChapterPreparationSourceText(chapter).sufficient;
}

function isChapterReady(chapter: NaturalChapter): boolean {
  return chapter.materializationStatus === "materialized";
}

function isChapterCoveredForProgression(
  chapter: NaturalChapter,
  courseId: string,
  states: ReadonlyMap<string, DerivedNodeState> | undefined,
  nodeById: ReadonlyMap<string, { nodeRole?: string }>,
  tombstones: ReadonlyArray<TombstoneEntry>,
  deferredNodeIds: ReadonlySet<string>,
): boolean {
  if (
    typeof chapter.completedAt === "string" &&
    chapter.completedAt.trim().length > 0
  ) {
    return true;
  }
  if (isChapterLectureCovered(chapter)) {
    return true;
  }
  const rawNodeIds = [
    ...new Set(
      chapter.nodeIds.map((rawId) => resolveTombstoneChain(rawId, tombstones)),
    ),
  ];
  if (rawNodeIds.length === 0) return false;
  const blocking: string[] = [];
  for (const nodeId of rawNodeIds) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    if (node.nodeRole === "supporting") continue;
    const state = states?.get(nodeId);
    if (
      state?.schedulingPolicy === "shadow_retired" ||
      state?.schedulingPolicy === "dormant"
    ) {
      continue;
    }
    if (deferredNodeIds.has(nodeId)) continue;
    blocking.push(nodeId);
  }
  return blocking.every((nodeId) => isStateGrounded(states?.get(nodeId)));
}

interface SelectedTarget {
  course: CourseScope;
  chapter: NaturalChapter;
  material: ReturnType<typeof buildChapterPreparationSourceText>;
}

function selectChapterPreparationTargets(
  state: {
    courses: ReadonlyArray<CourseScope>;
    chapters: ReadonlyArray<NaturalChapter>;
    constraints: ReadonlyArray<ScheduleConstraint>;
    deferredNodeIdsByCourse?: Record<string, string[]>;
  },
  graph: {
    nodesById: ReadonlyMap<string, { nodeRole?: string }>;
    tombstones: ReadonlyArray<TombstoneEntry>;
    courseStatesByCourse: Record<string, Map<string, DerivedNodeState>>;
  },
  nowMs: number,
  lookahead: number = CHAPTER_PREPARATION_LOOKAHEAD,
): {
  targetsByCourse: Array<{ course: CourseScope; targets: SelectedTarget[] }>;
  skippedCourseIds: string[];
} {
  const dateIso = learningDateIso(nowMs);
  const activeConstraints = state.constraints.filter((constraint) =>
    isActiveConstraintOnDate(constraint, dateIso),
  );
  const chaptersByCourse = new Map<string, NaturalChapter[]>();
  for (const chapter of state.chapters) {
    const list = chaptersByCourse.get(chapter.courseId);
    if (list) list.push(chapter);
    else chaptersByCourse.set(chapter.courseId, [chapter]);
  }
  for (const list of chaptersByCourse.values()) {
    list.sort(
      (a, b) =>
        a.order - b.order || a.chapterId.localeCompare(b.chapterId),
    );
  }

  const courses = [...state.courses].sort((a, b) =>
    a.courseId.localeCompare(b.courseId),
  );
  const skippedCourseIds: string[] = [];
  const targetsByCourse: Array<{ course: CourseScope; targets: SelectedTarget[] }> =
    [];

  for (const course of courses) {
    if (!isCourseSchedulable(course)) {
      skippedCourseIds.push(course.courseId);
      continue;
    }
    if (courseFrozenOrBlocked(course.courseId, activeConstraints)) {
      skippedCourseIds.push(course.courseId);
      continue;
    }
    const states = graph.courseStatesByCourse[course.courseId];
    const deferred = new Set(
      (
        state.deferredNodeIdsByCourse?.[course.courseId] ??
        []
      ).map((id) => resolveTombstoneChain(id, graph.tombstones)),
    );
    const remaining: NaturalChapter[] = [];
    for (const chapter of chaptersByCourse.get(course.courseId) ?? []) {
      if (chapter.materializationStatus === "skipped") continue;
      if (
        isChapterCoveredForProgression(
          chapter,
          course.courseId,
          states,
          graph.nodesById,
          graph.tombstones,
          deferred,
        )
      ) {
        continue;
      }
      remaining.push(chapter);
    }
    const targetChapters = remaining.slice(0, lookahead);
    if (targetChapters.length === 0) {
      targetsByCourse.push({ course, targets: [] });
      continue;
    }
    targetsByCourse.push({
      course,
      targets: targetChapters.map((chapter) => ({
        course,
        chapter,
        material: buildChapterPreparationSourceText(chapter),
      })),
    });
  }
  return { targetsByCourse, skippedCourseIds };
}

function readPreparationPlan(
  nowMs: number,
  deps: ChapterPreparationDeps,
) {
  const { curriculumStore, graphStore, epistemicStore } = resolveStores(deps);
  const state = curriculumStore.readState();
  const graphData = readHypergraphData(graphStore);
  const events = epistemicStore.readEvents();
  const courseStatesByCourse = buildCourseScopedStates(
    graphData.nodes,
    state.chapters,
    state.courses,
    events,
    graphData.tombstones,
    graphData.crossEdges,
    nowMs,
  );
  const nodesById = new Map<string, { nodeRole?: string }>();
  for (const node of graphData.nodes) {
    const id = resolveTombstoneChain(node.id, graphData.tombstones);
    nodesById.set(id, node);
  }
  const plan = selectChapterPreparationTargets(
    {
      courses: state.courses,
      chapters: state.chapters,
      constraints: state.constraints,
      deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
    },
    {
      nodesById,
      tombstones: graphData.tombstones,
      courseStatesByCourse,
    },
    nowMs,
  );
  return { state, plan };
}

function candidateStatusFor(
  target: SelectedTarget,
  persisted: ChapterPreparationPersistedState,
  runtimeState: ChapterPreparationRuntime,
  nowMs: number,
): ChapterPreparationCandidateStatus {
  const { chapter, course } = target;
  const base: Omit<ChapterPreparationCandidateStatus, "status"> = {
    courseId: course.courseId,
    courseTitle: course.title?.trim() || course.courseId,
    chapterId: chapter.chapterId,
    order: chapter.order,
    title: chapter.title,
  };
  if (isChapterReady(chapter)) {
    return { ...base, status: "ready" };
  }
  if (!target.material.sufficient) {
    return {
      ...base,
      status: "insufficient_material",
      reason: target.material.reason,
    };
  }
  const failure = persisted.failures[chapter.chapterId];
  if (failure && failure.nextRetryAt > nowMs) {
    return {
      ...base,
      status: "backoff",
      reason: failure.message,
      attempts: failure.attempts,
      nextRetryAt: failure.nextRetryAt,
    };
  }
  if (runtimeState.currentChapterId === chapter.chapterId) {
    return { ...base, status: "preparing" };
  }
  return {
    ...base,
    status: "pending",
    ...(failure
      ? {
          reason: failure.message,
          attempts: failure.attempts,
          nextRetryAt: failure.nextRetryAt,
        }
      : {}),
  };
}

function buildChapterPreparationStatus(
  state: Awaited<ReturnType<typeof readPreparationPlan>>["state"],
  plan: Awaited<ReturnType<typeof readPreparationPlan>>["plan"],
  nowMs: number,
  persisted: ChapterPreparationPersistedState,
  runtimeState: ChapterPreparationRuntime,
): ChapterPreparationStatus {
  const chapters: ChapterPreparationCandidateStatus[] = [];
  for (const entry of plan.targetsByCourse) {
    for (const target of entry.targets) {
      chapters.push(candidateStatusFor(target, persisted, runtimeState, nowMs));
    }
  }

  const chapterById = new Map(state.chapters.map((ch) => [ch.chapterId, ch]));
  const failures = Object.values(persisted.failures)
    .filter((failure) => {
      const chapter = chapterById.get(failure.chapterId);
      if (!chapter) return false;
      if (
        typeof chapter.completedAt === "string" &&
        chapter.completedAt.trim().length > 0
      ) {
        return false;
      }
      if (isChapterLectureCovered(chapter)) {
        return false;
      }
      return (
        chapter.materializationStatus !== "materialized" &&
        chapter.materializationStatus !== "skipped"
      );
    })
    .sort((a, b) => a.chapterId.localeCompare(b.chapterId));

  return {
    enabled: persisted.enabled,
    running: runtimeState.inFlight !== null,
    lookahead: CHAPTER_PREPARATION_LOOKAHEAD,
    activeChapterId: runtimeState.currentChapterId,
    costNotice: CHAPTER_PREPARATION_COST_NOTICE,
    chapters,
    failures,
    lastRun: runtimeState.lastRun,
  };
}

/** Read-only status snapshot for UI and tests. Never materializes or mutates. */
export function getChapterPreparationStatus(
  deps: ChapterPreparationDeps = {},
): ChapterPreparationStatus {
  const nowMs = resolveNowMs(deps.nowMs, deps);
  const { state, plan } = readPreparationPlan(nowMs, deps);
  return buildChapterPreparationStatus(
    state,
    plan,
    nowMs,
    readChapterPreparationState(),
    runtime(),
  );
}

/** Persist the user's opt-out / opt-in for automatic preparation (default on). */
export function setChapterPreparationEnabled(enabled: boolean): boolean {
  if (typeof enabled !== "boolean") {
    throw new TypeError("enabled must be a boolean");
  }
  updateChapterPreparationState((state) => {
    state.enabled = enabled;
  });
  return enabled;
}

function errorInfo(err: unknown): { code: string; message: string } {
  const code =
    isRecord(err) && typeof err.code === "string"
      ? err.code
      : isRecord(err) &&
          isRecord(err.cause) &&
          typeof err.cause.code === "string"
        ? err.cause.code
        : "preparation_failed";
  const message =
    err instanceof Error && err.message.trim().length > 0
      ? err.message
      : "Chapter preparation failed.";
  return { code, message };
}

function recordFailure(
  target: SelectedTarget,
  nowMs: number,
  error: { code: string; message: string },
): ChapterPreparationFailure {
  let saved!: ChapterPreparationFailure;
  updateChapterPreparationState((state) => {
    const previous = state.failures[target.chapter.chapterId];
    const attempts = (previous?.attempts ?? 0) + 1;
    saved = {
      chapterId: target.chapter.chapterId,
      courseId: target.chapter.courseId,
      order: target.chapter.order,
      title: target.chapter.title,
      attempts,
      failedAt: new Date(nowMs).toISOString(),
      nextRetryAt: nowMs + chapterPreparationBackoffMs(attempts),
      code: error.code,
      message: error.message,
    };
    state.failures[target.chapter.chapterId] = saved;
  });
  return saved;
}

function clearFailure(chapterId: string): void {
  const persisted = readChapterPreparationState();
  if (!(chapterId in persisted.failures)) return;
  updateChapterPreparationState((state) => {
    delete state.failures[chapterId];
  });
}

function emitMaterializedEvents(courseId: string): void {
  emit("curriculum-changed", { courseId });
  emit("sources-changed", {});
  emit("queue-changed", { courseId });
}

function defaultMaterialize(
  input: ChapterPreparationMaterializeInput,
  deps: ChapterPreparationDeps,
): Promise<ChapterMaterializeResult> | ChapterMaterializeResult {
  const custom = deps.materializeChapter ?? deps.materialize;
  if (custom) return custom(input);
  const runner = deps.runMaintenanceTask ?? runMaintenanceTask;
  return runner({
    kind: "chapter_materialize",
    chapterId: input.chapter.chapterId,
    sourceText: input.sourceText,
    ...(deps.extractFn ? { extractFn: deps.extractFn } : {}),
  }) as Promise<ChapterMaterializeResult>;
}

function materializationFailureFromResult(
  result: ChapterMaterializeResult | undefined,
): { code: string; message: string } {
  const anyResult = (result ?? {}) as Partial<ChapterMaterializeResult> & {
    staleCode?: string;
    staleReason?: string;
    violations?: unknown[];
  };
  if (anyResult.stale) {
    return {
      code: anyResult.staleCode ?? "stale",
      message:
        anyResult.staleReason ??
        "The chapter changed while concepts were being prepared.",
    };
  }
  if (Array.isArray(anyResult.violations) && anyResult.violations.length > 0) {
    return {
      code: "graph_ci_violation",
      message: "Prepared concepts did not pass graph validation.",
    };
  }
  return {
    code: "materialization_incomplete",
    message: "No concepts were materialized for this chapter.",
  };
}

async function executeChapterPreparationRun(
  options: ChapterPreparationRunOptions,
  deps: ChapterPreparationDeps,
  trigger: ChapterPreparationRunSummary["trigger"],
): Promise<ChapterPreparationRunResult> {
  const nowMs = resolveNowMs(options.nowMs, deps);
  const persisted = readChapterPreparationState();
  const force = options.force === true;
  const onlyChapterIds = new Set(
    (options.chapterIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const usingCustomMaterializer =
    deps.materializeChapter !== undefined || deps.materialize !== undefined;

  if (!persisted.enabled && !force) {
    const status = getChapterPreparationStatus({ ...deps, nowMs });
    const outcomes: ChapterPreparationOutcome[] = status.chapters
      .filter((candidate) => candidate.status !== "ready")
      .map((candidate) => ({
        courseId: candidate.courseId,
        chapterId: candidate.chapterId,
        order: candidate.order,
        title: candidate.title,
        status: "skipped",
        reason: "Automatic chapter preparation is turned off.",
      }));
    const runSummary: ChapterPreparationRunSummary = {
      at: new Date(nowMs).toISOString(),
      trigger,
      preparedCount: 0,
      failedCount: 0,
      skippedCount: outcomes.length,
      ran: false,
    };
    runtime().lastRun = runSummary;
    return {
      status,
      outcomes,
      preparedCount: 0,
      failedCount: 0,
      skippedCount: outcomes.length,
      ran: false,
    };
  }

  const { state, plan } = readPreparationPlan(nowMs, deps);
  const outcomes: ChapterPreparationOutcome[] = [];
  let preparedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  const pushOutcome = (outcome: ChapterPreparationOutcome) => {
    outcomes.push(outcome);
    if (outcome.status === "materialized") preparedCount += 1;
    else if (outcome.status === "failed") failedCount += 1;
    else skippedCount += 1;
  };

  let stoppedForOptOut = false;
  for (const { targets } of plan.targetsByCourse) {
    if (stoppedForOptOut) break;
    const filteredTargets = onlyChapterIds.size
      ? targets.filter((t) => onlyChapterIds.has(t.chapter.chapterId))
      : targets;
    for (const target of filteredTargets) {
      const { chapter, course, material } = target;
      const baseOutcome = {
        courseId: course.courseId,
        chapterId: chapter.chapterId,
        order: chapter.order,
        title: chapter.title,
      };
      if (isChapterReady(chapter)) {
        // Already part of the two-ready buffer; no call and no outcome noise.
        continue;
      }
      if (!material.sufficient) {
        pushOutcome({
          ...baseOutcome,
          status: "insufficient_material",
          reason: material.reason,
        });
        // Respect order: the earliest unfilled gap stays the frontier.
        break;
      }
      const latestPersisted = readChapterPreparationState();
      if (!force && !latestPersisted.enabled) {
        pushOutcome({
          ...baseOutcome,
          status: "skipped",
          reason: "Automatic chapter preparation is turned off.",
        });
        stoppedForOptOut = true;
        break;
      }
      const failure = latestPersisted.failures[chapter.chapterId];
      const targetForced = onlyChapterIds.size > 0 || force;
      if (
        failure &&
        failure.nextRetryAt > nowMs &&
        !targetForced
      ) {
        pushOutcome({
          ...baseOutcome,
          status: "backoff",
          reason: failure.message,
          code: failure.code,
          attempts: failure.attempts,
          nextRetryAt: failure.nextRetryAt,
        });
        break;
      }

      const runtimeState = runtime();
      runtimeState.currentChapterId = chapter.chapterId;
      try {
        const result = await defaultMaterialize(
          { chapter, sourceText: material.sourceText },
          deps,
        );
        if (result?.materialized) {
          clearFailure(chapter.chapterId);
          if (usingCustomMaterializer) {
            emitMaterializedEvents(course.courseId);
          }
          pushOutcome({
            ...baseOutcome,
            status: "materialized",
            addedNodeIds: result.addedNodeIds ?? [],
            linkedNodeIds: result.linkedNodeIds ?? [],
          });
        } else {
          const error = materializationFailureFromResult(result);
          const failureEntry = recordFailure(target, nowMs, error);
          pushOutcome({
            ...baseOutcome,
            status: "failed",
            reason: error.message,
            code: error.code,
            attempts: failureEntry.attempts,
            nextRetryAt: failureEntry.nextRetryAt,
          });
          break;
        }
      } catch (err) {
        const error = errorInfo(err);
        const failureEntry = recordFailure(target, nowMs, error);
        pushOutcome({
          ...baseOutcome,
          status: "failed",
          reason: error.message,
          code: error.code,
          attempts: failureEntry.attempts,
          nextRetryAt: failureEntry.nextRetryAt,
        });
        break;
      } finally {
        if (runtimeState.currentChapterId === chapter.chapterId) {
          runtimeState.currentChapterId = null;
        }
      }
    }
  }

  const runSummary: ChapterPreparationRunSummary = {
    at: new Date(nowMs).toISOString(),
    trigger,
    preparedCount,
    failedCount,
    skippedCount,
    ran: true,
  };
  runtime().lastRun = runSummary;
  // A no-op/failure pass cannot change the curriculum, graph, or epistemic
  // inputs to the plan, so reuse the plan already read for the run. Only an
  // actual materialization needs a fresh plan/status after the write.
  const status =
    preparedCount > 0
      ? getChapterPreparationStatus({ ...deps, nowMs })
      : buildChapterPreparationStatus(
          state,
          plan,
          nowMs,
          readChapterPreparationState(),
          runtime(),
        );
  return {
    status: { ...status, running: false, activeChapterId: null },
    outcomes,
    preparedCount,
    failedCount,
    skippedCount,
    ran: true,
  };
}

function runDeduped(
  options: ChapterPreparationRunOptions,
  deps: ChapterPreparationDeps,
  trigger: ChapterPreparationRunSummary["trigger"],
): Promise<ChapterPreparationRunResult> {
  const rt = runtime();
  if (rt.inFlight) return rt.inFlight;
  let run!: Promise<ChapterPreparationRunResult>;
  run = (async () => {
    try {
      return await executeChapterPreparationRun(options, deps, trigger);
    } finally {
      if (rt.inFlight === run) rt.inFlight = null;
    }
  })();
  rt.inFlight = run;
  return run;
}

/**
 * Automatic preparation pass: sequentially prepares at most two chapters
 * ahead of every active course's progression frontier. Concurrent callers
 * share the one in-flight promise (global concurrency 1).
 */
export function runChapterPreparation(
  options: ChapterPreparationRunOptions = {},
  deps: ChapterPreparationDeps = {},
): Promise<ChapterPreparationRunResult> {
  return runDeduped(options, deps, "auto");
}

/** Manual retry: bypasses persisted backoff (and the opt-out for explicit
 *  retry) while still respecting order and single-flight concurrency. */
export function retryChapterPreparation(
  options: ChapterPreparationRunOptions = {},
  deps: ChapterPreparationDeps = {},
): Promise<ChapterPreparationRunResult> {
  return runDeduped(
    {
      ...options,
      force: true,
      chapterIds:
        options.chapterIds ??
        (typeof options.chapterId === "string"
          ? [options.chapterId]
          : undefined),
    },
    deps,
    "manual_retry",
  );
}

export const CHAPTER_PREPARATION_WATCH_DEBOUNCE_MS = 750;
const CHAPTER_PREPARATION_WATCHER_KEY = Symbol.for(
  "lh.chapter-prep.watcher.v1",
);

export interface ChapterPreparationWatcherOptions {
  debounceMs?: number;
  run?: () => Promise<unknown>;
  isEnabled?: () => boolean;
}

export interface ChapterPreparationWatcherHandle {
  stop: () => void;
}

/**
 * Server event watcher for automatic chapter preparation. Debounces
 * curriculum-changed / epistemic-changed bursts into one sequential pass.
 * The no-options production handle is idempotent per process via a
 * globalThis guard, and `stop()` tears down timer/listener/guard.
 */
export function startChapterPreparationWatcher(
  options?: ChapterPreparationWatcherOptions,
): ChapterPreparationWatcherHandle {
  const isGlobal = options === undefined;
  const globalRegistry = globalThis as Record<PropertyKey, unknown>;
  if (isGlobal && globalRegistry[CHAPTER_PREPARATION_WATCHER_KEY]) {
    return globalRegistry[
      CHAPTER_PREPARATION_WATCHER_KEY
    ] as ChapterPreparationWatcherHandle;
  }

  const debounceMs =
    options?.debounceMs ?? CHAPTER_PREPARATION_WATCH_DEBOUNCE_MS;
  const run = options?.run ?? (() => runChapterPreparation());
  const isEnabled =
    options?.isEnabled ?? (() => readChapterPreparationState().enabled);

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearPending = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const fire = () => {
    timer = null;
    if (stopped) return;
    let enabled = true;
    try {
      enabled = isEnabled();
    } catch (err) {
      console.error("[chapter-preparation] watcher enable check failed:", err);
      enabled = false;
    }
    if (!enabled) return;
    try {
      void Promise.resolve(run()).catch((err) => {
        console.error("[chapter-preparation] watcher run failed:", err);
      });
    } catch (err) {
      console.error("[chapter-preparation] watcher run failed:", err);
    }
  };

  const schedule = () => {
    if (stopped) return;
    clearPending();
    timer = setTimeout(fire, debounceMs);
    timer.unref?.();
  };

  const unsubscribe = subscribe((event) => {
    if (
      event.type === "curriculum-changed" ||
      event.type === "epistemic-changed"
    ) {
      schedule();
    }
  });

  const handle: ChapterPreparationWatcherHandle = {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearPending();
      unsubscribe();
      if (
        isGlobal &&
        globalRegistry[CHAPTER_PREPARATION_WATCHER_KEY] === handle
      ) {
        delete globalRegistry[CHAPTER_PREPARATION_WATCHER_KEY];
      }
    },
  };
  if (isGlobal) {
    globalRegistry[CHAPTER_PREPARATION_WATCHER_KEY] = handle;
  }
  return handle;
}

// Convenient aliases for callers/tests using alternate natural names.
export const prepareNextChapters = runChapterPreparation;
export const prepareChapters = runChapterPreparation;
export { selectChapterPreparationTargets };
