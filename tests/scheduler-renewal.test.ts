/**
 * Dtudy renewal — daily queue selection, scoped deferrals, course-isolated
 * attribution and triage determinism. Synthetic fixtures only.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	computeOuterFringe,
	createInitialDerivedNodeState,
	replayEpistemicState,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type CourseScope,
	type DerivedNodeState,
	type EpistemicEvent,
	type GraphChain,
	type Milestone,
	type NodeRole,
	type ScopedGraphNode,
} from "../src/core/index.ts";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2026-12-17T04:00:00.000Z"); // 12:00 Shanghai

function makeNode(
	id: string,
	name: string,
	courseIds: string[] = ["c1"],
	nodeRole: NodeRole = "concept",
): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `Proposition ${name}`,
		courseIds,
		nodeRole,
		bearer: { kind: "abstract_formal", entity: "test_entity" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [{ term: name, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

function makeCourse(courseId: string, lifecycle: CourseScope["lifecycle"] = "active"): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle,
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
		dailyWeight: 1,
	};
}

function makeMilestone(
	milestoneId: string,
	courseId: string,
	nodeIds: string[],
	daysFromNow = 5,
): Milestone {
	return {
		milestoneId,
		courseId,
		title: milestoneId,
		kind: "exam",
		dueDate: new Date(NOW_MS + daysFromNow * MS_PER_DAY).toISOString(),
		chapterIds: [],
		nodeIds,
		targetRetention: 0.85,
	};
}

function makeGroundedState(
	nodeId: string,
	opts: {
		stability?: number;
		elapsedDays?: number;
		dueOffsetDays?: number;
		reps?: number;
		state?: DerivedNodeState["fsrs"]["state"];
	} = {},
): DerivedNodeState {
	const stability = opts.stability ?? 5;
	const elapsedDays = opts.elapsedDays ?? 3;
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: "derived_once",
		tier: 1,
		regimeVerified: true,
		schedulingPolicy: "active",
		fsrs: {
			due: NOW_MS + (opts.dueOffsetDays ?? -1) * MS_PER_DAY,
			stability,
			difficulty: 5,
			lastAnchorMs: NOW_MS - elapsedDays * MS_PER_DAY,
			implicitStreak: 0,
			reps: opts.reps ?? 2,
			lapses: 0,
			state: opts.state ?? 2,
		},
		fluencyEma: 0.85,
	};
}

function event(overrides: Partial<EpistemicEvent> & { eventId: string; nodeId: string }): EpistemicEvent {
	return {
		timestamp: new Date(NOW_MS - 3 * MS_PER_DAY).toISOString(),
		sourceKind: "teach_check",
		status: "demonstrated",
		tierEvaluated: 1,
		directAttempt: true,
		hintRung: 0,
		...overrides,
	};
}

describe("Daily queue renewal — external coverage probes and review obligations", () => {
	it("probes an externally covered node once, then routes a failed check to repair/review", () => {
		const nodes = [makeNode("ext", "External Lemma")];
		const courses = [makeCourse("c1")];
		const externalEvent = event({
			eventId: "external_sync:ch1:ext:2026-12-10",
			nodeId: "ext",
			sourceKind: "external_sync",
			status: "slipped",
			tierEvaluated: 0,
			timestamp: new Date(NOW_MS - 7 * MS_PER_DAY).toISOString(),
		});

		const covered = replayEpistemicState([externalEvent], [], [], NOW_MS).get("ext")!;
		assert.equal(covered.grounding, "externally_covered");
		assert.equal(covered.tier, 0);
		assert.equal(covered.fsrs.reps, 0);

		const initialQueue = solveDailyQueue({
			nodes,
			chains: [],
			states: new Map([["ext", covered]]),
			courses,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.equal(initialQueue.items.length, 1);
		assert.equal(initialQueue.items[0]!.actionKind, "l2_probe");

		const failedEvent = event({
			eventId: "teach_check:chat1:ext:failed",
			nodeId: "ext",
			sourceKind: "teach_check",
			status: "failed",
			errorKind: "structural",
			tierEvaluated: 1,
			timestamp: new Date(NOW_MS - 2 * MS_PER_DAY).toISOString(),
		});
		const failed = replayEpistemicState([externalEvent, failedEvent], [], [], NOW_MS).get("ext")!;
		assert.equal(failed.grounding, "externally_covered");
		assert.equal(failed.tier, 0);
		assert.equal(failed.fsrs.reps, 1);
		assert.equal(failed.fsrs.state, 3);

		const repairQueue = solveDailyQueue({
			nodes,
			chains: [],
			states: new Map([["ext", failed]]),
			courses,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.equal(repairQueue.items.length, 1);
		assert.notEqual(repairQueue.items[0]!.actionKind, "l2_probe");
		assert.ok(
			["micro_repair", "review_recall", "practice_interleave"].includes(
				repairQueue.items[0]!.actionKind,
			),
		);
	});

	it("protects overdue relearning items from being crowded out by ten optional external probes", () => {
		const externalNodes = Array.from({ length: 10 }, (_, i) =>
			makeNode(`ext_${i}`, `External ${i}`),
		);
		const dueNode = makeNode("due_relearning", "Overdue Relearning");
		const nodes = [...externalNodes, dueNode];
		const courses = [makeCourse("c1")];
		const events: EpistemicEvent[] = externalNodes.map((node, i) =>
			event({
				eventId: `external_sync:ch:${node.id}:${i}`,
				nodeId: node.id,
				sourceKind: "external_sync",
				status: "slipped",
				tierEvaluated: 0,
				timestamp: new Date(NOW_MS - (8 - i % 3) * MS_PER_DAY).toISOString(),
			}),
		);
		const states = replayEpistemicState(events, [], [], NOW_MS);
		states.set(
			"due_relearning",
			makeGroundedState("due_relearning", {
				dueOffsetDays: -1.4,
				elapsedDays: 4,
				stability: 2,
				reps: 2,
				state: 3,
			}),
		);
		// Milestone weighting makes the optional probes attractive on raw gain.
		const milestone = makeMilestone(
			"m_all_ext",
			"c1",
			externalNodes.map((n) => n.id),
			2,
		);

		const queue = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses,
			milestones: [milestone],
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});

		assert.ok(queue.totalMinutes <= 60);
		const dueItem = queue.items.find((item) => item.nodeId === "due_relearning");
		assert.ok(dueItem, "eligible overdue relearning must not be starved by probes");
		assert.notEqual(dueItem!.actionKind, "l2_probe");
		const probeItems = queue.items.filter((item) => item.actionKind === "l2_probe");
		assert.ok(probeItems.length < 10, "not all optional probes should consume the budget");
	});
});

describe("Deferral scoping and course-isolated attribution", () => {
	const sharedNode = makeNode("shared", "Shared Concept", ["cA", "cB"]);
	const courses = [makeCourse("cA"), makeCourse("cB")];

	it("keeps a shared node eligible through a course that never deferred it", () => {
		const deferred = { cA: ["shared"] };
		const before = JSON.stringify(deferred);

		const fringe = computeOuterFringe({
			nodes: [sharedNode],
			chains: [],
			courses,
			deferredNodeIdsByCourse: deferred,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			fringe.fringeNodes.map((node) => node.nodeId),
			["shared"],
		);

		const queue = solveDailyQueue({
			nodes: [sharedNode],
			chains: [],
			courses,
			deferredNodeIdsByCourse: deferred,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.equal(queue.items.length, 1);
		assert.equal(queue.items[0]!.nodeId, "shared");
		assert.equal(queue.items[0]!.courseId, "cB");

		const sim = simulateHorizonFeasibility({
			nodes: [sharedNode],
			chains: [],
			courses,
			milestones: [
				makeMilestone("mA", "cA", ["shared"], 5),
				makeMilestone("mB", "cB", ["shared"], 5),
			],
			deferredNodeIdsByCourse: deferred,
			dailyBudgetMinutes: 60,
			horizonDays: 14,
			nowMs: NOW_MS,
		});
		const a = sim.milestoneForecasts.find((f) => f.milestoneId === "mA")!;
		const b = sim.milestoneForecasts.find((f) => f.milestoneId === "mB")!;
		assert.equal(a.scopeStatus, "all_deferred");
		assert.equal(a.projectedReadiness, null);
		assert.equal(b.scopeStatus, "confirmed");
		assert.notEqual(b.projectedReadiness, null);

		assert.equal(JSON.stringify(deferred), before, "existing deferrals must not be mutated");
	});

	it("blocks the shared node when every eligible course has deferred it", () => {
		const deferred = { cA: ["shared"], cB: ["shared"] };
		const fringe = computeOuterFringe({
			nodes: [sharedNode],
			chains: [],
			courses,
			deferredNodeIdsByCourse: deferred,
			nowMs: NOW_MS,
		});
		assert.equal(fringe.fringeNodes.length, 0);

		const queue = solveDailyQueue({
			nodes: [sharedNode],
			chains: [],
			courses,
			deferredNodeIdsByCourse: deferred,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.equal(queue.items.length, 0);

		const sim = simulateHorizonFeasibility({
			nodes: [sharedNode],
			chains: [],
			courses,
			milestones: [
				makeMilestone("mA", "cA", ["shared"], 5),
				makeMilestone("mB", "cB", ["shared"], 5),
			],
			deferredNodeIdsByCourse: deferred,
			dailyBudgetMinutes: 60,
			horizonDays: 14,
			nowMs: NOW_MS,
		});
		assert.ok(sim.milestoneForecasts.every((f) => f.scopeStatus === "all_deferred"));
	});

	it("attributes a shared node to the course with grounded evidence without lending state", () => {
		const stateA = new Map<string, DerivedNodeState>();
		const stateB = new Map<string, DerivedNodeState>([
			["shared", makeGroundedState("shared", { dueOffsetDays: -1, reps: 2 })],
		]);
		const queueB = solveDailyQueue({
			nodes: [sharedNode],
			chains: [],
			courses,
			courseStates: { cA: stateA, cB: stateB },
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.equal(queueB.items.length, 1);
		assert.equal(queueB.items[0]!.courseId, "cB");
		assert.notEqual(queueB.items[0]!.actionKind, "new_encode");

		const stateAOnly = new Map<string, DerivedNodeState>([
			["shared", makeGroundedState("shared", { dueOffsetDays: -1, reps: 2 })],
		]);
		const queueA = solveDailyQueue({
			nodes: [sharedNode],
			chains: [],
			courses,
			courseStates: { cA: stateAOnly, cB: new Map() },
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.equal(queueA.items.length, 1);
		assert.equal(queueA.items[0]!.courseId, "cA");
		assert.notEqual(queueA.items[0]!.actionKind, "new_encode");
	});
});

describe("Triage renewal — supporting nodes and deterministic proposals", () => {
	it("excludes supporting nodes from required minutes, risk lists and triage candidates", () => {
		const nodes = [
			makeNode("core", "Core Concept", ["c1"], "concept"),
			makeNode("supporting_leaf", "Supporting Leaf", ["c1"], "supporting"),
		];
		const sim = simulateHorizonFeasibility({
			nodes,
			chains: [],
			courses: [makeCourse("c1")],
			milestones: [makeMilestone("m_core", "c1", ["core"], 6)],
			dailyBudgetMinutes: 1,
			horizonDays: 14,
			nowMs: NOW_MS,
		});
		assert.ok(sim.triageProposal !== null);
		assert.ok(sim.forgettingRiskNodeIds.includes("core"));
		assert.ok(!sim.forgettingRiskNodeIds.includes("supporting_leaf"));
		assert.ok(
			sim.triageProposal!.recommendedDeferrals.every(
				(candidate) => candidate.nodeId !== "supporting_leaf",
			),
		);
		assert.ok(
			sim.triageProposal!.suggestedPatch.operations.every(
				(op) => op.op !== "triage_defer_nodes" || !op.nodeIds.includes("supporting_leaf"),
			),
		);
	});

	it("generates a deterministic non-empty proposal id and operations for the same day", () => {
		const nodes = [
			makeNode("core", "Core Concept"),
			makeNode("leaf", "Peripheral Leaf"),
		];
		const base = {
			nodes,
			chains: [] as GraphChain[],
			courses: [makeCourse("c1")],
			milestones: [makeMilestone("m_core", "c1", ["core"], 6)],
			dailyBudgetMinutes: 1,
			horizonDays: 14,
		};
		const first = simulateHorizonFeasibility({ ...base, nowMs: NOW_MS });
		const second = simulateHorizonFeasibility({ ...base, nowMs: NOW_MS + 5_000 });
		assert.ok(first.triageProposal !== null);
		assert.ok(second.triageProposal !== null);
		assert.ok(first.triageProposal!.suggestedPatch.operations.length > 0);
		assert.equal(first.triageProposal!.proposalId, second.triageProposal!.proposalId);
		assert.equal(
			first.triageProposal!.suggestedPatch.patchId,
			second.triageProposal!.suggestedPatch.patchId,
		);
		assert.deepEqual(
			first.triageProposal!.suggestedPatch.operations,
			second.triageProposal!.suggestedPatch.operations,
		);
	});
});
