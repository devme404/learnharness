/**
 * Phase 1 local offline cost & calibration CLI — explicit read-only chats
 * directory plus optional explicit read-only jobs directory.
 *
 * Usage:
 *   tsx scripts/context-cost.ts --source <chats-dir> [--jobs <jobs-dir>]
 *       [--max-files <n>] [--max-bytes <n>]
 *
 * Isolation guarantees:
 *   - only the explicitly named chats/jobs directories are opened read-only;
 *     no data-dir/env store, auth file, settings file, network, model call or
 *     write path is used;
 *   - chats reuse context-replay's readChatSource; jobs use the same
 *     non-symlink, regular-file, bounded-size, read-only discipline;
 *   - stdout is one sanitized aggregate JSON object: no raw content, paths,
 *     chat/job/model/provider identifiers or hashes. Provider/model identities
 *     appear only as in-memory anonymous ordinals; channels/roles/categories
 *     are predefined enums; errors use fixed codes only;
 *   - pricing reuses the existing server callCost/jobCost calculator and the
 *     local Pi catalog (no credentials or network).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { JobRecord } from "../src/core/contracts.ts";
import {
	buildContextCostReport,
	type ContextCostReport,
} from "../src/core/context-cost.ts";
import {
	emptyContextSourceStats,
	type ContextSourceStats,
} from "../src/core/context-replay.ts";
import { callCost, jobCost } from "../src/server/pricing.ts";
import {
	ContextReplayCliError,
	readChatSource,
} from "./context-replay.ts";

const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const JOB_FILENAME = /^[A-Za-z0-9_-]+\.json$/;

export const HELP_TEXT = `Usage:
  tsx scripts/context-cost.ts --source <chats-dir> [--jobs <jobs-dir>] [--max-files <n>] [--max-bytes <n>]
`;

export type ContextCostCliErrorCode =
	| "unknown-argument"
	| "duplicate-argument"
	| "missing-value"
	| "invalid-integer"
	| "source-required"
	| "jobs-unavailable"
	| "jobs-symlink"
	| "jobs-not-directory"
	| "jobs-unreadable";

export class ContextCostCliError extends Error {
	readonly code: ContextCostCliErrorCode;
	constructor(code: ContextCostCliErrorCode) {
		super(code);
		this.name = "ContextCostCliError";
		this.code = code;
	}
}

export interface ParsedCostArgs {
	mode: "cost";
	source: string;
	jobs?: string;
	maxFiles: number;
	maxBytes: number;
}

function positiveInt(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw)) {
		throw new ContextCostCliError("invalid-integer");
	}
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new ContextCostCliError("invalid-integer");
	}
	return parsed;
}

export function parseArgs(
	argv: readonly string[],
): ParsedCostArgs | { mode: "help" } {
	const args = [...argv];
	if (args.length === 0) throw new ContextCostCliError("source-required");
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		return { mode: "help" };
	}
	const known = new Set([
		"--source",
		"--jobs",
		"--max-files",
		"--max-bytes",
	]);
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
		if (!known.has(flag)) throw new ContextCostCliError("unknown-argument");
		if (values.has(flag)) {
			throw new ContextCostCliError("duplicate-argument");
		}
		if (value === undefined) {
			value = args.shift();
			if (value === undefined) {
				throw new ContextCostCliError("missing-value");
			}
		}
		if (value.length === 0) throw new ContextCostCliError("missing-value");
		values.set(flag, value);
	}
	const source = values.get("--source");
	if (!source) throw new ContextCostCliError("source-required");
	const maxFiles = values.has("--max-files")
		? positiveInt(values.get("--max-files")!)
		: DEFAULT_MAX_FILES;
	const maxBytes = values.has("--max-bytes")
		? positiveInt(values.get("--max-bytes")!)
		: DEFAULT_MAX_BYTES;
	const jobs = values.get("--jobs");
	return {
		mode: "cost",
		source,
		...(jobs !== undefined ? { jobs } : {}),
		maxFiles,
		maxBytes,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSupportedJobRecord(value: unknown): value is JobRecord {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		value.id.trim().length > 0 &&
		typeof value.kind === "string" &&
		value.kind.trim().length > 0
	);
}

function readRegularFileNoFollow(filePath: string, maxBytes: number): string {
	const constants = fs.constants;
	const flags =
		constants.O_RDONLY |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0);
	let fd: number;
	try {
		fd = fs.openSync(filePath, flags);
	} catch {
		throw new Error("file-open-failed");
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) throw new Error("file-not-regular");
		if (stat.size > maxBytes) throw new Error("file-too-large");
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
		if (offset !== stat.size) throw new Error("file-short-read");
		return buffer.toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

export interface JobSourceReadResult {
	jobs: JobRecord[];
	stats: ContextSourceStats;
}

/** Read regular `*.json` job files from the explicit jobs directory only.
 * Never follows symlinks, never recurses and never writes. */
export function readJobSource(
	jobsDir: string,
	options: { maxFiles?: number; maxBytes?: number } = {},
): JobSourceReadResult {
	const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const stats = emptyContextSourceStats();
	let dirInfo: fs.Stats;
	try {
		dirInfo = fs.lstatSync(jobsDir);
	} catch {
		throw new ContextCostCliError("jobs-unavailable");
	}
	if (dirInfo.isSymbolicLink()) throw new ContextCostCliError("jobs-symlink");
	if (!dirInfo.isDirectory()) throw new ContextCostCliError("jobs-not-directory");
	let names: string[];
	try {
		names = fs.readdirSync(jobsDir);
	} catch {
		throw new ContextCostCliError("jobs-unreadable");
	}
	names.sort();
	const jobs: JobRecord[] = [];
	for (const name of names) {
		stats.entries++;
		const filePath = path.join(jobsDir, name);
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
		if (!JOB_FILENAME.test(name)) {
			stats.skipped.invalidName++;
			continue;
		}
		if (jobs.length >= maxFiles) {
			stats.skipped.truncated++;
			continue;
		}
		let text: string;
		try {
			text = readRegularFileNoFollow(filePath, maxBytes);
		} catch (error) {
			if (error instanceof Error && error.message === "file-too-large") {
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
		if (!isSupportedJobRecord(parsed)) {
			stats.skipped.malformedRecord++;
			continue;
		}
		jobs.push(parsed);
	}
	stats.filesRead = jobs.length;
	return { jobs, stats };
}

function sourceMissingFromStats(
	prefix: "chat" | "job",
	stats: ContextSourceStats,
): string[] {
	const out: string[] = [];
	if (stats.skipped.symlink > 0) out.push(`${prefix}-symlink-files-rejected`);
	if (stats.skipped.notRegular > 0) out.push(`${prefix}-non-regular-entries-skipped`);
	if (stats.skipped.invalidName > 0) out.push(`${prefix}-invalid-filenames`);
	if (stats.skipped.tooLarge > 0) out.push(`${prefix}-files-too-large`);
	if (stats.skipped.malformedJson > 0) out.push(`${prefix}-malformed-json`);
	if (stats.skipped.malformedRecord > 0) out.push(`${prefix}-malformed-records`);
	if (stats.skipped.unsupportedVersion > 0) out.push(`${prefix}-unsupported-versions`);
	if (stats.skipped.readError > 0) out.push(`${prefix}-file-read-errors`);
	if (stats.skipped.truncated > 0) out.push(`${prefix}-files-truncated`);
	return out;
}

export interface ContextCostCliOutput extends ContextCostReport {
	source: {
		chats: ContextSourceStats;
		jobs:
			| { provided: false; state: "not-provided" }
			| {
					provided: true;
					state: "included";
					stats: ContextSourceStats;
			  };
	};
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
		const sourceMissing = sourceMissingFromStats("chat", source.stats);
		let jobs: JobRecord[] = [];
		let jobStats: ContextSourceStats | undefined;
		if (parsed.jobs !== undefined) {
			const jobSource = readJobSource(parsed.jobs, {
				maxFiles: parsed.maxFiles,
				maxBytes: parsed.maxBytes,
			});
			jobs = jobSource.jobs;
			jobStats = jobSource.stats;
			sourceMissing.push(...sourceMissingFromStats("job", jobStats));
		}
		const report = buildContextCostReport({
			records: source.records,
			jobs,
			price: { callCost, jobCost },
			jobsProvided: parsed.jobs !== undefined,
			sourceMissing,
		});
		const output: ContextCostCliOutput = {
			...report,
			source: {
				chats: source.stats,
				jobs:
					jobStats !== undefined
						? { provided: true, state: "included", stats: jobStats }
						: { provided: false, state: "not-provided" },
			},
		};
		process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
		return 0;
	} catch (error) {
		const code =
			error instanceof ContextCostCliError ||
			error instanceof ContextReplayCliError
				? error.code
				: "unexpected-error";
		process.stderr.write(`context-cost: ${code}\n`);
		return 1;
	}
}

const invokedAsCli =
	process.argv[1] != null &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) process.exitCode = main(process.argv.slice(2));
