import test from "node:test";
import assert from "node:assert/strict";
import {
	discoverCrossCourseCandidates,
	discoverWithinCourseDuplicateCandidates,
} from "../src/agent/consolidation/night-consolidate.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";

function makeNode(overrides: Partial<ScopedGraphNode> & { id: string; name: string; courseIds: string[] }): ScopedGraphNode {
	return {
		id: overrides.id,
		canonicalKey: overrides.canonicalKey ?? overrides.name.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
		name: overrides.name,
		statement: overrides.statement ?? `${overrides.name} statement.`,
		courseIds: overrides.courseIds,
		nodeRole: overrides.nodeRole ?? "concept",
		bearer: overrides.bearer ?? { kind: "abstract_formal", entity: overrides.id },
		regime: overrides.regime ?? ["general"],
		corePolarity: overrides.corePolarity ?? "positive",
		kliType: overrides.kliType ?? "principle",
		repTags: overrides.repTags ?? ["symbolic"],
		surfaceTerms: overrides.surfaceTerms ?? [],
		aliases: overrides.aliases ?? [],
		provenance: overrides.provenance ?? [],
		createdAt: "2026-12-20T00:00:00.000Z",
		enrichmentStatus: "complete",
	};
}

test("discoverCrossCourseCandidates drops unrelated same-polarity explosion and ranks vector matches first", () => {
	const a = makeNode({
		id: "n_phys_1",
		name: "Gauss Law for Magnetism",
		courseIds: ["PHY1262"],
		statement: "Closed surface magnetic flux is zero.",
	});
	const b = makeNode({
		id: "n_math_1",
		name: "Hypothesis Test Errors and Power",
		courseIds: ["MATH1207"],
		statement: "Defined test with positive rule.",
	});
	const c = makeNode({
		id: "n_ee_1",
		name: "Solenoidal Field Definition",
		courseIds: ["EE2303"],
		statement: "Zero closed-surface flux field.",
	});

	const vectors: Record<string, Float32Array> = {
		n_phys_1: new Float32Array([1, 0, 0]),
		n_ee_1: new Float32Array([0.95, 0.31, 0]),
		n_math_1: new Float32Array([0, 0, 1]),
	};

	const candidates = discoverCrossCourseCandidates([a, b, c], [], vectors);
	// Completely unrelated pair n_phys_1 <-> n_math_1 must NOT appear despite same kliType + corePolarity.
	assert.equal(
		candidates.some(
			(cand) =>
				(cand.fromNodeId === "n_phys_1" && cand.toNodeId === "n_math_1") ||
				(cand.fromNodeId === "n_math_1" && cand.toNodeId === "n_phys_1"),
		),
		false,
	);
	assert.ok(candidates.length >= 1);
	assert.deepEqual(
		[candidates[0]!.fromNodeId, candidates[0]!.toNodeId].sort(),
		["n_ee_1", "n_phys_1"],
	);
});

test("discoverWithinCourseDuplicateCandidates detects high-cosine supporting->concept duplicates", () => {
	const concept = makeNode({
		id: "n_concept",
		name: "Charged Disk Field",
		courseIds: ["PHY1262"],
		nodeRole: "concept",
	});
	const supporting = makeNode({
		id: "n_support",
		name: "Axial Disk Limits",
		courseIds: ["PHY1262"],
		nodeRole: "supporting",
	});
	const vectors: Record<string, Float32Array> = {
		n_concept: new Float32Array([1, 0, 0]),
		n_support: new Float32Array([0.92, 0.39, 0]),
	};

	const dups = discoverWithinCourseDuplicateCandidates([concept, supporting], vectors);
	assert.equal(dups.length, 1);
	assert.equal(dups[0]!.nodeAId, "n_support");
	assert.equal(dups[0]!.nodeBId, "n_concept");
	assert.ok(dups[0]!.score >= 0.9);
});
