/**
 * Exact-quote hard verification against sycophancy & verbosity bias
 * (Cognitive Harness 2.0, §4 & §5.1).
 *
 * Pure, browser-safe verification for `auditPerEssentialClaim`:
 *  - Exempts `evidenceSource === "image"` from text-substring downgrading
 *    (while still intercepting `"NO_EVIDENCE"`).
 *  - Strips LaTeX delimiters/commands (`$`, `\`, `{}`, `^`), normalizes
 *    fullwidth/halfwidth characters (NFKC) and punctuation, splits anchor
 *    fragments on `...`, and accepts voice-dictation typo matching at
 *    bigram coverage >= 0.75.
 *  - Hard-intercepts `"NO_EVIDENCE"` or fabricated quotes with no substantial
 *    overlap and downgrades them to `missing` (`bypassed`).
 */

import type { AttributionStatus, ErrorKind } from "../contracts/epistemic.ts";

export type EvidenceSource = "text" | "image" | "dictation" | "code";
export type ClaimAuditStatus = "met" | "partial" | "missing";

export interface ClaimAuditItem {
	claimId?: string;
	claim: string;
	status: ClaimAuditStatus;
	exactQuote: string;
	evidenceSource?: EvidenceSource;
}

export interface VerifiedClaimAuditItem extends ClaimAuditItem {
	originalStatus: ClaimAuditStatus;
	verifiedStatus: ClaimAuditStatus;
	downgraded: boolean;
	downgradeReason?: "no_evidence_sentinel" | "empty_quote" | "quote_not_found";
	matchScore: number;
	exemptedByImage: boolean;
}

export interface ExactQuoteOptions {
	/** Minimum character bigram coverage in [0, 1] for fuzzy/dictation match. Defaults to 0.75. */
	minBigramCoverage?: number;
}

export interface ExactQuoteVerificationResult {
	claims: VerifiedClaimAuditItem[];
	allMet: boolean;
	anyDowngraded: boolean;
	downgradedCount: number;
	recommendedAttributionStatus: AttributionStatus;
	recommendedErrorKind?: ErrorKind;
}

const DEFAULT_MIN_BIGRAM_COVERAGE = 0.75;
const STRIPPED_LATEX_COMMANDS =
	/\\(?:d?t?frac|left|right|text|mathrm|mathbf|mathit|mathsf|mathtt|mathcal|operatorname|boldsymbol|substack|displaystyle|textstyle)\b/g;

/**
 * Strips LaTeX delimiters/commands (`$`, `\`, `{}`, `^`), normalizes
 * fullwidth/halfwidth Unicode forms (NFKC), and normalizes punctuation to spaces.
 */
export function normalizeForQuoteMatch(raw: string): string {
	let text = raw.normalize("NFKC");
	// Remove math delimiters while keeping inner expressions.
	text = text.replace(/\$\$/g, " ").replace(/\$/g, " ");
	text = text.replace(/\\\[|\\\]|\\\(|\\\)/g, " ");
	// Strip structural LaTeX commands before stripping backslash/braces/carets.
	text = text.replace(STRIPPED_LATEX_COMMANDS, " ");
	// Strip remaining LaTeX command backslashes, braces, and exponent carets.
	text = text.replace(/[\\{}^]/g, " ");
	// Normalize common CJK and ASCII punctuation to spaces (keep math/word characters).
	text = text.replace(
		/[.,;:!?'"`~()[\]/\-_|<>·•、。，；：！？‘’“”（）【】《》—…]/g,
		" ",
	);
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Splits an `exactQuote` string on ellipsis anchors (`...` or `…`) into
 * normalized non-empty fragments.
 */
export function splitQuoteAnchors(exactQuote: string): string[] {
	return exactQuote
		.split(/\.\.\.+|…+/)
		.map((part) => normalizeForQuoteMatch(part))
		.filter((part) => part.length > 0);
}

function buildBigramCounts(compact: string): Map<string, number> {
	const counts = new Map<string, number>();
	for (let i = 0; i < compact.length - 1; i++) {
		const bg = compact.slice(i, i + 2);
		counts.set(bg, (counts.get(bg) ?? 0) + 1);
	}
	return counts;
}

/**
 * Computes character bigram coverage of `segment` inside `submission`
 * in [0, 1] after collapsing whitespace.
 */
export function computeBigramCoverage(
	normalizedSubmission: string,
	normalizedSegment: string,
): number {
	const compactSub = normalizedSubmission.replace(/\s+/g, "");
	const compactSeg = normalizedSegment.replace(/\s+/g, "");
	if (compactSeg.length === 0) return 0;
	if (compactSub.length === 0) return 0;

	if (normalizedSubmission.includes(normalizedSegment) || compactSub.includes(compactSeg)) {
		return 1;
	}

	if (compactSeg.length === 1) {
		return compactSub.includes(compactSeg) ? 1 : 0;
	}

	const subBigrams = buildBigramCounts(compactSub);
	const segBigrams = buildBigramCounts(compactSeg);
	let totalSegBigrams = 0;
	let matchedBigrams = 0;

	for (const [bg, segCount] of segBigrams.entries()) {
		totalSegBigrams += segCount;
		const subCount = subBigrams.get(bg) ?? 0;
		matchedBigrams += Math.min(segCount, subCount);
	}

	return totalSegBigrams > 0 ? matchedBigrams / totalSegBigrams : 0;
}

function isNoEvidenceSentinel(rawQuote: string): boolean {
	const trimmed = rawQuote.trim().toUpperCase();
	return trimmed === "NO_EVIDENCE" || trimmed === "NO EVIDENCE";
}

/**
 * Verifies every claim audit item against `learnerSubmission`, downgrading
 * fabricated or `NO_EVIDENCE` `"met"`/`"partial"` claims to `"missing"` while
 * exempting `evidenceSource === "image"` from text-substring downgrades.
 */
export function verifyExactQuotes(
	learnerSubmission: string,
	auditPerClaim: ReadonlyArray<ClaimAuditItem>,
	options: ExactQuoteOptions = {},
): ExactQuoteVerificationResult {
	const threshold = Math.min(1, Math.max(0, options.minBigramCoverage ?? DEFAULT_MIN_BIGRAM_COVERAGE));
	const normalizedSubmission = normalizeForQuoteMatch(learnerSubmission);

	const claims: VerifiedClaimAuditItem[] = [];
	let downgradedCount = 0;

	for (const item of auditPerClaim) {
		const originalStatus = item.status;
		const rawQuote = typeof item.exactQuote === "string" ? item.exactQuote : "";

		// Hard-intercept explicit NO_EVIDENCE sentinel regardless of source.
		if (originalStatus !== "missing" && isNoEvidenceSentinel(rawQuote)) {
			downgradedCount += 1;
			claims.push({
				...item,
				originalStatus,
				verifiedStatus: "missing",
				downgraded: true,
				downgradeReason: "no_evidence_sentinel",
				matchScore: 0,
				exemptedByImage: false,
			});
			continue;
		}

		if (item.evidenceSource === "image") {
			claims.push({
				...item,
				originalStatus,
				verifiedStatus: originalStatus,
				downgraded: false,
				matchScore: originalStatus === "missing" ? 0 : 1,
				exemptedByImage: true,
			});
			continue;
		}

		if (originalStatus === "missing") {
			claims.push({
				...item,
				originalStatus,
				verifiedStatus: "missing",
				downgraded: false,
				matchScore: 0,
				exemptedByImage: false,
			});
			continue;
		}

		const segments = splitQuoteAnchors(rawQuote);
		if (segments.length === 0) {
			downgradedCount += 1;
			claims.push({
				...item,
				originalStatus,
				verifiedStatus: "missing",
				downgraded: true,
				downgradeReason: "empty_quote",
				matchScore: 0,
				exemptedByImage: false,
			});
			continue;
		}

		let minScore = 1;
		for (const segment of segments) {
			const score = computeBigramCoverage(normalizedSubmission, segment);
			if (score < minScore) minScore = score;
		}

		if (minScore >= threshold) {
			claims.push({
				...item,
				originalStatus,
				verifiedStatus: originalStatus,
				downgraded: false,
				matchScore: minScore,
				exemptedByImage: false,
			});
		} else {
			downgradedCount += 1;
			claims.push({
				...item,
				originalStatus,
				verifiedStatus: "missing",
				downgraded: true,
				downgradeReason: "quote_not_found",
				matchScore: minScore,
				exemptedByImage: false,
			});
		}
	}

	const anyDowngraded = downgradedCount > 0;
	const allMet = claims.length > 0 && claims.every((c) => c.verifiedStatus === "met");
	const anyDemonstrated = claims.some((c) => c.verifiedStatus === "met" || c.verifiedStatus === "partial");

	let recommendedAttributionStatus: AttributionStatus;
	let recommendedErrorKind: ErrorKind | undefined;

	if (anyDowngraded) {
		recommendedAttributionStatus = "bypassed";
		recommendedErrorKind = "structural";
	} else if (claims.length === 0 || allMet) {
		recommendedAttributionStatus = "demonstrated";
	} else if (anyDemonstrated) {
		recommendedAttributionStatus = "bypassed";
	} else {
		recommendedAttributionStatus = "failed";
	}

	return {
		claims,
		allMet,
		anyDowngraded,
		downgradedCount,
		recommendedAttributionStatus,
		...(recommendedErrorKind ? { recommendedErrorKind } : {}),
	};
}
