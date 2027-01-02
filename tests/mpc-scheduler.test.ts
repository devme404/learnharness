import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	computeOuterFringe,
	createInitialDerivedNodeState,
	previewSchedulePatch,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type CourseScope,
	type DerivedNodeState,
	type GraphChain,
	type Milestone,
	type NaturalChapter,
	type ScheduleConstraint,
	type SchedulePatch,
	type ScopedGraphNode,
	type TombstoneEntry,
} from "../src/core/index.ts";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");

function makeNode(
	id: string,
	name: string,
	courseIds: string[] = ["c1"],
	kliType: ScopedGraphNode["kliType"] = "principle",
): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `Proposition ${name}`,
		courseIds,
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test_entity" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType,
		repTags: ["symbolic"],
		surfaceTerms: [{ term: name, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

function makeCourse(
	courseId: string,
	lifecycle: CourseScope["lifecycle"] = "active",
	dailyWeight = 1.0,
): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle,
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
		dailyWeight,
	};
}

function makeGroundedState(
	nodeId: string,
	opts: {
		grounding?: DerivedNodeState["grounding"];
		tier?: DerivedNodeState["tier"];
		stability?: number;
		elapsedDays?: number;
		dueOffsetDays?: number;
		reps?: number;
		schedulingPolicy?: DerivedNodeState["schedulingPolicy"];
	} = {},
): DerivedNodeState {
	const stability = opts.stability ?? 5;
	const elapsedDays = opts.elapsedDays ?? 0;
	const lastAnchorMs = NOW_MS - elapsedDays * MS_PER_DAY;
	const due = NOW_MS + (opts.dueOffsetDays ?? 3) * MS_PER_DAY;
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: opts.grounding ?? "derived_once",
		tier: opts.tier ?? 1,
		regimeVerified: true,
		schedulingPolicy: opts.schedulingPolicy ?? "active",
		fsrs: {
			due,
			stability,
			difficulty: 5,
			lastAnchorMs,
			implicitStreak: 0,
			reps: opts.reps ?? 1,
			lapses: 0,
			state: 2,
		},
		fluencyEma: 0.85,
	};
}

describe("MPC Scheduler — Outer Fringe", () => {
	it("folds SCC mutual-derivation cycles to prevent deadlock and unlocks downstream", () => {
		const nodes = [makeNode("a", "A"), makeNode("b", "B"), makeNode("c", "C")];
		const chains: GraphChain[] = [
			{ id: "ch1", premises: ["a"], conclusion: "b", provenance: [], createdAt: "" },
			{ id: "ch2", premises: ["b"], conclusion: "a", provenance: [], createdAt: "" },
			{ id: "ch3", premises: ["b"], conclusion: "c", provenance: [], createdAt: "" },
		];

		// Before any SCC member is grounded, {a, b} is root-ready and c is blocked.
		const initial = computeOuterFringe({ nodes, chains, nowMs: NOW_MS });
		assert.deepEqual(
			initial.fringeNodes.map((f) => f.nodeId),
			["a", "b"],
		);
		assert.deepEqual(initial.blockedNodeIds, ["c"]);
		assert.equal(initial.folded.cliques.length, 1);

		// Once 'a' is grounded, the clique satisfies 'c' (and 'b' remains available inside clique).
		const states = new Map<string, DerivedNodeState>([
			["a", makeGroundedState("a", { stability: 8, elapsedDays: 0.5 })],
		]);
		const afterA = computeOuterFringe({ nodes, chains, states, nowMs: NOW_MS });
		assert.deepEqual(
			afterA.fringeNodes.map((f) => f.nodeId),
			["b", "c"],
		);
		assert.deepEqual(afterA.blockedNodeIds, []);
	});

	it("preserves OR derivation routes and enforces natural chapter prerequisites & tombstones", () => {
		const nodes = [
			makeNode("p1", "P1"),
			makeNode("p2", "P2"),
			makeNode("p3", "P3"),
			makeNode("conc", "Conclusion"),
			makeNode("ch2_node", "Chapter 2 Node"),
			makeNode("old_node", "Old Node"),
		];
		const chains: GraphChain[] = [
			{ id: "and_route", premises: ["p1", "p2"], conclusion: "conc", provenance: [], createdAt: "" },
			{ id: "or_route", premises: ["p3"], conclusion: "conc", provenance: [], createdAt: "" },
		];
		const chapters: NaturalChapter[] = [
			{
				chapterId: "ch1",
				courseId: "c1",
				order: 1,
				title: "Ch1",
				targetDate: "2026-12-10",
				materializationStatus: "materialized",
				nodeIds: ["p1", "p2", "p3", "conc"],
			},
			{
				chapterId: "ch2",
				courseId: "c1",
				order: 2,
				title: "Ch2",
				targetDate: "2026-12-15",
				materializationStatus: "materialized",
				nodeIds: ["ch2_node"],
				prerequisiteChapterIds: ["ch1"],
			},
		];
		const tombstones: TombstoneEntry[] = [
			{
				id: "tb1",
				kind: "merge_into",
				fromIds: ["old_node"],
				toId: "p3",
				reason: "duplicate",
				createdAt: "2026-12-01T00:00:00.000Z",
			},
		];
		const states = new Map<string, DerivedNodeState>([
			["p3", makeGroundedState("p3", { stability: 10, elapsedDays: 0.2 })],
		]);

		const res = computeOuterFringe({
			nodes,
			chains,
			tombstones,
			states,
			chapters,
			courses: [makeCourse("c1")],
			nowMs: NOW_MS,
		});

		const fringeIds = res.fringeNodes.map((f) => f.nodeId);
		assert.ok(fringeIds.includes("conc"), "OR route via p3 should unlock conc");
		assert.ok(!fringeIds.includes("ch2_node"), "Ch2 blocked until Ch1 is covered");
		assert.ok(!fringeIds.includes("old_node"), "Retired tombstone source must not appear");
		assert.ok(res.retiredNodeIds.includes("old_node"));
	});
});

describe("MPC Scheduler — Daily Queue", () => {
	it("inserts a 5-min prerequisite warmup before new_encode when prerequisite R < 0.75", () => {
		const nodes = [
			makeNode("prereq", "Decayed Prerequisite"),
			makeNode("target", "New Concept"),
		];
		const chains: GraphChain[] = [
			{ id: "c1", premises: ["prereq"], conclusion: "target", provenance: [], createdAt: "" },
		];
		// With stability=1 day and elapsed=10 days, FSRS-6 R(10, 1) is ~0.69 (< 0.75).
		const states = new Map<string, DerivedNodeState>([
			[
				"prereq",
				makeGroundedState("prereq", {
					stability: 1,
					elapsedDays: 10,
					dueOffsetDays: 5, // not yet strictly past due, caught by weak-premise warmup!
				}),
			],
		]);

		const res = solveDailyQueue({
			nodes,
			chains,
			states,
			courses: [makeCourse("c1")],
			budgetMinutes: 40,
			nowMs: NOW_MS,
		});

		assert.equal(res.items.length, 2);
		assert.equal(res.items[0]!.actionKind, "warmup_review");
		assert.equal(res.items[0]!.nodeId, "prereq");
		assert.equal(res.items[0]!.estimatedMinutes, 5);
		assert.equal(res.items[0]!.isWarmupForNodeId, "target");
		assert.ok(res.items[0]!.retrievability < 0.75);
		assert.equal(res.items[1]!.actionKind, "new_encode");
		assert.equal(res.items[1]!.nodeId, "target");
	});

	it("keeps continuous course blocks including grouped practice/reviews", () => {
		const nodes = [
			makeNode("e_a1", "Encode A1", ["cA"]),
			makeNode("e_a2", "Encode A2", ["cA"]),
			makeNode("e_b1", "Encode B1", ["cB"]),
			makeNode("p_a1", "Practice A1", ["cA"]),
			makeNode("p_a2", "Practice A2", ["cA"]),
			makeNode("p_b1", "Practice B1", ["cB"]),
			makeNode("p_b2", "Practice B2", ["cB"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["p_a1", makeGroundedState("p_a1", { stability: 2, elapsedDays: 2, dueOffsetDays: -1, reps: 2 })],
			["p_a2", makeGroundedState("p_a2", { stability: 2, elapsedDays: 2, dueOffsetDays: -1, reps: 2 })],
			["p_b1", makeGroundedState("p_b1", { stability: 2, elapsedDays: 2, dueOffsetDays: -1, reps: 2 })],
			["p_b2", makeGroundedState("p_b2", { stability: 2, elapsedDays: 2, dueOffsetDays: -1, reps: 2 })],
		]);

		const res = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("cA"), makeCourse("cB")],
			budgetMinutes: 120,
			energyLevel: "normal",
			nowMs: NOW_MS,
		});

		const encodeItems = res.items.filter((i) => i.actionKind === "new_encode");
		assert.equal(encodeItems.length, 3);
		// Same-course encoding items must be contiguous (no cA -> cB -> cA split).
		const encodeCourses = encodeItems.map((i) => i.courseId);
		const encodeTransitions = encodeCourses.filter(
			(c, idx) => idx > 0 && c !== encodeCourses[idx - 1],
		).length;
		assert.equal(
			encodeTransitions,
			1,
			`Expected contiguous encoding blocks, got ${encodeCourses.join(",")}`,
		);

		const practiceItems = res.items.filter((i) => i.actionKind === "practice_interleave");
		assert.equal(practiceItems.length, 4);
		// Every item belongs to one continuous course block, including practice/reviews.
		const allCourses = res.items.map((i) => i.courseId);
		const blockTransitions = allCourses.filter(
			(c, idx) => idx > 0 && c !== allCourses[idx - 1],
		).length;
		assert.equal(
			blockTransitions,
			1,
			`Expected continuous course blocks, got ${allCourses.join(",")}`,
		);
		// Practice/reviews are grouped by course instead of cross-course interleaving.
		const practiceCourses = practiceItems.map((i) => i.courseId);
		const practiceTransitions = practiceCourses.filter(
			(c, idx) => idx > 0 && c !== practiceCourses[idx - 1],
		).length;
		assert.equal(
			practiceTransitions,
			1,
			`Expected grouped practice/reviews, got ${practiceCourses.join(",")}`,
		);
	});

	it("filters archived courses and shadow_retired nodes, and down-ranks heavy tasks at low energy", () => {
		const nodes = [
			makeNode("arch_n", "Archived", ["c_arch"]),
			makeNode("ret_n", "Retired", ["c_act"]),
			makeNode("heavy_new", "Heavy New Synthesis", ["c_act"], "strategy"),
			makeNode("light_rev", "Quick Recall", ["c_act"], "fact"),
		];
		const states = new Map<string, DerivedNodeState>([
			["ret_n", makeGroundedState("ret_n", { schedulingPolicy: "shadow_retired", dueOffsetDays: -2 })],
			["light_rev", makeGroundedState("light_rev", { stability: 2, elapsedDays: 3, dueOffsetDays: -1, tier: 1, reps: 1 })],
		]);

		const res = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c_arch", "archived"), makeCourse("c_act", "active")],
			budgetMinutes: 10,
			energyLevel: "low",
			nowMs: NOW_MS,
		});

		const itemNodeIds = res.items.map((i) => i.nodeId);
		assert.ok(!itemNodeIds.includes("arch_n"));
		assert.ok(!itemNodeIds.includes("ret_n"));
		assert.deepEqual(itemNodeIds, ["light_rev"]);
	});
});

describe("MPC Scheduler — Horizon Triage & Patch Preview", () => {
	it("produces deterministic triage deferring peripheral nodes while protecting hubs", () => {
		// 2 core hubs with high out-degree feeding downstream concepts, plus 4 peripheral leaves.
		const nodes = [
			makeNode("hub1", "Core Hub 1"),
			makeNode("hub2", "Core Hub 2"),
			makeNode("d1", "Dependent 1"),
			makeNode("d2", "Dependent 2"),
			makeNode("d3", "Dependent 3"),
			makeNode("d4", "Dependent 4"),
			makeNode("leaf1", "Peripheral Leaf 1"),
			makeNode("leaf2", "Peripheral Leaf 2"),
			makeNode("leaf3", "Peripheral Leaf 3"),
			makeNode("leaf4", "Peripheral Leaf 4"),
		];
		const chains: GraphChain[] = [
			{ id: "c1", premises: ["hub1"], conclusion: "d1", provenance: [], createdAt: "" },
			{ id: "c2", premises: ["hub1"], conclusion: "d2", provenance: [], createdAt: "" },
			{ id: "c3", premises: ["hub2"], conclusion: "d3", provenance: [], createdAt: "" },
			{ id: "c4", premises: ["hub2"], conclusion: "d4", provenance: [], createdAt: "" },
		];
		const milestones: Milestone[] = [
			{
				milestoneId: "m1",
				courseId: "c1",
				title: "Midterm Exam",
				kind: "exam",
				dueDate: "2026-12-21T00:00:00.000Z",
				chapterIds: [],
				nodeIds: ["hub1", "hub2", "d1", "d2", "d3", "d4"],
				targetRetention: 0.85,
			},
		];

		// Very tight daily budget (5 min/day * 14 days = 70 min total < 10*15=150 min) -> infeasible.
		const sim = simulateHorizonFeasibility({
			nodes,
			chains,
			courses: [makeCourse("c1")],
			chapters: [],
			milestones,
			dailyBudgetMinutes: 5,
			horizonDays: 14,
			nowMs: NOW_MS,
		});

		assert.equal(sim.feasible, false);
		assert.ok(sim.triageProposal !== null);
		const triage = sim.triageProposal!;
		assert.ok(triage.preservedHubNodeIds.includes("hub1"));
		assert.ok(triage.preservedHubNodeIds.includes("hub2"));
		assert.ok(triage.recommendedDeferrals.length > 0);
		for (const def of triage.recommendedDeferrals) {
			assert.notEqual(def.nodeId, "hub1");
			assert.notEqual(def.nodeId, "hub2");
			assert.equal(def.outDegree, 0);
		}
		assert.ok(triage.estimatedMinutesSaved > 0);
	});

	it("previews readiness and forgetting-risk deltas for SchedulePatch without mutating inputs", () => {
		const nodes = [
			makeNode("n1", "Core 1", ["c1"]),
			makeNode("n2", "Core 2", ["c1"]),
			makeNode("n3", "Side 1", ["c2"]),
			makeNode("n4", "Side 2", ["c2"]),
		];
		const courses = [makeCourse("c1", "active", 1), makeCourse("c2", "active", 2)];
		const chapters: NaturalChapter[] = [
			{
				chapterId: "ch1",
				courseId: "c1",
				order: 1,
				title: "C1 Ch1",
				targetDate: "2026-12-10",
				materializationStatus: "materialized",
				nodeIds: ["n1", "n2"],
			},
			{
				chapterId: "ch2",
				courseId: "c2",
				order: 1,
				title: "C2 Ch1",
				targetDate: "2026-12-10",
				materializationStatus: "materialized",
				nodeIds: ["n3", "n4"],
			},
		];
		const milestones: Milestone[] = [
			{
				milestoneId: "m_c1",
				courseId: "c1",
				title: "C1 Exam",
				kind: "exam",
				dueDate: "2026-12-14T00:00:00.000Z",
				chapterIds: ["ch1"],
				targetRetention: 0.8,
			},
		];
		const blackoutConstraint: ScheduleConstraint = {
			id: "con_blackout",
			kind: "blackout_dates",
			startDate: "2026-12-07",
			endDate: "2026-12-20",
			active: true,
			createdAt: "2026-12-07T00:00:00.000Z",
		};
		const patch: SchedulePatch = {
			patchId: "p_lift_blackout",
			summary: "Remove blackout so C1 Exam becomes feasible",
			operations: [{ op: "remove_constraint", constraintId: "con_blackout" }],
			createdAt: "2026-12-07T00:00:00.000Z",
		};

		const preview = previewSchedulePatch(
			{
				nodes,
				chains: [],
				courses,
				chapters,
				milestones,
				constraints: [blackoutConstraint],
				dailyBudgetMinutes: 45,
				horizonDays: 14,
				nowMs: NOW_MS,
			},
			patch,
		);

		assert.equal(preview.beforeFeasible, false);
		assert.equal(preview.afterFeasible, true);
		assert.ok(preview.deltaAvailableMinutes > 0);
		assert.ok(preview.deltaForgettingRisk < 0);
		assert.equal(preview.milestoneDiffs.length, 1);
		assert.ok((preview.milestoneDiffs[0]!.deltaReadiness ?? 0) > 0);
	});
});

describe("MPC Scheduler — supporting nodes", () => {
	const supporting = (id: string, name: string): ScopedGraphNode => ({
		...makeNode(id, name),
		nodeRole: "supporting",
	});

	it("keeps supporting nodes out of the outer fringe and the daily queue in every state", () => {
		const fringe = computeOuterFringe({
			nodes: [supporting("s1", "Metaphor Node"), makeNode("c1", "Concept Node")],
			chains: [],
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			fringe.fringeNodes.map((f) => f.nodeId),
			["c1"],
		);

		// Unseen supporting node: never encoded.
		const unseen = solveDailyQueue({
			nodes: [supporting("s2", "Supporting Unseen")],
			chains: [],
			nowMs: NOW_MS,
		});
		assert.equal(unseen.items.length, 0);

		// Grounded, overdue, misconception-bearing supporting node: never
		// repaired or probed either.
		const states = new Map<string, DerivedNodeState>([
			[
				"s3",
				{
					...makeGroundedState("s3", {
						stability: 2,
						elapsedDays: 4,
						dueOffsetDays: -2,
						reps: 2,
					}),
					activeMisconceptions: ["structural"],
				},
			],
		]);
		const grounded = solveDailyQueue({
			nodes: [supporting("s3", "Supporting Grounded")],
			chains: [],
			states,
			nowMs: NOW_MS,
		});
		assert.equal(grounded.items.length, 0);
	});

	it("never blocks a concept whose premise is supporting, and triggers no warmup for it", () => {
		const nodes = [supporting("s", "Analogy"), makeNode("concept", "Real Concept")];
		const chains: GraphChain[] = [
			{ id: "ch", premises: ["s"], conclusion: "concept", provenance: [], createdAt: "" },
		];
		// The supporting premise is decayed — the old code would have inserted a
		// 5-minute warmup review for a node that never enters the queue.
		const states = new Map<string, DerivedNodeState>([
			["s", makeGroundedState("s", { stability: 1, elapsedDays: 10, dueOffsetDays: 5 })],
		]);

		const fringe = computeOuterFringe({ nodes, chains, states, nowMs: NOW_MS });
		assert.deepEqual(fringe.blockedNodeIds, []);
		const concept = fringe.fringeNodes.find((f) => f.nodeId === "concept");
		assert.ok(concept);
		assert.equal(concept.isRoot, true);
		assert.deepEqual(concept.weakPremiseIds, []);

		const queue = solveDailyQueue({ nodes, chains, states, nowMs: NOW_MS });
		assert.deepEqual(
			queue.items.map((item) => item.actionKind),
			["new_encode"],
		);
		assert.equal(queue.items[0]!.nodeId, "concept");
	});

	it("drops an accumulated supporting role when a later row has no nodeRole", () => {
		const supportingFirst = supporting("mixed", "Supporting First");
		const { nodeRole: _ignoredRole, ...legacyRow } = makeNode("mixed", "Legacy Row");
		const states = new Map<string, DerivedNodeState>([
			[
				"mixed",
				makeGroundedState("mixed", {
					stability: 2,
					elapsedDays: 4,
					dueOffsetDays: -2,
					reps: 2,
				}),
			],
		]);

		const queue = solveDailyQueue({
			nodes: [supportingFirst, legacyRow],
			chains: [],
			states,
			nowMs: NOW_MS,
		});
		assert.equal(queue.items.length, 1);
		assert.equal(queue.items[0]!.nodeId, "mixed");
	});

	it("treats a node as schedulable when any row for its id is not supporting", () => {
		const nodes = [
			supporting("both", "Merged Supporting Row"),
			makeNode("both", "Merged Concept Row"),
		];
		const fringe = computeOuterFringe({ nodes, chains: [], nowMs: NOW_MS });
		assert.deepEqual(
			fringe.fringeNodes.map((f) => f.nodeId),
			["both"],
		);
		const queue = solveDailyQueue({ nodes, chains: [], nowMs: NOW_MS });
		assert.equal(queue.items[0]?.actionKind, "new_encode");
	});

	it("enforces 30% per-chapter deferral cap and protects procedure/strategy nodes over facts", () => {
		const course: CourseScope = {
			courseId: "MATH201",
			termId: "t1",
			title: "Prob",
			memoryPoolId: "formal_derivation",
			lifecycle: "active",
			prerequisiteCourseIds: [],
			assessmentProfile: { formats: ["exam"] },
			targetRetentionBand: [0.8, 0.9],
		};
		const nodes: ScopedGraphNode[] = [
			makeNode("n1", "Proc 1", ["MATH201"], "procedure"),
			makeNode("n2", "Strat 1", ["MATH201"], "strategy"),
			makeNode("n3", "Fact 1", ["MATH201"], "fact"),
			makeNode("n4", "Fact 2", ["MATH201"], "fact"),
			makeNode("n5", "Fact 3", ["MATH201"], "fact"),
		];
		const chapter: NaturalChapter = {
			chapterId: "ch1",
			courseId: "MATH201",
			order: 1,
			title: "Ch 1",
			targetDate: "2027-01-05",
			materializationStatus: "materialized",
			nodeIds: nodes.map((n) => n.id),
		};
		const milestone: Milestone = {
			milestoneId: "ms1",
			courseId: "MATH201",
			title: "Final",
			kind: "exam",
			dueDate: "2027-01-06",
			chapterIds: ["ch1"],
		};

		const sim = simulateHorizonFeasibility({
			nodes,
			chains: [],
			courses: [course],
			chapters: [chapter],
			milestones: [milestone],
			dailyBudgetMinutes: 2,
			horizonDays: 14,
			nowMs: Date.parse("2026-12-29T00:00:00.000Z"),
		});
		const deferred = sim.triageProposal?.recommendedDeferrals ?? [];
		assert.ok(deferred.length <= 1, `Expected <= 1 deferral, got ${deferred.length}`);
		if (deferred.length === 1) {
			assert.ok(["n3", "n4", "n5"].includes(deferred[0]!.nodeId));
		}
	});
});
