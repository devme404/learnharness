/**
 * Nightly background consolidation & local `/data/llama.cpp` embedding batches
 * (Cognitive Harness 2.0, §3.2, §4, §7.1).
 *
 * Dual-gated consolidation:
 *  1. Runs Tarjan SCC equivalence-clique detection and cross-course semantic
 *     edge discovery (`isomorphic_to`, `confusable_with`, `homonym_conflict`).
 *  2. Gates every proposed cross-edge and tombstone through `validateGraphProposal()`
 *     (Graph CI).
 *  3. Re-checks `activeLockRegistry.isNodeLocked(id)` inside `writeLock` right
 *     before appending to `tombstones.jsonl` to prevent TOCTOU races with live
 *     practice/turn sessions.
 *  4. Rebuilds `DerivedIndexPort` via `rebuildAll()` from authoritative ledgers.
 *
 * Hexagonal rule: `src/agent/**` never imports `src/server` or `src/store`.
 */

import { createHash, randomBytes } from "node:crypto";
import type { GraphChain } from "../../core/contracts/graph.ts";
import type {
	CrossScopeEdge,
	CrossScopeEdgeKind,
	ScopedGraphNode,
	TombstoneEntry,
} from "../../core/contracts/hypergraph.ts";
import { replayEpistemicState } from "../../core/epistemic/replay.ts";
import {
	validateGraphProposal,
	type GraphCiViolation,
} from "../../core/hypergraph/graph-ci.ts";
import { projectHypergraphView } from "../../core/hypergraph/projection.ts";
import type { EquivalenceClique } from "../../core/hypergraph/scc.ts";
import { collectRetiredNodeIds } from "../../core/hypergraph/tombstones.ts";
import { tokenizeMultilingual } from "../../core/search/tokenize.ts";
import type {
	DerivedIndexPort,
	DerivedIndexStatus,
	EmbeddingClientPort,
	EpistemicStore,
	HypergraphStore,
	IndexedNodeRecord,
	IndexedPassageRecord,
	IndexWatermark,
	VectorUpsertEntry,
} from "../../core/ports.ts";

export interface NodeLockChecker {
	isNodeLocked(nodeId: string): boolean;
}

export interface CrossCourseDiscoveryCandidate {
	suggestedKind: Extract<
		CrossScopeEdgeKind,
		"isomorphic_to" | "confusable_with" | "homonym_conflict"
	>;
	fromNodeId: string;
	toNodeId: string;
	sharedTerms: string[];
	reason: string;
}

export interface ConsolidationProposalInput {
	activeNodes: ScopedGraphNode[];
	resolvedChains: GraphChain[];
	cliques: EquivalenceClique[];
	existingCrossEdges: CrossScopeEdge[];
	crossCourseCandidates: CrossCourseDiscoveryCandidate[];
	pendingEnrichmentNodes: ScopedGraphNode[];
}

export type ProposedCrossScopeEdge = Omit<CrossScopeEdge, "id" | "createdAt"> & {
	id?: string;
	createdAt?: string;
};

export type ProposedTombstoneInput =
	| (Omit<Extract<TombstoneEntry, { kind: "merge_into" }>, "id" | "createdAt"> & {
			id?: string;
			createdAt?: string;
	  })
	| (Omit<Extract<TombstoneEntry, { kind: "split_into" }>, "id" | "createdAt"> & {
			id?: string;
			createdAt?: string;
	  })
	| (Omit<Extract<TombstoneEntry, { kind: "regime_narrowed" }>, "id" | "createdAt"> & {
			id?: string;
			createdAt?: string;
	  });

export interface ConsolidationProposalBatch {
	newNodes?: ScopedGraphNode[];
	enrichedNodes?: ScopedGraphNode[];
	crossEdges?: ProposedCrossScopeEdge[];
	tombstones?: ProposedTombstoneInput[];
}

export type ConsolidationProposeFn = (
	input: ConsolidationProposalInput,
) => Promise<ConsolidationProposalBatch> | ConsolidationProposalBatch;

export interface NightConsolidationDeps {
	hypergraphStore: HypergraphStore;
	epistemicStore: EpistemicStore;
	derivedIndex: DerivedIndexPort;
	activeLockRegistry: NodeLockChecker;
	writeLock: <T>(fn: () => Promise<T> | T) => Promise<T>;
	proposeFn?: ConsolidationProposeFn;
	proposals?: ConsolidationProposalBatch;
	passages?: ReadonlyArray<IndexedPassageRecord>;
	vectors?: ReadonlyArray<VectorUpsertEntry>;
	watermarks?: ReadonlyArray<IndexWatermark>;
	nowIso?: () => string;
	nowMs?: number;
	/**
	 * When true and no `proposeFn` consumes cross-course candidates, skip the
	 * O(n²) candidate discovery. Full/default and proposal runs still enumerate.
	 */
	skipCandidateDiscovery?: boolean;
}

export interface RejectedConsolidationProposal {
	proposalType: "cross_edge" | "tombstone";
	id?: string;
	violations: GraphCiViolation[];
}

export interface SkippedLockedTombstone {
	tombstone: TombstoneEntry;
	lockedNodeIds: string[];
}

export interface NightConsolidationResult {
	sccCliqueCount: number;
	cliques: EquivalenceClique[];
	crossCourseCandidateCount: number;
	crossCourseCandidates: CrossCourseDiscoveryCandidate[];
	/** True when summary mode skipped the O(n²) discovery without a proposal consumer. */
	crossCourseCandidateDiscoverySkipped: boolean;
	appliedCrossEdges: CrossScopeEdge[];
	appliedTombstones: TombstoneEntry[];
	appliedEnrichedNodeIds: string[];
	rejectedProposals: RejectedConsolidationProposal[];
	skippedLockedTombstones: SkippedLockedTombstone[];
	indexStatus: DerivedIndexStatus;
}

function newId(prefix: "ce" | "tb"): string {
	return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function mergeNodesById(nodes: ReadonlyArray<ScopedGraphNode>): ScopedGraphNode[] {
	const byId = new Map<string, ScopedGraphNode>();
	for (const node of nodes) {
		const prev = byId.get(node.id);
		if (!prev) {
			byId.set(node.id, {
				...node,
				courseIds: [...node.courseIds],
				regime: [...node.regime],
				repTags: [...node.repTags],
				surfaceTerms: node.surfaceTerms.map((s) => ({ ...s })),
				aliases: [...node.aliases],
				provenance: node.provenance.map((p) => ({ ...p })),
			});
			continue;
		}
		const hasCompleteBearer =
			node.bearer.entity && node.bearer.entity.trim().toLowerCase() !== "unknown";
		const prevHasBearer =
			prev.bearer.entity && prev.bearer.entity.trim().toLowerCase() !== "unknown";
		byId.set(node.id, {
			...prev,
			canonicalKey: hasCompleteBearer ? node.canonicalKey : prev.canonicalKey,
			courseIds: [...new Set([...prev.courseIds, ...node.courseIds])],
			bearer: hasCompleteBearer ? node.bearer : prev.bearer,
			regime: [...new Set([...prev.regime, ...node.regime])],
			corePolarity: hasCompleteBearer ? node.corePolarity : prev.corePolarity,
			repTags: [...new Set([...prev.repTags, ...node.repTags])],
			surfaceTerms: [...prev.surfaceTerms, ...node.surfaceTerms],
			aliases: [...new Set([...prev.aliases, ...node.aliases])],
			provenance: [...prev.provenance, ...node.provenance],
			enrichmentStatus:
				node.enrichmentStatus === "complete" || prevHasBearer || hasCompleteBearer
					? "complete"
					: (node.enrichmentStatus ?? prev.enrichmentStatus),
		});
	}
	return [...byId.values()];
}

function hasDisjointOrCrossCourses(a: ScopedGraphNode, b: ScopedGraphNode): boolean {
	if (a.courseIds.length === 0 || b.courseIds.length === 0) return false;
	const setA = new Set(a.courseIds);
	const setB = new Set(b.courseIds);
	return a.courseIds.some((c) => !setB.has(c)) && b.courseIds.some((c) => !setA.has(c));
}

function nodeTermSet(node: ScopedGraphNode): Set<string> {
	const raw = [
		node.canonicalKey.replace(/_/g, " "),
		node.name,
		node.statement,
		...node.surfaceTerms.map((s) => s.term),
	].join(" ");
	return new Set(tokenizeMultilingual(raw).filter((t) => t.length >= 2));
}

function normalizeToken(value: string): string {
	return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function areDistinctBearers(a: ScopedGraphNode, b: ScopedGraphNode): boolean {
	const entA = normalizeToken(a.bearer.entity);
	const entB = normalizeToken(b.bearer.entity);
	if (entA === "unknown" || entB === "unknown") return false;
	return a.bearer.kind !== b.bearer.kind || entA !== entB;
}

/**
 * Discovers candidate cross-course `homonym_conflict`, `confusable_with`, and
 * `isomorphic_to` pairs among active hypergraph nodes.
 */
export function discoverCrossCourseCandidates(
	activeNodes: ReadonlyArray<ScopedGraphNode>,
	existingCrossEdges: ReadonlyArray<CrossScopeEdge>,
): CrossCourseDiscoveryCandidate[] {
	const existingPairs = new Set<string>();
	for (const edge of existingCrossEdges) {
		existingPairs.add(`${edge.kind}:${edge.fromNodeId}:${edge.toNodeId}`);
		existingPairs.add(`${edge.kind}:${edge.toNodeId}:${edge.fromNodeId}`);
	}

	const termSets = new Map<string, Set<string>>();
	for (const node of activeNodes) {
		termSets.set(node.id, nodeTermSet(node));
	}

	const candidates: CrossCourseDiscoveryCandidate[] = [];
	const sorted = [...activeNodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

	for (let i = 0; i < sorted.length; i++) {
		for (let j = i + 1; j < sorted.length; j++) {
			const a = sorted[i]!;
			const b = sorted[j]!;
			if (!hasDisjointOrCrossCourses(a, b)) continue;

			const termsA = termSets.get(a.id)!;
			const termsB = termSets.get(b.id)!;
			const sharedTerms = [...termsA].filter((t) => termsB.has(t));
			const sameName = normalizeToken(a.name) === normalizeToken(b.name);
			const sameKey = normalizeToken(a.canonicalKey) === normalizeToken(b.canonicalKey);

			if (areDistinctBearers(a, b) && (sameName || sameKey || sharedTerms.length >= 2)) {
				const kind = sameName || sameKey ? "homonym_conflict" : "confusable_with";
				if (!existingPairs.has(`${kind}:${a.id}:${b.id}`)) {
					candidates.push({
						suggestedKind: kind,
						fromNodeId: a.id,
						toNodeId: b.id,
						sharedTerms,
						reason: `Cross-course ${kind} across distinct bearers (${a.bearer.entity} vs ${b.bearer.entity})`,
					});
				}
				continue;
			}

			if (!areDistinctBearers(a, b) && sharedTerms.length >= 2) {
				if (!existingPairs.has(`confusable_with:${a.id}:${b.id}`)) {
					candidates.push({
						suggestedKind: "confusable_with",
						fromNodeId: a.id,
						toNodeId: b.id,
						sharedTerms,
						reason: "Cross-course terminology overlap with same or unspecified bearer",
					});
				}
				continue;
			}

			if (
				areDistinctBearers(a, b) &&
				a.kliType === b.kliType &&
				normalizeToken(a.corePolarity) === normalizeToken(b.corePolarity) &&
				normalizeToken(a.corePolarity).length > 0 &&
				!existingPairs.has(`isomorphic_to:${a.id}:${b.id}`)
			) {
				candidates.push({
					suggestedKind: "isomorphic_to",
					fromNodeId: a.id,
					toNodeId: b.id,
					sharedTerms,
					reason: `Shared structural polarity (${a.corePolarity}) across bearers (${a.bearer.entity}, ${b.bearer.entity})`,
				});
			}
		}
	}

	return candidates;
}

function tombstoneParticipatingNodeIds(entry: TombstoneEntry): string[] {
	switch (entry.kind) {
		case "merge_into":
			return [...new Set([...entry.fromIds, entry.toId])];
		case "split_into":
			return [...new Set([entry.fromId, entry.coreId, entry.deltaId])];
		case "regime_narrowed":
			return [entry.nodeId];
	}
}

function tombstoneSignature(entry: TombstoneEntry): string {
	switch (entry.kind) {
		case "merge_into":
			return `merge_into:${[...entry.fromIds].sort().join(",")}->${entry.toId}`;
		case "split_into":
			return `split_into:${entry.fromId}->${entry.coreId}+${entry.deltaId}`;
		case "regime_narrowed":
			return `regime_narrowed:${entry.nodeId}:${[...entry.addedRegimes].sort().join(",")}`;
	}
}

function toIndexedNodeRecord(node: ScopedGraphNode, retired: boolean): IndexedNodeRecord {
	return {
		id: node.id,
		name: node.name,
		statement: node.statement,
		aliases: [...node.aliases, ...node.surfaceTerms.map((st) => st.term)],
		courseIds: [...node.courseIds],
		canonicalKey: node.canonicalKey,
		bearerEntity: node.bearer.entity,
		regime: [...node.regime],
		retired,
	};
}

/**
 * Executes one nightly graph consolidation batch:
 * Tarjan SCC detection, cross-course edge discovery, Graph CI validation,
 * writeLock-guarded TOCTOU lock check before tombstone writes, and full
 * `DerivedIndexPort.rebuildAll()`.
 */
export async function runNightConsolidationBatch(
	deps: NightConsolidationDeps,
): Promise<NightConsolidationResult> {
	const nowIso = deps.nowIso ?? (() => new Date().toISOString());
	const nowMs = deps.nowMs ?? Date.now();
	const timestamp = nowIso();

	const initialNodes = mergeNodesById(deps.hypergraphStore.readScopedNodes());
	const initialChains = deps.hypergraphStore.readChains();
	const existingCrossEdges = deps.hypergraphStore.readCrossEdges();
	const existingTombstones = deps.hypergraphStore.readTombstones();

	const projected = projectHypergraphView({
		nodes: initialNodes,
		chains: initialChains,
		crossEdges: existingCrossEdges,
		tombstones: existingTombstones,
	});

	const discoverCandidates =
		!deps.skipCandidateDiscovery || Boolean(deps.proposeFn);
	const crossCourseCandidates = discoverCandidates
		? discoverCrossCourseCandidates(
				projected.activeNodes,
				projected.resolvedCrossEdges,
			)
		: [];
	const pendingEnrichmentNodes = projected.activeNodes.filter(
		(node) => node.enrichmentStatus === "pending_enrichment",
	);

	const batchFromFn = deps.proposeFn
		? await deps.proposeFn({
				activeNodes: projected.activeNodes,
				resolvedChains: projected.resolvedChains,
				cliques: projected.folded.cliques,
				existingCrossEdges: projected.resolvedCrossEdges,
				crossCourseCandidates,
				pendingEnrichmentNodes,
			})
		: undefined;

	const proposedNewNodes = [
		...(deps.proposals?.newNodes ?? []),
		...(batchFromFn?.newNodes ?? []),
	];
	const proposedEnrichedNodes = [
		...(deps.proposals?.enrichedNodes ?? []),
		...(batchFromFn?.enrichedNodes ?? []),
	];
	const rawProposedCrossEdges = [
		...(deps.proposals?.crossEdges ?? []),
		...(batchFromFn?.crossEdges ?? []),
	];
	const rawProposedTombstones = [
		...(deps.proposals?.tombstones ?? []),
		...(batchFromFn?.tombstones ?? []),
	];

	// Build CI node context with active + enriched + newly minted nodes.
	const ciNodeMap = new Map<string, ScopedGraphNode>();
	for (const node of projected.activeNodes) ciNodeMap.set(node.id, node);
	for (const node of proposedNewNodes) ciNodeMap.set(node.id, node);
	for (const node of proposedEnrichedNodes) ciNodeMap.set(node.id, node);
	const ciContext = { nodes: [...ciNodeMap.values()] };

	const rejectedProposals: RejectedConsolidationProposal[] = [];
	const ciValidCrossEdges: CrossScopeEdge[] = [];
	const existingCrossKeys = new Set(
		existingCrossEdges.map((e) => `${e.kind}:${e.fromNodeId}:${e.toNodeId}`),
	);

	for (const rawEdge of rawProposedCrossEdges) {
		const edge: CrossScopeEdge = {
			id: rawEdge.id?.trim() || newId("ce"),
			kind: rawEdge.kind,
			fromNodeId: rawEdge.fromNodeId,
			toNodeId: rawEdge.toNodeId,
			...(rawEdge.separatingFeature ? { separatingFeature: rawEdge.separatingFeature } : {}),
			...(rawEdge.mappingSpec ? { mappingSpec: rawEdge.mappingSpec } : {}),
			createdAt: rawEdge.createdAt ?? timestamp,
		};
		const ci = validateGraphProposal(
			ciContext,
			{ kind: "add_cross_edge", edge },
			{ requireKnownNodes: true },
		);
		if (!ci.valid) {
			rejectedProposals.push({
				proposalType: "cross_edge",
				id: edge.id,
				violations: ci.violations,
			});
			continue;
		}
		const key = `${edge.kind}:${edge.fromNodeId}:${edge.toNodeId}`;
		if (!existingCrossKeys.has(key)) {
			existingCrossKeys.add(key);
			ciValidCrossEdges.push(edge);
		}
	}

	const ciValidTombstones: TombstoneEntry[] = [];
	for (const rawTb of rawProposedTombstones) {
		const tb: TombstoneEntry = {
			...rawTb,
			id: rawTb.id?.trim() || newId("tb"),
			createdAt: rawTb.createdAt ?? timestamp,
		} as TombstoneEntry;
		const ci = validateGraphProposal(ciContext, tb, { requireKnownNodes: true });
		if (!ci.valid) {
			rejectedProposals.push({
				proposalType: "tombstone",
				id: tb.id,
				violations: ci.violations,
			});
			continue;
		}
		ciValidTombstones.push(tb);
	}

	const appliedCrossEdges: CrossScopeEdge[] = [];
	const appliedTombstones: TombstoneEntry[] = [];
	const appliedEnrichedNodeIds: string[] = [];
	const skippedLockedTombstones: SkippedLockedTombstone[] = [];

	await deps.writeLock(() => {
		const latestSignatures = new Set(
			deps.hypergraphStore.readTombstones().map(tombstoneSignature),
		);
		const newNodesById = new Map<string, ScopedGraphNode>();
		for (const node of proposedNewNodes) newNodesById.set(node.id, node);

		const splitSpawnedIds = new Set<string>();
		for (const tb of ciValidTombstones) {
			if (tb.kind === "split_into") {
				splitSpawnedIds.add(tb.coreId);
				splitSpawnedIds.add(tb.deltaId);
			}
		}

		// Non-split new nodes can be appended safely; split_into nodes only append if tombstone passes lock check.
		for (const node of proposedNewNodes) {
			if (!splitSpawnedIds.has(node.id)) {
				deps.hypergraphStore.appendScopedNode(node);
			}
		}

		for (const enriched of proposedEnrichedNodes) {
			if (deps.activeLockRegistry.isNodeLocked(enriched.id)) continue;
			deps.hypergraphStore.appendScopedNode({
				...enriched,
				enrichmentStatus: "complete",
			});
			appliedEnrichedNodeIds.push(enriched.id);
		}

		for (const edge of ciValidCrossEdges) {
			deps.hypergraphStore.appendCrossEdge(edge);
			appliedCrossEdges.push(edge);
		}

		// TOCTOU-protected tombstone writes: check activeLockRegistry INSIDE writeLock.
		for (const tb of ciValidTombstones) {
			const participants = tombstoneParticipatingNodeIds(tb);
			const lockedNodeIds = participants.filter((id) =>
				deps.activeLockRegistry.isNodeLocked(id),
			);
			if (lockedNodeIds.length > 0) {
				skippedLockedTombstones.push({ tombstone: tb, lockedNodeIds });
				continue;
			}
			const sig = tombstoneSignature(tb);
			if (latestSignatures.has(sig)) continue;
			latestSignatures.add(sig);

			if (tb.kind === "split_into") {
				const coreNode = newNodesById.get(tb.coreId);
				const deltaNode = newNodesById.get(tb.deltaId);
				if (coreNode) deps.hypergraphStore.appendScopedNode(coreNode);
				if (deltaNode) deps.hypergraphStore.appendScopedNode(deltaNode);
			}

			deps.hypergraphStore.appendTombstone(tb);
			appliedTombstones.push(tb);
		}
	});

	// Full rebuild of DerivedIndex from authoritative ledgers after consolidation.
	const finalNodes = mergeNodesById(deps.hypergraphStore.readScopedNodes());
	const finalChains = deps.hypergraphStore.readChains();
	const finalCrossEdges = deps.hypergraphStore.readCrossEdges();
	const finalTombstones = deps.hypergraphStore.readTombstones();
	const retiredSet = collectRetiredNodeIds(finalTombstones);

	const finalProjected = projectHypergraphView({
		nodes: finalNodes,
		chains: finalChains,
		crossEdges: finalCrossEdges,
		tombstones: finalTombstones,
	});
	const activeById = new Map(finalProjected.activeNodes.map((n) => [n.id, n]));

	const indexedNodes: IndexedNodeRecord[] = [];
	const seenIndexed = new Set<string>();
	for (const node of finalNodes) {
		if (seenIndexed.has(node.id)) continue;
		seenIndexed.add(node.id);
		const active = activeById.get(node.id);
		indexedNodes.push(
			toIndexedNodeRecord(active ?? node, retiredSet.has(node.id)),
		);
	}

	const allEvents = deps.epistemicStore.readEvents(true);
	const replayedStates = replayEpistemicState(
		allEvents,
		finalTombstones,
		finalCrossEdges,
		nowMs,
	);

	const indexStatus = await deps.derivedIndex.rebuildAll({
		nodes: indexedNodes,
		...(deps.passages ? { passages: deps.passages } : {}),
		nodeStates: [...replayedStates.values()],
		...(deps.watermarks ? { watermarks: deps.watermarks } : {}),
		...(deps.vectors ? { vectors: deps.vectors } : {}),
		retiredNodeIds: [...retiredSet],
	});

	return {
		sccCliqueCount: projected.folded.cliques.length,
		cliques: projected.folded.cliques,
		crossCourseCandidateCount: crossCourseCandidates.length,
		crossCourseCandidates,
		crossCourseCandidateDiscoverySkipped: !discoverCandidates,
		appliedCrossEdges,
		appliedTombstones,
		appliedEnrichedNodeIds,
		rejectedProposals,
		skippedLockedTombstones,
		indexStatus,
	};
}

export interface NightLlamaEmbedDeps {
	derivedIndex: DerivedIndexPort;
	embeddingClient: EmbeddingClientPort;
	model?: string;
	targetKind?: "node" | "passage";
	limit?: number;
	batchSize?: number;
	signal?: AbortSignal;
}

export interface NightLlamaEmbedResult {
	model: string;
	targetsFound: number;
	embeddedCount: number;
	upsertedCount: number;
	skippedReason?: "no_missing_targets" | "embedding_unavailable";
	disposed: boolean;
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Fetches missing vector targets (`node` and `passage`) from `DerivedIndexPort`,
 * computes embeddings via `EmbeddingClientPort` (`/data/llama.cpp`), writes them
 * back to `DerivedIndexPort`, and always calls `embeddingClient.dispose()` in
 * `finally` so the local llama.cpp server process is released immediately.
 */
export async function runNightLlamaEmbedBatch(
	deps: NightLlamaEmbedDeps,
): Promise<NightLlamaEmbedResult> {
	const model =
		deps.model ?? process.env.LH_LLAMA_EMBED_MODEL_ID ?? "llama-embed-local";
	let result: Omit<NightLlamaEmbedResult, "disposed"> | undefined;

	try {
		const targets = await deps.derivedIndex.getMissingVectorTargets(
			model,
			deps.targetKind,
			deps.limit,
		);
		if (targets.length === 0) {
			result = {
				model,
				targetsFound: 0,
				embeddedCount: 0,
				upsertedCount: 0,
				skippedReason: "no_missing_targets",
			};
		} else {
			const available = await deps.embeddingClient.isAvailable();
			if (!available) {
				result = {
					model,
					targetsFound: targets.length,
					embeddedCount: 0,
					upsertedCount: 0,
					skippedReason: "embedding_unavailable",
				};
			} else {
				const vectors = await deps.embeddingClient.embedTexts(
					targets.map((t) => t.text),
					{
						model,
						batchSize: deps.batchSize,
						signal: deps.signal,
					},
				);

				if (vectors.length !== targets.length) {
					throw new Error(
						`Embedding count mismatch: expected ${targets.length}, received ${vectors.length}`,
					);
				}

				const entries: VectorUpsertEntry[] = targets.map((target, idx) => ({
					targetKind: target.targetKind,
					id: target.id,
					vector: vectors[idx]!,
					model,
					textHash: sha256Text(target.text),
				}));

				const upsertedCount = await deps.derivedIndex.upsertVectors(entries);
				result = {
					model,
					targetsFound: targets.length,
					embeddedCount: vectors.length,
					upsertedCount,
				};
			}
		}
	} finally {
		await deps.embeddingClient.dispose();
	}

	return {
		...result,
		disposed: true,
	};
}
