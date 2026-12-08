/**
 * Tests for LearnHarness v1 -> Cognitive Harness 2.0 non-destructive lazy
 * graph upgrade and idempotent FSRS-6 flashcards import (`migrateLegacyGraphAndFlashcards`).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-v1-migration-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const config = await import("../config.ts");
const { getGraph } = await import("../src/core/graph.ts");
const { createDerivedIndex } = await import("../src/store/derived-index/index.ts");
const { migrateLegacyGraphAndFlashcards } = await import(
	"../src/server/migration-v1.ts"
);
const { stores } = await import("../src/server/stores.ts");

const derivedIndex = createDerivedIndex({
	indexDir: path.join(TMP_DATA, "test-index"),
	derivedSqlite: path.join(TMP_DATA, "test-index", "derived.sqlite"),
	forceLevel: 3,
});

after(async () => {
	await derivedIndex.close();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("migrateLegacyGraphAndFlashcards", () => {
	it("non-destructively upgrades v1 graph/nodes.jsonl with pending_enrichment and idempotently seeds FSRS-6 flashcards", async () => {
		const v1NodeA: GraphNode = {
			id: "n_legacy_a",
			name: "Bayes Rule",
			statement: "P(A|B) = P(B|A) P(A) / P(B).",
			aliases: ["贝叶斯定理"],
			createdAt: "2026-08-01T00:00:00.000Z",
			provenance: [{ chatId: "chat_old_1", messageId: "msg_1" }],
		};
		const v1NodeALinkAppend: GraphNode = {
			id: "n_legacy_a",
			name: "Bayes Rule",
			statement: "P(A|B) = P(B|A) P(A) / P(B).",
			aliases: ["Bayes Theorem"],
			createdAt: "2026-08-05T00:00:00.000Z",
			provenance: [{ chatId: "chat_old_2", messageId: "msg_9" }],
		};
		const v2AlreadyScoped: ScopedGraphNode = {
			id: "n_v2_ready",
			canonicalKey: "poset_antisymmetry",
			name: "Poset Antisymmetry",
			statement: "If a <= b and b <= a in a partial order, then a = b.",
			courseIds: ["math101"],
			nodeRole: "concept",
			bearer: { kind: "abstract_formal", entity: "partial_order" },
			regime: ["reflexive_transitive_antisymmetric"],
			corePolarity: "equality_from_mutual_precedence",
			kliType: "principle",
			repTags: ["symbolic"],
			surfaceTerms: [{ term: "偏序反对称性", lang: "zh", courseId: "math101" }],
			aliases: [],
			provenance: [{ chatId: "chat_v2", messageId: "msg_1" }],
			createdAt: "2026-09-10T00:00:00.000Z",
			enrichmentStatus: "complete",
		};

		stores.graphStore.appendNode(v1NodeA);
		stores.graphStore.appendNode(v1NodeALinkAppend);
		stores.graphStore.appendScopedNode(v2AlreadyScoped);

		const flashcardsDir = path.join(
			config.PATHS.data,
			"core-plugin-data",
			"flashcards",
		);
		fs.mkdirSync(flashcardsDir, { recursive: true });
		fs.writeFileSync(
			path.join(flashcardsDir, "flashcards.json"),
			JSON.stringify(
				{
					version: 1,
					revision: 4,
					settings: { retention: 0.9 },
					decks: [],
					reviews: [],
					batches: [],
					propositions: {
						n_legacy_a: {
							id: "n_legacy_a",
							origin: "graph",
							schedule: {
								due: 1790000000000,
								stability: 12.4,
								difficulty: 4.3,
								reps: 4,
								lapses: 0,
								state: 2,
								last_review: 1789000000000,
							},
							firstReviewedAt: 1788000000000,
						},
						n_v2_ready: {
							id: "n_v2_ready",
							origin: "graph",
							schedule: {
								due: 1790100000000,
								stability: 0.5,
								difficulty: 6.2,
								reps: 2,
								lapses: 1,
								state: 3,
								last_review: 1789100000000,
							},
							firstReviewedAt: 1788500000000,
						},
						n_unreviewed: {
							id: "n_unreviewed",
							origin: "graph",
							schedule: {
								due: 0,
								stability: 0,
								difficulty: 0,
								reps: 0,
								lapses: 0,
								state: 0,
								last_review: null,
							},
							firstReviewedAt: null,
						},
						"file:local-only-card": {
							id: "file:local-only-card",
							origin: "file",
							schedule: {
								due: 1790200000000,
								stability: 3.1,
								difficulty: 5.0,
								reps: 1,
								lapses: 0,
								state: 2,
								last_review: 1789200000000,
							},
							firstReviewedAt: 1789200000000,
						},
					},
				},
				null,
				2,
			),
			"utf-8",
		);

		const firstRun = await migrateLegacyGraphAndFlashcards({
			hypergraphStore: stores.graphStore,
			epistemicStore: stores.epistemicStore,
			derivedIndex,
			flashcardsDir,
		});

		assert.equal(firstRun.totalNodeLines, 3);
		assert.equal(firstRun.upgradedNodeLines, 2);
		assert.deepEqual(firstRun.pendingEnrichmentNodeIds, ["n_legacy_a"]);
		assert.equal(firstRun.flashcardCandidatesFound, 2);
		assert.equal(firstRun.importedFlashcardEvents, 2);
		assert.deepEqual(firstRun.importedNodeIds.sort(), ["n_legacy_a", "n_v2_ready"]);

		// Verify legacy v1 graph reader still merges link-appends cleanly
		const legacyView = getGraph(stores.graphStore);
		assert.equal(legacyView.nodes.length, 2);
		const mergedLegacy = legacyView.nodes.find((p) => p.id === "n_legacy_a");
		assert.ok(mergedLegacy);
		assert.equal(mergedLegacy.name, "Bayes Rule");
		assert.equal(mergedLegacy.provenance.length, 2);
		assert.ok(mergedLegacy.aliases.includes("贝叶斯定理"));
		assert.ok(mergedLegacy.aliases.includes("Bayes Theorem"));

		// Verify ScopedGraphNode upgrade & enrichmentStatus
		const scopedNodes = stores.graphStore.readScopedNodes();
		const upgradedA = scopedNodes.find((n) => n.id === "n_legacy_a");
		const untouchedV2 = scopedNodes.find((n) => n.id === "n_v2_ready");
		assert.equal(upgradedA?.enrichmentStatus, "pending_enrichment");
		assert.equal(upgradedA?.bearer.entity, "unknown");
		assert.deepEqual(upgradedA?.regime, []);
		assert.equal(untouchedV2?.enrichmentStatus, "complete");
		assert.equal(untouchedV2?.bearer.entity, "partial_order");

		// Verify epistemic events created with canonical `v1_flashcard_seed:<nodeId>` ids
		const events = stores.epistemicStore.readEvents();
		assert.equal(events.length, 2);
		const seedA = events.find((e) => e.eventId === "v1_flashcard_seed:n_legacy_a");
		const seedV2 = events.find((e) => e.eventId === "v1_flashcard_seed:n_v2_ready");
		assert.equal(seedA?.sourceKind, "flashcard");
		assert.equal(seedA?.status, "demonstrated");
		assert.equal(seedV2?.sourceKind, "flashcard");
		assert.equal(seedV2?.status, "failed");

		// Second migration run is strictly idempotent
		const secondRun = await migrateLegacyGraphAndFlashcards({
			hypergraphStore: stores.graphStore,
			epistemicStore: stores.epistemicStore,
			derivedIndex,
			flashcardsDir,
		});
		assert.equal(secondRun.upgradedNodeLines, 0);
		assert.equal(secondRun.importedFlashcardEvents, 0);
		assert.equal(stores.epistemicStore.readEvents().length, 2);
	});
});
