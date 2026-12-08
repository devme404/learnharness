/**
 * AnalyticRubric validation & offline adversarial stress-test helpers
 * (Cognitive Harness 2.0, §5.1).
 *
 * Ensures qualitative/essay rubrics contain atomic English `essentialClaims`,
 * `forbiddenConflations`, and pass three adversarial pressure-test prototypes
 * before entering the compiled drill bank.
 */

import type { AttributionStatus } from "../contracts/epistemic.ts";
import { verifyExactQuotes, type ClaimAuditItem } from "./exact-quote.ts";

export interface AnalyticRubricCriterion {
	criterionId: string;
	description: string;
	weight: number;
	claimIndices: number[];
}

export interface AnalyticRubric {
	rubricId: string;
	essentialClaims: string[];
	forbiddenConflations: string[];
	criteria: AnalyticRubricCriterion[];
	minPassingScore?: number;
}

export interface RubricValidationResult {
	valid: boolean;
	errors: string[];
}

export type AdversarialPrototypeKind =
	| "jargon_bluff"
	| "plain_language_mastery"
	| "common_trap";

export interface AdversarialStressCase {
	kind: AdversarialPrototypeKind;
	submission: string;
	auditPerClaim: ClaimAuditItem[];
	triggeredConflations?: string[];
}

export interface RubricStressTestResult {
	passed: boolean;
	failures: string[];
	caseResults: Array<{
		kind: AdversarialPrototypeKind;
		expectedPass: boolean;
		actualPass: boolean;
		attributionStatus: AttributionStatus;
	}>;
}

export interface RubricScoreResult {
	score: number;
	passed: boolean;
	attributionStatus: AttributionStatus;
	anyClaimDowngraded: boolean;
	conflationViolated: boolean;
}

/**
 * Validates the structural integrity of an `AnalyticRubric` prior to storage.
 */
export function validateAnalyticRubric(rubric: AnalyticRubric): RubricValidationResult {
	const errors: string[] = [];

	if (!rubric.rubricId || rubric.rubricId.trim().length === 0) {
		errors.push("rubricId must be non-empty");
	}
	if (!Array.isArray(rubric.essentialClaims) || rubric.essentialClaims.length < 1) {
		errors.push("essentialClaims must contain at least 1 atomic claim");
	} else {
		rubric.essentialClaims.forEach((claim, i) => {
			if (!claim || claim.trim().length === 0) {
				errors.push(`essentialClaims[${i}] must be non-empty`);
			}
		});
	}
	if (!Array.isArray(rubric.forbiddenConflations)) {
		errors.push("forbiddenConflations must be an array");
	}
	if (!Array.isArray(rubric.criteria) || rubric.criteria.length === 0) {
		errors.push("criteria must contain at least 1 weighted criterion");
	} else {
		const seen = new Set<string>();
		let totalWeight = 0;
		for (const c of rubric.criteria) {
			if (!c.criterionId || seen.has(c.criterionId)) {
				errors.push(`Invalid or duplicate criterionId "${c.criterionId}"`);
			}
			seen.add(c.criterionId);
			if (!Number.isFinite(c.weight) || c.weight <= 0) {
				errors.push(`Criterion "${c.criterionId}" weight must be > 0`);
			} else {
				totalWeight += c.weight;
			}
			if (!Array.isArray(c.claimIndices) || c.claimIndices.length === 0) {
				errors.push(`Criterion "${c.criterionId}" must reference at least one essentialClaim`);
			} else {
				for (const idx of c.claimIndices) {
					if (!Number.isInteger(idx) || idx < 0 || idx >= rubric.essentialClaims.length) {
						errors.push(`Criterion "${c.criterionId}" references out-of-range claim index ${idx}`);
					}
				}
			}
		}
		if (totalWeight <= 0) {
			errors.push("Total criterion weight must be positive");
		}
	}

	return {
		valid: errors.length === 0,
		errors,
	};
}

/**
 * Scores a submission against an `AnalyticRubric` using `verifyExactQuotes` as
 * a hard evidence gate and `forbiddenConflations` as a passing cap.
 */
export function scoreAnalyticRubric(
	rubric: AnalyticRubric,
	submission: string,
	auditPerClaim: ReadonlyArray<ClaimAuditItem>,
	triggeredConflations: ReadonlyArray<string> = [],
): RubricScoreResult {
	const quoteCheck = verifyExactQuotes(submission, auditPerClaim);
	const conflationViolated = triggeredConflations.some((c) => c.trim().length > 0);

	let totalWeight = 0;
	let earnedWeight = 0;
	for (const criterion of rubric.criteria) {
		totalWeight += criterion.weight;
		const mapped = criterion.claimIndices.map((idx) => quoteCheck.claims[idx]);
		const validClaims = mapped.filter((c): c is NonNullable<typeof c> => c !== undefined);
		if (validClaims.length === 0) continue;

		const claimScore =
			validClaims.reduce((sum, item) => {
				if (item.verifiedStatus === "met") return sum + 1;
				if (item.verifiedStatus === "partial") return sum + 0.5;
				return sum;
			}, 0) / validClaims.length;
		earnedWeight += criterion.weight * claimScore;
	}

	let score = totalWeight > 0 ? earnedWeight / totalWeight : 0;
	if (conflationViolated) {
		score = Math.min(score, 0.4);
	}

	const passingThreshold = rubric.minPassingScore ?? 0.75;
	const passed =
		!conflationViolated &&
		!quoteCheck.anyDowngraded &&
		score >= passingThreshold &&
		quoteCheck.recommendedAttributionStatus === "demonstrated";

	const attributionStatus: AttributionStatus = conflationViolated
		? "failed"
		: quoteCheck.anyDowngraded
			? "bypassed"
			: passed
				? "demonstrated"
				: quoteCheck.recommendedAttributionStatus;

	return {
		score,
		passed,
		attributionStatus,
		anyClaimDowngraded: quoteCheck.anyDowngraded,
		conflationViolated,
	};
}

/**
 * Verifies that an offline-compiled `AnalyticRubric` passes all three
 * adversarial stress cases (`jargon_bluff`, `plain_language_mastery`,
 * `common_trap`) before entering the drill bank (§5.1).
 */
export function evaluateRubricStressTest(
	rubric: AnalyticRubric,
	cases: ReadonlyArray<AdversarialStressCase>,
): RubricStressTestResult {
	const validation = validateAnalyticRubric(rubric);
	const failures: string[] = [...validation.errors];
	const caseResults: RubricStressTestResult["caseResults"] = [];

	const requiredKinds: AdversarialPrototypeKind[] = [
		"jargon_bluff",
		"plain_language_mastery",
		"common_trap",
	];
	for (const required of requiredKinds) {
		if (!cases.some((c) => c.kind === required)) {
			failures.push(`Missing required adversarial stress case "${required}"`);
		}
	}

	for (const testCase of cases) {
		const expectedPass = testCase.kind === "plain_language_mastery";
		const scored = scoreAnalyticRubric(
			rubric,
			testCase.submission,
			testCase.auditPerClaim,
			testCase.triggeredConflations,
		);
		caseResults.push({
			kind: testCase.kind,
			expectedPass,
			actualPass: scored.passed,
			attributionStatus: scored.attributionStatus,
		});
		if (scored.passed !== expectedPass) {
			failures.push(
				`Adversarial case "${testCase.kind}" expected passed=${expectedPass}, got passed=${scored.passed}`,
			);
		}
	}

	return {
		passed: failures.length === 0,
		failures,
		caseResults,
	};
}
