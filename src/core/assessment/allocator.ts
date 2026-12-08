/**
 * Two-stage KLI x Tier x TAP question-type allocator (Cognitive Harness 2.0, §5.2).
 *
 * Stage 1: Hard gating & error-driven direct routing:
 *  - Forbids Q6/Q7/Q8/Q10 when `tier === 0` or `grounding === "unseen"`.
 *  - Restricts `language_semantic_rule` nodes to Q2/Q4/Q6.
 *  - Applies error-driven direct routing for recent errors (`discrimination_error`,
 *    `regime_bypassed`, `execution_slip`, `cue_miss`, `structural`).
 *
 * Stage 2: Soft scoring across eligible Q1..Q10 using KLI knowledge type,
 * Tier 0..3, representation coverage gaps (soft weighting in Phase 1-2),
 * TAP `assessmentProfile.formats`, and learner energy level.
 */

import type { DerivedNodeState, ErrorKind } from "../contracts/epistemic.ts";
import type { KliType, ScopedGraphNode } from "../contracts/hypergraph.ts";

export type QuestionTypeId =
	| "Q1"
	| "Q2"
	| "Q3"
	| "Q4"
	| "Q5"
	| "Q6"
	| "Q7"
	| "Q8"
	| "Q9"
	| "Q10";

export interface QuestionTypeSpec {
	id: QuestionTypeId;
	name: string;
	minTier: 0 | 1 | 2 | 3;
	cognitiveLoad: "low" | "medium" | "high";
}

export const QUESTION_TYPE_CATALOG: Readonly<Record<QuestionTypeId, QuestionTypeSpec>> = {
	Q1: { id: "Q1", name: "weak_cue_recall", minTier: 0, cognitiveLoad: "low" },
	Q2: { id: "Q2", name: "twin_contrast_discrimination", minTier: 0, cognitiveLoad: "low" },
	Q3: { id: "Q3", name: "diagram_and_annotation", minTier: 0, cognitiveLoad: "medium" },
	Q4: { id: "Q4", name: "parsons_ordering", minTier: 0, cognitiveLoad: "low" },
	Q5: { id: "Q5", name: "explain_why_wrong", minTier: 0, cognitiveLoad: "medium" },
	Q6: { id: "Q6", name: "timed_cross_rep_drill", minTier: 1, cognitiveLoad: "low" },
	Q7: { id: "Q7", name: "budgeted_diagnosis", minTier: 1, cognitiveLoad: "high" },
	Q8: { id: "Q8", name: "constrained_synthesis", minTier: 1, cognitiveLoad: "high" },
	Q9: { id: "Q9", name: "premise_perturbation_predict", minTier: 0, cognitiveLoad: "medium" },
	Q10: { id: "Q10", name: "structured_short_argument", minTier: 1, cognitiveLoad: "high" },
};

const ALL_QUESTION_TYPES: readonly QuestionTypeId[] = [
	"Q1",
	"Q2",
	"Q3",
	"Q4",
	"Q5",
	"Q6",
	"Q7",
	"Q8",
	"Q9",
	"Q10",
];

const PRE_UNDERSTANDING_GATED: ReadonlySet<QuestionTypeId> = new Set([
	"Q6",
	"Q7",
	"Q8",
	"Q10",
]);

const SEMANTIC_RULE_ALLOWED: ReadonlySet<QuestionTypeId> = new Set([
	"Q2",
	"Q4",
	"Q6",
]);

export interface QuestionAllocationInput {
	node: Pick<ScopedGraphNode, "id" | "nodeRole" | "kliType" | "repTags">;
	state: Pick<
		DerivedNodeState,
		"grounding" | "tier" | "regimeVerified" | "repCoverage" | "fluencyEma" | "activeMisconceptions"
	>;
	/** Most recent error kind observed on this node (triggers Stage 1 direct routing). */
	lastErrorKind?: ErrorKind;
	/** Target course assessment formats for Transfer-Appropriate Processing (TAP). */
	assessmentFormats?: ReadonlyArray<string>;
	/** Learner energy level in [0, 1] or categorical tag. Defaults to "normal" (0.7). */
	energyLevel?: "low" | "normal" | "high" | number;
	/** Optional context hints for soft weighting. */
	hasConfusablePeers?: boolean;
	hasDiagram?: boolean;
	hasCompiledDrills?: boolean;
}

export interface QuestionAllocationCandidate {
	type: QuestionTypeId;
	score: number;
	reasons: string[];
}

export interface QuestionAllocationResult {
	selected: QuestionTypeId;
	ranked: QuestionAllocationCandidate[];
	gatedOut: Array<{ type: QuestionTypeId; reason: string }>;
	stage1RoutedByError: boolean;
	stage1Reason?: string;
}

const KLI_AFFINITY: Record<KliType, Partial<Record<QuestionTypeId, number>>> = {
	fact: { Q1: 2.2, Q2: 1.8, Q6: 1.7, Q3: 1.1 },
	procedure: { Q4: 2.3, Q6: 2.0, Q7: 1.8, Q9: 1.3, Q3: 1.2 },
	principle: { Q9: 2.2, Q5: 2.0, Q2: 1.8, Q8: 1.7, Q3: 1.3 },
	strategy: { Q7: 2.3, Q8: 2.2, Q10: 1.9, Q5: 1.7, Q9: 1.5 },
};

const TIER_AFFINITY: Record<0 | 1 | 2 | 3, Partial<Record<QuestionTypeId, number>>> = {
	0: { Q1: 1.8, Q2: 1.6, Q9: 1.5, Q3: 1.3, Q4: 1.2, Q5: 1.0 },
	1: { Q2: 1.7, Q4: 1.6, Q5: 1.6, Q9: 1.5, Q1: 1.2, Q6: 1.0 },
	2: { Q5: 1.8, Q6: 1.7, Q7: 1.7, Q9: 1.6, Q8: 1.5, Q2: 1.4, Q10: 1.3 },
	3: { Q8: 2.0, Q7: 1.9, Q10: 1.9, Q5: 1.5, Q6: 1.4 },
};

function normalizeEnergy(energy: QuestionAllocationInput["energyLevel"]): number {
	if (typeof energy === "number" && Number.isFinite(energy)) {
		return Math.min(1, Math.max(0, energy));
	}
	if (energy === "low") return 0.25;
	if (energy === "high") return 1.0;
	return 0.7;
}

function tapFormatBoost(type: QuestionTypeId, formats: ReadonlyArray<string>): number {
	if (formats.length === 0) return 0;
	let boost = 0;
	for (const raw of formats) {
		const f = raw.toLowerCase();
		if (
			(f.includes("essay") || f.includes("argument") || f.includes("case") || f.includes("proof")) &&
			(type === "Q10" || type === "Q5" || type === "Q8")
		) {
			boost += 1.1;
		}
		if (
			(f.includes("debug") || f.includes("lab") || f.includes("code") || f.includes("trace")) &&
			(type === "Q7" || type === "Q4" || type === "Q9")
		) {
			boost += 1.1;
		}
		if (
			(f.includes("diagram") || f.includes("circuit") || f.includes("graph") || f.includes("visual")) &&
			(type === "Q3" || type === "Q9")
		) {
			boost += 1.1;
		}
		if (
			(f.includes("timed") || f.includes("exam") || f.includes("closed_book") || f.includes("calculation")) &&
			(type === "Q6" || type === "Q1" || type === "Q2")
		) {
			boost += 1.0;
		}
	}
	return Math.min(1.8, boost);
}

function errorRoutingPriorities(errorKind: ErrorKind | undefined): QuestionTypeId[] {
	switch (errorKind) {
		case "discrimination_error":
			return ["Q2", "Q5"];
		case "regime_bypassed":
			return ["Q5", "Q9", "Q8"];
		case "execution_slip":
			return ["Q4", "Q6"];
		case "cue_miss":
			return ["Q1", "Q6"];
		case "structural":
			return ["Q5", "Q9", "Q4"];
		case "careless":
			return ["Q6", "Q4"];
		default:
			return [];
	}
}

/**
 * Allocates the optimal question primitive (`Q1`–`Q10`) using two-stage
 * gating + KLI × Tier × TAP soft scoring.
 */
export function allocateQuestionType(input: QuestionAllocationInput): QuestionAllocationResult {
	const { node, state } = input;
	const isPreUnderstanding = state.tier === 0 || state.grounding === "unseen";
	const isSemanticRule = node.nodeRole === "language_semantic_rule";

	const eligible: QuestionTypeId[] = [];
	const gatedOut: Array<{ type: QuestionTypeId; reason: string }> = [];

	for (const type of ALL_QUESTION_TYPES) {
		if (isPreUnderstanding && PRE_UNDERSTANDING_GATED.has(type)) {
			gatedOut.push({ type, reason: "pre_understanding_gate" });
			continue;
		}
		if (isSemanticRule && !SEMANTIC_RULE_ALLOWED.has(type)) {
			gatedOut.push({ type, reason: "semantic_rule_gate" });
			continue;
		}
		eligible.push(type);
	}

	const eligibleSet = new Set(eligible);
	const errorRoute = errorRoutingPriorities(input.lastErrorKind).filter((t) => eligibleSet.has(t));
	const energy = normalizeEnergy(input.energyLevel);
	const formats = input.assessmentFormats ?? [];

	const missingRepTags = node.repTags.filter((tag) => {
		if (state.repCoverage[tag]) return false;
		return !Object.entries(state.repCoverage).some(
			([k, covered]) => covered && k.toLowerCase().includes(tag.toLowerCase()),
		);
	});
	const repGapRatio = node.repTags.length > 0 ? missingRepTags.length / node.repTags.length : 0;

	const candidates: QuestionAllocationCandidate[] = eligible.map((type) => {
		let score = 1.0;
		const reasons: string[] = [];

		const kliBoost = KLI_AFFINITY[node.kliType]?.[type] ?? 0;
		if (kliBoost > 0) {
			score += kliBoost;
			reasons.push(`kli:${node.kliType}`);
		}

		const tierBoost = TIER_AFFINITY[state.tier]?.[type] ?? 0;
		if (tierBoost > 0) {
			score += tierBoost;
			reasons.push(`tier:${state.tier}`);
		}

		// Stage 1 error-driven routing receives decisive priority over Stage 2 soft ranking.
		const routeIndex = errorRoute.indexOf(type);
		if (routeIndex >= 0) {
			score += 20 - routeIndex * 4;
			reasons.push(`error_route:${input.lastErrorKind}`);
		}

		// Phase 1-2: repTags acts as soft weighting only (no hard matrix gate).
		if (repGapRatio > 0 && (type === "Q6" || type === "Q3" || type === "Q9")) {
			score += 0.9 * repGapRatio;
			reasons.push("rep_gap_soft_weight");
		}

		// Unverified regime nudges perturbation / counterexample checks.
		if (!state.regimeVerified && (type === "Q9" || type === "Q5")) {
			score += 0.9;
			reasons.push("unverified_regime");
		}

		// TAP alignment with course assessment formats.
		const tapBoost = tapFormatBoost(type, formats);
		if (tapBoost > 0) {
			score += tapBoost;
			reasons.push("tap_format_alignment");
		}

		if (input.hasConfusablePeers && type === "Q2") {
			score += 0.8;
			reasons.push("confusable_peers");
		}
		if (input.hasDiagram && type === "Q3") {
			score += 0.8;
			reasons.push("diagram_available");
		}
		if (input.hasCompiledDrills && type === "Q6") {
			score += 0.6;
			reasons.push("compiled_drill_available");
		}

		const spec = QUESTION_TYPE_CATALOG[type];
		if (energy < 0.45) {
			if (spec.cognitiveLoad === "high") score -= 1.5;
			else if (spec.cognitiveLoad === "low") score += 0.7;
		} else if (energy > 0.85 && spec.cognitiveLoad === "high") {
			score += 0.4;
		}

		return { type, score, reasons };
	});

	candidates.sort((a, b) => {
		const diff = b.score - a.score;
		if (Math.abs(diff) > 1e-9) return diff;
		return ALL_QUESTION_TYPES.indexOf(a.type) - ALL_QUESTION_TYPES.indexOf(b.type);
	});

	const selected = candidates[0]?.type ?? "Q1";
	const stage1RoutedByError = errorRoute.length > 0 && errorRoute[0] === selected;

	return {
		selected,
		ranked: candidates,
		gatedOut,
		stage1RoutedByError,
		...(stage1RoutedByError && input.lastErrorKind
			? { stage1Reason: `Routed directly to ${selected} for errorKind=${input.lastErrorKind}` }
			: {}),
	};
}
