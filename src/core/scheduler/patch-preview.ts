/**
 * Pure SchedulePatch diff & readiness/forgetting-risk previewer
 * (Cognitive Harness 2.0, §3.3 & §8).
 *
 * Compares milestone readiness forecasts and at-risk node counts before and
 * after applying a candidate `SchedulePatch`, without mutating inputs or stores.
 */

import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
	SchedulePatch,
	Term,
} from "../contracts/curriculum.ts";
import type { GraphChain } from "../contracts/graph.ts";
import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import { applySchedulePatch, type CurriculumState } from "../curriculum/model.ts";
import type { DayBudgetResolution } from "./budget.ts";
import type { EnergyLevel, SchedulableNode, TimeSlot } from "./daily-queue.ts";
import {
	simulateHorizonFeasibility,
	type MilestoneForecastStatus,
} from "./mpc-triage.ts";
import type { NodeStateLookup } from "./outer-fringe.ts";

export interface SchedulePatchPreviewInput {
	nodes: ReadonlyArray<SchedulableNode>;
	chains: ReadonlyArray<Pick<GraphChain, "id" | "premises" | "conclusion">>;
	states?: NodeStateLookup;
	courseStates?: Readonly<Record<string, NodeStateLookup>>;
	terms?: ReadonlyArray<Term>;
	courses: ReadonlyArray<CourseScope>;
	chapters: ReadonlyArray<NaturalChapter>;
	milestones: ReadonlyArray<Milestone>;
	constraints: ReadonlyArray<ScheduleConstraint>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	deferredNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	dailyBudgetMinutes?: number;
	todayBudget?: DayBudgetResolution;
	dayBudgetMinutes?: Readonly<Record<string, number>>;
	hardMaxMinutesByDate?: Readonly<Record<string, number>>;
	slotsByDate?: Readonly<Record<string, ReadonlyArray<TimeSlot>>>;
	horizonDays?: number;
	energyLevel?: EnergyLevel;
	nowMs?: number;
}

export interface MilestoneReadinessDiff {
	milestoneId: string;
	courseId: string;
	title: string;
	dueDate: string;
	targetRetention: number;
	beforeReadiness: number | null;
	afterReadiness: number | null;
	deltaReadiness: number | null;
	beforeFeasible: boolean;
	afterFeasible: boolean;
	beforeStatus?: MilestoneForecastStatus;
	afterStatus?: MilestoneForecastStatus;
	beforeRiskReasons?: string[];
	afterRiskReasons?: string[];
}

export interface SchedulePatchPreview {
	patchId: string;
	summary: string;
	horizonDays: number;
	beforeFeasible: boolean;
	afterFeasible: boolean;
	beforeAvailableMinutes: number;
	afterAvailableMinutes: number;
	deltaAvailableMinutes: number;
	forgettingRiskBefore: number;
	forgettingRiskAfter: number;
	deltaForgettingRisk: number;
	forgettingRiskNodeIdsAfter: string[];
	deferredNodeCountBefore: number;
	deferredNodeCountAfter: number;
	affectedCourseIds: string[];
	milestoneDiffs: MilestoneReadinessDiff[];
}

function countDeferredNodes(map: Readonly<Record<string, ReadonlyArray<string>>> | undefined): number {
	if (!map) return 0;
	const unique = new Set<string>();
	for (const list of Object.values(map)) {
		for (const id of list) unique.add(id);
	}
	return unique.size;
}

function collectAffectedCourses(
	patch: SchedulePatch,
	chapters: ReadonlyArray<NaturalChapter>,
): string[] {
	const chapterCourse = new Map<string, string>();
	for (const ch of chapters) chapterCourse.set(ch.chapterId, ch.courseId);

	const affected = new Set<string>();
	for (const op of patch.operations) {
		switch (op.op) {
			case "set_course_lifecycle":
			case "triage_defer_nodes":
				affected.add(op.courseId);
				break;
			case "pin_chapter":
			case "reschedule_chapter": {
				const cid = chapterCourse.get(op.chapterId);
				if (cid) affected.add(cid);
				break;
			}
			case "add_constraint":
				if (op.constraint.courseId) affected.add(op.constraint.courseId);
				break;
			case "remove_constraint":
				break;
		}
	}
	return [...affected].sort();
}

/**
 * Purely previews the readiness and forgetting-risk impact of applying `patch`
 * over a 14–28 day MPC simulation horizon.
 */
export function previewSchedulePatch(
	input: SchedulePatchPreviewInput,
	patch: SchedulePatch,
): SchedulePatchPreview {
	const beforeState: CurriculumState = {
		terms: [...(input.terms ?? [])],
		courses: [...input.courses],
		chapters: [...input.chapters],
		milestones: [...input.milestones],
		constraints: [...input.constraints],
		deferredNodeIdsByCourse: input.deferredNodeIdsByCourse
			? Object.fromEntries(
					Object.entries(input.deferredNodeIdsByCourse).map(([k, v]) => [k, [...v]]),
				)
			: {},
	};

	const afterState = applySchedulePatch(beforeState, patch);

	const beforeSim = simulateHorizonFeasibility({
		nodes: input.nodes,
		chains: input.chains,
		states: input.states,
		courseStates: input.courseStates,
		terms: input.terms,
		courses: beforeState.courses,
		chapters: beforeState.chapters,
		milestones: beforeState.milestones,
		constraints: beforeState.constraints,
		tombstones: input.tombstones,
		deferredNodeIdsByCourse: beforeState.deferredNodeIdsByCourse,
		dailyBudgetMinutes: input.dailyBudgetMinutes,
		todayBudget: input.todayBudget,
		dayBudgetMinutes: input.dayBudgetMinutes,
		hardMaxMinutesByDate: input.hardMaxMinutesByDate,
		slotsByDate: input.slotsByDate,
		horizonDays: input.horizonDays,
		energyLevel: input.energyLevel,
		nowMs: input.nowMs,
	});

	const afterSim = simulateHorizonFeasibility({
		nodes: input.nodes,
		chains: input.chains,
		states: input.states,
		courseStates: input.courseStates,
		terms: input.terms,
		courses: afterState.courses,
		chapters: afterState.chapters,
		milestones: afterState.milestones,
		constraints: afterState.constraints,
		tombstones: input.tombstones,
		deferredNodeIdsByCourse: afterState.deferredNodeIdsByCourse,
		dailyBudgetMinutes: input.dailyBudgetMinutes,
		todayBudget: input.todayBudget,
		dayBudgetMinutes: input.dayBudgetMinutes,
		hardMaxMinutesByDate: input.hardMaxMinutesByDate,
		slotsByDate: input.slotsByDate,
		horizonDays: input.horizonDays,
		energyLevel: input.energyLevel,
		nowMs: input.nowMs,
	});

	const beforeByMilestone = new Map(
		beforeSim.milestoneForecasts.map((f) => [f.milestoneId, f]),
	);
	const afterByMilestone = new Map(
		afterSim.milestoneForecasts.map((f) => [f.milestoneId, f]),
	);

	const milestoneIds = [
		...new Set([...beforeByMilestone.keys(), ...afterByMilestone.keys()]),
	];
	const milestoneDiffs: MilestoneReadinessDiff[] = milestoneIds.map((milestoneId) => {
		const b = beforeByMilestone.get(milestoneId);
		const a = afterByMilestone.get(milestoneId);
		const ref = a ?? b!;
		const beforeReadiness = b?.projectedReadiness ?? null;
		const afterReadiness = a?.projectedReadiness ?? null;
		const deltaReadiness =
			beforeReadiness !== null && afterReadiness !== null
				? +(afterReadiness - beforeReadiness).toFixed(4)
				: null;
		return {
			milestoneId,
			courseId: ref.courseId,
			title: ref.title,
			dueDate: ref.dueDate,
			targetRetention: ref.targetRetention,
			beforeReadiness,
			afterReadiness,
			deltaReadiness,
			beforeFeasible: b?.feasible ?? false,
			afterFeasible: a?.feasible ?? false,
			beforeStatus: b?.status ?? "unknown",
			afterStatus: a?.status ?? "unknown",
			beforeRiskReasons: b?.riskReasons ?? [],
			afterRiskReasons: a?.riskReasons ?? [],
		};
	});

	const forgettingRiskBefore = beforeSim.forgettingRiskNodeIds.length;
	const forgettingRiskAfter = afterSim.forgettingRiskNodeIds.length;

	return {
		patchId: patch.patchId,
		summary: patch.summary,
		horizonDays: afterSim.horizonDays,
		beforeFeasible: beforeSim.feasible,
		afterFeasible: afterSim.feasible,
		beforeAvailableMinutes: beforeSim.totalAvailableMinutes,
		afterAvailableMinutes: afterSim.totalAvailableMinutes,
		deltaAvailableMinutes: afterSim.totalAvailableMinutes - beforeSim.totalAvailableMinutes,
		forgettingRiskBefore,
		forgettingRiskAfter,
		deltaForgettingRisk: forgettingRiskAfter - forgettingRiskBefore,
		forgettingRiskNodeIdsAfter: afterSim.forgettingRiskNodeIds,
		deferredNodeCountBefore: countDeferredNodes(beforeState.deferredNodeIdsByCourse),
		deferredNodeCountAfter: countDeferredNodes(afterState.deferredNodeIdsByCourse),
		affectedCourseIds: collectAffectedCourses(patch, input.chapters),
		milestoneDiffs,
	};
}
