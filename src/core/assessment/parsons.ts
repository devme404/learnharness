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

export interface ParsonsValidationOptions {
	/** Legacy display/evaluation only: missing orderIndex falls back to array
	 *  position, duplicate indices sort by position, and the authored array
	 *  need not already be shuffled. New Q4 poses use the strict default. */
	legacy?: boolean;
}

export interface ParsonsValidationResult {
	valid: boolean;
	errors: string[];
	expectedOrder: string[];
	distractorIds: string[];
	/** Authored item ids (including distractors) in initial display order. */
	initialOrder: string[];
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

interface RequiredEntry {
	id: string;
	orderIndex: number;
	pos: number;
	explicit: boolean;
}

/**
 * Validates authored `parsonsItems` and extracts the canonical `expectedOrder`
 * and `distractorIds`.
 *
 * New Q4 problems must have unique non-empty ids and texts, at least two
 * non-distractor steps, an explicit unique non-negative integer `orderIndex`
 * on every required step, and the required steps supplied in shuffled order
 * (not their solution order).
 */
export function validateParsonsItems(
	items: ReadonlyArray<ParsonsItem>,
	options: ParsonsValidationOptions = {},
): ParsonsValidationResult {
	const legacy = options.legacy === true;
	const errors: string[] = [];
	const seenIds = new Set<string>();
	const required: RequiredEntry[] = [];
	const distractorIds: string[] = [];
	const initialOrder: string[] = [];
	const rawItems: ReadonlyArray<unknown> = Array.isArray(items) ? items : [];

	if (!Array.isArray(items)) {
		errors.push("parsonsItems must be an array");
	}

	rawItems.forEach((raw, index) => {
		const item = raw && typeof raw === "object" ? (raw as Partial<ParsonsItem>) : null;
		const id = typeof item?.id === "string" ? item.id : "";
		if (!id || id.trim().length === 0) {
			errors.push(`parsonsItems[${index}].id must be non-empty`);
			return;
		}
		if (seenIds.has(id)) {
			errors.push(`Duplicate parsonsItems id "${id}"`);
		}
		seenIds.add(id);
		initialOrder.push(id);

		const text = typeof item?.text === "string" ? item.text : "";
		if (text.trim().length === 0) {
			errors.push(`parsonsItems[${index}].text must be non-empty`);
		}

		if (item?.isDistractor === true) {
			distractorIds.push(id);
			return;
		}

		const explicitOrder =
			typeof item?.orderIndex === "number" && Number.isFinite(item.orderIndex)
				? item.orderIndex
				: undefined;
		const validExplicitOrder =
			explicitOrder !== undefined && Number.isInteger(explicitOrder) && explicitOrder >= 0;
		if (!legacy && !validExplicitOrder) {
			errors.push(
				`parsonsItems[${index}].orderIndex must be an explicit non-negative integer for required steps`,
			);
		}
		let resolvedOrderIndex: number;
		if (validExplicitOrder) resolvedOrderIndex = explicitOrder!;
		else if (legacy && explicitOrder === undefined) resolvedOrderIndex = index;
		else resolvedOrderIndex = explicitOrder ?? index;
		required.push({
			id,
			orderIndex: resolvedOrderIndex,
			pos: index,
			explicit: validExplicitOrder,
		});
	});

	if (required.length < 2) {
		errors.push("Parsons problem requires at least 2 non-distractor steps");
	}

	let orderError = !legacy && required.some((entry) => !entry.explicit);
	if (!legacy) {
		const usedOrderIndices = new Map<number, string>();
		for (const entry of required) {
			if (!entry.explicit) continue;
			const duplicateId = usedOrderIndices.get(entry.orderIndex);
			if (duplicateId !== undefined) {
				errors.push(`Duplicate parsonsItems orderIndex ${entry.orderIndex}`);
				orderError = true;
			} else {
				usedOrderIndices.set(entry.orderIndex, entry.id);
			}
		}
	}

	const sortedRequired = [...required].sort((a, b) =>
		a.orderIndex !== b.orderIndex ? a.orderIndex - b.orderIndex : a.pos - b.pos,
	);
	const expectedOrder = sortedRequired.map((entry) => entry.id);

	if (!legacy && !orderError && required.length >= 2) {
		const authoredRequired = required.map((entry) => entry.id);
		const alreadyInSolutionOrder =
			authoredRequired.length === expectedOrder.length &&
			authoredRequired.every((id, index) => id === expectedOrder[index]);
		if (alreadyInSolutionOrder) {
			errors.push(
				"parsonsItems required steps must be supplied in shuffled order, not their solution order",
			);
		}
	}

	return {
		valid: errors.length === 0,
		errors,
		expectedOrder,
		distractorIds,
		initialOrder,
	};
}

/**
 * Admission validation for a newly posed Q4 / Parsons problem. Returns
 * actionable errors for the agent (empty means admissible).
 */
export function parsonsAdmissionProblems(input: {
	questionKind?: unknown;
	parsonsItems?: unknown;
}): string[] {
	const isQ4 = input.questionKind === "Q4";
	const hasItems = input.parsonsItems !== undefined;
	if (!isQ4 && !hasItems) return [];
	if (!Array.isArray(input.parsonsItems) || input.parsonsItems.length === 0) {
		return [
			isQ4
				? "questionKind Q4 requires parsonsItems with at least 2 required steps"
				: "parsonsItems must be a non-empty array",
			"For Q4, populate parsonsItems with unique ids/texts, at least 2 non-distractor steps, an explicit unique non-negative integer orderIndex on every required step, and list the items in shuffled (not solution) order.",
		];
	}
	const validation = validateParsonsItems(input.parsonsItems as ReadonlyArray<ParsonsItem>);
	if (validation.valid) return [];
	return [
		`Q4 parsonsItems must have unique non-empty ids/texts, at least 2 non-distractor steps, an explicit unique non-negative integer orderIndex on every required step, and be listed in shuffled (not solution) order. Problems: ${validation.errors.join("; ")}`,
	];
}

/**
 * Formats the learner-visible/model-facing Parsons submission text. Grading
 * verdicts are deliberately never included here (exams and learner messages
 * must not leak correctness).
 */
export function formatParsonsSubmissionText(
	items: ReadonlyArray<ParsonsItem>,
	submittedOrder: ReadonlyArray<string>,
	excludedIds: ReadonlyArray<string>,
	thinking?: string,
): string {
	const textById = new Map<string, string>();
	for (const raw of Array.isArray(items) ? items : []) {
		if (!raw || typeof raw !== "object") continue;
		if (typeof raw.id !== "string" || typeof raw.text !== "string" || textById.has(raw.id)) continue;
		textById.set(raw.id, raw.text);
	}
	const lines = ["Parsons order submission:"];
	submittedOrder.forEach((id, idx) => {
		lines.push(`${idx + 1}. [${id}] ${textById.get(id) ?? id}`);
	});
	lines.push(
		excludedIds.length > 0
			? `Excluded distractors: ${excludedIds.join(", ")}`
			: "Excluded distractors: none",
	);
	const thought = typeof thinking === "string" ? thinking.trim() : "";
	if (thought) lines.push("", thought);
	return lines.join("\n");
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
		// Legacy-safe evaluation: old saved problems without explicit orderIndex
		// still grade by authored array order.
		const validated = validateParsonsItems(spec, { legacy: true });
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
