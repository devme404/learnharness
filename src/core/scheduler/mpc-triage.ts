/**
 * 14–28 Day MPC Horizon Feasibility Simulator & Triage Proposal Generator
 * (Cognitive Harness 2.0, §3.3).
 *
 * Rolls the daily queue forward over a 14–28 day window. When full milestone
 * coverage is infeasible under the budget/blackout constraints, emits a
 * deterministic `TriageProposal` that suspends low-out-degree peripheral nodes
 * while protecting high-out-degree conceptual hubs.
 */

import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
	SchedulePatch,
	SchedulePatchOp,
	Term,
} from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import type { GraphChain } from "../contracts/graph.ts";
import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import { applySchedulePatch, isCourseSchedulable } from "../curriculum/model.ts";
import { createInitialDerivedNodeState } from "../epistemic/replay.ts";
import { createInitialMicroRepairState } from "../epistemic/micro-repair.ts";
import { learningDateIso } from "../learning-date.ts";
import { foldSccEquivalenceCliques } from "../hypergraph/scc.ts";
import { collectRetiredNodeIds, resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import {
	addBusinessDays,
	businessDayStartMs,
	resolveDayBudget,
	resolveTermBudget,
	type BudgetAssumption,
	type DayBudgetResolution,
} from "./budget.ts";
import {
	buildDeferredNodeIndex,
	isNodeDeferredAnywhere,
	isNodeDeferredInCourse,
} from "./deferrals.ts";
import {
	DEFAULT_DAILY_BUDGET_MINUTES,
	effectiveSlotMinutes,
	solveDailyQueue,
	type EnergyLevel,
	type QueueItem,
	type SchedulableNode,
	type TimeSlot,
} from "./daily-queue.ts";
import {
	estimateStateRetrievability,
	isStateGrounded,
	lookupNodeState,
	type NodeStateLookup,
} from "./outer-fringe.ts";

const MS_PER_DAY = 86_400_000;
export const MIN_MPC_HORIZON_DAYS = 14;
export const MAX_MPC_HORIZON_DAYS = 28;
export const DEFAULT_MPC_HORIZON_DAYS = 21;

export interface MpcSimulationInput {
	nodes: ReadonlyArray<SchedulableNode>;
	chains: ReadonlyArray<Pick<GraphChain, "id" | "premises" | "conclusion">>;
	states?: NodeStateLookup;
	courseStates?: Readonly<Record<string, NodeStateLookup>>;
	terms?: ReadonlyArray<Term>;
	courses?: ReadonlyArray<CourseScope>;
	chapters?: ReadonlyArray<NaturalChapter>;
	milestones?: ReadonlyArray<Milestone>;
	constraints?: ReadonlyArray<ScheduleConstraint>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	deferredNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	/** Today's already-completed auto probe item ids, aligned on day 0 only. */
	completedProbeItemIds?: ReadonlyArray<string>;
	/** Today's already-active auto probe item ids, aligned on day 0 only. */
	activeProbeItemIds?: ReadonlyArray<string>;
	/** Adopted/caller budget applied to future days when no per-day override exists. */
	dailyBudgetMinutes?: number;
	/** The already-resolved budget for today (explicit/caller/term assumption). */
	todayBudget?: DayBudgetResolution;
	/** Explicit manual budget for today, kept distinct from future-day overrides. */
	todayManualMinutes?: number;
	/** Per-date adopted budgets; missing dates fall through to constraints/term. */
	dayBudgetMinutes?: Readonly<Record<string, number>>;
	/** Per-date source labels for supplied budget snapshots (e.g. summary provenance). */
	dayBudgetAssumptions?: Readonly<Record<string, BudgetAssumption>>;
	/** Per-date hard ceilings from confirmed availability windows. */
	hardMaxMinutesByDate?: Readonly<Record<string, number>>;
	/** Per-date confirmed study slots (segmented scheduling). */
	slotsByDate?: Readonly<Record<string, ReadonlyArray<TimeSlot>>>;
	horizonDays?: number;
	energyLevel?: EnergyLevel;
	nowMs?: number;
	/** Override per-day automatic deadline-risk detection for repair caps. */
	deadlineRisk?: boolean;
}

export type MilestoneForecastStatus =
	| "feasible"
	| "at_risk"
	| "unknown"
	| "overdue"
	| "beyond_horizon";
export type MilestoneRiskStatus = "feasible" | "at_risk" | "unknown" | "overdue";
export type MilestoneScopeStatus = "confirmed" | "unspecified" | "all_skipped" | "all_deferred";
export type MilestoneEvidenceStatus = "sufficient" | "insufficient";
export type MilestoneDeadlineStatus = "upcoming" | "overdue" | "unknown";

export interface MilestoneForecast {
	milestoneId: string;
	courseId: string;
	title: string;
	dueDate: string;
	targetRetention: number;
	/** Internal estimate; null when there are no effective target nodes. */
	projectedReadiness: number | null;
	coveredNodeCount: number;
	totalActiveNodeCount: number;
	deferredNodeCount: number;
	feasible: boolean;
	status: MilestoneForecastStatus;
	riskStatus: MilestoneRiskStatus;
	scopeStatus: MilestoneScopeStatus;
	evidenceStatus: MilestoneEvidenceStatus;
	deadlineStatus: MilestoneDeadlineStatus;
	timeAssumption: "confirmed" | "unconfirmed";
	riskReasons: string[];
}

export interface DayBudgetPlan {
	date: string;
	/** Effective available budget after slots and hard ceilings. */
	budgetMinutes: number;
	/** Raw budget before slot or authorization/availability ceilings. */
	rawBudgetMinutes: number;
	plannedMinutes: number;
	assumption: BudgetAssumption;
	blockedByConstraints: string[];
	hardBlocked: boolean;
	slotMinutes?: number;
	slotsConfirmed?: boolean;
}

export interface TriageCandidate {
	nodeId: string;
	title: string;
	courseId: string;
	outDegree: number;
	downstreamReach: number;
	estimatedMinutes: number;
	reason: string;
}

export interface TriageProposal {
	proposalId: string;
	reason: string;
	horizonDays: number;
	totalRequiredMinutes: number;
	totalAvailableMinutes: number;
	deficitMinutes: number;
	atRiskMilestoneIds: string[];
	preservedHubNodeIds: string[];
	recommendedDeferrals: TriageCandidate[];
	estimatedMinutesSaved: number;
	projectedReadinessAfterTriage: number | null;
	suggestedPatch: SchedulePatch;
}

export interface MpcSimulationResult {
	strictRepairCap?: boolean;
	feasible: boolean;
	horizonDays: number;
	nowMs: number;
	horizonEndMs: number;
	totalAvailableMinutes: number;
	totalScheduledMinutes: number;
	totalRequiredMinutes: number;
	deficitMinutes: number;
	dayBudgets: DayBudgetPlan[];
	milestoneForecasts: MilestoneForecast[];
	forgettingRiskNodeIds: string[];
	triageProposal: TriageProposal | null;
	finalStates: Record<string, DerivedNodeState>;
}

function cloneStateMap(
	nodes: ReadonlyArray<SchedulableNode>,
	states: NodeStateLookup | undefined,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Map<string, DerivedNodeState> {
	const map = new Map<string, DerivedNodeState>();
	if (states instanceof Map) {
		for (const [id, st] of states.entries()) {
			const resolved = resolveTombstoneChain(id, tombstones);
			map.set(resolved, {
				...st,
				nodeId: resolved,
				fsrs: { ...st.fsrs },
				repCoverage: { ...st.repCoverage },
				activeMisconceptions: [...st.activeMisconceptions],
				...(st.microRepair ? { microRepair: { ...st.microRepair } } : {}),
			});
		}
	} else if (states) {
		for (const [id, st] of Object.entries(states)) {
			const resolved = resolveTombstoneChain(id, tombstones);
			map.set(resolved, {
				...st,
				nodeId: resolved,
				fsrs: { ...st.fsrs },
				repCoverage: { ...st.repCoverage },
				activeMisconceptions: [...st.activeMisconceptions],
				...(st.microRepair ? { microRepair: { ...st.microRepair } } : {}),
			});
		}
	}
	for (const node of nodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		if (!map.has(id)) {
			map.set(id, createInitialDerivedNodeState(id));
		}
	}
	return map;
}

function advanceSimulatedState(
	simStates: Map<string, DerivedNodeState>,
	item: QueueItem,
	dayMs: number,
): void {
	const targetNodeIds =
		item.actionKind === "l2_probe" && item.probeTargets && item.probeTargets.length > 0
			? [...new Set(item.probeTargets.map((target) => target.id))]
			: [item.nodeId];
	for (const nodeId of targetNodeIds) {
		const prev = simStates.get(nodeId) ?? createInitialDerivedNodeState(nodeId);
		if (item.actionKind === "new_encode") {
			simStates.set(nodeId, {
				...prev,
				grounding: "derived_once",
				tier: Math.max(prev.tier, 1) as 0 | 1 | 2 | 3,
				regimeVerified: true,
				fsrs: {
					...prev.fsrs,
					due: dayMs + 3 * MS_PER_DAY,
					stability: 3.0,
					difficulty: prev.fsrs.difficulty > 0 ? prev.fsrs.difficulty : 5.0,
					lastAnchorMs: dayMs,
					reps: prev.fsrs.reps + 1,
					state: 2,
				},
				fluencyEma: Math.max(prev.fluencyEma, 0.75),
				microRepair: createInitialMicroRepairState(),
			});
			continue;
		}

		const nextStability =
			prev.fsrs.stability > 0 ? Math.max(3.5, prev.fsrs.stability * 2.1) : 4.0;
		simStates.set(nodeId, {
			...prev,
			grounding: prev.grounding === "externally_covered" ? "derived_once" : "multiply_grounded",
			tier: Math.max(prev.tier, 1) as 0 | 1 | 2 | 3,
			regimeVerified: true,
			fsrs: {
				...prev.fsrs,
				due: dayMs + nextStability * MS_PER_DAY,
				stability: nextStability,
				difficulty: prev.fsrs.difficulty > 0 ? prev.fsrs.difficulty : 5.0,
				lastAnchorMs: dayMs,
				reps: prev.fsrs.reps + 1,
				state: 2,
			},
			fluencyEma: Math.max(prev.fluencyEma, 0.85),
			activeMisconceptions: [],
			microRepair: createInitialMicroRepairState(),
		});
	}
}



function computeDagMetrics(
	nodes: ReadonlyArray<SchedulableNode>,
	chains: ReadonlyArray<Pick<GraphChain, "id" | "premises" | "conclusion">>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): {
	outDegreeByNode: Map<string, number>;
	downstreamReachByNode: Map<string, number>;
} {
	const remappedChains = chains
		.map((c) => {
			const conclusion = resolveTombstoneChain(c.conclusion, tombstones);
			const premises = [
				...new Set(
					c.premises
						.map((p) => resolveTombstoneChain(p, tombstones))
						.filter((p) => p !== conclusion),
				),
			];
			return { id: c.id, premises, conclusion };
		})
		.filter((c) => c.premises.length > 0);

	const folded = foldSccEquivalenceCliques(
		nodes.map((n) => ({ id: resolveTombstoneChain(n.id, tombstones) })),
		remappedChains,
	);

	const adj = new Map<string, string[]>();
	for (const edge of folded.dagEdges) {
		const list = adj.get(edge.from);
		if (list) list.push(edge.to);
		else adj.set(edge.from, [edge.to]);
	}

	const reachByRep = new Map<string, number>();
	for (const rep of folded.dagNodeIds) {
		const visited = new Set<string>([rep]);
		const queue = [rep];
		let head = 0;
		while (head < queue.length) {
			const cur = queue[head++]!;
			for (const next of adj.get(cur) ?? []) {
				if (!visited.has(next)) {
					visited.add(next);
					queue.push(next);
				}
			}
		}
		reachByRep.set(rep, visited.size - 1);
	}

	const outDegreeByNode = new Map<string, number>();
	const downstreamReachByNode = new Map<string, number>();
	for (const n of nodes) {
		const id = resolveTombstoneChain(n.id, tombstones);
		const rep = folded.nodeToClique[id] ?? id;
		outDegreeByNode.set(id, (adj.get(rep) ?? []).length);
		downstreamReachByNode.set(id, reachByRep.get(rep) ?? 0);
	}

	return { outDegreeByNode, downstreamReachByNode };
}

function canonicalPatchValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalPatchValue);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			if (record[key] !== undefined) out[key] = canonicalPatchValue(record[key]);
		}
		return out;
	}
	return value;
}

function stableDigest(value: unknown): string {
	const text = JSON.stringify(canonicalPatchValue(value));
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

function runSimulationCore(
	input: MpcSimulationInput,
	includeTriage: boolean,
): MpcSimulationResult {
	const nowMs = input.nowMs ?? Date.now();
	const rawHorizon = input.horizonDays ?? DEFAULT_MPC_HORIZON_DAYS;
	const horizonDays = Math.min(
		MAX_MPC_HORIZON_DAYS,
		Math.max(MIN_MPC_HORIZON_DAYS, Math.round(rawHorizon)),
	);
	const horizonEndMs = nowMs + horizonDays * MS_PER_DAY;
	const tombstones = input.tombstones ?? [];
	const retiredIds = collectRetiredNodeIds(tombstones);
	const courses = input.courses ?? [];
	const chapters = input.chapters ?? [];
	const milestones = input.milestones ?? [];
	const constraints = input.constraints ?? [];

	const courseById = new Map<string, CourseScope>();
	for (const c of courses) courseById.set(c.courseId, c);
	const hasCourseCatalog = courseById.size > 0;

	const chapterById = new Map<string, NaturalChapter>();
	const chaptersByNodeId = new Map<string, NaturalChapter[]>();
	for (const ch of chapters) {
		chapterById.set(ch.chapterId, ch);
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
	const chapterForNode = (nodeId: string, courseId: string | undefined): NaturalChapter | undefined => {
		if (!courseId) return undefined;
		const own = (chaptersByNodeId.get(nodeId) ?? [])
			.filter((ch) => ch.courseId === courseId)
			.sort((a, b) => a.order - b.order || a.chapterId.localeCompare(b.chapterId));
		return own[0];
	};
	const deferredIndex = buildDeferredNodeIndex(
		input.deferredNodeIdsByCourse,
		tombstones,
	);
	const lookupScopedState = (
		nodeId: string,
		courseId: string | undefined,
	): DerivedNodeState | undefined => {
		if (
			courseId &&
			input.courseStates &&
			Object.prototype.hasOwnProperty.call(input.courseStates, courseId)
		) {
			return lookupNodeState(input.courseStates[courseId], nodeId);
		}
		return lookupNodeState(input.states, nodeId, courseId);
	};
	const pickPrimaryCourseForNode = (
		nodeId: string,
		courseIds: ReadonlyArray<string>,
	): string | undefined => {
		if (courseIds.length === 0) return undefined;
		const eligible = [...new Set(courseIds)]
			.filter((cid) => {
				if (isNodeDeferredInCourse(deferredIndex, nodeId, cid)) return false;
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
		const groundedMatch = eligible.find((cid) =>
			isStateGrounded(lookupScopedState(nodeId, cid)),
		);
		return groundedMatch ?? eligible[0];
	};

	const activeNodeMap = new Map<string, SchedulableNode>();
	for (const raw of input.nodes) {
		const id = resolveTombstoneChain(raw.id, tombstones);
		if (retiredIds.has(raw.id) && id === raw.id) continue;
		const chapterCourses = (chaptersByNodeId.get(id) ?? []).map((ch) => ch.courseId);
		const courseIds = [...new Set([...(raw.courseIds ?? []), ...chapterCourses])];
		const existing = activeNodeMap.get(id);
		if (existing) {
			const mergedRole =
				[existing.nodeRole, raw.nodeRole].find(
					(role) => role !== undefined && role !== "supporting",
				) ??
				(existing.nodeRole === "supporting" && raw.nodeRole === "supporting"
					? "supporting"
					: undefined);
			const { nodeRole: _droppedRole, ...existingWithoutRole } = existing;
			activeNodeMap.set(id, {
				...existingWithoutRole,
				...(mergedRole ? { nodeRole: mergedRole } : {}),
				courseIds: [...new Set([...(existing.courseIds ?? []), ...courseIds])],
			});
		} else {
			activeNodeMap.set(id, { ...raw, id, courseIds });
		}
	}
	const activeNodes = [...activeNodeMap.values()].filter((node) => {
		const courseIds = node.courseIds ?? [];
		if (hasCourseCatalog) {
			return pickPrimaryCourseForNode(node.id, courseIds) !== undefined;
		}
		if (courseIds.length === 0) {
			return !isNodeDeferredAnywhere(deferredIndex, node.id);
		}
		return courseIds.some(
			(cid) => !isNodeDeferredInCourse(deferredIndex, node.id, cid),
		);
	});

	const cloneState = (id: string, state: DerivedNodeState | undefined): DerivedNodeState =>
		state
			? {
					...state,
					nodeId: id,
					fsrs: { ...state.fsrs },
					repCoverage: { ...state.repCoverage },
					activeMisconceptions: [...state.activeMisconceptions],
					...(state.microRepair ? { microRepair: { ...state.microRepair } } : {}),
				}
			: createInitialDerivedNodeState(id);
	const simStates = new Map<string, DerivedNodeState>();
	const simCourseStates: Record<string, Map<string, DerivedNodeState>> = {};
	for (const course of courses) {
		const map = new Map<string, DerivedNodeState>();
		for (const node of activeNodes) {
			const id = resolveTombstoneChain(node.id, tombstones);
			const hasCourseState =
				input.courseStates &&
				Object.prototype.hasOwnProperty.call(input.courseStates, course.courseId);
			const state = hasCourseState
				? lookupNodeState(input.courseStates![course.courseId], id)
				: lookupNodeState(input.states, id, course.courseId);
			map.set(id, cloneState(id, state));
		}
		simCourseStates[course.courseId] = map;
	}
	for (const node of activeNodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		const primary = pickPrimaryCourseForNode(id, node.courseIds ?? []);
		const state = lookupScopedState(id, primary);
		simStates.set(id, cloneState(id, state));
	}

	const todayIso = learningDateIso(nowMs);
	const simDates = Array.from({ length: horizonDays }, (_, d) =>
		addBusinessDays(todayIso, d),
	);
	const lastSimDateIso = simDates[simDates.length - 1] ?? todayIso;

	interface MilestoneDef {
		m: Milestone;
		dueMs: number;
		dueDayIso: string;
		course: CourseScope | undefined;
	}
	const milestoneDefs: MilestoneDef[] = [];
	const dueMilestonesByDate = new Map<string, MilestoneDef[]>();
	for (const m of milestones) {
		const course = courseById.get(m.courseId);
		if (course && !isCourseSchedulable(course)) continue;
		const dueMs = Date.parse(m.dueDate);
		const dueDayIso = Number.isFinite(dueMs) ? learningDateIso(dueMs) : "";
		const def: MilestoneDef = { m, dueMs, dueDayIso, course };
		milestoneDefs.push(def);
		if (
			Number.isFinite(dueMs) &&
			dueDayIso >= todayIso &&
			dueDayIso <= lastSimDateIso
		) {
			const list = dueMilestonesByDate.get(dueDayIso) ?? [];
			list.push(def);
			dueMilestonesByDate.set(dueDayIso, list);
		}
	}

	const forecastsById = new Map<string, MilestoneForecast>();
	const dayBudgets: DayBudgetPlan[] = [];
	const evaluateMilestone = (
		def: MilestoneDef,
		stateLookup: (nodeId: string) => DerivedNodeState | undefined,
		evalMs: number,
		options: {
			sameDayUncertain?: boolean;
			daysConsidered: ReadonlyArray<string>;
			statusOverride?: MilestoneForecastStatus;
		},
	): MilestoneForecast => {
		const { m, dueMs, course } = def;
		const targetRetention =
			m.targetRetention ?? course?.targetRetentionBand[0] ?? 0.8;
		const rawTargetIds = new Set<string>();
		let skippedNodeCount = 0;
		for (const rawId of m.nodeIds ?? []) {
			rawTargetIds.add(resolveTombstoneChain(rawId, tombstones));
		}
		for (const chId of m.chapterIds) {
			const ch = chapterById.get(chId);
			if (!ch) continue;
			if (ch.materializationStatus === "skipped") {
				skippedNodeCount += ch.nodeIds.length;
				continue;
			}
			for (const rawId of ch.nodeIds) {
				rawTargetIds.add(resolveTombstoneChain(rawId, tombstones));
			}
		}
		let deferredNodeCount = 0;
		const activeTargets: string[] = [];
		for (const nid of rawTargetIds) {
			const st = stateLookup(nid);
			if (
				st?.schedulingPolicy === "shadow_retired" ||
				st?.schedulingPolicy === "dormant"
			) {
				continue;
			}
			if (isNodeDeferredInCourse(deferredIndex, nid, def.m.courseId)) {
				deferredNodeCount += 1;
				continue;
			}
			activeTargets.push(nid);
		}

		let scopeStatus: MilestoneScopeStatus = "confirmed";
		let projectedReadiness: number | null = null;
		let coveredCount = 0;
		if (rawTargetIds.size === 0 && skippedNodeCount === 0) {
			scopeStatus = "unspecified";
		} else if (activeTargets.length === 0) {
			if (deferredNodeCount > 0 && skippedNodeCount === 0) {
				scopeStatus = "all_deferred";
			} else if (skippedNodeCount > 0 && deferredNodeCount === 0) {
				scopeStatus = "all_skipped";
			} else if (deferredNodeCount > 0) {
				scopeStatus = "all_deferred";
			} else {
				scopeStatus = "all_skipped";
			}
		} else {
			let sumR = 0;
			for (const nid of activeTargets) {
				const st = stateLookup(nid);
				if (isStateGrounded(st)) coveredCount += 1;
				sumR += estimateStateRetrievability(st, evalMs);
			}
			projectedReadiness = +(sumR / activeTargets.length).toFixed(4);
		}
		const evidenceStatus: MilestoneEvidenceStatus =
			activeTargets.length > 0 && coveredCount === activeTargets.length
				? "sufficient"
				: "insufficient";
		const relevantBudgets = dayBudgets.filter((plan) =>
			options.daysConsidered.includes(plan.date),
		);
		const budgetsConfirmed = relevantBudgets.every(
			(plan) =>
				plan.assumption === "adopted" ||
				plan.assumption === "manual_today" ||
				plan.assumption === "scenario_override" ||
				plan.slotsConfirmed === true,
		);
		const sameDayUncertain = options.sameDayUncertain === true;
		const timeAssumption: "confirmed" | "unconfirmed" =
			!sameDayUncertain && budgetsConfirmed ? "confirmed" : "unconfirmed";

		const riskReasons: string[] = [];
		let deadlineStatus: MilestoneDeadlineStatus = "upcoming";
		let riskStatus: MilestoneRiskStatus = "unknown";
		let status: MilestoneForecastStatus = "unknown";
		if (!Number.isFinite(dueMs)) {
			deadlineStatus = "unknown";
			riskReasons.push("invalid_due_date");
		} else if (dueMs <= nowMs) {
			deadlineStatus = "overdue";
			riskStatus = "overdue";
			status = "overdue";
			riskReasons.push("deadline_overdue");
		} else if (options.statusOverride === "beyond_horizon") {
			status = "beyond_horizon";
			riskReasons.push("beyond_simulation_horizon");
		} else if (scopeStatus === "unspecified") {
			riskReasons.push("scope_unspecified");
		} else if (scopeStatus !== "confirmed") {
			riskReasons.push(
				scopeStatus === "all_deferred"
					? "all_targets_deferred"
					: "all_targets_skipped",
			);
		} else if (timeAssumption === "unconfirmed") {
			riskReasons.push(
				sameDayUncertain
					? "deadline_day_time_unconfirmed"
					: "budget_assumption_unconfirmed",
			);
		} else if (evidenceStatus === "insufficient") {
			riskReasons.push("evidence_insufficient");
		} else if (
			projectedReadiness !== null &&
			projectedReadiness >= targetRetention
		) {
			riskStatus = "feasible";
			status = "feasible";
		} else {
			riskStatus = "at_risk";
			status = "at_risk";
			riskReasons.push("below_target_retention");
		}
		return {
			milestoneId: m.milestoneId,
			courseId: m.courseId,
			title: m.title,
			dueDate: m.dueDate,
			targetRetention,
			projectedReadiness,
			coveredNodeCount: coveredCount,
			totalActiveNodeCount: activeTargets.length,
			deferredNodeCount,
			feasible: status === "feasible",
			status,
			riskStatus,
			scopeStatus,
			evidenceStatus,
			deadlineStatus,
			timeAssumption,
			riskReasons,
		};
	};

	const lookupForCourse = (courseId: string) => {
		const map = simCourseStates[courseId];
		return (nodeId: string) => (map ? map.get(nodeId) : simStates.get(nodeId));
	};

	const beyondHorizonDefs: MilestoneDef[] = [];
	for (const def of milestoneDefs) {
		if (!Number.isFinite(def.dueMs)) {
			forecastsById.set(
				def.m.milestoneId,
				evaluateMilestone(def, lookupForCourse(def.m.courseId), nowMs, {
					daysConsidered: [],
				}),
			);
		} else if (def.dueMs <= nowMs) {
			forecastsById.set(
				def.m.milestoneId,
				evaluateMilestone(def, lookupForCourse(def.m.courseId), nowMs, {
					daysConsidered: [],
				}),
			);
		} else if (def.dueDayIso > lastSimDateIso) {
			beyondHorizonDefs.push(def);
		}
	}

	let totalAvailableMinutes = 0;
	let totalScheduledMinutes = 0;

	for (let d = 0; d < horizonDays; d++) {
		const dateIso = simDates[d]!;
		const dayMs = nowMs + d * MS_PER_DAY;
		let dayBudget: DayBudgetResolution;
		if (d === 0 && input.todayBudget) {
			dayBudget = input.todayBudget;
		} else {
			const adopted = input.dayBudgetMinutes?.[dateIso] ?? input.dailyBudgetMinutes;
			const term = resolveTermBudget(input.terms, dateIso);
			const slots = input.slotsByDate?.[dateIso] ?? [];
			const hasConfirmedSlots =
				input.slotsByDate !== undefined &&
				Object.prototype.hasOwnProperty.call(input.slotsByDate, dateIso);
			const knownCourseIds = hasCourseCatalog ? new Set(courseById.keys()) : undefined;
			const slotHardCap = hasConfirmedSlots
				? effectiveSlotMinutes(slots, knownCourseIds)
				: undefined;
			const configuredHardMax = input.hardMaxMinutesByDate?.[dateIso];
			const hardMaxMinutes =
				slotHardCap === undefined
					? configuredHardMax
					: configuredHardMax === undefined
						? slotHardCap
						: Math.min(configuredHardMax, slotHardCap);
			dayBudget = resolveDayBudget({
				dateIso,
				todayIso,
				manualTodayMinutes:
					d === 0
						? (input.todayManualMinutes ?? input.dailyBudgetMinutes)
						: undefined,
				adoptedMinutes: adopted,
				termBudgetMinutes: term.minutes,
				defaultBudgetMinutes: DEFAULT_DAILY_BUDGET_MINUTES,
				hardMaxMinutes,
				constraints,
			});
		}
		const assumptionOverride = input.dayBudgetAssumptions?.[dateIso];
		// An actual explicit manual budget file/choice outranks a possibly older
		// summary source label; other supplied sources keep their provenance.
		if (assumptionOverride && dayBudget.assumption !== "manual_today") {
			dayBudget = { ...dayBudget, assumption: assumptionOverride };
		}
		const dayResult = solveDailyQueue({
			nodes: activeNodes,
			chains: input.chains,
			states: simStates,
			courseStates: simCourseStates,
			courses,
			chapters,
			milestones,
			constraints,
			tombstones,
			deferredNodeIdsByCourse: input.deferredNodeIdsByCourse,
			...(d === 0 && input.completedProbeItemIds
				? { completedProbeItemIds: input.completedProbeItemIds }
				: {}),
			...(d === 0 && input.activeProbeItemIds
				? { activeProbeItemIds: input.activeProbeItemIds }
				: {}),
			dayBudget,
			budgetMinutes: dayBudget.minutes,
			slots: input.slotsByDate?.[dateIso],
			energyLevel: input.energyLevel,
			nowMs: dayMs,
			...(input.deadlineRisk !== undefined ? { deadlineRisk: input.deadlineRisk } : {}),
		});
		totalAvailableMinutes += dayResult.budgetMinutes;
		totalScheduledMinutes += dayResult.totalMinutes;
		dayBudgets.push({
			date: dateIso,
			budgetMinutes: dayResult.budgetMinutes,
			rawBudgetMinutes: dayResult.rawBudgetMinutes,
			plannedMinutes: dayResult.totalMinutes,
			assumption: dayBudget.assumption,
			blockedByConstraints: dayBudget.blockedByConstraints,
			hardBlocked: dayBudget.hardBlocked,
			...(input.slotsByDate?.[dateIso]
				? {
						slotMinutes: dayResult.slotMinutes,
						slotsConfirmed: true,
				  }
				: {}),
		});

		const dueDefs = dueMilestonesByDate.get(dateIso) ?? [];
		for (const def of dueDefs) {
			const dayStartMs = businessDayStartMs(dateIso);
			const sameDayUncertain =
				def.dueMs > dayStartMs && dayResult.items.length > 0;
			forecastsById.set(
				def.m.milestoneId,
				evaluateMilestone(def, lookupForCourse(def.m.courseId), def.dueMs, {
					sameDayUncertain,
					daysConsidered: simDates.filter((date) => date < def.dueDayIso),
				}),
			);
		}
		for (const item of dayResult.items) {
			advanceSimulatedState(simStates, item, dayMs);
			const courseState = item.courseId ? simCourseStates[item.courseId] : undefined;
			if (courseState) advanceSimulatedState(courseState, item, dayMs);
		}
	}

	for (const def of beyondHorizonDefs) {
		forecastsById.set(
			def.m.milestoneId,
			evaluateMilestone(def, lookupForCourse(def.m.courseId), horizonEndMs, {
				daysConsidered: simDates,
				statusOverride: "beyond_horizon",
			}),
		);
	}

	const milestoneForecasts: MilestoneForecast[] = milestoneDefs.map(
		(def) => forecastsById.get(def.m.milestoneId)!,
	);
	const atRiskMilestoneIds = milestoneForecasts
		.filter((forecast) => forecast.riskStatus === "at_risk")
		.map((forecast) => forecast.milestoneId);

	// Estimate total minutes required for remaining unlearned or at-risk active nodes.
	let unscheduledMinutes = 0;
	const forgettingRiskNodeIds: string[] = [];

	for (const node of activeNodes) {
		if (node.nodeRole === "supporting") continue;
		const st = simStates.get(node.id);
		if (!st) continue;
		if (
			st.schedulingPolicy === "shadow_retired" ||
			st.schedulingPolicy === "dormant"
		) {
			continue;
		}
		if (hasCourseCatalog && (node.courseIds ?? []).length > 0) {
			const anyActive = (node.courseIds ?? []).some((cid) => {
				const c = courseById.get(cid);
				return c ? isCourseSchedulable(c) : false;
			});
			if (!anyActive) continue;
		}

		const ch = chapterForNode(node.id, pickPrimaryCourseForNode(node.id, node.courseIds ?? []));
		if (ch?.materializationStatus === "skipped") continue;

		if (!isStateGrounded(st)) {
			const estMin =
				ch?.estimatedMinutes && ch.nodeIds.length > 0
					? Math.min(25, Math.max(10, Math.round(ch.estimatedMinutes / ch.nodeIds.length)))
					: 15;
			unscheduledMinutes += estMin;
			forgettingRiskNodeIds.push(node.id);
		} else {
			const endR = estimateStateRetrievability(st, horizonEndMs);
			if (endR < 0.75) {
				unscheduledMinutes += 7;
				forgettingRiskNodeIds.push(node.id);
			}
		}
	}

	const totalRequiredMinutes = totalScheduledMinutes + unscheduledMinutes;
	const deficitMinutes = Math.max(0, totalRequiredMinutes - totalAvailableMinutes);

	const feasible =
		atRiskMilestoneIds.length === 0 &&
		deficitMinutes === 0 &&
		milestoneForecasts.every((forecast) => forecast.status === "feasible");
	let triageProposal: TriageProposal | null = null;

	const allDaysConfirmedEmptySlots =
		dayBudgets.length > 0 &&
		dayBudgets.every((d) => d.slotsConfirmed === true && d.slotMinutes === 0);

	if (
		deficitMinutes > 0 &&
		!(totalAvailableMinutes <= 0 && allDaysConfirmedEmptySlots) &&
		includeTriage
	) {
		const { outDegreeByNode, downstreamReachByNode } = computeDagMetrics(
			activeNodes,
			input.chains,
			tombstones,
		);

		// Per-chapter deferral cap (<= 30% of chapter concept nodes) so triage
		// can never hollow out an entire chapter.
		const chapterTotalConceptCount = new Map<string, number>();
		const chapterDeferredCount = new Map<string, number>();
		const nodeByIdAll = new Map<string, SchedulableNode>();
		for (const raw of input.nodes) {
			const id = resolveTombstoneChain(raw.id, tombstones);
			if (retiredIds.has(raw.id) && id === raw.id) continue;
			if (!nodeByIdAll.has(id)) nodeByIdAll.set(id, { ...raw, id });
		}
		for (const ch of chapters) {
			const uniqueIds = [...new Set(ch.nodeIds.map((r) => resolveTombstoneChain(r, tombstones)))];
			let total = 0;
			let alreadyDef = 0;
			for (const id of uniqueIds) {
				const n = nodeByIdAll.get(id);
				if (n?.nodeRole === "supporting") continue;
				if (!n && !ch.nodeIds.includes(id)) continue;
				total += 1;
				if (isNodeDeferredInCourse(deferredIndex, id, ch.courseId)) alreadyDef += 1;
			}
			chapterTotalConceptCount.set(ch.chapterId, total);
			chapterDeferredCount.set(ch.chapterId, alreadyDef);
		}
		const isExamProtectedKli = (node: SchedulableNode): boolean => {
			const kli = (node as { kliType?: string }).kliType;
			return kli === "procedure" || kli === "strategy";
		};

		const preservedHubNodeIds: string[] = [];
		const deferrableCandidates: Array<TriageCandidate & { chapterId?: string; examProtected: boolean }> = [];

		for (const node of activeNodes) {
			if (node.nodeRole === "supporting") continue;
			const st = simStates.get(resolveTombstoneChain(node.id, tombstones)) ?? lookupNodeState(input.states, node.id);
			if (
				st?.schedulingPolicy === "shadow_retired" ||
				st?.schedulingPolicy === "dormant"
			) {
				continue;
			}
			if (hasCourseCatalog && (node.courseIds ?? []).length > 0) {
				const anyActive = (node.courseIds ?? []).some((cid) => {
					const c = courseById.get(cid);
					return c ? isCourseSchedulable(c) : false;
				});
				if (!anyActive) continue;
			}

			const outDegree = outDegreeByNode.get(node.id) ?? 0;
			const downstreamReach = downstreamReachByNode.get(node.id) ?? 0;
			const ch = chapterForNode(node.id, pickPrimaryCourseForNode(node.id, node.courseIds ?? []));
			const primaryCourseId =
				pickPrimaryCourseForNode(node.id, node.courseIds ?? []) ??
				ch?.courseId ??
				[...courses].filter((c) => isCourseSchedulable(c)).sort((a, b) => a.courseId.localeCompare(b.courseId))[0]?.courseId ??
				"default";

			if (outDegree >= 2 || downstreamReach >= 2) {
				preservedHubNodeIds.push(node.id);
				continue;
			}

			// Prefer deferring unlearned peripheral nodes first; allow ungrounded or low-out-degree leaves.
			const simState = simStates.get(node.id);
			const ungroundedNow = !isStateGrounded(st);
			const ungroundedAtEnd = !isStateGrounded(simState);
			if (!ungroundedNow && !ungroundedAtEnd && outDegree > 0) continue;

			const estMin =
				ch?.estimatedMinutes && ch.nodeIds.length > 0
					? Math.min(25, Math.max(10, Math.round(ch.estimatedMinutes / ch.nodeIds.length)))
					: 15;

			deferrableCandidates.push({
				nodeId: node.id,
				title: node.name,
				courseId: primaryCourseId,
				outDegree,
				downstreamReach,
				estimatedMinutes: estMin,
				...(ch ? { chapterId: ch.chapterId } : {}),
				examProtected: isExamProtectedKli(node),
				reason:
					outDegree === 0
						? "Low-out-degree peripheral leaf node; deferring preserves conceptual hubs."
						: "Minimal downstream fanout; deferring frees budget for core milestone hubs.",
			});
		}

		// Sort peripheral candidates: non-procedure/non-strategy first, then lowest
		// outDegree, lowest downstreamReach, largest time saved.
		deferrableCandidates.sort((a, b) => {
			if (a.examProtected !== b.examProtected) return a.examProtected ? 1 : -1;
			if (a.outDegree !== b.outDegree) return a.outDegree - b.outDegree;
			if (a.downstreamReach !== b.downstreamReach) return a.downstreamReach - b.downstreamReach;
			if (b.estimatedMinutes !== a.estimatedMinutes) return b.estimatedMinutes - a.estimatedMinutes;
			return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
		});

		const targetSavings = Math.max(deficitMinutes, 15);
		const recommendedDeferrals: TriageCandidate[] = [];
		let estimatedMinutesSaved = 0;

		for (const cand of deferrableCandidates) {
			if (estimatedMinutesSaved >= targetSavings && recommendedDeferrals.length > 0) break;
			if (cand.chapterId) {
				const chTotal = chapterTotalConceptCount.get(cand.chapterId) ?? 0;
				const chMax = Math.floor(chTotal * 0.3);
				const chDef = chapterDeferredCount.get(cand.chapterId) ?? 0;
				if (chTotal > 0 && chDef >= chMax) continue;
				chapterDeferredCount.set(cand.chapterId, chDef + 1);
			}
			const { chapterId: _chId, examProtected: _ep, ...publicCand } = cand;
			recommendedDeferrals.push(publicCand);
			estimatedMinutesSaved += cand.estimatedMinutes;
		}

		if (recommendedDeferrals.length > 0) {
			const byCourse = new Map<string, string[]>();
			for (const cand of recommendedDeferrals) {
				const list = byCourse.get(cand.courseId);
				if (list) list.push(cand.nodeId);
				else byCourse.set(cand.courseId, [cand.nodeId]);
			}

			const operations: SchedulePatchOp[] = [...byCourse.entries()]
				.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
				.map(([courseId, nodeIds]) => ({
					op: "triage_defer_nodes",
					courseId,
					nodeIds: [...new Set(nodeIds)].sort(),
					reason: "MPC horizon triage: defer peripheral nodes to protect core hubs.",
				}));

			if (operations.length > 0) {
				const atRiskTitles = milestoneDefs
					.filter((def) => atRiskMilestoneIds.includes(def.m.milestoneId))
					.map((def) => def.m.title);
				const proposalDigest = stableDigest({
					date: todayIso,
					horizonDays,
					operations,
				});
				const suggestedPatch: SchedulePatch = {
					patchId: `triage_${horizonDays}d_${proposalDigest}`,
					summary: `Defer ${recommendedDeferrals.length} peripheral node(s) (~${estimatedMinutesSaved} min) to protect ${preservedHubNodeIds.length} core hub(s).`,
					reason:
						atRiskMilestoneIds.length > 0
							? `Milestone${atRiskMilestoneIds.length === 1 ? "" : "s"} at risk within ${horizonDays} days: ${atRiskTitles.join(", ")}`
							: `${horizonDays}-day plan is over budget by ${deficitMinutes} min`,
					operations,
					estimatedDeltaMinutes: -estimatedMinutesSaved,
					createdAt: new Date(nowMs).toISOString(),
				};

				let projectedReadinessAfterTriage: number | null = null;
				const nextCurriculum = applySchedulePatch(
					{
						terms: [],
						courses: [...courses],
						chapters: [...chapters],
						milestones: [...milestones],
						constraints: [...constraints],
						deferredNodeIdsByCourse: input.deferredNodeIdsByCourse
							? Object.fromEntries(
									Object.entries(input.deferredNodeIdsByCourse).map(([k, v]) => [k, [...v]]),
								)
							: {},
					},
					suggestedPatch,
				);
				const afterSim = runSimulationCore(
					{
						...input,
						courses: nextCurriculum.courses,
						chapters: nextCurriculum.chapters,
						milestones: nextCurriculum.milestones,
						constraints: nextCurriculum.constraints,
						deferredNodeIdsByCourse: nextCurriculum.deferredNodeIdsByCourse,
					},
					false,
				);
				const readinessValues = afterSim.milestoneForecasts
					.map((forecast) => forecast.projectedReadiness)
					.filter((value): value is number => value !== null);
				if (readinessValues.length > 0) {
					projectedReadinessAfterTriage = +(
						readinessValues.reduce((sum, value) => sum + value, 0) /
						readinessValues.length
					).toFixed(4);
				}

				triageProposal = {
					proposalId: suggestedPatch.patchId,
					reason: suggestedPatch.reason ?? "Horizon capacity exceeded",
					horizonDays,
					totalRequiredMinutes,
					totalAvailableMinutes,
					deficitMinutes,
					atRiskMilestoneIds,
					preservedHubNodeIds: preservedHubNodeIds.sort(),
					recommendedDeferrals,
					estimatedMinutesSaved,
					projectedReadinessAfterTriage,
					suggestedPatch,
				};
			}
		}
	}

	const finalStates: Record<string, DerivedNodeState> = {};
	for (const [k, v] of simStates.entries()) {
		finalStates[k] = v;
	}

	return {
		feasible,
		horizonDays,
		nowMs,
		horizonEndMs,
		totalAvailableMinutes,
		totalScheduledMinutes,
		totalRequiredMinutes,
		deficitMinutes,
		dayBudgets,
		milestoneForecasts,
		forgettingRiskNodeIds: [...new Set(forgettingRiskNodeIds)].sort(),
		triageProposal,
		finalStates,
	};
}

/**
 * Runs a 14–28 day MPC forward rolling feasibility simulation and produces a
 * `TriageProposal` when full milestone readiness is infeasible.
 */
export function simulateHorizonFeasibility(input: MpcSimulationInput): MpcSimulationResult {
	const plan = runSimulationCore(input, true);
	// A forecast can identify risk before the seven-day proximity window.
	// Replan once with the tighter cap, even if this resolves the shortfall.
	if (input.deadlineRisk === undefined &&
		plan.milestoneForecasts.some(f => f.riskStatus === "at_risk")) {
		return { ...runSimulationCore({ ...input, deadlineRisk: true }, true), strictRepairCap: true };
	}
	return plan;
}
