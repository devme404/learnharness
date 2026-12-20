/**
 * Phase 0 local context replay CLI — explicit read-only chats directory.
 *
 * Usage:
 *   tsx scripts/context-replay.ts scenarios [--scenarios <json>]
 *   tsx scripts/context-replay.ts replay --source <chats-dir>
 *       [--scenarios <json>] [--max-files <n>] [--max-bytes <n>]
 *
 * Isolation guarantees:
 *   - only the explicitly named chats directory is opened; no data-dir/env
 *     store, epistemic ledger, network, model call or write path is used;
 *   - source directory/symlink entries are rejected or skipped, regular chat
 *     files are opened read-only with O_NOFOLLOW and bounded size;
 *   - stdout is one sanitized aggregate JSON object with no raw text, paths,
 *     chat/course/model identifiers or hashes; errors use fixed codes only;
 *   - scenarios come from the frozen synthetic fixture by default and are
 *     summarized without echoing scenario ids or checkpoint content.
 *
 * This command never makes a real model quality claim. Counterfactual blind
 * review is a separate command/protocol (metadata is included in the report).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ChatRecord } from "../src/core/contracts.ts";
import { CURRENT_CHAT_VERSION } from "../src/core/contracts.ts";
import {
	buildPhase0BaselineReport,
	emptyContextSourceStats,
	isSupportedChatRecord,
	summarizeContextScenarios,
	type ContextSourceStats,
} from "../src/core/context-replay.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCENARIOS_PATH = path.resolve(
	SCRIPT_DIR,
	"..",
	"tests",
	"fixtures",
	"context-quality-scenarios.json",
);
const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const SCENARIO_MAX_BYTES = 8 * 1024 * 1024;
const JSON_FILENAME = /^[A-Za-z0-9_-]+\.json$/;

export const HELP_TEXT = `Usage:
  tsx scripts/context-replay.ts scenarios [--scenarios <json>]
  tsx scripts/context-replay.ts replay --source <chats-dir> [--scenarios <json>] [--max-files <n>] [--max-bytes <n>]
`;

export type ContextReplayCliErrorCode =
	| "unknown-argument"
	| "duplicate-argument"
	| "missing-value"
	| "invalid-integer"
	| "unsupported-command"
	| "source-required"
	| "unexpected-source"
	| "source-unavailable"
	| "source-symlink"
	| "source-not-directory"
	| "source-unreadable"
	| "scenarios-unavailable"
	| "scenarios-too-large"
	| "scenarios-json-invalid"
	| "file-open-failed"
	| "file-too-large"
	| "file-not-regular"
	| "file-short-read";

export class ContextReplayCliError extends Error {
	readonly code: ContextReplayCliErrorCode;
	constructor(code: ContextReplayCliErrorCode) {
		super(code);
		this.name = "ContextReplayCliError";
		this.code = code;
	}
}

export interface ParsedScenariosArgs {
	mode: "scenarios";
	scenariosPath: string;
}

export interface ParsedReplayArgs {
	mode: "replay";
	source: string;
	scenariosPath: string;
	maxFiles: number;
	maxBytes: number;
}

export type ParsedArgs =
	| { mode: "help" }
	| ParsedScenariosArgs
	| ParsedReplayArgs;

function positiveInt(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw)) {
		throw new ContextReplayCliError("invalid-integer");
	}
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new ContextReplayCliError("invalid-integer");
	}
	return parsed;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
	const args = [...argv];
	if (args.length === 0) {
		throw new ContextReplayCliError("source-required");
	}
	if (args[0] === "--help" || args[0] === "-h") return { mode: "help" };

	let mode: "scenarios" | "replay" | undefined;
	if (args[0] === "scenarios" || args[0] === "replay") {
		mode = args.shift() as "scenarios" | "replay";
	}

	const values = new Map<string, string>();
	const known = new Set(["--source", "--scenarios", "--max-files", "--max-bytes"]);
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
		if (!known.has(flag)) throw new ContextReplayCliError("unknown-argument");
		if (values.has(flag)) throw new ContextReplayCliError("duplicate-argument");
		if (value === undefined) {
			value = args.shift();
			if (value === undefined) throw new ContextReplayCliError("missing-value");
		}
		if (value.length === 0) throw new ContextReplayCliError("missing-value");
		values.set(flag, value);
	}

	if (mode === undefined) {
		if (!values.has("--source")) {
			throw new ContextReplayCliError("source-required");
		}
		mode = "replay";
	}

	const scenariosPath = values.get("--scenarios") ?? DEFAULT_SCENARIOS_PATH;
	if (mode === "scenarios") {
		if (values.has("--source")) throw new ContextReplayCliError("unexpected-source");
		if ([...values.keys()].some((flag) => flag !== "--scenarios")) {
			throw new ContextReplayCliError("unknown-argument");
		}
		return { mode, scenariosPath };
	}

	const source = values.get("--source");
	if (!source) throw new ContextReplayCliError("source-required");
	const maxFiles = values.has("--max-files")
		? positiveInt(values.get("--max-files")!)
		: DEFAULT_MAX_FILES;
	const maxBytes = values.has("--max-bytes")
		? positiveInt(values.get("--max-bytes")!)
		: DEFAULT_MAX_BYTES;
	return { mode, source, scenariosPath, maxFiles, maxBytes };
}

export function readRegularFileNoFollow(
	filePath: string,
	maxBytes: number,
): string {
	const constants = fs.constants;
	const flags =
		constants.O_RDONLY |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0);
	let fd: number;
	try {
		fd = fs.openSync(filePath, flags);
	} catch {
		throw new ContextReplayCliError("file-open-failed");
	}
	try {
		let stat: fs.Stats;
		try {
			stat = fs.fstatSync(fd);
		} catch {
			throw new ContextReplayCliError("file-open-failed");
		}
		if (!stat.isFile()) throw new ContextReplayCliError("file-not-regular");
		if (stat.size > maxBytes) throw new ContextReplayCliError("file-too-large");
		const buffer = Buffer.allocUnsafe(stat.size);
		let offset = 0;
		while (offset < stat.size) {
			const bytesRead = fs.readSync(
				fd,
				buffer,
				offset,
				stat.size - offset,
				offset,
			);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		if (offset !== stat.size) throw new ContextReplayCliError("file-short-read");
		return buffer.toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

export type JsonSourceValidation<T> =
	| { accept: true; value: T }
	| { accept: false; reason: "unsupportedVersion" | "malformedRecord" };

export interface JsonSourceScanOptions<T, C extends string> {
	maxFiles?: number;
	maxBytes?: number;
	directoryErrors: {
		unavailable: C;
		symlink: C;
		notDirectory: C;
		unreadable: C;
	};
	createError: (code: C) => Error;
	validate: (parsed: unknown) => JsonSourceValidation<T>;
}

/** Shared read-only bounded `*.json` directory scan. Never follows symlinks,
 * never recurses and never writes; invalid entries are counted in stats. */
export function scanJsonSource<T, C extends string>(
	directory: string,
	options: JsonSourceScanOptions<T, C>,
): { records: T[]; stats: ContextSourceStats } {
	const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const stats = emptyContextSourceStats();
	let dirInfo: fs.Stats;
	try {
		dirInfo = fs.lstatSync(directory);
	} catch {
		throw options.createError(options.directoryErrors.unavailable);
	}
	if (dirInfo.isSymbolicLink()) {
		throw options.createError(options.directoryErrors.symlink);
	}
	if (!dirInfo.isDirectory()) {
		throw options.createError(options.directoryErrors.notDirectory);
	}
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch {
		throw options.createError(options.directoryErrors.unreadable);
	}
	names.sort();

	const records: T[] = [];
	for (const name of names) {
		stats.entries++;
		const filePath = path.join(directory, name);
		let entryInfo: fs.Stats;
		try {
			entryInfo = fs.lstatSync(filePath);
		} catch {
			stats.skipped.readError++;
			continue;
		}
		if (entryInfo.isSymbolicLink()) {
			stats.skipped.symlink++;
			continue;
		}
		if (!entryInfo.isFile()) {
			stats.skipped.notRegular++;
			continue;
		}
		if (!name.endsWith(".json")) {
			stats.ignoredNonJson++;
			continue;
		}
		stats.jsonCandidates++;
		if (!JSON_FILENAME.test(name)) {
			stats.skipped.invalidName++;
			continue;
		}
		if (records.length >= maxFiles) {
			stats.skipped.truncated++;
			continue;
		}
		let text: string;
		try {
			text = readRegularFileNoFollow(filePath, maxBytes);
		} catch (error) {
			if (
				error instanceof ContextReplayCliError &&
				error.code === "file-too-large"
			) {
				stats.skipped.tooLarge++;
			} else {
				stats.skipped.readError++;
			}
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text) as unknown;
		} catch {
			stats.skipped.malformedJson++;
			continue;
		}
		const validation = options.validate(parsed);
		if (!validation.accept) {
			stats.skipped[validation.reason]++;
			continue;
		}
		records.push(validation.value);
	}
	stats.filesRead = records.length;
	return { records, stats };
}

export function readScenarioFixture(scenariosPath: string): unknown {
	let info: fs.Stats;
	try {
		info = fs.lstatSync(scenariosPath);
	} catch {
		throw new ContextReplayCliError("scenarios-unavailable");
	}
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new ContextReplayCliError("scenarios-unavailable");
	}
	let text: string;
	try {
		text = readRegularFileNoFollow(scenariosPath, SCENARIO_MAX_BYTES);
	} catch (error) {
		if (
			error instanceof ContextReplayCliError &&
			error.code === "file-too-large"
		) {
			throw new ContextReplayCliError("scenarios-too-large");
		}
		throw new ContextReplayCliError("scenarios-unavailable");
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new ContextReplayCliError("scenarios-json-invalid");
	}
}

export interface ReadChatSourceResult {
	records: ChatRecord[];
	stats: ContextSourceStats;
}

/** Read regular `*.json` chat files from the explicit source directory only.
 * Never follows symlinks, never recurses and never writes. */
export function readChatSource(
	sourceDir: string,
	options: { maxFiles?: number; maxBytes?: number } = {},
): ReadChatSourceResult {
	return scanJsonSource<ChatRecord, ContextReplayCliErrorCode>(sourceDir, {
		...options,
		directoryErrors: {
			unavailable: "source-unavailable",
			symlink: "source-symlink",
			notDirectory: "source-not-directory",
			unreadable: "source-unreadable",
		},
		createError: (code) => new ContextReplayCliError(code),
		validate: (parsed) => {
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				!Array.isArray(parsed)
			) {
				const version = (parsed as { version?: unknown }).version;
				if (
					typeof version === "number" &&
					Number.isFinite(version) &&
					version > CURRENT_CHAT_VERSION
				) {
					return { accept: false, reason: "unsupportedVersion" };
				}
			}
			return isSupportedChatRecord(parsed)
				? { accept: true, value: parsed }
				: { accept: false, reason: "malformedRecord" };
		},
	});
}

export function main(argv: readonly string[]): number {
	try {
		const parsed = parseArgs(argv);
		if (parsed.mode === "help") {
			process.stdout.write(HELP_TEXT);
			return 0;
		}
		const scenarios = readScenarioFixture(parsed.scenariosPath);
		if (parsed.mode === "scenarios") {
			const report = summarizeContextScenarios(scenarios);
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
			return 0;
		}
		const source = readChatSource(parsed.source, {
			maxFiles: parsed.maxFiles,
			maxBytes: parsed.maxBytes,
		});
		const report = buildPhase0BaselineReport({
			scenarios,
			records: source.records,
			source: source.stats,
		});
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	} catch (error) {
		const code =
			error instanceof ContextReplayCliError
				? error.code
				: "unexpected-error";
		process.stderr.write(`context-replay: ${code}\n`);
		return 1;
	}
}

const invokedAsCli =
	process.argv[1] != null &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) process.exitCode = main(process.argv.slice(2));
