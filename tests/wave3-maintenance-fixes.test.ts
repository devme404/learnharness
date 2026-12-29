import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	discoverCrossCourseCandidates,
	discoverWithinCourseDuplicateCandidates,
	runNightConsolidationBatch,
} from "../src/agent/consolidation/night-consolidate.ts";
import type { DerivedNodeState, EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";
import { createDerivedIndex } from "../src/store/derived-index/index.ts";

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

test("createDerivedIndex forwards courseId across worker RPC for per-course state isolation", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-course-rpc-"));
	const index = createDerivedIndex({ indexDir: dir });
	try {
		const base = createInitialDerivedNodeState("n_shared");
		const globalState: DerivedNodeState = {
			...base,
			tier: 3,
			fsrs: { ...base.fsrs, reps: 5 },
		};
		const eeState: DerivedNodeState = {
			...base,
			tier: 2,
			fsrs: { ...base.fsrs, reps: 2 },
		};
		const phyState: DerivedNodeState = {
			...base,
			tier: 1,
			fsrs: { ...base.fsrs, reps: 1 },
		};
		await index.rebuildAll({
			nodes: [
				{
					id: "n_shared",
					name: "Shared",
					statement: "Shared concept",
					aliases: [],
					courseIds: ["EE2303", "PHY1262"],
					canonicalKey: "shared",
					bearerEntity: "shared",
					regime: ["general"],
				},
			],
			nodeStates: [globalState],
		});
		await index.upsertNodeStateDelta([eeState], "EE2303");
		await index.upsertNodeStateDelta([phyState], "PHY1262");

		const g = await index.getCachedNodeStates(["n_shared"]);
		const ee = await index.getCachedNodeStates(["n_shared"], "EE2303");
		const phy = await index.getCachedNodeStates(["n_shared"], "PHY1262");
		assert.equal(g.n_shared?.fsrs.reps, 5);
		assert.equal(ee.n_shared?.fsrs.reps, 2);
		assert.equal(phy.n_shared?.fsrs.reps, 1);
	} finally {
		await index.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("runNightConsolidationBatch repopulates per-course derived states after rebuildAll", async () => {
	const node = makeNode({
		id: "n_ee_a",
		name: "Analytic Function",
		courseIds: ["EE2303"],
	});
	const events: EpistemicEvent[] = [
		{
			eventId: "ev_ee_1",
			timestamp: "2026-12-20T10:00:00.000Z",
			courseId: "EE2303",
			sourceKind: "practice",
			nodeId: "n_ee_a",
			status: "demonstrated",
			directAttempt: true,
			hintRung: 0,
			tierEvaluated: 2,
		},
		{
			eventId: "ev_phy_1",
			timestamp: "2026-12-20T11:00:00.000Z",
			courseId: "PHY1262",
			sourceKind: "practice",
			nodeId: "n_ee_a",
			status: "demonstrated",
			directAttempt: true,
			hintRung: 0,
			tierEvaluated: 1,
		},
	];
	const calls: Array<{ courseId?: string; count: number }> = [];
	const mockIndex = {
		getStatus: async () => ({
			level: 1 as const,
			ready: true,
			nodeCount: 1,
			passageCount: 0,
			nodeVectorCount: 0,
			passageVectorCount: 0,
			watermarks: {},
		}),
		syncIncremental: async () => ({
			nodesIndexed: 0,
			passagesIndexed: 0,
			statesUpdated: 0,
			status: {
				level: 1 as const,
				ready: true,
				nodeCount: 1,
				passageCount: 0,
				nodeVectorCount: 0,
				passageVectorCount: 0,
				watermarks: {},
			},
		}),
		searchNodeCandidates: async () => [],
		searchPassageCandidates: async () => [],
		getCachedNodeStates: async () => ({}),
		upsertNodeStateDelta: async (states: ReadonlyArray<DerivedNodeState>, courseId?: string) => {
			calls.push({ courseId, count: states.length });
			return states.length;
		},
		upsertVectors: async () => 0,
		getMissingVectorTargets: async () => [],
		rebuildAll: async () => ({
			level: 1 as const,
			ready: true,
			nodeCount: 1,
			passageCount: 0,
			nodeVectorCount: 0,
			passageVectorCount: 0,
			watermarks: {},
		}),
		close: async () => {},
	};

	await runNightConsolidationBatch({
		hypergraphStore: {
			readScopedNodes: () => [node],
			readChains: () => [],
			readCrossEdges: () => [],
			readTombstones: () => [],
			appendCrossEdge: () => {},
			appendTombstone: () => {},
			rewriteHypergraphLedgers: () => {},
		} as never,
		epistemicStore: {
			readEvents: () => events,
		} as never,
		derivedIndex: mockIndex,
		activeLockRegistry: { isNodeLocked: () => false },
		writeLock: async <T>(fn: () => Promise<T> | T) => await fn(),
		skipCandidateDiscovery: true,
	});

	assert.deepEqual(calls, [
		{ courseId: "EE2303", count: 1 },
		{ courseId: "PHY1262", count: 1 },
	]);
});
