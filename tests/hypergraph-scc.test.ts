import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GraphChain, GraphNode } from "../src/core/contracts/graph.ts";
import type { ScopedGraphNode, TombstoneEntry } from "../src/core/contracts/hypergraph.ts";
import {
	foldSccEquivalenceCliques,
	projectHypergraphView,
	resolveTombstoneChain,
	resolveTombstoneTargets,
	upgradeLegacyGraphNode,
	validateGraphProposal,
} from "../src/core/hypergraph/index.ts";

function scopedNode(
	id: string,
	overrides: Partial<ScopedGraphNode> = {},
): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Statement for ${id}`,
		courseIds: ["c1"],
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "linear_operator" },
		regime: ["finite_dimensional"],
		corePolarity: "preserves_linearity",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [],
		aliases: [],
		provenance: [{ chatId: "chat1", messageId: "m1" }],
		createdAt: "2026-01-01T00:00:00Z",
		...overrides,
	};
}

describe("hypergraph tombstones, Tarjan SCC, Graph CI, and legacy upgrade", () => {
	it("lazily upgrades legacy v1 GraphNode to ScopedGraphNode with pending_enrichment", () => {
		const legacy: GraphNode = {
			id: "n_legacy01",
			name: "Fourier Transform",
			statement: "Transforms a time-domain signal to frequency domain.",
			aliases: ["傅里叶变换", "FT"],
			createdAt: "2026-01-01T00:00:00Z",
			provenance: [{ chatId: "c1", messageId: "m1" }],
		};

		const upgraded = upgradeLegacyGraphNode(legacy, { courseIds: ["signals_101"] });
		assert.equal(upgraded.id, "n_legacy01");
		assert.equal(upgraded.canonicalKey, "fourier_transform");
		assert.equal(upgraded.enrichmentStatus, "pending_enrichment");
		assert.equal(upgraded.bearer.entity, "unknown");
		assert.deepEqual(upgraded.courseIds, ["signals_101"]);
		assert.deepEqual(upgraded.surfaceTerms, [
			{ term: "傅里叶变换", lang: "zh" },
			{ term: "FT", lang: "en" },
		]);
	});

	it("transitively resolves merge_into and split_into tombstones with cycle guard", () => {
		const tombstones: TombstoneEntry[] = [
			{
				id: "tb_1",
				kind: "merge_into",
				fromIds: ["n_a", "n_b"],
				toId: "n_c",
				reason: "equivalent wording",
				createdAt: "2026-01-02T00:00:00Z",
			},
			{
				id: "tb_2",
				kind: "split_into",
				fromId: "n_c",
				coreId: "n_c_core",
				deltaId: "n_c_delta",
				reason: "separate boundary case",
				createdAt: "2026-01-03T00:00:00Z",
			},
			{
				id: "tb_3",
				kind: "merge_into",
				fromIds: ["n_c_core"],
				toId: "n_final",
				reason: "canonical merge",
				createdAt: "2026-01-04T00:00:00Z",
			},
		];

		assert.equal(resolveTombstoneChain("n_a", tombstones), "n_final");
		assert.equal(resolveTombstoneChain("n_b", tombstones), "n_final");
		assert.equal(resolveTombstoneChain("n_c_delta", tombstones), "n_c_delta");

		const cyclic: TombstoneEntry[] = [
			{
				id: "tb_c1",
				kind: "merge_into",
				fromIds: ["n_x"],
				toId: "n_y",
				reason: "cycle 1",
				createdAt: "2026-01-01T00:00:00Z",
			},
			{
				id: "tb_c2",
				kind: "merge_into",
				fromIds: ["n_y"],
				toId: "n_x",
				reason: "cycle 2",
				createdAt: "2026-01-02T00:00:00Z",
			},
		];
		const res = resolveTombstoneTargets("n_x", cyclic);
		assert.equal(res.cycleDetected, true);
		assert.equal(res.primaryId, "n_y");
	});

	it("folds Tarjan SCC mutual-derivation cycles while preserving AND/OR alternative routes", () => {
		const nodes = ["n_a", "n_b", "n_c", "n_src", "n_dst", "n_alt"].map((id) =>
			scopedNode(id),
		);
		const chains: GraphChain[] = [
			// Mutual equivalence cycle: n_a -> n_b -> n_c -> n_a
			{ id: "arg_1", premises: ["n_a"], conclusion: "n_b", provenance: [], createdAt: "2026-01-01T00:00:00Z" },
			{ id: "arg_2", premises: ["n_b"], conclusion: "n_c", provenance: [], createdAt: "2026-01-01T00:00:00Z" },
			{ id: "arg_3", premises: ["n_c"], conclusion: "n_a", provenance: [], createdAt: "2026-01-01T00:00:00Z" },
			// Incoming & outgoing chains around the cycle
			{ id: "arg_in", premises: ["n_src"], conclusion: "n_a", provenance: [], createdAt: "2026-01-01T00:00:00Z" },
			{ id: "arg_out", premises: ["n_c"], conclusion: "n_dst", provenance: [], createdAt: "2026-01-01T00:00:00Z" },
			// Independent OR alternative derivation routes to n_dst (must NOT be pruned even though n_src -> clique -> n_dst)
			{ id: "arg_or_direct", premises: ["n_src"], conclusion: "n_dst", provenance: [], createdAt: "2026-01-01T00:00:00Z" },
			{ id: "arg_or_and", premises: ["n_src", "n_alt"], conclusion: "n_dst", provenance: [], createdAt: "2026-01-01T00:00:00Z" },
		];

		const folded = foldSccEquivalenceCliques(nodes, chains);
		assert.equal(folded.cliques.length, 1);
		const clique = folded.cliques[0]!;
		assert.deepEqual(clique.memberIds, ["n_a", "n_b", "n_c"]);
		assert.deepEqual(clique.internalChainIds.sort(), ["arg_1", "arg_2", "arg_3"]);
		assert.equal(folded.nodeToClique["n_a"], clique.cliqueId);
		assert.equal(folded.nodeToClique["n_b"], clique.cliqueId);
		assert.equal(folded.nodeToClique["n_c"], clique.cliqueId);
		assert.equal(folded.nodeToClique["n_dst"], "n_dst");

		// All 4 acyclic routes (arg_in, arg_out, arg_or_direct, arg_or_and) must remain intact.
		assert.equal(folded.dagChains.length, 4);
		const dagChainIds = folded.dagChains.map((c) => c.id).sort();
		assert.deepEqual(dagChainIds, ["arg_in", "arg_or_and", "arg_or_direct", "arg_out"]);

		// Verify topological order in dagNodeIds: every dagEdge goes left-to-right.
		const pos = new Map(folded.dagNodeIds.map((id, i) => [id, i]));
		for (const edge of folded.dagEdges) {
			assert.ok(pos.get(edge.from)! < pos.get(edge.to)!, `Expected ${edge.from} before ${edge.to}`);
		}
	});

	it("Graph CI rejects empty premises, self-loops, cross-bearer merges, and regime/polarity conflicts", () => {
		const bjtSat = scopedNode("n_bjt_sat", {
			bearer: { kind: "physical_device", entity: "bjt" },
			regime: ["saturation"],
			corePolarity: "vce_sat_small",
		});
		const mosfetSat = scopedNode("n_mos_sat", {
			bearer: { kind: "physical_device", entity: "mosfet" },
			regime: ["saturation"],
			corePolarity: "pinch_off_channel",
		});
		const bjtActive = scopedNode("n_bjt_act", {
			bearer: { kind: "physical_device", entity: "bjt" },
			regime: ["active"],
			corePolarity: "vce_sat_small",
		});
		const bjtSatOpposite = scopedNode("n_bjt_opp", {
			bearer: { kind: "physical_device", entity: "bjt" },
			regime: ["saturation"],
			corePolarity: "vce_large_cutoff",
		});
		const bjtSatAlias = scopedNode("n_bjt_sat_2", {
			bearer: { kind: "physical_device", entity: "bjt" },
			regime: ["saturation", "forward_active_base"],
			corePolarity: "vce_sat_small",
		});

		const graph = { nodes: [bjtSat, mosfetSat, bjtActive, bjtSatOpposite, bjtSatAlias] };

		// Empty premises
		const emptyPrem = validateGraphProposal(graph, {
			kind: "add_chain",
			premises: [],
			conclusion: "n_bjt_sat",
		});
		assert.equal(emptyPrem.valid, false);
		assert.equal(emptyPrem.violations[0]!.code, "empty_premises");

		// Self-loop chain
		const selfLoop = validateGraphProposal(graph, {
			kind: "add_chain",
			premises: ["n_bjt_sat"],
			conclusion: "n_bjt_sat",
		});
		assert.equal(selfLoop.valid, false);
		assert.equal(selfLoop.violations[0]!.code, "self_loop");

		// Cross-bearer merge (BJT vs MOSFET)
		const crossBearer = validateGraphProposal(graph, {
			id: "tb_bad1",
			kind: "merge_into",
			fromIds: ["n_bjt_sat", "n_mos_sat"],
			toId: "n_merged",
			reason: "false merge",
			createdAt: "2026-01-01T00:00:00Z",
		});
		assert.equal(crossBearer.valid, false);
		assert.ok(crossBearer.violations.some((v) => v.code === "bearer_mismatch"));

		// Mutually exclusive regime merge (saturation vs active on BJT)
		const regimeConflict = validateGraphProposal(graph, {
			id: "tb_bad2",
			kind: "merge_into",
			fromIds: ["n_bjt_sat", "n_bjt_act"],
			toId: "n_merged",
			reason: "false regime merge",
			createdAt: "2026-01-01T00:00:00Z",
		});
		assert.equal(regimeConflict.valid, false);
		assert.ok(regimeConflict.violations.some((v) => v.code === "regime_conflict"));

		// Incompatible corePolarity merge
		const polarityConflict = validateGraphProposal(graph, {
			id: "tb_bad3",
			kind: "merge_into",
			fromIds: ["n_bjt_sat", "n_bjt_opp"],
			toId: "n_merged",
			reason: "false polarity merge",
			createdAt: "2026-01-01T00:00:00Z",
		});
		assert.equal(polarityConflict.valid, false);
		assert.ok(polarityConflict.violations.some((v) => v.code === "core_polarity_conflict"));

		// Missing separatingFeature on confusable_with
		const missingSep = validateGraphProposal(graph, {
			kind: "add_cross_edge",
			edge: {
				kind: "confusable_with",
				fromNodeId: "n_bjt_sat",
				toNodeId: "n_mos_sat",
			},
		});
		assert.equal(missingSep.valid, false);
		assert.equal(missingSep.violations[0]!.code, "missing_separating_feature");

		// Compatible merge passes
		const validMerge = validateGraphProposal(graph, {
			id: "tb_ok",
			kind: "merge_into",
			fromIds: ["n_bjt_sat", "n_bjt_sat_2"],
			toId: "n_bjt_sat",
			reason: "same concept",
			createdAt: "2026-01-01T00:00:00Z",
		});
		assert.equal(validMerge.valid, true);
		assert.equal(validMerge.violations.length, 0);
	});

	it("projects hypergraph view through tombstones and upgrades legacy nodes", () => {
		const legacyA: GraphNode = {
			id: "n_1",
			name: "Node One",
			statement: "First node",
			aliases: [],
			createdAt: "2026-01-01T00:00:00Z",
			provenance: [],
		};
		const legacyB: GraphNode = {
			id: "n_2",
			name: "Node Two",
			statement: "Second node",
			aliases: [],
			createdAt: "2026-01-01T00:00:00Z",
			provenance: [],
		};
		const projected = projectHypergraphView({
			nodes: [legacyA, legacyB],
			chains: [{ id: "arg_1", premises: ["n_1"], conclusion: "n_2", provenance: [], createdAt: "2026-01-01T00:00:00Z" }],
			tombstones: [
				{
					id: "tb_rn",
					kind: "regime_narrowed",
					nodeId: "n_2",
					addedRegimes: ["bounded_domain"],
					createdAt: "2026-01-02T00:00:00Z",
				},
			],
		});
		assert.equal(projected.activeNodes.length, 2);
		assert.deepEqual(projected.nodeById.get("n_2")?.regime, ["bounded_domain"]);
		assert.equal(projected.folded.dagEdges.length, 1);
	});
});
