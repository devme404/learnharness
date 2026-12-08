/**
 * Hypergraph projection & v1 -> v2 lazy node upgrade (Cognitive Harness 2.0, §2.2 & §9).
 *
 * Pure, browser-safe helpers to lazily lift legacy v1 `GraphNode` records into
 * `ScopedGraphNode` and project tombstones + SCC cliques + cross-scope edges.
 */

import type { GraphChain, GraphNode } from "../contracts/graph.ts";
import type {
	CrossScopeEdge,
	KliType,
	NodeRole,
	ScopedGraphNode,
	SurfaceTerm,
	TombstoneEntry,
} from "../contracts/hypergraph.ts";
import { foldSccEquivalenceCliques, type FoldedHypergraph } from "./scc.ts";
import { collectRetiredNodeIds, resolveTombstoneChain } from "./tombstones.ts";

export interface UpgradeLegacyNodeDefaults {
	courseIds?: string[];
	nodeRole?: NodeRole;
	kliType?: KliType;
	repTags?: string[];
}

export interface ProjectedHypergraph {
	activeNodes: ScopedGraphNode[];
	nodeById: Map<string, ScopedGraphNode>;
	resolvedChains: GraphChain[];
	resolvedCrossEdges: CrossScopeEdge[];
	folded: FoldedHypergraph;
}

function toCanonicalKey(name: string, fallbackId: string): string {
	const normalized = name
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return normalized || fallbackId.toLowerCase();
}

function inferLang(term: string): string {
	if (/[\u4e00-\u9fff]/.test(term)) return "zh";
	if (/[\u3040-\u30ff]/.test(term)) return "ja";
	return "en";
}

function isScopedNode(node: GraphNode | ScopedGraphNode): node is ScopedGraphNode {
	const candidate = node as Partial<ScopedGraphNode>;
	return (
		typeof candidate.canonicalKey === "string" &&
		candidate.bearer !== undefined &&
		Array.isArray(candidate.regime)
	);
}

/**
 * Lazily upgrades a legacy v1 `GraphNode` into a `ScopedGraphNode` without IO.
 * Legacy nodes missing `bearer`/`regime` are flagged `pending_enrichment` for
 * background consolidation enrichment.
 */
export function upgradeLegacyGraphNode(
	node: GraphNode | ScopedGraphNode,
	defaults: UpgradeLegacyNodeDefaults = {},
): ScopedGraphNode {
	if (isScopedNode(node)) {
		const missingBearer =
			!node.bearer.entity || node.bearer.entity.trim().toLowerCase() === "unknown";
		return {
			...node,
			courseIds: [...node.courseIds],
			regime: [...node.regime],
			repTags: [...node.repTags],
			surfaceTerms: node.surfaceTerms.map((st) => ({ ...st })),
			aliases: [...node.aliases],
			provenance: node.provenance.map((p) => ({ ...p })),
			enrichmentStatus:
				node.enrichmentStatus ?? (missingBearer ? "pending_enrichment" : "complete"),
		};
	}

	const surfaceMap = new Map<string, SurfaceTerm>();
	for (const alias of node.aliases) {
		const trimmed = alias.trim();
		if (!trimmed || surfaceMap.has(trimmed)) continue;
		surfaceMap.set(trimmed, { term: trimmed, lang: inferLang(trimmed) });
	}

	return {
		id: node.id,
		canonicalKey: toCanonicalKey(node.name, node.id),
		name: node.name,
		statement: node.statement,
		courseIds: [...(defaults.courseIds ?? [])],
		nodeRole: defaults.nodeRole ?? "concept",
		bearer: {
			kind: "other",
			entity: "unknown",
		},
		regime: [],
		corePolarity: node.statement,
		kliType: defaults.kliType ?? "principle",
		repTags: [...(defaults.repTags ?? [])],
		surfaceTerms: [...surfaceMap.values()],
		aliases: [...node.aliases],
		provenance: node.provenance.map((p) => ({ ...p })),
		createdAt: node.createdAt,
		enrichmentStatus: "pending_enrichment",
	};
}

/**
 * Projects raw nodes, chains, cross-scope edges, and tombstones into an active
 * acyclic folded hypergraph view.
 */
export function projectHypergraphView(input: {
	nodes: ReadonlyArray<GraphNode | ScopedGraphNode>;
	chains: ReadonlyArray<GraphChain>;
	crossEdges?: ReadonlyArray<CrossScopeEdge>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
}): ProjectedHypergraph {
	const tombstones = input.tombstones ?? [];
	const retired = collectRetiredNodeIds(tombstones);
	const nodeById = new Map<string, ScopedGraphNode>();

	for (const rawNode of input.nodes) {
		if (retired.has(rawNode.id)) continue;
		nodeById.set(rawNode.id, upgradeLegacyGraphNode(rawNode));
	}

	// Apply regime_narrowed tombstones onto active nodes.
	for (const entry of tombstones) {
		if (entry.kind !== "regime_narrowed") continue;
		const resolvedId = resolveTombstoneChain(entry.nodeId, tombstones);
		const target = nodeById.get(resolvedId);
		if (!target) continue;
		for (const added of entry.addedRegimes) {
			if (!target.regime.includes(added)) {
				target.regime.push(added);
			}
		}
	}

	const resolvedChains: GraphChain[] = [];
	for (const chain of input.chains) {
		const conclusion = resolveTombstoneChain(chain.conclusion, tombstones);
		const premises = [
			...new Set(chain.premises.map((p) => resolveTombstoneChain(p, tombstones))),
		].filter((p) => p !== conclusion);
		if (premises.length === 0) continue;
		resolvedChains.push({
			...chain,
			premises,
			conclusion,
		});
	}

	const resolvedCrossEdges: CrossScopeEdge[] = [];
	for (const edge of input.crossEdges ?? []) {
		const fromNodeId = resolveTombstoneChain(edge.fromNodeId, tombstones);
		const toNodeId = resolveTombstoneChain(edge.toNodeId, tombstones);
		if (fromNodeId === toNodeId) continue;
		resolvedCrossEdges.push({
			...edge,
			fromNodeId,
			toNodeId,
		});
	}

	const activeNodes = [...nodeById.values()];
	const folded = foldSccEquivalenceCliques(activeNodes, resolvedChains);

	return {
		activeNodes,
		nodeById,
		resolvedChains,
		resolvedCrossEdges,
		folded,
	};
}
