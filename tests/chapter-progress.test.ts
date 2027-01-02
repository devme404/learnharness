/**
 * Chapter progress derivation from epistemic node state.
 *
 * Progress is evidence-backed and side-effect free: lecture-only coverage is
 * not personal demonstration, active misconceptions block readiness, missing
 * nodes count as unseen, and tombstones collapse redirected node ids.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveChapterProgress } from "../src/core/curriculum/chapter-progress.ts";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import type { TombstoneEntry } from "../src/core/contracts/hypergraph.ts";

function state(
  nodeId: string,
  overrides: Partial<DerivedNodeState> = {},
): DerivedNodeState {
  return { ...createInitialDerivedNodeState(nodeId), ...overrides };
}

describe("deriveChapterProgress", () => {
  it("requires every node to be demonstrated and misconception-free for ready", () => {
    const nodes = new Map<string, DerivedNodeState>([
      ["n1", state("n1", { grounding: "derived_once" })],
      ["n2", state("n2", { grounding: "multiply_grounded" })],
    ]);
    const progress = deriveChapterProgress({
      chapter: { chapterId: "ch_ready", nodeIds: ["n1", "n2"] },
      states: nodes,
    });
    assert.equal(progress.totalNodes, 2);
    assert.equal(progress.demonstratedNodes, 2);
    assert.equal(progress.groundedNodes, 2);
    assert.equal(progress.unseenNodes, 0);
    assert.equal(progress.percentDemonstrated, 100);
    assert.equal(progress.readyToMarkDone, true);
    assert.deepEqual(progress.reasons, []);
  });

  it("tracks lecture-only coverage separately and never treats it as demonstrated", () => {
    const nodes = new Map<string, DerivedNodeState>([
      ["n1", state("n1", { grounding: "externally_covered" })],
      ["n2", state("n2", { grounding: "unseen" })],
    ]);
    const progress = deriveChapterProgress({
      chapter: { chapterId: "ch_lecture", nodeIds: ["n1", "n2"] },
      states: nodes,
    });
    assert.equal(progress.demonstratedNodes, 0);
    assert.equal(progress.externallyCoveredOnlyNodes, 1);
    assert.equal(progress.groundedNodes, 1);
    assert.equal(progress.unseenNodes, 1);
    assert.equal(progress.readyToMarkDone, false);
    assert.deepEqual(progress.reasons, [
      "unseen_nodes",
      "external_coverage_only",
    ]);
  });

  it("retains existing demonstration while new outline points block readiness", () => {
    const nodes = new Map<string, DerivedNodeState>([
      ["n1", state("n1", { grounding: "multiply_grounded" })],
    ]);
    const progress = deriveChapterProgress({
      chapter: { chapterId: "ch_new_content", nodeIds: ["n1"], outlineUnmappedKeyPoints: ["New point"] },
      states: nodes,
    });
    assert.equal(progress.demonstratedNodes, 1);
    assert.equal(progress.readyToMarkDone, false);
    assert.deepEqual(progress.reasons, ["outline_content_changed"]);
  });

  it("blocks readiness when any chapter node carries an active misconception", () => {
    const nodes = new Map<string, DerivedNodeState>([
      ["n1", state("n1", { grounding: "derived_once" })],
      [
        "n2",
        state("n2", {
          grounding: "derived_once",
          activeMisconceptions: ["cue_miss"],
        }),
      ],
    ]);
    const progress = deriveChapterProgress({
      chapter: { chapterId: "ch_mis", nodeIds: ["n1", "n2"] },
      states: nodes,
    });
    assert.equal(progress.demonstratedNodes, 2);
    assert.equal(progress.misconceptionNodes, 1);
    assert.equal(progress.readyToMarkDone, false);
    assert.deepEqual(progress.reasons, ["active_misconceptions"]);
  });

  it("handles empty chapters, missing states and tombstone-resolved duplicates", () => {
    const empty = deriveChapterProgress({
      chapter: { chapterId: "ch_empty", nodeIds: [] },
      states: new Map(),
    });
    assert.equal(empty.totalNodes, 0);
    assert.equal(empty.percentDemonstrated, null);
    assert.equal(empty.readyToMarkDone, false);
    assert.deepEqual(empty.reasons, ["no_nodes"]);

    const tombstones: TombstoneEntry[] = [
      {
        id: "tb_split",
        kind: "split_into",
        fromId: "n_old",
        coreId: "n_core",
        deltaId: "n_delta",
        reason: "split",
        createdAt: "2026-01-02T00:00:00Z",
      },
    ];
    const progress = deriveChapterProgress({
      chapter: {
        chapterId: "ch_tomb",
        nodeIds: ["n_old", "n_core", "n_missing"],
      },
      states: new Map([
        ["n_core", state("n_core", { grounding: "derived_once" })],
      ]),
      tombstones,
    });
    assert.equal(progress.totalNodes, 2);
    assert.equal(progress.demonstratedNodes, 1);
    assert.equal(progress.unseenNodes, 1);
  });

  it("excludes supporting, deferred, retired and dormant nodes when node metadata is provided", () => {
    const nodes = [
      { id: "n_concept", nodeRole: "concept" as const },
      { id: "n_support", nodeRole: "supporting" as const },
      { id: "n_deferred", nodeRole: "concept" as const },
      { id: "n_retired", nodeRole: "concept" as const },
      { id: "n_dormant", nodeRole: "concept" as const },
    ];
    const states = new Map<string, DerivedNodeState>([
      ["n_concept", state("n_concept", { grounding: "derived_once" })],
      ["n_support", state("n_support")],
      ["n_deferred", state("n_deferred")],
      [
        "n_retired",
        state("n_retired", {
          grounding: "derived_once",
          schedulingPolicy: "shadow_retired",
        }),
      ],
      [
        "n_dormant",
        state("n_dormant", {
          grounding: "derived_once",
          schedulingPolicy: "dormant",
        }),
      ],
    ]);
    const progress = deriveChapterProgress({
      chapter: {
        chapterId: "ch_filtered",
        nodeIds: ["n_concept", "n_support", "n_deferred", "n_retired", "n_dormant"],
      },
      states,
      nodes,
      deferredNodeIds: new Set(["n_deferred"]),
    });
    assert.equal(progress.totalNodes, 1);
    assert.equal(progress.demonstratedNodes, 1);
    assert.equal(progress.unseenNodes, 0);
    assert.equal(progress.misconceptionNodes, 0);
    assert.equal(progress.readyToMarkDone, true);
    assert.deepEqual(progress.reasons, []);
  });

  it("never marks an all-supporting or all-deferred chapter ready", () => {
    const states = new Map<string, DerivedNodeState>([
      ["n_support", state("n_support", { grounding: "derived_once" })],
      ["n_deferred", state("n_deferred", { grounding: "derived_once" })],
    ]);
    const supportingOnly = deriveChapterProgress({
      chapter: { chapterId: "ch_support", nodeIds: ["n_support"] },
      states,
      nodes: [{ id: "n_support", nodeRole: "supporting" }],
    });
    assert.equal(supportingOnly.totalNodes, 0);
    assert.equal(supportingOnly.readyToMarkDone, false);
    assert.deepEqual(supportingOnly.reasons, ["no_nodes"]);

    const deferredOnly = deriveChapterProgress({
      chapter: { chapterId: "ch_deferred", nodeIds: ["n_deferred"] },
      states,
      nodes: [{ id: "n_deferred", nodeRole: "concept" }],
      deferredNodeIds: ["n_deferred"],
    });
    assert.equal(deferredOnly.totalNodes, 0);
    assert.equal(deferredOnly.readyToMarkDone, false);
    assert.deepEqual(deferredOnly.reasons, ["no_nodes"]);
  });

  it("skips nodes missing from provided metadata instead of counting them as unseen", () => {
    const progress = deriveChapterProgress({
      chapter: { chapterId: "ch_missing_meta", nodeIds: ["n_present", "n_missing"] },
      states: new Map<string, DerivedNodeState>([
        ["n_present", state("n_present", { grounding: "derived_once" })],
      ]),
      nodes: [{ id: "n_present", nodeRole: "concept" }],
    });
    assert.equal(progress.totalNodes, 1);
    assert.equal(progress.demonstratedNodes, 1);
    assert.equal(progress.readyToMarkDone, true);
  });

  it("never counts externally_covered as personal demonstration", () => {
    const progress = deriveChapterProgress({
      chapter: { chapterId: "ch_external", nodeIds: ["n_ext"] },
      states: new Map<string, DerivedNodeState>([
        ["n_ext", state("n_ext", { grounding: "externally_covered" })],
      ]),
      nodes: [{ id: "n_ext", nodeRole: "concept" }],
    });
    assert.equal(progress.demonstratedNodes, 0);
    assert.equal(progress.externallyCoveredOnlyNodes, 1);
    assert.equal(progress.readyToMarkDone, false);
    assert.deepEqual(progress.reasons, ["external_coverage_only"]);
  });

  it("reports totalAllConceptNodes, uncoveredNodeIds, and underCoveredCompleted", () => {
    const progress = deriveChapterProgress({
      chapter: {
        chapterId: "ch_test",
        nodeIds: ["n1", "n2", "n3"],
        completedAt: "2026-12-26T00:00:00.000Z",
      },
      states: new Map<string, DerivedNodeState>([
        ["n1", state("n1", { grounding: "multiply_grounded", tier: 1 })],
      ]),
      deferredNodeIds: ["n2", "n3"],
    });
    assert.equal(progress.totalNodes, 1);
    assert.equal(progress.demonstratedNodes, 1);
    assert.equal(progress.totalAllConceptNodes, 3);
    assert.equal(progress.demonstratedAllConceptNodes, 1);
    assert.deepEqual(progress.uncoveredNodeIds, ["n2", "n3"]);
    assert.equal(progress.underCoveredCompleted, true);
  });
});
