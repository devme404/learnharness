/**
 * graphCounts — the cheap companion read behind GET /api/graph/counts
 * (polish review: the sidebar printed two integers by mounting a SECOND
 * full graphView(), which re-derives the canvas image and replays the
 * epistemic log on a page that already reads it).
 *
 * The invariant that matters is parity: the sidebar's "N nodes / M clusters"
 * must never disagree with the clusters the canvas draws beside it, so the
 * counts apply the same MIN_CLUSTER_SIZE hull rule over the same stored
 * propositions.
 *
 * Hermetic: LH_DATA_DIR → a temp dir, set BEFORE the first import of the
 * server modules (the seam is env-at-module-load, see
 * tests/data-dir-seam.test.ts).
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { before, describe, it } from "node:test";

process.env.LH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-counts-"));

type Counts = { propositions: number; clusters: number };
let graphCounts: () => Counts;
let graphView: () => { propositions: unknown[]; clusters: unknown[] };

before(async () => {
	({ graphCounts, graphView } = await import("../src/server/graph.ts"));
	const { stores } = await import("../src/server/stores.ts");
	const node = (id: string, chatId: string) => ({
		id,
		name: id,
		statement: `${id} statement`,
		aliases: [],
		createdAt: "2026-12-12T00:00:00.000Z",
		// Birth session = provenance[0].chatId (core/session-clusters.ts).
		provenance: [{ chatId, messageId: "" }],
	});
	// "c1" births three propositions (one hull-visible cluster);
	// "c2" births a fourth (below MIN_CLUSTER_SIZE, so it is not a region).
	for (const id of ["n_a", "n_b", "n_c"]) stores.graphStore.appendNode(node(id, "c1"));
	stores.graphStore.appendNode(node("n_d", "c2"));
});

describe("graphCounts (GET /api/graph/counts)", () => {
	it("counts the stored propositions and the hull-visible birth clusters", () => {
		assert.deepEqual(graphCounts(), { propositions: 4, clusters: 1 });
	});

	it("never disagrees with the clusters the canvas draws", () => {
		const view = graphView();
		const counts = graphCounts();
		assert.equal(counts.propositions, view.propositions.length, "propositions = the stored truth");
		assert.equal(counts.clusters, view.clusters.length, "clusters = the same MIN_CLUSTER_SIZE hull rule");
	});
});
