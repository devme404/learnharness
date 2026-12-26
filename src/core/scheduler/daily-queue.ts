/**
 * Unified MPC Daily Queue Solver (Cognitive Harness 2.0, §3.3).
 *
 * Ranks candidate learning actions using the single scheduling currency:
 *   Priority(a) = E[ΔMilestoneReadiness(a)] / E[Minutes(a)]
 *
 * Enforces:
 *  - Prerequisite decay warmup: inserts a 5-minute `warmup_review` immediately
 *    before a `new_encode` item when any prerequisite has R < 0.75.
 *  - Chapter progression: gates new teaching to the earliest uncovered chapter
 *    by order per course, with grounded external coverage counting as covered.
 *  - Continuous course blocks: keeps warmups, encoding, probes, practice and
 *    reviews for one course together (manual mixed practice is separate).
 *  - Chapter-level external probes: groups eligible l2_probe nodes per
 *    course/chapter into one integrated diagnostic, ordered by chapter and
 *    capped at 20% of available minutes in aggregate.
 *  - Lifecycle & policy filtering: excludes `archived`/`paused`/`planned` courses,
 *    `shadow_retired`/`dormant` nodes, and triage-deferred nodes.
 *  - Energy-level modulation: suppresses high-cost encoding/synthesis when energy is low.
 */

import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
} from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import type { GraphChain, GraphNode } from "../contracts/graph.ts";
import type { ScopedGraphNode, TombstoneEntry } from "../contracts/hypergraph.ts";
import { isCourseSchedulable } from "../curriculum/model.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import { learningDateIso } from "../learning-date.ts";
import {
	DEFAULT_DAILY_BUDGET_MINUTES,
	resolveDayBudget,
	type BudgetAssumption,
	type DayBudgetResolution,
} from "./budget.ts";
import {
	buildDeferredNodeIndex,
	isNodeDeferredAnywhere,
	isNodeDeferredInCourse,
} from "./deferrals.ts";
import {
	computeOuterFringe,
	DEFAULT_WARMUP_RETENTION_THRESHOLD,
	estimateStateRetrievability,
	isStateGrounded,
	lookupNodeState,
	type NodeStateLookup,
} from "./outer-fringe.ts";
import { isDeadlineRisk, microRepairCapMinutes } from "./micro-repair.ts";

const MS_PER_DAY = 86_400_000;
export const WARMUP_REVIEW_MINUTES = 5;
export const L2_PROBE_MINUTES = 6;
export const L2_PROBE_CAP_RATIO = 0.2;
export const L2_PROBE_ITEM_PREFIX = "q:l2_probe:";

export function isAutoProbeActivityItemId(itemId: string): boolean {
	return itemId.startsWith(L2_PROBE_ITEM_PREFIX);
}

export function l2ProbeCapMinutes(availableMinutes: number): number {
	if (!Number.isFinite(availableMinutes) || availableMinutes <= 0) return 0;
	return Math.max(0, Math.floor(availableMinutes * L2_PROBE_CAP_RATIO + 1e-9));
}
export { DEFAULT_DAILY_BUDGET_MINUTES } from "./budget.ts";

export type EnergyLevel = "low" | "normal" | "high" | number;

export interface TimeSlot {
	start: string;
	end: string;
	/** Optional Dtudy course restriction. Omitted means a general slot. */
	courseId?: string;
}

export interface EffectiveSlotWindow {
	start: number;
	end: number;
	/** Omitted means a general window usable by any course. */
	courseId?: string;
}

export interface UnplacedQueueItem {
	itemId: string;
	title: string;
	actionKind: QueueActionKind;
	estimatedMinutes: number;
	reason: string;
}

export type QueueActionKind =
	| "warmup_review"
	| "new_encode"
	| "review_recall"
	| "practice_interleave"
	| "l2_probe"
	| "micro_repair"
	| "closed_book_drill";

export type QueuePhase = "warmup" | "encode" | "interleave_practice";

export interface QueueItem {
	itemId: string;
	nodeId: string;
	title: string;
	courseId?: string;
	chapterId?: string;
	actionKind: QueueActionKind;
	phase: QueuePhase;
	estimatedMinutes: number;
	expectedReadinessGain: number;
	priorityScore: number;
	retrievability: number;
	isWarmupForNodeId?: string;
	milestoneIds: string[];
	reasons: string[];
	deferredByEnergy?: boolean;
	/** All concepts in a grouped chapter external probe (includes single-node groups). */
	probeTargets?: Array<{ id: string; name: string; statement: string }>;
	/** Confirmed slot placement when segmented scheduling is active. */
	slot?: { start: string; end: string };
	/** Opaque ref attached by the server queue response for exact starts. */
	activityRef?: string;
}

export type SchedulableNode = Pick<GraphNode, "id" | "name"> &
	Partial<Pick<ScopedGraphNode, "courseIds" | "kliType" | "nodeRole" | "statement">>;

export interface DailyQueueInput {
	nodes: ReadonlyArray<SchedulableNode>;
	chains: ReadonlyArray<Pick<GraphChain, "id" | "premises" | "conclusion">>;
	states?: NodeStateLookup;
	/** Course-scoped state maps (courseId -> nodeId map), keeping shared-node
	 *  evidence isolated by course. A present empty map means "no events". */
	courseStates?: Readonly<Record<string, NodeStateLookup>>;
	courses?: ReadonlyArray<CourseScope>;
	chapters?: ReadonlyArray<NaturalChapter>;
	milestones?: ReadonlyArray<Milestone>;
	constraints?: ReadonlyArray<ScheduleConstraint>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	deferredNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	/** Today's distinct completed automatic probe item ids (already tested). */
	completedProbeItemIds?: ReadonlyArray<string>;
	/** Today's distinct in-progress automatic probe item ids (resumable). */
	activeProbeItemIds?: ReadonlyArray<string>;
	/** Already-completed queue item ids for today; never proposed again today. */
	excludedItemIds?: ReadonlyArray<string>;
	/** Same-day completed node ids, scoped per course. */
	excludedNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	/** Minutes already completed today; consumes the total authorized budget. */
	usedMinutes?: number;
	/** Optional explicit extension request: extra independent work beyond normal candidates. */
	extraPlan?: {
		minutes: number;
		courseId?: string;
		preference: "auto" | "new" | "repair" | "exam" | "mixed";
	};
	/** Verified gaps in externally covered material, targeted for teaching rather than probes. */
	teachingGapNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	/** Completed-probe target nodes (course-scoped), already filtered for active
	 *  and already-taught same-day blockers. Verified external gaps may bypass
	 *  scoped node exclusion inside targeted teaching; still-ungrounded targets
	 *  may be released as ordinary new_encode. Never an excluded item id. */
	completedProbeGapNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	/** Total authorized minutes for the day, including any explicit extension. */
	budgetMinutes?: number;
	/** Pre-resolved budget for this business date (avoids reapplying constraints). */
	dayBudget?: DayBudgetResolution;
	/** Confirmed study slots for this business date (segmented scheduling). */
	slots?: ReadonlyArray<TimeSlot>;
	/** Hard ceiling from confirmed availability windows or authorization bounds. */
	hardMaxMinutes?: number;
	energyLevel?: EnergyLevel;
	nowMs?: number;
	warmupRetentionThreshold?: number;
	/** Override automatic deadline-risk detection (tests/callers with forecasts). */
	deadlineRisk?: boolean;
}

export interface NextChapter {
	courseId: string;
	chapterId: string;
	order: number;
	title: string;
}

export interface DailyQueueResult {
	items: QueueItem[];
	totalMinutes: number;
	/** Effective available budget: raw budget capped by hard ceilings and slots. */
	budgetMinutes: number;
	/** Raw budget before slot or authorization/availability ceilings. */
	rawBudgetMinutes: number;
	remainingMinutes: number;
	energyLevel: number;
	blockedByConstraints: string[];
	budgetAssumption: BudgetAssumption;
	slotMinutes: number;
	unplacedItems: UnplacedQueueItem[];
	outerFringeCount: number;
	skippedNodeIds: string[];
	/** Whether this day used the stricter deadline-risk repair cap. */
	deadlineRisk: boolean;
	/** Maximum auto micro_repair minutes allowed for this day. */
	microRepairCapMinutes: number;
	/** Auto micro_repair minutes actually selected for this day. */
	microRepairMinutes: number;
	/** Unassigned time for cross-course reviews, excluding course-owned slots. */
	generalMinutesLeft: number;
	/** Outline-only next confirmed chapter per active schedulable course. */
	nextChapters?: NextChapter[];
}

interface CandidateBundle {
	primary: QueueItem;
	warmups: QueueItem[];
	totalMinutes: number;
	totalGain: number;
	bundleScore: number;
	courseKey: string;
	/** Due/relearning obligation protected from optional probes/new work. */
	obligation: boolean;
	highConfidenceRepair?: boolean;
	chapterOrder?: number;
	chapterId?: string;
	nodeOrderInChapter?: number;
}

export type EnergyPreset = "low" | "normal" | "high";

export function normalizeEnergyLevel(energy: EnergyLevel | undefined): number {
	if (typeof energy === "number" && Number.isFinite(energy)) {
		return Math.min(1, Math.max(0, energy));
	}
	if (energy === "low") return 0.25;
	if (energy === "high") return 1.0;
	return 0.7;
}

export function energyLevelPreset(energy: EnergyLevel | undefined): EnergyPreset {
	if (energy === "low" || energy === "normal" || energy === "high") return energy;
	const value = normalizeEnergyLevel(energy);
	if (value < 0.45) return "low";
	if (value >= 0.85) return "high";
	return "normal";
}

function isConstraintActiveOnDate(constraint: ScheduleConstraint, dateIso: string): boolean {
	if (!constraint.active) return false;
	if (constraint.startDate && dateIso < constraint.startDate.slice(0, 10)) return false;
	if (constraint.endDate && dateIso > constraint.endDate.slice(0, 10)) return false;
	return true;
}

function parseClockMinutes(value: string): number | null {
	const match = /^(\d{2}):(\d{2})$/.exec(value);
	if (!match) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
	if (hour === 24 && minute !== 0) return null;
	return hour * 60 + minute;
}

function formatClockMinutes(total: number): string {
	const clamped = Math.max(0, Math.min(1440, Math.round(total)));
	return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
}

interface SlotWindow {
	start: number;
	end: number;
}

function mergeSlotWindows(windows: ReadonlyArray<SlotWindow>): SlotWindow[] {
	const parsed = windows
		.filter((window) => window.start < window.end)
		.map((window) => ({ ...window }))
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: SlotWindow[] = [];
	for (const window of parsed) {
		const last = merged[merged.length - 1];
		if (last && window.start <= last.end) {
			last.end = Math.max(last.end, window.end);
		} else {
			merged.push(window);
		}
	}
	return merged;
}

function subtractSlotWindows(
	source: ReadonlyArray<SlotWindow>,
	blocked: ReadonlyArray<SlotWindow>,
): SlotWindow[] {
	const mergedBlocked = mergeSlotWindows(blocked);
	const result: SlotWindow[] = [];
	for (const window of source) {
		let segments: SlotWindow[] = [{ ...window }];
		for (const block of mergedBlocked) {
			const next: SlotWindow[] = [];
			for (const segment of segments) {
				if (block.end <= segment.start || block.start >= segment.end) {
					next.push(segment);
					continue;
				}
				if (block.start > segment.start) {
					next.push({ start: segment.start, end: block.start });
				}
				if (block.end < segment.end) {
					next.push({ start: block.end, end: segment.end });
				}
			}
			segments = next;
		}
		result.push(...segments.filter((segment) => segment.start < segment.end));
	}
	return result;
}

function readSlotCourseId(slot: TimeSlot): string | null | undefined {
	const raw: unknown = (slot as { courseId?: unknown }).courseId;
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves confirmed slots into disjoint effective windows:
 *  - same-course windows merge by union;
 *  - a course-specific window overrides a general window in its overlap;
 *  - overlaps between different course-specific windows are excluded;
 *  - invalid or unknown course designations reserve their windows as
 *    conflicts, shielding those overlaps from general and other courses.
 *
 * Invalid course designations and unknown course IDs are never downgraded to
 * general windows or silently dropped when they overlap usable slots. Omitted
 * knownCourseIds keeps valid course labels without catalog filtering.
 */
export function resolveEffectiveSlotWindows(
	slots: ReadonlyArray<TimeSlot>,
	knownCourseIds?: ReadonlySet<string>,
): EffectiveSlotWindow[] {
	const general: SlotWindow[] = [];
	const blocked: SlotWindow[] = [];
	const byCourse = new Map<string, SlotWindow[]>();
	for (const slot of slots) {
		const start = parseClockMinutes(slot.start);
		const end = parseClockMinutes(slot.end);
		if (start === null || end === null || start >= end) continue;
		const courseId = readSlotCourseId(slot);
		if (courseId === null) {
			blocked.push({ start, end });
			continue;
		}
		if (courseId !== undefined) {
			if (knownCourseIds && !knownCourseIds.has(courseId)) {
				blocked.push({ start, end });
				continue;
			}
			const list = byCourse.get(courseId) ?? [];
			list.push({ start, end });
			byCourse.set(courseId, list);
		} else {
			general.push({ start, end });
		}
	}
	const mergedGeneral = mergeSlotWindows(general);
	const blockedWindows = mergeSlotWindows(blocked);
	const specificByCourse: Array<[string, SlotWindow[]]> = [...byCourse.entries()].map(
		([courseId, windows]) => [courseId, mergeSlotWindows(windows)],
	);
	const allSpecific = mergeSlotWindows(specificByCourse.flatMap(([, windows]) => windows));
	const effective: EffectiveSlotWindow[] = [];
	for (const window of subtractSlotWindows(
		mergedGeneral,
		mergeSlotWindows([...allSpecific, ...blockedWindows]),
	)) {
		effective.push({ ...window });
	}
	for (const [courseId, windows] of specificByCourse) {
		const others = mergeSlotWindows([
			...specificByCourse
				.filter(([otherCourseId]) => otherCourseId !== courseId)
				.flatMap(([, otherWindows]) => otherWindows),
			...blockedWindows,
		]);
		for (const window of subtractSlotWindows(windows, others)) {
			effective.push({ ...window, courseId });
		}
	}
	return effective.sort(
		(a, b) =>
			a.start - b.start ||
			a.end - b.end ||
			(a.courseId ?? "").localeCompare(b.courseId ?? ""),
	);
}

export function effectiveSlotMinutes(
	slots: ReadonlyArray<TimeSlot>,
	knownCourseIds?: ReadonlySet<string>,
): number {
	return resolveEffectiveSlotWindows(slots, knownCourseIds).reduce(
		(sum, window) => sum + window.end - window.start,
		0,
	);
}

function buildMilestoneLinkage(
	milestones: ReadonlyArray<Milestone>,
	chapters: ReadonlyArray<NaturalChapter>,
	chains: ReadonlyArray<Pick<GraphChain, "premises" | "conclusion">>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): {
	directMilestonesByNode: Map<string, Milestone[]>;
	ancestorMilestonesByNode: Map<string, Milestone[]>;
} {
	const chapterNodes = new Map<string, string[]>();
	for (const ch of chapters) {
		chapterNodes.set(
			ch.chapterId,
			ch.nodeIds.map((id) => resolveTombstoneChain(id, tombstones)),
		);
	}

	const directMilestonesByNode = new Map<string, Milestone[]>();
	const directNodeSetByMilestone = new Map<string, Set<string>>();

	const addDirect = (nodeId: string, m: Milestone) => {
		const list = directMilestonesByNode.get(nodeId);
		if (list) {
			if (!list.some((x) => x.milestoneId === m.milestoneId)) list.push(m);
		} else {
			directMilestonesByNode.set(nodeId, [m]);
		}
	};

	for (const m of milestones) {
		const set = new Set<string>();
		for (const rawId of m.nodeIds ?? []) {
			const id = resolveTombstoneChain(rawId, tombstones);
			set.add(id);
			addDirect(id, m);
		}
		for (const chId of m.chapterIds) {
			for (const id of chapterNodes.get(chId) ?? []) {
				set.add(id);
				addDirect(id, m);
			}
		}
		directNodeSetByMilestone.set(m.milestoneId, set);
	}

	// Reverse BFS from each milestone's direct nodes along chains to credit prerequisite ancestors.
	const premisesByConclusion = new Map<string, string[]>();
	for (const ch of chains) {
		const conc = resolveTombstoneChain(ch.conclusion, tombstones);
		const list = premisesByConclusion.get(conc) ?? [];
		for (const rawP of ch.premises) {
			const p = resolveTombstoneChain(rawP, tombstones);
			if (p !== conc && !list.includes(p)) list.push(p);
		}
		premisesByConclusion.set(conc, list);
	}

	const ancestorMilestonesByNode = new Map<string, Milestone[]>();
	for (const m of milestones) {
		const directSet = directNodeSetByMilestone.get(m.milestoneId);
		if (!directSet || directSet.size === 0) continue;
		const visited = new Set<string>(directSet);
		const queue = [...directSet];
		let head = 0;
		while (head < queue.length) {
			const cur = queue[head++]!;
			for (const p of premisesByConclusion.get(cur) ?? []) {
				if (visited.has(p)) continue;
				visited.add(p);
				queue.push(p);
				const list = ancestorMilestonesByNode.get(p);
				if (list) {
					if (!list.some((x) => x.milestoneId === m.milestoneId)) list.push(m);
				} else {
					ancestorMilestonesByNode.set(p, [m]);
				}
			}
		}
	}

	return { directMilestonesByNode, ancestorMilestonesByNode };
}

function computeExpectedReadinessGain(params: {
	nodeId: string;
	courseIds: ReadonlyArray<string>;
	currentR: number;
	projectedR: number;
	outDegree: number;
	directMilestones: ReadonlyArray<Milestone>;
	ancestorMilestones: ReadonlyArray<Milestone>;
	courseById: ReadonlyMap<string, CourseScope>;
	activeConstraints: ReadonlyArray<ScheduleConstraint>;
	nowMs: number;
}): { gain: number; milestoneIds: string[] } {
	const {
		courseIds,
		currentR,
		projectedR,
		outDegree,
		directMilestones,
		ancestorMilestones,
		courseById,
		activeConstraints,
		nowMs,
	} = params;

	let milestoneWeightSum = 0;
	const milestoneIds: string[] = [];

	const addMilestoneContribution = (m: Milestone, roleWeight: number) => {
		const course = courseById.get(m.courseId);
		if (course && !isCourseSchedulable(course)) return;
		const dueMs = Date.parse(m.dueDate);
		const daysToDue = Number.isFinite(dueMs) ? Math.max(0.5, (dueMs - nowMs) / MS_PER_DAY) : 30;
		const urgency = 1 + 2.5 * Math.exp(-daysToDue / 14);
		const targetR = m.targetRetention ?? course?.targetRetentionBand[1] ?? 0.85;
		const effectiveDeltaR = Math.max(
			0.05,
			Math.min(targetR, projectedR) - Math.min(targetR, currentR),
		);
		milestoneWeightSum += roleWeight * urgency * effectiveDeltaR;
		if (!milestoneIds.includes(m.milestoneId)) {
			milestoneIds.push(m.milestoneId);
		}
	};

	for (const m of directMilestones) addMilestoneContribution(m, 1.0);
	for (const m of ancestorMilestones) addMilestoneContribution(m, 0.7);

	if (milestoneWeightSum === 0) {
		const deltaR = Math.max(0.05, Math.min(0.9, projectedR) - Math.min(0.9, currentR));
		milestoneWeightSum = 0.4 * deltaR;
	}

	let courseMultiplier = 1.0;
	if (courseIds.length > 0) {
		let maxCourseWeight = 0;
		for (const cid of courseIds) {
			const c = courseById.get(cid);
			const w = c?.dailyWeight ?? 1.0;
			if (w > maxCourseWeight) maxCourseWeight = w;
		}
		if (maxCourseWeight > 0) courseMultiplier = maxCourseWeight;
	}

	for (const con of activeConstraints) {
		if (con.kind !== "priority_boost") continue;
		if (!con.courseId || courseIds.includes(con.courseId)) {
			courseMultiplier *= Math.max(0.1, con.weightMultiplier ?? 1.5);
		}
	}

	const hubLeverage = 1 + 0.15 * Math.min(6, outDegree);
	return {
		gain: Math.max(0.005, +(milestoneWeightSum * courseMultiplier * hubLeverage).toFixed(6)),
		milestoneIds,
	};
}

function isHighLoadTask(node: SchedulableNode, actionKind: QueueActionKind, state?: DerivedNodeState): boolean {
	if (actionKind === "warmup_review" || actionKind === "review_recall" || actionKind === "l2_probe") {
		return false;
	}
	if (actionKind === "new_encode") return true;
	if (node.kliType === "strategy" || node.kliType === "principle") return true;
	if (state && state.tier >= 2) return true;
	return false;
}

interface ProbeOrder {
	chapterOrder: number;
	chapterId: string;
	nodeId: string;
	explicitlyExternallyCovered: boolean;
}

interface CourseEncodeUnit {
	priority: number;
	items: QueueItem[];
	chapterOrder?: number;
	chapterId?: string;
	targetedTeaching?: boolean;
}

function orderQueueItemsIntoCourseBlocks(params: {
	encodeUnits: Array<{
		courseKey: string;
		priority: number;
		items: QueueItem[];
		chapterOrder?: number;
		chapterId?: string;
		targetedTeaching?: boolean;
	}>;
	practiceItems: QueueItem[];
	probeOrderByItemId: ReadonlyMap<string, ProbeOrder>;
	isLowEnergy: boolean;
}): QueueItem[] {
	interface CourseBlock {
		courseKey: string;
		maxPriority: number;
		encode: CourseEncodeUnit[];
		practice: QueueItem[];
	}
	const blocks = new Map<string, CourseBlock>();
	const getBlock = (courseKey: string): CourseBlock => {
		const existing = blocks.get(courseKey);
		if (existing) return existing;
		const created: CourseBlock = {
			courseKey,
			maxPriority: Number.NEGATIVE_INFINITY,
			encode: [],
			practice: [],
		};
		blocks.set(courseKey, created);
		return created;
	};

	for (const unit of params.encodeUnits) {
		const block = getBlock(unit.courseKey);
		block.maxPriority = Math.max(block.maxPriority, unit.priority);
		block.encode.push({
			priority: unit.priority,
			items: [...unit.items],
			...(unit.chapterOrder !== undefined
				? { chapterOrder: unit.chapterOrder }
				: {}),
			...(unit.chapterId !== undefined ? { chapterId: unit.chapterId } : {}),
			...(unit.targetedTeaching ? { targetedTeaching: true } : {}),
		});
	}
	for (const item of params.practiceItems) {
		const block = getBlock(item.courseId ?? "__general__");
		block.maxPriority = Math.max(block.maxPriority, item.priorityScore);
		block.practice.push(item);
	}

	const orderedBlocks = [...blocks.values()].sort((a, b) => {
		// For normal/high energy, ready teaching blocks lead regardless of
		// optional probe gains inflating block.maxPriority. Low-energy order stays
		// unchanged.
		if (!params.isLowEnergy) {
			const aHasTeaching = a.encode.length > 0;
			const bHasTeaching = b.encode.length > 0;
			if (aHasTeaching !== bHasTeaching) return aHasTeaching ? -1 : 1;
		}
		if (b.maxPriority !== a.maxPriority) return b.maxPriority - a.maxPriority;
		return a.courseKey < b.courseKey
			? -1
			: a.courseKey > b.courseKey
				? 1
				: 0;
	});

	return orderedBlocks.flatMap((block) => {
		const probes = block.practice
			.filter((item) => item.actionKind === "l2_probe")
			.sort((a, b) => {
				const ao = params.probeOrderByItemId.get(a.itemId);
				const bo = params.probeOrderByItemId.get(b.itemId);
				const aOrder = ao?.chapterOrder ?? Number.POSITIVE_INFINITY;
				const bOrder = bo?.chapterOrder ?? Number.POSITIVE_INFINITY;
				if (aOrder !== bOrder) return aOrder - bOrder;
				const aChapter = ao?.chapterId ?? "";
				const bChapter = bo?.chapterId ?? "";
				if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
				const aNode = ao?.nodeId ?? a.nodeId;
				const bNode = bo?.nodeId ?? b.nodeId;
				return aNode < bNode ? -1 : aNode > bNode ? 1 : 0;
			});
		const otherPractice = block.practice.filter(
			(item) => item.actionKind !== "l2_probe",
		);
		const practiceSegment = [...probes, ...otherPractice];
		const encodeSegment = block.encode.flatMap((unit) => unit.items);
		if (params.isLowEnergy) {
			return [...practiceSegment, ...encodeSegment];
		}

		const targetedEncode = block.encode.filter((unit) => unit.targetedTeaching);
		const regularEncode = block.encode.filter((unit) => !unit.targetedTeaching);
		const targetedSegment = targetedEncode.flatMap((unit) => unit.items);
		if (regularEncode.length === 0) {
			return [...encodeSegment, ...practiceSegment];
		}

		const probeOrder = (item: QueueItem): ProbeOrder | undefined =>
			params.probeOrderByItemId.get(item.itemId);
		const isHoistedProbe = (item: QueueItem): boolean => {
			const order = probeOrder(item);
			if (!order?.explicitlyExternallyCovered) return false;
			return regularEncode.some(
				(unit) =>
					(unit.chapterOrder ?? Number.POSITIVE_INFINITY) >
					order.chapterOrder,
			);
		};
		const hoistedProbes = probes.filter(isHoistedProbe);
		const remainingProbes = probes.filter((item) => !isHoistedProbe(item));
		const teachingAndEarlyProbes: QueueItem[] = [];
		let hoistedIndex = 0;
		for (const unit of regularEncode) {
			const unitOrder = unit.chapterOrder ?? Number.POSITIVE_INFINITY;
			while (hoistedIndex < hoistedProbes.length) {
				const probe = hoistedProbes[hoistedIndex]!;
				const probeOrderValue =
					probeOrder(probe)?.chapterOrder ?? Number.POSITIVE_INFINITY;
				if (probeOrderValue >= unitOrder) break;
				teachingAndEarlyProbes.push(probe);
				hoistedIndex += 1;
			}
			teachingAndEarlyProbes.push(...unit.items);
		}
		while (hoistedIndex < hoistedProbes.length) {
			teachingAndEarlyProbes.push(hoistedProbes[hoistedIndex]!);
			hoistedIndex += 1;
		}
		return [
			...targetedSegment,
			...teachingAndEarlyProbes,
			...remainingProbes,
			...otherPractice,
		];
	});
}

function compareBundleTieBreak(a: CandidateBundle, b: CandidateBundle): number {
	const aOrder = a.chapterOrder ?? Number.POSITIVE_INFINITY;
	const bOrder = b.chapterOrder ?? Number.POSITIVE_INFINITY;
	if (aOrder !== bOrder) return aOrder - bOrder;
	const aChapter = a.chapterId ?? "";
	const bChapter = b.chapterId ?? "";
	if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
	const aNodeOrder = a.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
	const bNodeOrder = b.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
	if (aNodeOrder !== bNodeOrder) return aNodeOrder - bNodeOrder;
	const aItem = a.primary.itemId;
	const bItem = b.primary.itemId;
	if (aItem !== bItem) return aItem < bItem ? -1 : 1;
	const aNode = a.primary.nodeId;
	const bNode = b.primary.nodeId;
	return aNode < bNode ? -1 : aNode > bNode ? 1 : 0;
}

function compareWithinCourseByChapter(a: CandidateBundle, b: CandidateBundle): number {
	const aOrder = a.chapterOrder ?? Number.POSITIVE_INFINITY;
	const bOrder = b.chapterOrder ?? Number.POSITIVE_INFINITY;
	if (aOrder !== bOrder) return aOrder - bOrder;
	const aChapter = a.chapterId ?? "";
	const bChapter = b.chapterId ?? "";
	if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
	if (a.bundleScore !== b.bundleScore) return b.bundleScore - a.bundleScore;
	return compareBundleTieBreak(a, b);
}

function interleaveByCourse(items: CandidateBundle[]): CandidateBundle[] {
	if (items.length <= 1) return [...items];
	const byCourse = new Map<string, CandidateBundle[]>();
	for (const item of items) {
		const list = byCourse.get(item.courseKey);
		if (list) list.push(item);
		else byCourse.set(item.courseKey, [item]);
	}
	for (const list of byCourse.values()) list.sort(compareWithinCourseByChapter);
	const courseKeys = [...byCourse.keys()].sort((a, b) => {
		const aFirst = byCourse.get(a)![0]!;
		const bFirst = byCourse.get(b)![0]!;
		const aOrder = aFirst.chapterOrder ?? Number.POSITIVE_INFINITY;
		const bOrder = bFirst.chapterOrder ?? Number.POSITIVE_INFINITY;
		if (aOrder !== bOrder) return aOrder - bOrder;
		return a < b ? -1 : a > b ? 1 : 0;
	});
	const ordered: CandidateBundle[] = [];
	let offset = 0;
	let added = true;
	while (added) {
		added = false;
		for (const courseKey of courseKeys) {
			const list = byCourse.get(courseKey)!;
			if (offset < list.length) {
				ordered.push(list[offset]!);
				added = true;
			}
		}
		offset += 1;
	}
	return ordered;
}

/**
 * Deterministic total ordering for bundle selection: obligations first, then
 * ready new teaching before optional probes, with each course's early chapter
 * prefix preserved and courses interleaved fairly.
 */
function orderBundlesForSelection(bundles: CandidateBundle[]): CandidateBundle[] {
	const obligations: CandidateBundle[] = [];
	const newTeaching: CandidateBundle[] = [];
	const practice: CandidateBundle[] = [];
	const probes: CandidateBundle[] = [];
	for (const bundle of bundles) {
		if (bundle.obligation) obligations.push(bundle);
		else if (bundle.primary.actionKind === "new_encode") newTeaching.push(bundle);
		else if (bundle.primary.actionKind === "l2_probe") probes.push(bundle);
		else practice.push(bundle);
	}
	obligations.sort((a, b) => {
		if (!!a.highConfidenceRepair !== !!b.highConfidenceRepair) {
			return a.highConfidenceRepair ? -1 : 1;
		}
		if (a.bundleScore !== b.bundleScore) return b.bundleScore - a.bundleScore;
		return compareBundleTieBreak(a, b);
	});
	return [
		...obligations,
		...interleaveByCourse(newTeaching),
		...interleaveByCourse(practice),
		...interleaveByCourse(probes),
	];
}

/**
 * Solves today's budgeted learning queue using the unified MPC objective
 * E[ΔMilestoneReadiness(a)] / E[Minutes(a)].
 */
export function solveDailyQueue(input: DailyQueueInput): DailyQueueResult {
	const nowMs = input.nowMs ?? Date.now();
	const dateIso = learningDateIso(nowMs);
	const energy = normalizeEnergyLevel(input.energyLevel);
	const isLowEnergy = energy < 0.45;
	const tombstones = input.tombstones ?? [];
	const constraints = input.constraints ?? [];
	const activeConstraints = constraints.filter((c) => isConstraintActiveOnDate(c, dateIso));
	const completedProbeItemIds = new Set(input.completedProbeItemIds ?? []);
	const activeProbeItemIds = new Set(input.activeProbeItemIds ?? []);
	for (const itemId of completedProbeItemIds) activeProbeItemIds.delete(itemId);

	const courses = input.courses ?? [];
	const chapters = input.chapters ?? [];
	const milestones = input.milestones ?? [];

	const courseById = new Map<string, CourseScope>();
	for (const c of courses) courseById.set(c.courseId, c);
	const hasCourseCatalog = courseById.size > 0;

	const resolution =
		input.dayBudget ??
		resolveDayBudget({
			dateIso,
			todayIso: dateIso,
			manualTodayMinutes: input.budgetMinutes,
			hardMaxMinutes: input.hardMaxMinutes,
			constraints,
		});
	const knownCourseIds = hasCourseCatalog ? new Set(courseById.keys()) : undefined;
	const slotWindows = resolveEffectiveSlotWindows(input.slots ?? [], knownCourseIds);
	const hasSlots = input.slots !== undefined;
	const slotMinutes = slotWindows.reduce((sum, slot) => sum + slot.end - slot.start, 0);
	const extraPlan = input.extraPlan;
	const requestedExtraMinutes =
		extraPlan && Number.isFinite(extraPlan.minutes)
			? Math.max(0, Math.round(extraPlan.minutes))
			: 0;
	const normalResolutionMinutes = extraPlan
		? Math.max(0, resolution.minutes - requestedExtraMinutes)
		: resolution.minutes;
	const budgetMinutes = hasSlots
		? Math.min(resolution.minutes, slotMinutes)
		: resolution.minutes;
	const normalBudgetMinutes = hasSlots
		? Math.min(normalResolutionMinutes, slotMinutes)
		: normalResolutionMinutes;
	// `budgetMinutes` is the total authorized/available amount for the day
	// (including an explicit extension). Completed minutes consume that total,
	// including confirmed slot capacity; automatic probe caps remain based on
	// the normal day budget rather than the explicit extension.
	const usedMinutesRaw = input.usedMinutes ?? 0;
	const usedMinutes = Number.isFinite(usedMinutesRaw) ? Math.max(0, usedMinutesRaw) : 0;
	const availableMinutes = Math.max(0, budgetMinutes - usedMinutes);
	const normalAvailableMinutes = Math.max(0, normalBudgetMinutes - usedMinutes);
	const rawBudgetMinutes = resolution.rawMinutes;
	const blockedByConstraints = [...resolution.blockedByConstraints];
	const deadlineRisk =
		input.deadlineRisk ??
		isDeadlineRisk({
			milestones,
			courses,
			nowMs,
		});
	const repairCapMinutes = microRepairCapMinutes(budgetMinutes, { deadlineRisk });

	const sortChapters = (a: NaturalChapter, b: NaturalChapter) =>
		a.order - b.order || a.chapterId.localeCompare(b.chapterId);
	const chaptersByNodeId = new Map<string, NaturalChapter[]>();
	const chaptersByCourseId = new Map<string, NaturalChapter[]>();
	for (const ch of chapters) {
		const ownCourse = chaptersByCourseId.get(ch.courseId);
		if (ownCourse) ownCourse.push(ch);
		else chaptersByCourseId.set(ch.courseId, [ch]);
		for (const rawId of ch.nodeIds) {
			const id = resolveTombstoneChain(rawId, tombstones);
			const list = chaptersByNodeId.get(id);
			if (list) {
				if (!list.some((existing) => existing.chapterId === ch.chapterId)) list.push(ch);
			} else {
				chaptersByNodeId.set(id, [ch]);
			}
		}
	}
	for (const list of chaptersByCourseId.values()) list.sort(sortChapters);
	const explicitlyExternallyCoveredChapterKeys = new Set<string>();
	for (const ch of chapters) {
		if (
			typeof ch.externallyCoveredAt === "string" &&
			ch.externallyCoveredAt.trim().length > 0
		) {
			explicitlyExternallyCoveredChapterKeys.add(`${ch.courseId}::${ch.chapterId}`);
		}
	}

	const blockedCourseIds = new Set<string>();
	const frozenNewCourseIds = new Set<string>();
	let globalFreezeNew = false;
	const courseMinuteCaps = new Map<string, number>();

	for (const con of activeConstraints) {
		if (con.kind === "blackout_dates" && con.courseId) {
			blockedCourseIds.add(con.courseId);
			blockedByConstraints.push(con.id);
		} else if (con.kind === "freeze_new") {
			if (con.courseId) frozenNewCourseIds.add(con.courseId);
			else globalFreezeNew = true;
			blockedByConstraints.push(con.id);
		} else if (
			con.kind === "course_cap" &&
			con.courseId &&
			typeof con.maxMinutesPerDay === "number" &&
			Number.isFinite(con.maxMinutesPerDay)
		) {
			courseMinuteCaps.set(con.courseId, Math.max(0, Math.round(con.maxMinutesPerDay)));
		}
	}

	const nodeById = new Map<string, SchedulableNode>();
	for (const n of input.nodes) {
		const id = resolveTombstoneChain(n.id, tombstones);
		const chapterCourses = (chaptersByNodeId.get(id) ?? []).map((ch) => ch.courseId);
		const mergedCourseIds = [...new Set([...(n.courseIds ?? []), ...chapterCourses])];
		const existing = nodeById.get(id);
		if (existing) {
			const mergedRole =
				[existing.nodeRole, n.nodeRole].find(
					(role) => role !== undefined && role !== "supporting",
				) ??
				(existing.nodeRole === "supporting" && n.nodeRole === "supporting"
					? "supporting"
					: undefined);
			const { nodeRole: _droppedRole, ...existingWithoutRole } = existing;
			nodeById.set(id, {
				...existingWithoutRole,
				...(mergedRole ? { nodeRole: mergedRole } : {}),
				courseIds: [...new Set([...(existing.courseIds ?? []), ...mergedCourseIds])],
			});
		} else {
			nodeById.set(id, { ...n, id, courseIds: mergedCourseIds });
		}
	}

	const isNodeCourseEligible = (courseIds: ReadonlyArray<string>): boolean => {
		if (courseIds.length === 0) return !hasCourseCatalog;
		const schedulable = hasCourseCatalog
			? courseIds.filter((cid) => {
					const c = courseById.get(cid);
					return c ? isCourseSchedulable(c) && !blockedCourseIds.has(cid) : false;
				})
			: courseIds.filter((cid) => !blockedCourseIds.has(cid));
		return schedulable.length > 0;
	};

	const chaptersForNodeInCourse = (
		nodeId: string,
		courseId: string | undefined,
	): NaturalChapter[] => {
		if (!courseId) return [];
		return (chaptersByNodeId.get(nodeId) ?? [])
			.filter((ch) => ch.courseId === courseId)
			.sort(sortChapters);
	};

	const chapterForNode = (nodeId: string, courseId: string | undefined): NaturalChapter | undefined =>
		chaptersForNodeInCourse(nodeId, courseId)[0];
	const chapterNodeIndex = (
		chapter: NaturalChapter | undefined,
		nodeId: string,
	): number | undefined => {
		if (!chapter) return undefined;
		const index = chapter.nodeIds.findIndex(
			(rawId) => resolveTombstoneChain(rawId, tombstones) === nodeId,
		);
		return index >= 0 ? index : undefined;
	};

	const deferredIndex = buildDeferredNodeIndex(
		input.deferredNodeIdsByCourse,
		tombstones,
	);
	const excludedItemIds = new Set(input.excludedItemIds ?? []);
	const excludedNodeIndex = buildDeferredNodeIndex(
		input.excludedNodeIdsByCourse,
		tombstones,
	);
	const isNodeExcludedInCourse = (nodeId: string, courseId: string): boolean =>
		excludedNodeIndex.get(courseId)?.has(nodeId) ?? false;
	const isNodeExcludedAnywhere = (nodeId: string): boolean => {
		for (const ids of excludedNodeIndex.values()) {
			if (ids.has(nodeId)) return true;
		}
		return false;
	};
	const isNodeExcludedFor = (nodeId: string, courseId: string | undefined): boolean =>
		courseId ? isNodeExcludedInCourse(nodeId, courseId) : isNodeExcludedAnywhere(nodeId);

	const teachingGapNodeIdsByCourse = new Map<string, Set<string>>();
	const targetedTeachingNodeIds = new Set<string>();
	for (const [courseId, rawIds] of Object.entries(input.teachingGapNodeIdsByCourse ?? {})) {
		const set = teachingGapNodeIdsByCourse.get(courseId) ?? new Set<string>();
		for (const rawId of rawIds) {
			const resolved = resolveTombstoneChain(rawId, tombstones);
			set.add(resolved);
			targetedTeachingNodeIds.add(resolved);
		}
		teachingGapNodeIdsByCourse.set(courseId, set);
	}
	const isTargetedTeachingNode = (nodeId: string, courseId: string | undefined): boolean =>
		targetedTeachingNodeIds.has(nodeId) ||
		(courseId ? teachingGapNodeIdsByCourse.get(courseId)?.has(nodeId) ?? false : false);

	const completedProbeGapNodeIdsByCourse = new Map<string, Set<string>>();
	for (const [courseId, rawIds] of Object.entries(
		input.completedProbeGapNodeIdsByCourse ?? {},
	)) {
		const set = completedProbeGapNodeIdsByCourse.get(courseId) ?? new Set<string>();
		for (const rawId of rawIds) {
			set.add(resolveTombstoneChain(rawId, tombstones));
		}
		completedProbeGapNodeIdsByCourse.set(courseId, set);
	}
	const isCompletedProbeTarget = (
		nodeId: string,
		courseId: string | undefined,
	): boolean =>
		!!courseId &&
		(completedProbeGapNodeIdsByCourse.get(courseId)?.has(nodeId) ?? false);
	const isCompletedProbeGapTarget = (
		nodeId: string,
		courseId: string | undefined,
	): boolean =>
		!!courseId &&
		isCompletedProbeTarget(nodeId, courseId) &&
		(teachingGapNodeIdsByCourse.get(courseId)?.has(nodeId) ?? false);

	const primaryCourseByNode = new Map<string, string>();
	const stateLookup = {
		getNodeState(nodeId: string, courseId?: string): DerivedNodeState | undefined {
			if (
				courseId &&
				input.courseStates &&
				Object.prototype.hasOwnProperty.call(input.courseStates, courseId)
			) {
				return lookupNodeState(input.courseStates[courseId], nodeId);
			}
			return lookupNodeState(input.states, nodeId);
		},
	};
	const lookupState = (nodeId: string, courseId?: string) =>
		stateLookup.getNodeState(nodeId, courseId ?? primaryCourseByNode.get(nodeId));
	const isCompletedProbeReleaseTarget = (
		nodeId: string,
		courseId: string | undefined,
	): boolean => {
		if (!isCompletedProbeTarget(nodeId, courseId)) return false;
		if (isTargetedTeachingNode(nodeId, courseId)) return false;
		const state = stateLookup.getNodeState(nodeId, courseId);
		if (!state) return true;
		if (
			state.schedulingPolicy === "shadow_retired" ||
			state.schedulingPolicy === "dormant"
		) {
			return false;
		}
		// A demonstrated success already grounds the node; mere external coverage
		// (or unseen/imported state) is still released for ordinary teaching.
		return (
			state.grounding !== "derived_once" &&
			state.grounding !== "multiply_grounded"
		);
	};

	const isChapterExplicitlyCovered = (chapter: NaturalChapter): boolean =>
		(typeof chapter.completedAt === "string" && chapter.completedAt.trim().length > 0) ||
		(typeof chapter.externallyCoveredAt === "string" &&
			chapter.externallyCoveredAt.trim().length > 0);

	const isChapterCoveredForProgression = (
		chapter: NaturalChapter,
		courseId: string,
	): boolean => {
		if (isChapterExplicitlyCovered(chapter)) return true;
		const rawNodeIds = [
			...new Set(chapter.nodeIds.map((rawId) => resolveTombstoneChain(rawId, tombstones))),
		];
		// An empty non-skipped chapter is a real skeleton gap, never vacuously covered.
		if (rawNodeIds.length === 0) return false;
		const blockingNodeIds: string[] = [];
		for (const nodeId of rawNodeIds) {
			const node = nodeById.get(nodeId);
			if (!node) continue;
			if (node.nodeRole === "supporting") continue;
			const state = stateLookup.getNodeState(nodeId, courseId);
			if (
				state?.schedulingPolicy === "shadow_retired" ||
				state?.schedulingPolicy === "dormant"
			) {
				continue;
			}
			if (isNodeDeferredInCourse(deferredIndex, nodeId, courseId)) continue;
			blockingNodeIds.push(nodeId);
		}
		// Missing/untouchable/deferred nodes never starve later chapters forever.
		return blockingNodeIds.every((nodeId) =>
			isStateGrounded(stateLookup.getNodeState(nodeId, courseId)),
		);
	};

	const earliestUncoveredChapterByCourse = new Map<string, NaturalChapter>();
	for (const [courseId, ownChapters] of chaptersByCourseId) {
		for (const chapter of ownChapters) {
			if (chapter.materializationStatus === "skipped") continue;
			if (isChapterCoveredForProgression(chapter, courseId)) continue;
			earliestUncoveredChapterByCourse.set(courseId, chapter);
			break;
		}
	}

	// The outline-only frontier is visible without generating or scheduling
	// anything: active, unblocked/unfrozen courses whose earliest uncovered
	// chapter still needs materialization.
	const nextChapters: NextChapter[] = [];
	for (const course of courses) {
		if (!isCourseSchedulable(course)) continue;
		if (blockedCourseIds.has(course.courseId)) continue;
		if (globalFreezeNew || frozenNewCourseIds.has(course.courseId)) continue;
		const chapter = earliestUncoveredChapterByCourse.get(course.courseId);
		if (!chapter) continue;
		if (
			chapter.materializationStatus !== "skeleton" &&
			chapter.materializationStatus !== "queued"
		) {
			continue;
		}
		nextChapters.push({
			courseId: course.courseId,
			chapterId: chapter.chapterId,
			order: chapter.order,
			title: chapter.title,
		});
	}
	nextChapters.sort((a, b) =>
		a.courseId !== b.courseId
			? a.courseId < b.courseId
				? -1
				: 1
			: a.order - b.order || a.chapterId.localeCompare(b.chapterId),
	);

	const isNewEncodeAllowedByChapterGate = (
		nodeId: string,
		courseId: string | undefined,
	): boolean => {
		if (!courseId) return true;
		const ownChapters = chaptersForNodeInCourse(nodeId, courseId);
		if (ownChapters.length === 0) return true;
		const nonSkipped = ownChapters.filter(
			(chapter) => chapter.materializationStatus !== "skipped",
		);
		if (nonSkipped.length === 0) return false;
		const earliest = earliestUncoveredChapterByCourse.get(courseId);
		if (earliest) {
			if (
				nonSkipped.some((chapter) => chapter.chapterId === earliest.chapterId)
			) {
				return true;
			}
		}
		if (!isCompletedProbeReleaseTarget(nodeId, courseId)) return false;
		// Released probe targets in already-covered chapters may be taught as long
		// as they do not jump ahead of the earliest uncovered chapter.
		if (!earliest) return true;
		return nonSkipped.some(
			(chapter) =>
				chapter.order < earliest.order ||
				(chapter.order === earliest.order &&
					chapter.chapterId <= earliest.chapterId),
		);
	};

	const pickPrimaryCourseForNode = (
		nodeId: string,
		courseIds: ReadonlyArray<string>,
	): string | undefined => {
		if (courseIds.length === 0) return undefined;
		const eligible = [...new Set(courseIds)]
			.filter((cid) => {
				if (
					blockedCourseIds.has(cid) ||
					isNodeDeferredInCourse(deferredIndex, nodeId, cid) ||
					(isNodeExcludedInCourse(nodeId, cid) &&
						!isCompletedProbeReleaseTarget(nodeId, cid))
				) {
					return false;
				}
				if (!hasCourseCatalog) return true;
				const c = courseById.get(cid);
				return c ? isCourseSchedulable(c) : false;
			})
			.sort();
		if (eligible.length === 0) return undefined;
		const releaseMatch = eligible.find((cid) =>
			isCompletedProbeReleaseTarget(nodeId, cid),
		);
		if (releaseMatch) return releaseMatch;
		const currentMatch = eligible.find((cid) => {
			const currentId = courseById.get(cid)?.currentChapterId;
			if (!currentId) return false;
			return (chaptersByNodeId.get(nodeId) ?? []).some(
				(ch) => ch.courseId === cid && ch.chapterId === currentId,
			);
		});
		if (currentMatch) return currentMatch;
		// Prefer a course with grounded scoped evidence instead of lending another
		// course's unseen state as primary attribution.
		const groundedMatch = eligible.find((cid) =>
			isStateGrounded(stateLookup.getNodeState(nodeId, cid)),
		);
		return groundedMatch ?? eligible[0];
	};

	const nodeForFringe: SchedulableNode[] = [];
	const forcedFringeNodeIds = new Set<string>();
	for (const node of nodeById.values()) {
		const primary = pickPrimaryCourseForNode(node.id, node.courseIds ?? []);
		if (primary) {
			primaryCourseByNode.set(node.id, primary);
			if (isCompletedProbeReleaseTarget(node.id, primary)) {
				forcedFringeNodeIds.add(node.id);
			}
		}
		if (hasCourseCatalog && !primary) {
			// Keep supporting-role metadata available to the fringe so it can
			// strip supporting premises from chains even when every course
			// defers the supporting node. Supporting rows are never scheduled.
			if (node.nodeRole === "supporting") nodeForFringe.push(node);
			continue;
		}
		nodeForFringe.push(node);
	}

	const fringe = computeOuterFringe({
		nodes: nodeForFringe,
		chains: input.chains,
		tombstones,
		states: stateLookup,
		primaryCourseByNode,
		forceUngroundedNodeIds: forcedFringeNodeIds,
		chapters,
		courses,
		deferredNodeIdsByCourse: input.deferredNodeIdsByCourse,
		nowMs,
		warmupRetentionThreshold: input.warmupRetentionThreshold ?? DEFAULT_WARMUP_RETENTION_THRESHOLD,
	});

	const outDegreeByNode = new Map<string, number>();
	for (const node of nodeById.values()) {
		const rep = fringe.folded.nodeToClique[node.id] ?? node.id;
		const deg = fringe.folded.dagEdges.filter((e) => e.from === rep).length;
		outDegreeByNode.set(node.id, deg);
	}

	const { directMilestonesByNode, ancestorMilestonesByNode } = buildMilestoneLinkage(
		milestones,
		chapters,
		input.chains,
		tombstones,
	);

	const bundles: CandidateBundle[] = [];
	const skippedNodeIds: string[] = [...fringe.retiredNodeIds];

	const applyEnergyAndPriority = (
		node: SchedulableNode,
		actionKind: QueueActionKind,
		baseGain: number,
		minutes: number,
		state?: DerivedNodeState,
	): { priorityScore: number; deferredByEnergy: boolean } => {
		let score = baseGain / Math.max(1, minutes);
		let deferredByEnergy = false;
		if (isLowEnergy) {
			if (isHighLoadTask(node, actionKind, state)) {
				score *= 0.35;
				deferredByEnergy = true;
			} else {
				score *= 1.3;
			}
		} else if (energy >= 0.85 && isHighLoadTask(node, actionKind, state)) {
			score *= 1.1;
		}
		return { priorityScore: +score.toFixed(6), deferredByEnergy };
	};

	// 1. Candidate bundles from Outer Fringe (`new_encode` + optional 5-min `warmup_review`).
	const bundledItemIds = new Set<string>();
	const fringeNodeIds = new Set<string>();
	for (const fNode of fringe.fringeNodes) {
		fringeNodeIds.add(fNode.nodeId);
		const node = nodeById.get(fNode.nodeId);
		if (!node) continue;
		const courseIds = fNode.courseIds;
		if (!isNodeCourseEligible(courseIds)) {
			skippedNodeIds.push(node.id);
			continue;
		}
		let primaryCourseId = pickPrimaryCourseForNode(node.id, courseIds);
		if (
			isNodeExcludedFor(node.id, primaryCourseId) &&
			!isCompletedProbeReleaseTarget(node.id, primaryCourseId)
		) {
			skippedNodeIds.push(node.id);
			continue;
		}
		if (hasCourseCatalog && !primaryCourseId) {
			skippedNodeIds.push(node.id);
			continue;
		}
		const targetedForFringe = isTargetedTeachingNode(node.id, primaryCourseId);
		if (
			primaryCourseId &&
			!targetedForFringe &&
			!isNewEncodeAllowedByChapterGate(node.id, primaryCourseId)
		) {
			const fallbackCourseId = [...new Set(courseIds)]
				.filter((cid) => cid !== primaryCourseId)
				.filter(
					(cid) =>
						!blockedCourseIds.has(cid) &&
						!isNodeDeferredInCourse(deferredIndex, node.id, cid) &&
						(!isNodeExcludedInCourse(node.id, cid) ||
							isCompletedProbeReleaseTarget(node.id, cid)),
				)
				.filter((cid) => {
					if (!hasCourseCatalog) return true;
					const course = courseById.get(cid);
					return course ? isCourseSchedulable(course) : false;
				})
				.filter((cid) => isNewEncodeAllowedByChapterGate(node.id, cid))
				.filter(
					(cid) => !globalFreezeNew && !frozenNewCourseIds.has(cid),
				)
				.sort()[0];
			if (fallbackCourseId) primaryCourseId = fallbackCourseId;
			else continue;
		}
		if (
			isNodeExcludedFor(node.id, primaryCourseId) &&
			!isCompletedProbeReleaseTarget(node.id, primaryCourseId)
		) {
			skippedNodeIds.push(node.id);
			continue;
		}
		const fringeItemId = `q:new_encode:${node.id}`;
		if (excludedItemIds.has(fringeItemId) || bundledItemIds.has(fringeItemId)) {
			continue;
		}
		if (globalFreezeNew || (primaryCourseId && frozenNewCourseIds.has(primaryCourseId))) {
			continue;
		}

		const chapter = chapterForNode(node.id, primaryCourseId);
		const nodeChapterIndex = chapterNodeIndex(chapter, node.id);
		const estMinutes =
			chapter?.estimatedMinutes && chapter.nodeIds.length > 0
				? Math.min(25, Math.max(10, Math.round(chapter.estimatedMinutes / chapter.nodeIds.length)))
				: 15;

		const { gain, milestoneIds } = computeExpectedReadinessGain({
			nodeId: node.id,
			courseIds,
			currentR: 0,
			projectedR: 0.88,
			outDegree: fNode.outDegree,
			directMilestones: directMilestonesByNode.get(node.id) ?? [],
			ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
			courseById,
			activeConstraints,
			nowMs,
		});

		const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
			node,
			"new_encode",
			gain,
			estMinutes,
		);

		const primary: QueueItem = {
			itemId: fringeItemId,
			nodeId: node.id,
			title: node.name,
			courseId: primaryCourseId,
			chapterId: chapter?.chapterId,
			actionKind: "new_encode",
			phase: "encode",
			estimatedMinutes: estMinutes,
			expectedReadinessGain: gain,
			priorityScore,
			retrievability: targetedForFringe
				? +estimateStateRetrievability(lookupState(node.id, primaryCourseId), nowMs).toFixed(4)
				: 0,
			milestoneIds,
			reasons: [
				...(targetedForFringe
					? ["targeted_teaching", "verified_external_gap"]
					: ["outer_fringe_ready"]),
				...(deferredByEnergy ? ["low_energy_suppressed"] : []),
			],
			...(deferredByEnergy ? { deferredByEnergy: true } : {}),
		};

		const warmups: QueueItem[] = [];
		const warmupThreshold =
			input.warmupRetentionThreshold ?? DEFAULT_WARMUP_RETENTION_THRESHOLD;
		for (const weakId of fNode.weakPremiseIds) {
			const weakNode = nodeById.get(weakId);
			if (!weakNode) continue;
			const weakCourseIds = weakNode.courseIds ?? [];
			const weakPrimary = pickPrimaryCourseForNode(weakId, weakCourseIds);
			if ((hasCourseCatalog || weakCourseIds.length > 0) && !weakPrimary) continue;
			if (weakCourseIds.length === 0 && isNodeDeferredAnywhere(deferredIndex, weakId)) {
				continue;
			}
			if (isNodeExcludedFor(weakId, weakPrimary)) continue;
			const weakState = lookupState(weakId, weakPrimary);
			if (
				weakState?.schedulingPolicy === "shadow_retired" ||
				weakState?.schedulingPolicy === "dormant" ||
				weakState?.microRepair?.active
			) {
				continue;
			}
			const weakR = estimateStateRetrievability(weakState, nowMs);
			if (!(weakR < warmupThreshold)) continue;
			const warmupItemId = `q:warmup:${weakId}:for:${node.id}`;
			if (excludedItemIds.has(warmupItemId)) continue;
			const weakGain = computeExpectedReadinessGain({
				nodeId: weakId,
				courseIds: weakPrimary ? [weakPrimary] : (weakNode.courseIds ?? courseIds),
				currentR: weakR,
				projectedR: 0.9,
				outDegree: outDegreeByNode.get(weakId) ?? 1,
				directMilestones: directMilestonesByNode.get(weakId) ?? [],
				ancestorMilestones: ancestorMilestonesByNode.get(weakId) ?? [],
				courseById,
				activeConstraints,
				nowMs,
			});
			warmups.push({
				itemId: warmupItemId,
				nodeId: weakId,
				title: weakNode.name,
				courseId: weakPrimary,
				chapterId: chapterForNode(weakId, weakPrimary)?.chapterId,
				actionKind: "warmup_review",
				phase: "warmup",
				estimatedMinutes: WARMUP_REVIEW_MINUTES,
				expectedReadinessGain: weakGain.gain,
				priorityScore: +(weakGain.gain / WARMUP_REVIEW_MINUTES).toFixed(6),
				retrievability: +weakR.toFixed(4),
				isWarmupForNodeId: node.id,
				milestoneIds: weakGain.milestoneIds,
				reasons: ["prerequisite_decay_warmup"],
			});
		}

		const totalMinutes =
			primary.estimatedMinutes + warmups.reduce((sum, w) => sum + w.estimatedMinutes, 0);
		const totalGain =
			primary.expectedReadinessGain +
			warmups.reduce((sum, w) => sum + w.expectedReadinessGain, 0);
		const bundleScore = isLowEnergy
			? priorityScore
			: +(totalGain / Math.max(1, totalMinutes)).toFixed(6);

		bundles.push({
			primary,
			warmups,
			totalMinutes,
			totalGain,
			bundleScore,
			courseKey: primaryCourseId ?? "__general__",
			obligation: false,
			...(chapter
				? {
						chapterOrder: chapter.order,
						chapterId: chapter.chapterId,
						...(nodeChapterIndex !== undefined
							? { nodeOrderInChapter: nodeChapterIndex }
							: {}),
				  }
				: {}),
		});
		bundledItemIds.add(primary.itemId);
	}

	// 1b. Targeted teaching for verified gaps in externally covered material.
	// These are new_encode sessions and are never charged against the probe cap.
	for (const [courseId, gapNodeIds] of [...teachingGapNodeIdsByCourse.entries()].sort(
		([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
	)) {
		const course = courseById.get(courseId);
		if (hasCourseCatalog && (!course || !isCourseSchedulable(course))) continue;
		if (blockedCourseIds.has(courseId)) continue;
		if (globalFreezeNew || frozenNewCourseIds.has(courseId)) continue;
		for (const nodeId of [...gapNodeIds].sort()) {
			const node = nodeById.get(nodeId);
			if (!node || node.nodeRole === "supporting") continue;
			const completedProbeOverride = isCompletedProbeGapTarget(node.id, courseId);
			if (isNodeExcludedInCourse(node.id, courseId) && !completedProbeOverride) continue;
			if (isNodeDeferredInCourse(deferredIndex, node.id, courseId)) continue;
			const itemId = `q:new_encode:${node.id}`;
			if (excludedItemIds.has(itemId) || bundledItemIds.has(itemId)) continue;
			const state = lookupState(node.id, courseId);
			if (
				state?.schedulingPolicy === "shadow_retired" ||
				state?.schedulingPolicy === "dormant"
			) {
				continue;
			}
			const ownChapters = chaptersForNodeInCourse(node.id, courseId);
			const nonSkippedChapters = ownChapters.filter(
				(ch) => ch.materializationStatus !== "skipped",
			);
			if (ownChapters.length > 0 && nonSkippedChapters.length === 0) continue;
			const chapter = nonSkippedChapters[0] ?? chapterForNode(node.id, courseId);
			const nodeChapterIndex = chapterNodeIndex(chapter, node.id);
			const estMinutes =
				chapter?.estimatedMinutes && chapter.nodeIds.length > 0
					? Math.min(25, Math.max(10, Math.round(chapter.estimatedMinutes / chapter.nodeIds.length)))
					: 15;
			const r = estimateStateRetrievability(state, nowMs);
			const courseIdsForNode = [courseId];
			const { gain, milestoneIds } = computeExpectedReadinessGain({
				nodeId: node.id,
				courseIds: courseIdsForNode,
				currentR: r,
				projectedR: 0.9,
				outDegree: outDegreeByNode.get(node.id) ?? 0,
				directMilestones: directMilestonesByNode.get(node.id) ?? [],
				ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
				courseById,
				activeConstraints,
				nowMs,
			});
			const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
				node,
				"new_encode",
				gain,
				estMinutes,
				state,
			);
			const primary: QueueItem = {
				itemId,
				nodeId: node.id,
				title: node.name,
				courseId,
				chapterId: chapter?.chapterId,
				actionKind: "new_encode",
				phase: "encode",
				estimatedMinutes: estMinutes,
				expectedReadinessGain: gain,
				priorityScore,
				retrievability: +r.toFixed(4),
				milestoneIds,
				reasons: [
					"targeted_teaching",
					"verified_external_gap",
					...(deferredByEnergy ? ["low_energy_suppressed"] : []),
				],
				...(deferredByEnergy ? { deferredByEnergy: true } : {}),
			};
			const warmups: QueueItem[] = [];
			const warmupThreshold =
				input.warmupRetentionThreshold ?? DEFAULT_WARMUP_RETENTION_THRESHOLD;
			const weakPremiseCandidates = new Set<string>();
			for (const chain of input.chains) {
				if (resolveTombstoneChain(chain.conclusion, tombstones) !== node.id) continue;
				for (const rawPremise of chain.premises) {
					const prem = resolveTombstoneChain(rawPremise, tombstones);
					if (prem !== node.id) weakPremiseCandidates.add(prem);
				}
			}
			for (const weakId of [...weakPremiseCandidates].sort()) {
				const weakNode = nodeById.get(weakId);
				if (!weakNode || weakNode.nodeRole === "supporting") continue;
				const weakCourseIds = weakNode.courseIds ?? [];
				const weakPrimary = pickPrimaryCourseForNode(weakId, weakCourseIds);
				if ((hasCourseCatalog || weakCourseIds.length > 0) && !weakPrimary) continue;
				if (weakCourseIds.length === 0 && isNodeDeferredAnywhere(deferredIndex, weakId)) {
					continue;
				}
				if (isNodeExcludedFor(weakId, weakPrimary)) continue;
				const weakState = lookupState(weakId, weakPrimary ?? courseId);
				if (!isStateGrounded(weakState)) continue;
				if (
					weakState?.schedulingPolicy === "shadow_retired" ||
					weakState?.schedulingPolicy === "dormant" ||
					weakState?.microRepair?.active
				) {
					continue;
				}
				const weakR = estimateStateRetrievability(weakState, nowMs);
				if (!(weakR < warmupThreshold)) continue;
				const warmupItemId = `q:warmup:${weakId}:for:${node.id}`;
				if (excludedItemIds.has(warmupItemId)) continue;
				const weakGain = computeExpectedReadinessGain({
					nodeId: weakId,
					courseIds: weakPrimary ? [weakPrimary] : courseIdsForNode,
					currentR: weakR,
					projectedR: 0.9,
					outDegree: outDegreeByNode.get(weakId) ?? 1,
					directMilestones: directMilestonesByNode.get(weakId) ?? [],
					ancestorMilestones: ancestorMilestonesByNode.get(weakId) ?? [],
					courseById,
					activeConstraints,
					nowMs,
				});
				warmups.push({
					itemId: warmupItemId,
					nodeId: weakId,
					title: weakNode.name,
					courseId: weakPrimary,
					chapterId: chapterForNode(weakId, weakPrimary)?.chapterId,
					actionKind: "warmup_review",
					phase: "warmup",
					estimatedMinutes: WARMUP_REVIEW_MINUTES,
					expectedReadinessGain: weakGain.gain,
					priorityScore: +(weakGain.gain / WARMUP_REVIEW_MINUTES).toFixed(6),
					retrievability: +weakR.toFixed(4),
					isWarmupForNodeId: node.id,
					milestoneIds: weakGain.milestoneIds,
					reasons: ["prerequisite_decay_warmup"],
				});
			}
			const totalMinutes =
				primary.estimatedMinutes + warmups.reduce((sum, w) => sum + w.estimatedMinutes, 0);
			const totalGain =
				primary.expectedReadinessGain +
				warmups.reduce((sum, w) => sum + w.expectedReadinessGain, 0);
			const bundleScore = isLowEnergy
				? priorityScore
				: +(totalGain / Math.max(1, totalMinutes)).toFixed(6);
			bundles.push({
				primary,
				warmups,
				totalMinutes,
				totalGain,
				bundleScore,
				courseKey: courseId,
				obligation: false,
				...(chapter
					? {
							chapterOrder: chapter.order,
							chapterId: chapter.chapterId,
							...(nodeChapterIndex !== undefined
								? { nodeOrderInChapter: nodeChapterIndex }
								: {}),
					  }
					: {}),
			});
			bundledItemIds.add(primary.itemId);
		}
	}

	// 2. Candidate bundles for already-grounded due / at-risk / misconception nodes.
	interface PendingProbeTarget {
		id: string;
		name: string;
		statement: string;
		gain: number;
		milestoneIds: string[];
		retrievability: number;
	}
	interface PendingProbeGroup {
		courseId?: string;
		chapterId?: string;
		chapterTitle?: string;
		chapterOrder: number;
		targets: PendingProbeTarget[];
	}
	const pendingProbeGroups = new Map<string, PendingProbeGroup>();
	for (const node of [...nodeById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
		if (fringeNodeIds.has(node.id)) continue;
		// Supporting nodes assist a concept's derivation; they never own a queue slot.
		if (node.nodeRole === "supporting") continue;
		const courseIds = node.courseIds ?? [];
		if (!isNodeCourseEligible(courseIds)) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		const primaryCourseId = pickPrimaryCourseForNode(node.id, courseIds);
		if ((hasCourseCatalog || courseIds.length > 0) && !primaryCourseId) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		if (courseIds.length === 0 && isNodeDeferredAnywhere(deferredIndex, node.id)) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		if (isNodeExcludedFor(node.id, primaryCourseId)) continue;
		const chapter = chapterForNode(node.id, primaryCourseId);
		const state = lookupState(node.id, primaryCourseId);
		if (!state) continue;
		if (
			state.schedulingPolicy === "shadow_retired" ||
			state.schedulingPolicy === "dormant"
		) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		if (!isStateGrounded(state)) continue;
		const r = estimateStateRetrievability(state, nowMs);
		const course = primaryCourseId ? courseById.get(primaryCourseId) : undefined;
		const minBand = course?.targetRetentionBand[0] ?? 0.82;
		const isDue = state.fsrs.due > 0 && state.fsrs.due <= nowMs + MS_PER_DAY;
		const repairState = state.microRepair;
		const repairActive = repairState?.active === true;
		const repairDue = repairActive && repairState.dueAtMs !== null && repairState.dueAtMs <= nowMs;
		// A near-due FSRS review must not requeue a pending repair under another name.
		if (repairActive && !repairDue) continue;
		const needsExternalProbe =
			state.grounding === "externally_covered" &&
			state.tier === 0 &&
			state.fsrs.reps === 0;

		if (
			!isDue &&
			r >= minBand &&
			!repairDue &&
			!needsExternalProbe
		) {
			continue;
		}

		let actionKind: QueueActionKind;
		let estMinutes: number;
		const reasons: string[] = [];

		if (needsExternalProbe) {
			actionKind = "l2_probe";
			estMinutes = L2_PROBE_MINUTES;
			reasons.push("external_coverage_probe");
		} else if (repairDue) {
			actionKind = "micro_repair";
			estMinutes = 7;
			reasons.push(
				state.activeMisconceptions.length > 0 ? "active_misconception" : "unverified_regime",
				"micro_repair_due",
			);
			if (repairState?.highConfidence === true) {
				reasons.push("high_confidence_error_delayed_retest");
			}
		} else if (state.tier >= 1 && state.fsrs.reps >= 1) {
			actionKind = "practice_interleave";
			estMinutes = 8;
			reasons.push(isDue ? "fsrs_due" : "retention_below_band");
		} else {
			actionKind = "review_recall";
			estMinutes = 6;
			reasons.push(isDue ? "fsrs_due" : "retention_below_band");
		}

		const { gain, milestoneIds } = computeExpectedReadinessGain({
			nodeId: node.id,
			courseIds,
			currentR: r,
			projectedR: 0.92,
			outDegree: outDegreeByNode.get(node.id) ?? 0,
			directMilestones: directMilestonesByNode.get(node.id) ?? [],
			ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
			courseById,
			activeConstraints,
			nowMs,
		});

		if (actionKind === "l2_probe") {
			// A verified teaching gap is taught directly, never diagnosed again today.
			if (targetedTeachingNodeIds.has(node.id)) continue;
			const ownChapters = chaptersForNodeInCourse(node.id, primaryCourseId);
			const nonSkippedChapters = ownChapters.filter(
				(ch) => ch.materializationStatus !== "skipped",
			);
			if (ownChapters.length > 0 && nonSkippedChapters.length === 0) {
				continue;
			}
			const probeChapter = nonSkippedChapters[0] ?? chapter;
			const courseKey = primaryCourseId ?? "__general__";
			const chapterId = probeChapter?.chapterId;
			const groupKey = chapterId
				? `${courseKey}::chapter::${chapterId}`
				: `${courseKey}::node::${node.id}`;
			const existing = pendingProbeGroups.get(groupKey);
			const group: PendingProbeGroup =
				existing ?? {
					...(primaryCourseId ? { courseId: primaryCourseId } : {}),
					...(chapterId ? { chapterId } : {}),
					...(probeChapter?.title ? { chapterTitle: probeChapter.title } : {}),
					chapterOrder: probeChapter ? probeChapter.order : Number.POSITIVE_INFINITY,
					targets: [],
				};
			group.targets.push({
				id: node.id,
				name: node.name,
				statement:
					typeof node.statement === "string" && node.statement.trim()
						? node.statement
						: node.name,
				gain,
				milestoneIds,
				retrievability: r,
			});
			if (!existing) pendingProbeGroups.set(groupKey, group);
			continue;
		}

		const isReviewObligation = isDue || state.fsrs.state === 3;
		const repairBoost =
			actionKind === "micro_repair"
				? repairState?.highConfidence === true
					? 1.6
					: 1.25
				: 1.0;
		const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
			node,
			actionKind,
			gain * repairBoost,
			estMinutes,
			state,
		);
		if (deferredByEnergy) reasons.push("low_energy_suppressed");

		const primaryChapter = chapterForNode(node.id, primaryCourseId);
		const primaryChapterNodeIndex = chapterNodeIndex(primaryChapter, node.id);
		const groundedItemId = `q:${actionKind}:${node.id}`;
		if (excludedItemIds.has(groundedItemId) || bundledItemIds.has(groundedItemId)) continue;
		const primary: QueueItem = {
			itemId: groundedItemId,
			nodeId: node.id,
			title: node.name,
			courseId: primaryCourseId,
			chapterId: primaryChapter?.chapterId,
			actionKind,
			phase: "interleave_practice",
			estimatedMinutes: estMinutes,
			expectedReadinessGain: +(gain * repairBoost).toFixed(6),
			priorityScore,
			retrievability: +r.toFixed(4),
			milestoneIds,
			reasons,
			...(deferredByEnergy ? { deferredByEnergy: true } : {}),
		};

		bundles.push({
			primary,
			warmups: [],
			totalMinutes: estMinutes,
			totalGain: primary.expectedReadinessGain,
			bundleScore: priorityScore,
			courseKey: primaryCourseId ?? "__general__",
			obligation: isReviewObligation,
			...(actionKind === "micro_repair"
				? { highConfidenceRepair: repairState?.highConfidence === true }
				: {}),
			...(primaryChapter
				? {
						chapterOrder: primaryChapter.order,
						chapterId: primaryChapter.chapterId,
						...(primaryChapterNodeIndex !== undefined
							? { nodeOrderInChapter: primaryChapterNodeIndex }
							: {}),
				  }
				: {}),
		});
		bundledItemIds.add(primary.itemId);
	}

	// Build one integrated diagnostic per course/chapter (single-node chapters included).
	for (const group of pendingProbeGroups.values()) {
		const targets = [...group.targets]
			.filter(
				(target) =>
					!targetedTeachingNodeIds.has(target.id) &&
					!(group.courseId
						? isNodeExcludedInCourse(target.id, group.courseId)
						: isNodeExcludedAnywhere(target.id)),
			)
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		if (targets.length === 0) continue;
		const representative = targets[0]!;
		const totalGain = +targets
			.reduce((sum, target) => sum + target.gain, 0)
			.toFixed(6);
		const milestoneIds = [...new Set(targets.flatMap((target) => target.milestoneIds))];
		const baseScore = totalGain / Math.max(1, L2_PROBE_MINUTES);
		const priorityScore = +((isLowEnergy ? baseScore * 1.3 : baseScore)).toFixed(6);
		const courseKey = group.courseId ?? "__general__";
		const itemId = group.chapterId
			? `q:l2_probe:chapter:${courseKey}:${group.chapterId}`
			: `q:l2_probe:node:${courseKey}:${representative.id}`;
		if (completedProbeItemIds.has(itemId) || excludedItemIds.has(itemId)) continue;
		const title =
			typeof group.chapterTitle === "string" && group.chapterTitle.trim().length > 0
				? group.chapterTitle
				: representative.name;
		const primary: QueueItem = {
			itemId,
			nodeId: representative.id,
			title,
			...(group.courseId ? { courseId: group.courseId } : {}),
			...(group.chapterId ? { chapterId: group.chapterId } : {}),
			actionKind: "l2_probe",
			phase: "interleave_practice",
			estimatedMinutes: L2_PROBE_MINUTES,
			expectedReadinessGain: totalGain,
			priorityScore,
			retrievability: +representative.retrievability.toFixed(4),
			milestoneIds,
			reasons: ["external_coverage_probe"],
			probeTargets: targets.map((target) => ({
				id: target.id,
				name: target.name,
				statement: target.statement,
			})),
		};
		bundles.push({
			primary,
			warmups: [],
			totalMinutes: L2_PROBE_MINUTES,
			totalGain,
			bundleScore: priorityScore,
			courseKey,
			obligation: false,
			chapterOrder: group.chapterOrder,
			...(group.chapterId ? { chapterId: group.chapterId } : {}),
		});
		bundledItemIds.add(primary.itemId);
	}

	// 3. Budgeted knapsack selection: new teaching gets a ~50% target first
	//    (in course/chapter order, with prerequisite warmups), then obligations
	//    and practice/reviews, then optional probes, then any remaining capacity
	//    tops up new teaching. Caps are always based on the total day budget.
	const orderedBundles = orderBundlesForSelection(bundles);

	let remainingMinutes = normalAvailableMinutes;
	let repairUsedMinutes = 0;
	let probeUsedMinutes = 0;
	const probeCapMinutes = l2ProbeCapMinutes(normalBudgetMinutes);
	const priorProbeMinutes =
		new Set([...completedProbeItemIds, ...activeProbeItemIds]).size *
		L2_PROBE_MINUTES;
	const probeOrderByItemId = new Map<string, ProbeOrder>();
	for (const bundle of orderedBundles) {
		if (bundle.primary.actionKind !== "l2_probe") continue;
		const chapterId = bundle.chapterId ?? "";
		probeOrderByItemId.set(bundle.primary.itemId, {
			chapterOrder: bundle.chapterOrder ?? Number.POSITIVE_INFINITY,
			chapterId,
			nodeId: bundle.primary.nodeId,
			explicitlyExternallyCovered:
				chapterId.length > 0 &&
				explicitlyExternallyCoveredChapterKeys.has(
					`${bundle.courseKey}::${chapterId}`,
				),
		});
	}
	const courseUsedMinutes = new Map<string, number>();
	const scheduledNodeIds = new Set<string>();
	const encodeUnits: Array<{
		courseKey: string;
		priority: number;
		items: QueueItem[];
		chapterOrder?: number;
		chapterId?: string;
		targetedTeaching?: boolean;
	}> = [];
	const practiceItems: QueueItem[] = [];
	const slotCursors = slotWindows.map((slot) => ({
		start: slot.start,
		end: slot.end,
		courseId: slot.courseId,
		cursor: slot.start,
	}));
	const maxSlotLength = slotWindows.reduce(
		(max, slot) => Math.max(max, slot.end - slot.start),
		0,
	);
	const unplacedItems: UnplacedQueueItem[] = [];
	const itemsFitWindow = (
		items: QueueItem[],
		window: { courseId?: string },
	): boolean =>
		window.courseId === undefined ||
		items.every((item) => item.courseId === window.courseId);
	const findSlotFit = (
		items: QueueItem[],
		totalMinutes: number,
	): { place: boolean; slotIndex?: number; start?: number; reason?: string } => {
		if (!hasSlots) return { place: true };
		if (maxSlotLength === 0) {
			return { place: false, reason: "no_confirmed_slots" };
		}
		const index = slotCursors.findIndex(
			(slot) =>
				itemsFitWindow(items, slot) && slot.end - slot.cursor >= totalMinutes,
		);
		if (index !== -1) {
			return { place: true, slotIndex: index, start: slotCursors[index]!.cursor };
		}
		const primary = items[items.length - 1];
		if (primary?.actionKind === "new_encode" && maxSlotLength < 15) {
			return { place: false, reason: "short_slot_favors_review" };
		}
		if (slotMinutes < totalMinutes) {
			return { place: false, reason: "no_confirmed_slot_capacity" };
		}
		return { place: false, reason: "no_slot_fits_activity" };
	};

	type BundleSelectionOutcome =
		| { status: "selected"; netCost: number }
		| { status: "unplaced" | "skipped" };
	const attemptedBundleItemIds = new Set<string>();
	const trySelectBundle = (
		bundle: CandidateBundle,
		options: {
			retryAttempted?: boolean;
			budgetLimit?: number;
			suppressBudgetUnplaced?: boolean;
		} = {},
	): BundleSelectionOutcome => {
		const itemId = bundle.primary.itemId;
		if (excludedItemIds.has(itemId)) return { status: "skipped" };
		if (!options.retryAttempted && attemptedBundleItemIds.has(itemId)) {
			return { status: "skipped" };
		}
		attemptedBundleItemIds.add(itemId);
		const candidateNodeIds =
			bundle.primary.actionKind === "l2_probe" && bundle.primary.probeTargets?.length
				? bundle.primary.probeTargets.map((target) => target.id)
				: [bundle.primary.nodeId];
		if (bundle.primary.actionKind === "l2_probe") {
			if (candidateNodeIds.some((id) => targetedTeachingNodeIds.has(id))) {
				return { status: "skipped" };
			}
			if (
				candidateNodeIds.some((id) =>
					bundle.primary.courseId
						? isNodeExcludedInCourse(id, bundle.primary.courseId)
						: isNodeExcludedAnywhere(id),
				)
			) {
				return { status: "skipped" };
			}
			if (candidateNodeIds.some((id) => scheduledNodeIds.has(id))) {
				return { status: "skipped" };
			}
		} else {
			const isTargetedTeachingBundle =
				bundle.primary.actionKind === "new_encode" &&
				bundle.primary.reasons.includes("targeted_teaching");
			const completedProbeOverride =
				isTargetedTeachingBundle &&
				isCompletedProbeGapTarget(bundle.primary.nodeId, bundle.primary.courseId);
			const completedProbeRelease =
				bundle.primary.actionKind === "new_encode" &&
				!isTargetedTeachingBundle &&
				isCompletedProbeReleaseTarget(
					bundle.primary.nodeId,
					bundle.primary.courseId,
				);
			if (
				isNodeExcludedFor(bundle.primary.nodeId, bundle.primary.courseId) &&
				!completedProbeOverride &&
				!completedProbeRelease
			) {
				return { status: "skipped" };
			}
			if (scheduledNodeIds.has(bundle.primary.nodeId)) {
				return { status: "skipped" };
			}
		}

		const isAutoRepair = bundle.primary.actionKind === "micro_repair";
		if (isAutoRepair && repairUsedMinutes + bundle.primary.estimatedMinutes > repairCapMinutes) {
			unplacedItems.push({
				itemId: bundle.primary.itemId,
				title: bundle.primary.title,
				actionKind: bundle.primary.actionKind,
				estimatedMinutes: bundle.primary.estimatedMinutes,
				reason: "micro_repair_cap",
			});
			return { status: "unplaced" };
		}
		const isExternalProbe = bundle.primary.actionKind === "l2_probe";
		const isReservedActiveProbe =
			isExternalProbe && activeProbeItemIds.has(bundle.primary.itemId);
		if (
			isExternalProbe &&
			!isReservedActiveProbe &&
			priorProbeMinutes + probeUsedMinutes + bundle.primary.estimatedMinutes >
				probeCapMinutes
		) {
			unplacedItems.push({
				itemId: bundle.primary.itemId,
				title: bundle.primary.title,
				actionKind: bundle.primary.actionKind,
				estimatedMinutes: bundle.primary.estimatedMinutes,
				reason: "l2_probe_cap",
			});
			return { status: "unplaced" };
		}

		// Warmups for `new_encode` must precede the encoding item; if a weak premise
		// was already tentatively placed in `practiceItems`, promote it to a 5-min warmup.
		const eligibleWarmups = bundle.warmups.filter(
			(w) =>
				!excludedItemIds.has(w.itemId) &&
				!isNodeExcludedFor(w.nodeId, w.courseId),
		);
		const neededWarmups = eligibleWarmups.filter(
			(w) => !scheduledNodeIds.has(w.nodeId),
		);
		const promotedFromPractice: QueueItem[] = [];
		let refundedMinutes = 0;
		if (bundle.primary.actionKind === "new_encode") {
			for (const w of eligibleWarmups) {
				const pIdx = practiceItems.findIndex(
					(p) =>
						p.nodeId === w.nodeId &&
						!(p.actionKind === "l2_probe" && (p.probeTargets?.length ?? 0) > 1),
				);
				if (pIdx !== -1) {
					const removed = practiceItems[pIdx]!;
					promotedFromPractice.push(removed);
					refundedMinutes += removed.estimatedMinutes;
					if (!neededWarmups.some((nw) => nw.nodeId === w.nodeId)) {
						neededWarmups.push(w);
					}
				}
			}
		}

		const netCost =
			bundle.primary.estimatedMinutes +
			neededWarmups.reduce((s, w) => s + w.estimatedMinutes, 0) -
			refundedMinutes;

		const bundleItems = [...neededWarmups, bundle.primary];
		const placement = findSlotFit(bundleItems, netCost);
		if (!placement.place) {
			unplacedItems.push({
				itemId: bundle.primary.itemId,
				title: bundle.primary.title,
				actionKind: bundle.primary.actionKind,
				estimatedMinutes: bundle.primary.estimatedMinutes,
				reason: placement.reason ?? "no_slot_fits_activity",
			});
			return { status: "unplaced" };
		}

		const budgetLimit = Math.min(
			remainingMinutes,
			Math.max(0, options.budgetLimit ?? remainingMinutes),
		);
		if (netCost > budgetLimit) {
			if (!options.suppressBudgetUnplaced && budgetLimit > 0) {
				unplacedItems.push({
					itemId: bundle.primary.itemId,
					title: bundle.primary.title,
					actionKind: bundle.primary.actionKind,
					estimatedMinutes: bundle.primary.estimatedMinutes,
					reason: "budget_exhausted",
				});
			}
			return { status: "unplaced" };
		}

		// Respect per-course daily cap constraints.
		const cid = bundle.primary.courseId;
		if (cid && courseMinuteCaps.has(cid)) {
			const cap = courseMinuteCaps.get(cid)!;
			const used = courseUsedMinutes.get(cid) ?? 0;
			let sameCourseRefund = 0;
			for (const removed of promotedFromPractice) {
				if (removed.courseId === cid) sameCourseRefund += removed.estimatedMinutes;
			}
			if (
				used -
					sameCourseRefund +
					bundle.primary.estimatedMinutes +
					neededWarmups
						.filter((w) => w.courseId === cid)
						.reduce((s, w) => s + w.estimatedMinutes, 0) >
				cap
			) {
				return { status: "skipped" };
			}
		}

		if (hasSlots && placement.slotIndex !== undefined) {
			const slot = slotCursors[placement.slotIndex]!;
			let itemSlotStart = placement.start ?? slot.cursor;
			for (const item of bundleItems) {
				const start = itemSlotStart;
				const end = start + item.estimatedMinutes;
				item.slot = {
					start: formatClockMinutes(start),
					end: formatClockMinutes(end),
				};
				itemSlotStart = end;
			}
			slot.cursor += netCost;
		}

		for (const removed of promotedFromPractice) {
			const idx = practiceItems.indexOf(removed);
			if (idx !== -1) practiceItems.splice(idx, 1);
			if (removed.courseId) {
				courseUsedMinutes.set(
					removed.courseId,
					Math.max(0, (courseUsedMinutes.get(removed.courseId) ?? 0) - removed.estimatedMinutes),
				);
			}
		}

		for (const w of neededWarmups) {
			scheduledNodeIds.add(w.nodeId);
			if (w.courseId) {
				courseUsedMinutes.set(
					w.courseId,
					(courseUsedMinutes.get(w.courseId) ?? 0) + w.estimatedMinutes,
				);
			}
		}
		if (bundle.primary.actionKind === "new_encode") {
			scheduledNodeIds.add(bundle.primary.nodeId);
			encodeUnits.push({
				courseKey: bundle.courseKey,
				priority: bundle.bundleScore,
				items: [...neededWarmups, bundle.primary],
				...(bundle.chapterOrder !== undefined
					? { chapterOrder: bundle.chapterOrder }
					: {}),
				...(bundle.chapterId !== undefined
					? { chapterId: bundle.chapterId }
					: {}),
				...(bundle.primary.reasons.includes("targeted_teaching")
					? { targetedTeaching: true }
					: {}),
			});
		} else {
			scheduledNodeIds.add(bundle.primary.nodeId);
			if (isExternalProbe) {
				for (const nodeId of candidateNodeIds) scheduledNodeIds.add(nodeId);
			}
			practiceItems.push(bundle.primary);
		}

		remainingMinutes -= netCost;
		if (isAutoRepair) repairUsedMinutes += bundle.primary.estimatedMinutes;
		if (isExternalProbe && !isReservedActiveProbe) {
			probeUsedMinutes += bundle.primary.estimatedMinutes;
		}
		if (cid) {
			courseUsedMinutes.set(
				cid,
				(courseUsedMinutes.get(cid) ?? 0) + bundle.primary.estimatedMinutes,
			);
		}
		for (let i = unplacedItems.length - 1; i >= 0; i -= 1) {
			if (
				unplacedItems[i]!.itemId === itemId &&
				unplacedItems[i]!.reason === "budget_exhausted"
			) {
				unplacedItems.splice(i, 1);
			}
		}
		return { status: "selected", netCost };
	};

	const selectedBundleItemIds = new Set<string>();
	const newBundles = orderedBundles.filter(
		(bundle) => bundle.primary.actionKind === "new_encode",
	);
	const otherBundles = orderedBundles.filter(
		(bundle) => bundle.primary.actionKind !== "new_encode",
	);
	const newTeachingTargetMinutes = Math.ceil(normalAvailableMinutes * 0.5);
	let newTeachingMinutes = 0;
	const runBundle = (bundle: CandidateBundle): BundleSelectionOutcome => {
		const outcome = trySelectBundle(bundle);
		if (outcome.status === "selected") {
			selectedBundleItemIds.add(bundle.primary.itemId);
		}
		return outcome;
	};

	// First pass: prioritized continuous new teaching (course/chapter order and
	// prerequisite warmups) up to the ~50% target.
	for (const bundle of newBundles) {
		if (newTeachingMinutes >= newTeachingTargetMinutes) break;
		if (remainingMinutes <= 0 && practiceItems.length === 0) break;
		const outcome = runBundle(bundle);
		if (outcome.status === "selected") newTeachingMinutes += outcome.netCost;
	}
	// Obligations and practice/reviews next, then probes (existing bucket order).
	for (const bundle of otherBundles) {
		if (remainingMinutes <= 0 && practiceItems.length === 0) break;
		runBundle(bundle);
	}
	// If capacity remains after everything else, top up with more new teaching so
	// a day with only new material still uses the available budget.
	for (const bundle of newBundles) {
		if (selectedBundleItemIds.has(bundle.primary.itemId)) continue;
		if (attemptedBundleItemIds.has(bundle.primary.itemId)) continue;
		if (remainingMinutes <= 0 && practiceItems.length === 0) break;
		const outcome = runBundle(bundle);
		if (outcome.status === "selected") newTeachingMinutes += outcome.netCost;
	}

	// Any unused normal capacity is available after the normal plan; the reserved
	// explicit-extra portion is included in `availableMinutes` but not in
	// `normalAvailableMinutes`, so ordinary work could not consume it.
	const ordinaryUsedMinutes = normalAvailableMinutes - remainingMinutes;
	remainingMinutes = Math.max(0, availableMinutes - ordinaryUsedMinutes);

	// 3b. Extra plan: explicit learner extension gets its reserved portion first,
	//     then allocates matching work for the requested course/preference.
	if (extraPlan) {
		const requestedExtra = requestedExtraMinutes;
		const preference = extraPlan.preference;
		const preferredCourseId =
			typeof extraPlan.courseId === "string" && extraPlan.courseId.trim().length > 0
				? extraPlan.courseId.trim()
				: undefined;
		let preferredCourseAllowed = true;
		if (preferredCourseId) {
			if (blockedCourseIds.has(preferredCourseId)) preferredCourseAllowed = false;
			if (hasCourseCatalog) {
				const preferred = courseById.get(preferredCourseId);
				if (!preferred || !isCourseSchedulable(preferred)) preferredCourseAllowed = false;
			}
		}
		let extraRemaining = preferredCourseAllowed
			? Math.min(remainingMinutes, requestedExtra)
			: 0;
		let extraTeachingSelected = false;
		let extraPracticeSelected = false;

		const markExtraTeaching = (bundle: CandidateBundle): void => {
			if (!bundle.primary.reasons.includes("extra_plan")) {
				bundle.primary.reasons.push("extra_plan");
			}
			const reason = `extra_${preference}_teaching`;
			if (!bundle.primary.reasons.includes(reason)) {
				bundle.primary.reasons.push(reason);
			}
		};

		// Real new teaching bundles (new_encode, including targeted teaching) for
		// explicit repair requests and as an auto fallback when practice has no
		// candidate; explicit new requests select only genuinely new teaching.
		const selectExtraNewTeaching = (
			mode: "all" | "targeted" | "non_targeted",
		): void => {
			if (!preferredCourseAllowed || extraRemaining <= 0) return;
			for (const bundle of newBundles) {
				if (extraRemaining <= 0) break;
				if (bundle.primary.actionKind !== "new_encode") continue;
				const targeted = bundle.primary.reasons.includes("targeted_teaching");
				if (mode === "targeted" && !targeted) continue;
				if (mode === "non_targeted" && targeted) continue;
				if (preferredCourseId && bundle.primary.courseId !== preferredCourseId) {
					continue;
				}
				if (selectedBundleItemIds.has(bundle.primary.itemId)) continue;
				if (scheduledNodeIds.has(bundle.primary.nodeId)) continue;
				const outcome = trySelectBundle(bundle, {
					retryAttempted: true,
					budgetLimit: extraRemaining,
					suppressBudgetUnplaced: true,
				});
				if (outcome.status === "selected") {
					selectedBundleItemIds.add(bundle.primary.itemId);
					markExtraTeaching(bundle);
					extraTeachingSelected = true;
					extraRemaining -= outcome.netCost;
				}
			}
		};

		if (preference === "new") {
			selectExtraNewTeaching("non_targeted");
		} else if (preference === "repair") {
			selectExtraNewTeaching("targeted");
		}

		if (preference !== "new" && extraRemaining >= 8 && preferredCourseAllowed) {
			interface ExtraCandidate {
				node: SchedulableNode;
				courseId?: string;
				state: DerivedNodeState;
				r: number;
				gain: number;
				milestoneIds: string[];
				priorityScore: number;
				deferredByEnergy: boolean;
				rank: number;
				chapterId?: string;
				chapterOrder?: number;
				nodeOrderInChapter?: number;
			}
			const extraCandidates: ExtraCandidate[] = [];
			for (const node of [...nodeById.values()].sort((a, b) =>
				a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
			)) {
				if (node.nodeRole === "supporting") continue;
				if (scheduledNodeIds.has(node.id)) continue;
				if (targetedTeachingNodeIds.has(node.id)) continue;
				const extraItemId = `q:practice_interleave:${node.id}`;
				if (excludedItemIds.has(extraItemId)) continue;
				const courseIdsForNode = node.courseIds ?? [];
				let courseId: string | undefined;
				if (preferredCourseId) {
					const inPreferred =
						courseIdsForNode.includes(preferredCourseId) ||
						(chaptersByNodeId.get(node.id) ?? []).some(
							(ch) => ch.courseId === preferredCourseId,
						);
					if (!inPreferred) continue;
					courseId = preferredCourseId;
				} else {
					courseId = pickPrimaryCourseForNode(node.id, courseIdsForNode);
					if ((hasCourseCatalog || courseIdsForNode.length > 0) && !courseId) continue;
				}
				if (courseId) {
					if (hasCourseCatalog) {
						const course = courseById.get(courseId);
						if (!course || !isCourseSchedulable(course)) continue;
					}
					if (
						blockedCourseIds.has(courseId) ||
						isNodeExcludedInCourse(node.id, courseId) ||
						isNodeDeferredInCourse(deferredIndex, node.id, courseId)
					) {
						continue;
					}
				} else if (
					isNodeExcludedAnywhere(node.id) ||
					(courseIdsForNode.length === 0 &&
						isNodeDeferredAnywhere(deferredIndex, node.id))
				) {
					continue;
				}
				const state = lookupState(node.id, courseId);
				if (!state || !isStateGrounded(state)) continue;
				if (
					state.schedulingPolicy === "shadow_retired" ||
					state.schedulingPolicy === "dormant"
				) {
					continue;
				}
				if (
					state.grounding === "externally_covered" &&
					state.tier === 0 &&
					state.fsrs.reps === 0
				) {
					continue;
				}
				if (state.microRepair?.active) continue;
				const chapter = chapterForNode(node.id, courseId);
				const nodeChapterIndex = chapterNodeIndex(chapter, node.id);
				const r = estimateStateRetrievability(state, nowMs);
				const courseIdsForGain = courseId
					? [courseId]
					: (node.courseIds ?? []);
				const { gain, milestoneIds } = computeExpectedReadinessGain({
					nodeId: node.id,
					courseIds: courseIdsForGain,
					currentR: r,
					projectedR: 0.92,
					outDegree: outDegreeByNode.get(node.id) ?? 0,
					directMilestones: directMilestonesByNode.get(node.id) ?? [],
					ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
					courseById,
					activeConstraints,
					nowMs,
				});
				const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
					node,
					"practice_interleave",
					gain,
					8,
					state,
				);
				let preferenceMultiplier = 1;
				if (preference === "auto") {
					preferenceMultiplier = 1 + 0.5 * Math.max(0, 1 - r);
				} else if (preference === "repair") {
					const misconceptionBoost = state.activeMisconceptions.length > 0 ? 2.5 : 1;
					preferenceMultiplier =
						misconceptionBoost * (1 + Math.max(0, 0.85 - r) * 2);
				} else if (preference === "exam") {
					const linked = [
						...(directMilestonesByNode.get(node.id) ?? []),
						...(ancestorMilestonesByNode.get(node.id) ?? []),
					];
					let nearestDays: number | null = null;
					for (const milestone of linked) {
						if (courseId && milestone.courseId !== courseId) continue;
						const dueMs = Date.parse(milestone.dueDate);
						if (!Number.isFinite(dueMs)) continue;
						const days = Math.max(0.25, (dueMs - nowMs) / MS_PER_DAY);
						if (nearestDays === null || days < nearestDays) nearestDays = days;
					}
					preferenceMultiplier =
						nearestDays === null ? 0.1 : 1 + 3 * Math.exp(-nearestDays / 14);
				}
				const rank = +(priorityScore * preferenceMultiplier).toFixed(6);
				extraCandidates.push({
					node,
					courseId,
					state,
					r,
					gain,
					milestoneIds,
					priorityScore,
					deferredByEnergy,
					rank,
					chapterId: chapter?.chapterId,
					...(chapter?.order !== undefined
						? { chapterOrder: chapter.order }
						: {}),
					...(nodeChapterIndex !== undefined
						? { nodeOrderInChapter: nodeChapterIndex }
						: {}),
				});
			}
			extraCandidates.sort((a, b) => {
				const rankDiff = b.rank - a.rank;
				if (rankDiff !== 0) return rankDiff;
				const aChapterOrder = a.chapterOrder ?? Number.POSITIVE_INFINITY;
				const bChapterOrder = b.chapterOrder ?? Number.POSITIVE_INFINITY;
				if (aChapterOrder !== bChapterOrder) return aChapterOrder - bChapterOrder;
				const aChapter = a.chapterId ?? "";
				const bChapter = b.chapterId ?? "";
				if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
				const aNodeOrder = a.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
				const bNodeOrder = b.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
				if (aNodeOrder !== bNodeOrder) return aNodeOrder - bNodeOrder;
				return a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0;
			});
			let orderedExtraCandidates = extraCandidates;
			if (preference === "mixed" && extraCandidates.length > 1) {
				const groups = new Map<string, ExtraCandidate[]>();
				for (const candidate of extraCandidates) {
					const key = `${candidate.courseId ?? ""}::${candidate.chapterId ?? ""}`;
					const list = groups.get(key);
					if (list) list.push(candidate);
					else groups.set(key, [candidate]);
				}
				const groupKeys = [...groups.keys()].sort((a, b) =>
					a < b ? -1 : a > b ? 1 : 0,
				);
				const mixed: ExtraCandidate[] = [];
				let offset = 0;
				let added = true;
				while (added) {
					added = false;
					for (const key of groupKeys) {
						const list = groups.get(key)!;
						if (offset < list.length) {
							mixed.push(list[offset]!);
							added = true;
						}
					}
					offset += 1;
				}
				orderedExtraCandidates = mixed;
			}
			for (const candidate of orderedExtraCandidates) {
				if (extraRemaining < 8) break;
				if (scheduledNodeIds.has(candidate.node.id)) continue;
				const itemId = `q:practice_interleave:${candidate.node.id}`;
				if (excludedItemIds.has(itemId)) continue;
				const cid = candidate.courseId;
				if (cid && courseMinuteCaps.has(cid)) {
					const cap = courseMinuteCaps.get(cid)!;
					const used = courseUsedMinutes.get(cid) ?? 0;
					if (used + 8 > cap) continue;
				}
				const primary: QueueItem = {
					itemId,
					nodeId: candidate.node.id,
					title: candidate.node.name,
					courseId: cid,
					chapterId: candidate.chapterId,
					actionKind: "practice_interleave",
					phase: "interleave_practice",
					estimatedMinutes: 8,
					expectedReadinessGain: candidate.gain,
					priorityScore: candidate.priorityScore,
					retrievability: +candidate.r.toFixed(4),
					milestoneIds: candidate.milestoneIds,
					reasons: [
						"extra_plan",
						`extra_${preference}_practice`,
						...(candidate.deferredByEnergy ? ["low_energy_suppressed"] : []),
					],
					...(candidate.deferredByEnergy ? { deferredByEnergy: true } : {}),
				};
				const placement = findSlotFit([primary], 8);
				if (!placement.place) {
					unplacedItems.push({
						itemId,
						title: primary.title,
						actionKind: primary.actionKind,
						estimatedMinutes: primary.estimatedMinutes,
						reason: placement.reason ?? "no_slot_fits_activity",
					});
					continue;
				}
				if (hasSlots && placement.slotIndex !== undefined) {
					const slot = slotCursors[placement.slotIndex]!;
					const start = placement.start ?? slot.cursor;
					primary.slot = {
						start: formatClockMinutes(start),
						end: formatClockMinutes(start + 8),
					};
					slot.cursor += 8;
				}
				practiceItems.push(primary);
				scheduledNodeIds.add(candidate.node.id);
				extraPracticeSelected = true;
				remainingMinutes -= 8;
				extraRemaining -= 8;
				if (cid) {
					courseUsedMinutes.set(cid, (courseUsedMinutes.get(cid) ?? 0) + 8);
				}
			}
		}

		if (preference === "auto" && extraRemaining > 0) {
			selectExtraNewTeaching("all");
		} else if (
			preference === "repair" &&
			!extraTeachingSelected &&
			!extraPracticeSelected &&
			extraRemaining > 0
		) {
			selectExtraNewTeaching("all");
		}
	}

	// 4. Sequence: keep each course's warmups, encoding, probes and practice/reviews
	//    in one continuous block. Manual mixed practice is a separate surface.
	const items = orderQueueItemsIntoCourseBlocks({
		encodeUnits,
		practiceItems,
		probeOrderByItemId,
		isLowEnergy,
	});

	const totalMinutes = items.reduce((sum, item) => sum + item.estimatedMinutes, 0);

	return {
		items,
		totalMinutes,
		budgetMinutes,
		rawBudgetMinutes,
		remainingMinutes: Math.max(0, budgetMinutes - usedMinutes - totalMinutes),
		energyLevel: energy,
		blockedByConstraints: [...new Set(blockedByConstraints)],
		budgetAssumption: resolution.assumption,
		slotMinutes,
		unplacedItems,
		outerFringeCount: fringe.fringeNodes.length,
		skippedNodeIds: [...new Set(skippedNodeIds)].sort(),
		deadlineRisk,
		microRepairCapMinutes: repairCapMinutes,
		microRepairMinutes: repairUsedMinutes,
		generalMinutesLeft: Math.max(0, Math.min(budgetMinutes - usedMinutes - totalMinutes, hasSlots
			? slotCursors.reduce((sum, slot) => sum + (slot.courseId ? 0 : slot.end - slot.cursor), 0)
			: budgetMinutes)),
		nextChapters,
	};
}
