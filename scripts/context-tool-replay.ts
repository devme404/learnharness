/**
 * Phase 10 local tool-usage replay preparation — explicit read-only chats dir.
 *
 * Usage:
 *   tsx scripts/context-tool-replay.ts --source <chats-dir>
 *       [--max-files <n>] [--max-bytes <n>]
 *
 * Read-only aggregate replay, not a quality evaluation:
 *   - the explicit source directory is read through `readChatSource` only;
 *     no data-dir/env store, graph, ledger, network, model call or write path;
 *   - quiz/conclude/read calls and results are inspected in real message order;
 *     call/result pairing requires an exact nonempty toolCallId, never a guess;
 *     unmatched calls stay pending and unmatched results stay unmatched;
 *   - argument errors are limited to observable object/required/type/value
 *     mismatches against the current schema, never inferred intent; older
 *     calls may legitimately lack fields that are required today, so these
 *     are reported separately and never counted as historical call failures;
 *   - success/failure/indeterminate come only from the recorded toolResult
 *     (isError), independent of current-schema field differences;
 *   - tool-output recycling uses the existing `recycleToolOutputs` on each
 *     real message prefix under a clearly SIMULATED tight pressure;
 *     its saved characters are an offline upper bound, not online savings;
 *     original payloads and active compaction visibility boundaries are
 *     verified on every prefix and failures are counted, never hidden;
 *   - output contains only fixed keys, fixed enums and numbers: no raw text,
 *     ids, paths, error details, hashes or dynamic session keys;
 *   - observed failure rates are NOT evidence of a new version's quality.
 */

import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { activeCompactionOf, keptIndexFor } from "../src/core/compaction.ts";
import type { ContextSourceStats } from "../src/core/context-replay.ts";
import type { ChatRecord } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { recycleToolOutputs, type ToolOutputPressure } from "../src/agent/tool-context.ts";
import {
	ContextReplayCliError,
	readChatSource,
} from "./context-replay.ts";

const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const TARGET_TOOLS = ["quiz", "conclude", "read"] as const;
type TargetTool = (typeof TARGET_TOOLS)[number];

/** Deliberately artificial tight pressure used only to expose an upper bound. */
export const SIMULATED_TIGHT_PRESSURE: ToolOutputPressure = {
	kind: "tight",
	reason: "model_window",
	estimatedTokens: 2,
	limitTokens: 1,
};

export const HELP_TEXT = `Usage:
  tsx scripts/context-tool-replay.ts --source <chats-dir> [--max-files <n>] [--max-bytes <n>]
`;

export type ContextToolReplayCliErrorCode =
	| "unknown-argument"
	| "duplicate-argument"
	| "missing-value"
	| "invalid-integer"
	| "source-required";

export class ContextToolReplayCliError extends Error {
	readonly code: ContextToolReplayCliErrorCode;
	constructor(code: ContextToolReplayCliErrorCode) {
		super(code);
		this.name = "ContextToolReplayCliError";
		this.code = code;
	}
}

export type ParsedToolReplayArgs =
	| { mode: "help" }
	| { mode: "replay"; source: string; maxFiles: number; maxBytes: number };

function positiveInt(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw)) throw new ContextToolReplayCliError("invalid-integer");
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new ContextToolReplayCliError("invalid-integer");
	}
	return parsed;
}

export function parseArgs(argv: readonly string[]): ParsedToolReplayArgs {
	const args = [...argv];
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		return { mode: "help" };
	}
	const known = new Set(["--source", "--max-files", "--max-bytes"]);
	const values = new Map<string, string>();
	while (args.length > 0) {
		const token = args.shift()!;
		if (token === "--help" || token === "-h") return { mode: "help" };
		let flag = token;
		let value: string | undefined;
		const equals = token.indexOf("=");
		if (equals > 0) {
			flag = token.slice(0, equals);
			value = token.slice(equals + 1);
		}
		if (!known.has(flag)) throw new ContextToolReplayCliError("unknown-argument");
		if (values.has(flag)) throw new ContextToolReplayCliError("duplicate-argument");
		if (value === undefined) {
			value = args.shift();
			if (value === undefined) throw new ContextToolReplayCliError("missing-value");
		}
		if (value.length === 0) throw new ContextToolReplayCliError("missing-value");
		values.set(flag, value);
	}
	const source = values.get("--source");
	if (!source) throw new ContextToolReplayCliError("source-required");
	return {
		mode: "replay",
		source,
		maxFiles: values.has("--max-files")
			? positiveInt(values.get("--max-files")!)
			: DEFAULT_MAX_FILES,
		maxBytes: values.has("--max-bytes")
			? positiveInt(values.get("--max-bytes")!)
			: DEFAULT_MAX_BYTES,
	};
}

type ArgumentError = "invalidObject" | "missingRequired" | "invalidType" | "invalidValue";

export interface ToolReplayStats {
	calls: number;
	results: number;
	matched: number;
	success: number;
	failure: number;
	indeterminate: number;
	pending: number;
	unmatchedResults: number;
	missingIdCalls: number;
	missingIdResults: number;
	argumentInvalidObject: number;
	argumentMissingRequired: number;
	argumentInvalidType: number;
	argumentInvalidValue: number;
	callArgumentChars: number;
	resultTextChars: number;
}

export interface ToolReplayReport {
	kind: "phase10-context-tool-replay";
	version: 1;
	basis: "historical-observed-prefix-replay";
	qualityConclusion: "not-established";
	failureRateUse: "observational-only-not-version-quality";
	pressure: "simulated-tight-capacity-upper-bound-not-online-savings";
	source: ContextSourceStats;
	records: {
		read: number;
		withMessages: number;
		withTargetCalls: number;
		withTargetResults: number;
	};
	messages: {
		total: number;
		prefixChecks: number;
		compactionMarkers: number;
	};
	tools: Record<TargetTool, ToolReplayStats>;
	arguments: {
		calls: number;
		valid: number;
		invalidObject: number;
		missingRequired: number;
		invalidType: number;
		invalidValue: number;
	};
	messageBody: {
		totalChars: number;
		userChars: number;
		assistantChars: number;
		toolResultChars: number;
		otherChars: number;
		maxMessageChars: number;
		targetCallArgumentChars: number;
		targetResultTextChars: number;
		maxTargetResultTextChars: number;
	};
	recycling: {
		prefixChecks: number;
		recycledPrefixChecks: number;
		unchangedPrefixChecks: number;
		fallbackPrefixChecks: number;
		fallbackVisibilityUncertain: number;
		fallbackOther: number;
		recycledOccurrences: number;
		recycledOriginalChars: number;
		projectedReferenceChars: number;
		upperBoundSavedChars: number;
		verification: {
			checks: number;
			verified: number;
			failed: number;
			inputMutationFailures: number;
			sourcePreservationFailures: number;
			payloadMatchFailures: number;
			manifestConsistencyFailures: number;
		};
		compactionBoundary: {
			prefixChecksWithBoundary: number;
			failures: number;
		};
	};
}

function emptyContextStats(): ContextSourceStats {
	return {
		entries: 0,
		jsonCandidates: 0,
		filesRead: 0,
		ignoredNonJson: 0,
		skipped: {
			symlink: 0,
			notRegular: 0,
			invalidName: 0,
			tooLarge: 0,
			malformedJson: 0,
			malformedRecord: 0,
			unsupportedVersion: 0,
			readError: 0,
			truncated: 0,
		},
	};
}

function emptyToolStats(): ToolReplayStats {
	return {
		calls: 0,
		results: 0,
		matched: 0,
		success: 0,
		failure: 0,
		indeterminate: 0,
		pending: 0,
		unmatchedResults: 0,
		missingIdCalls: 0,
		missingIdResults: 0,
		argumentInvalidObject: 0,
		argumentMissingRequired: 0,
		argumentInvalidType: 0,
		argumentInvalidValue: 0,
		callArgumentChars: 0,
		resultTextChars: 0,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function own(record: Record<string, unknown>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(record, key);
}

function safeChars(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? 0;
	} catch {
		return 0;
	}
}

function checkQuizArguments(args: Record<string, unknown>): ArgumentError | null {
	for (const key of ["question", "options", "explanation", "correctAnswer"] as const) {
		if (!own(args, key) || args[key] === undefined) return "missingRequired";
	}
	if (typeof args.question !== "string" || typeof args.explanation !== "string") return "invalidType";
	if (!isNonEmptyString(args.question) || !isNonEmptyString(args.explanation)) return "invalidValue";
	if (!Array.isArray(args.options)) return "invalidType";
	for (const option of args.options) {
		if (!isRecord(option) || typeof option.label !== "string") return "invalidType";
		if (!isNonEmptyString(option.label)) return "invalidValue";
		if (own(option, "value") && option.value !== undefined && typeof option.value !== "string") {
			return "invalidType";
		}
	}
	if (args.options.length < 2) return "invalidValue";
	if (typeof args.correctAnswer === "string") {
		if (!isNonEmptyString(args.correctAnswer)) return "invalidValue";
	} else if (Array.isArray(args.correctAnswer)) {
		if (!args.correctAnswer.every((entry) => typeof entry === "string")) return "invalidType";
		if (args.correctAnswer.length === 0 || !args.correctAnswer.every(isNonEmptyString)) return "invalidValue";
	} else {
		return "invalidType";
	}
	if (own(args, "type") && args.type !== undefined &&
		(typeof args.type !== "string" || (args.type !== "predict" && args.type !== "check"))) {
		return typeof args.type !== "string" ? "invalidType" : "invalidValue";
	}
	return null;
}

// Current concludeInputObject requires all five fields; historical calls may
// omit newer ones (rung/missClass/retest) and are still reported as observable
// current-schema differences, not as invocation failures.
function checkConcludeArguments(args: Record<string, unknown>): ArgumentError | null {
	for (const key of ["outcome", "verdict", "rung", "missClass", "retest"] as const) {
		if (!own(args, key) || args[key] === undefined) return "missingRequired";
	}
	if (typeof args.outcome !== "string") return "invalidType";
	if (!["solved", "solvedWithHints", "movedOn", "surrendered", "dismissed"].includes(args.outcome)) {
		return "invalidValue";
	}
	if (typeof args.verdict !== "string") return "invalidType";
	if (!isNonEmptyString(args.verdict)) return "invalidValue";
	if (args.rung !== null) {
		if (typeof args.rung !== "string") return "invalidType";
		if (!["R0", "R1", "R2", "R3", "R4", "R5"].includes(args.rung)) return "invalidValue";
	}
	if (args.missClass !== null) {
		if (typeof args.missClass !== "string") return "invalidType";
		if (!["cue", "discrimination", "execution", "careless", "structural"].includes(args.missClass)) {
			return "invalidValue";
		}
	}
	if (typeof args.retest !== "boolean") return "invalidType";
	return null;
}

function checkReadArguments(args: Record<string, unknown>): ArgumentError | null {
	if (!own(args, "path") || args.path === undefined) return "missingRequired";
	if (typeof args.path !== "string") return "invalidType";
	if (!isNonEmptyString(args.path)) return "invalidValue";
	for (const key of ["offset", "limit"] as const) {
		if (!own(args, key) || args[key] === undefined) continue;
		const value = args[key];
		if (typeof value !== "number" || !Number.isInteger(value)) return "invalidType";
		if (value < 1) return "invalidValue";
	}
	return null;
}

function checkArguments(tool: TargetTool, value: unknown): ArgumentError | null {
	if (!isRecord(value)) return "invalidObject";
	if (tool === "quiz") return checkQuizArguments(value);
	if (tool === "conclude") return checkConcludeArguments(value);
	return checkReadArguments(value);
}

function addArgumentError(stats: ToolReplayStats, error: ArgumentError): void {
	if (error === "invalidObject") stats.argumentInvalidObject++;
	else if (error === "missingRequired") stats.argumentMissingRequired++;
	else if (error === "invalidType") stats.argumentInvalidType++;
	else stats.argumentInvalidValue++;
}

function textChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const block of content) {
		if (typeof block === "string") total += block.length;
		else if (isRecord(block)) {
			if (block.type === "text" && typeof block.text === "string") total += block.text.length;
			else if (block.type === "thinking" && typeof block.thinking === "string") total += block.thinking.length;
			else if (block.type === "toolCall") {
				if (typeof block.name === "string") total += block.name.length;
				total += safeChars(block.arguments);
			}
		}
	}
	return total;
}

function singleTextOf(message: unknown): string | null {
	if (!isRecord(message) || message.role !== "toolResult" || !Array.isArray(message.content)) {
		return null;
	}
	if (message.content.length !== 1) return null;
	const block = message.content[0];
	if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return null;
	return block.text;
}

function emptyReport(source: ContextSourceStats): ToolReplayReport {
	const tools = {
		quiz: emptyToolStats(),
		conclude: emptyToolStats(),
		read: emptyToolStats(),
	};
	return {
		kind: "phase10-context-tool-replay",
		version: 1,
		basis: "historical-observed-prefix-replay",
		qualityConclusion: "not-established",
		failureRateUse: "observational-only-not-version-quality",
		pressure: "simulated-tight-capacity-upper-bound-not-online-savings",
		source,
		records: { read: 0, withMessages: 0, withTargetCalls: 0, withTargetResults: 0 },
		messages: { total: 0, prefixChecks: 0, compactionMarkers: 0 },
		tools,
		arguments: {
			calls: 0,
			valid: 0,
			invalidObject: 0,
			missingRequired: 0,
			invalidType: 0,
			invalidValue: 0,
		},
		messageBody: {
			totalChars: 0,
			userChars: 0,
			assistantChars: 0,
			toolResultChars: 0,
			otherChars: 0,
			maxMessageChars: 0,
			targetCallArgumentChars: 0,
			targetResultTextChars: 0,
			maxTargetResultTextChars: 0,
		},
		recycling: {
			prefixChecks: 0,
			recycledPrefixChecks: 0,
			unchangedPrefixChecks: 0,
			fallbackPrefixChecks: 0,
			fallbackVisibilityUncertain: 0,
			fallbackOther: 0,
			recycledOccurrences: 0,
			recycledOriginalChars: 0,
			projectedReferenceChars: 0,
			upperBoundSavedChars: 0,
			verification: {
				checks: 0,
				verified: 0,
				failed: 0,
				inputMutationFailures: 0,
				sourcePreservationFailures: 0,
				payloadMatchFailures: 0,
				manifestConsistencyFailures: 0,
			},
			compactionBoundary: {
				prefixChecksWithBoundary: 0,
				failures: 0,
			},
		},
	};
}

function addBodyChars(report: ToolReplayReport, message: LhMessage): void {
	const chars = textChars((message as { content?: unknown }).content);
	report.messageBody.totalChars += chars;
	if (chars > report.messageBody.maxMessageChars) report.messageBody.maxMessageChars = chars;
	if (message.role === "user") report.messageBody.userChars += chars;
	else if (message.role === "assistant") report.messageBody.assistantChars += chars;
	else if (message.role === "toolResult") report.messageBody.toolResultChars += chars;
	else report.messageBody.otherChars += chars;
}

export function buildToolReplayReport(
	records: readonly ChatRecord[],
	source: ContextSourceStats = emptyContextStats(),
): ToolReplayReport {
	const report = emptyReport(source);
	report.records.read = records.length;

	for (const record of records) {
		const messages = Array.isArray(record.messages) ? record.messages : [];
		if (messages.length > 0) report.records.withMessages++;
		report.messages.total += messages.length;

		const pending = new Map<string, Array<{ tool: TargetTool }>>();
		let recordTargetCalls = 0;
		let recordTargetResults = 0;

		for (let index = 0; index < messages.length; index++) {
			const message = messages[index]!;
			addBodyChars(report, message);

			if (message.role === "custom" &&
				(message as unknown as { customType?: unknown }).customType === "compaction") {
				report.messages.compactionMarkers++;
			}

			if (message.role === "assistant") {
				const content = (message as { content?: unknown }).content;
				const blocks = Array.isArray(content) ? content : [];
				for (const block of blocks) {
					if (!isRecord(block) || block.type !== "toolCall") continue;
					if (typeof block.name !== "string" || !TARGET_TOOLS.includes(block.name as TargetTool)) {
						continue;
					}
					const tool = block.name as TargetTool;
					const stats = report.tools[tool];
					stats.calls++;
					recordTargetCalls++;
					stats.pending++;
					report.arguments.calls++;

					const argChars = safeChars(block.arguments);
					stats.callArgumentChars += argChars;
					report.messageBody.targetCallArgumentChars += argChars;
					const error = checkArguments(tool, block.arguments);
					if (error === null) report.arguments.valid++;
					else {
						addArgumentError(stats, error);
						report.arguments[error]++;
					}

					const id = typeof block.id === "string" && block.id.length > 0 ? block.id : null;
					if (id === null) {
						stats.missingIdCalls++;
					} else {
						const entries = pending.get(id);
						if (entries) entries.push({ tool });
						else pending.set(id, [{ tool }]);
					}
				}
			} else if (message.role === "toolResult") {
				const result = message as unknown as {
					toolName?: unknown;
					toolCallId?: unknown;
					isError?: unknown;
					content?: unknown;
				};
				if (typeof result.toolName !== "string" ||
					!TARGET_TOOLS.includes(result.toolName as TargetTool)) {
					continue;
				}
				const tool = result.toolName as TargetTool;
				const stats = report.tools[tool];
				stats.results++;
				recordTargetResults++;
				const resultChars = textChars(result.content);
				stats.resultTextChars += resultChars;
				report.messageBody.targetResultTextChars += resultChars;
				if (resultChars > report.messageBody.maxTargetResultTextChars) {
					report.messageBody.maxTargetResultTextChars = resultChars;
				}

				const id = typeof result.toolCallId === "string" && result.toolCallId.length > 0
					? result.toolCallId
					: null;
				let matched = false;
				if (id === null) {
					stats.missingIdResults++;
				} else {
					const entries = pending.get(id);
					const matchIndex = entries?.findIndex((entry) => entry.tool === tool) ?? -1;
					if (entries && matchIndex >= 0) {
						entries.splice(matchIndex, 1);
						if (entries.length === 0) pending.delete(id);
						matched = true;
						stats.matched++;
						stats.pending--;
						if (result.isError === true) stats.failure++;
						else if (result.isError === false) stats.success++;
						else stats.indeterminate++;
					}
				}
				if (!matched) stats.unmatchedResults++;
			}

			if (message.role === "toolResult") {
				evaluatePrefix(report, messages.slice(0, index + 1), index);
			}
		}

		if (recordTargetCalls > 0) report.records.withTargetCalls++;
		if (recordTargetResults > 0) report.records.withTargetResults++;
	}

	return report;
}

function evaluatePrefix(
	report: ToolReplayReport,
	prefix: readonly LhMessage[],
	currentIndex: number,
): void {
	report.messages.prefixChecks++;
	report.recycling.prefixChecks++;
	report.recycling.verification.checks++;

	const originalTexts = prefix.map((message) => singleTextOf(message));
	const beforeRefs = prefix.slice();
	const marker = activeCompactionOf(prefix);
	const keptIndex = marker ? keptIndexFor(prefix, marker) : null;
	if (marker) report.recycling.compactionBoundary.prefixChecksWithBoundary++;

	const result = recycleToolOutputs(prefix as unknown as AgentMessage[], {
		pressure: SIMULATED_TIGHT_PRESSURE,
	});
	const manifest = result.manifest;

	if (manifest.status === "recycled") report.recycling.recycledPrefixChecks++;
	else if (manifest.status === "fallback") {
		report.recycling.fallbackPrefixChecks++;
		if (manifest.reason === "visibility_uncertain") {
			report.recycling.fallbackVisibilityUncertain++;
		} else {
			report.recycling.fallbackOther++;
		}
	} else report.recycling.unchangedPrefixChecks++;

	let inputMutationFailed = false;
	for (let i = 0; i < prefix.length; i++) {
		if (prefix[i] !== beforeRefs[i] || singleTextOf(prefix[i]) !== originalTexts[i]) {
			inputMutationFailed = true;
		}
	}
	if (inputMutationFailed) {
		report.recycling.verification.inputMutationFailures++;
	}

	const changedIndexes: number[] = [];
	if (result.messages.length !== prefix.length) {
		report.recycling.verification.manifestConsistencyFailures++;
	} else {
		for (let i = 0; i < prefix.length; i++) {
			if (result.messages[i] !== prefix[i]) changedIndexes.push(i);
		}
	}
	const entries = manifest.entries;
	let manifestConsistent = changedIndexes.length === entries.length &&
		manifest.recycledCount === entries.length;
	if (!manifestConsistent) report.recycling.verification.manifestConsistencyFailures++;

	let sourceFailed = false;
	let payloadFailed = false;
	let boundaryFailed = false;
	let newOccurrences = 0;
	let newOriginalChars = 0;
	let newProjectedChars = 0;
	let manifestOriginalChars = 0;
	let manifestProjectedChars = 0;

	if (manifestConsistent) {
		for (let position = 0; position < entries.length; position++) {
			const entry = entries[position]!;
			const replacementIndex = changedIndexes[position]!;
			const sourceIndex = entry.recoveryHandle.sourceIndex;
			const sourceText = originalTexts[sourceIndex] ?? null;
			const replacementText = singleTextOf(result.messages[replacementIndex]);
			const duplicateOriginalText = originalTexts[replacementIndex] ?? null;
			manifestOriginalChars += entry.originalChars;
			if (replacementText !== null) manifestProjectedChars += replacementText.length;

			if (
				sourceIndex < 0 ||
				sourceIndex >= replacementIndex ||
				prefix[sourceIndex] !== result.messages[sourceIndex] ||
				sourceText === null ||
				sourceText.length !== entry.originalChars ||
				replacementText === null ||
				replacementText === sourceText ||
				entry.verification.status !== "verified" ||
				entry.verification.originalStillPresent !== true ||
				entry.verification.identicalPayload !== true
			) {
				sourceFailed = true;
			}
			if (duplicateOriginalText === null || duplicateOriginalText !== sourceText) {
				payloadFailed = true;
			}
			if (marker) {
				if (keptIndex === null || keptIndex < 0 ||
					sourceIndex < keptIndex || replacementIndex < keptIndex) {
					boundaryFailed = true;
				}
			}
			if (replacementIndex === currentIndex && !sourceFailed && !payloadFailed && !boundaryFailed) {
				newOccurrences++;
				newOriginalChars += entry.originalChars;
				if (replacementText !== null) newProjectedChars += replacementText.length;
			}
		}
		if (manifest.originalChars !== manifestOriginalChars ||
			manifest.projectedChars !== manifestProjectedChars) {
			report.recycling.verification.manifestConsistencyFailures++;
			manifestConsistent = false;
		}
	}

	if (sourceFailed) report.recycling.verification.sourcePreservationFailures++;
	if (payloadFailed) report.recycling.verification.payloadMatchFailures++;
	if (boundaryFailed) report.recycling.compactionBoundary.failures++;

	const verified = inputMutationFailed === false && manifestConsistent &&
		!sourceFailed && !payloadFailed && !boundaryFailed;
	if (verified) {
		report.recycling.verification.verified++;
		report.recycling.recycledOccurrences += newOccurrences;
		report.recycling.recycledOriginalChars += newOriginalChars;
		report.recycling.projectedReferenceChars += newProjectedChars;
		report.recycling.upperBoundSavedChars += newOriginalChars - newProjectedChars;
	} else {
		report.recycling.verification.failed++;
	}
}

export function main(argv: readonly string[]): number {
	try {
		const parsed = parseArgs(argv);
		if (parsed.mode === "help") {
			process.stdout.write(HELP_TEXT);
			return 0;
		}
		const source = readChatSource(parsed.source, {
			maxFiles: parsed.maxFiles,
			maxBytes: parsed.maxBytes,
		});
		const report = buildToolReplayReport(source.records, source.stats);
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	} catch (error) {
		const code =
			error instanceof ContextToolReplayCliError || error instanceof ContextReplayCliError
				? error.code
				: "unexpected-error";
		process.stderr.write(`context-tool-replay: ${code}\n`);
		return 1;
	}
}

const invokedAsCli =
	process.argv[1] != null &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) process.exitCode = main(process.argv.slice(2));
