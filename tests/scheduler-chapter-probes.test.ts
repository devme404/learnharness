/**
 * Scheduler renewal: chapter-ordered new teaching, continuous course blocks,
 * grouped chapter external probes (20% aggregate cap), and multi-target
 * forecast/triage advancement. Synthetic fixtures only.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createInitialDerivedNodeState,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type CourseScope,
	type DerivedNodeState,
	type GraphChain,
	type Milestone,
	type NaturalChapter,
	type ScopedGraphNode,
} from "../src/core/index.ts";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2026-12-17T04:00:00.000Z"); // 12:00 Shanghai

function makeNode(
	id: string,
	courseIds: string[] = ["c1"],
	statement = `Proposition ${id}`,
): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement,
		courseIds,
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test_entity" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [{ term: id, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

function makeCourse(courseId: string): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
		dailyWeight: 1,
	};
}

function chapter(
	courseId: string,
	chapterId: string,
	order: number,
	title: string,
	nodeIds: string[],
	overrides: Partial<NaturalChapter> = {},
): NaturalChapter {
	return {
		chapterId,
		courseId,
		order,
		title,
		materializationStatus: "materialized",
		nodeIds,
		estimatedMinutes: 30,
		...overrides,
	};
}

function grounded(nodeId: string): DerivedNodeState {
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: "derived_once",
		tier: 1,
		regimeVerified: true,
		schedulingPolicy: "active",
		fsrs: {
			due: NOW_MS - 1 * MS_PER_DAY,
			stability: 2,
			difficulty: 5,
			lastAnchorMs: NOW_MS - 4 * MS_PER_DAY,
			implicitStreak: 0,
			reps: 2,
			lapses: 0,
			state: 2,
		},
		fluencyEma: 0.85,
	};
}

function external(nodeId: string): DerivedNodeState {
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: "externally_covered",
		tier: 0,
		regimeVerified: false,
		schedulingPolicy: "active",
		fsrs: {
			...createInitialDerivedNodeState(nodeId).fsrs,
			reps: 0,
		},
	};
}

describe("chapter-gated new teaching", () => {
	it("teaches only the earliest uncovered chapter in order and counts grounded external coverage", () => {
		const nodes = [
			makeNode("a"),
			makeNode("b"),
			makeNode("c"),
			makeNode("d"),
		];
		const chapters = [
			chapter("c1", "ch1", 1, "One", ["a", "b"]),
			chapter("c1", "ch2", 2, "Two", ["c"]),
			chapter("c1", "ch3", 3, "Three", ["d"]),
		];
		const courses = [makeCourse("c1")];
		const partlyExternal = new Map<string, DerivedNodeState>([
			["a", external("a")],
		]);
		const first = solveDailyQueue({
			nodes,
			chains: [],
			states: partlyExternal,
			courses,
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			first.items
				.filter((item) => item.actionKind === "new_encode")
				.map((item) => item.nodeId),
			["b"],
			"a later chapter is blocked while chapter one still has unseen b (external a already counts covered)",
		);

		const coveredFirst = new Map<string, DerivedNodeState>([
			["a", external("a")],
			["b", external("b")],
		]);
		const second = solveDailyQueue({
			nodes,
			chains: [],
			states: coveredFirst,
			courses,
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			second.items
				.filter((item) => item.actionKind === "new_encode")
				.map((item) => item.nodeId),
			["c"],
			"externally grounded nodes cover chapter one and unlock chapter two only",
		);
	});

	it("respects skipped chapters and deferred nodes, and handles missing chapter mappings", () => {
		const nodes = [
			makeNode("skipped_node"),
			makeNode("deferred_node"),
			makeNode("next_node"),
			makeNode("unmapped_node"),
		];
		const chapters = [
			chapter("c1", "ch1", 1, "Skipped", ["skipped_node"], {
				materializationStatus: "skipped",
			}),
			chapter("c1", "ch2", 2, "Deferred", ["deferred_node"]),
			chapter("c1", "ch3", 3, "Next", ["next_node"]),
		];
		const result = solveDailyQueue({
			nodes,
			chains: [],
			courses: [makeCourse("c1")],
			chapters,
			deferredNodeIdsByCourse: { c1: ["deferred_node"] },
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		const newIds = result.items
			.filter((item) => item.actionKind === "new_encode")
			.map((item) => item.nodeId);
		assert.ok(!newIds.includes("skipped_node"), "explicit skip stays retired");
		assert.ok(!newIds.includes("deferred_node"), "explicit deferral stays unscheduled");
		assert.ok(newIds.includes("next_node"), "deferral does not starve the next chapter forever");
		assert.ok(
			newIds.includes("unmapped_node"),
			"a node with no chapter mapping is not starved by chapter gating",
		);
	});

	it("does not skip a pending skeleton gap but allows completion or missing-chapter courses", () => {
		const nodes = [makeNode("later"), makeNode("free", ["c2"])];
		const courses = [makeCourse("c1"), makeCourse("c2")];
		const skeletonGap = [
			chapter("c1", "ch1", 1, "Outline gap", [], {
				materializationStatus: "skeleton",
				keyPoints: ["pending outline"],
			}),
			chapter("c1", "ch2", 2, "Materialized later", ["later"]),
		];
		const blocked = solveDailyQueue({
			nodes,
			chains: [],
			courses,
			chapters: skeletonGap,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		const blockedNewIds = blocked.items
			.filter((item) => item.actionKind === "new_encode")
			.map((item) => item.nodeId);
		assert.ok(!blockedNewIds.includes("later"), "later chapter cannot skip the skeleton gap");
		assert.ok(blockedNewIds.includes("free"), "a course with no chapters still teaches freely");

		const coveredGap = skeletonGap.map((ch) =>
			ch.chapterId === "ch1"
				? { ...ch, externallyCoveredAt: new Date(NOW_MS - MS_PER_DAY).toISOString() }
				: ch,
		);
		const unblocked = solveDailyQueue({
			nodes,
			chains: [],
			courses,
			chapters: coveredGap,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.ok(
			unblocked.items.some(
				(item) => item.actionKind === "new_encode" && item.nodeId === "later",
			),
			"explicit lecture coverage resolves the skeleton gap",
		);
	});

	it("uses an allowed shared-node course when the primary course is gated, preserving graph prerequisites", () => {
		const nodes = [
			makeNode("a_gate", ["cA"]),
			makeNode("shared", ["cA", "cB"]),
			makeNode("prereq", ["cA"]),
			makeNode("dependent", ["cA"]),
		];
		const chapters = [
			chapter("cA", "chA1", 1, "A1", ["a_gate", "prereq", "dependent"]),
			chapter("cA", "chA2", 2, "A2", ["shared"]),
			chapter("cB", "chB1", 1, "B1", ["shared"]),
		];
		const chains: GraphChain[] = [
			{ id: "chain", premises: ["prereq"], conclusion: "dependent", provenance: [], createdAt: "" },
		];
		const result = solveDailyQueue({
			nodes,
			chains,
			courses: [makeCourse("cA"), makeCourse("cB")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		const newItems = result.items.filter((item) => item.actionKind === "new_encode");
		const shared = newItems.find((item) => item.nodeId === "shared");
		assert.ok(shared, "shared node is not starved by cA's gated chapter");
		assert.equal(shared!.courseId, "cB");
		assert.ok(
			!newItems.some((item) => item.nodeId === "dependent") ||
				newItems.some((item) => item.actionKind === "warmup_review"),
			"graph prerequisite logic remains in charge of dependent readiness",
		);
	});
});

describe("continuous course blocks and grouped chapter probes", () => {
	it("groups eligible l2_probe nodes per chapter with title, targets, representative nodeId, and chapter order", () => {
		const nodes = [
			makeNode("s1", ["c1"], "Statement s1"),
			makeNode("l2", ["c1"], "Statement l2"),
			makeNode("m2", ["c1"], "Statement m2"),
			makeNode("i1", ["c1"], "Statement i1"),
		];
		const chapters = [
			chapter("c1", "ch3", 3, "Integrals", ["i1"]),
			chapter("c1", "ch1", 1, "Derivatives", ["s1"]),
			chapter("c1", "ch2", 2, "Limits", ["l2", "m2"]),
		];
		const states = new Map<string, DerivedNodeState>(
			nodes.map((node) => [node.id, external(node.id)]),
		);
		const input = {
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 180,
			nowMs: NOW_MS,
		};
		const result = solveDailyQueue(input);
		const probes = result.items.filter((item) => item.actionKind === "l2_probe");
		assert.deepEqual(
			probes.map((item) => item.chapterId),
			["ch1", "ch2", "ch3"],
			"probe groups appear in chapter order",
		);
		assert.deepEqual(
			probes.map((item) => item.title),
			["Derivatives", "Limits", "Integrals"],
		);
		assert.equal(probes[0]!.probeTargets?.length, 1, "single-node chapter still carries probeTargets");
		assert.deepEqual(probes[0]!.probeTargets, [
			{ id: "s1", name: "s1", statement: "Statement s1" },
		]);
		assert.equal(probes[0]!.nodeId, "s1");
		assert.deepEqual(
			probes[1]!.probeTargets?.map((target) => target.id),
			["l2", "m2"],
		);
		assert.equal(probes[1]!.title, "Limits");
		assert.equal(probes[1]!.nodeId, "l2");
		assert.equal(probes[1]!.estimatedMinutes, 6);

		const itemIds = probes.map((item) => item.itemId);
		assert.equal(new Set(itemIds).size, itemIds.length, "grouped probe itemIds are unique");
		const repeated = solveDailyQueue(input);
		assert.deepEqual(
			repeated.items
				.filter((item) => item.actionKind === "l2_probe")
				.map((item) => item.itemId),
			itemIds,
			"itemIds stay stable",
		);
	});

	it("enforces the aggregate 20% probe-minute cap in chapter order", () => {
		const nodes = [
			makeNode("n1"),
			makeNode("n2"),
			makeNode("n3"),
			makeNode("n4"),
			makeNode("n5"),
		];
		const chapters = [
			chapter("c1", "ch1", 1, "One", ["n1", "n2"]),
			chapter("c1", "ch2", 2, "Two", ["n3"]),
			chapter("c1", "ch3", 3, "Three", ["n4"]),
			chapter("c1", "ch4", 4, "Four", ["n5"]),
		];
		const states = new Map<string, DerivedNodeState>(
			nodes.map((node) => [node.id, external(node.id)]),
		);
		const capped = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		const probes = capped.items.filter((item) => item.actionKind === "l2_probe");
		const probeMinutes = probes.reduce((sum, item) => sum + item.estimatedMinutes, 0);
		assert.equal(probeMinutes, 12, "60 available minutes caps probes at floor(20%)");
		assert.deepEqual(
			probes.map((item) => item.chapterId),
			["ch1", "ch2"],
			"earliest chapters claim the probe cap",
		);
		assert.equal(probes[0]!.probeTargets?.length, 2);
		assert.ok(
			capped.unplacedItems.some(
				(item) => item.actionKind === "l2_probe" && item.reason === "l2_probe_cap",
			),
		);

		const tight = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 20,
			nowMs: NOW_MS,
		});
		assert.equal(
			tight.items.filter((item) => item.actionKind === "l2_probe").length,
			0,
			"a 6-minute probe cannot exceed a 4-minute aggregate cap",
		);
	});

	it("keeps new teaching, grouped probes, and practice/reviews in continuous course blocks", () => {
		const nodes = [
			makeNode("a_new", ["cA"]),
			makeNode("a_probe", ["cA"]),
			makeNode("a_review", ["cA"]),
			makeNode("b_new", ["cB"]),
			makeNode("b_probe", ["cB"]),
			makeNode("b_review", ["cB"]),
		];
		const chapters = [
			chapter("cA", "chA_teach", 1, "A Teach", ["a_new"]),
			chapter("cA", "chA_probe", 2, "A Probe", ["a_probe"]),
			chapter("cA", "chA_review", 3, "A Review", ["a_review"]),
			chapter("cB", "chB_teach", 1, "B Teach", ["b_new"]),
			chapter("cB", "chB_probe", 2, "B Probe", ["b_probe"]),
			chapter("cB", "chB_review", 3, "B Review", ["b_review"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["a_probe", external("a_probe")],
			["a_review", grounded("a_review")],
			["b_probe", external("b_probe")],
			["b_review", grounded("b_review")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("cA"), makeCourse("cB")],
			chapters,
			budgetMinutes: 240,
			nowMs: NOW_MS,
		});
		assert.equal(result.items.length, 6);
		const courseSeq = result.items.map((item) => item.courseId);
		const transitions = courseSeq.filter(
			(course, index) => index > 0 && course !== courseSeq[index - 1],
		);
		assert.equal(transitions.length, 1, `expected one continuous block per course: ${courseSeq.join(",")}`);
		for (const courseId of ["cA", "cB"]) {
			const block = result.items.filter((item) => item.courseId === courseId);
			assert.equal(block[0]!.actionKind, "new_encode");
			assert.ok(block.some((item) => item.actionKind === "l2_probe"));
			assert.ok(block.some((item) => item.actionKind === "practice_interleave"));
		}
	});

	it("puts blocks with ready new teaching before probe-only blocks at normal/high energy, preserving warmups", () => {
		const nodes = [
			makeNode("phy_new", ["phy"]),
			makeNode("phy_weak", ["phy"]),
			makeNode("ee_probe_a", ["ee"]),
			makeNode("ee_probe_b", ["ee"]),
			makeNode("ee_probe_c", ["ee"]),
		];
		const chains: GraphChain[] = [
			{ id: "chain_phy", premises: ["phy_weak"], conclusion: "phy_new", provenance: [], createdAt: "" },
		];
		const chapters = [
			chapter("phy", "ch_phy", 1, "Physics", ["phy_weak", "phy_new"]),
			chapter("ee", "ch_ee", 1, "EE Probe", ["ee_probe_a", "ee_probe_b", "ee_probe_c"]),
		];
		const weak: DerivedNodeState = {
			...createInitialDerivedNodeState("phy_weak"),
			grounding: "derived_once",
			tier: 1,
			regimeVerified: true,
			schedulingPolicy: "active",
			fsrs: {
				due: NOW_MS + 5 * MS_PER_DAY,
				stability: 1,
				difficulty: 5,
				lastAnchorMs: NOW_MS - 10 * MS_PER_DAY,
				implicitStreak: 0,
				reps: 1,
				lapses: 0,
				state: 2,
			},
			fluencyEma: 0.85,
		};
		const states = new Map<string, DerivedNodeState>([
			["phy_weak", weak],
			["ee_probe_a", external("ee_probe_a")],
			["ee_probe_b", external("ee_probe_b")],
			["ee_probe_c", external("ee_probe_c")],
		]);
		const input = {
			nodes,
			chains,
			states,
			courses: [makeCourse("phy"), makeCourse("ee")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		};
		for (const energyLevel of ["normal", "high"] as const) {
			const result = solveDailyQueue({ ...input, energyLevel });
			assert.deepEqual(
				result.items.map((item) => item.actionKind),
				["warmup_review", "new_encode", "l2_probe"],
				`${energyLevel}: ready teaching block leads and warmup stays adjacent`,
			);
			assert.equal(result.items[0]!.isWarmupForNodeId, "phy_new");
			assert.equal(result.items[2]!.courseId, "ee");
		}

		const lowEnergy = solveDailyQueue({ ...input, energyLevel: "low" });
		assert.equal(
			lowEnergy.items[0]!.actionKind,
			"l2_probe",
			"low-energy block order is unchanged",
		);
	});
});

describe("forecast and triage grouped probe targets", () => {
	it("advances every node in a grouped external probe during horizon simulation", () => {
		const nodes = [makeNode("p1"), makeNode("p2")];
		const chapters = [chapter("c1", "ch1", 1, "Probe chapter", ["p1", "p2"])];
		const states = new Map<string, DerivedNodeState>([
			["p1", external("p1")],
			["p2", external("p2")],
		]);
		const milestone: Milestone = {
			milestoneId: "m1",
			courseId: "c1",
			title: "Exam",
			kind: "exam",
			dueDate: new Date(NOW_MS + 3 * MS_PER_DAY).toISOString(),
			chapterIds: ["ch1"],
			targetRetention: 0.8,
		};
		const before = JSON.stringify([...states.entries()]);
		const queue = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		const probe = queue.items.find((item) => item.actionKind === "l2_probe");
		assert.deepEqual(probe?.probeTargets?.map((target) => target.id), ["p1", "p2"]);

		const sim = simulateHorizonFeasibility({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			milestones: [milestone],
			dailyBudgetMinutes: 60,
			horizonDays: 14,
			nowMs: NOW_MS,
		});
		for (const nodeId of ["p1", "p2"]) {
			const finalState = sim.finalStates[nodeId];
			assert.ok(
				finalState?.grounding === "derived_once" ||
					finalState?.grounding === "multiply_grounded",
				`${nodeId} grounded beyond externally_covered by grouped probe`,
			);
			assert.ok((finalState?.fsrs.reps ?? 0) >= 1);
			assert.ok((finalState?.tier ?? 0) >= 1);
		}
		const forecast = sim.milestoneForecasts[0]!;
		assert.equal(forecast.coveredNodeCount, 2);
		assert.equal(forecast.evidenceStatus, "sufficient");
		assert.equal(JSON.stringify([...states.entries()]), before, "inputs stay unmutated");
	});
});
