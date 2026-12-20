/**
 * Focused solver extensions: same-day exclusions, used-minute accounting,
 * 50% new-teaching target, targeted teaching for verified external gaps, and
 * explicit extra-plan independent practice. Synthetic fixtures only.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";
import { solveDailyQueue } from "../src/core/scheduler/daily-queue.ts";
import type { CourseScope, Milestone, NaturalChapter } from "../src/core/contracts/curriculum.ts";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import type { GraphChain } from "../src/core/contracts/graph.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2031-04-10T04:00:00.000Z");

function makeNode(
	id: string,
	courseIds: string[] = ["c1"],
	kliType: ScopedGraphNode["kliType"] = "principle",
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
		kliType,
		repTags: ["symbolic"],
		surfaceTerms: [{ term: id, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2031-04-01T00:00:00.000Z",
	};
}

function makeCourse(courseId = "c1", dailyWeight = 1): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
		dailyWeight,
	};
}

function chapter(
	courseId: string,
	chapterId: string,
	order: number,
	nodeIds: string[],
	estimatedMinutes = 30,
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

function grounded(
	nodeId: string,
	opts: {
		dueOffsetDays?: number;
		stability?: number;
		elapsedDays?: number;
		reps?: number;
		tier?: 0 | 1 | 2 | 3;
		grounding?: DerivedNodeState["grounding"];
	} = {},
): DerivedNodeState {
	const base = createInitialDerivedNodeState(nodeId);
	return {
		...base,
		grounding: opts.grounding ?? "derived_once",
		tier: opts.tier ?? 1,
		regimeVerified: true,
		schedulingPolicy: "active",
		fsrs: {
			...base.fsrs,
			due: NOW_MS + (opts.dueOffsetDays ?? 10) * MS_PER_DAY,
			stability: opts.stability ?? 20,
			difficulty: 5,
			lastAnchorMs: NOW_MS - (opts.elapsedDays ?? 1) * MS_PER_DAY,
			reps: opts.reps ?? 2,
			state: 2,
		},
		fluencyEma: 0.85,
	};
}

function external(nodeId: string): DerivedNodeState {
	const base = createInitialDerivedNodeState(nodeId);
	return {
		...base,
		grounding: "externally_covered",
		tier: 0,
		regimeVerified: false,
		schedulingPolicy: "active",
		fsrs: { ...base.fsrs, reps: 0 },
	};
}

describe("solver same-day exclusions", () => {
	it("applies item-id and course-scoped node exclusions before allocation", () => {
		const nodes = [
			makeNode("new_n"),
			makeNode("rev_n"),
			makeNode("scoped_a", ["cA"]),
			makeNode("free_b", ["cB"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["rev_n", grounded("rev_n", { dueOffsetDays: -1, stability: 2, elapsedDays: 4 })],
			["scoped_a", grounded("scoped_a", { dueOffsetDays: -1, stability: 2, elapsedDays: 4 })],
			["free_b", grounded("free_b", { dueOffsetDays: -1, stability: 2, elapsedDays: 4 })],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("cA"), makeCourse("cB")],
			excludedItemIds: ["q:new_encode:new_n", "q:practice_interleave:rev_n"],
			excludedNodeIdsByCourse: { cA: ["scoped_a"] },
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		const ids = result.items.map((item) => item.itemId);
		assert.ok(!ids.includes("q:new_encode:new_n"), "excluded new item is not repeated");
		assert.ok(!ids.includes("q:practice_interleave:rev_n"), "excluded practice is not repeated");
		assert.ok(
			!result.items.some((item) => item.nodeId === "scoped_a"),
			"node exclusion is scoped to cA",
		);
		assert.ok(
			result.items.some((item) => item.nodeId === "free_b"),
			"other courses remain schedulable",
		);
	});

	it("filters excluded warmups while keeping the new teaching item", () => {
		const nodes = [makeNode("pre"), makeNode("target")];
		const chains: GraphChain[] = [
			{ id: "chain", premises: ["pre"], conclusion: "target", provenance: [], createdAt: "" },
		];
		const states = new Map<string, DerivedNodeState>([
			["pre", grounded("pre", { stability: 1, elapsedDays: 10, dueOffsetDays: 5 })],
		]);
		const result = solveDailyQueue({
			nodes,
			chains,
			states,
			courses: [makeCourse()],
			excludedItemIds: ["q:warmup:pre:for:target"],
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.ok(result.items.some((item) => item.itemId === "q:new_encode:target"));
		assert.ok(!result.items.some((item) => item.actionKind === "warmup_review"));
	});
});

describe("solver used-minute accounting", () => {
	it("subtracts used minutes from total budget/slots and reports remaining after used + pending", () => {
		const nodes = [makeNode("probe_n")];
		const states = new Map<string, DerivedNodeState>([["probe_n", external("probe_n")]]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse()],
			chapters: [chapter("c1", "ch1", 1, ["probe_n"], 30)],
			slots: [{ start: "09:00", end: "10:00" }],
			budgetMinutes: 120,
			usedMinutes: 50,
			nowMs: NOW_MS,
		});
		assert.equal(result.budgetMinutes, 60, "slot cap still bounds total authorization");
		assert.equal(result.slotMinutes, 60);
		const probes = result.items.filter((item) => item.actionKind === "l2_probe");
		assert.equal(probes.length, 1);
		assert.equal(result.totalMinutes, 6);
		assert.equal(
			result.remainingMinutes,
			60 - 50 - 6,
			"remaining subtracts both used and pending minutes",
		);
		assert.ok(probes[0]!.slot);
		assert.equal(probes[0]!.slot!.start, "09:00");
	});

	it("keeps repair and probe caps based on the day total, not the reduced remainder", () => {
		const repairState: DerivedNodeState = {
			...grounded("repair_n", { reps: 1, stability: 20, dueOffsetDays: 10 }),
			fsrs: {
				...grounded("repair_n", { reps: 1, stability: 20, dueOffsetDays: 10 }).fsrs,
				state: 2,
			},
			microRepair: {
				active: true,
				stage: 0,
				dueAtMs: NOW_MS - 1_000,
				lastErrorAtMs: NOW_MS - MS_PER_DAY,
				confidence: 0.95,
				highConfidence: true,
			},
		};
		const nodes = [makeNode("repair_n"), makeNode("probe_n")];
		const states = new Map<string, DerivedNodeState>([
			["repair_n", repairState],
			["probe_n", external("probe_n")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse()],
			chapters: [chapter("c1", "ch1", 1, ["repair_n", "probe_n"], 60)],
			budgetMinutes: 60,
			usedMinutes: 50,
			nowMs: NOW_MS,
		});
		assert.equal(result.microRepairCapMinutes, 12, "20% of 60 total");
		const repair = result.items.find((item) => item.actionKind === "micro_repair");
		assert.ok(repair, "10 remaining minutes can hold a 7-minute repair under the 12-minute total cap");
		assert.equal(result.totalMinutes, 7);
		assert.equal(result.remainingMinutes, 60 - 50 - 7);

		const probeOnly = solveDailyQueue({
			nodes: [makeNode("probe_n")],
			chains: [],
			states: new Map([["probe_n", external("probe_n")]]),
			courses: [makeCourse()],
			chapters: [chapter("c1", "ch1", 1, ["probe_n"], 30)],
			budgetMinutes: 60,
			usedMinutes: 54,
			nowMs: NOW_MS,
		});
		assert.equal(
			probeOnly.items.filter((item) => item.actionKind === "l2_probe").length,
			1,
			"6 remaining minutes still admits a probe under the 12-minute total cap",
		);
		assert.equal(probeOnly.remainingMinutes, 0);
	});
});

describe("solver new-teaching target", () => {
	it("targets about half the available day for new teaching before optional reviews", () => {
		const newNodes = Array.from({ length: 8 }, (_, i) => makeNode(`new_${i}`));
		const reviewNodes = Array.from({ length: 10 }, (_, i) => makeNode(`rev_${i}`));
		const states = new Map<string, DerivedNodeState>(
			reviewNodes.map((node) => [
				node.id,
				grounded(node.id, { dueOffsetDays: -1, stability: 2, elapsedDays: 4 }),
			]),
		);
		const result = solveDailyQueue({
			nodes: [...newNodes, ...reviewNodes],
			chains: [],
			states,
			courses: [makeCourse()],
			chapters: [
				chapter(
					"c1",
					"ch_new",
					1,
					newNodes.map((n) => n.id),
					120, // 15 min each
				),
			],
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		const newItems = result.items.filter((item) => item.actionKind === "new_encode");
		const newMinutes = newItems.reduce((sum, item) => sum + item.estimatedMinutes, 0);
		assert.equal(newMinutes, 60, "new teaching receives the ~50% target");
		assert.ok(
			result.items.some((item) => item.actionKind === "practice_interleave"),
			"remaining time still carries ordinary reviews",
		);
		assert.ok(result.totalMinutes <= 120);
	});
});

describe("solver targeted teaching for verified external gaps", () => {
	it("teaches a verified gap as new_encode with targeted_teaching and excludes it from probe credit", () => {
		const nodes = [makeNode("pre"), makeNode("ext_gap"), makeNode("ext_probe")];
		const chains: GraphChain[] = [
			{ id: "chain", premises: ["pre"], conclusion: "ext_gap", provenance: [], createdAt: "" },
		];
		const states = new Map<string, DerivedNodeState>([
			["pre", grounded("pre", { stability: 1, elapsedDays: 10, dueOffsetDays: 5 })],
			["ext_gap", external("ext_gap")],
			["ext_probe", external("ext_probe")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains,
			states,
			courses: [makeCourse()],
			chapters: [chapter("c1", "ch1", 1, ["pre", "ext_gap", "ext_probe"], 60)],
			teachingGapNodeIdsByCourse: { c1: ["ext_gap"] },
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		const targeted = result.items.find(
			(item) => item.actionKind === "new_encode" && item.nodeId === "ext_gap",
		);
		assert.ok(targeted, "targeted teaching item is scheduled");
		assert.ok(targeted!.reasons.includes("targeted_teaching"));
		const warmupIndex = result.items.findIndex(
			(item) => item.actionKind === "warmup_review" && item.isWarmupForNodeId === "ext_gap",
		);
		const targetedIndex = result.items.indexOf(targeted!);
		assert.ok(warmupIndex !== -1 && warmupIndex < targetedIndex, "prerequisite warmup precedes targeted teaching");
		const probes = result.items.filter((item) => item.actionKind === "l2_probe");
		assert.equal(probes.length, 1);
		assert.deepEqual(
			probes[0]!.probeTargets?.map((target) => target.id),
			["ext_probe"],
			"targeted node is not double-credited through a probe",
		);
	});

	it("is not subject to the probe cap and never re-teaches an excluded same-day gap", () => {
		const nodes = [makeNode("gap_a"), makeNode("gap_b")];
		const states = new Map<string, DerivedNodeState>([
			["gap_a", external("gap_a")],
			["gap_b", external("gap_b")],
		]);
		const tight = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse()],
			chapters: [chapter("c1", "ch1", 1, ["gap_a", "gap_b"], 20)], // 10 each
			teachingGapNodeIdsByCourse: { c1: ["gap_a"] },
			budgetMinutes: 10, // probe cap would be 2 minutes
			nowMs: NOW_MS,
		});
		assert.ok(
			tight.items.some(
				(item) =>
					item.actionKind === "new_encode" &&
					item.nodeId === "gap_a" &&
					item.reasons.includes("targeted_teaching"),
			),
			"targeted teaching fits despite the tiny probe cap",
		);
		assert.equal(tight.items.filter((item) => item.actionKind === "l2_probe").length, 0);

		const repeated = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse()],
			chapters: [chapter("c1", "ch1", 1, ["gap_a", "gap_b"], 60)],
			teachingGapNodeIdsByCourse: { c1: ["gap_a"] },
			excludedItemIds: ["q:new_encode:gap_a"],
			budgetMinutes: 120,
			nowMs: NOW_MS,
		});
		assert.ok(
			!repeated.items.some((item) => item.nodeId === "gap_a"),
			"completed targeted teaching is not repeated and not probed",
		);
		const probes = repeated.items.filter((item) => item.actionKind === "l2_probe");
		assert.equal(probes.length, 1);
		assert.deepEqual(probes[0]!.probeTargets?.map((target) => target.id), ["gap_b"]);
	});
});

describe("solver extra plan", () => {
	it("proposes new independent practice on grounded nodes not done/selected, scoped to course", () => {
		const nodes = [
			makeNode("done_n", ["c1"]),
			makeNode("excluded_item_n", ["c1"]),
			makeNode("available_n", ["c1"]),
			makeNode("other_course_n", ["c2"]),
		];
		const states = new Map<string, DerivedNodeState>(
			nodes.map((node) => [node.id, grounded(node.id, { dueOffsetDays: 10 })]),
		);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1"), makeCourse("c2")],
			budgetMinutes: 210,
			extraPlan: { minutes: 30, courseId: "c1", preference: "mixed" },
			excludedNodeIdsByCourse: { c1: ["done_n"] },
			excludedItemIds: ["q:practice_interleave:excluded_item_n"],
			nowMs: NOW_MS,
		});
		assert.equal(result.budgetMinutes, 210, "caller-lifted budget is honored for explicit extra");
		assert.ok(result.items.length > 0);
		assert.ok(result.totalMinutes <= 30, "extra work respects requested extra minutes");
		assert.ok(result.totalMinutes <= 210);
		assert.ok(
			result.items.every((item) => item.actionKind === "practice_interleave"),
			"extra work is independent practice",
		);
		assert.ok(
			result.items.every((item) => item.courseId === "c1" && item.nodeId === "available_n"),
			"scoped exclusions and preferred course are respected",
		);
		assert.ok(result.items.every((item) => item.reasons.includes("extra_plan")));
		assert.equal(result.remainingMinutes, 210 - result.totalMinutes);
	});

	it("keeps normal tasks and respects slots for extra practice", () => {
		const nodes = [
			makeNode("due_n", ["c1"]),
			makeNode("extra_a", ["c1"]),
			makeNode("extra_b", ["c1"]),
		];
		const states = new Map<string, DerivedNodeState>([
			["due_n", grounded("due_n", { dueOffsetDays: -1, stability: 2, elapsedDays: 4 })],
			["extra_a", grounded("extra_a", { dueOffsetDays: 10 })],
			["extra_b", grounded("extra_b", { dueOffsetDays: 10 })],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters: [chapter("c1", "ch1", 1, ["due_n", "extra_a", "extra_b"], 60)],
			budgetMinutes: 210,
			slots: [{ start: "09:00", end: "09:10" }],
			extraPlan: { minutes: 30, courseId: "c1", preference: "auto" },
			nowMs: NOW_MS,
		});
		assert.equal(result.budgetMinutes, 10, "slot capacity bounds the authorized budget");
		assert.ok(
			result.items.some((item) => item.nodeId === "due_n"),
			"normal due task is not replaced by extra work",
		);
		assert.equal(result.items.length, 1, "only one 8-minute activity fits the 10-minute slot");
		assert.equal(result.items[0]!.slot!.start, "09:00");
		assert.equal(result.items[0]!.slot!.end, "09:08");
	});

	it("uses exam preference to prioritize milestone-linked grounded nodes", () => {
		const nodes = [makeNode("exam_n"), makeNode("other_n")];
		const states = new Map<string, DerivedNodeState>([
			["exam_n", grounded("exam_n", { dueOffsetDays: 10 })],
			["other_n", grounded("other_n", { dueOffsetDays: 10 })],
		]);
		const milestones: Milestone[] = [
			{
				milestoneId: "m_exam",
				courseId: "c1",
				title: "Exam",
				kind: "exam",
				dueDate: new Date(NOW_MS + 5 * MS_PER_DAY).toISOString(),
				chapterIds: [],
				nodeIds: ["exam_n"],
				targetRetention: 0.85,
			},
		];
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			milestones,
			budgetMinutes: 210,
			extraPlan: { minutes: 8, courseId: "c1", preference: "exam" },
			nowMs: NOW_MS,
		});
		assert.equal(result.items.length, 1);
		assert.equal(result.items[0]!.nodeId, "exam_n");
		assert.equal(result.items[0]!.actionKind, "practice_interleave");
	});
});

describe("solver completed-probe gap override", () => {
	it("allows targeted teaching for a matching completed-probe gap but never overrides an excluded new_encode item", () => {
		const nodes = [makeNode("gap_target"), makeNode("gap_other")];
		const states = new Map<string, DerivedNodeState>([
			["gap_target", external("gap_target")],
			["gap_other", external("gap_other")],
		]);
		const base = {
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters: [chapter("c1", "ch1", 1, ["gap_target", "gap_other"], 30)],
			teachingGapNodeIdsByCourse: { c1: ["gap_target"] },
			completedProbeGapNodeIdsByCourse: { c1: ["gap_target"] },
			excludedNodeIdsByCourse: { c1: ["gap_target", "gap_other"] },
			excludedItemIds: ["q:l2_probe:chapter:c1:ch1"],
			budgetMinutes: 120,
			nowMs: NOW_MS,
		};
		const allowed = solveDailyQueue(base);
		const targeted = allowed.items.find(
			(item) =>
				item.actionKind === "new_encode" && item.nodeId === "gap_target",
		);
		assert.ok(targeted, "matching completed-probe gap bypasses scoped node exclusion");
		assert.equal(targeted!.courseId, "c1");
		assert.ok(targeted!.reasons.includes("targeted_teaching"));
		assert.ok(
			!allowed.items.some((item) => item.nodeId === "gap_other"),
			"other excluded nodes stay excluded",
		);

		const noReplay = solveDailyQueue({
			...base,
			excludedItemIds: [
				...base.excludedItemIds,
				"q:new_encode:gap_target",
			],
		});
		assert.ok(
			!noReplay.items.some((item) => item.nodeId === "gap_target"),
			"an explicitly excluded new_encode item is never replayed",
		);

		const wrongCourse = solveDailyQueue({
			...base,
			completedProbeGapNodeIdsByCourse: { c2: ["gap_target"] },
		});
		assert.ok(
			!wrongCourse.items.some((item) => item.nodeId === "gap_target"),
			"override is scoped to the matching course",
		);

		const notTeachingGap = solveDailyQueue({
			...base,
			teachingGapNodeIdsByCourse: { c1: [] },
			completedProbeGapNodeIdsByCourse: { c1: ["gap_target"] },
		});
		const releasedOrdinary = notTeachingGap.items.find(
			(item) =>
				item.actionKind === "new_encode" && item.nodeId === "gap_target",
		);
		assert.ok(
			releasedOrdinary,
			"completed-probe target without a teaching gap is released as ordinary new_encode",
		);
		assert.ok(
			!releasedOrdinary.reasons.includes("targeted_teaching"),
			"completed-probe targeted-teaching override only applies to matching teachingGap nodes",
		);
	});
});

describe("solver explicit extra plan reservation and preferences", () => {
	it("reserves +30 for explicit new teaching in the chosen course after ordinary work fills the normal budget", () => {
		const newNodes = Array.from({ length: 6 }, (_, i) => makeNode(`new_${i}`, ["c1"]));
		const reviewNodes = Array.from({ length: 8 }, (_, i) =>
			makeNode(`review_${i}`, ["c2"]),
		);
		const states = new Map<string, DerivedNodeState>(
			reviewNodes.map((node) => [
				node.id,
				grounded(node.id, { dueOffsetDays: -1, stability: 2, elapsedDays: 4 }),
			]),
		);
		const result = solveDailyQueue({
			nodes: [...newNodes, ...reviewNodes],
			chains: [],
			states,
			courses: [makeCourse("c1"), makeCourse("c2")],
			chapters: [
				chapter("c1", "ch_new", 1, newNodes.map((n) => n.id), 90),
				chapter("c2", "ch_review", 1, reviewNodes.map((n) => n.id), 60),
			],
			budgetMinutes: 90,
			extraPlan: { minutes: 30, courseId: "c1", preference: "new" },
			nowMs: NOW_MS,
		});
		const extra = result.items.filter((item) => item.reasons.includes("extra_plan"));
		assert.ok(extra.length > 0, "extra new teaching is actually scheduled");
		assert.ok(
			extra.every(
				(item) =>
					item.courseId === "c1" &&
					item.actionKind === "new_encode" &&
					item.reasons.includes("extra_new_teaching"),
			),
			"extra new work is real new teaching in the chosen course",
		);
		assert.ok(
			result.items.some((item) => item.courseId === "c2"),
			"ordinary work in its normal budget is preserved",
		);
		assert.ok(result.totalMinutes <= 90);
	});

	it("schedules no extra retests when explicit new has no eligible new teaching", () => {
		const dueNodes = Array.from({ length: 8 }, (_, i) =>
			makeNode(`due_${i}`, ["c1"]),
		);
		const retestOnly = makeNode("retest_only", ["c1"]);
		const states = new Map<string, DerivedNodeState>([
			...dueNodes.map((node): [string, DerivedNodeState] => [
				node.id,
				grounded(node.id, { dueOffsetDays: -1, stability: 2, elapsedDays: 4 }),
			]),
			[retestOnly.id, grounded(retestOnly.id, { dueOffsetDays: 10 })],
		]);
		const result = solveDailyQueue({
			nodes: [...dueNodes, retestOnly],
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters: [chapter("c1", "ch1", 1, [...dueNodes.map((n) => n.id), retestOnly.id], 90)],
			budgetMinutes: 90,
			extraPlan: { minutes: 30, courseId: "c1", preference: "new" },
			nowMs: NOW_MS,
		});
		assert.ok(
			!result.items.some((item) => item.reasons.includes("extra_plan")),
			"explicit new shows no extra rather than retests labelled new",
		);
		assert.ok(
			!result.items.some((item) => item.nodeId === "retest_only"),
			"retest-only grounded node is not padded into explicit new",
		);
		assert.ok(result.totalMinutes <= 60, "ordinary budget alone is used");
	});

	it("reserves extra practice in the chosen course for mixed preference", () => {
		const c1Nodes = Array.from({ length: 10 }, (_, i) => makeNode(`c1_${i}`, ["c1"]));
		const c2Nodes = Array.from({ length: 10 }, (_, i) => makeNode(`c2_${i}`, ["c2"]));
		const states = new Map<string, DerivedNodeState>(
			[...c1Nodes, ...c2Nodes].map((node) => [
				node.id,
				grounded(node.id, { dueOffsetDays: -1, stability: 2, elapsedDays: 4 }),
			]),
		);
		const result = solveDailyQueue({
			nodes: [...c1Nodes, ...c2Nodes],
			chains: [],
			states,
			courses: [makeCourse("c1"), makeCourse("c2")],
			chapters: [
				chapter("c1", "c1_ch", 1, c1Nodes.map((n) => n.id), 80),
				chapter("c2", "c2_ch", 1, c2Nodes.map((n) => n.id), 80),
			],
			budgetMinutes: 90,
			extraPlan: { minutes: 30, courseId: "c1", preference: "mixed" },
			nowMs: NOW_MS,
		});
		const extra = result.items.filter((item) => item.reasons.includes("extra_plan"));
		assert.ok(extra.length > 0, "mixed extra practice is scheduled");
		assert.ok(
			extra.every(
				(item) =>
					item.courseId === "c1" &&
					item.actionKind === "practice_interleave" &&
					item.reasons.includes("extra_mixed_practice"),
			),
			"extra mixed practice is scoped to the chosen course",
		);
		assert.ok(result.totalMinutes > 60, "extra minutes extend beyond the normal budget");
		assert.ok(result.totalMinutes <= 90);
	});

	it("includes prerequisite warmups and respects slots for extra new teaching", () => {
		const nodes = [makeNode("pre"), makeNode("slot_target")];
		const chains: GraphChain[] = [
			{ id: "chain", premises: ["pre"], conclusion: "slot_target", provenance: [], createdAt: "" },
		];
		const states = new Map<string, DerivedNodeState>([
			["pre", grounded("pre", { stability: 1, elapsedDays: 10, dueOffsetDays: 5 })],
		]);
		const result = solveDailyQueue({
			nodes,
			chains,
			states,
			courses: [makeCourse("c1")],
			chapters: [chapter("c1", "ch1", 1, ["pre", "slot_target"], 30)],
			budgetMinutes: 30,
			slots: [{ start: "09:00", end: "09:25" }],
			extraPlan: { minutes: 30, courseId: "c1", preference: "new" },
			nowMs: NOW_MS,
		});
		const warmupIndex = result.items.findIndex(
			(item) => item.actionKind === "warmup_review",
		);
		const newIndex = result.items.findIndex(
			(item) => item.actionKind === "new_encode" && item.nodeId === "slot_target",
		);
		assert.ok(warmupIndex !== -1, "extra new teaching keeps its prerequisite warmup");
		assert.ok(newIndex > warmupIndex, "warmup precedes extra new teaching");
		assert.ok(result.items.every((item) => item.slot));
		assert.ok(result.totalMinutes <= 25, "extra new teaching respects slot capacity");
		assert.ok(
			result.items
				.filter((item) => item.reasons.includes("extra_plan"))
				.every((item) => item.nodeId === "slot_target"),
		);
	});

	it("keeps automatic probe caps based on the normal budget for added mixed extra", () => {
		const nodes = Array.from({ length: 5 }, (_, i) => makeNode(`probe_${i}`));
		const states = new Map<string, DerivedNodeState>(
			nodes.map((node) => [node.id, external(node.id)]),
		);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters: nodes.map((node, i) =>
				chapter("c1", `probe_ch_${i}`, i + 1, [node.id], 30),
			),
			budgetMinutes: 90,
			extraPlan: { minutes: 30, preference: "mixed" },
			nowMs: NOW_MS,
		});
		const probes = result.items.filter((item) => item.actionKind === "l2_probe");
		assert.equal(probes.length, 2, "normal 60-minute probe cap stays 12 minutes (2 probes)");
		assert.ok(
			!result.items.some((item) => item.reasons.includes("extra_plan")),
			"mixed extra does not grow the automatic probe pool",
		);
	});
});

describe("solver chapter node order", () => {
	it("favors chapter.nodeIds order for equally eligible equal-gain nodes", () => {
		const nodes = [makeNode("base_definition"), makeNode("advanced_application")];
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states: new Map(),
			courses: [makeCourse("c1")],
			chapters: [
				chapter(
					"c1",
					"ch1",
					1,
					["base_definition", "advanced_application"],
					30,
				),
			],
			budgetMinutes: 15,
			nowMs: NOW_MS,
		});
		const newItems = result.items.filter((item) => item.actionKind === "new_encode");
		assert.equal(newItems.length, 1);
		assert.equal(
			newItems[0]!.nodeId,
			"base_definition",
			"base definition precedes advanced application within the chapter",
		);
	});
});
