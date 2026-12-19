/**
 * Final QA correction: explicit extra "new" never schedules targeted reteaching
 * as extra_new_teaching, while repair/auto keep their targeted behavior; Today
 * surfaces label targeted lessons, grouped-block counts, and extra/targeted
 * reasons in legible human language. Synthetic fixtures only.
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";
import { solveDailyQueue } from "../src/core/scheduler/daily-queue.ts";
import type { QueueItem } from "../src/core/scheduler/daily-queue.ts";
import type { CourseScope, NaturalChapter } from "../src/core/contracts/curriculum.ts";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";
import {
	formatActionLabel,
	formatHumanReason,
	formatStudyBlockCount,
} from "../components/harness/today/format.ts";
import { TodayHero } from "../components/harness/today/TodayHero.tsx";
import { AgendaList } from "../components/harness/today/AgendaList.tsx";
import { TimeAllocation } from "../components/harness/today/TimeAllocation.tsx";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2031-04-10T04:00:00.000Z");

function makeNode(id: string): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Proposition ${id}`,
		courseIds: ["c1"],
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test_entity" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [{ term: id, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2031-04-01T00:00:00.000Z",
	};
}

function makeCourse(): CourseScope {
	return {
		courseId: "c1",
		termId: "t1",
		title: "Signals",
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
		dailyWeight: 1,
	};
}

function chapter(nodeIds: string[], estimatedMinutes: number): NaturalChapter {
	return {
		chapterId: "ch1",
		courseId: "c1",
		order: 1,
		title: "Fourier",
		materializationStatus: "materialized",
		nodeIds,
		estimatedMinutes,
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

function solveExtra(
	preference: "new" | "repair" | "auto",
	withGenuine: boolean,
) {
	const nodes = [
		makeNode("a_gap"),
		...(withGenuine ? [makeNode("b_genuine")] : []),
	];
	const states = new Map<string, DerivedNodeState>([
		["a_gap", external("a_gap")],
	]);
	return solveDailyQueue({
		nodes,
		chains: [],
		states,
		courses: [makeCourse()],
		chapters: [
			chapter(nodes.map((node) => node.id), nodes.length * 25),
		],
		teachingGapNodeIdsByCourse: { c1: ["a_gap"] },
		budgetMinutes: 50,
		extraPlan: { minutes: 30, courseId: "c1", preference },
		nowMs: NOW_MS,
	});
}

describe("explicit extra new excludes targeted reteaching", () => {
	it("selects genuine new teaching for new while repair can still select targeted teaching", () => {
		const fresh = solveExtra("new", true);
		const freshExtra = fresh.items.filter((item) =>
			item.reasons.includes("extra_plan"),
		);
		assert.equal(freshExtra.length, 1, "one extra new lesson is scheduled");
		assert.equal(freshExtra[0]!.nodeId, "b_genuine");
		assert.ok(freshExtra[0]!.reasons.includes("extra_new_teaching"));
		assert.ok(!freshExtra[0]!.reasons.includes("targeted_teaching"));
		assert.ok(
			!fresh.items.some(
				(item) => item.nodeId === "a_gap" && item.reasons.includes("extra_plan"),
			),
			"targeted reteaching is not mislabelled as extra new teaching",
		);

		const repair = solveExtra("repair", true);
		const repairExtra = repair.items.filter((item) =>
			item.reasons.includes("extra_plan"),
		);
		assert.equal(repairExtra.length, 1);
		assert.equal(repairExtra[0]!.nodeId, "a_gap");
		assert.ok(repairExtra[0]!.reasons.includes("targeted_teaching"));
		assert.ok(repairExtra[0]!.reasons.includes("extra_repair_teaching"));
	});

	it("leaves new with no extra when only targeted reteaching remains, while auto still selects it", () => {
		const freshOnlyTargeted = solveExtra("new", false);
		assert.ok(
			!freshOnlyTargeted.items.some((item) =>
				item.reasons.includes("extra_plan"),
			),
			"new does not pad its extension with a targeted lesson",
		);

		const auto = solveExtra("auto", false);
		const autoExtra = auto.items.filter((item) =>
			item.reasons.includes("extra_plan"),
		);
		assert.equal(autoExtra.length, 1, "auto remains able to use targeted teaching");
		assert.equal(autoExtra[0]!.nodeId, "a_gap");
		assert.ok(autoExtra[0]!.reasons.includes("targeted_teaching"));
		assert.ok(autoExtra[0]!.reasons.includes("extra_auto_teaching"));
	});
});

function queueItem(
	overrides: Partial<QueueItem> & Pick<QueueItem, "itemId" | "actionKind">,
): QueueItem {
	return {
		nodeId: "node_1",
		title: "Damped Oscillator",
		courseId: "ee2303",
		chapterId: "ch_1",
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

const TARGETED_LESSON = queueItem({
	itemId: "q:new_encode:gap_target",
	nodeId: "gap_target",
	title: "Laplace Region of Convergence",
	actionKind: "new_encode",
	estimatedMinutes: 25,
	reasons: [
		"targeted_teaching",
		"verified_external_gap",
		"extra_plan",
		"extra_new_teaching",
	],
});

const GROUPED_PROBES = {
	...queueItem({
		itemId: "q:l2_probe:chapter:ee2303:ch_1",
		nodeId: "probe_a",
		title: "Probe A · Probe B · Probe C",
		actionKind: "l2_probe",
		phase: "interleave_practice",
		estimatedMinutes: 18,
		reasons: ["external_coverage_probe"],
	}),
	studyBlock: {
		itemIds: [
			"q:l2_probe:probe_a",
			"q:l2_probe:probe_b",
			"q:l2_probe:probe_c",
		],
		minutes: 18,
		members: [
			{ itemId: "q:l2_probe:probe_a", nodeId: "probe_a", title: "Probe A", actionKind: "l2_probe", estimatedMinutes: 6 },
			{ itemId: "q:l2_probe:probe_b", nodeId: "probe_b", title: "Probe B", actionKind: "l2_probe", estimatedMinutes: 6 },
			{ itemId: "q:l2_probe:probe_c", nodeId: "probe_c", title: "Probe C", actionKind: "l2_probe", estimatedMinutes: 6 },
		],
	},
} as QueueItem;

describe("Today targeted lesson, study-block count and human reasons", () => {
	it("labels targeted reteaching as Targeted lesson and humanizes extra/targeted reasons", () => {
		assert.equal(formatActionLabel(TARGETED_LESSON), "Targeted lesson");
		assert.equal(
			formatActionLabel({ ...TARGETED_LESSON, reasons: ["outer_fringe_ready"] }),
			"New Concept",
		);
		assert.equal(formatStudyBlockCount(TARGETED_LESSON), null);
		assert.equal(formatStudyBlockCount(GROUPED_PROBES), "3 items");

		const reasons = [
			"targeted_teaching",
			"verified_external_gap",
			"extra_plan",
			"extra_new_teaching",
			"extra_repair_teaching",
			"extra_mixed_practice",
		];
		for (const reason of reasons) {
			const label = formatHumanReason(reason);
			assert.notEqual(label, reason);
			assert.ok(!label.includes("_"), `${reason} should have a human label`);
		}
		assert.equal(formatHumanReason("targeted_teaching"), "Targeted lesson for a diagnosed gap");
		assert.equal(formatHumanReason("extra_repair_teaching"), "Extra targeted lesson");

		const html = renderToStaticMarkup(
			<TodayHero
				hero={TARGETED_LESSON}
				courseName="Signals"
				chapterName="Fourier"
				chapterHrefValue={null}
				telemetry={false}
				onStart={() => {}}
			/>,
		);
		assert.ok(html.includes("Targeted lesson"));
		assert.ok(!html.includes("New Concept"));
		assert.ok(html.includes("Targeted lesson for a diagnosed gap"));
		assert.ok(html.includes("Extra new lesson"));
		for (const raw of [
			"targeted_teaching",
			"verified_external_gap",
			"extra_plan",
			"extra_new_teaching",
		]) {
			assert.ok(!html.includes(raw), `hero must not show raw ${raw}`);
		}
	});

	it("shows Targeted lesson, grouped-item count and human extra reasons across agenda and allocation", () => {
		const extraReview = queueItem({
			itemId: "q:review_recall:extra_review",
			nodeId: "extra_review",
			title: "Extra Mixed Review",
			actionKind: "review_recall",
			phase: "encode",
			estimatedMinutes: 6,
			reasons: ["extra_plan", "extra_mixed_practice"],
		});
		const agenda = renderToStaticMarkup(
			<AgendaList
				items={[TARGETED_LESSON, GROUPED_PROBES, extraReview]}
				startIndex={2}
				courseName={() => "Signals"}
				chapterName={() => "Fourier"}
				telemetry={false}
			/>,
		);
		assert.ok(agenda.includes("Targeted lesson"));
		assert.ok(!agenda.includes("New Concept"));
		assert.ok(agenda.includes("3 items"));
		assert.ok(agenda.includes("Extra study time"));
		assert.ok(!agenda.includes("extra_plan"));
		assert.ok(!agenda.includes("extra_mixed_practice"));

		const groupedHero = renderToStaticMarkup(
			<TodayHero
				hero={GROUPED_PROBES}
				courseName="Signals"
				chapterName="Fourier"
				chapterHrefValue={null}
				telemetry={false}
				primary={false}
				onStart={() => {}}
			/>,
		);
		assert.ok(groupedHero.includes("3 items"));

		const allocation = renderToStaticMarkup(
			<TimeAllocation
				items={[TARGETED_LESSON]}
				totalMinutes={25}
				availableMinutes={60}
			/>,
		);
		assert.ok(allocation.includes("Targeted lesson"));
		assert.ok(!allocation.includes("New Concept"));
	});
});
