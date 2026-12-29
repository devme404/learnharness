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
	inferBearerKind,
	normalizeKliType,
	projectHypergraphView,
	sanitizeAliases,
	validateGraphProposal,
	collectRetiredNodeIds,
	type EquivalenceClique,
	type GraphCiViolation,
} from "../../core/hypergraph/index.ts";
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
	suggestedKind: CrossScopeEdgeKind;
	fromNodeId: string;
	toNodeId: string;
	sharedTerms: string[];
	reason: string;
}

export interface WithinCourseDuplicateCandidate {
	courseId: string;
	nodeAId: string;
	nodeBId: string;
	reason: string;
	score: number;
}

export interface ConsolidationProposalInput {
	activeNodes: ScopedGraphNode[];
	resolvedChains: GraphChain[];
	cliques: EquivalenceClique[];
	existingCrossEdges: CrossScopeEdge[];
	crossCourseCandidates: CrossCourseDiscoveryCandidate[];
	withinCourseDuplicateCandidates?: WithinCourseDuplicateCandidate[];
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
	/** Optional pre-loaded embedding vectors keyed by nodeId for semantic ranking. */
	nodeVectors?: Readonly<Record<string, Float32Array>>;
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

const CROSS_COURSE_STOPWORDS: ReadonlySet<string> = new Set([
	"the", "and", "for", "with", "from", "that", "this", "are", "was", "were",
	"has", "have", "had", "not", "but", "all", "can", "may", "its", "into",
	"over", "under", "between", "when", "where", "which", "who", "how", "used",
	"given", "using", "based", "defined", "define", "definition", "test",
	"positive", "negative", "neutral", "rule", "value", "values", "function",
	"functions", "point", "points", "set", "sets", "number", "numbers", "system",
	"systems", "condition", "conditions", "property", "properties", "form", "forms",
	"type", "types", "case", "cases", "equal", "equals", "zero", "real", "general",
	"standard", "basic", "two", "one", "three", "only", "same", "other", "such",
	"each", "every", "both", "than", "then", "also", "must", "will", "does", "via",
	"law", "theorem", "formula", "method", "model", "space", "order", "total",
]);

function nodeTermSet(node: ScopedGraphNode): Set<string> {
	const raw = [
		node.canonicalKey.replace(/_/g, " "),
		node.name,
		...node.surfaceTerms.map((s) => s.term),
	].join(" ");
	return new Set(
		tokenizeMultilingual(raw).filter(
			(t) => t.length >= 3 && !CROSS_COURSE_STOPWORDS.has(t),
		),
	);
}

function cosineSimilarity(a: Float32Array | undefined, b: Float32Array | undefined): number | null {
	if (!a || !b || a.length === 0 || a.length !== b.length) return null;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		const av = a[i]!;
		const bv = b[i]!;
		dot += av * bv;
		normA += av * av;
		normB += bv * bv;
	}
	if (normA <= 0 || normB <= 0) return null;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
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

const SHARED_CORE_MATH_PHYSICS_TERMS: ReadonlyArray<string> = [
	"gradient",
	"divergence",
	"curl",
	"gauss",
	"flux",
	"laplace",
	"poisson",
	"harmonic",
	"wave equation",
	"fourier",
	"stokes",
	"solenoidal",
	"irrotational",
	"conservative",
	"potential",
	"helmholtz",
];

const DUPLICATE_STOPWORDS: ReadonlySet<string> = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"that",
	"this",
	"are",
	"was",
	"were",
	"has",
	"have",
	"had",
	"not",
	"but",
	"all",
	"can",
	"may",
	"its",
	"into",
	"over",
	"under",
	"between",
	"when",
	"where",
	"which",
	"who",
	"how",
	"used",
	"given",
]);

function normalizeMatchText(value: string): string {
	return value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
		.trim();
}

function nodeCoreTerminologySet(node: ScopedGraphNode): Set<string> {
	const raw = [
		node.canonicalKey.replace(/_/g, " "),
		node.name,
		node.statement,
		...node.surfaceTerms.map((s) => s.term),
	].join(" ");
	const normalized = ` ${normalizeMatchText(raw)} `;
	const matched = new Set<string>();
	for (const term of SHARED_CORE_MATH_PHYSICS_TERMS) {
		if (normalized.includes(` ${term} `)) {
			matched.add(term);
		}
	}
	return matched;
}

function duplicateTokenSet(node: ScopedGraphNode): Set<string> {
	const tokens = tokenizeMultilingual(`${node.name} ${node.canonicalKey.replace(/_/g, " ")}`);
	return new Set(tokens.filter((t) => t.length >= 3 && !DUPLICATE_STOPWORDS.has(t)));
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let intersection = 0;
	for (const item of a) {
		if (b.has(item)) intersection++;
	}
	if (intersection === 0) return 0;
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

/**
 * Discovers candidate within-course duplicate node pairs using exact normalized
 * `name`, exact `canonicalKey`, or token Jaccard >= 0.7. When one node is
 * `supporting` and the other is `concept`, `supporting` is ordered first as
 * `nodeAId` so merge proposals default to merging into the canonical concept.
 */
export function discoverWithinCourseDuplicateCandidates(
	activeNodes: ReadonlyArray<ScopedGraphNode>,
	nodeVectors?: Readonly<Record<string, Float32Array>>,
): WithinCourseDuplicateCandidate[] {
	const tokenSets = new Map<string, Set<string>>();
	const normNames = new Map<string, string>();
	const normKeys = new Map<string, string>();
	const nodesByCourse = new Map<string, ScopedGraphNode[]>();

	for (const node of activeNodes) {
		tokenSets.set(node.id, duplicateTokenSet(node));
		normNames.set(node.id, normalizeMatchText(node.name));
		normKeys.set(node.id, normalizeToken(node.canonicalKey));
		for (const courseId of new Set(node.courseIds)) {
			const bucket = nodesByCourse.get(courseId);
			if (bucket) bucket.push(node);
			else nodesByCourse.set(courseId, [node]);
		}
	}

	const bestByPair = new Map<string, WithinCourseDuplicateCandidate>();
	const courseIds = [...nodesByCourse.keys()].sort();

	for (const courseId of courseIds) {
		const nodes = nodesByCourse.get(courseId)!;
		const sorted = [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		for (let i = 0; i < sorted.length; i++) {
			for (let j = i + 1; j < sorted.length; j++) {
				const a = sorted[i]!;
				const b = sorted[j]!;
				const nameA = normNames.get(a.id)!;
				const nameB = normNames.get(b.id)!;
				const keyA = normKeys.get(a.id)!;
				const keyB = normKeys.get(b.id)!;

				let score = 0;
				let reason = "";
				if (nameA.length > 0 && nameA === nameB) {
					score = 1.0;
					reason = `Exact normalized name match ("${a.name}")`;
				} else if (keyA.length > 0 && keyA === keyB) {
					score = 0.95;
					reason = `Exact canonicalKey match ("${a.canonicalKey}")`;
				} else {
					const jaccard = jaccardSimilarity(tokenSets.get(a.id)!, tokenSets.get(b.id)!);
					const cos = cosineSimilarity(nodeVectors?.[a.id], nodeVectors?.[b.id]);
					if (cos !== null && cos >= 0.85) {
						score = Number(cos.toFixed(4));
						reason = `High embedding similarity (cosine=${score})`;
					} else if (jaccard >= 0.7) {
						score = Number(jaccard.toFixed(4));
						reason = `High title/key token overlap (Jaccard=${score})`;
					}
				}
				if (score <= 0) continue;

				const pairKey = a.id < b.id ? `${a.id}\u0000${b.id}` : `${b.id}\u0000${a.id}`;
				const existing = bestByPair.get(pairKey);
				if (existing && existing.score >= score) continue;

				let nodeAId = a.id;
				let nodeBId = b.id;
				if (a.nodeRole === "concept" && b.nodeRole === "supporting") {
					nodeAId = b.id;
					nodeBId = a.id;
				} else if (a.nodeRole === "supporting" && b.nodeRole === "concept") {
					nodeAId = a.id;
					nodeBId = b.id;
				}

				bestByPair.set(pairKey, {
					courseId,
					nodeAId,
					nodeBId,
					reason,
					score,
				});
			}
		}
	}

	return [...bestByPair.values()].sort(
		(a, b) =>
			b.score - a.score ||
			a.nodeAId.localeCompare(b.nodeAId) ||
			a.nodeBId.localeCompare(b.nodeBId),
	);
}

/**
 * Discovers candidate cross-course `homonym_conflict`, `confusable_with`,
 * `refines` (shared core math/physics terminology), and `isomorphic_to` pairs
 * among active hypergraph nodes.
 */
export function discoverCrossCourseCandidates(
	activeNodes: ReadonlyArray<ScopedGraphNode>,
	existingCrossEdges: ReadonlyArray<CrossScopeEdge>,
	nodeVectors?: Readonly<Record<string, Float32Array>>,
): CrossCourseDiscoveryCandidate[] {
	const existingPairs = new Set<string>();
	for (const edge of existingCrossEdges) {
		existingPairs.add(`${edge.kind}:${edge.fromNodeId}:${edge.toNodeId}`);
		existingPairs.add(`${edge.kind}:${edge.toNodeId}:${edge.fromNodeId}`);
	}

	const termSets = new Map<string, Set<string>>();
	const coreTermSets = new Map<string, Set<string>>();
	for (const node of activeNodes) {
		termSets.set(node.id, nodeTermSet(node));
		coreTermSets.set(node.id, nodeCoreTerminologySet(node));
	}

	const hasVectors = Boolean(nodeVectors && Object.keys(nodeVectors).length > 0);
	const MAX_CROSS_COURSE_CANDIDATES = 200;
	const MIN_VECTOR_SIMILARITY = 0.52;
	const scored: Array<{ score: number; candidate: CrossCourseDiscoveryCandidate }> = [];
	const sorted = [...activeNodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

	for (let i = 0; i < sorted.length; i++) {
		for (let j = i + 1; j < sorted.length; j++) {
			const a = sorted[i]!;
			const b = sorted[j]!;
			if (!hasDisjointOrCrossCourses(a, b)) continue;

			const cos = hasVectors ? cosineSimilarity(nodeVectors?.[a.id], nodeVectors?.[b.id]) : null;
			const termsA = termSets.get(a.id)!;
			const termsB = termSets.get(b.id)!;
			const sharedTerms = [...termsA].filter((t) => termsB.has(t));
			const coreA = coreTermSets.get(a.id)!;
			const coreB = coreTermSets.get(b.id)!;
			const sharedCoreTerms = [...coreA].filter((t) => coreB.has(t));
			const sameName = normalizeToken(a.name) === normalizeToken(b.name);
			const sameKey = normalizeToken(a.canonicalKey) === normalizeToken(b.canonicalKey);

			if (sameName || sameKey) {
				const kind = areDistinctBearers(a, b) ? "homonym_conflict" : "isomorphic_to";
				if (!existingPairs.has(`${kind}:${a.id}:${b.id}`)) {
					scored.push({
						score: 1.0 + (cos ?? 0.5),
						candidate: {
							suggestedKind: kind,
							fromNodeId: a.id,
							toNodeId: b.id,
							sharedTerms: sharedTerms.length > 0 ? sharedTerms : sharedCoreTerms,
							reason: `Exact ${sameName ? "name" : "canonicalKey"} match across courses`,
						},
					});
				}
				continue;
			}

			if (sharedCoreTerms.length > 0 && (cos === null || cos >= 0.42)) {
				if (!existingPairs.has(`refines:${a.id}:${b.id}`)) {
					const score = (cos ?? 0.45) + 0.15 * sharedCoreTerms.length;
					scored.push({
						score,
						candidate: {
							suggestedKind: "refines",
							fromNodeId: a.id,
							toNodeId: b.id,
							sharedTerms: sharedCoreTerms,
							reason: `Shared core mathematical/physical terminology across courses (${sharedCoreTerms.join(", ")})${cos !== null ? ` (cosine=${cos.toFixed(3)})` : ""}`,
						},
					});
				}
				continue;
			}

			if (cos !== null && cos >= MIN_VECTOR_SIMILARITY) {
				const kind = areDistinctBearers(a, b)
					? sharedTerms.length >= 2
						? "confusable_with"
						: "isomorphic_to"
					: "refines";
				if (!existingPairs.has(`${kind}:${a.id}:${b.id}`)) {
					scored.push({
						score: cos,
						candidate: {
							suggestedKind: kind,
							fromNodeId: a.id,
							toNodeId: b.id,
							sharedTerms,
							reason: `Semantic similarity across courses (cosine=${cos.toFixed(3)})`,
						},
					});
				}
				continue;
			}

			if (!hasVectors && areDistinctBearers(a, b) && sharedTerms.length >= 2) {
				if (!existingPairs.has(`confusable_with:${a.id}:${b.id}`)) {
					scored.push({
						score: 0.1 * sharedTerms.length,
						candidate: {
							suggestedKind: "confusable_with",
							fromNodeId: a.id,
							toNodeId: b.id,
							sharedTerms,
							reason: `Cross-course confusable_with across distinct bearers (${a.bearer.entity} vs ${b.bearer.entity})`,
						},
					});
				}
			}
		}
	}

	scored.sort(
		(a, b) =>
			b.score - a.score ||
			a.candidate.fromNodeId.localeCompare(b.candidate.fromNodeId) ||
			a.candidate.toNodeId.localeCompare(b.candidate.toNodeId),
	);
	return scored.slice(0, MAX_CROSS_COURSE_CANDIDATES).map((entry) => entry.candidate);
}

const VALID_CROSS_EDGE_KINDS: ReadonlySet<CrossScopeEdgeKind> = new Set([
	"refines",
	"isomorphic_to",
	"confusable_with",
	"homonym_conflict",
]);

function stripJsonCodeFences(raw: string): string {
	const trimmed = raw.trim();
	const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	return match && match[1] !== undefined ? match[1].trim() : trimmed;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Builds the bounded LLM prompt for nightly graph consolidation (cross-course
 * top 30, within-course duplicates top 20, pending enrichment top 20).
 */
export function buildConsolidationPrompt(input: ConsolidationProposalInput): {
	systemPrompt: string;
	prompt: string;
} {
	const nodeById = new Map(input.activeNodes.map((n) => [n.id, n]));
	const summarizeNode = (id: string) => {
		const n = nodeById.get(id);
		if (!n) return { id };
		return {
			id: n.id,
			canonicalKey: n.canonicalKey,
			name: n.name,
			statement: n.statement.slice(0, 260),
			courseIds: n.courseIds,
			nodeRole: n.nodeRole,
			bearer: n.bearer,
			kliType: n.kliType,
			regime: n.regime,
			corePolarity: n.corePolarity,
		};
	};

	const crossCourseTop = input.crossCourseCandidates.slice(0, 30).map((c) => ({
		suggestedKind: c.suggestedKind,
		sharedTerms: c.sharedTerms,
		reason: c.reason,
		from: summarizeNode(c.fromNodeId),
		to: summarizeNode(c.toNodeId),
	}));

	const duplicatesTop = (input.withinCourseDuplicateCandidates ?? [])
		.slice(0, 20)
		.map((d) => ({
			courseId: d.courseId,
			score: d.score,
			reason: d.reason,
			from: summarizeNode(d.nodeAId),
			to: summarizeNode(d.nodeBId),
		}));

	const pendingTop = input.pendingEnrichmentNodes.slice(0, 20).map((n) => ({
		id: n.id,
		canonicalKey: n.canonicalKey,
		name: n.name,
		statement: n.statement.slice(0, 260),
		courseIds: n.courseIds,
		bearer: n.bearer,
		kliType: n.kliType,
		regime: n.regime,
		corePolarity: n.corePolarity,
	}));

	const systemPrompt = [
		"You are the nightly knowledge-graph consolidation reviewer. Return strict JSON only — no markdown commentary outside JSON.",
		'Output shape: {"crossEdges":[],"tombstones":[],"enrichedNodes":[]}.',
		'Allowed crossEdges[].kind values: "refines", "isomorphic_to", "confusable_with", "homonym_conflict".',
		'For "confusable_with" and "homonym_conflict", a non-empty English "separatingFeature" string is REQUIRED.',
		'Allowed bearer.kind values: "abstract_formal", "physical_device", "software_system", "social_economic_entity", "biological_system", "other".',
		'Allowed kliType values: "fact", "procedure", "principle", "strategy".',
		'Tombstones merge ONLY genuine duplicate restatements of the same proposition (kind: "merge_into", fromIds: [...], toId: "...", reason: "...").',
		"Never merge distinct definitions with derived theorems, or nodes with different bearers, regimes, or polarities.",
		"For pending enrichment nodes, return enrichedNodes with corrected bearer (never default known math/physics/device concepts to other), canonicalKey, kliType, and concise corePolarity token.",
		"If a section has no high-confidence proposals, return an empty array for that section.",
	].join("\n");

	const prompt = [
		"Cross-course relation candidates (top 30):",
		JSON.stringify(crossCourseTop, null, 2),
		"",
		"Within-course duplicate candidates (top 20; merge from -> to when truly identical):",
		JSON.stringify(duplicatesTop, null, 2),
		"",
		"Pending enrichment nodes (top 20):",
		JSON.stringify(pendingTop, null, 2),
		"",
		"Return strict JSON matching:",
		'{"crossEdges":[{"kind":"refines","fromNodeId":"n_a","toNodeId":"n_b","separatingFeature":"optional unless confusable_with or homonym_conflict"}],"tombstones":[{"kind":"merge_into","fromIds":["n_dup"],"toId":"n_canon","reason":"Duplicate restatement"}],"enrichedNodes":[{"id":"n_x","canonicalKey":"snake_case","name":"Title","statement":"Statement","courseIds":["course"],"nodeRole":"concept","bearer":{"kind":"abstract_formal","entity":"vector_field"},"regime":[],"corePolarity":"positive","kliType":"principle","repTags":[],"surfaceTerms":[],"aliases":[],"provenance":[],"createdAt":"2026-01-01T00:00:00.000Z"}]}',
	].join("\n");

	return { systemPrompt, prompt };
}

/**
 * Safely parses and normalizes raw LLM JSON output for nightly consolidation.
 * Never throws: returns `{}` on invalid JSON or unexpected root types.
 */
export function parseConsolidationProposalOutput(
	rawText: string,
): ConsolidationProposalBatch {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripJsonCodeFences(rawText));
	} catch {
		return {};
	}
	if (!isPlainObject(parsed)) return {};

	const crossEdges: ProposedCrossScopeEdge[] = [];
	if (Array.isArray(parsed.crossEdges)) {
		for (const item of parsed.crossEdges) {
			if (!isPlainObject(item)) continue;
			const kind = item.kind;
			const fromNodeId = typeof item.fromNodeId === "string" ? item.fromNodeId.trim() : "";
			const toNodeId = typeof item.toNodeId === "string" ? item.toNodeId.trim() : "";
			if (
				typeof kind !== "string" ||
				!VALID_CROSS_EDGE_KINDS.has(kind as CrossScopeEdgeKind) ||
				!fromNodeId ||
				!toNodeId ||
				fromNodeId === toNodeId
			) {
				continue;
			}
			const separatingFeature =
				typeof item.separatingFeature === "string" ? item.separatingFeature.trim() : undefined;
			if (
				(kind === "confusable_with" || kind === "homonym_conflict") &&
				(!separatingFeature || separatingFeature.length === 0)
			) {
				continue;
			}
			const edge: ProposedCrossScopeEdge = {
				kind: kind as CrossScopeEdgeKind,
				fromNodeId,
				toNodeId,
				...(separatingFeature ? { separatingFeature } : {}),
			};
			if (Array.isArray(item.mappingSpec)) {
				const spec = item.mappingSpec
					.filter(
						(m): m is { fromRole: string; toRole: string } =>
							isPlainObject(m) &&
							typeof m.fromRole === "string" &&
							typeof m.toRole === "string",
					)
					.map((m) => ({ fromRole: m.fromRole, toRole: m.toRole }));
				if (spec.length > 0) edge.mappingSpec = spec;
			}
			crossEdges.push(edge);
		}
	}

	const tombstones: ProposedTombstoneInput[] = [];
	if (Array.isArray(parsed.tombstones)) {
		for (const item of parsed.tombstones) {
			if (!isPlainObject(item)) continue;
			if (item.kind === "merge_into") {
				const fromIds = Array.isArray(item.fromIds)
					? [...new Set(item.fromIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
					: [];
				const toId = typeof item.toId === "string" ? item.toId.trim() : "";
				const reason = typeof item.reason === "string" ? item.reason.trim() : "";
				if (fromIds.length === 0 || !toId || !reason) continue;
				tombstones.push({ kind: "merge_into", fromIds, toId, reason });
			} else if (item.kind === "split_into") {
				const fromId = typeof item.fromId === "string" ? item.fromId.trim() : "";
				const coreId = typeof item.coreId === "string" ? item.coreId.trim() : "";
				const deltaId = typeof item.deltaId === "string" ? item.deltaId.trim() : "";
				const reason = typeof item.reason === "string" ? item.reason.trim() : "";
				if (!fromId || !coreId || !deltaId || !reason) continue;
				tombstones.push({ kind: "split_into", fromId, coreId, deltaId, reason });
			} else if (item.kind === "regime_narrowed") {
				const nodeId = typeof item.nodeId === "string" ? item.nodeId.trim() : "";
				const addedRegimes = Array.isArray(item.addedRegimes)
					? item.addedRegimes.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim())
					: [];
				if (!nodeId || addedRegimes.length === 0) continue;
				tombstones.push({ kind: "regime_narrowed", nodeId, addedRegimes });
			}
		}
	}

	const enrichedNodes: ScopedGraphNode[] = [];
	if (Array.isArray(parsed.enrichedNodes)) {
		for (const item of parsed.enrichedNodes) {
			if (!isPlainObject(item)) continue;
			const id = typeof item.id === "string" ? item.id.trim() : "";
			const name = typeof item.name === "string" ? item.name.trim() : "";
			const statement = typeof item.statement === "string" ? item.statement.trim() : "";
			if (!id || !name || !statement) continue;
			const rawBearer = isPlainObject(item.bearer) ? item.bearer : {};
			const entity =
				typeof rawBearer.entity === "string" && rawBearer.entity.trim().length > 0
					? rawBearer.entity.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "unknown"
					: "unknown";
			const rawRole = item.nodeRole;
			const nodeRole: ScopedGraphNode["nodeRole"] =
				rawRole === "concept" || rawRole === "language_semantic_rule" || rawRole === "supporting"
					? rawRole
					: "concept";
			enrichedNodes.push({
				id,
				canonicalKey:
					typeof item.canonicalKey === "string" && item.canonicalKey.trim().length > 0
						? item.canonicalKey.trim()
						: name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""),
				name,
				statement,
				courseIds: Array.isArray(item.courseIds)
					? item.courseIds.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
					: [],
				nodeRole,
				bearer: { kind: inferBearerKind(entity, rawBearer.kind), entity },
				regime: Array.isArray(item.regime)
					? item.regime.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
					: [],
				corePolarity:
					typeof item.corePolarity === "string" && item.corePolarity.trim().length > 0
						? item.corePolarity.trim()
						: "positive",
				kliType: normalizeKliType(item.kliType),
				repTags: Array.isArray(item.repTags)
					? item.repTags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
					: [],
				surfaceTerms: Array.isArray(item.surfaceTerms)
					? item.surfaceTerms
							.filter(
								(s): s is { term: string; lang: string; courseId?: string } =>
									isPlainObject(s) && typeof s.term === "string" && typeof s.lang === "string",
							)
							.map((s) => ({
								term: s.term,
								lang: s.lang,
								...(typeof s.courseId === "string" ? { courseId: s.courseId } : {}),
							}))
					: [],
				aliases: sanitizeAliases(
					Array.isArray(item.aliases)
						? item.aliases.filter((a): a is string => typeof a === "string")
						: [],
				),
				provenance: Array.isArray(item.provenance)
					? item.provenance
							.filter(
								(p): p is { chatId: string; messageId?: unknown } =>
									isPlainObject(p) && typeof p.chatId === "string",
							)
							.map((p) => ({
								chatId: p.chatId,
								messageId: typeof p.messageId === "string" ? p.messageId : "",
							}))
					: [],
				createdAt:
					typeof item.createdAt === "string" && item.createdAt.trim().length > 0
						? item.createdAt.trim()
						: new Date().toISOString(),
				enrichmentStatus: entity !== "unknown" ? "complete" : "pending_enrichment",
			});
		}
	}

	const batch: ConsolidationProposalBatch = {};
	if (crossEdges.length > 0) batch.crossEdges = crossEdges;
	if (tombstones.length > 0) batch.tombstones = tombstones;
	if (enrichedNodes.length > 0) batch.enrichedNodes = enrichedNodes;
	return batch;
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
	let loadedNodeVectors: Readonly<Record<string, Float32Array>> | undefined = deps.nodeVectors;
	if (discoverCandidates && !loadedNodeVectors && typeof deps.derivedIndex.getNodeVectors === "function") {
		try {
			loadedNodeVectors = await deps.derivedIndex.getNodeVectors();
		} catch {
			loadedNodeVectors = undefined;
		}
	}
	const crossCourseCandidates = discoverCandidates
		? discoverCrossCourseCandidates(
				projected.activeNodes,
				projected.resolvedCrossEdges,
				loadedNodeVectors,
			)
		: [];
	const withinCourseDuplicateCandidates = discoverCandidates
		? discoverWithinCourseDuplicateCandidates(projected.activeNodes, loadedNodeVectors)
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
				withinCourseDuplicateCandidates,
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

	if (typeof deps.derivedIndex.upsertNodeStateDelta === "function") {
		const courseIds = new Set<string>();
		for (const ev of allEvents) {
			if (typeof ev.courseId === "string" && ev.courseId.trim().length > 0) {
				courseIds.add(ev.courseId.trim());
			}
		}
		for (const courseId of [...courseIds].sort()) {
			const courseStates = replayEpistemicState(
				allEvents,
				finalTombstones,
				finalCrossEdges,
				nowMs,
				{ courseId },
			);
			if (courseStates.size > 0) {
				await deps.derivedIndex.upsertNodeStateDelta(
					[...courseStates.values()],
					courseId,
				);
			}
		}
	}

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
