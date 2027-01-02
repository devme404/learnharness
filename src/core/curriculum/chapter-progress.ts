/**
 * Derived chapter learning progress from the epistemic ledger and graph
 * node state. Pure and side-effect free: it never writes chapter completion.
 *
 * Personal completion (`completedAt`) remains a separate stored fact. This
 * projection only reports whether the evidence currently supports marking a
 * chapter done: every chapter node has personal demonstration
 * (`derived_once` or `multiply_grounded`) and no node has an active
 * misconception. Lecture-only coverage (`externally_covered`) is tracked
 * separately and never counts as personal demonstration.
 */

import type { DerivedNodeState } from "../contracts/epistemic.ts";
import type { NaturalChapter } from "../contracts/curriculum.ts";
import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import type { ScopedGraphNode } from "../contracts/hypergraph.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";

export interface AutoCompletedChapterInfo {
  courseId: string;
  chapterId: string;
  chapterTitle: string;
  nextChapterId: string | null;
  nextChapterTitle: string | null;
}

export type ChapterProgressReason =
  | "no_nodes"
  | "unseen_nodes"
  | "external_coverage_only"
  | "active_misconceptions"
  | "outline_content_changed";

export interface ChapterProgress {
  chapterId: string;
  totalNodes: number;
  demonstratedNodes: number;
  /** All non-retired, non-supporting chapter concept nodes (including deferred). */
  totalAllConceptNodes: number;
  /** Demonstrated count across ALL chapter concept nodes (including deferred). */
  demonstratedAllConceptNodes: number;
  /** Uncovered concept node ids across ALL chapter concept nodes (for sprint/remediation). */
  uncoveredNodeIds: string[];
  /** True when the chapter is marked completed but still has uncovered concept nodes. */
  underCoveredCompleted: boolean;
  externallyCoveredOnlyNodes: number;
  groundedNodes: number;
  unseenNodes: number;
  misconceptionNodes: number;
  percentDemonstrated: number | null;
  readyToMarkDone: boolean;
  reasons: ChapterProgressReason[];
}

export type ChapterProgressStateLookup =
  | ReadonlyMap<string, DerivedNodeState>
  | Readonly<Record<string, DerivedNodeState>>;

export interface ChapterProgressInput {
  chapter: Pick<NaturalChapter, "chapterId" | "nodeIds"> & Pick<Partial<NaturalChapter>, "completedAt" | "outlineUnmappedKeyPoints">;
  states?: ChapterProgressStateLookup;
  tombstones?: ReadonlyArray<TombstoneEntry>;
  /** Optional graph node metadata used to exclude supporting nodes and missing nodes. */
  nodes?:
    | ReadonlyMap<string, Pick<ScopedGraphNode, "id" | "nodeRole">>
    | ReadonlyArray<Pick<ScopedGraphNode, "id" | "nodeRole">>;
  /** Course-scoped triage-deferred node ids excluded from blocking progress. */
  deferredNodeIds?: ReadonlySet<string> | ReadonlyArray<string>;
}

function buildNodeRoleLookup(
  nodes: ChapterProgressInput["nodes"],
  tombstones: ReadonlyArray<TombstoneEntry>,
): Map<string, Pick<ScopedGraphNode, "id" | "nodeRole">> | null {
  if (!nodes) return null;
  const lookup = new Map<string, Pick<ScopedGraphNode, "id" | "nodeRole">>();
  const add = (key: string, node: Pick<ScopedGraphNode, "id" | "nodeRole">) => {
    lookup.set(key, node);
    lookup.set(resolveTombstoneChain(node.id, tombstones), node);
  };
  if (!Array.isArray(nodes)) {
    for (const [key, node] of nodes as ReadonlyMap<
      string,
      Pick<ScopedGraphNode, "id" | "nodeRole">
    >) {
      add(key, node);
    }
  } else {
    for (const node of nodes) add(node.id, node);
  }
  return lookup;
}

function buildDeferredSet(
  deferred: ChapterProgressInput["deferredNodeIds"],
  tombstones: ReadonlyArray<TombstoneEntry>,
): Set<string> {
  const set = new Set<string>();
  if (!deferred) return set;
  for (const rawId of deferred) set.add(resolveTombstoneChain(rawId, tombstones));
  return set;
}

function isNodeRetiredOrDormant(state: DerivedNodeState | undefined): boolean {
  return (
    state?.schedulingPolicy === "shadow_retired" ||
    state?.schedulingPolicy === "dormant"
  );
}

function lookupState(
  states: ChapterProgressStateLookup | undefined,
  nodeId: string,
): DerivedNodeState | undefined {
  if (!states) return undefined;
  if (states instanceof Map) return states.get(nodeId);
  return (states as Readonly<Record<string, DerivedNodeState>>)[nodeId];
}

function isDemonstrated(state: DerivedNodeState | undefined): boolean {
  return (
    state?.grounding === "derived_once" ||
    state?.grounding === "multiply_grounded"
  );
}

/**
 * Derives one chapter's evidence-backed progress. Missing states are treated
 * as unseen; node ids are deduplicated after tombstone resolution so a
 * redirected chapter node is counted once.
 */
export function deriveChapterProgress(input: ChapterProgressInput): ChapterProgress {
  const tombstones = input.tombstones ?? [];
  const uniqueNodeIds = [
    ...new Set(
      input.chapter.nodeIds.map((rawId) =>
        resolveTombstoneChain(rawId, tombstones),
      ),
    ),
  ];
  const roleLookup = buildNodeRoleLookup(input.nodes, tombstones);
  const deferredSet = buildDeferredSet(input.deferredNodeIds, tombstones);

  const allConceptNodeIds: string[] = [];
  const blockingNodeIds: string[] = [];
  for (const nodeId of uniqueNodeIds) {
    if (roleLookup) {
      const node = roleLookup.get(nodeId);
      if (!node) continue;
      if (node.nodeRole === "supporting") continue;
    }
    if (isNodeRetiredOrDormant(lookupState(input.states, nodeId))) continue;
    allConceptNodeIds.push(nodeId);
    if (deferredSet.has(nodeId)) continue;
    blockingNodeIds.push(nodeId);
  }

  let demonstratedAllConceptNodes = 0;
  const uncoveredNodeIds: string[] = [];
  for (const nodeId of allConceptNodeIds) {
    if (isDemonstrated(lookupState(input.states, nodeId))) {
      demonstratedAllConceptNodes += 1;
    } else {
      uncoveredNodeIds.push(nodeId);
    }
  }
  const totalAllConceptNodes = allConceptNodeIds.length;
  const isCompleted =
    typeof input.chapter.completedAt === "string" && input.chapter.completedAt.trim().length > 0;
  const underCoveredCompleted =
    isCompleted && totalAllConceptNodes > 0 && demonstratedAllConceptNodes < totalAllConceptNodes;

  let demonstratedNodes = 0;
  let externallyCoveredOnlyNodes = 0;
  let groundedNodes = 0;
  let unseenNodes = 0;
  let misconceptionNodes = 0;

  for (const nodeId of blockingNodeIds) {
    const state = lookupState(input.states, nodeId);
    if (isDemonstrated(state)) {
      demonstratedNodes += 1;
    } else if (state?.grounding === "externally_covered") {
      externallyCoveredOnlyNodes += 1;
    } else {
      // "unseen", "imported_only" and missing states are all not yet personally
      // demonstrated and have no external coverage claim.
      unseenNodes += 1;
    }
    if (
      state?.grounding === "derived_once" ||
      state?.grounding === "multiply_grounded" ||
      state?.grounding === "externally_covered"
    ) {
      groundedNodes += 1;
    }
    if ((state?.activeMisconceptions.length ?? 0) > 0) {
      misconceptionNodes += 1;
    }
  }

  const totalNodes = blockingNodeIds.length;
  const reasons: ChapterProgressReason[] = [];
  if (totalNodes === 0) reasons.push("no_nodes");
  if (unseenNodes > 0) reasons.push("unseen_nodes");
  if (externallyCoveredOnlyNodes > 0) reasons.push("external_coverage_only");
  if (misconceptionNodes > 0) reasons.push("active_misconceptions");
  const pendingOutlinePoints = input.chapter.outlineUnmappedKeyPoints?.length ?? 0;
  if (pendingOutlinePoints > 0) reasons.push("outline_content_changed");

  return {
    chapterId: input.chapter.chapterId,
    totalNodes,
    demonstratedNodes,
    totalAllConceptNodes,
    demonstratedAllConceptNodes,
    uncoveredNodeIds,
    underCoveredCompleted,
    externallyCoveredOnlyNodes,
    groundedNodes,
    unseenNodes,
    misconceptionNodes,
    percentDemonstrated:
      totalNodes === 0
        ? null
        : Math.round((demonstratedNodes / totalNodes) * 100),
    readyToMarkDone:
      totalNodes > 0 &&
      demonstratedNodes === totalNodes &&
      misconceptionNodes === 0 &&
      pendingOutlinePoints === 0,
    reasons,
  };
}
