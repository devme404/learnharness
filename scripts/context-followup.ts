/**
 * Phase 0 local context-followup observation CLI — explicit read-only chats
 * directory and explicit local epistemic events.jsonl.
 *
 * Usage:
 *   tsx scripts/context-followup.ts --source <chats-dir> --events <events.jsonl>
 *       [--max-files <n>] [--max-bytes <n>] [--max-event-bytes <n>]
 *
 * Isolation guarantees:
 *   - only the explicitly named source directory and events file are opened;
 *     no data-dir/env store, network, model call or write path is used;
 *   - source loading reuses readChatSource (read-only, symlinks rejected or
 *     skipped, bounded size); the events file is read-only with O_NOFOLLOW,
 *     symlink rejection and bounded size, then validated by the existing
 *     EpistemicStore JSONL validation;
 *   - stdout is one small sanitized aggregate JSON object with only 24h/7d
 *     independent follow-up and high-confidence recurrence numerator/
 *     denominator/missing states; raw text, paths, chat/course/model/node ids,
 *     event ids and hashes are never emitted; errors use fixed codes only;
 *   - events are post-hoc observations only and are never fed into historical
 *     as-of replay.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ChatRecord, EpistemicEvent } from "../src/core/contracts.ts";
import { summarizeModelEffectivenessBaseline } from "../src/core/context-replay.ts";
import { createEpistemicStore } from "../src/store/epistemic.ts";
import {
	ContextReplayCliError,
	readChatSource,
} from "./context-replay.ts";

const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_EVENT_BYTES = 32 * 1024 * 1024;

export const HELP_TEXT = `Usage:
  tsx scripts/context-followup.ts --source <chats-dir> --events <events.jsonl> [--max-files <n>] [--max-bytes <n>] [--max-event-bytes <n>]
`;

export type ContextFollowupCliErrorCode =
	| "unknown-argument"
	| "duplicate-argument"
	| "missing-value"
	| "invalid-integer"
	| "source-required"
	| "events-required"
	| "events-unavailable"
	| "events-symlink"
	| "events-not-file"
	| "events-too-large"
	| "events-read-failed";

export class ContextFollowupCliError extends Error {
	readonly code: ContextFollowupCliErrorCode;
	constructor(code: ContextFollowupCliErrorCode) {
		super(code);
		this.name = "ContextFollowupCliError";
		this.code = code;
	}
}

export interface ParsedFollowupArgs {
	mode: "followup";
	source: string;
	events: string;
	maxFiles: number;
	maxBytes: number;
	maxEventBytes: number;
}

function positiveInt(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw)) {
		throw new ContextFollowupCliError("invalid-integer");
	}
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new ContextFollowupCliError("invalid-integer");
	}
	return parsed;
}

export function parseArgs(
	argv: readonly string[],
): ParsedFollowupArgs | { mode: "help" } {
	const args = [...argv];
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		return { mode: "help" };
	}
	const known = new Set([
		"--source",
		"--events",
		"--max-files",
		"--max-bytes",
		"--max-event-bytes",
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
		if (!known.has(flag)) throw new ContextFollowupCliError("unknown-argument");
		if (values.has(flag)) {
			throw new ContextFollowupCliError("duplicate-argument");
		}
		if (value === undefined) {
			value = args.shift();
			if (value === undefined) {
				throw new ContextFollowupCliError("missing-value");
			}
		}
		if (value.length === 0) throw new ContextFollowupCliError("missing-value");
		values.set(flag, value);
	}
	const source = values.get("--source");
	if (!source) throw new ContextFollowupCliError("source-required");
	const events = values.get("--events");
	if (!events) throw new ContextFollowupCliError("events-required");
	const maxFiles = values.has("--max-files")
		? positiveInt(values.get("--max-files")!)
		: DEFAULT_MAX_FILES;
	const maxBytes = values.has("--max-bytes")
		? positiveInt(values.get("--max-bytes")!)
		: DEFAULT_MAX_BYTES;
	const maxEventBytes = values.has("--max-event-bytes")
		? positiveInt(values.get("--max-event-bytes")!)
		: DEFAULT_MAX_EVENT_BYTES;
	return { mode: "followup", source, events, maxFiles, maxBytes, maxEventBytes };
}

/** Read and validate an explicit local events.jsonl read-only. The file must
 * be a regular non-symlink file within maxBytes; JSONL line validation reuses
 * the project EpistemicStore reader so corrupt/invalid lines follow existing
 * ledger semantics. */
export function readEventLedger(
	eventsPath: string,
	options: { maxBytes?: number } = {},
): EpistemicEvent[] {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_EVENT_BYTES;
	let info: fs.Stats;
	try {
		info = fs.lstatSync(eventsPath);
	} catch {
		throw new ContextFollowupCliError("events-unavailable");
	}
	if (info.isSymbolicLink()) throw new ContextFollowupCliError("events-symlink");
	if (!info.isFile()) throw new ContextFollowupCliError("events-not-file");
	if (info.size > maxBytes) throw new ContextFollowupCliError("events-too-large");

	const constants = fs.constants;
	let fd: number;
	try {
		fd = fs.openSync(
			eventsPath,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
	} catch {
		throw new ContextFollowupCliError("events-read-failed");
	}
	try {
		let stat: fs.Stats;
		try {
			stat = fs.fstatSync(fd);
		} catch {
			throw new ContextFollowupCliError("events-read-failed");
		}
		if (!stat.isFile()) throw new ContextFollowupCliError("events-not-file");
		if (stat.size > maxBytes) {
			throw new ContextFollowupCliError("events-too-large");
		}
	} finally {
		fs.closeSync(fd);
	}

	const store = createEpistemicStore({
		events: eventsPath,
		errorLog: "",
		archiveDir: "",
		archivePrefix: "events-archive-",
	});
	return store.readEvents(false);
}

export interface FollowupMetricSummary {
	state: "observed" | "no-denominator" | "missing";
	numerator: number;
	denominator: number;
	missing: number;
}

export interface ContextFollowupReport {
	kind: "phase0-context-followup";
	classification: "observational-only";
	realModelQualityConclusion: "not-established";
	observationOnly: true;
	eventsUsedAsHistoricalInput: false;
	followUpWindowMs: { h24: number; d7: number };
	roles: Record<
		"teacher" | "examiner",
		{
			followUp24h: FollowupMetricSummary;
			followUp7d: FollowupMetricSummary;
			highConfidenceErrorRecurrence: FollowupMetricSummary & {
				initialHighConfidenceMisses: number;
			};
		}
	>;
	checks: {
		sourceReadOnly: true;
		writesPerformed: 0;
		networkRequests: 0;
		symlinksFollowed: 0;
		rawContentInReport: false;
		identifiersInReport: false;
		hashesInReport: false;
		missingStatesExplicit: true;
		noRealModelQualityConclusion: true;
	};
	missing: string[];
}

function metricSummary(metric: {
	state: "observed" | "no-denominator" | "missing";
	numerator: number;
	denominator: number;
	missing: number;
}): FollowupMetricSummary {
	return {
		state: metric.state,
		numerator: metric.numerator,
		denominator: metric.denominator,
		missing: metric.missing,
	};
}

export interface ContextFollowupInput {
	records: ReadonlyArray<ChatRecord>;
	events: ReadonlyArray<EpistemicEvent>;
	missingInputs?: ReadonlyArray<string>;
	skippedChats?: number;
}

/** Assemble the small sanitized post-hoc follow-up summary. Reuses the Phase 0
 * model-effectiveness baseline and keeps only numerator/denominator/missing
 * states per role; provider/model/course/ids never enter the output. */
export function buildContextFollowupReport(
	input: ContextFollowupInput,
): ContextFollowupReport {
	const baseline = summarizeModelEffectivenessBaseline({
		records: input.records,
		events: input.events,
		...(input.missingInputs ? { missingInputs: input.missingInputs } : {}),
		...(input.skippedChats !== undefined
			? { skippedChats: input.skippedChats }
			: {}),
	});
	const missing = new Set(baseline.missing);
	if (input.events.length === 0) missing.add("epistemic-events-empty");
	const roleSummary = (role: "teacher" | "examiner") => {
		const source = baseline.roles[role];
		return {
			followUp24h: metricSummary(source.followUp24h),
			followUp7d: metricSummary(source.followUp7d),
			highConfidenceErrorRecurrence: {
				...metricSummary(source.highConfidenceErrorRecurrence),
				initialHighConfidenceMisses:
					source.highConfidenceErrorRecurrence.initialHighConfidenceMisses,
			},
		};
	};
	return {
		kind: "phase0-context-followup",
		classification: "observational-only",
		realModelQualityConclusion: "not-established",
		observationOnly: true,
		eventsUsedAsHistoricalInput: false,
		followUpWindowMs: baseline.followUpWindowMs,
		roles: {
			teacher: roleSummary("teacher"),
			examiner: roleSummary("examiner"),
		},
		checks: {
			sourceReadOnly: true,
			writesPerformed: 0,
			networkRequests: 0,
			symlinksFollowed: 0,
			rawContentInReport: false,
			identifiersInReport: false,
			hashesInReport: false,
			missingStatesExplicit: true,
			noRealModelQualityConclusion: true,
		},
		missing: [...missing].sort(),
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
		const events = readEventLedger(parsed.events, {
			maxBytes: parsed.maxEventBytes,
		});
		const report = buildContextFollowupReport({
			records: source.records,
			events,
		});
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	} catch (error) {
		const code =
			error instanceof ContextFollowupCliError ||
			error instanceof ContextReplayCliError
				? error.code
				: "unexpected-error";
		process.stderr.write(`context-followup: ${code}\n`);
		return 1;
	}
}

const invokedAsCli =
	process.argv[1] != null &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) process.exitCode = main(process.argv.slice(2));
