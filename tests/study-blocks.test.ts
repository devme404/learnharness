/**
 * Study-block grouping and bounded encoded ids.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { QueueItem } from "../src/core/scheduler/daily-queue.ts";
import {
	groupStudyBlocks,
	isStudyBlockItemId,
	studyBlockItemIds,
	type StudyBlockQueueItem,
} from "../src/core/study-blocks.ts";
import {
	decodeActivityReference,
	queueItemActivityRef,
} from "../src/core/learning-activity.ts";

function item(overrides: Partial<QueueItem> & Pick<QueueItem, "itemId" | "actionKind">): QueueItem {
	return {
		nodeId: overrides.nodeId ?? "n1",
		title: overrides.title ?? overrides.nodeId ?? "Node",
		courseId: "course_a",
		chapterId: "ch1",
		phase: overrides.actionKind === "l2_probe" || overrides.actionKind === "practice_interleave" || overrides.actionKind === "review_recall" ? "interleave_practice" : "encode",
		estimatedMinutes: 6,
		expectedReadinessGain: 0.1,
		priorityScore: 0.02,
		retrievability: 0.8,
		milestoneIds: [],
		reasons: ["test"],
		...overrides,
	};
}

describe("study block grouping", () => {
	it("groups 2-4 consecutive same-course probes across chapters with slot adjacency", () => {
		const raw: QueueItem[] = [
			item({
				itemId: "q:l2_probe:chapter:course_a:ch1",
				nodeId: "n1",
				title: "Limits",
				actionKind: "l2_probe",
				chapterId: "ch1",
				estimatedMinutes: 6,
				slot: { start: "09:00", end: "09:06" },
				probeTargets: [{ id: "n1", name: "Limit", statement: "Limit statement" }],
			}),
			item({
				itemId: "q:l2_probe:chapter:course_a:ch2",
				nodeId: "n2",
				title: "Derivatives",
				actionKind: "l2_probe",
				chapterId: "ch2",
				estimatedMinutes: 6,
				slot: { start: "09:06", end: "09:12" },
				probeTargets: [{ id: "n2", name: "Derivative", statement: "Derivative statement" }],
			}),
			item({
				itemId: "q:l2_probe:chapter:course_a:ch3",
				nodeId: "n3",
				title: "Integrals",
				actionKind: "l2_probe",
				chapterId: "ch3",
				estimatedMinutes: 6,
				slot: { start: "09:12", end: "09:18" },
				probeTargets: [{ id: "n3", name: "Integral", statement: "Integral statement" }],
			}),
		];
		const before = JSON.stringify(raw);
		const grouped = groupStudyBlocks(raw);
		assert.equal(grouped.length, 1);
		const block = grouped[0] as StudyBlockQueueItem;
		assert.equal(block.actionKind, "l2_probe");
		assert.equal(block.courseId, "course_a");
		assert.equal(block.estimatedMinutes, 18);
		assert.equal(block.chapterId, undefined, "mixed chapters omit chapter");
		assert.deepEqual(block.slot, { start: "09:00", end: "09:18" });
		assert.deepEqual(block.probeTargets?.map((target) => target.id), ["n1", "n2", "n3"]);
		assert.deepEqual(studyBlockItemIds(block.itemId), [
			"q:l2_probe:chapter:course_a:ch1",
			"q:l2_probe:chapter:course_a:ch2",
			"q:l2_probe:chapter:course_a:ch3",
		]);
		assert.equal(isStudyBlockItemId(block.itemId), true);
		assert.equal(block.studyBlock?.minutes, 18);
		assert.deepEqual(block.studyBlock?.members.map((member) => member.estimatedMinutes), [6, 6, 6]);

		const ref = queueItemActivityRef("2030-03-05", block);
		const decoded = decodeActivityReference(ref);
		assert.ok(decoded, "encoded block id round-trips through the activity reference");
		assert.equal(decoded?.itemId, block.itemId);
		assert.equal(decoded?.courseId, "course_a");
		assert.ok(block.itemId.length <= 300);

		const again = groupStudyBlocks(raw);
		assert.equal((again[0] as StudyBlockQueueItem).itemId, block.itemId, "stable id");
		assert.equal(JSON.stringify(raw), before, "input raw queue is not mutated");
	});

	it("respects slot gaps, course/type boundaries and excluded kinds", () => {
		const gapped = groupStudyBlocks([
			item({
				itemId: "q:l2_probe:chapter:course_a:ch1",
				actionKind: "l2_probe",
				slot: { start: "09:00", end: "09:06" },
				probeTargets: [{ id: "n1", name: "N1", statement: "S1" }],
			}),
			item({
				itemId: "q:l2_probe:chapter:course_a:ch2",
				nodeId: "n2",
				actionKind: "l2_probe",
				chapterId: "ch2",
				slot: { start: "09:10", end: "09:16" },
				probeTargets: [{ id: "n2", name: "N2", statement: "S2" }],
			}),
		]);
		assert.deepEqual(gapped.map((entry) => entry.itemId), [
			"q:l2_probe:chapter:course_a:ch1",
			"q:l2_probe:chapter:course_a:ch2",
		]);

		const mixed = groupStudyBlocks([
			item({ itemId: "q:warmup:a:for:b", nodeId: "a", actionKind: "warmup_review", estimatedMinutes: 5 }),
			item({ itemId: "q:new_encode:b", nodeId: "b", actionKind: "new_encode", estimatedMinutes: 15 }),
			item({ itemId: "q:l2_probe:chapter:course_a:ch1", nodeId: "n1", actionKind: "l2_probe", probeTargets: [{ id: "n1", name: "N1", statement: "S1" }] }),
			item({ itemId: "q:micro_repair:r1", nodeId: "r1", actionKind: "micro_repair", estimatedMinutes: 7 }),
			item({ itemId: "q:review_recall:n2", nodeId: "n2", actionKind: "review_recall", estimatedMinutes: 6 }),
			item({ itemId: "q:practice_interleave:n3", nodeId: "n3", actionKind: "practice_interleave", estimatedMinutes: 8 }),
			item({ itemId: "q:review_recall:n4", nodeId: "n4", actionKind: "review_recall", estimatedMinutes: 6 }),
		]);
		assert.equal(mixed.length, 5, "warmup/new_encode/probe/micro stay individual; review family groups once");
		assert.deepEqual(
			mixed.slice(0, 4).map((entry) => studyBlockItemIds(entry.itemId).length),
			[1, 1, 1, 1],
			"ungroupable and probe kinds never join a review group",
		);
		assert.deepEqual(studyBlockItemIds(mixed[4]!.itemId), [
			"q:review_recall:n2",
			"q:practice_interleave:n3",
			"q:review_recall:n4",
		]);

		const crossCourse = groupStudyBlocks([
			item({ itemId: "q:review_recall:n1", nodeId: "n1", actionKind: "review_recall", courseId: "course_a" }),
			item({ itemId: "q:review_recall:n2", nodeId: "n2", actionKind: "review_recall", courseId: "course_b" }),
		]);
		assert.equal(crossCourse.length, 2);
		assert.ok(crossCourse.every((entry) => studyBlockItemIds(entry.itemId).length === 1));

		const targeted = groupStudyBlocks([
			item({
				itemId: "q:new_encode:gap1",
				nodeId: "gap1",
				actionKind: "new_encode",
				reasons: ["targeted_teaching"],
			}),
			item({
				itemId: "q:new_encode:gap2",
				nodeId: "gap2",
				actionKind: "new_encode",
				reasons: ["targeted_teaching"],
			}),
		]);
		assert.equal(targeted.length, 2, "targeted teaching new_encode stays individual");
	});

	it("caps blocks at 4 members and 24 minutes while preserving every atomic id", () => {
		const items: QueueItem[] = Array.from({ length: 5 }, (_, index) =>
			item({
				itemId: `q:practice_interleave:node_${index + 1}`,
				nodeId: `node_${index + 1}`,
				title: `Practice ${index + 1}`,
				actionKind: "practice_interleave",
				estimatedMinutes: 8,
			}),
		);
		const grouped = groupStudyBlocks(items);
		const ids = grouped.flatMap((entry) => studyBlockItemIds(entry.itemId));
		assert.deepEqual(ids, items.map((entry) => entry.itemId));
		for (const entry of grouped) {
			const atomic = studyBlockItemIds(entry.itemId);
			assert.ok(atomic.length >= 2 && atomic.length <= 4);
			assert.ok(entry.estimatedMinutes <= 24);
			const ref = queueItemActivityRef("2030-03-05", entry);
			assert.ok(decodeActivityReference(ref), "every output id passes activity-ref decoding");
		}
	});

	it("groups consecutive recall and interleaved reviews of the same course as mixed review", () => {
		const raw: QueueItem[] = [
			item({
				itemId: "q:review_recall:n1",
				nodeId: "n1",
				title: "Recall One",
				actionKind: "review_recall",
				chapterId: "ch1",
				estimatedMinutes: 6,
				slot: { start: "09:00", end: "09:06" },
			}),
			item({
				itemId: "q:practice_interleave:n2",
				nodeId: "n2",
				title: "Interleave Two",
				actionKind: "practice_interleave",
				chapterId: "ch2",
				estimatedMinutes: 8,
				slot: { start: "09:06", end: "09:14" },
			}),
		];
		const before = JSON.stringify(raw);
		const grouped = groupStudyBlocks(raw);
		assert.equal(grouped.length, 1, "recall 6 + interleave 8 become one session");
		const block = grouped[0] as StudyBlockQueueItem;
		assert.equal(block.courseId, "course_a");
		assert.equal(block.estimatedMinutes, 14, "total is the member sum");
		assert.equal(block.studyBlock?.minutes, 14);
		assert.equal(block.chapterId, undefined, "cross-chapter mixed review omits chapter");
		assert.deepEqual(block.slot, { start: "09:00", end: "09:14" });
		assert.deepEqual(
			block.studyBlock?.members.map((member) => ({
				itemId: member.itemId,
				nodeId: member.nodeId,
				actionKind: member.actionKind,
				estimatedMinutes: member.estimatedMinutes,
				chapterId: member.chapterId,
			})),
			[
				{
					itemId: "q:review_recall:n1",
					nodeId: "n1",
					actionKind: "review_recall",
					estimatedMinutes: 6,
					chapterId: "ch1",
				},
				{
					itemId: "q:practice_interleave:n2",
					nodeId: "n2",
					actionKind: "practice_interleave",
					estimatedMinutes: 8,
					chapterId: "ch2",
				},
			],
			"each member keeps its own kind, chapter and minute budget",
		);
		assert.deepEqual(studyBlockItemIds(block.itemId), [
			"q:review_recall:n1",
			"q:practice_interleave:n2",
		]);
		assert.equal(isStudyBlockItemId(block.itemId), true);
		const ref = queueItemActivityRef("2030-03-05", block);
		const decoded = decodeActivityReference(ref);
		assert.equal(decoded?.itemId, block.itemId);
		assert.equal(decoded?.courseId, "course_a");
		assert.equal(
			(groupStudyBlocks(raw)[0] as StudyBlockQueueItem).itemId,
			block.itemId,
			"mixed-review id is stable",
		);
		assert.equal(JSON.stringify(raw), before, "input raw queue is not mutated");
	});

	it("never mixes review families with probes or warmups", () => {
		const recall = item({
			itemId: "q:review_recall:n1",
			nodeId: "n1",
			actionKind: "review_recall",
			estimatedMinutes: 6,
		});
		const interleave = item({
			itemId: "q:practice_interleave:n2",
			nodeId: "n2",
			actionKind: "practice_interleave",
			estimatedMinutes: 8,
		});
		const probe1 = item({
			itemId: "q:l2_probe:chapter:course_a:ch1",
			nodeId: "p1",
			actionKind: "l2_probe",
			probeTargets: [{ id: "p1", name: "P1", statement: "S1" }],
		});
		const probe2 = item({
			itemId: "q:l2_probe:chapter:course_a:ch2",
			nodeId: "p2",
			actionKind: "l2_probe",
			chapterId: "ch2",
			probeTargets: [{ id: "p2", name: "P2", statement: "S2" }],
		});
		const warmup = item({
			itemId: "q:warmup:nw:for:n1",
			nodeId: "nw",
			actionKind: "warmup_review",
			estimatedMinutes: 5,
		});
		const grouped = groupStudyBlocks([recall, interleave, probe1, probe2]);
		assert.equal(grouped.length, 2);
		assert.deepEqual(studyBlockItemIds(grouped[0]!.itemId), [
			"q:review_recall:n1",
			"q:practice_interleave:n2",
		]);
		assert.deepEqual(studyBlockItemIds(grouped[1]!.itemId), [
			"q:l2_probe:chapter:course_a:ch1",
			"q:l2_probe:chapter:course_a:ch2",
		]);

		const withWarmup = groupStudyBlocks([recall, warmup, interleave]);
		assert.equal(withWarmup.length, 3, "a warmup breaks the review run");
		assert.ok(
			withWarmup.every((entry) => studyBlockItemIds(entry.itemId).length === 1),
		);

		const crossCourse = groupStudyBlocks([
			recall,
			item({
				itemId: "q:practice_interleave:n_other",
				nodeId: "n_other",
				actionKind: "practice_interleave",
				courseId: "course_b",
				estimatedMinutes: 8,
			}),
		]);
		assert.equal(crossCourse.length, 2, "recall/interleave grouping stays course-scoped");
	});

	it("partitions mixed-budget review runs without silent member loss", () => {
		const budgets = [6, 8, 8, 8] as const;
		const items: QueueItem[] = budgets.map((minutes, index) =>
			item({
				itemId:
					index % 2 === 0
						? `q:review_recall:n${index}`
						: `q:practice_interleave:n${index}`,
				nodeId: `n${index}`,
				title: `Member ${index}`,
				actionKind: index % 2 === 0 ? "review_recall" : "practice_interleave",
				estimatedMinutes: minutes,
			}),
		);
		const grouped = groupStudyBlocks(items);
		assert.deepEqual(
			grouped.flatMap((entry) => studyBlockItemIds(entry.itemId)),
			items.map((entry) => entry.itemId),
			"every member survives differing per-member budgets",
		);
		assert.ok(grouped.length >= 2, "the 24-minute cap still partitions the run");
		for (const entry of grouped) {
			const members = studyBlockItemIds(entry.itemId);
			assert.ok(members.length >= 2 && members.length <= 4);
			assert.ok(entry.estimatedMinutes <= 24);
		}
	});

	it("handles raw ids, malformed block-looking ids and long member ids safely", () => {
		const rawId = "q:new_encode:n1";
		assert.deepEqual(studyBlockItemIds(rawId), [rawId]);
		assert.deepEqual(studyBlockItemIds("sb1_bad"), ["sb1_bad"]);
		assert.equal(isStudyBlockItemId("sb1_bad"), false);

		const longItems = [
			item({
				itemId: `q:review_recall:${"a".repeat(120)}`,
				nodeId: "a".repeat(120),
				title: "Long A",
				actionKind: "review_recall",
			}),
			item({
				itemId: `q:review_recall:${"b".repeat(120)}`,
				nodeId: "b".repeat(120),
				title: "Long B",
				actionKind: "review_recall",
			}),
		];
		const grouped = groupStudyBlocks(longItems);
		for (const entry of grouped) {
			const ref = queueItemActivityRef("2030-03-05", entry);
			assert.ok(entry.itemId.length <= 300);
			assert.ok(decodeActivityReference(ref), "bounded output still decodes");
			assert.equal(studyBlockItemIds(entry.itemId).length >= 1, true);
		}
	});
});
