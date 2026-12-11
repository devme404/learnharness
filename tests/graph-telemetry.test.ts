/**
 * Graph view telemetry (`buildNodeTelemetry`) — the /api/graph readiness flag
 * must come from the SAME outer-fringe solver the Today queue uses. The review
 * found a second local predicate that drifted on deferred/dormant nodes,
 * OR-arguments, chapter eligibility and course lifecycle.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type {
	CourseScope,
	DerivedNodeState,
	GraphChain,
	GraphNode,
	NaturalChapter,
	ScopedGraphNode,
} from "../src/core/contracts.ts";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";

// Set LH_DATA_DIR before importing the server composition root (birth-stamp
// discipline): the module resolves mutable paths at import time.
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-telemetry-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { buildNodeTelemetry } = await import("../src/server/graph.ts");

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-11T12:00:00Z");

function scopedNode(id: string, courseIds: string[] = ["c1"]): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Statement for ${id}`,
		courseIds,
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
	};
}

function proposition(id: string): GraphNode {
	return {
		id,
		name: id,
		statement: `Statement for ${id}`,
		aliases: [],
		createdAt: "2026-01-01T00:00:00Z",
		provenance: [{ chatId: "chat1", messageId: "m1" }],
	};
}

function chain(id: string, premises: string[], conclusion: string): GraphChain {
	return {
		id,
		premises,
		conclusion,
		provenance: [{ chatId: "chat1", messageId: "m1" }],
		createdAt: "2026-01-01T00:00:00Z",
	};
}

function course(courseId: string, lifecycle: CourseScope["lifecycle"]): CourseScope {
	return {
		courseId,
		termId: "term_1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle,
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.8, 0.9],
	};
}

function chapter(chapterId: string, courseId: string, nodeIds: string[]): NaturalChapter {
	return {
		chapterId,
		courseId,
		order: 1,
		title: chapterId,
		targetDate: "2026-12-20",
		materializationStatus: "materialized",
		nodeIds,
	};
}

function grounded(nodeId: string): DerivedNodeState {
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: "derived_once",
		fsrs: {
			...createInitialDerivedNodeState(nodeId).fsrs,
			stability: 4,
			lastAnchorMs: NOW - 2 * 86_400_000,
		},
	};
}

function unseen(nodeId: string, policy: DerivedNodeState["schedulingPolicy"] = "active"): DerivedNodeState {
	return { ...createInitialDerivedNodeState(nodeId), schedulingPolicy: policy };
}

function telemetry(input: {
	nodes: ScopedGraphNode[];
	chains?: GraphChain[];
	states?: Array<DerivedNodeState>;
	courses?: CourseScope[];
	chapters?: NaturalChapter[];
	deferredNodeIdsByCourse?: Record<string, string[]>;
}) {
	const states = new Map((input.states ?? []).map((state) => [state.nodeId, state]));
	return buildNodeTelemetry({
		snapshot: {
			propositions: input.nodes.map((node) => proposition(node.id)),
			chains: input.chains ?? [],
		},
		scopedNodes: input.nodes,
		states,
		courses: input.courses ?? [course("c1", "active")],
		chapters: input.chapters ?? [],
		deferredNodeIdsByCourse: input.deferredNodeIdsByCourse,
		nowMs: NOW,
	});
}

describe("buildNodeTelemetry — readiness uses the outer-fringe solver", () => {
	it("reports a root node in an active course as ready", () => {
		const tel = telemetry({ nodes: [scopedNode("n_root")], states: [unseen("n_root")] });
		assert.equal(tel.n_root?.isOuterFringe, true);
		assert.equal(tel.n_root?.grounding, "unseen");
		assert.equal(tel.n_root?.courseId, "c1");
	});

	it("admits a node when ANY argument chain is satisfied (OR, not the union of premises)", () => {
		// The review's regression: the old local rule required every premise of
		// the union to be grounded, so an OR-argument with one satisfied chain
		// was mislabelled "Unseen" while the queue offered it.
		const tel = telemetry({
			nodes: [scopedNode("n_a"), scopedNode("n_b"), scopedNode("n_c")],
			chains: [chain("arg_1", ["n_a"], "n_c"), chain("arg_2", ["n_b"], "n_c")],
			states: [grounded("n_a"), unseen("n_b"), unseen("n_c")],
		});
		assert.equal(tel.n_c?.isOuterFringe, true);
		// The grounded premise is not fringe; n_b is an unrelated root (the
		// scheduler offers it too), so the OR case is exactly "c ready while one
		// of its alternative premises is still unseen".
		assert.equal(tel.n_a?.isOuterFringe, undefined);
	});

	it("keeps an AND-argument with an ungrounded premise off the fringe", () => {
		const tel = telemetry({
			nodes: [scopedNode("n_a"), scopedNode("n_b"), scopedNode("n_c")],
			chains: [chain("arg_1", ["n_a", "n_b"], "n_c")],
			states: [grounded("n_a"), unseen("n_b"), unseen("n_c")],
		});
		assert.equal(tel.n_c?.isOuterFringe, undefined);
	});

	it("excludes deferred nodes the triage patch parked", () => {
		const tel = telemetry({
			nodes: [scopedNode("n_a"), scopedNode("n_c")],
			chains: [chain("arg_1", ["n_a"], "n_c")],
			states: [grounded("n_a"), unseen("n_c")],
			deferredNodeIdsByCourse: { c1: ["n_c"] },
		});
		assert.equal(tel.n_c?.isOuterFringe, undefined);
	});

	it("excludes dormant and retired scheduling policies", () => {
		const tel = telemetry({
			nodes: [scopedNode("n_dormant"), scopedNode("n_retired")],
			states: [unseen("n_dormant", "dormant"), unseen("n_retired", "shadow_retired")],
		});
		assert.equal(tel.n_dormant?.isOuterFringe, undefined);
		assert.equal(tel.n_retired?.isOuterFringe, undefined);
	});

	it("excludes nodes whose only course is archived, even with a grounded premise", () => {
		const tel = telemetry({
			nodes: [scopedNode("n_a"), scopedNode("n_c")],
			chains: [chain("arg_1", ["n_a"], "n_c")],
			states: [grounded("n_a"), unseen("n_c")],
			courses: [course("c1", "archived")],
		});
		assert.equal(tel.n_c?.isOuterFringe, undefined);
	});

	it("keeps grounded nodes' memory telemetry while never marking them ready", () => {
		const tel = telemetry({ nodes: [scopedNode("n_done")], states: [grounded("n_done")] });
		assert.equal(tel.n_done?.isOuterFringe, undefined);
		assert.equal(tel.n_done?.grounding, "derived_once");
		assert.ok((tel.n_done?.retrievability ?? 0) > 0);
		assert.equal(tel.n_done?.stability, 4);
	});
});
