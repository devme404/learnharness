/**
 * Deterministic Graph CI gate (Cognitive Harness 2.0, §4).
 *
 * Rejects malformed graph proposals before ledger mutation:
 *  - chains with empty premises
 *  - self-loop chains or self-loop cross-scope edges
 *  - `merge_into` across distinct `bearer` carriers
 *  - `merge_into` between nodes with mutually exclusive `regime` or `corePolarity`
 *  - `confusable_with` / `homonym_conflict` edges missing `separatingFeature`
 */

import type {
	CrossScopeEdge,
	ScopedGraphNode,
	TombstoneEntry,
} from "../contracts/hypergraph.ts";

export type GraphCiViolationCode =
	| "empty_premises"
	| "self_loop"
	| "unknown_node"
	| "bearer_mismatch"
	| "regime_conflict"
	| "core_polarity_conflict"
	| "invalid_merge_targets"
	| "missing_separating_feature"
	| "course_scope_conflict";

export interface GraphCiViolation {
	code: GraphCiViolationCode;
	message: string;
	nodeIds?: string[];
}

export interface GraphCiValidationResult {
	valid: boolean;
	violations: GraphCiViolation[];
}

export interface ChainProposalInput {
	kind: "add_chain";
	id?: string;
	premises: string[];
	conclusion: string;
}

export interface CrossEdgeProposalInput {
	kind: "add_cross_edge";
	edge: Pick<CrossScopeEdge, "kind" | "fromNodeId" | "toNodeId" | "separatingFeature">;
}

export interface BatchGraphProposal {
	kind: "batch";
	chains?: Array<Pick<ChainProposalInput, "id" | "premises" | "conclusion">>;
	tombstones?: TombstoneEntry[];
	crossEdges?: Array<Pick<CrossScopeEdge, "kind" | "fromNodeId" | "toNodeId" | "separatingFeature">>;
}

export type GraphProposal =
	| ChainProposalInput
	| CrossEdgeProposalInput
	| TombstoneEntry
	| BatchGraphProposal;

export interface GraphCiContext {
	nodes: ReadonlyArray<ScopedGraphNode>;
}

export interface GraphCiOptions {
	/** When true, requires referenced node IDs in chains/cross-edges to exist in `graph.nodes`. */
	requireKnownNodes?: boolean;
}

const OPPOSITE_PREDICATE_PAIRS: ReadonlyArray<readonly [string, string]> = [
	["linear", "nonlinear"],
	["convex", "non_convex"],
	["bounded", "unbounded"],
	["continuous", "discontinuous"],
	["invertible", "singular"],
	["static", "dynamic"],
	["sync", "async"],
	["synchronous", "asynchronous"],
	["reversible", "irreversible"],
	["laminar", "turbulent"],
	["open", "closed"],
	["active", "cutoff"],
	["saturation", "cutoff"],
	["saturation", "triode"],
	["triode", "cutoff"],
	["positive", "negative"],
	["forward_bias", "reverse_bias"],
	["convergent", "divergent"],
	["stable", "unstable"],
	["ideal", "non_ideal"],
	["true", "false"],
	["valid", "invalid"],
];

function normalizeToken(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[\s-]+/g, "_");
}

function stripNegationPrefix(predicate: string): { negated: boolean; base: string } {
	if (predicate.startsWith("!")) {
		return { negated: true, base: predicate.slice(1).replace(/^_+/, "") };
	}
	if (predicate.startsWith("non_")) {
		return { negated: true, base: predicate.slice(4) };
	}
	if (predicate.startsWith("not_")) {
		return { negated: true, base: predicate.slice(4) };
	}
	return { negated: false, base: predicate };
}

function arePredicatesMutuallyExclusive(aRaw: string, bRaw: string): boolean {
	const a = normalizeToken(aRaw);
	const b = normalizeToken(bRaw);
	if (!a || !b || a === b) return false;

	const parsedA = stripNegationPrefix(a);
	const parsedB = stripNegationPrefix(b);
	if (parsedA.base === parsedB.base && parsedA.negated !== parsedB.negated) {
		return true;
	}

	for (const [left, right] of OPPOSITE_PREDICATE_PAIRS) {
		if ((a === left && b === right) || (a === right && b === left)) {
			return true;
		}
	}
	return false;
}

function areRegimesCompatible(regimeA: readonly string[], regimeB: readonly string[]): boolean {
	const normA = regimeA.map(normalizeToken).filter(Boolean);
	const normB = regimeB.map(normalizeToken).filter(Boolean);
	if (normA.length === 0 || normB.length === 0) return true;

	for (const a of normA) {
		for (const b of normB) {
			if (arePredicatesMutuallyExclusive(a, b)) return false;
		}
	}

	const setB = new Set(normB);
	const hasOverlap = normA.some((item) => setB.has(item));
	return hasOverlap;
}

function arePolaritiesCompatible(polA: string, polB: string): boolean {
	const a = normalizeToken(polA);
	const b = normalizeToken(polB);
	if (!a || !b) return true;
	return a === b;
}

function hasPendingUnknownBearer(node: ScopedGraphNode): boolean {
	return (
		node.enrichmentStatus === "pending_enrichment" &&
		normalizeToken(node.bearer.entity) === "unknown"
	);
}

function validateChain(
	chain: { premises: string[]; conclusion: string },
	nodeById: ReadonlyMap<string, ScopedGraphNode>,
	requireKnownNodes: boolean,
	violations: GraphCiViolation[],
): void {
	if (chain.premises.length === 0) {
		violations.push({
			code: "empty_premises",
			message: `Chain deriving "${chain.conclusion}" must declare at least one premise.`,
			nodeIds: [chain.conclusion],
		});
	}
	if (chain.premises.includes(chain.conclusion)) {
		violations.push({
			code: "self_loop",
			message: `Chain self-loop detected: "${chain.conclusion}" appears in its own premises.`,
			nodeIds: [chain.conclusion],
		});
	}
	if (requireKnownNodes) {
		for (const id of [chain.conclusion, ...chain.premises]) {
			if (!nodeById.has(id)) {
				violations.push({
					code: "unknown_node",
					message: `Unknown node "${id}" referenced in chain proposal.`,
					nodeIds: [id],
				});
			}
		}
	}
}

function validateCrossEdge(
	edge: Pick<CrossScopeEdge, "kind" | "fromNodeId" | "toNodeId" | "separatingFeature">,
	nodeById: ReadonlyMap<string, ScopedGraphNode>,
	requireKnownNodes: boolean,
	violations: GraphCiViolation[],
): void {
	if (edge.fromNodeId === edge.toNodeId) {
		violations.push({
			code: "self_loop",
			message: `Cross-scope edge "${edge.kind}" cannot connect "${edge.fromNodeId}" to itself.`,
			nodeIds: [edge.fromNodeId],
		});
	}
	if (
		(edge.kind === "confusable_with" || edge.kind === "homonym_conflict") &&
		(!edge.separatingFeature || edge.separatingFeature.trim().length === 0)
	) {
		violations.push({
			code: "missing_separating_feature",
			message: `Cross-scope edge "${edge.kind}" between "${edge.fromNodeId}" and "${edge.toNodeId}" requires separatingFeature.`,
			nodeIds: [edge.fromNodeId, edge.toNodeId],
		});
	}
	if (requireKnownNodes) {
		for (const id of [edge.fromNodeId, edge.toNodeId]) {
			if (!nodeById.has(id)) {
				violations.push({
					code: "unknown_node",
					message: `Unknown node "${id}" referenced in cross-scope edge proposal.`,
					nodeIds: [id],
				});
			}
		}
	}
}

function validateTombstone(
	entry: TombstoneEntry,
	nodeById: ReadonlyMap<string, ScopedGraphNode>,
	requireKnownNodes: boolean,
	violations: GraphCiViolation[],
): void {
	if (entry.kind === "merge_into") {
		if (entry.fromIds.length === 0 || !entry.toId) {
			violations.push({
				code: "invalid_merge_targets",
				message: "merge_into proposal requires non-empty fromIds and a toId.",
			});
			return;
		}
		const uniqueIds = [...new Set([...entry.fromIds, entry.toId])];
		if (requireKnownNodes) {
			for (const fromId of entry.fromIds) {
				if (!nodeById.has(fromId)) {
					violations.push({
						code: "unknown_node",
						message: `Unknown source node "${fromId}" in merge_into proposal.`,
						nodeIds: [fromId],
					});
				}
			}
		}

		const presentNodes = uniqueIds
			.map((id) => nodeById.get(id))
			.filter((n): n is ScopedGraphNode => n !== undefined);

		let bearerFlagged = false;
		let regimeFlagged = false;
		let polarityFlagged = false;
		let courseFlagged = false;

		for (let i = 0; i < presentNodes.length; i++) {
			for (let j = i + 1; j < presentNodes.length; j++) {
				const a = presentNodes[i]!;
				const b = presentNodes[j]!;

				if (
					!bearerFlagged &&
					!hasPendingUnknownBearer(a) &&
					!hasPendingUnknownBearer(b) &&
					(a.bearer.kind !== b.bearer.kind ||
						normalizeToken(a.bearer.entity) !== normalizeToken(b.bearer.entity))
				) {
					bearerFlagged = true;
					violations.push({
						code: "bearer_mismatch",
						message: `Cannot merge nodes across distinct bearers (${a.bearer.kind}:${a.bearer.entity} vs ${b.bearer.kind}:${b.bearer.entity}).`,
						nodeIds: [a.id, b.id],
					});
				}

				if (!regimeFlagged && !areRegimesCompatible(a.regime, b.regime)) {
					regimeFlagged = true;
					violations.push({
						code: "regime_conflict",
						message: `Cannot merge nodes with conflicting regimes (${a.id} vs ${b.id}).`,
						nodeIds: [a.id, b.id],
					});
				}

				if (
					!polarityFlagged &&
					!arePolaritiesCompatible(a.corePolarity, b.corePolarity)
				) {
					polarityFlagged = true;
					violations.push({
						code: "core_polarity_conflict",
						message: `Cannot merge nodes with incompatible corePolarity (${a.id} vs ${b.id}).`,
						nodeIds: [a.id, b.id],
					});
				}

				if (
					!courseFlagged &&
					a.courseIds.length > 0 &&
					b.courseIds.length > 0 &&
					!a.courseIds.some((id) => b.courseIds.includes(id))
				) {
					courseFlagged = true;
					violations.push({
						code: "course_scope_conflict",
						message: `Cannot merge nodes across disjoint course scopes (${a.courseIds.join(",")} vs ${b.courseIds.join(",")}).`,
						nodeIds: [a.id, b.id],
					});
				}
			}
		}
		return;
	}

	if (entry.kind === "split_into") {
		if (entry.coreId === entry.deltaId) {
			violations.push({
				code: "invalid_merge_targets",
				message: `split_into coreId and deltaId must be distinct ("${entry.coreId}").`,
				nodeIds: [entry.coreId],
			});
		}
		if (requireKnownNodes && !nodeById.has(entry.fromId)) {
			violations.push({
				code: "unknown_node",
				message: `Unknown node "${entry.fromId}" in split_into proposal.`,
				nodeIds: [entry.fromId],
			});
		}
		return;
	}

	if (entry.kind === "regime_narrowed" && requireKnownNodes && !nodeById.has(entry.nodeId)) {
		violations.push({
			code: "unknown_node",
			message: `Unknown node "${entry.nodeId}" in regime_narrowed proposal.`,
			nodeIds: [entry.nodeId],
		});
	}
}

/**
 * Validates a graph mutation proposal against deterministic Graph CI invariants.
 */
export function validateGraphProposal(
	graph: GraphCiContext,
	proposal: GraphProposal,
	options: GraphCiOptions = {},
): GraphCiValidationResult {
	const nodeById = new Map<string, ScopedGraphNode>();
	for (const node of graph.nodes) nodeById.set(node.id, node);

	const requireKnownNodes = options.requireKnownNodes ?? false;
	const violations: GraphCiViolation[] = [];

	switch (proposal.kind) {
		case "add_chain":
			validateChain(proposal, nodeById, requireKnownNodes, violations);
			break;
		case "add_cross_edge":
			validateCrossEdge(proposal.edge, nodeById, requireKnownNodes, violations);
			break;
		case "merge_into":
		case "split_into":
		case "regime_narrowed":
			validateTombstone(proposal, nodeById, requireKnownNodes, violations);
			break;
		case "batch":
			for (const chain of proposal.chains ?? []) {
				validateChain(chain, nodeById, requireKnownNodes, violations);
			}
			for (const edge of proposal.crossEdges ?? []) {
				validateCrossEdge(edge, nodeById, requireKnownNodes, violations);
			}
			for (const tombstone of proposal.tombstones ?? []) {
				validateTombstone(tombstone, nodeById, requireKnownNodes, violations);
			}
			break;
	}

	return {
		valid: violations.length === 0,
		violations,
	};
}
