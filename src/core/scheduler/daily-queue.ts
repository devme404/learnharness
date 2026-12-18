/**
 * Unified MPC Daily Queue Solver (Cognitive Harness 2.0, §3.3).
 *
 * Ranks candidate learning actions using the single scheduling currency:
 *   Priority(a) = E[ΔMilestoneReadiness(a)] / E[Minutes(a)]
 *
 * Enforces:
 *  - Prerequisite decay warmup: inserts a 5-minute `warmup_review` immediately
 *    before a `new_encode` item when any prerequisite has R < 0.75.
 *  - Encoding interference isolation: groups `new_encode` items contiguously by course.
 *  - Practice cross-course interleaving: alternates practice/review items across courses.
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
}

export function normalizeEnergyLevel(energy: EnergyLevel | undefined): number {
	if (typeof energy === "number" && Number.isFinite(energy)) {
		return Math.min(1, Math.max(0, energy));
	}
	if (energy === "low") return 0.25;
	if (energy === "high") return 1.0;
	return 0.7;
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

function interleavePracticeItems(items: QueueItem[]): QueueItem[] {
	if (items.length <= 2) return [...items];
	const remaining = [...items].sort((a, b) =>
		b.priorityScore !== a.priorityScore
			? b.priorityScore - a.priorityScore
			: a.nodeId < b.nodeId
				? -1
				: a.nodeId > b.nodeId
					? 1
					: 0,
	);
	const ordered: QueueItem[] = [];
	let lastCourse: string | undefined;

	while (remaining.length > 0) {
		// Pick the highest-priority item whose course differs from `lastCourse` when possible.
		let pickIdx = remaining.findIndex((item) => (item.courseId ?? "__none__") !== lastCourse);
		if (pickIdx === -1) pickIdx = 0;
		const [picked] = remaining.splice(pickIdx, 1);
		ordered.push(picked!);
		lastCourse = picked!.courseId ?? "__none__";
	}

	return ordered;
}

function groupEncodingBundles(
	encodeUnits: Array<{ courseKey: string; priority: number; items: QueueItem[] }>,
): QueueItem[] {
	if (encodeUnits.length === 0) return [];
	const byCourse = new Map<string, { maxPriority: number; items: QueueItem[] }>();
	for (const unit of encodeUnits) {
		const existing = byCourse.get(unit.courseKey);
		if (existing) {
			existing.maxPriority = Math.max(existing.maxPriority, unit.priority);
			existing.items.push(...unit.items);
		} else {
			byCourse.set(unit.courseKey, {
				maxPriority: unit.priority,
				items: [...unit.items],
			});
		}
	}

	// Keep each course's encoding block contiguous to avoid cross-course encoding interference.
	const blocks = [...byCourse.entries()].sort((a, b) =>
		b[1].maxPriority !== a[1].maxPriority
			? b[1].maxPriority - a[1].maxPriority
			: a[0] < b[0]
				? -1
				: a[0] > b[0]
					? 1
					: 0,
	);
	return blocks.flatMap(([, block]) => block.items);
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
	const budgetMinutes = hasSlots
		? Math.min(resolution.minutes, slotMinutes)
		: resolution.minutes;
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

	const chaptersByNodeId = new Map<string, NaturalChapter[]>();
	for (const ch of chapters) {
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

	const chapterForNode = (nodeId: string, courseId: string | undefined): NaturalChapter | undefined => {
		if (!courseId) return undefined;
		const own = (chaptersByNodeId.get(nodeId) ?? [])
			.filter((ch) => ch.courseId === courseId)
			.sort((a, b) => a.order - b.order || a.chapterId.localeCompare(b.chapterId));
		if (own.length === 0) return undefined;
		const currentId = courseById.get(courseId)?.currentChapterId;
		const current = currentId ? own.find((ch) => ch.chapterId === currentId) : undefined;
		if (current) return current;
		return own.length === 1 ? own[0] : undefined;
	};

	const deferredIndex = buildDeferredNodeIndex(
		input.deferredNodeIdsByCourse,
		tombstones,
	);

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

	const pickPrimaryCourseForNode = (
		nodeId: string,
		courseIds: ReadonlyArray<string>,
	): string | undefined => {
		if (courseIds.length === 0) return undefined;
		const eligible = [...new Set(courseIds)]
			.filter((cid) => {
				if (blockedCourseIds.has(cid) || isNodeDeferredInCourse(deferredIndex, nodeId, cid)) {
					return false;
				}
				if (!hasCourseCatalog) return true;
				const c = courseById.get(cid);
				return c ? isCourseSchedulable(c) : false;
			})
			.sort();
		if (eligible.length === 0) return undefined;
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
	for (const node of nodeById.values()) {
		const primary = pickPrimaryCourseForNode(node.id, node.courseIds ?? []);
		if (primary) primaryCourseByNode.set(node.id, primary);
		if (hasCourseCatalog && !primary) continue;
		nodeForFringe.push(node);
	}

	const fringe = computeOuterFringe({
		nodes: nodeForFringe,
		chains: input.chains,
		tombstones,
		states: stateLookup,
		primaryCourseByNode,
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
		const primaryCourseId = pickPrimaryCourseForNode(node.id, courseIds);
		if (hasCourseCatalog && !primaryCourseId) {
			skippedNodeIds.push(node.id);
			continue;
		}
		if (globalFreezeNew || (primaryCourseId && frozenNewCourseIds.has(primaryCourseId))) {
			continue;
		}

		const chapter = chapterForNode(node.id, primaryCourseId);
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
			itemId: `q:new_encode:${node.id}`,
			nodeId: node.id,
			title: node.name,
			courseId: primaryCourseId,
			chapterId: chapter?.chapterId,
			actionKind: "new_encode",
			phase: "encode",
			estimatedMinutes: estMinutes,
			expectedReadinessGain: gain,
			priorityScore,
			retrievability: 0,
			milestoneIds,
			reasons: ["outer_fringe_ready", ...(deferredByEnergy ? ["low_energy_suppressed"] : [])],
			...(deferredByEnergy ? { deferredByEnergy: true } : {}),
		};

		const warmups: QueueItem[] = [];
		for (const weakId of fNode.weakPremiseIds) {
			const weakNode = nodeById.get(weakId);
			if (!weakNode) continue;
			const weakCourseIds = weakNode.courseIds ?? [];
			const weakPrimary = pickPrimaryCourseForNode(weakId, weakCourseIds);
			if ((hasCourseCatalog || weakCourseIds.length > 0) && !weakPrimary) continue;
			if (weakCourseIds.length === 0 && isNodeDeferredAnywhere(deferredIndex, weakId)) {
				continue;
			}
			const weakState = lookupState(weakId, weakPrimary);
			if (weakState?.schedulingPolicy === "shadow_retired" || weakState?.microRepair?.active) continue;
			const weakR = estimateStateRetrievability(weakState, nowMs);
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
				itemId: `q:warmup:${weakId}:for:${node.id}`,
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
		});
	}

	// 2. Candidate bundles for already-grounded due / at-risk / misconception nodes.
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
			estMinutes = 6;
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

		const isReviewObligation =
			actionKind !== "l2_probe" && (isDue || state.fsrs.state === 3);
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

		const primary: QueueItem = {
			itemId: `q:${actionKind}:${node.id}`,
			nodeId: node.id,
			title: node.name,
			courseId: primaryCourseId,
			chapterId: chapterForNode(node.id, primaryCourseId)?.chapterId,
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
		});
	}

	// 3. Budgeted knapsack selection: due/relearning obligations are selected
	//    before optional probes/new work within the same budget, slot and course
	//    constraints, then each group keeps unified Priority(a) ordering.
	bundles.sort((a, b) => {
		if (a.obligation !== b.obligation) return a.obligation ? -1 : 1;
		if (!!a.highConfidenceRepair !== !!b.highConfidenceRepair) {
			return a.highConfidenceRepair ? -1 : 1;
		}
		return b.bundleScore !== a.bundleScore
			? b.bundleScore - a.bundleScore
			: a.primary.nodeId < b.primary.nodeId
				? -1
				: a.primary.nodeId > b.primary.nodeId
					? 1
					: 0;
	});

	let remainingMinutes = budgetMinutes;
	let repairUsedMinutes = 0;
	const courseUsedMinutes = new Map<string, number>();
	const scheduledWarmupNodeIds = new Set<string>();
	const encodeUnits: Array<{ courseKey: string; priority: number; items: QueueItem[] }> = [];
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

	for (const bundle of bundles) {
		if (remainingMinutes <= 0 && practiceItems.length === 0) break;
		if (
			bundle.primary.actionKind !== "new_encode" &&
			scheduledWarmupNodeIds.has(bundle.primary.nodeId)
		) {
			continue;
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
			continue;
		}

		// Warmups for `new_encode` must precede the encoding item; if a weak premise
		// was already tentatively placed in `practiceItems`, promote it to a 5-min warmup.
		const neededWarmups = bundle.warmups.filter((w) => !scheduledWarmupNodeIds.has(w.nodeId));
		const promotedFromPractice: QueueItem[] = [];
		let refundedMinutes = 0;
		if (bundle.primary.actionKind === "new_encode") {
			for (const w of bundle.warmups) {
				const pIdx = practiceItems.findIndex((p) => p.nodeId === w.nodeId);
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
			continue;
		}

		if (netCost > remainingMinutes) {
			if (remainingMinutes > 0) {
				unplacedItems.push({
					itemId: bundle.primary.itemId,
					title: bundle.primary.title,
					actionKind: bundle.primary.actionKind,
					estimatedMinutes: bundle.primary.estimatedMinutes,
					reason: "budget_exhausted",
				});
			}
			continue;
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
			if (used - sameCourseRefund + bundle.primary.estimatedMinutes + neededWarmups.filter((w) => w.courseId === cid).reduce((s, w) => s + w.estimatedMinutes, 0) > cap) {
				continue;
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
			scheduledWarmupNodeIds.add(w.nodeId);
			if (w.courseId) {
				courseUsedMinutes.set(
					w.courseId,
					(courseUsedMinutes.get(w.courseId) ?? 0) + w.estimatedMinutes,
				);
			}
		}
		if (bundle.primary.actionKind === "new_encode") {
			encodeUnits.push({
				courseKey: bundle.courseKey,
				priority: bundle.bundleScore,
				items: [...neededWarmups, bundle.primary],
			});
		} else {
			scheduledWarmupNodeIds.add(bundle.primary.nodeId);
			practiceItems.push(bundle.primary);
		}

		remainingMinutes -= netCost;
		if (isAutoRepair) repairUsedMinutes += bundle.primary.estimatedMinutes;
		if (cid) {
			courseUsedMinutes.set(
				cid,
				(courseUsedMinutes.get(cid) ?? 0) + bundle.primary.estimatedMinutes,
			);
		}
	}

	// 4. Sequence: encoding blocks grouped per course (interference isolation)
	//    vs practice/review items interleaved across courses.
	const orderedEncode = groupEncodingBundles(encodeUnits);
	const orderedPractice = interleavePracticeItems(practiceItems);

	const items = isLowEnergy
		? [...orderedPractice, ...orderedEncode]
		: [...orderedEncode, ...orderedPractice];

	const totalMinutes = items.reduce((sum, item) => sum + item.estimatedMinutes, 0);

	return {
		items,
		totalMinutes,
		budgetMinutes,
		rawBudgetMinutes,
		remainingMinutes: Math.max(0, budgetMinutes - totalMinutes),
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
		generalMinutesLeft: Math.max(0, Math.min(budgetMinutes - totalMinutes, hasSlots
			? slotCursors.reduce((sum, slot) => sum + (slot.courseId ? 0 : slot.end - slot.cursor), 0)
			: budgetMinutes)),
	};
}
