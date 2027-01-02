import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CourseScope, Milestone, NaturalChapter, SchedulePatch } from "../src/core/contracts/curriculum.ts";
import type { EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import type { CrossScopeEdge, TombstoneEntry } from "../src/core/contracts/hypergraph.ts";
import {
	applySchedulePatch,
	computeLazyMaterializationWindow,
} from "../src/core/curriculum/index.ts";
import {
	applyIncrementalEvent,
	computeCalibrationStats,
	createInitialDerivedNodeState,
	replayEpistemicState,
} from "../src/core/epistemic/index.ts";

function ev(overrides: Partial<EpistemicEvent> & { eventId: string; nodeId: string }): EpistemicEvent {
	return {
		timestamp: "2026-01-01T10:00:00Z",
		sourceKind: "practice",
		status: "demonstrated",
		tierEvaluated: 2,
		directAttempt: true,
		hintRung: 0,
		...overrides,
	};
}

describe("epistemic replay conservative projection, incremental update, calibration, and lazy window", () => {
	it("enforces split_into law: core inherits without counterexamples, delta forced unseen", () => {
		const events: EpistemicEvent[] = [
			ev({
				eventId: "e1",
				nodeId: "n_orig",
				timestamp: "2026-01-01T10:00:00Z",
				status: "demonstrated",
				tierEvaluated: 2,
			}),
			ev({
				eventId: "e2",
				nodeId: "n_orig",
				timestamp: "2026-01-02T10:00:00Z",
				status: "failed",
				errorKind: "regime_bypassed",
				misconceptionTag: "boundary_counterexample",
				isCounterexample: true,
				tierEvaluated: 2,
			}),
		];
		const tombstones: TombstoneEntry[] = [
			{
				id: "tb_split",
				kind: "split_into",
				fromId: "n_orig",
				coreId: "n_core",
				deltaId: "n_delta",
				reason: "split boundary exception",
				createdAt: "2026-01-03T10:00:00Z",
			},
		];

		const states = replayEpistemicState(events, tombstones, [], Date.parse("2026-01-04T00:00:00Z"));
		assert.equal(states.has("n_orig"), false);

		const core = states.get("n_core")!;
		assert.ok(core.fsrs.stability > 0);
		assert.equal(core.fsrs.lapses, 0);
		assert.equal(core.tier, 2);
		assert.deepEqual(core.activeMisconceptions, []);

		const delta = states.get("n_delta")!;
		assert.equal(delta.grounding, "unseen");
		assert.equal(delta.tier, 0);
		assert.equal(delta.fsrs.stability, 0);
		assert.equal(delta.fsrs.reps, 0);
	});

	it("enforces regime_narrowed law: preserves stability, caps tier <= 1, resets regimeVerified", () => {
		const events: EpistemicEvent[] = [
			ev({
				eventId: "e1",
				nodeId: "n_1",
				timestamp: "2026-01-01T10:00:00Z",
				status: "demonstrated",
				tierEvaluated: 3,
				regimeTag: "continuous",
			}),
			ev({
				eventId: "e2",
				nodeId: "n_1",
				timestamp: "2026-01-04T10:00:00Z",
				status: "demonstrated",
				tierEvaluated: 3,
			}),
		];
		const beforeNarrow = replayEpistemicState(events, [], [], Date.parse("2026-01-05T00:00:00Z")).get("n_1")!;
		assert.ok(beforeNarrow.fsrs.stability > 3);
		assert.equal(beforeNarrow.tier, 3);
		assert.equal(beforeNarrow.regimeVerified, true);

		const tombstones: TombstoneEntry[] = [
			{
				id: "tb_rn",
				kind: "regime_narrowed",
				nodeId: "n_1",
				addedRegimes: ["uniformly_continuous"],
				createdAt: "2026-01-05T00:00:00Z",
			},
		];
		const afterNarrow = replayEpistemicState(events, tombstones, [], Date.parse("2026-01-05T00:00:00Z")).get("n_1")!;
		assert.equal(afterNarrow.fsrs.stability, beforeNarrow.fsrs.stability);
		assert.equal(afterNarrow.tier, 1);
		assert.equal(afterNarrow.regimeVerified, false);

		// Passing a new regime-verified check after narrowing restores regimeVerified and tier.
		const postVerifyEvents = [
			...events,
			ev({
				eventId: "e3",
				nodeId: "n_1",
				timestamp: "2026-01-06T10:00:00Z",
				status: "demonstrated",
				tierEvaluated: 2,
				regimeTag: "uniformly_continuous",
			}),
		];
		const restored = replayEpistemicState(postVerifyEvents, tombstones, [], Date.parse("2026-01-07T00:00:00Z")).get("n_1")!;
		assert.equal(restored.regimeVerified, true);
		assert.equal(restored.tier, 2);
	});

	it("enforces merge_into law: conservative lower bound on stability and union of misconceptions", () => {
		const events: EpistemicEvent[] = [
			// n_strong gets two strong passes
			ev({ eventId: "s1", nodeId: "n_strong", timestamp: "2026-01-01T10:00:00Z", status: "demonstrated", tierEvaluated: 3 }),
			ev({ eventId: "s2", nodeId: "n_strong", timestamp: "2026-01-04T10:00:00Z", status: "demonstrated", tierEvaluated: 3 }),
			// n_weak fails early with a misconception
			ev({
				eventId: "w1",
				nodeId: "n_weak",
				timestamp: "2026-01-02T10:00:00Z",
				status: "failed",
				errorKind: "discrimination_error",
				misconceptionTag: "confused_with_mosfet",
				tierEvaluated: 1,
			}),
		];
		const strongSolo = replayEpistemicState(events, [], []).get("n_strong")!;
		const weakSolo = replayEpistemicState(events, [], []).get("n_weak")!;
		assert.ok(strongSolo.fsrs.stability > weakSolo.fsrs.stability);

		const tombstones: TombstoneEntry[] = [
			{
				id: "tb_merge",
				kind: "merge_into",
				fromIds: ["n_strong", "n_weak"],
				toId: "n_merged",
				reason: "same physical proposition",
				createdAt: "2026-01-05T10:00:00Z",
			},
		];
		const crossEdges: CrossScopeEdge[] = [
			{
				id: "ce_1",
				kind: "confusable_with",
				fromNodeId: "n_merged",
				toNodeId: "n_other",
				separatingFeature: "carrier_type",
				createdAt: "2026-01-01T00:00:00Z",
			},
		];

		const merged = replayEpistemicState(events, tombstones, crossEdges).get("n_merged")!;
		assert.ok(merged.fsrs.stability <= weakSolo.fsrs.stability);
		assert.ok(merged.activeMisconceptions.includes("confused_with_mosfet"));
		assert.ok(merged.activeMisconceptions.includes("confusable:n_other"));
	});

	it("clears generic error-kind tags after a clean unassisted demonstration, keeping named misconceptions", () => {
		const crossEdges: CrossScopeEdge[] = [
			{
				id: "ce_confusable",
				kind: "confusable_with",
				fromNodeId: "n_1",
				toNodeId: "n_other",
				separatingFeature: "carrier_type",
				createdAt: "2026-01-01T00:00:00Z",
			},
		];
		const baseEvents: EpistemicEvent[] = [
			ev({
				eventId: "f_structural",
				nodeId: "n_1",
				timestamp: "2026-01-01T10:00:00Z",
				status: "failed",
				errorKind: "structural",
				tierEvaluated: 1,
			}),
			ev({
				eventId: "f_cue",
				nodeId: "n_1",
				timestamp: "2026-01-02T10:00:00Z",
				status: "failed",
				errorKind: "cue_miss",
				tierEvaluated: 1,
			}),
			ev({
				eventId: "f_named",
				nodeId: "n_1",
				timestamp: "2026-01-03T10:00:00Z",
				status: "failed",
				errorKind: "discrimination_error",
				misconceptionTag: "confused_with_mosfet",
				tierEvaluated: 1,
			}),
		];

		const failed = replayEpistemicState(baseEvents, [], crossEdges).get("n_1")!;
		assert.ok(failed.activeMisconceptions.includes("structural"));
		assert.ok(failed.activeMisconceptions.includes("cue_miss"));
		assert.ok(failed.activeMisconceptions.includes("confused_with_mosfet"));
		assert.ok(failed.activeMisconceptions.includes("confusable:n_other"));

		// A hinted success does not clear anything — only a clean direct attempt does.
		const hinted = replayEpistemicState(
			[
				...baseEvents,
				ev({
					eventId: "hinted",
					nodeId: "n_1",
					timestamp: "2026-01-04T10:00:00Z",
					status: "demonstrated",
					tierEvaluated: 2,
					hintRung: 1,
				}),
			],
			[],
			crossEdges,
		).get("n_1")!;
		assert.ok(hinted.activeMisconceptions.includes("structural"));
		assert.ok(hinted.activeMisconceptions.includes("cue_miss"));

		const demonstrated = replayEpistemicState(
			[
				...baseEvents,
				ev({
					eventId: "clean",
					nodeId: "n_1",
					timestamp: "2026-01-05T10:00:00Z",
					status: "demonstrated",
					tierEvaluated: 2,
					directAttempt: true,
					hintRung: 0,
				}),
			],
			[],
			crossEdges,
		).get("n_1")!;
		assert.equal(demonstrated.activeMisconceptions.includes("structural"), false);
		assert.equal(demonstrated.activeMisconceptions.includes("cue_miss"), false);
		// Named misconception and confusable tags survive generic success.
		assert.ok(demonstrated.activeMisconceptions.includes("confused_with_mosfet"));
		assert.ok(demonstrated.activeMisconceptions.includes("confusable:n_other"));
	});

	it("O(1) incremental refresh matches single-turn replay and propagates FIRe credit", () => {
		const e1 = ev({ eventId: "e1", nodeId: "n_anc", timestamp: "2026-01-01T10:00:00Z", status: "demonstrated", tierEvaluated: 2 });
		const e2 = ev({ eventId: "e2", nodeId: "n_target", timestamp: "2026-01-02T10:00:00Z", status: "demonstrated", tierEvaluated: 2 });

		const states = replayEpistemicState([e1], [], []);
		const ancBefore = states.get("n_anc")!;
		applyIncrementalEvent(states, e2, {
			chainAncestors: [{ nodeId: "n_anc", proofDistance: 1, weight: 0.6 }],
		});

		const target = states.get("n_target")!;
		assert.equal(target.grounding, "derived_once");
		assert.equal(target.tier, 2);

		const ancAfter = states.get("n_anc")!;
		assert.equal(ancAfter.fsrs.implicitStreak, ancBefore.fsrs.implicitStreak + 1);
		assert.ok(ancAfter.fsrs.stability >= ancBefore.fsrs.stability);

		// Execution slip does not penalize FSRS difficulty D.
		const dBefore = target.fsrs.difficulty;
		applyIncrementalEvent(states, ev({
			eventId: "e3",
			nodeId: "n_target",
			timestamp: "2026-01-03T10:00:00Z",
			status: "slipped",
			errorKind: "execution_slip",
		}));
		const afterSlip = states.get("n_target")!;
		assert.equal(afterSlip.fsrs.difficulty, dBefore);
		assert.ok(afterSlip.fluencyEma < target.fluencyEma);
	});

	it("computes calibration bias and hintReliance grouped by (courseId | memoryPoolId, sourceKind)", () => {
		const events: EpistemicEvent[] = [
			ev({
				eventId: "c1",
				nodeId: "n1",
				courseId: "math_201",
				sourceKind: "practice",
				status: "failed",
				confidence: 0.9,
				hintRung: 0,
				directAttempt: true,
			}),
			ev({
				eventId: "c2",
				nodeId: "n2",
				courseId: "math_201",
				sourceKind: "practice",
				status: "demonstrated",
				confidence: 0.9,
				hintRung: 2,
				directAttempt: false,
			}),
			ev({
				eventId: "c3",
				nodeId: "n3",
				memoryPoolId: "procedural_execution",
				sourceKind: "code_defense",
				status: "demonstrated",
				confidence: 0.6,
				hintRung: 5,
				directAttempt: false,
			}),
		];

		const byAuto = computeCalibrationStats(events);
		assert.equal(byAuto.buckets.length, 2);
		const mathBucket = byAuto.buckets.find((b) => b.scopeId === "math_201")!;
		assert.equal(mathBucket.accuracyRate, 0.5);
		assert.ok(Math.abs(mathBucket.calibrationBias - 0.4) < 1e-9);
		assert.ok(Math.abs(mathBucket.hintReliance - 0.2) < 1e-9);

		const codeBucket = byAuto.buckets.find((b) => b.scopeId === "procedural_execution")!;
		assert.equal(codeBucket.sourceKind, "code_defense");
		assert.equal(codeBucket.hintReliance, 1);

		const byPool = computeCalibrationStats(events, {
			groupBy: "memory_pool",
			courseToPool: { math_201: "formal_derivation" },
		});
		assert.ok(byPool.buckets.some((b) => b.scopeId === "formal_derivation"));
	});

	it("computes 10-14 day lazy materialization window (L1) and prerequisite probes (L2)", () => {
		const nowMs = Date.parse("2026-03-01T00:00:00Z");
		const courses: CourseScope[] = [
			{
				courseId: "cs_os",
				termId: "spring",
				memoryPoolId: "procedural_execution",
				lifecycle: "active",
				prerequisiteCourseIds: ["cs_arch"],
				assessmentProfile: { formats: ["code_defense"] },
				targetRetentionBand: [0.85, 0.95],
			},
			{
				courseId: "cs_arch",
				termId: "spring",
				memoryPoolId: "procedural_execution",
				lifecycle: "archived",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: ["quiz"] },
				targetRetentionBand: [0.8, 0.9],
			},
		];
		const chapters: NaturalChapter[] = [
			{
				chapterId: "ch_soon",
				courseId: "cs_os",
				order: 1,
				title: "Mutexes & Deadlocks",
				targetDate: "2026-03-08T00:00:00Z", // +7 days -> inside 12-day window
				materializationStatus: "skeleton",
				nodeIds: [],
				prerequisiteNodeIds: ["n_cas_atomic"],
			},
			{
				chapterId: "ch_far_pinned",
				courseId: "cs_os",
				order: 3,
				title: "Virtual Memory",
				targetDate: "2026-04-15T00:00:00Z", // +45 days, pinned
				pinned: true,
				materializationStatus: "skeleton",
				nodeIds: [],
			},
			{
				chapterId: "ch_far",
				courseId: "cs_os",
				order: 4,
				title: "File Systems",
				targetDate: "2026-04-25T00:00:00Z",
				materializationStatus: "skeleton",
				nodeIds: [],
			},
			{
				chapterId: "ch_arch_1",
				courseId: "cs_arch",
				order: 1,
				title: "Interrupts & Traps",
				targetDate: "2026-01-10T00:00:00Z",
				materializationStatus: "materialized",
				nodeIds: ["n_trap_vector"],
			},
		];
		const milestones: Milestone[] = [
			{
				milestoneId: "ms_midterm",
				courseId: "cs_arch",
				title: "Arch Archive",
				kind: "exam",
				dueDate: "2026-02-01T00:00:00Z",
				chapterIds: ["ch_arch_1"],
				nodeIds: ["n_tlb_flush"],
			},
		];
		const nodeStates = new Map([
			["n_tlb_flush", { ...createInitialDerivedNodeState("n_tlb_flush"), grounding: "externally_covered" as const }],
		]);

		const plan = computeLazyMaterializationWindow({
			courses,
			chapters,
			milestones,
			nodeStates,
			nowMs,
			windowDays: 12,
		});

		assert.deepEqual(plan.chaptersToMaterialize.map((c) => c.chapterId), ["ch_far_pinned", "ch_soon"]);
		assert.deepEqual(plan.skippedCourseIds, ["cs_arch"]);
		assert.ok(plan.prerequisiteProbes.some((p) => p.nodeId === "n_cas_atomic" && p.reason === "unseen"));
		assert.ok(plan.prerequisiteProbes.some((p) => p.nodeId === "n_tlb_flush" && p.reason === "externally_covered"));

		const patch: SchedulePatch = {
			patchId: "patch_1",
			summary: "Pin File Systems",
			operations: [{ op: "pin_chapter", chapterId: "ch_far", pinned: true }],
			createdAt: "2026-03-01T00:00:00Z",
		};
		const patched = applySchedulePatch(
			{ terms: [], courses, chapters, milestones, constraints: [] },
			patch,
		);
		assert.equal(patched.chapters.find((c) => c.chapterId === "ch_far")?.pinned, true);
		assert.equal(chapters.find((c) => c.chapterId === "ch_far")?.pinned, undefined);
	});

	it("retires discrimination_error on 1 clean demo and named misconceptions on 2 consecutive clean demos", () => {
		const events: EpistemicEvent[] = [
			ev({ eventId: "e1", timestamp: "2026-12-20T01:00:00.000Z", courseId: "ECE201", sourceKind: "teach_check", nodeId: "n_a", status: "failed", errorKind: "discrimination_error", tierEvaluated: 1 }),
			ev({ eventId: "e2", timestamp: "2026-12-21T01:00:00.000Z", courseId: "ECE201", sourceKind: "teach_check", nodeId: "n_a", status: "demonstrated", tierEvaluated: 1 }),
			ev({ eventId: "e3", timestamp: "2026-12-20T01:00:00.000Z", courseId: "ECE201", nodeId: "n_b", status: "failed", errorKind: "structural", misconceptionTag: "dropped_i_squared_term", tierEvaluated: 1 }),
			ev({ eventId: "e4", timestamp: "2026-12-21T01:00:00.000Z", courseId: "ECE201", sourceKind: "teach_check", nodeId: "n_b", status: "demonstrated", tierEvaluated: 1 }),
		];

		const states1 = replayEpistemicState(events, [], [], Date.parse("2026-12-25T00:00:00.000Z"));
		assert.deepEqual(states1.get("n_a")?.activeMisconceptions, []);
		assert.deepEqual(states1.get("n_b")?.activeMisconceptions, ["dropped_i_squared_term"]);

		events.push(ev({ eventId: "e5", timestamp: "2026-12-22T01:00:00.000Z", courseId: "ECE201", sourceKind: "flashcard", nodeId: "n_b", status: "demonstrated", tierEvaluated: 1 }));
		const states2 = replayEpistemicState(events, [], [], Date.parse("2026-12-25T00:00:00.000Z"));
		assert.deepEqual(states2.get("n_b")?.activeMisconceptions, []);
	});

	it("applies latencyMs fluency damping only for very slow solves and allows section_summary to verify regime without FSRS credit", () => {
		const baseEvents: EpistemicEvent[] = [
			ev({ eventId: "f1", timestamp: "2026-12-20T01:00:00.000Z", nodeId: "n_fast", status: "demonstrated", tierEvaluated: 1, latencyMs: 120_000 }),
			ev({ eventId: "s1", timestamp: "2026-12-20T01:00:00.000Z", nodeId: "n_slow", status: "demonstrated", tierEvaluated: 1, latencyMs: 1_200_000 }),
			ev({ eventId: "sum1", timestamp: "2026-12-21T01:00:00.000Z", sourceKind: "section_summary", nodeId: "n_slow", status: "demonstrated", tierEvaluated: 2, regimeTag: "isolated_system" }),
			ev({ eventId: "sum_only", timestamp: "2026-12-21T01:00:00.000Z", sourceKind: "section_summary", nodeId: "n_only_summary", status: "demonstrated", tierEvaluated: 2, regimeTag: "vacuum" }),
		];
		const states = replayEpistemicState(baseEvents, [], [], Date.parse("2026-12-25T00:00:00.000Z"));
		assert.equal(states.get("n_fast")?.fluencyEma, 1);
		assert.equal(states.get("n_slow")?.fluencyEma, 0.75);
		assert.equal(states.get("n_slow")?.regimeVerified, true);
		assert.equal(states.get("n_slow")?.fsrs.reps, 1);
		assert.equal(states.get("n_only_summary")?.regimeVerified, true);
		assert.equal(states.get("n_only_summary")?.grounding, "unseen");
		assert.equal(states.get("n_only_summary")?.fsrs.reps, 0);
	});
});
