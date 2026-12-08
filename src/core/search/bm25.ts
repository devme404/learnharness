/**
 * Pure Okapi BM25 retrieval over multilingual tokenized documents (Cognitive Harness 2.0, §2.3).
 */

import { tokenizeMultilingual, type TokenizeOptions } from "./tokenize.ts";

export interface Bm25Options {
	k1?: number;
	b?: number;
	tokenizeOptions?: TokenizeOptions;
}

export interface Bm25Hit<T = unknown> {
	id: string;
	item: T;
	score: number;
}

interface IndexedText {
	terms: Map<string, number>;
	length: number;
}

function indexText(text: string, tokenizeOptions?: TokenizeOptions): IndexedText {
	const tokens = tokenizeMultilingual(text, tokenizeOptions);
	const terms = new Map<string, number>();
	for (const token of tokens) {
		terms.set(token, (terms.get(token) ?? 0) + 1);
	}
	return { terms, length: tokens.length };
}

/**
 * Builds an immutable in-memory multilingual BM25 index.
 * Document frequency counts unique items (never inflated across multiple fields/aliases).
 */
export function createBm25Index<T extends { id: string }>(
	items: readonly T[],
	getSearchTexts: (item: T) => string | readonly string[],
	options: Bm25Options = {},
): {
	search(query: string, limit?: number): Bm25Hit<T>[];
} {
	const k1 = options.k1 ?? 1.2;
	const b = options.b ?? 0.75;

	const indexed = items.map((item) => {
		const raw = getSearchTexts(item);
		const texts = typeof raw === "string" ? [raw] : raw;
		return {
			item,
			variants: texts.map((t) => indexText(t, options.tokenizeOptions)),
		};
	});

	const df = new Map<string, number>();
	let totalLength = 0;
	let variantCount = 0;

	for (const entry of indexed) {
		const itemTerms = new Set<string>();
		for (const variant of entry.variants) {
			totalLength += variant.length;
			variantCount += 1;
			for (const term of variant.terms.keys()) itemTerms.add(term);
		}
		for (const term of itemTerms) {
			df.set(term, (df.get(term) ?? 0) + 1);
		}
	}

	const avgLen = variantCount > 0 ? totalLength / variantCount : 1;
	const docCount = indexed.length;

	return {
		search(query: string, limit?: number): Bm25Hit<T>[] {
			const queryTerms = new Set(tokenizeMultilingual(query, options.tokenizeOptions));
			if (queryTerms.size === 0 || docCount === 0) return [];

			const hits: Bm25Hit<T>[] = [];
			for (const entry of indexed) {
				let bestScore = 0;
				for (const variant of entry.variants) {
					let score = 0;
					for (const term of queryTerms) {
						const tf = variant.terms.get(term) ?? 0;
						if (tf === 0) continue;
						const docFreq = df.get(term) ?? 0;
						const idf = Math.log(1 + (docCount - docFreq + 0.5) / (docFreq + 0.5));
						const denom = tf + k1 * (1 - b + b * (variant.length / avgLen));
						score += idf * ((tf * (k1 + 1)) / denom);
					}
					if (score > bestScore) bestScore = score;
				}
				if (bestScore > 0) {
					hits.push({ id: entry.item.id, item: entry.item, score: bestScore });
				}
			}

			hits.sort((a, bHit) =>
				bHit.score !== a.score
					? bHit.score - a.score
					: a.id < bHit.id
						? -1
						: a.id > bHit.id
							? 1
							: 0,
			);

			return typeof limit === "number" && limit >= 0 ? hits.slice(0, limit) : hits;
		},
	};
}

/**
 * Stateless convenience helper for one-shot BM25 ranking over `{ id, text }` items.
 */
export function rankBm25<T extends { id: string; text: string }>(
	docs: readonly T[],
	query: string,
	options: Bm25Options & { limit?: number } = {},
): Bm25Hit<T>[] {
	const index = createBm25Index(docs, (doc) => doc.text, options);
	return index.search(query, options.limit);
}
