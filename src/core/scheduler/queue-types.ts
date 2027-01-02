/**
 * Shared leaf types and constants for the daily queue solver modules.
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
import type { BudgetAssumption, DayBudgetResolution } from "./budget.ts";
import type { NodeStateLookup } from "./outer-fringe.ts";
import type { EnergyLevel } from "./readiness-scoring.ts";
import type { TimeSlot } from "./slot-windows.ts";

export const MS_PER_DAY = 86_400_000;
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

export type ApplyEnergyAndPriorityFn = (
	node: SchedulableNode,
	actionKind: QueueActionKind,
	baseGain: number,
	minutes: number,
	state?: DerivedNodeState,
) => { priorityScore: number; deferredByEnergy: boolean };
