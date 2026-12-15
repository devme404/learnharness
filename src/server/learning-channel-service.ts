/**
 * R3 read-only collaboration channel operations (B4.0, extended in M6/M7).
 *
 * Fixed operations only. Every handler reads the current in-process stores and
 * runs the same pure M1 scheduler math without writing ledgers, consuming the
 * inbox hook, publishing summaries or changing budgets. The caller supplies a
 * time snapshot (confirmed slots / hard caps); results are deterministic for
 * the same snapshot, clock and knowledge state.
 */

import { createHash } from "node:crypto";
import {
  learningDateIso,
  replayEpistemicState,
  simulateHorizonFeasibility,
  type CourseScope,
  type DerivedNodeState,
  type GraphChain,
  type Milestone,
  type NaturalChapter,
  type ScheduleConstraint,
  type ScopedGraphNode,
  type Term,
  type TimeSlot,
} from "../core/index.ts";
import {
  courseNodeIdSet,
  courseScopedCrossEdges,
} from "../core/epistemic/course-scope.ts";
import { replayEpistemicState as replay } from "../core/epistemic/replay.ts";
import { readExplicitBudget } from "./daily-budget.ts";
import { stores } from "./stores.ts";

export const LEARNING_CHANNEL_PROTOCOL = 1;
export const LEARNING_CHANNEL_TIMEZONE = "Asia/Shanghai";
export const LEARNING_CHANNEL_MAX_HORIZON_DAYS = 28;

export class LearningChannelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LearningChannelError";
    this.code = code;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export interface ChannelVersions {
  protocol: number;
  learningDate: string;
  goalVersion: string;
  planVersion: string;
}

export function channelVersions(nowMs: number = Date.now()): ChannelVersions {
  const state = stores.curriculumStore.readState();
  const snapshot = stores.curriculumStore.readCourses();
  const goalVersion = digest({
    courses: state.courses.map((course) => ({
      courseId: course.courseId,
      title: course.title,
      lifecycle: course.lifecycle,
      currentChapterId: course.currentChapterId,
      canvasCourseId: course.canvasCourseId,
      targetRetentionBand: course.targetRetentionBand,
    })),
    milestones: state.milestones,
    chapters: state.chapters,
  });
  const planVersion = digest({
    goalVersion,
    constraints: state.constraints,
    deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
    terms: state.terms,
    explicitBudget: readExplicitBudget(nowMs) ?? null,
    patchCount: snapshot.milestones.length,
  });
  return {
    protocol: LEARNING_CHANNEL_PROTOCOL,
    learningDate: learningDateIso(nowMs),
    goalVersion,
    planVersion,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clockMinutes(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return null;
  const [hourText, minuteText] = value.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
  if (hour === 24 && minute !== 0) return null;
  return hour * 60 + minute;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateSlots(value: unknown, label: string): TimeSlot[] {
  if (!Array.isArray(value) || value.length > 16) {
    throw new LearningChannelError(
      "invalid_params",
      `${label} must be an array of at most 16 slots`,
    );
  }
  const slots: TimeSlot[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) {
      throw new LearningChannelError("invalid_params", `${label} contains an invalid slot`);
    }
    const start = clockMinutes(raw.start);
    const end = clockMinutes(raw.end);
    if (start === null || end === null || start >= end) {
      throw new LearningChannelError("invalid_params", `${label} slot times are invalid`);
    }
    slots.push({ start: raw.start as string, end: raw.end as string });
  }
  return slots;
}

interface CompareDay {
  date: string;
  budgetMinutes?: number;
  hardMaxMinutes?: number;
  slots?: TimeSlot[];
}

interface CompareCandidate {
  id: string;
  addedSlots: Array<{ date: string; start: string; end: string }>;
}

interface ParsedCompareParams {
  nowMs: number;
  horizonDays: number;
  days: CompareDay[];
  candidates: CompareCandidate[];
}

function parseCompareParams(params: unknown): ParsedCompareParams {
  if (!isRecord(params)) {
    throw new LearningChannelError("invalid_params", "params must be an object");
  }
  const nowMs =
    params.nowMs === undefined
      ? Date.now()
      : typeof params.nowMs === "number" && Number.isFinite(params.nowMs)
        ? params.nowMs
        : Number.NaN;
  if (!Number.isFinite(nowMs)) {
    throw new LearningChannelError("invalid_params", "nowMs must be a finite number");
  }
  const timezone = params.timezone ?? LEARNING_CHANNEL_TIMEZONE;
  if (timezone !== LEARNING_CHANNEL_TIMEZONE) {
    throw new LearningChannelError(
      "timezone_mismatch",
      `The learning channel uses ${LEARNING_CHANNEL_TIMEZONE}`,
    );
  }
  const horizonDays =
    params.horizonDays === undefined ? 14 : params.horizonDays;
  if (
    typeof horizonDays !== "number" ||
    !Number.isInteger(horizonDays) ||
    horizonDays < 1 ||
    horizonDays > LEARNING_CHANNEL_MAX_HORIZON_DAYS
  ) {
    throw new LearningChannelError(
      "invalid_params",
      `horizonDays must be an integer from 1 through ${LEARNING_CHANNEL_MAX_HORIZON_DAYS}`,
    );
  }
  const rawDays = params.days === undefined ? [] : params.days;
  if (!Array.isArray(rawDays) || rawDays.length > 28) {
    throw new LearningChannelError("invalid_params", "days must be an array");
  }
  const seenDates = new Set<string>();
  const days: CompareDay[] = [];
  for (const raw of rawDays) {
    if (!isRecord(raw) || typeof raw.date !== "string" || !DATE_RE.test(raw.date)) {
      throw new LearningChannelError("invalid_params", "each day needs a valid date");
    }
    if (seenDates.has(raw.date)) {
      throw new LearningChannelError("invalid_params", "duplicate day date");
    }
    seenDates.add(raw.date);
    const day: CompareDay = { date: raw.date };
    if (raw.budgetMinutes !== undefined) {
      if (
        typeof raw.budgetMinutes !== "number" ||
        !Number.isInteger(raw.budgetMinutes) ||
        raw.budgetMinutes < 0 ||
        raw.budgetMinutes > 1440
      ) {
        throw new LearningChannelError(
          "invalid_params",
          "budgetMinutes must be an integer from 0 through 1440",
        );
      }
      day.budgetMinutes = raw.budgetMinutes;
    }
    if (raw.hardMaxMinutes !== undefined) {
      if (
        typeof raw.hardMaxMinutes !== "number" ||
        !Number.isInteger(raw.hardMaxMinutes) ||
        raw.hardMaxMinutes < 0 ||
        raw.hardMaxMinutes > 1440
      ) {
        throw new LearningChannelError(
          "invalid_params",
          "hardMaxMinutes must be an integer from 0 through 1440",
        );
      }
      day.hardMaxMinutes = raw.hardMaxMinutes;
    }
    if (raw.slots !== undefined) {
      day.slots = validateSlots(raw.slots, "day slots");
    }
    days.push(day);
  }
  const rawCandidates = params.candidates === undefined ? [] : params.candidates;
  if (!Array.isArray(rawCandidates) || rawCandidates.length > 10) {
    throw new LearningChannelError(
      "invalid_params",
      "candidates must be an array of at most 10 options",
    );
  }
  const seenIds = new Set<string>();
  const candidates: CompareCandidate[] = [];
  for (const raw of rawCandidates) {
    if (
      !isRecord(raw) ||
      typeof raw.id !== "string" ||
      !raw.id.trim() ||
      raw.id.length > 100 ||
      seenIds.has(raw.id)
    ) {
      throw new LearningChannelError("invalid_params", "each candidate needs a unique id");
    }
    seenIds.add(raw.id);
    const added = raw.addedSlots === undefined ? [] : raw.addedSlots;
    if (!Array.isArray(added) || added.length > 8) {
      throw new LearningChannelError(
        "invalid_params",
        "candidate addedSlots must be an array of at most 8 slots",
      );
    }
    const addedSlots: CompareCandidate["addedSlots"] = [];
    for (const slot of added) {
      if (!isRecord(slot) || typeof slot.date !== "string" || !DATE_RE.test(slot.date)) {
        throw new LearningChannelError("invalid_params", "candidate slot date is invalid");
      }
      const start = clockMinutes(slot.start);
      const end = clockMinutes(slot.end);
      if (start === null || end === null || start >= end) {
        throw new LearningChannelError("invalid_params", "candidate slot time is invalid");
      }
      addedSlots.push({
        date: slot.date,
        start: slot.start as string,
        end: slot.end as string,
      });
    }
    candidates.push({ id: raw.id.trim(), addedSlots });
  }
  return { nowMs, horizonDays, days, candidates };
}

function readHypergraph() {
  const graphStore = stores.graphStore;
  const scoped =
    "readScopedNodes" in graphStore && typeof graphStore.readScopedNodes === "function"
      ? graphStore.readScopedNodes()
      : graphStore.readNodes().map((node) => ({
          ...node,
          canonicalKey: node.id,
          courseIds: [],
          nodeRole: "concept" as const,
          bearer: { kind: "other" as const, entity: "general" },
          regime: [],
          corePolarity: "neutral",
          kliType: "principle" as const,
          repTags: [],
          surfaceTerms: [],
        }));
  const chains: GraphChain[] = graphStore.readChains();
  const crossEdges =
    "readCrossEdges" in graphStore && typeof graphStore.readCrossEdges === "function"
      ? graphStore.readCrossEdges()
      : [];
  const tombstones =
    "readTombstones" in graphStore && typeof graphStore.readTombstones === "function"
      ? graphStore.readTombstones()
      : [];
  return { nodes: scoped as ScopedGraphNode[], chains, crossEdges, tombstones };
}

function buildCourseStates(
  nodes: ReadonlyArray<ScopedGraphNode>,
  chapters: ReadonlyArray<NaturalChapter>,
  courses: ReadonlyArray<CourseScope>,
  events: ReturnType<typeof stores.epistemicStore.readEvents>,
  tombstones: ReturnType<typeof readHypergraph>["tombstones"],
  crossEdges: ReturnType<typeof readHypergraph>["crossEdges"],
  nowMs: number,
): Record<string, Map<string, DerivedNodeState>> {
  const out: Record<string, Map<string, DerivedNodeState>> = {};
  for (const course of courses) {
    const allowedNodeIds = courseNodeIdSet(
      course.courseId,
      { nodes, chapters },
      tombstones,
    );
    const edges = courseScopedCrossEdges(crossEdges, allowedNodeIds, tombstones);
    out[course.courseId] = replay(events, tombstones, edges, nowMs, {
      courseId: course.courseId,
      allowedNodeIds,
    });
  }
  return out;
}

function summarizeSimulation(nowMs: number, simulation: ReturnType<typeof simulateHorizonFeasibility>) {
  return {
    feasible: simulation.feasible,
    horizonDays: simulation.horizonDays,
    totalAvailableMinutes: simulation.totalAvailableMinutes,
    totalScheduledMinutes: simulation.totalScheduledMinutes,
    totalRequiredMinutes: simulation.totalRequiredMinutes,
    deficitMinutes: simulation.deficitMinutes,
    dayBudgets: simulation.dayBudgets,
    milestoneForecasts: simulation.milestoneForecasts,
    forgettingRiskNodeIds: simulation.forgettingRiskNodeIds,
    nowMs,
  };
}

function mergeCandidateSlots(
  baseSlots: Readonly<Record<string, ReadonlyArray<TimeSlot>>>,
  added: ReadonlyArray<{ date: string; start: string; end: string }>,
): Record<string, TimeSlot[]> {
  const merged: Record<string, TimeSlot[]> = {};
  for (const [date, slots] of Object.entries(baseSlots)) {
    merged[date] = slots.map((slot) => ({ ...slot }));
  }
  for (const slot of added) {
    const list = merged[slot.date] ?? [];
    list.push({ start: slot.start, end: slot.end });
    merged[slot.date] = list;
  }
  return merged;
}

export interface CompareTimeCandidatesResult {
  protocol: number;
  learningDate: string;
  goalVersion: string;
  planVersion: string;
  horizonDays: number;
  baseline: ReturnType<typeof summarizeSimulation>;
  demands: Array<Record<string, unknown>>;
  candidates: Array<{
    id: string;
    addedMinutes: number;
    summary: ReturnType<typeof summarizeSimulation>;
    milestoneChanges: Array<Record<string, unknown>>;
  }>;
}

export function compareTimeCandidates(
  rawParams: unknown,
  options: { now?: () => number } = {},
): CompareTimeCandidatesResult {
  const parsed = parseCompareParams(rawParams);
  const nowMs = options.now ? options.now() : parsed.nowMs;
  const versions = channelVersions(nowMs);
  if (
    isRecord(rawParams) &&
    typeof rawParams.expectedGoalVersion === "string" &&
    rawParams.expectedGoalVersion !== versions.goalVersion
  ) {
    throw new LearningChannelError(
      "version_changed",
      "Dtudy goal version changed; re-read current goals before comparing",
    );
  }
  if (
    isRecord(rawParams) &&
    typeof rawParams.expectedPlanVersion === "string" &&
    rawParams.expectedPlanVersion !== versions.planVersion
  ) {
    throw new LearningChannelError(
      "version_changed",
      "Dtudy plan version changed; re-read current plan before comparing",
    );
  }
  const state = stores.curriculumStore.readState();
  const { nodes, chains, crossEdges, tombstones } = readHypergraph();
  const events = stores.epistemicStore.readEvents();
  const states = replayEpistemicState(events, tombstones, crossEdges, nowMs);
  const courseStates = buildCourseStates(
    nodes,
    state.chapters,
    state.courses,
    events,
    tombstones,
    crossEdges,
    nowMs,
  );
  const dayBudgetMinutes: Record<string, number> = {};
  const hardMaxMinutesByDate: Record<string, number> = {};
  const baselineSlots: Record<string, TimeSlot[]> = {};
  const hasSlotsByDate = new Set<string>();
  for (const day of parsed.days) {
    if (day.budgetMinutes !== undefined) dayBudgetMinutes[day.date] = day.budgetMinutes;
    if (day.hardMaxMinutes !== undefined) {
      hardMaxMinutesByDate[day.date] = day.hardMaxMinutes;
    }
    if (day.slots !== undefined) {
      baselineSlots[day.date] = day.slots.map((slot) => ({ ...slot }));
      hasSlotsByDate.add(day.date);
    }
  }
  const baseInput = {
    nodes,
    chains,
    states,
    courseStates,
    terms: state.terms,
    courses: state.courses,
    chapters: state.chapters,
    milestones: state.milestones,
    constraints: state.constraints,
    tombstones,
    deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
    dayBudgetMinutes,
    hardMaxMinutesByDate,
    horizonDays: parsed.horizonDays,
    nowMs,
    ...(hasSlotsByDate.size > 0 ? { slotsByDate: baselineSlots } : {}),
  };
  const baselineSim = simulateHorizonFeasibility(baseInput);
  const baseline = summarizeSimulation(nowMs, baselineSim);
  const baselineForecasts = new Map(
    baselineSim.milestoneForecasts.map((forecast) => [forecast.milestoneId, forecast]),
  );
  const demands = baselineSim.milestoneForecasts
    .filter((forecast) => forecast.riskStatus === "at_risk")
    .map((forecast) => ({
      milestoneId: forecast.milestoneId,
      courseId: forecast.courseId,
      title: forecast.title,
      dueDate: forecast.dueDate,
      targetRetention: forecast.targetRetention,
      status: forecast.status,
      riskStatus: forecast.riskStatus,
      scopeStatus: forecast.scopeStatus,
      evidenceStatus: forecast.evidenceStatus,
      deadlineStatus: forecast.deadlineStatus,
      timeAssumption: forecast.timeAssumption,
      projectedReadiness: forecast.projectedReadiness,
      riskReasons: forecast.riskReasons,
    }));
  const candidates = parsed.candidates.map((candidate) => {
    const addedSlots = mergeCandidateSlots(baselineSlots, candidate.addedSlots);
    const candidateInput = {
      ...baseInput,
      ...(Object.keys(addedSlots).length > 0 ? { slotsByDate: addedSlots } : {}),
    };
    const simulation = simulateHorizonFeasibility(candidateInput);
    const summary = summarizeSimulation(nowMs, simulation);
    const milestoneChanges = simulation.milestoneForecasts
      .map((after) => {
        const before = baselineForecasts.get(after.milestoneId);
        return {
          milestoneId: after.milestoneId,
          courseId: after.courseId,
          title: after.title,
          dueDate: after.dueDate,
          beforeStatus: before?.status ?? "unknown",
          afterStatus: after.status,
          beforeRiskStatus: before?.riskStatus ?? "unknown",
          afterRiskStatus: after.riskStatus,
          beforeProjectedReadiness: before?.projectedReadiness ?? null,
          afterProjectedReadiness: after.projectedReadiness,
          targetRetention: after.targetRetention,
        };
      })
      .filter((change) => {
        const before = baselineForecasts.get(change.milestoneId);
        const after = simulation.milestoneForecasts.find(
          (forecast) => forecast.milestoneId === change.milestoneId,
        );
        return (
          before?.status !== after?.status ||
          before?.riskStatus !== after?.riskStatus ||
          before?.projectedReadiness !== after?.projectedReadiness
        );
      });
    const addedMinutes = candidate.addedSlots.reduce((sum, slot) => {
      const start = clockMinutes(slot.start)!;
      const end = clockMinutes(slot.end)!;
      return sum + (end - start);
    }, 0);
    return {
      id: candidate.id,
      addedMinutes,
      summary,
      milestoneChanges,
    };
  });
  return {
    protocol: LEARNING_CHANNEL_PROTOCOL,
    learningDate: versions.learningDate,
    goalVersion: versions.goalVersion,
    planVersion: versions.planVersion,
    horizonDays: parsed.horizonDays,
    baseline,
    demands,
    candidates,
  };
}

export function handleLearningChannelRequest(
  op: string,
  params: unknown,
  options: { now?: () => number } = {},
): unknown {
  if (op === "hello") {
    const nowMs = options.now ? options.now() : Date.now();
    return channelVersions(nowMs);
  }
  if (op === "compare") {
    return compareTimeCandidates(params, options);
  }
  throw new LearningChannelError("unsupported_operation", `Unsupported operation: ${op}`);
}
