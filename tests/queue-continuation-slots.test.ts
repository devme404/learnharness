/**
 * Focused slot compliance for the follow-on queue forecast.
 * Synthetic fixtures only; no persisted learner data.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createInitialDerivedNodeState,
	solveDailyQueue,
	type CourseScope,
	type DailyQueueInput,
	type DerivedNodeState,
	type NaturalChapter,
	type ScopedGraphNode,
	type TimeSlot,
} from "../src/core/index.ts";
import { buildQueueContinuation } from "../src/server/queue-continuation.ts";

const NOW_MS = Date.parse("2030-04-10T02:00:00.000Z");
const MS_PER_DAY = 86_400_000;

function makeNode(id: string, courseId: string): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Proposition ${id}`,
		courseIds: [courseId],
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test" },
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
		assessmentProfile: { formats: [] },
		targetRetentionBand: [0.8, 0.9],
	};
}

function makeChapter(
	chapterId: string,
	courseId: string,
	order: number,
	nodeIds: string[],
	estimatedMinutes = 15,
): NaturalChapter {
	return {
		chapterId,
		courseId,
		order,
		title: chapterId,
		materializationStatus: "materialized",
		nodeIds,
		estimatedMinutes,
	};
}

function weakGrounded(nodeId: string): DerivedNodeState {
	const initial = createInitialDerivedNodeState(nodeId);
	return {
		...initial,
		grounding: "derived_once",
		tier: 1,
		regimeVerified: true,
		schedulingPolicy: "active",
		fsrs: {
			...initial.fsrs,
			due: NOW_MS + 30 * MS_PER_DAY,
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

function twoCourseFixture(budgetMinutes: number): DailyQueueInput {
	const nodes = [
		...["a1", "a2", "a3", "a4"].map((id) => makeNode(id, "course_a")),
		...["b1", "b2", "b3", "b4", "b5"].map((id) => makeNode(id, "course_b")),
	];
	return {
		nodes,
		chains: [],
		states: new Map<string, DerivedNodeState>(),
		courses: [makeCourse("course_a"), makeCourse("course_b")],
		chapters: [
			...["a1", "a2", "a3", "a4"].map((id, index) =>
				makeChapter(`a_ch${index + 1}`, "course_a", index + 1, [id]),
			),
			...["b1", "b2", "b3", "b4", "b5"].map((id, index) =>
				makeChapter(`b_ch${index + 1}`, "course_b", index + 1, [id]),
			),
		],
		constraints: [],
		budgetMinutes,
		usedMinutes: 0,
		slots: [
			{ start: "09:00", end: "09:15", courseId: "course_a" },
			{ start: "10:00", end: "11:00", courseId: "course_b" },
		],
		nowMs: NOW_MS,
	};
}

describe("continuation forecast slot compliance", () => {
	it("never reuses a consumed course slot or shifts that course into another course's locked window", () => {
		const input = twoCourseFixture(120);
		const result = solveDailyQueue(input);
		assert.deepEqual(
			result.items.map((item) => item.nodeId).sort(),
			["a1", "b1"],
		);
		assert.equal(result.totalMinutes, 30);
		assert.equal(result.remainingMinutes, 45);

		const continuation = buildQueueContinuation({ input, result });
		assert.deepEqual(
			continuation.items.map((item) => item.nodeId),
			["b2", "b3", "b4"],
			"only course B's remaining 45 minutes can be forecast",
		);
		assert.ok(
			continuation.items.every((item) => item.courseId === "course_b"),
		);
		assert.equal(continuation.totalMinutes, 45);
		assert.equal(continuation.unallocatedMinutes, 0);
	});

	it("does not double-deduct occupied slot minutes when the daily budget binds", () => {
		const input = twoCourseFixture(60);
		const result = solveDailyQueue(input);
		assert.equal(result.totalMinutes, 30);
		assert.equal(result.remainingMinutes, 30);

		const continuation = buildQueueContinuation({ input, result });
		assert.deepEqual(
			continuation.items.map((item) => item.nodeId),
			["b2", "b3"],
		);
		assert.equal(continuation.totalMinutes, 30);
		assert.equal(continuation.unallocatedMinutes, 0);
	});

	it("reserves occupied warmup slots from ready items", () => {
		const nodes = [
			makeNode("old1", "course_a"),
			makeNode("old2", "course_a"),
			makeNode("target_a", "course_a"),
			makeNode("next_a", "course_a"),
		];
		const states = new Map<string, DerivedNodeState>([
			["old1", weakGrounded("old1")],
			["old2", weakGrounded("old2")],
		]);
		const slots: TimeSlot[] = [
			{ start: "09:00", end: "09:30", courseId: "course_a" },
			{ start: "10:00", end: "10:10", courseId: "course_b" },
		];
		const input: DailyQueueInput = {
			nodes,
			chains: [
				{
					id: "chain_old_target",
					premises: ["old1", "old2"],
					conclusion: "target_a",
				},
			],
			states,
			courses: [makeCourse("course_a"), makeCourse("course_b")],
			chapters: [
				makeChapter("a_ch1", "course_a", 1, ["target_a"], 15),
				makeChapter("a_ch2", "course_a", 2, ["next_a"], 10),
			],
			constraints: [],
			budgetMinutes: 60,
			usedMinutes: 0,
			slots,
			nowMs: NOW_MS,
		};
		const result = solveDailyQueue(input);
		assert.equal(
			result.totalMinutes,
			25,
			"two 5-minute warmups plus the 15-minute lesson fill 25 of 30 minutes",
		);
		assert.equal(result.remainingMinutes, 15);

		const continuation = buildQueueContinuation({ input, result });
		assert.deepEqual(
			continuation.items,
			[],
			"the next 10-minute course A lesson cannot reuse warmup time or course B's locked slot",
		);
		assert.equal(continuation.totalMinutes, 0);
		assert.equal(continuation.unallocatedMinutes, 15);
		assert.ok(
			continuation.blockers.some((blocker) =>
				blocker.includes("does not fit the remaining confirmed slots"),
			),
		);
	});

	it("reserves warmup slots occupied by an earlier forecast round", () => {
		const nodes = [
			makeNode("old1", "course_a"),
			makeNode("old2", "course_a"),
			makeNode("ready_a", "course_a"),
			makeNode("next_a1", "course_a"),
			makeNode("next_a2", "course_a"),
		];
		const states = new Map<string, DerivedNodeState>([
			["old1", weakGrounded("old1")],
			["old2", weakGrounded("old2")],
		]);
		const slots: TimeSlot[] = [
			{ start: "09:00", end: "09:56", courseId: "course_a" },
			{ start: "10:00", end: "10:10", courseId: "course_b" },
		];
		const input: DailyQueueInput = {
			nodes,
			chains: [
				{
					id: "chain_old_next",
					premises: ["old1", "old2"],
					conclusion: "next_a1",
				},
			],
			states,
			courses: [makeCourse("course_a"), makeCourse("course_b")],
			chapters: [
				makeChapter("a_ch1", "course_a", 1, ["ready_a"], 15),
				makeChapter("a_ch2", "course_a", 2, ["next_a1"], 15),
				makeChapter("a_ch3", "course_a", 3, ["next_a2"], 10),
			],
			constraints: [],
			budgetMinutes: 80,
			usedMinutes: 0,
			slots,
			nowMs: NOW_MS,
		};
		const result = solveDailyQueue(input);
		assert.equal(
			result.totalMinutes,
			31,
			"ready lesson plus two 8-minute practice reviews fill 31 minutes",
		);
		assert.equal(result.remainingMinutes, 35);

		const continuation = buildQueueContinuation({ input, result });
		assert.deepEqual(
			continuation.items.map((item) => item.nodeId),
			["next_a1"],
		);
		assert.equal(continuation.items[0]!.estimatedMinutes, 25);
		assert.equal(continuation.totalMinutes, 25);
		assert.equal(continuation.unallocatedMinutes, 10);
	});

	it("preserves ordinary unslotted forecast behavior", () => {
		const nodes = ["n1", "n2", "n3", "n4"].map((id) =>
			makeNode(id, "course_plain"),
		);
		const input: DailyQueueInput = {
			nodes,
			chains: [],
			states: new Map<string, DerivedNodeState>(),
			courses: [makeCourse("course_plain")],
			chapters: ["n1", "n2", "n3", "n4"].map((id, index) =>
				makeChapter(`ch${index + 1}`, "course_plain", index + 1, [id]),
			),
			constraints: [],
			budgetMinutes: 75,
			usedMinutes: 0,
			nowMs: NOW_MS,
		};
		const result = solveDailyQueue(input);
		assert.equal(result.totalMinutes, 15);
		assert.equal(result.remainingMinutes, 60);

		const continuation = buildQueueContinuation({ input, result });
		assert.deepEqual(
			continuation.items.map((item) => item.nodeId),
			["n2", "n3", "n4"],
		);
		assert.equal(continuation.totalMinutes, 45);
		assert.equal(continuation.unallocatedMinutes, 15);
	});
});
