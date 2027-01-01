import test from "node:test";
import assert from "node:assert/strict";
import { simulateHorizonFeasibility } from "../src/core/scheduler/mpc-triage.ts";
import { deriveChapterProgress } from "../src/core/curriculum/chapter-progress.ts";
import { appendGraphContextLearningLines } from "../src/core/dtudy-native-messages.ts";
import type { CourseScope, Milestone, NaturalChapter } from "../src/core/contracts/curriculum.ts";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import type { SchedulableNode } from "../src/core/scheduler/daily-queue.ts";

test("mpc triage enforces 30% per-chapter deferral cap and protects procedure/strategy nodes over facts", () => {
	const course: CourseScope = {
		courseId: "MATH1207",
		termId: "t1",
		title: "Prob",
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.8, 0.9],
	};
	const nodes: (SchedulableNode & { kliType: string })[] = [
		{ id: "n1", name: "Proc 1", courseIds: ["MATH1207"], kliType: "procedure" },
		{ id: "n2", name: "Strat 1", courseIds: ["MATH1207"], kliType: "strategy" },
		{ id: "n3", name: "Fact 1", courseIds: ["MATH1207"], kliType: "fact" },
		{ id: "n4", name: "Fact 2", courseIds: ["MATH1207"], kliType: "fact" },
		{ id: "n5", name: "Fact 3", courseIds: ["MATH1207"], kliType: "fact" },
	];
	const chapter: NaturalChapter = {
		chapterId: "ch1",
		courseId: "MATH1207",
		order: 1,
		title: "Ch 1",
		targetDate: "2027-01-05",
		materializationStatus: "materialized",
		nodeIds: nodes.map((n) => n.id),
	};
	const milestone: Milestone = {
		milestoneId: "ms1",
		courseId: "MATH1207",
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
		dailyBudgetMinutes: 2, // Force huge deficit relative to 5 * 15 = 75 min
		horizonDays: 14,
		nowMs: Date.parse("2026-12-29T00:00:00.000Z"),
	});
	const deferred = sim.triageProposal?.recommendedDeferrals ?? [];
	// 5 nodes * 0.3 = 1.5 -> floor = 1 max deferral for this chapter.
	assert.ok(deferred.length <= 1, `Expected <= 1 deferral, got ${deferred.length}`);
	if (deferred.length === 1) {
		assert.ok(["n3", "n4", "n5"].includes(deferred[0]!.nodeId));
	}
});

test("deriveChapterProgress reports totalAllConceptNodes, uncoveredNodeIds, and underCoveredCompleted", () => {
	const states = new Map<string, DerivedNodeState>([
		[
			"n1",
			{
				nodeId: "n1",
				grounding: "multiply_grounded",
				tier: 1,
				regimeVerified: false,
				schedulingPolicy: "active",
				fsrs: { due: 0, stability: 10, difficulty: 4, lastAnchorMs: 0, implicitStreak: 0, reps: 2, lapses: 0, state: 2 },
				repCoverage: {},
				fluencyEma: 1,
				hintReliance: 0,
				activeMisconceptions: [],
			},
		],
	]);

	const progress = deriveChapterProgress({
		chapter: {
			chapterId: "ch_test",
			nodeIds: ["n1", "n2", "n3"],
			completedAt: "2026-12-26T00:00:00.000Z",
		},
		states,
		deferredNodeIds: ["n2", "n3"],
	});

	// Blocking view excludes deferred nodes (ready/done under old triage).
	assert.equal(progress.totalNodes, 1);
	assert.equal(progress.demonstratedNodes, 1);
	// Full concept view sees all 3 nodes and flags under-covered completion!
	assert.equal(progress.totalAllConceptNodes, 3);
	assert.equal(progress.demonstratedAllConceptNodes, 1);
	assert.deepEqual(progress.uncoveredNodeIds, ["n2", "n3"]);
	assert.equal(progress.underCoveredCompleted, true);
});

test("appendGraphContextLearningLines injects Chapter Sprint directive for sprint goals", () => {
	const lines: string[] = [];
	appendGraphContextLearningLines(lines, {
		courseTitle: "University Physics II",
		chapterTitle: "08 · Dielectric Polarization",
		goal: "整章冲刺：08 · Dielectric Polarization",
	});
	const text = lines.join("\n");
	assert.ok(text.includes("[Chapter Sprint Mode]"));
	assert.ok(text.includes("graphNodeId"));
});

test("explicit chapter sprint mode enables the directive independently of goal wording", () => {
	const lines: string[] = [];
	appendGraphContextLearningLines(lines, { mode: "chapter-sprint", goal: "Review remaining concepts" });
	assert.match(lines.join("\n"), /\[Chapter Sprint Mode\]/);
});
