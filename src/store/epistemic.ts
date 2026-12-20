/**
 * EpistemicStore — append-only cognitive event ledger (`events.jsonl`),
 * cold archive shard reader (`events-archive-*.jsonl`), and recurring error log
 * (`error-log.jsonl`).
 *
 * Implements `EpistemicStore` from `src/core/ports.ts` using paths centralized in
 * `config.ts` (`EPISTEMIC_FILES`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { EPISTEMIC_FILES } from "../../config.ts";
import type { EpistemicEvent, RecurringErrorEntry } from "../core/contracts/epistemic.ts";
import type { EpistemicStore } from "../core/ports.ts";

export interface EpistemicStorePaths {
	events: string;
	errorLog: string;
	archiveDir: string;
	archivePrefix: string;
}

const VALID_SOURCE_KINDS = new Set([
	"teach_check",
	"practice",
	"flashcard",
	"code_defense",
	"micro_repair",
	"external_sync",
	"section_summary",
	"session_complete",
]);

const VALID_STATUSES = new Set(["demonstrated", "bypassed", "slipped", "failed"]);

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isString(v: unknown): v is string {
	return typeof v === "string";
}

export function isEpistemicEvent(v: unknown): v is EpistemicEvent {
	if (!isRecord(v)) return false;
	if (!isString(v.eventId) || v.eventId.length === 0) return false;
	if (!isString(v.timestamp) || !isString(v.nodeId)) return false;
	if (!isString(v.sourceKind) || !VALID_SOURCE_KINDS.has(v.sourceKind)) return false;
	if (!isString(v.status) || !VALID_STATUSES.has(v.status)) return false;
	if (v.tierEvaluated !== 0 && v.tierEvaluated !== 1 && v.tierEvaluated !== 2 && v.tierEvaluated !== 3) {
		return false;
	}
	if (typeof v.directAttempt !== "boolean") return false;
	if (
		typeof v.hintRung !== "number" ||
		!Number.isInteger(v.hintRung) ||
		v.hintRung < 0 ||
		v.hintRung > 5
	) {
		return false;
	}
	return true;
}

function isRecurringErrorEntry(v: unknown): v is RecurringErrorEntry {
	return (
		isRecord(v) &&
		isString(v.id) &&
		isString(v.errorKind) &&
		isString(v.pattern) &&
		typeof v.count === "number" &&
		Number.isFinite(v.count) &&
		isString(v.firstSeenAt) &&
		isString(v.lastSeenAt)
	);
}

export interface JsonlParseResult<T> {
	items: T[];
	corruptLines: number;
	invalidLines: number;
}

export function parseJsonlValid<T>(
	raw: string,
	isValid: (v: unknown) => v is T,
): JsonlParseResult<T> {
	const items: T[] = [];
	let corruptLines = 0;
	let invalidLines = 0;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isValid(parsed)) items.push(parsed);
			else invalidLines++;
		} catch {
			// Skip corrupt/truncated lines so one torn append never blocks replay.
			corruptLines++;
		}
	}
	return { items, corruptLines, invalidLines };
}

function readJsonlValid<T>(file: string, isValid: (v: unknown) => v is T): T[] {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch {
		return [];
	}
	return parseJsonlValid(raw, isValid).items;
}

function listArchiveFiles(paths: EpistemicStorePaths): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(/* turbopackIgnore: true */ paths.archiveDir);
	} catch {
		return [];
	}
	return entries
		.filter((name) => name.startsWith(paths.archivePrefix) && name.endsWith(".jsonl"))
		.sort()
		.map((name) => path.join(/* turbopackIgnore: true */ paths.archiveDir, name));
}

/**
 * Creates an `EpistemicStore` adapter bound to the provided ledger paths
 * (defaults to `EPISTEMIC_FILES` from `config.ts`).
 */
export function createEpistemicStore(paths: EpistemicStorePaths = EPISTEMIC_FILES): EpistemicStore {
	const knownEventIds = new Set<string>();
	let preloaded = false;

	function ensureKnownIdsLoaded(): void {
		if (preloaded) return;
		for (const archiveFile of listArchiveFiles(paths)) {
			for (const event of readJsonlValid(archiveFile, isEpistemicEvent)) {
				knownEventIds.add(event.eventId);
			}
		}
		for (const event of readJsonlValid(paths.events, isEpistemicEvent)) {
			knownEventIds.add(event.eventId);
		}
		preloaded = true;
	}

	return {
		appendEvents(events: ReadonlyArray<EpistemicEvent>): number {
			if (events.length === 0) return 0;
			ensureKnownIdsLoaded();

			const toAppend: EpistemicEvent[] = [];
			for (const event of events) {
				if (!isEpistemicEvent(event)) continue;
				if (knownEventIds.has(event.eventId)) continue;
				knownEventIds.add(event.eventId);
				toAppend.push(event);
			}
			if (toAppend.length === 0) return 0;

			fs.mkdirSync(path.dirname(paths.events), { recursive: true });
			const payload = toAppend.map((event) => JSON.stringify(event)).join("\n") + "\n";
			fs.appendFileSync(/* turbopackIgnore: true */ paths.events, payload, "utf-8");
			return toAppend.length;
		},

		readEvents(includeArchived = false): EpistemicEvent[] {
			const result: EpistemicEvent[] = [];
			if (includeArchived) {
				for (const archiveFile of listArchiveFiles(paths)) {
					result.push(...readJsonlValid(archiveFile, isEpistemicEvent));
				}
			}
			result.push(...readJsonlValid(paths.events, isEpistemicEvent));
			return result;
		},

		appendRecurringError(entry: RecurringErrorEntry): void {
			if (!isRecurringErrorEntry(entry)) return;
			fs.mkdirSync(path.dirname(paths.errorLog), { recursive: true });
			fs.appendFileSync(/* turbopackIgnore: true */ paths.errorLog, `${JSON.stringify(entry)}\n`, "utf-8");
		},

		readRecurringErrors(): RecurringErrorEntry[] {
			return readJsonlValid(paths.errorLog, isRecurringErrorEntry);
		},
	};
}

export const epistemicStore: EpistemicStore = createEpistemicStore();
