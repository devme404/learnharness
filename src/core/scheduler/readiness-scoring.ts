/**
 * Energy-level normalization, milestone linkage, and readiness-gain scoring
 * for the unified MPC daily queue solver.
 */

import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
} from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import type { GraphChain } from "../contracts/graph.ts";
import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import { isCourseSchedulable } from "../curriculum/model.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";

const MS_PER_DAY = 86_400_000;

export type EnergyLevel = "low" | "normal" | "high" | number;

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

export function buildMilestoneLinkage(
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

export function computeExpectedReadinessGain(params: {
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

export function isHighLoadTask(
	node: { kliType?: string },
	actionKind: string,
	state?: DerivedNodeState,
): boolean {
	if (actionKind === "warmup_review" || actionKind === "review_recall" || actionKind === "l2_probe") {
		return false;
	}
	if (actionKind === "new_encode") return true;
	if (node.kliType === "strategy" || node.kliType === "principle") return true;
	if (state && state.tier >= 2) return true;
	return false;
}
