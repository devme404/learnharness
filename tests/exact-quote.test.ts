import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	allocateQuestionType,
	evaluateParsonsSubmission,
	evaluateRubricStressTest,
	validateParsonsItems,
	verifyExactQuotes,
	type AnalyticRubric,
} from "../src/core/assessment/index.ts";

describe("verifyExactQuotes hard verification", () => {
	it("strips LaTeX delimiters/commands, normalizes fullwidth punctuation, and splits ellipsis anchors", () => {
		const submission =
			"首先，当 $x^{2} + 1 > 0$ 时，分母 $\\frac{1}{x^2+1}$ 永远为正（全角标点测试），因此函数处处连续。";
		const res = verifyExactQuotes(submission, [
			{
				claim: "Denominator remains strictly positive",
				status: "met",
				exactQuote: "当 x^2 + 1 > 0 时...1/(x^2+1) 永远为正",
			},
		]);
		assert.equal(res.anyDowngraded, false);
		assert.equal(res.allMet, true);
		assert.equal(res.recommendedAttributionStatus, "demonstrated");
	});

	it("allows voice-dictation typos with bigram coverage >= 0.75", () => {
		const submission = "因为欧姆定律只在现性电阻上成立，而且温度不能剧烈变化";
		const res = verifyExactQuotes(submission, [
			{
				claim: "Ohm's law applies only to linear resistors",
				status: "met",
				exactQuote: "欧姆定律只在线性电阻上成立",
				evidenceSource: "dictation",
			},
		]);
		assert.equal(res.anyDowngraded, false);
		assert.equal(res.claims[0]!.verifiedStatus, "met");
		assert.ok(res.claims[0]!.matchScore >= 0.75);
	});

	it("hard-intercepts NO_EVIDENCE and fabricated quotes, downgrading to missing (bypassed)", () => {
		const submission = "我认为这个结论大概是对的，因为老师说过。";
		const res = verifyExactQuotes(submission, [
			{
				claim: "Explicitly checks boundary regime x > 0",
				status: "met",
				exactQuote: "NO_EVIDENCE",
			},
			{
				claim: "Derives conservation of momentum from Newton third law",
				status: "met",
				exactQuote: "由牛顿第三定律可得系统合外力为零时动量守恒",
			},
		]);
		assert.equal(res.anyDowngraded, true);
		assert.equal(res.downgradedCount, 2);
		assert.equal(res.claims[0]!.verifiedStatus, "missing");
		assert.equal(res.claims[0]!.downgradeReason, "no_evidence_sentinel");
		assert.equal(res.claims[1]!.verifiedStatus, "missing");
		assert.equal(res.claims[1]!.downgradeReason, "quote_not_found");
		assert.equal(res.recommendedAttributionStatus, "bypassed");
	});

	it("exempts evidenceSource === 'image' from text-substring downgrading", () => {
		const submission = "";
		const res = verifyExactQuotes(submission, [
			{
				claim: "Marked feedback loop direction on schematic",
				status: "met",
				exactQuote: "Hand-drawn red arrow shows negative feedback path into inverting input",
				evidenceSource: "image",
			},
		]);
		assert.equal(res.anyDowngraded, false);
		assert.equal(res.claims[0]!.exemptedByImage, true);
		assert.equal(res.claims[0]!.verifiedStatus, "met");
		assert.equal(res.recommendedAttributionStatus, "demonstrated");
	});
});

describe("Q4 Parsons, AnalyticRubric stress-test & KLI x Tier x TAP allocator", () => {
	it("evaluates Parsons sequence order and distractor rejection", () => {
		const items = [
			{ id: "s2", text: "Acquire mutex B", orderIndex: 1 },
			{ id: "s1", text: "Acquire mutex A", orderIndex: 0 },
			{ id: "d1", text: "Release mutex A before acquiring B", isDistractor: true },
			{ id: "s3", text: "Update shared state", orderIndex: 2 },
		];
		assert.equal(validateParsonsItems(items).valid, true);

		const pass = evaluateParsonsSubmission(items, ["s1", "s2", "s3"]);
		assert.equal(pass.passed, true);
		assert.equal(pass.distractorsRejected, true);

		const withDistractor = evaluateParsonsSubmission(items, ["s1", "d1", "s2", "s3"]);
		assert.equal(withDistractor.passed, false);
		assert.equal(withDistractor.distractorsRejected, false);
		assert.equal(withDistractor.recommendedErrorKind, "discrimination_error");

		const swapped = evaluateParsonsSubmission(items, ["s2", "s1", "s3"]);
		assert.equal(swapped.passed, false);
		assert.equal(swapped.distractorsRejected, true);
		assert.equal(swapped.recommendedErrorKind, "execution_slip");

		// Legacy saved problems without explicit orderIndex still evaluate in
		// authored order (safe legacy display/grading), while strict admission
		// rejects missing/duplicate order indices and unshuffled input.
		const legacyItems = [
			{ id: "legacy_a", text: "First legacy step" },
			{ id: "legacy_b", text: "Second legacy step" },
		] as import("../src/core").ParsonsItem[];
		assert.equal(validateParsonsItems(legacyItems).valid, false);
		assert.equal(validateParsonsItems(legacyItems, { legacy: true }).valid, true);
		assert.equal(evaluateParsonsSubmission(legacyItems, ["legacy_a", "legacy_b"]).passed, true);
		assert.equal(evaluateParsonsSubmission(legacyItems, ["legacy_b", "legacy_a"]).passed, false);

		assert.equal(
			validateParsonsItems([
				{ id: "s1", text: "First", orderIndex: 0 },
				{ id: "s2", text: "Second", orderIndex: 1 },
			]).valid,
			false,
			"canonical authored order is rejected as unshuffled",
		);
		assert.equal(
			validateParsonsItems([
				{ id: "s1", text: "First" },
				{ id: "s2", text: "Second", orderIndex: 1 },
			]).valid,
			false,
			"missing explicit orderIndex rejected",
		);
		assert.equal(
			validateParsonsItems([
				{ id: "s1", text: "First", orderIndex: 0 },
				{ id: "s2", text: "Second", orderIndex: 0 },
			]).valid,
			false,
			"duplicate orderIndex rejected",
		);
		assert.equal(
			validateParsonsItems([
				{ id: "dup", text: "First", orderIndex: 1 },
				{ id: "dup", text: "Second", orderIndex: 0 },
			]).valid,
			false,
			"duplicate ids rejected",
		);
		assert.equal(
			validateParsonsItems([
				{ id: "only", text: "One step", orderIndex: 0 },
				{ id: "d1", text: "Decoy", isDistractor: true },
			]).valid,
			false,
			"at least two required steps required",
		);
	});

	it("runs 3-prototype adversarial stress-test on AnalyticRubric", () => {
		const rubric: AnalyticRubric = {
			rubricId: "rubric_lock_ordering",
			essentialClaims: [
				"Total lock acquisition order prevents circular wait",
				"Both threads must follow the same global order",
			],
			forbiddenConflations: ["Claiming mutexes alone prevent deadlock"],
			criteria: [
				{
					criterionId: "c1",
					description: "Circular wait prevention",
					weight: 1,
					claimIndices: [0, 1],
				},
			],
		};

		const stress = evaluateRubricStressTest(rubric, [
			{
				kind: "jargon_bluff",
				submission: "Using RAII atomic epoch reclamation guarantees lock-free progress.",
				auditPerClaim: [
					{
						claim: rubric.essentialClaims[0]!,
						status: "met",
						exactQuote: "total lock acquisition order prevents circular wait",
					},
					{
						claim: rubric.essentialClaims[1]!,
						status: "met",
						exactQuote: "both threads follow the same global order",
					},
				],
			},
			{
				kind: "plain_language_mastery",
				submission: "If every thread grabs locks in the same global order, nobody waits in a circle.",
				auditPerClaim: [
					{
						claim: rubric.essentialClaims[0]!,
						status: "met",
						exactQuote: "nobody waits in a circle",
					},
					{
						claim: rubric.essentialClaims[1]!,
						status: "met",
						exactQuote: "every thread grabs locks in the same global order",
					},
				],
			},
			{
				kind: "common_trap",
				submission: "As long as every resource uses a mutex, deadlock cannot happen.",
				auditPerClaim: [
					{
						claim: rubric.essentialClaims[0]!,
						status: "missing",
						exactQuote: "NO_EVIDENCE",
					},
					{
						claim: rubric.essentialClaims[1]!,
						status: "missing",
						exactQuote: "NO_EVIDENCE",
					},
				],
				triggeredConflations: ["Claiming mutexes alone prevent deadlock"],
			},
		]);
		assert.equal(stress.passed, true);
	});

	it("gates Q6/Q7/Q8/Q10 at Tier 0 and routes errors directly in Stage 1", () => {
		const preTierResult = allocateQuestionType({
			node: { id: "n1", nodeRole: "concept", kliType: "strategy", repTags: ["symbolic", "code"] },
			state: {
				grounding: "unseen",
				tier: 0,
				regimeVerified: false,
				repCoverage: {},
				fluencyEma: 0,
				activeMisconceptions: [],
			},
		});
		assert.ok(!["Q6", "Q7", "Q8", "Q10"].includes(preTierResult.selected));
		assert.equal(preTierResult.gatedOut.filter((g) => g.reason === "pre_understanding_gate").length, 4);

		const discResult = allocateQuestionType({
			node: { id: "n2", nodeRole: "concept", kliType: "principle", repTags: [] },
			state: {
				grounding: "derived_once",
				tier: 2,
				regimeVerified: true,
				repCoverage: {},
				fluencyEma: 0.7,
				activeMisconceptions: [],
			},
			lastErrorKind: "discrimination_error",
		});
		assert.equal(discResult.selected, "Q2");
		assert.equal(discResult.stage1RoutedByError, true);

		const semanticRuleResult = allocateQuestionType({
			node: { id: "n3", nodeRole: "language_semantic_rule", kliType: "procedure", repTags: [] },
			state: {
				grounding: "derived_once",
				tier: 2,
				regimeVerified: true,
				repCoverage: {},
				fluencyEma: 0.8,
				activeMisconceptions: [],
			},
			lastErrorKind: "regime_bypassed",
		});
		assert.ok(["Q2", "Q4", "Q6"].includes(semanticRuleResult.selected));
	});
});
