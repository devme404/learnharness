/**
 * Focused ordering tests for explicit lecture-covered chapters:
 * probes for earlier chapter.externallyCoveredAt chapters lead later teaching
 * in the same course, without changing selection, caps, low-energy order, or
 * cross-course blocks. Synthetic fixtures only.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createInitialDerivedNodeState,
	solveDailyQueue,
	type CourseScope,
	type DerivedNodeState,
	type GraphChain,
	type NaturalChapter,
	type ScopedGraphNode,
} from "../src/core/index.ts";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");

function makeNode(
	id: string,
	courseIds: string[] = ["c1"],
): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Proposition ${id}`,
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
		createdAt: "2030-03-01T00:00:00.000Z",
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
	nodeIds: string[],
	overrides: Partial<NaturalChapter> = {},
): NaturalChapter {
	return {
		chapterId,
		courseId,
		order,
		title: chapterId,
		materializationStatus: "materialized",
		nodeIds,
		estimatedMinutes: 30,
		...overrides,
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

function weakGround(nodeId: string): DerivedNodeState {
	return {
		...createInitialDerivedNodeState(nodeId),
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
}

const COVERED_AT = "2030-03-01T00:00:00.000Z";

describe("explicit externally covered chapter probe ordering", () => {
	it("puts an earlier covered chapter probe before later chapter teaching in the same course", () => {
		const nodes = [makeNode("probe_ch1"), makeNode("new_ch2")];
		const chapters = [
			chapter("c1", "ch1", 1, ["probe_ch1"], { externallyCoveredAt: COVERED_AT }),
			chapter("c1", "ch2", 2, ["new_ch2"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["probe_ch1", external("probe_ch1")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			result.items.map((item) => [item.actionKind, item.chapterId, item.courseId]),
			[
				["l2_probe", "ch1", "c1"],
				["new_encode", "ch2", "c1"],
			],
		);
	});

	it("keeps later chapter warmup adjacent to its lesson after the earlier covered probe", () => {
		const nodes = [
			makeNode("probe_ch1"),
			makeNode("weak_premise"),
			makeNode("new_ch2"),
		];
		const chains: GraphChain[] = [
			{
				id: "chain_ch2",
				premises: ["weak_premise"],
				conclusion: "new_ch2",
				provenance: [],
				createdAt: "",
			},
		];
		const chapters = [
			chapter("c1", "ch1", 1, ["probe_ch1"], { externallyCoveredAt: COVERED_AT }),
			chapter("c1", "ch2", 2, ["weak_premise", "new_ch2"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["probe_ch1", external("probe_ch1")],
			["weak_premise", weakGround("weak_premise")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains,
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			result.items.map((item) => item.actionKind),
			["l2_probe", "warmup_review", "new_encode"],
		);
		assert.equal(result.items[1]!.isWarmupForNodeId, "new_ch2");
		assert.equal(result.items[2]!.nodeId, "new_ch2");
	});

	it("keeps earlier new lessons before later explicitly covered probes", () => {
		const nodes = [makeNode("new_ch1"), makeNode("probe_ch2")];
		const chapters = [
			chapter("c1", "ch1", 1, ["new_ch1"]),
			chapter("c1", "ch2", 2, ["probe_ch2"], { externallyCoveredAt: COVERED_AT }),
		];
		const states = new Map<string, DerivedNodeState>([
			["probe_ch2", external("probe_ch2")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			result.items.map((item) => [item.actionKind, item.chapterId]),
			[
				["new_encode", "ch1"],
				["l2_probe", "ch2"],
			],
		);
	});

	it("keeps targeted repair first where applicable, then earlier covered probes before later teaching", () => {
		const nodes = [
			makeNode("probe_ch1"),
			makeNode("gap_ch2"),
			makeNode("new_ch3"),
		];
		const chapters = [
			chapter("c1", "ch1", 1, ["probe_ch1"], { externallyCoveredAt: COVERED_AT }),
			chapter("c1", "ch2", 2, ["gap_ch2"], { externallyCoveredAt: COVERED_AT }),
			chapter("c1", "ch3", 3, ["new_ch3"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["probe_ch1", external("probe_ch1")],
			["gap_ch2", external("gap_ch2")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			teachingGapNodeIdsByCourse: { c1: ["gap_ch2"] },
			budgetMinutes: 180,
			nowMs: NOW_MS,
		});
		assert.equal(result.items[0]!.nodeId, "gap_ch2");
		assert.equal(result.items[0]!.actionKind, "new_encode");
		assert.ok(result.items[0]!.reasons.includes("targeted_teaching"));
		const probeIndex = result.items.findIndex(
			(item) => item.actionKind === "l2_probe" && item.chapterId === "ch1",
		);
		const laterIndex = result.items.findIndex(
			(item) => item.actionKind === "new_encode" && item.nodeId === "new_ch3",
		);
		assert.ok(probeIndex >= 0 && laterIndex > probeIndex);
	});

	it("does not move probes for chapters without explicit externallyCoveredAt", () => {
		const nodes = [makeNode("probe_ch1"), makeNode("new_ch2")];
		const chapters = [
			chapter("c1", "ch1", 1, ["probe_ch1"]),
			chapter("c1", "ch2", 2, ["new_ch2"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["probe_ch1", external("probe_ch1")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			result.items.map((item) => item.actionKind),
			["new_encode", "l2_probe"],
		);
	});

	it("retains low-energy practice-first block order", () => {
		const nodes = [makeNode("new_ch1"), makeNode("probe_ch2")];
		const chapters = [
			chapter("c1", "ch1", 1, ["new_ch1"]),
			chapter("c1", "ch2", 2, ["probe_ch2"], { externallyCoveredAt: COVERED_AT }),
		];
		const states = new Map<string, DerivedNodeState>([
			["probe_ch2", external("probe_ch2")],
		]);
		const normal = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			normal.items.map((item) => item.actionKind),
			["new_encode", "l2_probe"],
		);
		const low = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 120,
			nowMs: NOW_MS,
			energyLevel: "low",
		});
		assert.deepEqual(
			low.items.map((item) => item.actionKind),
			["l2_probe", "new_encode"],
		);
	});
});
