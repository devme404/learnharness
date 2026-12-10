/**
 * Lazy L1 natural chapter materialization (Cognitive Harness 2.0, §3.3 & §7.1).
 *
 * Implements English-First Search-Before-Create:
 *  1. Queries `DerivedIndexPort.searchNodeCandidates()` before minting any nodes.
 *  2. Injects candidate hits into the extraction callback to produce canonical
 *     English `ScopedGraphNode` + `bearer` + `regime` + `GraphChain` + localized
 *     `surfaceTerms`.
 *  3. Gates all chains and cross-scope edges through `validateGraphProposal()`.
 *  4. Persists validated artifacts to `HypergraphStore`, marks the chapter
 *     `"materialized"` in `CurriculumStore`, and syncs `DerivedIndexPort`.
 *
 * Hexagonal rule: `src/agent/**` never imports `src/server` or `src/store`.
 */

import { randomBytes } from "node:crypto";
import type { NaturalChapter } from "../../core/contracts/curriculum.ts";
import type { GraphChain } from "../../core/contracts/graph.ts";
import type {
	BearerKind,
	CrossScopeEdge,
	CrossScopeEdgeKind,
	KliType,
	NodeBearer,
	NodeRole,
	ScopedGraphNode,
	SurfaceTerm,
} from "../../core/contracts/hypergraph.ts";
import {
	validateGraphProposal,
	type GraphCiViolation,
} from "../../core/hypergraph/graph-ci.ts";
import { resolveTombstoneChain } from "../../core/hypergraph/tombstones.ts";
import type {
	CurriculumStore,
	DerivedIndexPort,
	HypergraphStore,
	IndexedNodeRecord,
	NodeCandidateHit,
} from "../../core/ports.ts";

export interface ChapterCandidateContext {
	hit: NodeCandidateHit;
	node?: ScopedGraphNode;
}

export interface ChapterExtractionPromptInput {
	chapter: NaturalChapter;
	sourceText: string;
	existingCandidates: ChapterCandidateContext[];
	searchQueries: string[];
}

export interface ProposedScopedNodeInput {
	/** Optional local reference id used by proposed chains/crossEdges (e.g. "p1"). */
	localId?: string;
	/** Set to reuse an existing active node rather than creating a new one. */
	linkToNodeId?: string;
	canonicalKey: string;
	name: string;
	statement: string;
	courseIds?: string[];
	nodeRole?: NodeRole;
	bearer: NodeBearer;
	regime: string[];
	corePolarity: string;
	kliType?: KliType;
	repTags?: string[];
	surfaceTerms?: SurfaceTerm[];
	aliases?: string[];
}

export interface ProposedChainInput {
	id?: string;
	premises: string[];
	conclusion: string;
}

export interface ProposedCrossEdgeInput {
	id?: string;
	kind: CrossScopeEdgeKind;
	fromNodeId: string;
	toNodeId: string;
	separatingFeature?: string;
	mappingSpec?: Array<{ fromRole: string; toRole: string }>;
}

export interface ChapterExtractionProposal {
	nodes: ProposedScopedNodeInput[];
	chains?: ProposedChainInput[];
	crossEdges?: ProposedCrossEdgeInput[];
}

export type ChapterExtractFn = (
	input: ChapterExtractionPromptInput,
) => Promise<ChapterExtractionProposal> | ChapterExtractionProposal;

export interface ChapterMaterializeDeps {
	hypergraphStore: HypergraphStore;
	curriculumStore: CurriculumStore;
	derivedIndex: DerivedIndexPort;
	extractFn: ChapterExtractFn;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
	nowIso?: () => string;
	candidateLimit?: number;
	provenanceChatId?: string;
}

export interface ChapterMaterializeResult {
	materialized: boolean;
	chapterId: string;
	status: NaturalChapter["materializationStatus"];
	candidateHitCount: number;
	addedNodeIds: string[];
	linkedNodeIds: string[];
	addedChainIds: string[];
	addedCrossEdgeIds: string[];
	violations: GraphCiViolation[];
}

const VALID_BEARER_KINDS: ReadonlySet<BearerKind> = new Set([
	"abstract_formal",
	"physical_device",
	"software_system",
	"social_economic_entity",
	"biological_system",
	"other",
]);

function newId(prefix: "n" | "arg" | "ce"): string {
	return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function toSnakeCaseKey(raw: string, fallback: string): string {
	const cleaned = raw
		.normalize("NFKC")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return cleaned || fallback;
}

function normalizeBearer(bearer: NodeBearer | undefined): NodeBearer {
	const kind = bearer && VALID_BEARER_KINDS.has(bearer.kind) ? bearer.kind : "other";
	const entity = toSnakeCaseKey(bearer?.entity ?? "", "unknown");
	return { kind, entity };
}

function mergeSurfaceTerms(
	existing: ReadonlyArray<SurfaceTerm>,
	incoming: ReadonlyArray<SurfaceTerm>,
): SurfaceTerm[] {
	const map = new Map<string, SurfaceTerm>();
	for (const item of [...existing, ...incoming]) {
		const term = item.term.trim();
		if (!term) continue;
		const lang = item.lang.trim() || "en";
		const key = `${lang}\0${term}\0${item.courseId ?? ""}`;
		if (!map.has(key)) {
			map.set(key, {
				term,
				lang,
				...(item.courseId ? { courseId: item.courseId } : {}),
			});
		}
	}
	return [...map.values()];
}

function buildSearchQueries(chapter: NaturalChapter, sourceText: string): string[] {
	const queries: string[] = [];
	const push = (q: string | undefined) => {
		const trimmed = q?.trim();
		if (trimmed && !queries.includes(trimmed)) queries.push(trimmed);
	};
	push(chapter.title);
	push(chapter.groupTitle);
	push(chapter.sourceRange?.sectionPath);

	const normalizedText = sourceText.replace(/\s+/g, " ").trim();
	if (normalizedText.length > 0) {
		push(normalizedText.slice(0, 240));
		const sentences = sourceText
			.split(/[\n.!?。！？]+/)
			.map((s) => s.trim())
			.filter((s) => s.length >= 12);
		for (const sentence of sentences.slice(0, 4)) {
			push(sentence.slice(0, 160));
		}
	}
	return queries;
}

function toIndexedNode(node: ScopedGraphNode): IndexedNodeRecord {
	return {
		id: node.id,
		name: node.name,
		statement: node.statement,
		aliases: [...node.aliases, ...node.surfaceTerms.map((s) => s.term)],
		courseIds: [...node.courseIds],
		canonicalKey: node.canonicalKey,
		bearerEntity: node.bearer.entity,
		regime: [...node.regime],
		retired: false,
	};
}

/**
 * Materializes a natural chapter entering the L1 14-day window:
 * performs English-first Search-Before-Create via `derivedIndex.searchNodeCandidates()`,
 * runs `extractFn`, validates proposals via `validateGraphProposal()`, persists
 * validated nodes/chains/cross-edges, and marks the chapter `materialized`.
 */
export async function materializeNaturalChapter(
	deps: ChapterMaterializeDeps,
	chapter: NaturalChapter,
	sourceText: string,
): Promise<ChapterMaterializeResult> {
	const nowIso = deps.nowIso ?? (() => new Date().toISOString());
	const writeLock = deps.writeLock ?? (<T>(fn: () => Promise<T> | T) => Promise.resolve(fn()));
	const candidateLimit = Math.max(1, deps.candidateLimit ?? 12);
	const provenanceChatId =
		deps.provenanceChatId ?? chapter.sourceRange?.sourceId ?? `chapter:${chapter.chapterId}`;

	const existingNodesRaw = deps.hypergraphStore.readScopedNodes();
	const tombstones = deps.hypergraphStore.readTombstones();
	const activeNodeById = new Map<string, ScopedGraphNode>();
	const activeNodeByCanonicalKey = new Map<string, ScopedGraphNode>();

	for (const node of existingNodesRaw) {
		const resolvedId = resolveTombstoneChain(node.id, tombstones);
		if (resolvedId !== node.id) continue;
		const prev = activeNodeById.get(node.id);
		const merged: ScopedGraphNode = prev
			? {
					...prev,
					courseIds: [...new Set([...prev.courseIds, ...node.courseIds])],
					aliases: [...new Set([...prev.aliases, ...node.aliases])],
					surfaceTerms: mergeSurfaceTerms(prev.surfaceTerms, node.surfaceTerms),
					provenance: [...prev.provenance, ...node.provenance],
				}
			: node;
		activeNodeById.set(node.id, merged);
		activeNodeByCanonicalKey.set(merged.canonicalKey, merged);
	}

	// English-First Search-Before-Create across both course scope and global graph.
	const searchQueries = buildSearchQueries(chapter, sourceText);
	const hitById = new Map<string, NodeCandidateHit>();
	for (const query of searchQueries) {
		const scopedHits = await deps.derivedIndex.searchNodeCandidates({
			query,
			courseId: chapter.courseId,
			limit: candidateLimit,
		});
		const globalHits = await deps.derivedIndex.searchNodeCandidates({
			query,
			limit: candidateLimit,
		});
		for (const hit of [...scopedHits, ...globalHits]) {
			const resolvedId = resolveTombstoneChain(hit.id, tombstones);
			const existing = hitById.get(resolvedId);
			if (!existing || hit.score > existing.score) {
				hitById.set(resolvedId, { ...hit, id: resolvedId });
			}
		}
	}

	const existingCandidates: ChapterCandidateContext[] = [...hitById.values()]
		.sort((a, b) => b.score - a.score)
		.slice(0, candidateLimit)
		.map((hit) => ({
			hit,
			node: activeNodeById.get(hit.id),
		}));

	const proposal = await deps.extractFn({
		chapter,
		sourceText,
		existingCandidates,
		searchQueries,
	});

	const timestamp = nowIso();
	const localRefToNodeId = new Map<string, string>();
	const nodesToAppend: ScopedGraphNode[] = [];
	const newlyCreatedNodesById = new Map<string, ScopedGraphNode>();
	const addedNodeIds: string[] = [];
	const linkedNodeIds: string[] = [];
	const chapterNodeIds: string[] = [];

	for (const rawNode of proposal.nodes) {
		const canonicalKey = toSnakeCaseKey(
			rawNode.canonicalKey || rawNode.name,
			`node_${chapter.chapterId}`,
		);
		const normalizedBearer = normalizeBearer(rawNode.bearer);
		const surfaceTerms = mergeSurfaceTerms(
			(rawNode.surfaceTerms ?? []).map((st) => ({
				...st,
				courseId: st.courseId ?? chapter.courseId,
			})),
			[],
		);

		let matchedExisting: ScopedGraphNode | undefined;
		if (rawNode.linkToNodeId) {
			const resolvedLink = resolveTombstoneChain(rawNode.linkToNodeId, tombstones);
			matchedExisting = activeNodeById.get(resolvedLink);
		}
		if (!matchedExisting) {
			const byKey = activeNodeByCanonicalKey.get(canonicalKey);
			if (
				byKey &&
				(byKey.bearer.entity === "unknown" ||
					(byKey.bearer.kind === normalizedBearer.kind &&
						byKey.bearer.entity === normalizedBearer.entity))
			) {
				matchedExisting = byKey;
			}
		}

		let finalNodeId: string;
		if (matchedExisting) {
			finalNodeId = matchedExisting.id;
			if (!linkedNodeIds.includes(finalNodeId)) linkedNodeIds.push(finalNodeId);
			const needsCourseOrTermAppend =
				!matchedExisting.courseIds.includes(chapter.courseId) ||
				surfaceTerms.some(
					(st) =>
						!matchedExisting!.surfaceTerms.some(
							(ex) => ex.term === st.term && ex.lang === st.lang,
						),
				);
			if (needsCourseOrTermAppend) {
				const linkLine: ScopedGraphNode = {
					...matchedExisting,
					courseIds: [...new Set([...matchedExisting.courseIds, chapter.courseId])],
					surfaceTerms: mergeSurfaceTerms(matchedExisting.surfaceTerms, surfaceTerms),
					aliases: [...new Set([...matchedExisting.aliases, ...(rawNode.aliases ?? [])])],
					provenance: [
						...matchedExisting.provenance,
						{ chatId: provenanceChatId, messageId: chapter.chapterId },
					],
				};
				nodesToAppend.push(linkLine);
				activeNodeById.set(finalNodeId, linkLine);
			}
		} else {
			finalNodeId = newId("n");
			const createdNode: ScopedGraphNode = {
				id: finalNodeId,
				canonicalKey,
				name: rawNode.name.trim(),
				statement: rawNode.statement.trim(),
				courseIds: [...new Set([chapter.courseId, ...(rawNode.courseIds ?? [])])],
				nodeRole: rawNode.nodeRole ?? "concept",
				bearer: normalizedBearer,
				regime: [...new Set(rawNode.regime.map((r) => r.trim()).filter(Boolean))],
				corePolarity: rawNode.corePolarity.trim() || rawNode.statement.trim(),
				kliType: rawNode.kliType ?? "principle",
				repTags: [...(rawNode.repTags ?? [])],
				surfaceTerms,
				aliases: [...new Set(rawNode.aliases ?? [])],
				provenance: [{ chatId: provenanceChatId, messageId: chapter.chapterId }],
				createdAt: timestamp,
				enrichmentStatus:
					normalizedBearer.entity === "unknown" ? "pending_enrichment" : "complete",
			};
			nodesToAppend.push(createdNode);
			newlyCreatedNodesById.set(finalNodeId, createdNode);
			activeNodeById.set(finalNodeId, createdNode);
			activeNodeByCanonicalKey.set(canonicalKey, createdNode);
			addedNodeIds.push(finalNodeId);
		}

		if (rawNode.localId) localRefToNodeId.set(rawNode.localId, finalNodeId);
		localRefToNodeId.set(canonicalKey, finalNodeId);
		localRefToNodeId.set(finalNodeId, finalNodeId);
		if (!chapterNodeIds.includes(finalNodeId)) chapterNodeIds.push(finalNodeId);
	}

	const resolveNodeRef = (ref: string): string => {
		const mapped = localRefToNodeId.get(ref);
		if (mapped) return mapped;
		return resolveTombstoneChain(ref, tombstones);
	};

	const chainsToAppend: GraphChain[] = (proposal.chains ?? []).map((ch) => ({
		id: ch.id?.trim() || newId("arg"),
		premises: ch.premises.map(resolveNodeRef),
		conclusion: resolveNodeRef(ch.conclusion),
		provenance: [{ chatId: provenanceChatId, messageId: chapter.chapterId }],
		createdAt: timestamp,
	}));

	const crossEdgesToAppend: CrossScopeEdge[] = (proposal.crossEdges ?? []).map((edge) => ({
		id: edge.id?.trim() || newId("ce"),
		kind: edge.kind,
		fromNodeId: resolveNodeRef(edge.fromNodeId),
		toNodeId: resolveNodeRef(edge.toNodeId),
		...(edge.separatingFeature ? { separatingFeature: edge.separatingFeature } : {}),
		...(edge.mappingSpec ? { mappingSpec: edge.mappingSpec } : {}),
		createdAt: timestamp,
	}));

	const ciContextNodes = [...activeNodeById.values()];
	const ciResult = validateGraphProposal(
		{ nodes: ciContextNodes },
		{
			kind: "batch",
			chains: chainsToAppend.map((c) => ({
				id: c.id,
				premises: c.premises,
				conclusion: c.conclusion,
			})),
			crossEdges: crossEdgesToAppend.map((e) => ({
				kind: e.kind,
				fromNodeId: e.fromNodeId,
				toNodeId: e.toNodeId,
				separatingFeature: e.separatingFeature,
			})),
		},
		{ requireKnownNodes: true },
	);

	if (!ciResult.valid) {
		return {
			materialized: false,
			chapterId: chapter.chapterId,
			status: chapter.materializationStatus,
			candidateHitCount: existingCandidates.length,
			addedNodeIds: [],
			linkedNodeIds: [],
			addedChainIds: [],
			addedCrossEdgeIds: [],
			violations: ciResult.violations,
		};
	}

	await writeLock(() => {
		for (const node of nodesToAppend) {
			deps.hypergraphStore.appendScopedNode(node);
		}
		for (const chain of chainsToAppend) {
			deps.hypergraphStore.appendChain(chain);
		}
		for (const edge of crossEdgesToAppend) {
			deps.hypergraphStore.appendCrossEdge(edge);
		}

		const snapshot = deps.curriculumStore.readCourses();
		let found = false;
		const nextChapters = snapshot.chapters.map((ch) => {
			if (ch.chapterId !== chapter.chapterId) return ch;
			found = true;
			return {
				...ch,
				materializationStatus: "materialized" as const,
				nodeIds: [...new Set([...ch.nodeIds, ...chapterNodeIds])],
			};
		});
		if (!found) {
			nextChapters.push({
				...chapter,
				materializationStatus: "materialized",
				nodeIds: [...new Set([...chapter.nodeIds, ...chapterNodeIds])],
			});
		}
		deps.curriculumStore.writeCourses({
			...snapshot,
			chapters: nextChapters,
		});
	});

	const indexedNodes = [...newlyCreatedNodesById.values()].map(toIndexedNode);
	const passageId = `chapter:${chapter.chapterId}`;
	await deps.derivedIndex.syncIncremental({
		...(indexedNodes.length > 0 ? { nodes: indexedNodes } : {}),
		...(sourceText.trim().length > 0
			? {
					passages: [
						{
							id: passageId,
							courseId: chapter.courseId,
							sourceId: chapter.sourceRange?.sourceId,
							title: chapter.title,
							text: sourceText,
							nodeIds: chapterNodeIds,
							updatedAt: timestamp,
						},
					],
				}
			: {}),
	});

	return {
		materialized: true,
		chapterId: chapter.chapterId,
		status: "materialized",
		candidateHitCount: existingCandidates.length,
		addedNodeIds,
		linkedNodeIds,
		addedChainIds: chainsToAppend.map((c) => c.id),
		addedCrossEdgeIds: crossEdgesToAppend.map((e) => e.id),
		violations: [],
	};
}
