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
});
