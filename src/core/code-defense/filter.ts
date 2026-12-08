/**
 * Four-stage deterministic diff filter for Code Defense (Cognitive Harness 2.0, §6.2).
 *
 * Eliminates pure whitespace edits, high-similarity pure renames (>= 90%),
 * docs/lockfiles/configs/test fixtures, and small (< 12 non-test effective lines)
 * commits lacking sensitive concurrency/memory/numerical/RTL primitives, as well
 * as commits tagged `[skip-defense]`. Pure functions — zero IO.
 */

export type SensitivePrimitive =
	| "mutex"
	| "atomic"
	| "unsafe"
	| "malloc"
	| "detach"
	| "posedge"
	| "<=";

export interface FilterableDiffEntry {
	filePath: string;
	symbolName?: string;
	diffText: string;
	addedLines: number;
	removedLines: number;
	nonWhitespaceAddedLines?: number;
	nonWhitespaceRemovedLines?: number;
	isWhitespaceOnly?: boolean;
	isRename?: boolean;
	similarityIndex?: number;
	isBinary?: boolean;
}

export type DiffFilterRejectReason =
	| "skip_defense_marker"
	| "whitespace_only"
	| "binary_file"
	| "pure_rename"
	| "docs_lockfile_config_fixture"
	| "test_file"
	| "below_threshold";

export interface FilterDiffOptions {
	commitMessage?: string;
	/** Minimum non-test effective changed lines when no sensitive primitive hits (default 12). */
	minEffectiveChangedLines?: number;
}

export interface FilterDiffResult<T extends FilterableDiffEntry = FilterableDiffEntry> {
	accepted: T[];
	rejected: Array<{ entry: T; reason: DiffFilterRejectReason }>;
	skippedByCommitMessage: boolean;
	nonTestEffectiveLines: number;
	matchedPrimitives: SensitivePrimitive[];
}

export const DEFAULT_MIN_EFFECTIVE_CHANGED_LINES = 12;

const PRIMITIVE_RULES: ReadonlyArray<{ name: SensitivePrimitive; pattern: RegExp }> = [
	{ name: "mutex", pattern: /(?:^|[^a-zA-Z0-9])(?:mutex|Mutex)(?:[A-Z0-9_]|[^a-zA-Z0-9]|$)/ },
	{ name: "atomic", pattern: /(?:^|[^a-zA-Z0-9])(?:atomic|Atomic)(?:[A-Z0-9_]|[^a-zA-Z0-9]|$)/ },
	{ name: "unsafe", pattern: /(?:^|[^a-zA-Z0-9])unsafe(?:_|[^a-zA-Z0-9]|$)/i },
	{ name: "malloc", pattern: /(?:^|[^a-zA-Z0-9])(?:malloc|calloc|realloc|free)(?:_|[^a-zA-Z0-9]|$)/i },
	{ name: "detach", pattern: /(?:^|[^a-zA-Z0-9])detach(?:_|[^a-zA-Z0-9]|$)/i },
	{ name: "posedge", pattern: /(?:^|[^a-zA-Z0-9])(?:posedge|negedge)(?:_|[^a-zA-Z0-9]|$)/i },
	{ name: "<=", pattern: /<=/ },
];

const DOC_EXTENSIONS = /\.(md|mdx|txt|rst|adoc|tex|pdf)$/i;
const DOC_BASENAMES = /^(readme|license|licence|changelog|contributing|authors|notice)(\.[^/]+)?$/i;
const LOCKFILE_NAMES = /^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|bun\.lock|cargo\.lock|poetry\.lock|pipfile\.lock|go\.sum|composer\.lock|gemfile\.lock|flake\.lock)$/i;
const CONFIG_BASENAMES = /^(package\.json|tsconfig(\.[^/]+)?\.json|jsconfig(\.[^/]+)?\.json|eslint\.config\.[^/]+|next\.config\.[^/]+|vite\.config\.[^/]+|vitest\.config\.[^/]+|jest\.config\.[^/]+|tailwind\.config\.[^/]+|postcss\.config\.[^/]+|\.eslintrc(\.[^/]+)?|\.prettierrc(\.[^/]+)?|\.gitignore|\.gitattributes|\.editorconfig|\.npmrc|\.nvmrc|makefile|dockerfile)$/i;
const CONFIG_EXTENSIONS = /\.(json|jsonc|yaml|yml|toml|ini|cfg|conf|env)$/i;
const FIXTURE_SEGMENTS = /(^|\/)(fixtures?|__fixtures__|testdata|__snapshots__)(\/|$)/i;
const FIXTURE_EXTENSIONS = /\.(snap|fixture\.[^/]+)$/i;
const TEST_SEGMENTS = /(^|\/)(tests?|__tests__|specs?)(\/|$)/i;
const TEST_FILENAMES = /(\.(test|spec)\.[^/]+|_test\.[^/]+|^test_[^/]+\.[^/]+)$/i;

function normalizePath(filePath: string): string {
	return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Detect sensitive concurrency/memory/numerical/RTL primitives in diff text. */
export function detectSensitivePrimitives(diffText: string): SensitivePrimitive[] {
	if (!diffText) return [];
	const lines = diffText.split(/\r?\n/);
	const hasDiffMarkers = lines.some((l) => l.startsWith("+") || l.startsWith("-"));
	const targetLines = hasDiffMarkers
		? lines
			.filter((l) => (l.startsWith("+") && !l.startsWith("+++")) || (l.startsWith("-") && !l.startsWith("---")))
			.map((l) => l.slice(1))
		: lines;

	const combined = targetLines.join("\n");
	const hits: SensitivePrimitive[] = [];
	for (const rule of PRIMITIVE_RULES) {
		if (rule.pattern.test(combined)) {
			hits.push(rule.name);
		}
	}
	return hits;
}

/** Check whether a path is a documentation, lockfile, config, or test fixture file. */
export function isDocsLockfileConfigOrFixture(filePath: string): boolean {
	const norm = normalizePath(filePath);
	const lower = norm.toLowerCase();
	const base = lower.split("/").pop() ?? lower;

	if (FIXTURE_SEGMENTS.test(lower) || FIXTURE_EXTENSIONS.test(base)) return true;
	if (LOCKFILE_NAMES.test(base) || base.endsWith(".lock")) return true;
	if (/(^|\/)(docs?|documentation)(\/|$)/.test(lower)) return true;
	if (DOC_EXTENSIONS.test(base) || DOC_BASENAMES.test(base)) return true;
	if (CONFIG_BASENAMES.test(base) || CONFIG_EXTENSIONS.test(base) || base.startsWith(".env")) return true;
	if (/\.config\.[^/]+$/i.test(base)) return true;
	return false;
}

/** Check whether a path belongs to an automated test file. */
export function isTestFilePath(filePath: string): boolean {
	const norm = normalizePath(filePath).toLowerCase();
	const base = norm.split("/").pop() ?? norm;
	return TEST_SEGMENTS.test(norm) || TEST_FILENAMES.test(base);
}

function isEntryWhitespaceOnly(entry: FilterableDiffEntry): boolean {
	if (entry.isWhitespaceOnly === true) return true;
	if (!entry.diffText) return entry.addedLines === 0 && entry.removedLines === 0;
	const lines = entry.diffText.split(/\r?\n/);
	const added: string[] = [];
	const removed: string[] = [];
	for (const line of lines) {
		if (line.startsWith("+") && !line.startsWith("+++")) {
			const compact = line.slice(1).replace(/\s+/g, "");
			if (compact.length > 0) added.push(compact);
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			const compact = line.slice(1).replace(/\s+/g, "");
			if (compact.length > 0) removed.push(compact);
		}
	}
	if (added.length === 0 && removed.length === 0) {
		return lines.some((l) => l.startsWith("+") || l.startsWith("-")) || (entry.addedLines === 0 && entry.removedLines === 0);
	}
	return added.join("") === removed.join("");
}

/** Compute effective semantic changed line count for an entry. */
export function effectiveChangedLineCount(entry: FilterableDiffEntry): number {
	if (
		typeof entry.nonWhitespaceAddedLines === "number" &&
		typeof entry.nonWhitespaceRemovedLines === "number"
	) {
		return entry.nonWhitespaceAddedLines + entry.nonWhitespaceRemovedLines;
	}
	return entry.addedLines + entry.removedLines;
}

/**
 * Apply the four-stage deterministic Code Defense filter over parsed diff entries.
 */
export function filterDiffEntries<T extends FilterableDiffEntry>(
	entries: ReadonlyArray<T>,
	options: FilterDiffOptions = {},
): FilterDiffResult<T> {
	const minLines = options.minEffectiveChangedLines ?? DEFAULT_MIN_EFFECTIVE_CHANGED_LINES;

	if (options.commitMessage && /\[skip-defense\]/i.test(options.commitMessage)) {
		return {
			accepted: [],
			rejected: entries.map((entry) => ({ entry, reason: "skip_defense_marker" as const })),
			skippedByCommitMessage: true,
			nonTestEffectiveLines: 0,
			matchedPrimitives: [],
		};
	}

	const rejected: Array<{ entry: T; reason: DiffFilterRejectReason }> = [];
	const stage3Survivors: T[] = [];

	for (const entry of entries) {
		if (entry.isBinary) {
			rejected.push({ entry, reason: "binary_file" });
			continue;
		}
		if (entry.isRename && (entry.similarityIndex === undefined || entry.similarityIndex >= 90)) {
			rejected.push({ entry, reason: "pure_rename" });
			continue;
		}
		if (isEntryWhitespaceOnly(entry)) {
			rejected.push({ entry, reason: "whitespace_only" });
			continue;
		}
		if (isDocsLockfileConfigOrFixture(entry.filePath)) {
			rejected.push({ entry, reason: "docs_lockfile_config_fixture" });
			continue;
		}
		if (isTestFilePath(entry.filePath)) {
			rejected.push({ entry, reason: "test_file" });
			continue;
		}
		stage3Survivors.push(entry);
	}

	let nonTestEffectiveLines = 0;
	const primitiveSet = new Set<SensitivePrimitive>();
	const entryPrimitives = new Map<T, SensitivePrimitive[]>();

	for (const entry of stage3Survivors) {
		nonTestEffectiveLines += effectiveChangedLineCount(entry);
		const hits = detectSensitivePrimitives(entry.diffText);
		entryPrimitives.set(entry, hits);
		for (const hit of hits) primitiveSet.add(hit);
	}

	const accepted: T[] = [];
	const meetsLineThreshold = nonTestEffectiveLines >= minLines;

	for (const entry of stage3Survivors) {
		const hits = entryPrimitives.get(entry) ?? [];
		if (meetsLineThreshold || hits.length > 0) {
			accepted.push(entry);
		} else {
			rejected.push({ entry, reason: "below_threshold" });
		}
	}

	return {
		accepted,
		rejected,
		skippedByCommitMessage: false,
		nonTestEffectiveLines,
		matchedPrimitives: [...primitiveSet],
	};
}
