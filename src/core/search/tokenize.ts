/**
 * Multilingual tokenizer using `Intl.Segmenter` (Cognitive Harness 2.0, §2.3 & §4.2).
 *
 * - Normalizes via NFKC + lowercase.
 * - Uses `Intl.Segmenter("zh", { granularity: "word" })` for CJK word segmentation
 *   and supplements contiguous CJK spans (length >= 3 or multi-piece segments) with
 *   overlapping CJK bi-grams for high recall across compound Chinese terms.
 * - Preserves lowercase English/Greek/Unicode word tokens and non-ASCII math symbols.
 * - Retains negation words ("not", "no", "never", "without", "non", "不", "非", etc.)
 *   while filtering common English function stop words.
 */

export const ENGLISH_STOP_WORDS: ReadonlySet<string> = new Set(
	(
		"a an the and or of to in on at by for from with as is are was were be been being " +
		"it its this that these those which who whose their them they we our you your " +
		"can could may might must will would should has have had does do did " +
		"such than then when where each every any all also into through"
	).split(" "),
);

export interface TokenizeOptions {
	/** Emit overlapping CJK bi-grams on multi-character CJK runs (default: true). */
	includeCjkBigrams?: boolean;
	/** Preserve non-ASCII mathematical operator/arrow symbols as tokens (default: true). */
	includeMathSymbols?: boolean;
	/** Filter common English function stop words (default: true). */
	filterEnglishStopWords?: boolean;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const PURE_CJK_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;
const WORD_CHARS_RE = /[\p{L}\p{N}]+/gu;
const NON_ASCII_MATH_SYMBOL_RE = /[\p{Sm}\u2190-\u21FF\u2200-\u22FF\u27C0-\u27EF\u2980-\u2AFF]/gu;

const wordSegmenter: Intl.Segmenter | null =
	typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
		? new Intl.Segmenter("zh", { granularity: "word" })
		: null;

function flushCjkRun(
	run: string,
	runSegments: string[],
	includeBigrams: boolean,
	out: string[],
): void {
	if (!includeBigrams || run.length < 2) return;
	if (run.length < 3 && runSegments.length <= 1) return;

	const segmentSet = new Set(runSegments);
	for (let i = 0; i <= run.length - 2; i++) {
		const bigram = run.slice(i, i + 2);
		if (!segmentSet.has(bigram)) {
			out.push(bigram);
		}
	}
}

function emitNonCjkToken(
	piece: string,
	filterStopWords: boolean,
	out: string[],
): void {
	const words = piece.match(WORD_CHARS_RE);
	if (!words) return;
	for (const word of words) {
		if (filterStopWords && ENGLISH_STOP_WORDS.has(word)) continue;
		out.push(word);
	}
}

function emitMathSymbols(segment: string, out: string[]): void {
	const matches = segment.match(NON_ASCII_MATH_SYMBOL_RE);
	if (!matches) return;
	for (const sym of matches) {
		// Keep ASCII operators (*, +, =, <, >) ignored as punctuation; preserve Unicode math symbols.
		if (sym.charCodeAt(0) >= 0x80) {
			out.push(sym);
		}
	}
}

/**
 * Tokenizes multilingual (Chinese, English, Greek, math symbols) text into
 * normalized search terms using `Intl.Segmenter`.
 */
export function tokenizeMultilingual(
	text: string,
	options: TokenizeOptions = {},
): string[] {
	if (!text) return [];
	const includeBigrams = options.includeCjkBigrams ?? true;
	const includeMathSymbols = options.includeMathSymbols ?? true;
	const filterStopWords = options.filterEnglishStopWords ?? true;

	const normalized = text.normalize("NFKC").toLowerCase();
	const out: string[] = [];

	if (!wordSegmenter) {
		for (const word of normalized.match(WORD_CHARS_RE) ?? []) {
			if (filterStopWords && ENGLISH_STOP_WORDS.has(word)) continue;
			out.push(word);
		}
		if (includeMathSymbols) emitMathSymbols(normalized, out);
		return out;
	}

	let cjkRun = "";
	let cjkRunSegments: string[] = [];

	for (const seg of wordSegmenter.segment(normalized)) {
		const raw = seg.segment;
		if (!seg.isWordLike) {
			flushCjkRun(cjkRun, cjkRunSegments, includeBigrams, out);
			cjkRun = "";
			cjkRunSegments = [];
			if (includeMathSymbols) emitMathSymbols(raw, out);
			continue;
		}

		if (PURE_CJK_RE.test(raw)) {
			out.push(raw);
			cjkRun += raw;
			cjkRunSegments.push(raw);
			continue;
		}

		if (CJK_CHAR_RE.test(raw)) {
			// Rare mixed CJK+ASCII word-like chunk: split into CJK vs non-CJK runs.
			const parts = raw.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}]+/gu) ?? [];
			for (const part of parts) {
				if (PURE_CJK_RE.test(part)) {
					out.push(part);
					cjkRun += part;
					cjkRunSegments.push(part);
				} else {
					flushCjkRun(cjkRun, cjkRunSegments, includeBigrams, out);
					cjkRun = "";
					cjkRunSegments = [];
					emitNonCjkToken(part, filterStopWords, out);
				}
			}
			continue;
		}

		flushCjkRun(cjkRun, cjkRunSegments, includeBigrams, out);
		cjkRun = "";
		cjkRunSegments = [];
		emitNonCjkToken(raw, filterStopWords, out);
	}

	flushCjkRun(cjkRun, cjkRunSegments, includeBigrams, out);
	return out;
}
