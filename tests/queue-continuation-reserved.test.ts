/**
 * Focused reserved-extension accounting for the follow-on queue forecast.
 * Synthetic fixtures only; no persisted learner data.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type CourseScope,
	type DailyQueueInput,
	type DailyQueueResult,
	type DerivedNodeState,
	type NaturalChapter,
	type QueueItem,
	type ScopedGraphNode,
} from "../src/core/index.ts";
import { buildQueueContinuation } from "../src/server/queue-continuation.ts";

const NOW_MS = Date.parse("2030-04-10T02:00:00.000Z");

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
	estimatedMinutes = 20,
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

function item(
	overrides: Partial<QueueItem> & Pick<QueueItem, "itemId" | "nodeId" | "actionKind">,
): QueueItem {
	return {
		title: overrides.nodeId,
		courseId: "course_a",
		chapterId: "ch1",
		phase: "encode",
		estimatedMinutes: 15,
		expectedReadinessGain: 0.2,
		priorityScore: 0.02,
		retrievability: 0.5,
		milestoneIds: [],
		reasons: [],
		...overrides,
	};
}

describe("continuation forecast reserved extension accounting", () => {
	it("does not charge explicitly extra ready items and their warmups against ordinary forecast time", () => {
		const followOnIds = ["n2", "n3", "n4", "n5", "n6", "n7"];
		const nodes = [
			makeNode("ready_ord", "course_a"),
			makeNode("ready_extra", "course_a"),
			makeNode("warmup_extra", "course_a"),
			...followOnIds.map((id) => makeNode(id, "course_a")),
		];
		const input: DailyQueueInput = {
			nodes,
			chains: [],
			states: new Map<string, DerivedNodeState>(),
			courses: [makeCourse("course_a")],
			chapters: [
				makeChapter("ch1", "course_a", 1, ["ready_ord"], 77),
				...followOnIds.map((id, index) =>
					makeChapter(`ch${index + 2}`, "course_a", index + 2, [id], 20),
				),
			],
			constraints: [],
			budgetMinutes: 300,
			extraPlan: { minutes: 120, preference: "mixed" },
			usedMinutes: 0,
			nowMs: NOW_MS,
		};
		// Normal 180 + mixed 120: 77 ordinary ready minutes and 72 explicitly
		// extra minutes (67 extra practice + its 5-minute warmup).
		const items: QueueItem[] = [
			item({
				itemId: "q:new_encode:ready_ord",
				nodeId: "ready_ord",
				actionKind: "new_encode",
				estimatedMinutes: 77,
				reasons: ["outer_fringe_ready"],
			}),
			item({
				itemId: "q:practice_interleave:ready_extra",
				nodeId: "ready_extra",
				actionKind: "practice_interleave",
				phase: "interleave_practice",
				estimatedMinutes: 67,
				reasons: ["extra_plan", "extra_mixed_practice"],
			}),
			item({
				itemId: "q:warmup:warmup_extra:for:ready_extra",
				nodeId: "warmup_extra",
				actionKind: "warmup_review",
				phase: "warmup",
				estimatedMinutes: 5,
				isWarmupForNodeId: "ready_extra",
				reasons: ["prerequisite_decay_warmup"],
			}),
		];
		const result: DailyQueueResult = {
			items,
			totalMinutes: 149,
			budgetMinutes: 300,
			rawBudgetMinutes: 300,
			remainingMinutes: 151,
			energyLevel: 0.7,
			blockedByConstraints: [],
			budgetAssumption: "manual_today",
			slotMinutes: 0,
			unplacedItems: [],
			outerFringeCount: 2,
			skippedNodeIds: [],
			deadlineRisk: false,
			microRepairCapMinutes: 0,
			microRepairMinutes: 0,
			generalMinutesLeft: 0,
		};

		const continuation = buildQueueContinuation({ input, result });
		assert.equal(
			continuation.totalMinutes,
			100,
			"ordinary forecast keeps 103 spare minutes (180 - 77) and fills five 20-minute lessons",
		);
		assert.deepEqual(
			continuation.items.map((entry) => entry.nodeId),
			followOnIds.slice(0, 5),
		);
		assert.equal(
			continuation.unallocatedMinutes,
			51,
			"total spare 151 minus 100 ordinary forecast; 48 reserved extension stays unallocated",
		);
		assert.ok(
			continuation.blockers.some(
				(blocker) =>
					blocker.includes("Reserved extension minutes") &&
					blocker.includes("48 minutes remain unallocated"),
			),
		);
	});
});
