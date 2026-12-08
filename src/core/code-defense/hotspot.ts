/**
 * Hotspot scoring & question-mode routing for Code Defense (Cognitive Harness 2.0, §6.2).
 *
 * Scores candidate diff entries deterministically, selects strictly Top-1
 * (plus at most 1 strongly coupled companion symbol), and routes to the highest-
 * leverage oral verification question mode. Pure functions — zero IO.
 */

import type { RecurringErrorEntry } from "../contracts/epistemic.ts";
import {
	detectSensitivePrimitives,
	effectiveChangedLineCount,
	type SensitivePrimitive,
} from "./filter.ts";
import { extractIdentifierCandidates, extractSymbolFromHeaderLine } from "./slicer.ts";

export type CodeDefenseQuestionMode =
	| "counterfactual_mutation"
	| "interleaving_walkthrough"
	| "adversarial_input"
	| "constraint_justification";

export type HotspotScoreFactor =
	| "one_shot_large_complex_commit"
	| "bypass_after_failures"
	| "sensitive_primitive"
	| "recurring_error_match";

export interface TestTelemetryRecord {
	projectId?: string;
	command?: string;
	exitCode: number;
	passed: boolean;
	/** Consecutive failing attempts observed before the latest passing run. */
	attemptsBeforePass: number;
	/** Excerpt of the most recent failing run (truncated to <= 8 KiB). */
	lastFailureExcerpt?: string;
	/** True when failure output matched ASan/TSan/UBSan/MSan/panic/race markers. */
	sanitizerDetected?: boolean;
	/** Optional commit SHA already correlated with this telemetry record. */
	commitSha?: string;
	updatedAt?: string;
}

export interface HotspotDiffEntry {
	filePath: string;
	symbolName?: string;
	hunkHeader?: string;
	diffText: string;
	addedLines: number;
	removedLines: number;
	nonWhitespaceAddedLines?: number;
	nonWhitespaceRemovedLines?: number;
}

export interface HotspotCandidate<T extends HotspotDiffEntry = HotspotDiffEntry> {
	entry: T;
	symbolName: string;
	filePath: string;
	score: number;
	factors: HotspotScoreFactor[];
	matchedPrimitives: SensitivePrimitive[];
	matchedRecurringErrorIds: string[];
	effectiveChangedLines: number;
	identifiers: string[];
	recommendedMode: CodeDefenseQuestionMode;
}

export interface HotspotSelectionResult<T extends HotspotDiffEntry = HotspotDiffEntry> {
	selected: HotspotCandidate<T>[];
	allScored: HotspotCandidate<T>[];
	questionMode: CodeDefenseQuestionMode | null;
	rationale: string;
}

const SANITIZER_PATTERN =
	/\b(AddressSanitizer|ThreadSanitizer|UndefinedBehaviorSanitizer|MemorySanitizer|LeakSanitizer|ASan|TSan|UBSan|MSan|data race|use-after-free|heap-buffer-overflow|segmentation fault|SIGSEGV|panic)\b/i;

const COMPLEX_LOGIC_PATTERN =
	/\b(if|else|for|while|switch|case|match|try|catch|finally|async|await|always|always_ff|always_comb|lock|unlock|spawn|fork)\b|(&&|\|\||\?[^?]|<=|>=|=>)/g;

function inferSymbolName(entry: HotspotDiffEntry): string {
	if (entry.symbolName && entry.symbolName.trim().length > 0) {
		return entry.symbolName.trim();
	}
	if (entry.hunkHeader) {
		const m = entry.hunkHeader.match(/@@[^@]*@@\s*(.+)$/);
		if (m?.[1]) {
			const cleaned = m[1].trim();
			const extracted = extractSymbolFromHeaderLine(cleaned);
			if (extracted) return extracted;
			const fnMatch = cleaned.match(/^(?:macromodule|module|\.subckt)\s+([A-Za-z0-9_.$:-]+)/i);
			if (fnMatch?.[1]) return fnMatch[1];
			if (cleaned.length > 0) return cleaned.slice(0, 64);
		}
	}
	const candidates = extractIdentifierCandidates(entry.diffText, 1);
	if (candidates[0]) return candidates[0];
	return entry.filePath.split("/").pop() || entry.filePath;
}

function hasComplexLogic(diffText: string): boolean {
	if (!diffText) return false;
	const changedLines = diffText
		.split(/\r?\n/)
		.filter((l) => l.startsWith("+") || l.startsWith("-"))
		.map((l) => l.slice(1));
	const sample = changedLines.length > 0 ? changedLines.join("\n") : diffText;
	const matches = sample.match(COMPLEX_LOGIC_PATTERN);
	return (matches?.length ?? 0) >= 2;
}

function normalizeTelemetryList(
	telemetry?: TestTelemetryRecord | ReadonlyArray<TestTelemetryRecord> | null,
): TestTelemetryRecord[] {
	if (!telemetry) return [];
	if (Array.isArray(telemetry)) return [...telemetry];
	return [telemetry as TestTelemetryRecord];
}

function telemetryIndicatesSanitizer(record: TestTelemetryRecord): boolean {
	return Boolean(
		record.sanitizerDetected ||
		(record.lastFailureExcerpt && SANITIZER_PATTERN.test(record.lastFailureExcerpt)),
	);
}

function matchesEntryTelemetryTarget(
	entry: HotspotDiffEntry,
	symbolName: string,
	excerpt?: string,
): boolean {
	if (!excerpt || excerpt.trim().length === 0) return false;
	const lowerExcerpt = excerpt.toLowerCase();
	const baseFile = (entry.filePath.split("/").pop() ?? entry.filePath).toLowerCase();
	if (entry.filePath && lowerExcerpt.includes(entry.filePath.toLowerCase())) return true;
	if (baseFile.length >= 3 && lowerExcerpt.includes(baseFile)) return true;
	if (symbolName.length >= 3 && lowerExcerpt.includes(symbolName.toLowerCase())) return true;
	return false;
}

function matchRecurringErrors(
	entry: HotspotDiffEntry,
	symbolName: string,
	identifiers: readonly string[],
	primitives: readonly SensitivePrimitive[],
	recurringErrors: ReadonlyArray<RecurringErrorEntry>,
): RecurringErrorEntry[] {
	if (recurringErrors.length === 0) return [];
	const haystackTokens = new Set<string>([
		symbolName.toLowerCase(),
		entry.filePath.toLowerCase(),
		(entry.filePath.split("/").pop() ?? "").toLowerCase(),
		...identifiers.map((id) => id.toLowerCase()),
		...primitives.map((p) => p.toLowerCase()),
	]);
	const diffLower = entry.diffText.toLowerCase();

	const matched: RecurringErrorEntry[] = [];
	for (const err of recurringErrors) {
		const patternTokens = err.pattern
			.toLowerCase()
			.split(/[^a-z0-9_<=]+/)
			.filter((t) => t.length >= 3 || t === "<=");
		const hitsToken = patternTokens.some(
			(tok) => haystackTokens.has(tok) || diffLower.includes(tok),
		);
		if (hitsToken) {
			matched.push(err);
		}
	}
	return matched;
}

function chooseQuestionMode(
	entry: HotspotDiffEntry,
	primitives: readonly SensitivePrimitive[],
	factors: readonly HotspotScoreFactor[],
	sanitizerPresent: boolean,
): CodeDefenseQuestionMode {
	const hasConcurrencyOrRtl = primitives.some(
		(p) => p === "mutex" || p === "atomic" || p === "detach" || p === "posedge",
	);
	if (hasConcurrencyOrRtl || /\b(thread|lock|race|async|await|channel|always_ff)\b/i.test(entry.diffText)) {
		return "interleaving_walkthrough";
	}

	const hasMemoryOrBoundary = primitives.some(
		(p) => p === "unsafe" || p === "malloc" || p === "<=",
	);
	if (hasMemoryOrBoundary || sanitizerPresent) {
		return "adversarial_input";
	}

	if (
		factors.includes("recurring_error_match") ||
		factors.includes("bypass_after_failures") ||
		/\b(interface|trait|invariant|constraint|protocol|\.subckt)\b/i.test(entry.diffText)
	) {
		return "constraint_justification";
	}

	return "counterfactual_mutation";
}

function areStronglyCoupled<T extends HotspotDiffEntry>(
	primary: HotspotCandidate<T>,
	other: HotspotCandidate<T>,
): boolean {
	if (other.score <= 0 || other.score < primary.score * 0.5) {
		return false;
	}
	if (primary.filePath === other.filePath) {
		return true;
	}
	if (
		(other.symbolName.length >= 3 && primary.entry.diffText.includes(other.symbolName)) ||
		(primary.symbolName.length >= 3 && other.entry.diffText.includes(primary.symbolName))
	) {
		return true;
	}
	const primaryIds = new Set(primary.identifiers);
	let sharedCount = 0;
	for (const id of other.identifiers) {
		if (primaryIds.has(id)) {
			sharedCount += 1;
			if (sharedCount >= 2) return true;
		}
	}
	return false;
}

/**
 * Score candidate diff entries, select Top-1 (up to 2 strongly coupled symbols),
 * and route to the highest-leverage Code Defense question mode.
 */
export function scoreAndSelectHotspots<T extends HotspotDiffEntry>(
	diffEntries: ReadonlyArray<T>,
	testTelemetry?: TestTelemetryRecord | ReadonlyArray<TestTelemetryRecord> | null,
	recurringErrors: ReadonlyArray<RecurringErrorEntry> = [],
): HotspotSelectionResult<T> {
	if (diffEntries.length === 0) {
		return {
			selected: [],
			allScored: [],
			questionMode: null,
			rationale: "No candidate diff entries to evaluate.",
		};
	}

	const telemetryList = normalizeTelemetryList(testTelemetry);
	const bypassTelemetry = telemetryList.filter(
		(t) =>
			t.passed &&
			(t.attemptsBeforePass >= 2 || (t.attemptsBeforePass >= 1 && telemetryIndicatesSanitizer(t))),
	);
	const hasAnyPriorFailures = telemetryList.some(
		(t) => t.attemptsBeforePass > 0 || !t.passed,
	);
	const sanitizerPresent = telemetryList.some(telemetryIndicatesSanitizer);

	const inferredEntries = diffEntries.map((entry) => ({
		entry,
		symbolName: inferSymbolName(entry),
	}));

	const anyTargetedByExcerpt = bypassTelemetry.some((t) =>
		inferredEntries.some(({ entry, symbolName }) =>
			matchesEntryTelemetryTarget(entry, symbolName, t.lastFailureExcerpt),
		),
	);

	const scored: HotspotCandidate<T>[] = inferredEntries.map(({ entry, symbolName }) => {
		let score = 0;
		const factors: HotspotScoreFactor[] = [];
		const effectiveLines = effectiveChangedLineCount(entry);
		const primitives = detectSensitivePrimitives(entry.diffText);
		const identifiers = extractIdentifierCandidates(entry.diffText, 12);

		if (effectiveLines > 35 && !hasAnyPriorFailures && hasComplexLogic(entry.diffText)) {
			score += 3;
			factors.push("one_shot_large_complex_commit");
		}

		const entryBypassHit = bypassTelemetry.some((t) =>
			anyTargetedByExcerpt
				? matchesEntryTelemetryTarget(entry, symbolName, t.lastFailureExcerpt)
				: true,
		);
		if (entryBypassHit) {
			score += 3;
			factors.push("bypass_after_failures");
		}

		if (primitives.length > 0) {
			score += 2;
			factors.push("sensitive_primitive");
		}

		const matchedErrors = matchRecurringErrors(
			entry,
			symbolName,
			identifiers,
			primitives,
			recurringErrors,
		);
		if (matchedErrors.length > 0) {
			score += 2;
			factors.push("recurring_error_match");
		}

		const recommendedMode = chooseQuestionMode(entry, primitives, factors, sanitizerPresent);

		return {
			entry,
			symbolName,
			filePath: entry.filePath,
			score,
			factors,
			matchedPrimitives: primitives,
			matchedRecurringErrorIds: matchedErrors.map((e) => e.id),
			effectiveChangedLines: effectiveLines,
			identifiers,
			recommendedMode,
		};
	});

	scored.sort(
		(a, b) =>
			b.score - a.score ||
			b.effectiveChangedLines - a.effectiveChangedLines ||
			a.filePath.localeCompare(b.filePath) ||
			a.symbolName.localeCompare(b.symbolName),
	);

	const primary = scored[0]!;
	const selected: HotspotCandidate<T>[] = [primary];

	for (let i = 1; i < scored.length; i++) {
		const candidate = scored[i]!;
		if (areStronglyCoupled(primary, candidate)) {
			selected.push(candidate);
			break;
		}
	}

	const factorSummary = primary.factors.length > 0 ? primary.factors.join(", ") : "baseline_diff";
	const rationale =
		selected.length === 2
			? `Selected ${primary.symbolName} (score ${primary.score}; ${factorSummary}) and coupled symbol ${selected[1]!.symbolName} using ${primary.recommendedMode}.`
			: `Selected ${primary.symbolName} (score ${primary.score}; ${factorSummary}) using ${primary.recommendedMode}.`;

	return {
		selected,
		allScored: scored,
		questionMode: primary.recommendedMode,
		rationale,
	};
}
