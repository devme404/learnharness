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
  type BudgetAssumption,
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
export const LEARNING_CHANNEL_MAX_CANDIDATES = 128;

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

function graphInputDigest(): string {
  const graphStore = stores.graphStore as typeof stores.graphStore & {
    readScopedNodes?: () => unknown;
    readChains?: () => unknown;
    readCrossEdges?: () => unknown;
    readTombstones?: () => unknown;
  };
  try {
    return digest({
      nodes:
        typeof graphStore.readScopedNodes === "function"
          ? graphStore.readScopedNodes()
          : graphStore.readNodes(),
      chains:
        typeof graphStore.readChains === "function" ? graphStore.readChains() : [],
      crossEdges:
        typeof graphStore.readCrossEdges === "function"
          ? graphStore.readCrossEdges()
          : [],
      tombstones:
        typeof graphStore.readTombstones === "function"
          ? graphStore.readTombstones()
          : [],
    });
  } catch {
    return "graph_unavailable";
  }
}

export function channelVersions(nowMs: number = Date.now()): ChannelVersions {
  const state = stores.curriculumStore.readState();
  const snapshot = stores.curriculumStore.readCourses();
  const goalVersion = digest({
    courses: state.courses.map((course) => ({
      courseId: course.courseId,
      title: course.title,
      goal: course.goal,
      lifecycle: course.lifecycle,
      currentChapterId: course.currentChapterId,
      canvasCourseId: course.canvasCourseId,
      targetRetentionBand: course.targetRetentionBand,
      dailyWeight: course.dailyWeight,
    })),
    milestones: state.milestones,
    chapters: state.chapters,
  });
  let events: unknown = null;
  try {
    events = stores.epistemicStore.readEvents();
  } catch {
    events = "events_unavailable";
  }
  const planVersion = digest({
    goalVersion,
    events,
    graph: graphInputDigest(),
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

function parseSlotCourseId(
  raw: Record<string, unknown>,
  label: string,
): string | undefined {
  if (raw.courseId === undefined) return undefined;
  if (typeof raw.courseId !== "string" || !raw.courseId.trim()) {
    throw new LearningChannelError(
      "invalid_params",
      `${label} courseId must be a non-empty Dtudy course id`,
    );
  }
  return raw.courseId.trim();
}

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
    const courseId = parseSlotCourseId(raw, label);
    slots.push({
      start: raw.start as string,
      end: raw.end as string,
      ...(courseId !== undefined ? { courseId } : {}),
    });
  }
  return slots;
}

interface CompareDay {
  date: string;
  budgetMinutes?: number;
  budgetAssumption?: Exclude<BudgetAssumption, "scenario_override">;
  hardMaxMinutes?: number;
  slots?: TimeSlot[];
}

interface DatedSlot {
  date: string;
  start: string;
  end: string;
  courseId?: string;
}

interface CompareCandidate {
  id: string;
  addedSlots: DatedSlot[];
  removedSlots: DatedSlot[];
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
    if (raw.budgetAssumption !== undefined) {
      if (
        raw.budgetAssumption !== "manual_today" &&
        raw.budgetAssumption !== "adopted" &&
        raw.budgetAssumption !== "term_default" &&
        raw.budgetAssumption !== "fallback_default"
      ) {
        throw new LearningChannelError(
          "invalid_params",
          "budgetAssumption must be a known baseline budget source",
        );
      }
      day.budgetAssumption = raw.budgetAssumption;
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
  if (!Array.isArray(rawCandidates) || rawCandidates.length > LEARNING_CHANNEL_MAX_CANDIDATES) {
    throw new LearningChannelError(
      "invalid_params",
      `candidates must be an array of at most ${LEARNING_CHANNEL_MAX_CANDIDATES} options`,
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
    const parseCandidateSlots = (
      value: unknown,
      label: string,
    ): CompareCandidate["addedSlots"] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.length > 8) {
        throw new LearningChannelError(
          "invalid_params",
          `candidate ${label} must be an array of at most 8 slots`,
        );
      }
      const parsedSlots: CompareCandidate["addedSlots"] = [];
      for (const slot of value) {
        if (!isRecord(slot) || typeof slot.date !== "string" || !DATE_RE.test(slot.date)) {
          throw new LearningChannelError("invalid_params", "candidate slot date is invalid");
        }
        const start = clockMinutes(slot.start);
        const end = clockMinutes(slot.end);
        if (start === null || end === null || start >= end) {
          throw new LearningChannelError("invalid_params", "candidate slot time is invalid");
        }
        const courseId = parseSlotCourseId(slot, label);
        parsedSlots.push({
          date: slot.date,
          start: slot.start as string,
          end: slot.end as string,
          ...(courseId !== undefined ? { courseId } : {}),
        });
      }
      return parsedSlots;
    };
    candidates.push({
      id: raw.id.trim(),
      addedSlots: parseCandidateSlots(raw.addedSlots, "addedSlots"),
      removedSlots: parseCandidateSlots(raw.removedSlots, "removedSlots"),
    });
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
  added: ReadonlyArray<DatedSlot>,
  removed: ReadonlyArray<DatedSlot> = [],
): Record<string, TimeSlot[]> {
  const merged: Record<string, TimeSlot[]> = {};
  for (const [date, slots] of Object.entries(baseSlots)) {
    merged[date] = slots.map((slot) => ({ ...slot }));
  }
  for (const slot of removed) {
    // Deletion matches the exact time range and course label (general vs
    // course-specific) so one label can never remove another label's slot.
    merged[slot.date] = (merged[slot.date] ?? []).filter(
      (existing) =>
        !(
          existing.start === slot.start &&
          existing.end === slot.end &&
          (existing.courseId ?? undefined) === (slot.courseId ?? undefined)
        ),
    );
  }
  for (const slot of added) {
    const list = merged[slot.date] ?? [];
    list.push({
      start: slot.start,
      end: slot.end,
      ...(slot.courseId !== undefined ? { courseId: slot.courseId } : {}),
    });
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
    removedMinutes: number;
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
  const dayBudgetAssumptions: Record<string, BudgetAssumption> = {};
  const hardMaxMinutesByDate: Record<string, number> = {};
  const baselineSlots: Record<string, TimeSlot[]> = {};
  const hasSlotsByDate = new Set<string>();
  for (const day of parsed.days) {
    if (day.budgetMinutes !== undefined) dayBudgetMinutes[day.date] = day.budgetMinutes;
    if (day.budgetAssumption !== undefined) {
      dayBudgetAssumptions[day.date] = day.budgetAssumption;
    }
    if (day.hardMaxMinutes !== undefined) {
      hardMaxMinutesByDate[day.date] = day.hardMaxMinutes;
    }
    if (day.slots !== undefined) {
      baselineSlots[day.date] = day.slots.map((slot) => ({ ...slot }));
      hasSlotsByDate.add(day.date);
    }
  }
  const explicitToday = readExplicitBudget(nowMs);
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
    ...(Object.keys(dayBudgetAssumptions).length > 0 ? { dayBudgetAssumptions } : {}),
    ...(explicitToday !== undefined ? { todayManualMinutes: explicitToday } : {}),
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
    const addedSlots = mergeCandidateSlots(
      baselineSlots,
      candidate.addedSlots,
      candidate.removedSlots,
    );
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
    const durationOf = (slot: { start: string; end: string }) =>
      clockMinutes(slot.end)! - clockMinutes(slot.start)!;
    const addedMinutes = candidate.addedSlots.reduce(
      (sum, slot) => sum + durationOf(slot),
      0,
    );
    const removedMinutes = candidate.removedSlots.reduce(
      (sum, slot) => sum + durationOf(slot),
      0,
    );
    return {
      id: candidate.id,
      addedMinutes,
      removedMinutes,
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

interface ScenarioDayAdjustment {
  date: string;
  deltaMinutes: number;
}

interface ScenarioChange {
  budgetAdjustments?: ScenarioDayAdjustment[];
  addSlots?: DatedSlot[];
  removeSlots?: DatedSlot[];
  blackoutDates?: string[];
  coursePriority?: Array<{ courseId: string; dailyWeight: number }>;
  reduceScope?: { excludeMilestoneIds?: string[]; excludeChapterIds?: string[] };
}

interface ParsedScenario {
  id: string;
  changes: ScenarioChange;
}

interface ParsedScenarioParams {
  nowMs: number;
  horizonDays: number;
  days: CompareDay[];
  scenarios: ParsedScenario[];
}

function parseScenarioSlots(value: unknown, label: string): DatedSlot[] {
  if (!Array.isArray(value) || value.length > 8) {
    throw new LearningChannelError("invalid_params", `${label} must be an array of at most 8 slots`);
  }
  const out: DatedSlot[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.date !== "string" || !DATE_RE.test(raw.date)) {
      throw new LearningChannelError("invalid_params", `${label} slot date is invalid`);
    }
    const start = clockMinutes(raw.start);
    const end = clockMinutes(raw.end);
    if (start === null || end === null || start >= end) {
      throw new LearningChannelError("invalid_params", `${label} slot time is invalid`);
    }
    const courseId = parseSlotCourseId(raw, label);
    out.push({
      date: raw.date,
      start: raw.start as string,
      end: raw.end as string,
      ...(courseId !== undefined ? { courseId } : {}),
    });
  }
  return out;
}

function parseScenarioChange(raw: unknown): ScenarioChange {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    throw new LearningChannelError("invalid_params", "scenario changes must be an object");
  }
  const allowed = new Set([
    "budgetAdjustments",
    "addSlots",
    "removeSlots",
    "blackoutDates",
    "coursePriority",
    "reduceScope",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new LearningChannelError("invalid_params", `Unknown scenario change: ${key}`);
    }
  }
  const changes: ScenarioChange = {};
  if (raw.budgetAdjustments !== undefined) {
    if (!Array.isArray(raw.budgetAdjustments) || raw.budgetAdjustments.length > 28) {
      throw new LearningChannelError("invalid_params", "budgetAdjustments must be an array");
    }
    const seen = new Set<string>();
    changes.budgetAdjustments = [];
    for (const item of raw.budgetAdjustments) {
      if (
        !isRecord(item) ||
        typeof item.date !== "string" ||
        !DATE_RE.test(item.date) ||
        typeof item.deltaMinutes !== "number" ||
        !Number.isInteger(item.deltaMinutes) ||
        item.deltaMinutes < -1440 ||
        item.deltaMinutes > 1440 ||
        seen.has(item.date)
      ) {
        throw new LearningChannelError("invalid_params", "budgetAdjustments entry is invalid");
      }
      seen.add(item.date);
      changes.budgetAdjustments.push({ date: item.date, deltaMinutes: item.deltaMinutes });
    }
  }
  if (raw.addSlots !== undefined) {
    changes.addSlots = parseScenarioSlots(raw.addSlots, "addSlots");
  }
  if (raw.removeSlots !== undefined) {
    changes.removeSlots = parseScenarioSlots(raw.removeSlots, "removeSlots");
  }
  if (raw.blackoutDates !== undefined) {
    if (!Array.isArray(raw.blackoutDates) || raw.blackoutDates.length > 28) {
      throw new LearningChannelError("invalid_params", "blackoutDates must be an array");
    }
    const dates: string[] = [];
    for (const date of raw.blackoutDates) {
      if (typeof date !== "string" || !DATE_RE.test(date) || dates.includes(date)) {
        throw new LearningChannelError("invalid_params", "blackoutDates contains an invalid date");
      }
      dates.push(date);
    }
    changes.blackoutDates = dates;
  }
  if (raw.coursePriority !== undefined) {
    if (!Array.isArray(raw.coursePriority) || raw.coursePriority.length > 20) {
      throw new LearningChannelError("invalid_params", "coursePriority must be an array");
    }
    const seen = new Set<string>();
    changes.coursePriority = [];
    for (const item of raw.coursePriority) {
      if (
        !isRecord(item) ||
        typeof item.courseId !== "string" ||
        !item.courseId.trim() ||
        seen.has(item.courseId) ||
        typeof item.dailyWeight !== "number" ||
        !Number.isFinite(item.dailyWeight) ||
        item.dailyWeight < 0 ||
        item.dailyWeight > 10
      ) {
        throw new LearningChannelError("invalid_params", "coursePriority entry is invalid");
      }
      seen.add(item.courseId);
      changes.coursePriority.push({
        courseId: item.courseId,
        dailyWeight: item.dailyWeight,
      });
    }
  }
  if (raw.reduceScope !== undefined) {
    if (!isRecord(raw.reduceScope)) {
      throw new LearningChannelError("invalid_params", "reduceScope must be an object");
    }
    for (const key of Object.keys(raw.reduceScope)) {
      if (key !== "excludeMilestoneIds" && key !== "excludeChapterIds") {
        throw new LearningChannelError("invalid_params", `Unknown reduceScope field: ${key}`);
      }
    }
    const reduceScope: NonNullable<ScenarioChange["reduceScope"]> = {};
    for (const key of ["excludeMilestoneIds", "excludeChapterIds"] as const) {
      const value = raw.reduceScope[key];
      if (value === undefined) continue;
      if (
        !Array.isArray(value) ||
        value.length > 50 ||
        value.some((item) => typeof item !== "string" || !item.trim())
      ) {
        throw new LearningChannelError("invalid_params", `${key} must be an array of ids`);
      }
      reduceScope[key] = [...new Set(value as string[])];
    }
    changes.reduceScope = reduceScope;
  }
  return changes;
}

function parseScenarioParams(params: unknown): ParsedScenarioParams {
  if (!isRecord(params)) {
    throw new LearningChannelError("invalid_params", "params must be an object");
  }
  const base = parseCompareParams({ ...params, candidates: [] });
  const rawScenarios = params.scenarios;
  if (!Array.isArray(rawScenarios) || rawScenarios.length > 8) {
    throw new LearningChannelError("invalid_params", "scenarios must be an array of at most 8 options");
  }
  const seen = new Set<string>();
  const scenarios: ParsedScenario[] = [];
  for (const raw of rawScenarios) {
    if (
      !isRecord(raw) ||
      typeof raw.id !== "string" ||
      !raw.id.trim() ||
      raw.id.length > 100 ||
      seen.has(raw.id)
    ) {
      throw new LearningChannelError("invalid_params", "each scenario needs a unique id");
    }
    seen.add(raw.id);
    scenarios.push({ id: raw.id.trim(), changes: parseScenarioChange(raw.changes) });
  }
  return {
    nowMs: base.nowMs,
    horizonDays: base.horizonDays,
    days: base.days,
    scenarios,
  };
}

export interface LearningScenarioResult {
  protocol: number;
  learningDate: string;
  goalVersion: string;
  planVersion: string;
  horizonDays: number;
  baseline: ReturnType<typeof summarizeSimulation>;
  scenarios: Array<{
    id: string;
    changes: ScenarioChange;
    summary: ReturnType<typeof summarizeSimulation>;
    milestoneImpacts: Array<Record<string, unknown>>;
  }>;
}

export function simulateLearningScenarios(
  rawParams: unknown,
  options: { now?: () => number } = {},
): LearningScenarioResult {
  const parsed = parseScenarioParams(rawParams);
  const nowMs = options.now ? options.now() : parsed.nowMs;
  const versions = channelVersions(nowMs);
  if (
    isRecord(rawParams) &&
    typeof rawParams.expectedGoalVersion === "string" &&
    rawParams.expectedGoalVersion !== versions.goalVersion
  ) {
    throw new LearningChannelError(
      "version_changed",
      "Dtudy goal version changed; re-read current goals before simulating",
    );
  }
  if (
    isRecord(rawParams) &&
    typeof rawParams.expectedPlanVersion === "string" &&
    rawParams.expectedPlanVersion !== versions.planVersion
  ) {
    throw new LearningChannelError(
      "version_changed",
      "Dtudy plan version changed; re-read current plan before simulating",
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
  const baseBudget: Record<string, number> = {};
  const baseBudgetAssumptions: Record<string, BudgetAssumption> = {};
  const baseHard: Record<string, number> = {};
  const baseSlots: Record<string, TimeSlot[]> = {};
  const baseHasSlots = new Set<string>();
  for (const day of parsed.days) {
    if (day.budgetMinutes !== undefined) baseBudget[day.date] = day.budgetMinutes;
    if (day.budgetAssumption !== undefined) {
      baseBudgetAssumptions[day.date] = day.budgetAssumption;
    }
    if (day.hardMaxMinutes !== undefined) baseHard[day.date] = day.hardMaxMinutes;
    if (day.slots !== undefined) {
      baseSlots[day.date] = day.slots.map((slot) => ({ ...slot }));
      baseHasSlots.add(day.date);
    }
  }
  const explicitToday = readExplicitBudget(nowMs);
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
    dayBudgetMinutes: baseBudget,
    ...(Object.keys(baseBudgetAssumptions).length > 0
      ? { dayBudgetAssumptions: baseBudgetAssumptions }
      : {}),
    ...(explicitToday !== undefined ? { todayManualMinutes: explicitToday } : {}),
    hardMaxMinutesByDate: baseHard,
    horizonDays: parsed.horizonDays,
    nowMs,
    ...(baseHasSlots.size > 0 ? { slotsByDate: baseSlots } : {}),
  };
  const baselineSim = simulateHorizonFeasibility(baseInput);
  const baseline = summarizeSimulation(nowMs, baselineSim);
  const baselineByMilestone = new Map(
    baselineSim.milestoneForecasts.map((forecast) => [forecast.milestoneId, forecast]),
  );
  const baselineDayByDate = new Map(
    baselineSim.dayBudgets.map((day) => [day.date, day]),
  );
  const scenarios = parsed.scenarios.map((scenario) => {
    const changes = scenario.changes;
    const budget: Record<string, number> = { ...baseBudget };
    const budgetAssumptions: Record<string, BudgetAssumption> = {
      ...baseBudgetAssumptions,
    };
    const blackoutSet = new Set(changes.blackoutDates ?? []);
    for (const adjustment of changes.budgetAdjustments ?? []) {
      if (adjustment.deltaMinutes === 0) continue;
      if (blackoutSet.has(adjustment.date)) continue;
      const baselineDay = baselineDayByDate.get(adjustment.date);
      const baselineRaw =
        baselineDay?.rawBudgetMinutes ?? baselineDay?.budgetMinutes;
      // Blackout days and protected zero budgets (including manual today 0)
      // cannot be raised by a scenario budget override.
      if (baselineDay && baselineRaw === 0) continue;
      const current = baselineRaw ?? budget[adjustment.date] ?? 0;
      budget[adjustment.date] = Math.max(
        0,
        Math.min(1440, Math.round(current + adjustment.deltaMinutes)),
      );
      budgetAssumptions[adjustment.date] = "scenario_override";
    }
    const slots: Record<string, TimeSlot[]> = {};
    for (const [date, list] of Object.entries(baseSlots)) {
      slots[date] = list.map((slot) => ({ ...slot }));
    }
    const hasSlots = new Set(baseHasSlots);
    for (const remove of changes.removeSlots ?? []) {
      slots[remove.date] = (slots[remove.date] ?? []).filter(
        (slot) =>
          !(
            slot.start === remove.start &&
            slot.end === remove.end &&
            (slot.courseId ?? undefined) === (remove.courseId ?? undefined)
          ),
      );
      hasSlots.add(remove.date);
    }
    for (const add of changes.addSlots ?? []) {
      const list = slots[add.date] ?? [];
      list.push({
        start: add.start,
        end: add.end,
        ...(add.courseId !== undefined ? { courseId: add.courseId } : {}),
      });
      slots[add.date] = list;
      hasSlots.add(add.date);
    }
    const constraints = [...state.constraints];
    const blackouts = changes.blackoutDates ?? [];
    for (const date of blackouts) {
      constraints.push({
        id: `scenario_blackout_${date}`,
        kind: "blackout_dates",
        startDate: date,
        endDate: date,
        active: true,
        createdAt: new Date(nowMs).toISOString(),
      });
    }
    const courseWeights = new Map(
      (changes.coursePriority ?? []).map((item) => [item.courseId, item.dailyWeight]),
    );
    const courses = state.courses.map((course) =>
      courseWeights.has(course.courseId)
        ? { ...course, dailyWeight: courseWeights.get(course.courseId) }
        : course,
    );
    const excludeMilestones = new Set(changes.reduceScope?.excludeMilestoneIds ?? []);
    const excludeChapters = new Set(changes.reduceScope?.excludeChapterIds ?? []);
    const milestones = state.milestones.filter(
      (milestone) => !excludeMilestones.has(milestone.milestoneId),
    );
    const chapters = state.chapters.map((chapter) =>
      excludeChapters.has(chapter.chapterId)
        ? { ...chapter, materializationStatus: "skipped" as const }
        : chapter,
    );
    const scenarioInput = {
      ...baseInput,
      courses,
      chapters,
      milestones,
      constraints,
      dayBudgetMinutes: budget,
      ...(Object.keys(budgetAssumptions).length > 0
        ? { dayBudgetAssumptions: budgetAssumptions }
        : {}),
      ...(hasSlots.size > 0 ? { slotsByDate: slots } : {}),
    };
    const simulation = simulateHorizonFeasibility(scenarioInput);
    const summary = summarizeSimulation(nowMs, simulation);
    const milestoneImpacts = simulation.milestoneForecasts
      .map((after) => {
        const before = baselineByMilestone.get(after.milestoneId);
        return {
          milestoneId: after.milestoneId,
          courseId: after.courseId,
          title: after.title,
          dueDate: after.dueDate,
          beforeStatus: before?.status ?? null,
          afterStatus: after.status,
          beforeRiskStatus: before?.riskStatus ?? null,
          afterRiskStatus: after.riskStatus,
          targetRetention: after.targetRetention,
          riskReasons: after.riskReasons,
          evidenceStatus: after.evidenceStatus,
          scopeStatus: after.scopeStatus,
          timeAssumption: after.timeAssumption,
          deferredNodeCount: after.deferredNodeCount,
          changed:
            before?.status !== after.status ||
            before?.riskStatus !== after.riskStatus ||
            before?.projectedReadiness !== after.projectedReadiness,
        };
      })
      .filter((impact) => impact.changed);
    return { id: scenario.id, changes, summary, milestoneImpacts };
  });
  return {
    protocol: LEARNING_CHANNEL_PROTOCOL,
    learningDate: versions.learningDate,
    goalVersion: versions.goalVersion,
    planVersion: versions.planVersion,
    horizonDays: parsed.horizonDays,
    baseline,
    scenarios,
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
  if (op === "scenarios") {
    return simulateLearningScenarios(params, options);
  }
  throw new LearningChannelError("unsupported_operation", `Unsupported operation: ${op}`);
}
