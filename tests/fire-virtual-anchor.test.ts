import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DerivedNodeState, FsrsCardState } from "../src/core/contracts/epistemic.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";
import {
	FSRS_DEFAULT_WEIGHTS,
	FSRS_MS_PER_DAY,
	applyExplicitReview,
	applyFireCredit,
	applyFireCreditWithWeight,
	computeFireCreditWeight,
	computeRetrievability,
	createInitialFsrsCardState,
	evaluateSemanticRuleRetirement,
} from "../src/core/fire/index.ts";

describe("FSRS-6 explicit review & FIRe virtual-anchor re-projection", () => {
	const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);

	it("applies explicit FSRS-6 reviews using unified default weights W[0..20]", () => {
		assert.equal(FSRS_DEFAULT_WEIGHTS.length, 21);
		const fresh = createInitialFsrsCardState(t0);
		const first = applyExplicitReview(fresh, 3, { learningSteps: [] }, t0);
		assert.equal(first.state, 2);
		assert.equal(first.reps, 1);
		assert.equal(first.implicitStreak, 0);
		assert.ok(first.stability > 0);
		assert.ok(first.difficulty >= 1 && first.difficulty <= 10);

		const t1 = t0 + 3 * FSRS_MS_PER_DAY;
		const second = applyExplicitReview(first, 3, { learningSteps: [] }, t1);
		assert.equal(second.reps, 2);
		assert.ok(second.stability > first.stability);

		const lapsed = applyExplicitReview(second, 1, { relearningSteps: [10] }, t1 + 5 * FSRS_MS_PER_DAY);
		assert.equal(lapsed.lapses, 1);
		assert.equal(lapsed.state, 3);
		assert.ok(lapsed.stability < second.stability);
	});

	it("enforces exact boundary w = 0 (identity) and w = 1 (degenerates to Good stability & zero virtual elapsed)", () => {
		const base: FsrsCardState = {
			due: t0 + 10 * FSRS_MS_PER_DAY,
			stability: 10,
			difficulty: 5.2,
			lastAnchorMs: t0,
			implicitStreak: 1,
			reps: 3,
			lapses: 0,
			state: 2,
		};
		const nowMs = t0 + 8 * FSRS_MS_PER_DAY;

		const zero = applyFireCredit(base, 1, 0, 1.0, nowMs);
		assert.deepEqual(zero, base);

		const zeroDirect = applyFireCreditWithWeight(base, 0, nowMs);
		assert.deepEqual(zeroDirect, base);

		const full = applyFireCreditWithWeight(base, 1, nowMs);
		const expectedGood = applyExplicitReview(base, 3, { learningSteps: [] }, nowMs);
		assert.ok(Math.abs(full.stability - expectedGood.stability) < 1e-6);
		assert.equal(full.difficulty, base.difficulty, "FIRe freezes difficulty D");
		assert.equal(full.lastAnchorMs, nowMs, "w = 1 anchors t_last*' at nowMs (dt_virtual = 0)");
		assert.equal(full.implicitStreak, base.implicitStreak + 1);
		const retAtDue = computeRetrievability(full.stability, (full.due - full.lastAnchorMs!) / FSRS_MS_PER_DAY);
		assert.ok(Math.abs(retAtDue - 0.9) < 1e-4, `expected retention ~0.9 at due', got ${retAtDue}`);
	});

	it("interpolates stability, freezes D, keeps overdue cards overdue on weak credit, and attenuates streak by 0.65^k", () => {
		const base: FsrsCardState = {
			due: t0 + 10 * FSRS_MS_PER_DAY,
			stability: 10,
			difficulty: 6.4,
			lastAnchorMs: t0,
			implicitStreak: 0,
			reps: 2,
			lapses: 0,
			state: 2,
		};
		const overdueNow = t0 + 25 * FSRS_MS_PER_DAY;

		const weak = applyFireCredit(base, 3, 0.5, 0.8, overdueNow);
		const strong = applyFireCredit(base, 1, 0.7, 1.0, overdueNow);

		assert.equal(weak.difficulty, base.difficulty);
		assert.equal(strong.difficulty, base.difficulty);
		assert.ok(weak.stability > base.stability && weak.stability < strong.stability);
		assert.ok(weak.due < strong.due, "larger FIRe weight produces later due'");
		assert.ok(weak.due < overdueNow, "weak implicit credit must not clear deeply overdue state");

		const w0 = computeFireCreditWeight(1, 0.7, 1.0, 0);
		const w1 = computeFireCreditWeight(1, 0.7, 1.0, 1);
		const w2 = computeFireCreditWeight(1, 0.7, 1.0, 2);
		assert.ok(w0 <= 0.7);
		assert.ok(w1 < w0);
		assert.ok(Math.abs(w1 / w0 - 0.65) < 1e-9);
		assert.ok(Math.abs(w2 / w1 - 0.65) < 1e-9);
	});
});

describe("language_semantic_rule automatic retirement & wake-up", () => {
	const semanticNode: Pick<ScopedGraphNode, "id" | "canonicalKey" | "nodeRole" | "name" | "aliases"> = {
		id: "n_sem_001",
		canonicalKey: "verilog_nonblocking_vs_blocking_assignment",
		nodeRole: "language_semantic_rule",
		name: "Verilog <= vs = assignment",
		aliases: ["blocking_vs_nonblocking_rtl_race"],
	};

	const baseState: DerivedNodeState = {
		nodeId: "n_sem_001",
		grounding: "multiply_grounded",
		tier: 2,
		regimeVerified: true,
		schedulingPolicy: "active",
		fsrs: {
			due: 0,
			stability: 50,
			difficulty: 4,
			lastAnchorMs: 1000,
			implicitStreak: 0,
			reps: 5,
			lapses: 0,
			state: 2,
		},
		repCoverage: {},
		fluencyEma: 0.9,
		hintReliance: 0.05,
		activeMisconceptions: [],
	};

	it("retires semantic rule to shadow_retired once mastery/fluency/stability thresholds hold", () => {
		const decision = evaluateSemanticRuleRetirement(semanticNode, baseState, []);
		assert.equal(decision.schedulingPolicy, "shadow_retired");
		assert.equal(decision.changed, true);
	});

	it("wakes shadow_retired rule back to active when recurring error patterns hit", () => {
		const retiredState: DerivedNodeState = { ...baseState, schedulingPolicy: "shadow_retired" };
		const decision = evaluateSemanticRuleRetirement(semanticNode, retiredState, [
			{ nodeId: "n_sem_001", pattern: "blocking_vs_nonblocking_rtl_race" },
		]);
		assert.equal(decision.schedulingPolicy, "active");
		assert.equal(decision.changed, true);
		assert.equal(decision.reason, "woken_by_error_pattern");
	});

	it("never auto-retires regular concept nodes", () => {
		const conceptNode = { ...semanticNode, nodeRole: "concept" as const };
		const decision = evaluateSemanticRuleRetirement(conceptNode, baseState, []);
		assert.equal(decision.schedulingPolicy, "active");
		assert.equal(decision.changed, false);
		assert.equal(decision.reason, "not_semantic_rule");
	});
});
