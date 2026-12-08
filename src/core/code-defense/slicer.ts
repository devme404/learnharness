/**
 * Pure text diff & block boundary slicer for Code Defense (Cognitive Harness 2.0, §6.2).
 *
 * Parses `git diff -W --unified=3` output, extracts block boundaries via
 * lightweight regex/indentation rules (Verilog `module..endmodule`, SPICE
 * `.subckt..ends`, and indentation fallback), extracts identifier candidates for
 * `git grep` signature lookups, and enforces a strict 60-line total context
 * budget. Zero `tree-sitter`, zero Node.js, and zero IO dependencies.
 */

export type SliceLanguage =
	| "verilog"
	| "spice"
	| "c_family"
	| "python"
	| "rust"
	| "go"
	| "ts_js"
	| "other";

export type BlockBoundaryKind =
	| "verilog_module"
	| "spice_subckt"
	| "indent_block"
	| "diff_hunk";

export interface BlockRange {
	name: string;
	kind: BlockBoundaryKind;
	/** 1-based inclusive start line. */
	startLine: number;
	/** 1-based inclusive end line. */
	endLine: number;
	headerLine: string;
}

export interface SlicedDiffSymbol {
	filePath: string;
	oldFilePath?: string;
	symbolName: string;
	hunkHeader: string;
	diffText: string;
	addedLines: number;
	removedLines: number;
	nonWhitespaceAddedLines: number;
	nonWhitespaceRemovedLines: number;
	isWhitespaceOnly: boolean;
	isRename: boolean;
	similarityIndex?: number;
	isNewFile: boolean;
	isDeletedFile: boolean;
	isBinary: boolean;
	language: SliceLanguage;
	blockKind: BlockBoundaryKind;
	truncated: boolean;
	lineCount: number;
}

export interface BoundedDefenseContext {
	contextText: string;
	totalLines: number;
	includedSlices: number;
	includedSignatures: number;
}

export const DEFAULT_MAX_LINES_PER_SYMBOL = 40;
export const MAX_TOTAL_DEFENSE_CONTEXT_LINES = 60;

const IDENTIFIER_STOP_WORDS = new Set([
	"abstract", "and", "as", "assert", "async", "await", "begin", "bool", "break",
	"case", "catch", "char", "class", "const", "continue", "crate", "def", "default",
	"defer", "define", "delete", "do", "double", "elif", "else", "end", "endmodule",
	"ends", "enum", "err", "error", "export", "extends", "extern", "false", "final",
	"finally", "float", "fn", "for", "from", "func", "function", "goto", "if", "impl",
	"implements", "import", "in", "include", "inline", "inout", "input", "int",
	"interface", "internal", "is", "let", "localparam", "logic", "long", "loop",
	"match", "mod", "module", "mut", "namespace", "new", "nil", "none", "not", "null",
	"number", "or", "out", "output", "override", "package", "param", "parameter",
	"private", "proc", "protected", "pub", "public", "raise", "readonly", "reg",
	"return", "self", "short", "signed", "sizeof", "static", "str", "string", "struct",
	"sub", "subckt", "super", "switch", "task", "template", "then", "this", "throw",
	"trait", "true", "try", "type", "typedef", "typeof", "uint", "undefined", "union",
	"unsigned", "until", "use", "using", "val", "var", "void", "volatile", "while",
	"wire", "with", "yield",
]);

/** Infer coarse language category from a repo-relative file path. */
export function detectSliceLanguage(filePath: string): SliceLanguage {
	const lower = filePath.toLowerCase();
	if (/\.(v|sv|vh|svh)$/.test(lower)) return "verilog";
	if (/\.(sp|spice|cir|ckt|scs|inc)$/.test(lower)) return "spice";
	if (/\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/.test(lower)) return "c_family";
	if (/\.py$/.test(lower)) return "python";
	if (/\.rs$/.test(lower)) return "rust";
	if (/\.go$/.test(lower)) return "go";
	if (/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(lower)) return "ts_js";
	return "other";
}

function leadingSpaces(line: string): number {
	let count = 0;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === " ") count += 1;
		else if (ch === "\t") count += 4;
		else break;
	}
	return count;
}

/** Extract Verilog `module <name> ... endmodule` ranges from source text. */
export function extractVerilogModules(sourceText: string): BlockRange[] {
	const lines = sourceText.split(/\r?\n/);
	const ranges: BlockRange[] = [];
	let active: { name: string; startLine: number; headerLine: string } | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const trimmed = line.trim();
		if (trimmed.startsWith("//")) continue;

		if (!active) {
			const match = trimmed.match(/^(?:macromodule|module)\s+([A-Za-z_][A-Za-z0-9_$]*)\b/);
			if (match?.[1]) {
				active = { name: match[1], startLine: i + 1, headerLine: trimmed };
			}
		}
		if (active && /\bendmodule\b/.test(trimmed)) {
			ranges.push({
				name: active.name,
				kind: "verilog_module",
				startLine: active.startLine,
				endLine: i + 1,
				headerLine: active.headerLine,
			});
			active = null;
		}
	}

	if (active) {
		ranges.push({
			name: active.name,
			kind: "verilog_module",
			startLine: active.startLine,
			endLine: lines.length,
			headerLine: active.headerLine,
		});
	}
	return ranges;
}

/** Extract SPICE `.subckt <name> ... .ends` ranges from netlist text. */
export function extractSpiceSubcircuits(sourceText: string): BlockRange[] {
	const lines = sourceText.split(/\r?\n/);
	const ranges: BlockRange[] = [];
	let active: { name: string; startLine: number; headerLine: string } | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const trimmed = line.trim();
		if (trimmed.startsWith("*")) continue;

		if (!active) {
			const match = trimmed.match(/^\.subckt\s+([A-Za-z0-9_.$:-]+)/i);
			if (match?.[1]) {
				active = { name: match[1], startLine: i + 1, headerLine: trimmed };
			}
			continue;
		}

		if (/^\.ends\b/i.test(trimmed)) {
			ranges.push({
				name: active.name,
				kind: "spice_subckt",
				startLine: active.startLine,
				endLine: i + 1,
				headerLine: active.headerLine,
			});
			active = null;
		}
	}

	if (active) {
		ranges.push({
			name: active.name,
			kind: "spice_subckt",
			startLine: active.startLine,
			endLine: lines.length,
			headerLine: active.headerLine,
		});
	}
	return ranges;
}

export function extractSymbolFromHeaderLine(trimmed: string): string | null {
	const patterns = [
		/^(?:export\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
		/^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
		/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/,
		/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/,
		/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)/,
		/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/,
		/^(?:[A-Za-z_][A-Za-z0-9_:*&<>\s]*?\s+)?([A-Za-z_~][A-Za-z0-9_:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:\{|$)/,
	];
	for (const pattern of patterns) {
		const m = trimmed.match(pattern);
		if (m?.[1] && !IDENTIFIER_STOP_WORDS.has(m[1].toLowerCase())) {
			return m[1];
		}
	}
	return null;
}

function isBlockStartCandidate(trimmed: string): boolean {
	if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
		return false;
	}
	if (extractSymbolFromHeaderLine(trimmed)) return true;
	return /[:{]\s*$/.test(trimmed) && !/^(?:if|else|elif|for|while|try|except|finally|with|switch|case)\b/.test(trimmed);
}

/**
 * Indentation-based block boundary extraction fallback for languages without
 * explicit Verilog/SPICE delimiters.
 */
export function extractIndentBlocks(sourceText: string): BlockRange[] {
	const lines = sourceText.split(/\r?\n/);
	const ranges: BlockRange[] = [];

	let i = 0;
	while (i < lines.length) {
		const rawLine = lines[i] ?? "";
		const trimmed = rawLine.trim();
		if (!isBlockStartCandidate(trimmed)) {
			i += 1;
			continue;
		}
		const baseIndent = leadingSpaces(rawLine);
		const symbol = extractSymbolFromHeaderLine(trimmed) ?? trimmed.slice(0, 48);
		let endIdx = i;
		let j = i + 1;
		while (j < lines.length) {
			const nextLine = lines[j] ?? "";
			const nextTrimmed = nextLine.trim();
			if (nextTrimmed.length === 0) {
				j += 1;
				continue;
			}
			const nextIndent = leadingSpaces(nextLine);
			if (nextIndent <= baseIndent) {
				if (nextTrimmed === "}" || nextTrimmed === "};") {
					endIdx = j;
					j += 1;
				}
				break;
			}
			endIdx = j;
			j += 1;
		}
		if (endIdx > i) {
			ranges.push({
				name: symbol,
				kind: "indent_block",
				startLine: i + 1,
				endLine: endIdx + 1,
				headerLine: trimmed,
			});
			i = Math.max(i + 1, j);
		} else {
			i += 1;
		}
	}

	return ranges;
}

/**
 * Extract block boundaries for a source file using Verilog, SPICE, or
 * indentation-based fallback rules.
 */
export function extractBlockBoundaries(sourceText: string, filePath = ""): BlockRange[] {
	const lang = detectSliceLanguage(filePath);
	if (lang === "verilog") {
		const verilog = extractVerilogModules(sourceText);
		if (verilog.length > 0) return verilog;
	}
	if (lang === "spice") {
		const spice = extractSpiceSubcircuits(sourceText);
		if (spice.length > 0) return spice;
	}
	const verilogGuess = extractVerilogModules(sourceText);
	if (verilogGuess.length > 0) return verilogGuess;
	const spiceGuess = extractSpiceSubcircuits(sourceText);
	if (spiceGuess.length > 0) return spiceGuess;
	return extractIndentBlocks(sourceText);
}

function stripDiffPrefix(line: string): string {
	if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
		return line.slice(1);
	}
	return line;
}

function inferSymbolFromHunk(
	hunkContextHeader: string,
	hunkLines: readonly string[],
	filePath: string,
): { symbolName: string; blockKind: BlockBoundaryKind } {
	const sourceSample = hunkLines
		.filter((l) => !l.startsWith("\\"))
		.map(stripDiffPrefix)
		.join("\n");

	const lang = detectSliceLanguage(filePath);
	if (lang === "verilog") {
		const verilog = extractVerilogModules(sourceSample);
		if (verilog[0]) return { symbolName: verilog[0].name, blockKind: "verilog_module" };
	}
	if (lang === "spice") {
		const spice = extractSpiceSubcircuits(sourceSample);
		if (spice[0]) return { symbolName: spice[0].name, blockKind: "spice_subckt" };
	}

	const trimmedContext = hunkContextHeader.trim();
	if (trimmedContext.length > 0) {
		const verilogMatch = trimmedContext.match(/^(?:macromodule|module)\s+([A-Za-z_][A-Za-z0-9_$]*)/);
		if (verilogMatch?.[1]) return { symbolName: verilogMatch[1], blockKind: "verilog_module" };
		const spiceMatch = trimmedContext.match(/^\.subckt\s+([A-Za-z0-9_.$:-]+)/i);
		if (spiceMatch?.[1]) return { symbolName: spiceMatch[1], blockKind: "spice_subckt" };
		const extracted = extractSymbolFromHeaderLine(trimmedContext);
		if (extracted) return { symbolName: extracted, blockKind: "diff_hunk" };
		return { symbolName: trimmedContext.slice(0, 64), blockKind: "diff_hunk" };
	}

	const blocks = extractBlockBoundaries(sourceSample, filePath);
	if (blocks[0]) {
		return { symbolName: blocks[0].name, blockKind: blocks[0].kind };
	}

	for (const raw of hunkLines) {
		const clean = stripDiffPrefix(raw).trim();
		const extracted = extractSymbolFromHeaderLine(clean);
		if (extracted) return { symbolName: extracted, blockKind: "indent_block" };
	}

	const baseName = filePath.split("/").pop() || filePath || "unknown";
	return { symbolName: baseName, blockKind: "diff_hunk" };
}

function countEffectiveSemanticChanges(hunkLines: readonly string[]): {
	addedLines: number;
	removedLines: number;
	nonWhitespaceAddedLines: number;
	nonWhitespaceRemovedLines: number;
	isWhitespaceOnly: boolean;
} {
	let addedLines = 0;
	let removedLines = 0;
	const addedStripped: string[] = [];
	const removedStripped: string[] = [];

	for (const line of hunkLines) {
		if (line.startsWith("+") && !line.startsWith("+++")) {
			addedLines += 1;
			const compact = line.slice(1).replace(/\s+/g, "");
			if (compact.length > 0) addedStripped.push(compact);
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			removedLines += 1;
			const compact = line.slice(1).replace(/\s+/g, "");
			if (compact.length > 0) removedStripped.push(compact);
		}
	}

	if (addedLines === 0 && removedLines === 0) {
		return {
			addedLines: 0,
			removedLines: 0,
			nonWhitespaceAddedLines: 0,
			nonWhitespaceRemovedLines: 0,
			isWhitespaceOnly: true,
		};
	}

	if (removedStripped.join("") === addedStripped.join("")) {
		return {
			addedLines,
			removedLines,
			nonWhitespaceAddedLines: 0,
			nonWhitespaceRemovedLines: 0,
			isWhitespaceOnly: true,
		};
	}

	const removedCounts = new Map<string, number>();
	for (const token of removedStripped) {
		removedCounts.set(token, (removedCounts.get(token) ?? 0) + 1);
	}

	let nonWhitespaceAddedLines = 0;
	for (const token of addedStripped) {
		const remaining = removedCounts.get(token) ?? 0;
		if (remaining > 0) {
			removedCounts.set(token, remaining - 1);
		} else {
			nonWhitespaceAddedLines += 1;
		}
	}

	let nonWhitespaceRemovedLines = 0;
	for (const remaining of removedCounts.values()) {
		nonWhitespaceRemovedLines += remaining;
	}

	return {
		addedLines,
		removedLines,
		nonWhitespaceAddedLines,
		nonWhitespaceRemovedLines,
		isWhitespaceOnly: nonWhitespaceAddedLines === 0 && nonWhitespaceRemovedLines === 0,
	};
}

function truncateHunkLines(
	hunkHeader: string,
	bodyLines: readonly string[],
	maxLines: number,
): { lines: string[]; truncated: boolean } {
	if (maxLines <= 0) return { lines: [], truncated: bodyLines.length > 0 || hunkHeader.length > 0 };
	const full = [hunkHeader, ...bodyLines];
	if (full.length <= maxLines) return { lines: full, truncated: false };
	if (maxLines === 1) return { lines: [hunkHeader], truncated: true };

	const budget = maxLines - 2; // reserve header + truncation notice
	const kept: string[] = [hunkHeader];
	const changedIndices = new Set<number>();

	for (let i = 0; i < bodyLines.length; i++) {
		const line = bodyLines[i] ?? "";
		if (line.startsWith("+") || line.startsWith("-")) {
			changedIndices.add(i);
			if (i > 0) changedIndices.add(i - 1);
			if (i + 1 < bodyLines.length) changedIndices.add(i + 1);
		}
	}

	const prioritized: string[] = [];
	for (let i = 0; i < bodyLines.length; i++) {
		if (changedIndices.has(i)) prioritized.push(bodyLines[i]!);
	}
	const source = prioritized.length > 0 ? prioritized : bodyLines;
	for (let i = 0; i < source.length && kept.length - 1 < budget; i++) {
		kept.push(source[i]!);
	}
	const omitted = Math.max(1, full.length - kept.length);
	kept.push(`... (truncated ${omitted} lines)`);
	return { lines: kept, truncated: true };
}

interface PendingFileState {
	filePath: string;
	oldFilePath?: string;
	isRename: boolean;
	similarityIndex?: number;
	isNewFile: boolean;
	isDeletedFile: boolean;
	isBinary: boolean;
	hunks: Array<{ headerLine: string; contextHeader: string; bodyLines: string[] }>;
}

/**
 * Parse raw `git diff -W --unified=3` output into per-symbol/hunk slices
 * capped to `maxLinesPerSymbol` lines per slice.
 */
export function parseGitDiffW(
	rawDiff: string,
	maxLinesPerSymbol: number = DEFAULT_MAX_LINES_PER_SYMBOL,
): SlicedDiffSymbol[] {
	if (!rawDiff || !rawDiff.trim()) return [];

	const lines = rawDiff.split(/\r?\n/);
	const files: PendingFileState[] = [];
	let currentFile: PendingFileState | null = null;
	let currentHunk: { headerLine: string; contextHeader: string; bodyLines: string[] } | null = null;

	const flushHunk = () => {
		if (currentFile && currentHunk) {
			currentFile.hunks.push(currentHunk);
			currentHunk = null;
		}
	};

	const flushFile = () => {
		flushHunk();
		if (currentFile) {
			files.push(currentFile);
			currentFile = null;
		}
	};

	for (const line of lines) {
		const diffHeaderMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (diffHeaderMatch) {
			flushFile();
			currentFile = {
				oldFilePath: diffHeaderMatch[1],
				filePath: diffHeaderMatch[2] ?? diffHeaderMatch[1] ?? "unknown",
				isRename: false,
				isNewFile: false,
				isDeletedFile: false,
				isBinary: false,
				hunks: [],
			};
			continue;
		}

		if (!currentFile) continue;

		if (!currentHunk) {
			const simMatch = line.match(/^similarity index (\d+)%/);
			if (simMatch?.[1]) {
				currentFile.similarityIndex = Number.parseInt(simMatch[1], 10);
				continue;
			}
			const renameFromMatch = line.match(/^rename from (.+)$/);
			if (renameFromMatch?.[1]) {
				currentFile.isRename = true;
				currentFile.oldFilePath = renameFromMatch[1];
				continue;
			}
			const renameToMatch = line.match(/^rename to (.+)$/);
			if (renameToMatch?.[1]) {
				currentFile.isRename = true;
				currentFile.filePath = renameToMatch[1];
				continue;
			}
			if (line.startsWith("new file mode ")) {
				currentFile.isNewFile = true;
				continue;
			}
			if (line.startsWith("deleted file mode ")) {
				currentFile.isDeletedFile = true;
				continue;
			}
			if (line.startsWith("Binary files ")) {
				currentFile.isBinary = true;
				continue;
			}
			if (line.startsWith("+++ b/")) {
				currentFile.filePath = line.slice(6);
				continue;
			}
			if (line.startsWith("--- a/")) {
				currentFile.oldFilePath = line.slice(6);
				continue;
			}
		}

		const hunkMatch = line.match(/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(.*)$/);
		if (hunkMatch) {
			flushHunk();
			currentHunk = {
				headerLine: line,
				contextHeader: (hunkMatch[2] ?? "").trim(),
				bodyLines: [],
			};
			continue;
		}

		if (currentHunk) {
			if (
				line.startsWith("+") ||
				line.startsWith("-") ||
				line.startsWith(" ") ||
				line.startsWith("\\")
			) {
				currentHunk.bodyLines.push(line);
			}
		}
	}

	flushFile();

	const slices: SlicedDiffSymbol[] = [];
	for (const file of files) {
		const language = detectSliceLanguage(file.filePath);
		if (file.hunks.length === 0) {
			slices.push({
				filePath: file.filePath,
				...(file.oldFilePath ? { oldFilePath: file.oldFilePath } : {}),
				symbolName: file.filePath.split("/").pop() || file.filePath,
				hunkHeader: file.isRename ? "rename" : file.isBinary ? "binary" : "",
				diffText: "",
				addedLines: 0,
				removedLines: 0,
				nonWhitespaceAddedLines: 0,
				nonWhitespaceRemovedLines: 0,
				isWhitespaceOnly: !file.isBinary,
				isRename: file.isRename,
				...(file.similarityIndex !== undefined ? { similarityIndex: file.similarityIndex } : {}),
				isNewFile: file.isNewFile,
				isDeletedFile: file.isDeletedFile,
				isBinary: file.isBinary,
				language,
				blockKind: "diff_hunk",
				truncated: false,
				lineCount: 0,
			});
			continue;
		}

		for (const hunk of file.hunks) {
			const counts = countEffectiveSemanticChanges(hunk.bodyLines);
			const { symbolName, blockKind } = inferSymbolFromHunk(
				hunk.contextHeader,
				hunk.bodyLines,
				file.filePath,
			);
			const truncated = truncateHunkLines(hunk.headerLine, hunk.bodyLines, maxLinesPerSymbol);
			slices.push({
				filePath: file.filePath,
				...(file.oldFilePath ? { oldFilePath: file.oldFilePath } : {}),
				symbolName,
				hunkHeader: hunk.headerLine,
				diffText: truncated.lines.join("\n"),
				addedLines: counts.addedLines,
				removedLines: counts.removedLines,
				nonWhitespaceAddedLines: counts.nonWhitespaceAddedLines,
				nonWhitespaceRemovedLines: counts.nonWhitespaceRemovedLines,
				isWhitespaceOnly: counts.isWhitespaceOnly,
				isRename: file.isRename,
				...(file.similarityIndex !== undefined ? { similarityIndex: file.similarityIndex } : {}),
				isNewFile: file.isNewFile,
				isDeletedFile: file.isDeletedFile,
				isBinary: file.isBinary,
				language,
				blockKind,
				truncated: truncated.truncated,
				lineCount: truncated.lines.length,
			});
		}
	}

	return slices;
}

/**
 * Extract identifier candidates from diff text or changed lines for targeted
 * `git grep` single-line signature lookups.
 */
export function extractIdentifierCandidates(
	diffTextOrLines: string | readonly string[],
	maxCandidates = 12,
): string[] {
	const rawLines = typeof diffTextOrLines === "string"
		? diffTextOrLines.split(/\r?\n/)
		: diffTextOrLines;

	const changedScores = new Map<string, number>();
	for (const line of rawLines) {
		if (line.startsWith("@@") || line.startsWith("+++") || line.startsWith("---")) continue;
		const weight = line.startsWith("+") || line.startsWith("-") ? 3 : 1;
		const codeLine = stripDiffPrefix(line);
		const matches = codeLine.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? [];
		for (const token of matches) {
			if (IDENTIFIER_STOP_WORDS.has(token.toLowerCase())) continue;
			if (/^[A-Z0-9_]+$/.test(token) && token.length <= 3) continue;
			const bonus = token.includes("_") || /[a-z][A-Z]/.test(token) ? 1 : 0;
			changedScores.set(token, (changedScores.get(token) ?? 0) + weight + bonus);
		}
	}

	return [...changedScores.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, Math.max(0, maxCandidates))
		.map(([token]) => token);
}

/**
 * Assemble bounded Code Defense context combining diff slices and `git grep`
 * single-line signatures while strictly enforcing `maxTotalLines <= 60`.
 */
export function assembleBoundedDefenseContext(
	slices: ReadonlyArray<Pick<SlicedDiffSymbol, "filePath" | "symbolName" | "diffText">>,
	grepSignatures: ReadonlyArray<string>,
	maxTotalLines: number = MAX_TOTAL_DEFENSE_CONTEXT_LINES,
): BoundedDefenseContext {
	const hardLimit = Math.max(1, Math.min(maxTotalLines, MAX_TOTAL_DEFENSE_CONTEXT_LINES));
	const outLines: string[] = [];
	let includedSlices = 0;
	let includedSignatures = 0;

	const cleanedSignatures = grepSignatures
		.map((s) => s.replace(/\r?\n/g, " ").trim())
		.filter((s) => s.length > 0);
	const reservedSigBudget = cleanedSignatures.length > 0
		? Math.min(cleanedSignatures.length + 1, Math.max(2, Math.floor(hardLimit * 0.25)))
		: 0;
	const diffBudget = Math.max(1, hardLimit - reservedSigBudget);

	for (const slice of slices) {
		if (outLines.length >= diffBudget) break;
		const header = `// [${slice.filePath}] symbol: ${slice.symbolName}`;
		const sliceLines = slice.diffText ? slice.diffText.split(/\r?\n/) : [];
		if (outLines.length + 1 > diffBudget) break;
		outLines.push(header);
		includedSlices += 1;
		for (const line of sliceLines) {
			if (outLines.length >= diffBudget) break;
			outLines.push(line);
		}
	}

	if (cleanedSignatures.length > 0 && outLines.length + 1 < hardLimit) {
		outLines.push("// [grep signatures]");
		for (const sig of cleanedSignatures) {
			if (outLines.length >= hardLimit) break;
			outLines.push(sig);
			includedSignatures += 1;
		}
	}

	const finalLines = outLines.slice(0, hardLimit);
	return {
		contextText: finalLines.join("\n"),
		totalLines: finalLines.length,
		includedSlices,
		includedSignatures,
	};
}
