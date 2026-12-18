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
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";

export type ChapterProgressReason =
  | "no_nodes"
  | "unseen_nodes"
  | "external_coverage_only"
  | "active_misconceptions";

export interface ChapterProgress {
  chapterId: string;
  totalNodes: number;
  demonstratedNodes: number;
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
  chapter: Pick<NaturalChapter, "chapterId" | "nodeIds">;
  states?: ChapterProgressStateLookup;
  tombstones?: ReadonlyArray<TombstoneEntry>;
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

  let demonstratedNodes = 0;
  let externallyCoveredOnlyNodes = 0;
  let groundedNodes = 0;
  let unseenNodes = 0;
  let misconceptionNodes = 0;

  for (const nodeId of uniqueNodeIds) {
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

  const totalNodes = uniqueNodeIds.length;
  const reasons: ChapterProgressReason[] = [];
  if (totalNodes === 0) reasons.push("no_nodes");
  if (unseenNodes > 0) reasons.push("unseen_nodes");
  if (externallyCoveredOnlyNodes > 0) reasons.push("external_coverage_only");
  if (misconceptionNodes > 0) reasons.push("active_misconceptions");

  return {
    chapterId: input.chapter.chapterId,
    totalNodes,
    demonstratedNodes,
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
      misconceptionNodes === 0,
    reasons,
  };
}
