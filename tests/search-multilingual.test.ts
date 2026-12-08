import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import { createPropositionCandidateSearch } from "../src/core/proposition-candidates.ts";
import {
	cosineSimilarity,
	createBm25Index,
	fuseBm25AndVectorRankings,
	rankBm25,
	rankByCosine,
	reciprocalRankFusion,
	tokenizeMultilingual,
} from "../src/core/search/index.ts";

describe("multilingual Intl.Segmenter tokenization, BM25, RRF, and candidate search", () => {
	it("segments Chinese words with CJK bi-grams while keeping negation and math symbols", () => {
		const tokens = tokenizeMultilingual("傅里叶变换与Laplace变换 ∀x∈ℝ, not linear");
		assert.ok(tokens.includes("变换"));
		assert.ok(tokens.includes("傅里"));
		assert.ok(tokens.includes("里叶"));
		assert.ok(tokens.includes("laplace"));
		assert.ok(tokens.includes("∀"));
		assert.ok(tokens.includes("∈"));
		assert.ok(tokens.includes("not"));
		assert.ok(tokens.includes("linear"));

		// Filters common English stop words while keeping Chinese negation
		assert.deepEqual(tokenizeMultilingual("the and of in"), []);
		assert.ok(tokenizeMultilingual("不可微函数").includes("不可"));
		assert.ok(tokenizeMultilingual("函数不连续").includes("不"));
	});

	it("ranks multilingual documents via BM25 accurately", () => {
		const docs = [
			{ id: "d_ft", text: "Fourier Transform 傅里叶变换 decomposes signals into frequency components." },
			{ id: "d_pde", text: "Partial Differential Equations 偏微分方程 describe multi-variable rates." },
			{ id: "d_tri", text: "Triangle inequality 三角不等式 holds in every metric space." },
		];

		const zhHits = rankBm25(docs, "傅里叶");
		assert.equal(zhHits[0]!.id, "d_ft");

		const pdeHits = rankBm25(docs, "微分方程");
		assert.equal(pdeHits[0]!.id, "d_pde");

		const index = createBm25Index(docs, (d) => d.text);
		assert.equal(index.search("三角不等式 metric")[0]!.id, "d_tri");
	});

	it("computes cosine similarity and RRF fusion across BM25 and vector rankings", () => {
		assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-9);
		assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
		assert.equal(cosineSimilarity([], []), 0);

		const vectorRanks = rankByCosine([1, 0], [
			{ id: "n_a", vector: new Float32Array([0.9, 0.1]) },
			{ id: "n_b", vector: new Float32Array([0.6, 0.8]) },
			{ id: "n_c", vector: new Float32Array([0.1, 0.99]) },
		]);
		assert.equal(vectorRanks[0]!.id, "n_a");

		const bm25Ranks = [
			{ id: "n_b", score: 4.5 },
			{ id: "n_a", score: 4.2 },
			{ id: "n_d", score: 3.1 },
		];
		const fused = fuseBm25AndVectorRankings(bm25Ranks, vectorRanks);
		// n_a (rank 2 + rank 1) and n_b (rank 1 + rank 2) tie at top above single-list n_c and n_d.
		assert.deepEqual(new Set(fused.slice(0, 2).map((h) => h.id)), new Set(["n_a", "n_b"]));
		assert.equal(fused[0]!.id, "n_a"); // deterministic id tie-break

		const rrfCustom = reciprocalRankFusion(
			[
				{ name: "lexical", items: [{ id: "x" }, { id: "y" }], weight: 2 },
				{ name: "semantic", items: [{ id: "y" }, { id: "x" }], weight: 1 },
			],
			{ k: 10 },
		);
		assert.equal(rrfCustom[0]!.id, "x");
		assert.equal(rrfCustom[0]!.ranks.lexical, 1);
		assert.equal(rrfCustom[0]!.ranks.semantic, 2);
	});

	it("integrates Intl.Segmenter into propositionCandidateSearch for Chinese aliases", () => {
		const nodes: GraphNode[] = [
			{
				id: "n_lock",
				name: "Lock Ordering",
				statement: "Acquiring mutexes in a global total order prevents deadlock.",
				aliases: ["全局加锁顺序防止死锁"],
				createdAt: "2026-01-01T00:00:00Z",
				provenance: [{ chatId: "c1", messageId: "" }],
			},
			{
				id: "n_other",
				name: "Cache Coherence",
				statement: "MESI protocol keeps multi-core L1 caches consistent.",
				aliases: ["缓存一致性协议"],
				createdAt: "2026-01-01T00:00:00Z",
				provenance: [{ chatId: "c1", messageId: "" }],
			},
		];

		const search = createPropositionCandidateSearch(nodes);
		const hits = search({ id: "p1", name: "", statement: "防止死锁与加锁顺序", aliases: [] });
		assert.equal(hits[0]!.node.id, "n_lock");
		assert.equal(hits[0]!.matchedAlias, "全局加锁顺序防止死锁");
	});
});
