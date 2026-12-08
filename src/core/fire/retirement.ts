/**
 * Automatic retirement & wake-up for `language_semantic_rule` nodes
 * (Cognitive Harness 2.0, §6.4).
 *
 * Semantic rules (e.g., Rust borrow exclusion, Verilog `=` vs `<=`, SQL clause
 * order) cap at Tier 2 and automatically transition to `shadow_retired` once
 * internalized, then wake back to `active` if `recurring error log` matches
 * their pattern again.
 */

import type {
	DerivedNodeState,
	RecurringErrorEntry,
	SchedulingPolicy,
} from "../contracts/epistemic.ts";
import type { ScopedGraphNode } from "../contracts/hypergraph.ts";

export interface SemanticRuleRetirementMetrics {
	/** Consecutive fast Q2/Q4/Q6 passes at Tier 2. */
	consecutiveFastPasses?: number;
	/** Error-free high-order FIRe reuses (defaults to `state.fsrs.implicitStreak`). */
	errorFreeFireReuses?: number;
}

export interface SemanticRuleRetirementDecision {
	schedulingPolicy: SchedulingPolicy;
	changed: boolean;
	reason:
		| "not_semantic_rule"
		| "woken_by_error_pattern"
		| "retired_by_fluency_and_stability"
		| "retired_by_fast_passes"
		| "retired_by_fire_reuse"
		| "stay_retired"
		| "stay_active";
	matchedErrorPatterns: string[];
}

function normalizeToken(value: string): string {
	return value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

function collectNodePatternTokens(
	node: Pick<ScopedGraphNode, "id" | "canonicalKey" | "name" | "aliases">,
): Set<string> {
	const tokens = new Set<string>();
	const candidates = [node.id, node.canonicalKey, node.name, ...node.aliases];
	for (const raw of candidates) {
		const norm = normalizeToken(raw);
		if (norm.length >= 2) tokens.add(norm);
	}
	return tokens;
}

function findMatchedErrorPatterns(
	node: Pick<ScopedGraphNode, "id" | "canonicalKey" | "name" | "aliases">,
	state: Pick<DerivedNodeState, "activeMisconceptions">,
	recentErrorPatterns: ReadonlyArray<string | Pick<RecurringErrorEntry, "nodeId" | "pattern">>,
): string[] {
	const nodeTokens = collectNodePatternTokens(node);
	for (const m of state.activeMisconceptions) {
		const norm = normalizeToken(m);
		if (norm.length >= 2) nodeTokens.add(norm);
	}

	const matched: string[] = [];
	for (const entry of recentErrorPatterns) {
		if (typeof entry === "string") {
			const norm = normalizeToken(entry);
			if (!norm) continue;
			if (
				nodeTokens.has(norm) ||
				[...nodeTokens].some((tok) => tok.length >= 4 && (norm.includes(tok) || tok.includes(norm)))
			) {
				matched.push(entry);
			}
			continue;
		}
		if (entry.nodeId && entry.nodeId === node.id) {
			matched.push(entry.pattern);
			continue;
		}
		const normPattern = normalizeToken(entry.pattern);
		if (!normPattern) continue;
		if (
			nodeTokens.has(normPattern) ||
			[...nodeTokens].some(
				(tok) => tok.length >= 4 && (normPattern.includes(tok) || tok.includes(normPattern)),
			)
		) {
			matched.push(entry.pattern);
		}
	}
	return [...new Set(matched)];
}

/**
 * Evaluates whether a `language_semantic_rule` node should auto-retire to
 * `shadow_retired` or wake back to `active` on recurring error hits.
 */
export function evaluateSemanticRuleRetirement(
	node: Pick<ScopedGraphNode, "id" | "canonicalKey" | "nodeRole" | "name" | "aliases">,
	state: Pick<
		DerivedNodeState,
		"nodeId" | "tier" | "fluencyEma" | "schedulingPolicy" | "fsrs" | "activeMisconceptions"
	>,
	recentErrorPatterns: ReadonlyArray<
		string | Pick<RecurringErrorEntry, "nodeId" | "pattern">
	> = [],
	metrics: SemanticRuleRetirementMetrics = {},
): SemanticRuleRetirementDecision {
	if (node.nodeRole !== "language_semantic_rule") {
		return {
			schedulingPolicy: state.schedulingPolicy,
			changed: false,
			reason: "not_semantic_rule",
			matchedErrorPatterns: [],
		};
	}

	const matchedErrorPatterns = findMatchedErrorPatterns(node, state, recentErrorPatterns);
	if (matchedErrorPatterns.length > 0) {
		return {
			schedulingPolicy: "active",
			changed: state.schedulingPolicy !== "active",
			reason: "woken_by_error_pattern",
			matchedErrorPatterns,
		};
	}

	if (state.schedulingPolicy === "shadow_retired") {
		return {
			schedulingPolicy: "shadow_retired",
			changed: false,
			reason: "stay_retired",
			matchedErrorPatterns: [],
		};
	}

	const fastPasses = metrics.consecutiveFastPasses ?? 0;
	const fireReuses = metrics.errorFreeFireReuses ?? state.fsrs.implicitStreak;

	if (state.tier >= 2 && state.fluencyEma >= 0.85 && state.fsrs.stability >= 45) {
		return {
			schedulingPolicy: "shadow_retired",
			changed: true,
			reason: "retired_by_fluency_and_stability",
			matchedErrorPatterns: [],
		};
	}

	if (state.tier >= 2 && state.fluencyEma >= 0.85 && fastPasses >= 3) {
		return {
			schedulingPolicy: "shadow_retired",
			changed: true,
			reason: "retired_by_fast_passes",
			matchedErrorPatterns: [],
		};
	}

	if (fireReuses >= 3 && state.activeMisconceptions.length === 0) {
		return {
			schedulingPolicy: "shadow_retired",
			changed: true,
			reason: "retired_by_fire_reuse",
			matchedErrorPatterns: [],
		};
	}

	return {
		schedulingPolicy: "active",
		changed: state.schedulingPolicy !== "active",
		reason: "stay_active",
		matchedErrorPatterns: [],
	};
}
