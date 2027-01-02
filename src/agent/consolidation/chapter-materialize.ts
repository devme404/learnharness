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
import type { MaterialExtractionSource } from "../../core/contracts/materials.ts";
import { afterOutlinePointExtraction } from "../../core/dtudy-outline-versions.ts";
import type { GraphChain } from "../../core/contracts/graph.ts";
import type {
  CrossScopeEdge,
  CrossScopeEdgeKind,
  KliType,
  NodeBearer,
  NodeRole,
  ScopedGraphNode,
  SurfaceTerm,
} from "../../core/contracts/hypergraph.ts";
import {
  inferBearerKind,
  normalizeKliType,
  resolveTombstoneChain,
  sanitizeAliases,
  validateGraphProposal,
  wouldIntroduceCycle,
  type GraphCiViolation,
} from "../../core/hypergraph/index.ts";
import {
  buildExternalCoverageEvents,
  isChapterLectureCovered,
} from "../../core/curriculum/external-coverage.ts";
import type {
  CurriculumStore,
  DerivedIndexPort,
  EpistemicStore,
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

export interface MaterialRevalidationResult {
  status: "ok" | "changed" | "unavailable";
  reason?: string;
  source?: MaterialExtractionSource;
  text?: string;
}

export type MaterialRevalidateFn = (
  ref: MaterialExtractionSource,
) => Promise<MaterialRevalidationResult> | MaterialRevalidationResult;

export interface ChapterMaterializeDeps {
  hypergraphStore: HypergraphStore;
  curriculumStore: CurriculumStore;
  derivedIndex: DerivedIndexPort;
  extractFn: ChapterExtractFn;
  /** Immutable verified source reference for material-backed extraction. */
  materialSource?: MaterialExtractionSource;
  /** Same controlled resolver as preview; called again inside the write lock. */
  revalidateMaterial?: MaterialRevalidateFn;
  /** Optional ledger for covering nodes of a chapter confirmed as lectured. */
  epistemicStore?: Pick<EpistemicStore, "readEvents" | "appendEvents">;
  writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
  nowIso?: () => string;
  candidateLimit?: number;
  provenanceChatId?: string;
  provenanceMessageId?: string;
}

export interface ChapterMaterializeResult {
  materialized: boolean;
  /** The outline/source changed while extraction ran; nothing was written. */
  stale?: true;
  staleReason?: string;
  staleCode?: "chapter_changed" | "material_changed" | "material_unavailable";
  chapterId: string;
  status: NaturalChapter["materializationStatus"];
  candidateHitCount: number;
  addedNodeIds: string[];
  linkedNodeIds: string[];
  addedChainIds: string[];
  addedCrossEdgeIds: string[];
  violations: GraphCiViolation[];
}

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
  const entity = toSnakeCaseKey(bearer?.entity ?? "", "unknown");
  return { kind: inferBearerKind(entity, bearer?.kind), entity };
}

function chainKey(premises: ReadonlyArray<string>, conclusion: string): string {
  const sortedUnique = [...new Set(premises)].sort();
  return `${sortedUnique.join("+")}=>${conclusion}`;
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

function buildSearchQueries(
  chapter: NaturalChapter,
  sourceText: string,
): string[] {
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
 * The extraction basis: what the model was shown. A write only lands if the
 * chapter still describes the same study unit and the source text is unchanged.
 */
function materializationBasis(
  chapter: NaturalChapter,
  sourceText: string,
  materialSource?: MaterialExtractionSource,
): string {
  return JSON.stringify({
    courseId: chapter.courseId,
    title: chapter.title,
    groupTitle: chapter.groupTitle ?? null,
    keyPoints: chapter.keyPoints ?? [],
    sourceRange: chapter.sourceRange ?? null,
    sourceText,
    materialSource: materialSource ?? null,
  });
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
  const writeLock =
    deps.writeLock ?? (<T>(fn: () => Promise<T> | T) => Promise.resolve(fn()));
  const candidateLimit = Math.max(1, deps.candidateLimit ?? 12);
  const provenanceChatId =
    deps.provenanceChatId ??
    chapter.sourceRange?.sourceId ??
    `chapter:${chapter.chapterId}`;
  const provenanceMessageId = deps.provenanceMessageId ?? chapter.chapterId;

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
          nodeRole:
            prev.nodeRole === "concept" || node.nodeRole === "concept"
              ? "concept"
              : prev.nodeRole,
          courseIds: [...new Set([...prev.courseIds, ...node.courseIds])],
          aliases: sanitizeAliases([...prev.aliases, ...node.aliases]),
          surfaceTerms: mergeSurfaceTerms(prev.surfaceTerms, node.surfaceTerms),
          provenance: [...prev.provenance, ...node.provenance],
        }
      : node;
    activeNodeById.set(node.id, merged);
  }
  const chapterExistingIds = new Set(
    (chapter.nodeIds ?? []).map((id) => resolveTombstoneChain(id, tombstones)),
  );
  const sameCourseNodeIds = new Set<string>();
  for (const node of activeNodeById.values()) {
    if (node.courseIds.includes(chapter.courseId) || chapterExistingIds.has(node.id)) {
      sameCourseNodeIds.add(node.id);
      activeNodeByCanonicalKey.set(node.canonicalKey, node);
    }
  }

  // English-First Search-Before-Create within THIS course scope only: never
  // mix global top-K candidates into the model's list.
  const searchQueries = buildSearchQueries(chapter, sourceText);
  const hitById = new Map<string, NodeCandidateHit>();
  for (const query of searchQueries) {
    const scopedHits = await deps.derivedIndex.searchNodeCandidates({
      query,
      courseId: chapter.courseId,
      limit: candidateLimit,
    });
    for (const hit of scopedHits) {
      const resolvedId = resolveTombstoneChain(hit.id, tombstones);
      if (!sameCourseNodeIds.has(resolvedId)) continue;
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
  const expectedBasis = materializationBasis(chapter, sourceText, deps.materialSource);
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
      const resolvedLink = resolveTombstoneChain(
        rawNode.linkToNodeId,
        tombstones,
      );
      if (sameCourseNodeIds.has(resolvedLink)) {
        matchedExisting = activeNodeById.get(resolvedLink);
      }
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
        matchedExisting.nodeRole === "supporting" ||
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
          nodeRole:
            matchedExisting.nodeRole === "supporting"
              ? "concept"
              : matchedExisting.nodeRole,
          bearer: {
            ...matchedExisting.bearer,
            kind: inferBearerKind(
              matchedExisting.bearer.entity,
              matchedExisting.bearer.kind === "other"
                ? normalizedBearer.kind
                : matchedExisting.bearer.kind,
            ),
          },
          kliType: normalizeKliType(
            matchedExisting.nodeRole === "supporting"
              ? (rawNode.kliType ?? matchedExisting.kliType)
              : matchedExisting.kliType,
          ),
          courseIds: [
            ...new Set([...matchedExisting.courseIds, chapter.courseId]),
          ],
          surfaceTerms: mergeSurfaceTerms(
            matchedExisting.surfaceTerms,
            surfaceTerms,
          ),
          aliases: sanitizeAliases([
            ...matchedExisting.aliases,
            ...(rawNode.aliases ?? []),
          ]),
          provenance: [
            ...matchedExisting.provenance,
            { chatId: provenanceChatId, messageId: provenanceMessageId },
          ],
        };
        nodesToAppend.push(linkLine);
        activeNodeById.set(finalNodeId, linkLine);
        activeNodeByCanonicalKey.set(matchedExisting.canonicalKey, linkLine);
      }
    } else {
      finalNodeId = newId("n");
      const createdNode: ScopedGraphNode = {
        id: finalNodeId,
        canonicalKey,
        name: rawNode.name.trim(),
        statement: rawNode.statement.trim(),
        courseIds: [
          ...new Set([chapter.courseId, ...(rawNode.courseIds ?? [])]),
        ],
        nodeRole: rawNode.nodeRole ?? "concept",
        bearer: normalizedBearer,
        regime: [
          ...new Set(rawNode.regime.map((r) => r.trim()).filter(Boolean)),
        ],
        corePolarity: rawNode.corePolarity.trim() || rawNode.statement.trim(),
        kliType: normalizeKliType(rawNode.kliType),
        repTags: [...(rawNode.repTags ?? [])],
        surfaceTerms,
        aliases: sanitizeAliases(rawNode.aliases ?? []),
        provenance: [
          { chatId: provenanceChatId, messageId: provenanceMessageId },
        ],
        createdAt: timestamp,
        enrichmentStatus:
          normalizedBearer.entity === "unknown"
            ? "pending_enrichment"
            : "complete",
      };
      nodesToAppend.push(createdNode);
      newlyCreatedNodesById.set(finalNodeId, createdNode);
      activeNodeById.set(finalNodeId, createdNode);
      activeNodeByCanonicalKey.set(canonicalKey, createdNode);
      sameCourseNodeIds.add(finalNodeId);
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

  const scopedEndpoint = (id: string): boolean =>
    sameCourseNodeIds.has(id) || chapterNodeIds.includes(id);

  // Seed duplicate & cycle checks from active existing chains (endpoints resolved via tombstones).
  const existingChains = deps.hypergraphStore
    .readChains()
    .map((ch) => ({
      premises: [
        ...new Set(ch.premises.map((p) => resolveTombstoneChain(p, tombstones))),
      ],
      conclusion: resolveTombstoneChain(ch.conclusion, tombstones),
    }))
    .filter(
      (ch) =>
        ch.premises.length > 0 && !ch.premises.includes(ch.conclusion),
    );
  const seenChainKeys = new Set<string>(
    existingChains.map((ch) => chainKey(ch.premises, ch.conclusion)),
  );
  const accumulatedChains: Array<{
    premises: string[];
    conclusion: string;
  }> = [...existingChains];

  const chainsToAppend: GraphChain[] = [];
  for (const ch of proposal.chains ?? []) {
    const premises = [...new Set(ch.premises.map(resolveNodeRef))];
    const conclusion = resolveNodeRef(ch.conclusion);
    if (
      premises.length === 0 ||
      !premises.every(scopedEndpoint) ||
      !scopedEndpoint(conclusion)
    ) {
      continue;
    }
    const isSelfLoop = premises.includes(conclusion);
    const key = chainKey(premises, conclusion);
    if (!isSelfLoop) {
      if (seenChainKeys.has(key)) continue;
      if (wouldIntroduceCycle(accumulatedChains, { premises, conclusion })) {
        continue;
      }
    }
    const chain: GraphChain = {
      id: ch.id?.trim() || newId("arg"),
      premises,
      conclusion,
      provenance: [{ chatId: provenanceChatId, messageId: provenanceMessageId }],
      createdAt: timestamp,
    };
    if (!isSelfLoop) {
      seenChainKeys.add(key);
      accumulatedChains.push({ premises, conclusion });
    }
    chainsToAppend.push(chain);
  }

  const crossEdgesToAppend: CrossScopeEdge[] = (proposal.crossEdges ?? [])
    .map((edge) => ({
      id: edge.id?.trim() || newId("ce"),
      kind: edge.kind,
      fromNodeId: resolveNodeRef(edge.fromNodeId),
      toNodeId: resolveNodeRef(edge.toNodeId),
      ...(edge.separatingFeature
        ? { separatingFeature: edge.separatingFeature }
        : {}),
      ...(edge.mappingSpec ? { mappingSpec: edge.mappingSpec } : {}),
      createdAt: timestamp,
    }))
    .filter(
      (edge) =>
        scopedEndpoint(edge.fromNodeId) && scopedEndpoint(edge.toNodeId),
    );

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

  let stale = false;
  let staleReason: string | undefined;
  let staleCode: ChapterMaterializeResult["staleCode"];
  await writeLock(async () => {
    // Re-read inside the lock: the outline may have been edited, reordered or
    // deleted while the extraction ran. A stale result writes nothing.
    const snapshot = deps.curriculumStore.readCourses();
    const freshChapter = snapshot.chapters.find(
      (ch) => ch.chapterId === chapter.chapterId,
    );
    if (!freshChapter || freshChapter.courseId !== chapter.courseId) {
      stale = true;
      staleCode = "chapter_changed";
      staleReason = "The chapter was removed while it was being materialized.";
      return;
    }
    if (materializationBasis(freshChapter, sourceText, deps.materialSource) !== expectedBasis) {
      stale = true;
      staleCode = "chapter_changed";
      staleReason =
        "The chapter outline changed while it was being materialized.";
      return;
    }
    if (deps.materialSource) {
      if (
        deps.materialSource.courseId !== freshChapter.courseId ||
        deps.materialSource.chapterId !== freshChapter.chapterId
      ) {
        stale = true;
        staleCode = "material_changed";
        staleReason =
          "The material source no longer belongs to this chapter; select the passage again.";
        return;
      }
      if (!deps.revalidateMaterial) {
        stale = true;
        staleCode = "material_changed";
        staleReason =
          "This old material extraction lacks a verifiable source version; select the passage again.";
        return;
      }
      let check: MaterialRevalidationResult;
      try {
        check = await deps.revalidateMaterial(deps.materialSource);
      } catch {
        check = {
          status: "unavailable",
          reason: "The material source could not be re-verified.",
        };
      }
      if (check.status !== "ok") {
        stale = true;
        staleCode =
          check.status === "unavailable"
            ? "material_unavailable"
            : "material_changed";
        staleReason =
          check.reason ??
          (check.status === "unavailable"
            ? "The material source is unavailable; select the passage again."
            : "The material source changed while it was being extracted; select the passage again.");
        return;
      }
      if (
        check.source &&
        JSON.stringify(check.source) !== JSON.stringify(deps.materialSource)
      ) {
        stale = true;
        staleCode = "material_changed";
        staleReason =
          "The material source binding changed while it was being extracted; select the passage again.";
        return;
      }
      if (check.text !== undefined && check.text !== sourceText) {
        stale = true;
        staleCode = "material_changed";
        staleReason =
          "The selected passage text changed while it was being extracted; select the passage again.";
        return;
      }
    }

    for (const node of nodesToAppend) {
      deps.hypergraphStore.appendScopedNode(node);
    }
    for (const chain of chainsToAppend) {
      deps.hypergraphStore.appendChain(chain);
    }
    for (const edge of crossEdgesToAppend) {
      deps.hypergraphStore.appendCrossEdge(edge);
    }

    // Merge into the latest chapter record so progress, order, target date and
    // anything else written in the meantime survive.
    const mappedConcept = chapterNodeIds.some((id) => {
      const node = newlyCreatedNodesById.get(id) ?? activeNodeById.get(id);
      return node && node.nodeRole !== "supporting";
    });
    deps.curriculumStore.writeCourses({
      ...snapshot,
      chapters: snapshot.chapters.map((ch) =>
        ch.chapterId === freshChapter.chapterId
          ? afterOutlinePointExtraction({
              ...ch,
              materializationStatus: "materialized" as const,
              nodeIds: [...new Set([...ch.nodeIds, ...chapterNodeIds])],
            }, sourceText, mappedConcept)
          : ch,
      ),
    });

    // A chapter already confirmed as lectured keeps its coverage moment; nodes
    // extracted now get the missing `external_sync` events. A followed lecture
    // is studied normally and never writes external coverage on materialization.
    const coveredAtIso = freshChapter.externallyCoveredAt;
    if (
      deps.epistemicStore &&
      isChapterLectureCovered(freshChapter) &&
      !freshChapter.outlineUnmappedKeyPoints?.length &&
      typeof coveredAtIso === "string" &&
      coveredAtIso.trim().length > 0
    ) {
      const existingEventIds = new Set(
        deps.epistemicStore.readEvents().map((event) => event.eventId),
      );
      const events = buildExternalCoverageEvents({
        chapter: {
          chapterId: freshChapter.chapterId,
          courseId: freshChapter.courseId,
          nodeIds: chapterNodeIds,
        },
        coveredAtIso,
        existingEventIds,
        tombstones,
      });
      if (events.length > 0) {
        deps.epistemicStore.appendEvents(events);
      }
    }
  });

  if (stale) {
    return {
      materialized: false,
      stale: true,
      ...(staleCode ? { staleCode } : {}),
      ...(staleReason ? { staleReason } : {}),
      chapterId: chapter.chapterId,
      status: chapter.materializationStatus,
      candidateHitCount: existingCandidates.length,
      addedNodeIds: [],
      linkedNodeIds: [],
      addedChainIds: [],
      addedCrossEdgeIds: [],
      violations: [],
    };
  }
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
