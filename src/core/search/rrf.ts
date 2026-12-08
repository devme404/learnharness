/**
 * Pure Reciprocal Rank Fusion (RRF) & vector cosine similarity helpers
 * (Cognitive Harness 2.0, §2.3 & §4.2).
 */

export interface RankedCandidate {
	id: string;
	score?: number;
}

export interface RrfRankingInput {
	items: ReadonlyArray<RankedCandidate>;
	weight?: number;
	name?: string;
}

export interface RrfOptions {
	/** RRF smoothing constant k (default: 60). */
	k?: number;
	limit?: number;
}

export interface RrfHit {
	id: string;
	rrfScore: number;
	/** 1-based rank in each input ranking list (undefined if absent). */
	ranks: Record<string, number>;
}

/**
 * Computes cosine similarity between two equal-length numeric/Float32 vectors.
 * Returns 0 for empty, mismatched, or zero-norm vectors.
 */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
	const len = Math.min(a.length, b.length);
	if (len === 0 || a.length !== b.length) return 0;

	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i++) {
		const va = a[i]!;
		const vb = b[i]!;
		dot += va * vb;
		normA += va * va;
		normB += vb * vb;
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	if (denom === 0 || !Number.isFinite(denom)) return 0;
	return dot / denom;
}

/**
 * Ranks items by cosine similarity against `queryVector`.
 */
export function rankByCosine<T extends { id: string; vector: ArrayLike<number> }>(
	queryVector: ArrayLike<number>,
	items: readonly T[],
	limit?: number,
): Array<{ id: string; score: number }> {
	const hits: Array<{ id: string; score: number }> = [];
	for (const item of items) {
		const score = cosineSimilarity(queryVector, item.vector);
		if (Number.isFinite(score)) {
			hits.push({ id: item.id, score });
		}
	}
	hits.sort((a, b) =>
		b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
	);
	return typeof limit === "number" && limit >= 0 ? hits.slice(0, limit) : hits;
}

/**
 * Fuses multiple ordered rankings via Reciprocal Rank Fusion:
 * `score(d) = sum_r weight_r / (k + rank_r(d))` with 1-based ranks.
 */
export function reciprocalRankFusion(
	rankings: ReadonlyArray<RrfRankingInput>,
	options: RrfOptions = {},
): RrfHit[] {
	const k = options.k ?? 60;
	const scores = new Map<string, number>();
	const ranksById = new Map<string, Record<string, number>>();

	rankings.forEach((ranking, listIdx) => {
		const weight = ranking.weight ?? 1;
		const name = ranking.name ?? `list_${listIdx}`;
		const seenInList = new Set<string>();

		let rank = 0;
		for (const item of ranking.items) {
			if (seenInList.has(item.id)) continue;
			seenInList.add(item.id);
			rank += 1;

			const contribution = weight / (k + rank);
			scores.set(item.id, (scores.get(item.id) ?? 0) + contribution);

			let rankRecord = ranksById.get(item.id);
			if (!rankRecord) {
				rankRecord = {};
				ranksById.set(item.id, rankRecord);
			}
			rankRecord[name] = rank;
		}
	});

	const fused: RrfHit[] = [...scores.entries()].map(([id, rrfScore]) => ({
		id,
		rrfScore,
		ranks: ranksById.get(id) ?? {},
	}));

	fused.sort((a, b) =>
		b.rrfScore !== a.rrfScore
			? b.rrfScore - a.rrfScore
			: a.id < b.id
				? -1
				: a.id > b.id
					? 1
					: 0,
	);

	return typeof options.limit === "number" && options.limit >= 0
		? fused.slice(0, options.limit)
		: fused;
}

/**
 * Convenience RRF fusion specifically for BM25 lexical rankings + vector cosine rankings.
 */
export function fuseBm25AndVectorRankings(
	bm25Hits: ReadonlyArray<RankedCandidate>,
	vectorHits: ReadonlyArray<RankedCandidate>,
	options: RrfOptions & { bm25Weight?: number; vectorWeight?: number } = {},
): RrfHit[] {
	return reciprocalRankFusion(
		[
			{ name: "bm25", items: bm25Hits, weight: options.bm25Weight ?? 1 },
			{ name: "vector", items: vectorHits, weight: options.vectorWeight ?? 1 },
		],
		options,
	);
}
