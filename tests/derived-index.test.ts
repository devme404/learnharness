/**
 * Tests for worker-backed `DerivedIndexPort` across all 3 native-dep-free
 * driver levels (Level 1: node:sqlite+FTS5, Level 2: node:sqlite+JS BM25,
 * Level 3: JS BM25+generational `vectors.<gen>.bin`), plus `LlamaEmbedClient`.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import type {
	DerivedIndexDriverLevel,
	IndexedNodeRecord,
	IndexedPassageRecord,
	VectorUpsertEntry,
} from "../src/core/ports.ts";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";
import { createDerivedIndex } from "../src/store/derived-index/index.ts";
import { createLlamaEmbedClient } from "../src/store/llama-embed.ts";
import { withLedgerWriteLock } from "../src/server/stores.ts";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-derived-index-"));

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function sampleNodes(): IndexedNodeRecord[] {
	return [
		{
			id: "n_grad",
			name: "Gradient Descent",
			statement: "Iterative first-order optimization moving opposite the gradient ∇f(x).",
			aliases: ["梯度下降", "steepest descent"],
			courseIds: ["ml101"],
			canonicalKey: "gradient_descent",
			bearerEntity: "differentiable_objective",
			regime: ["smooth_objective"],
		},
		{
			id: "n_lagrange",
			name: "Lagrange Multiplier",
			statement: "Constrained extrema satisfy ∇f = λ∇g under constraint qualification.",
			aliases: ["拉格朗日乘子"],
			courseIds: ["math201"],
			canonicalKey: "lagrange_multiplier",
			bearerEntity: "constrained_optimization",
			regime: ["licq_holds"],
		},
		{
			id: "n_retired",
			name: "Legacy Gradient Note",
			statement: "Retired node about gradient descent.",
			aliases: [],
			courseIds: ["ml101"],
			retired: true,
		},
	];
}

function samplePassages(): IndexedPassageRecord[] {
	return [
		{
			id: "p_ml_1",
			courseId: "ml101",
			title: "Optimization Basics",
			text: "Gradient descent updates parameters along -η∇f(x) to minimize convex loss.",
		},
		{
			id: "p_ml_2",
			courseId: "ml101",
			title: "Momentum",
			text: "Polyak momentum accumulates an exponentially decayed velocity vector.",
		},
		{
			id: "p_math_1",
			courseId: "math201",
			title: "KKT Conditions",
			text: "Karush-Kuhn-Tucker generalizes Lagrange multipliers to inequality constraints.",
		},
	];
}

function sampleVectors(): VectorUpsertEntry[] {
	return [
		{ targetKind: "node", id: "n_grad", model: "nomic-v1", vector: [1, 0, 0, 0] },
		{ targetKind: "node", id: "n_lagrange", model: "nomic-v1", vector: [0, 1, 0, 0] },
		{ targetKind: "node", id: "n_retired", model: "nomic-v1", vector: [0.99, 0.01, 0, 0] },
		{ targetKind: "passage", id: "p_ml_1", model: "nomic-v1", vector: [0.95, 0.05, 0, 0] },
		{ targetKind: "passage", id: "p_ml_2", model: "nomic-v1", vector: [0.1, 0.9, 0, 0] },
		{ targetKind: "passage", id: "p_math_1", model: "nomic-v1", vector: [0, 1, 0, 0] },
	];
}

function sampleState(nodeId: string, stability = 4.5): DerivedNodeState {
	const base = createInitialDerivedNodeState(nodeId);
	return {
		...base,
		grounding: "derived_once",
		tier: 2,
		fsrs: { ...base.fsrs, stability, reps: 1, state: 2 },
	};
}

for (const level of [1, 2, 3] as const satisfies readonly DerivedIndexDriverLevel[]) {
	describe(`DerivedIndexPort (worker_threads, driver level ${level})`, () => {
		it(`indexes, searches nodes/passages with RRF, tracks watermarks, and rebuilds cleanly at level ${level}`, async () => {
			const indexDir = path.join(TMP_ROOT, `level-${level}`);
			const idx = createDerivedIndex({ indexDir, forceLevel: level });

			try {
				const initStatus = await idx.getStatus();
				assert.equal(initStatus.level, level);
				assert.equal(initStatus.ready, true);

				const syncRes = await idx.syncIncremental({
					nodes: sampleNodes(),
					passages: samplePassages(),
					nodeStates: [sampleState("n_grad", 6.2)],
					watermarks: [
						{
							ledgerName: "nodes.jsonl",
							byteOffset: 512,
							lineCount: 3,
							mtimeMs: 1700000000,
							updatedAt: "2026-10-01T00:00:00.000Z",
						},
					],
				});
				assert.deepEqual(syncRes, { nodesIndexed: 3, passagesIndexed: 3, statesUpdated: 1 });

				// Check missing vector targets before upsert.
				const missingBefore = await idx.getMissingVectorTargets("nomic-v1");
				assert.equal(missingBefore.length, 5); // 2 active nodes + 3 passages (retired node skipped)

				const vecCount = await idx.upsertVectors(sampleVectors());
				assert.equal(vecCount, 6);

				const missingAfter = await idx.getMissingVectorTargets("nomic-v1");
				assert.equal(missingAfter.length, 0);

				// Multilingual lexical + vector RRF search on nodes (excludes retired node by default).
				const zhHits = await idx.searchNodeCandidates({
					query: "梯度下降",
					queryVector: [1, 0, 0, 0],
					limit: 5,
				});
				assert.equal(zhHits[0]?.id, "n_grad");
				assert.equal(zhHits.some((h) => h.id === "n_retired"), false);

				// Course-scoped node search filters out unrelated courses.
				const mathHits = await idx.searchNodeCandidates({
					query: "∇",
					courseId: "math201",
					queryVector: [0, 1, 0, 0],
				});
				assert.equal(mathHits.length, 1);
				assert.equal(mathHits[0]?.id, "n_lagrange");

				// Passage two-stage search respects courseId scope + RRF fusion.
				const passageHits = await idx.searchPassageCandidates({
					query: "gradient optimization",
					courseId: "ml101",
					queryVector: [1, 0, 0, 0],
					prefilterLimit: 200,
					limit: 5,
				});
				assert.ok(passageHits.length >= 1);
				assert.equal(passageHits[0]?.id, "p_ml_1");
				assert.equal(passageHits.every((h) => h.courseId === "ml101"), true);

				// Cached DerivedNodeState delta upsert & read.
				await idx.upsertNodeStateDelta([sampleState("n_lagrange", 9.0)]);
				const cached = await idx.getCachedNodeStates(["n_grad", "n_lagrange"]);
				assert.equal(cached.n_grad?.fsrs.stability, 6.2);
				assert.equal(cached.n_lagrange?.fsrs.stability, 9.0);

				// Level 3 checks generational vectors.<gen>.bin cleanup (only latest generation remains).
				if (level === 3) {
					const bins = fs.readdirSync(indexDir).filter((f) => /^vectors\.\d+\.bin$/.test(f));
					assert.equal(bins.length, 1);
				}

				// Rebuild consistency after wiping index directory.
				await idx.close();
				fs.rmSync(indexDir, { recursive: true, force: true });

				const rebuiltIdx = createDerivedIndex({ indexDir, forceLevel: level });
				try {
					const rebuiltStatus = await rebuiltIdx.rebuildAll({
						nodes: sampleNodes(),
						passages: samplePassages(),
						nodeStates: [sampleState("n_grad", 6.2)],
						vectors: sampleVectors(),
						watermarks: [
							{
								ledgerName: "nodes.jsonl",
								byteOffset: 512,
								lineCount: 3,
								mtimeMs: 1700000000,
								updatedAt: "2026-10-01T00:00:00.000Z",
							},
						],
					});
					assert.equal(rebuiltStatus.nodeCount, 3);
					assert.equal(rebuiltStatus.passageCount, 3);
					assert.equal(rebuiltStatus.watermarks["nodes.jsonl"]?.lineCount, 3);
					const postRebuildHits = await rebuiltIdx.searchNodeCandidates({ query: "Lagrange" });
					assert.equal(postRebuildHits[0]?.id, "n_lagrange");
				} finally {
					await rebuiltIdx.close();
				}
			} finally {
				await idx.close();
			}
		});
	});
}

describe("DerivedIndexPort resilience, two-stage cap, and lock-free reads", () => {
	it("recovers cleanly when derived.sqlite is corrupted", async () => {
		const indexDir = path.join(TMP_ROOT, "corrupt-sqlite");
		const sqlitePath = path.join(indexDir, "derived.sqlite");
		fs.mkdirSync(indexDir, { recursive: true });
		fs.writeFileSync(sqlitePath, "NOT_A_VALID_SQLITE_HEADER_BYTES", "utf-8");

		const idx = createDerivedIndex({ indexDir, derivedSqlite: sqlitePath, forceLevel: 1 });
		try {
			const status = await idx.getStatus();
			assert.equal(status.ready, true);
			assert.equal(status.nodeCount, 0);
			await idx.syncIncremental({ nodes: sampleNodes() });
			const hits = await idx.searchNodeCandidates({ query: "gradient" });
			assert.equal(hits[0]?.id, "n_grad");
		} finally {
			await idx.close();
		}
	});

	it("does not block concurrent index reads behind withLedgerWriteLock", async () => {
		const indexDir = path.join(TMP_ROOT, "concurrent-reads");
		const idx = createDerivedIndex({ indexDir, forceLevel: 1 });
		try {
			await idx.syncIncremental({ nodes: sampleNodes() });

			let writeFinished = false;
			let readResolvedWhileWriteHeld = false;

			const writePromise = withLedgerWriteLock(async () => {
				await new Promise((r) => setTimeout(r, 80));
				writeFinished = true;
			});

			const hits = await idx.searchNodeCandidates({ query: "gradient" });
			readResolvedWhileWriteHeld = !writeFinished;

			await writePromise;
			assert.equal(hits[0]?.id, "n_grad");
			assert.equal(readResolvedWhileWriteHeld, true);
		} finally {
			await idx.close();
		}
	});

	it("caps Stage-1 passage prefilter at 200 candidates in Level 3 before vector rerank", async () => {
		const indexDir = path.join(TMP_ROOT, "stage1-cap");
		const idx = createDerivedIndex({ indexDir, forceLevel: 3 });
		try {
			const manyPassages: IndexedPassageRecord[] = [];
			const manyVectors: VectorUpsertEntry[] = [];
			for (let i = 0; i < 230; i++) {
				const id = `p_${String(i).padStart(3, "0")}`;
				manyPassages.push({
					id,
					courseId: "c1",
					text: i < 210 ? `eigenvalue decomposition step ${i}` : "unrelated topic",
				});
				manyVectors.push({
					targetKind: "passage",
					id,
					model: "nomic-v1",
					vector: i === 225 ? [1, 0] : [0.5, 0.5],
				});
			}
			await idx.rebuildAll({
				nodes: [],
				passages: manyPassages,
				nodeStates: [],
				vectors: manyVectors,
			});

			// Passage p_225 has highest vector similarity [1,0] but zero lexical overlap,
			// so strict two-stage retrieval must never retrieve or scan it.
			const hits = await idx.searchPassageCandidates({
				query: "eigenvalue",
				courseId: "c1",
				prefilterLimit: 500, // clamped internally to 200
				limit: 10,
				queryVector: [1, 0],
			});
			assert.equal(hits.length, 10);
			assert.equal(hits.some((h) => h.id === "p_225"), false);
		} finally {
			await idx.close();
		}
	});
});

describe("LlamaEmbedClient", () => {
	it("batches embedding calls through injectable transport and reports availability", async () => {
		const batches: string[][] = [];
		const client = createLlamaEmbedClient({
			endpointUrl: "http://127.0.0.1:8080",
			defaultBatchSize: 2,
			transport: {
				async checkHealth() {
					return true;
				},
				async embedBatch(_url, texts) {
					batches.push([...texts]);
					return texts.map((_, i) => new Float32Array([i + 1, 0]));
				},
			},
		});

		assert.equal(await client.isAvailable(), true);
		const vectors = await client.embedTexts(["a", "b", "c"]);
		assert.equal(vectors.length, 3);
		assert.deepEqual(batches, [["a", "b"], ["c"]]);
		await client.dispose();
	});

	it("returns unavailable when no endpoint or /data/llama.cpp binary is configured", async () => {
		const client = createLlamaEmbedClient({
			serverBinaryPath: path.join(TMP_ROOT, "missing-llama-server"),
			modelPath: path.join(TMP_ROOT, "missing-model.gguf"),
		});
		assert.equal(await client.isAvailable(), false);
		await assert.rejects(() => client.embedTexts(["hello"]), /not available/i);
	});
});

describe("derived-index worker — packaged layout", () => {
	it("boots from the traced source tree inside a type:module scope", async () => {
		// The desktop/standalone payload ships the worker as source (TypeScript,
		// type stripping) next to a `"type": "module"` package.json — the
		// Turbopack asset copy under CommonJS `.next/` cannot load (2026-12-11).
		const root = path.join(TMP_ROOT, "packaged-layout");
		const closure = [
			"src/store/derived-index/worker.ts",
			"src/store/derived-index/fallback-driver.ts",
			"src/store/derived-index/sqlite-driver.ts",
			"src/store/atomic-write.ts",
			"src/core/search/bm25.ts",
			"src/core/search/rrf.ts",
			"src/core/search/tokenize.ts",
		];
		for (const file of closure) {
			const target = path.join(root, file);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.copyFileSync(path.join(process.cwd(), file), target);
		}
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({ name: "packaged-layout", type: "module" }),
		);

		const previousCwd = process.cwd();
		process.chdir(root);
		const index = createDerivedIndex({ indexDir: path.join(root, "index") });
		try {
			const status = await index.getStatus();
			assert.equal(status.ready, true);
		} finally {
			await index.close();
			process.chdir(previousCwd);
		}
	});
});
