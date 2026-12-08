import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	rankProbeCandidates,
	selectNextProbeNode,
	updateBeliefsWithNoise,
	type DagCatSubgraph,
} from "../src/core/prober/dag-cat.ts";

describe("DAG-CAT O(|V|*|E|) prober & noisy Bayesian updater", () => {
	it("bisects a linear prerequisite chain by picking the midpoint node", () => {
		const chain: DagCatSubgraph = {
			nodes: ["A", "B", "C"],
			edges: [
				{ from: "A", to: "B" },
				{ from: "B", to: "C" },
			],
		};
		const beliefs = { A: 0.5, B: 0.5, C: 0.5 };
		const next = selectNextProbeNode(chain, beliefs);
		assert.equal(next, "B");
	});

	it("excludes already-probed nodes and moves toward remaining uncertainty", () => {
		const subgraph: DagCatSubgraph = {
			nodes: ["A", "B", "C", "D"],
			edges: [
				{ from: "A", to: "B" },
				{ from: "B", to: "C" },
				{ from: "C", to: "D" },
			],
			probedIds: ["B"],
		};
		const beliefs = { A: 0.9, B: 0.92, C: 0.5, D: 0.5 };
		const ranked = rankProbeCandidates(subgraph, beliefs);
		assert.ok(ranked.every((c) => c.nodeId !== "B"));
		assert.equal(ranked[0]?.nodeId, "C");
	});

	it("returns null when no unprobed candidates remain", () => {
		const empty = selectNextProbeNode({ nodes: [], edges: [] }, {});
		assert.equal(empty, null);

		const exhausted = selectNextProbeNode(
			{ nodes: ["A"], edges: [], probedIds: ["A"] },
			{ A: 0.5 },
		);
		assert.equal(exhausted, null);
	});

	it("performs fault-tolerant Bayesian belief updates with slip=0.12 and guess=0.15", () => {
		const initial = { A: 0.5, B: 0.9 };

		const afterPass = updateBeliefsWithNoise(initial, "A", true);
		// P(M=1|pass) = 0.5 * 0.88 / (0.5 * 0.88 + 0.5 * 0.15) = 0.8543689...
		assert.ok(afterPass.A! > 0.85 && afterPass.A! < 0.86);

		const afterSlipOnHighPrior = updateBeliefsWithNoise(initial, "B", false);
		// A single slip on a 0.9 prior stays moderate (~0.5596), never collapsing to 0.
		assert.ok(afterSlipOnHighPrior.B! > 0.5 && afterSlipOnHighPrior.B! < 0.65);

		const afterEdgesPass = updateBeliefsWithNoise(
			{ A: 0.5, B: 0.5 },
			"B",
			true,
			0.12,
			0.15,
			{ edges: [{ from: "A", to: "B" }] },
		);
		assert.ok(afterEdgesPass.A! > 0.5, "passing B nudges prerequisite A upward");
	});
});
