/**
 * Q4 Parsons problem order & distractor-rejection evaluation
 * (Cognitive Harness 2.0, §5.2 & §7.1).
 *
 * Pure, browser-safe helpers to validate authored `parsonsItems` and grade a
 * learner's ordered submission (`submittedOrder`).
 */

import type { ErrorKind } from "../contracts/epistemic.ts";

export interface ParsonsItem {
	id: string;
	text: string;
	isDistractor?: boolean;
	orderIndex?: number;
}

export interface ParsonsValidationResult {
	valid: boolean;
	errors: string[];
	expectedOrder: string[];
	distractorIds: string[];
}

export interface ParsonsEvaluationResult {
	passed: boolean;
	distractorsRejected: boolean;
	exactOrderMatch: boolean;
	includedDistractors: string[];
	missingRequired: string[];
	duplicateIds: string[];
	outOfOrderIds: string[];
	orderAccuracy: number;
	recommendedErrorKind?: ErrorKind;
}

/**
 * Validates authored `parsonsItems` and extracts the canonical `expectedOrder`
 * and `distractorIds`.
 */
export function validateParsonsItems(items: ReadonlyArray<ParsonsItem>): ParsonsValidationResult {
	const errors: string[] = [];
	const seenIds = new Set<string>();
	const required: Array<{ id: string; orderIndex: number; pos: number }> = [];
	const distractorIds: string[] = [];

	items.forEach((item, index) => {
		if (!item.id || item.id.trim().length === 0) {
			errors.push(`parsonsItems[${index}].id must be non-empty`);
			return;
		}
		if (seenIds.has(item.id)) {
			errors.push(`Duplicate parsonsItems id "${item.id}"`);
		}
		seenIds.add(item.id);

		if (!item.text || item.text.trim().length === 0) {
			errors.push(`parsonsItems[${index}].text must be non-empty`);
		}

		if (item.isDistractor) {
			distractorIds.push(item.id);
		} else {
			required.push({
				id: item.id,
				orderIndex: typeof item.orderIndex === "number" && Number.isFinite(item.orderIndex) ? item.orderIndex : index,
				pos: index,
			});
		}
	});

	if (required.length < 2) {
		errors.push("Parsons problem requires at least 2 non-distractor steps");
	}

	required.sort((a, b) => (a.orderIndex !== b.orderIndex ? a.orderIndex - b.orderIndex : a.pos - b.pos));

	return {
		valid: errors.length === 0,
		errors,
		expectedOrder: required.map((r) => r.id),
		distractorIds,
	};
}

function longestIncreasingSubsequenceLength(nums: ReadonlyArray<number>): number {
	const tails: number[] = [];
	for (const x of nums) {
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (tails[mid]! < x) lo = mid + 1;
			else hi = mid;
		}
		tails[lo] = x;
	}
	return tails.length;
}

/**
 * Evaluates a learner's `submittedOrder` against canonical `expectedOrder` and
 * `distractorIds` (or directly against authored `ParsonsItem[]`).
 */
export function evaluateParsonsSubmission(
	spec:
		| ReadonlyArray<ParsonsItem>
		| { expectedOrder: ReadonlyArray<string>; distractorIds?: ReadonlyArray<string> },
	submittedOrder: ReadonlyArray<string>,
): ParsonsEvaluationResult {
	let expectedOrder: ReadonlyArray<string>;
	let distractorSet: Set<string>;

	if (Array.isArray(spec)) {
		const validated = validateParsonsItems(spec);
		expectedOrder = validated.expectedOrder;
		distractorSet = new Set(validated.distractorIds);
	} else {
		const obj = spec as { expectedOrder: ReadonlyArray<string>; distractorIds?: ReadonlyArray<string> };
		expectedOrder = obj.expectedOrder;
		distractorSet = new Set(obj.distractorIds ?? []);
	}

	const expectedIndex = new Map<string, number>();
	expectedOrder.forEach((id, idx) => expectedIndex.set(id, idx));

	const seen = new Set<string>();
	const duplicateIds: string[] = [];
	const includedDistractors: string[] = [];
	const validPositions: number[] = [];
	const validSequenceIds: string[] = [];

	for (const id of submittedOrder) {
		if (seen.has(id)) {
			if (!duplicateIds.includes(id)) duplicateIds.push(id);
			continue;
		}
		seen.add(id);

		if (distractorSet.has(id)) {
			includedDistractors.push(id);
			continue;
		}

		const pos = expectedIndex.get(id);
		if (pos !== undefined) {
			validPositions.push(pos);
			validSequenceIds.push(id);
		} else {
			// Unknown extra step treated as distractor/invalid inclusion.
			includedDistractors.push(id);
		}
	}

	const missingRequired = expectedOrder.filter((id) => !seen.has(id));
	const outOfOrderIds: string[] = [];
	for (let i = 0; i < validSequenceIds.length; i++) {
		const id = validSequenceIds[i]!;
		if (expectedOrder[i] !== id) {
			outOfOrderIds.push(id);
		}
	}

	const exactOrderMatch =
		validSequenceIds.length === expectedOrder.length &&
		outOfOrderIds.length === 0;

	const distractorsRejected = includedDistractors.length === 0;
	const passed =
		distractorsRejected &&
		missingRequired.length === 0 &&
		duplicateIds.length === 0 &&
		exactOrderMatch;

	const lisLen = longestIncreasingSubsequenceLength(validPositions);
	const rawAccuracy = expectedOrder.length > 0 ? lisLen / expectedOrder.length : 0;
	const penalty =
		(includedDistractors.length + duplicateIds.length) /
		Math.max(1, expectedOrder.length + includedDistractors.length);
	const orderAccuracy = Math.max(0, Math.min(1, rawAccuracy - penalty * 0.5));

	let recommendedErrorKind: ErrorKind | undefined;
	if (!passed) {
		if (includedDistractors.length > 0) {
			recommendedErrorKind = "discrimination_error";
		} else if (missingRequired.length > 0) {
			recommendedErrorKind = "structural";
		} else {
			recommendedErrorKind = "execution_slip";
		}
	}

	return {
		passed,
		distractorsRejected,
		exactOrderMatch,
		includedDistractors,
		missingRequired,
		duplicateIds,
		outOfOrderIds,
		orderAccuracy,
		...(recommendedErrorKind ? { recommendedErrorKind } : {}),
	};
}
