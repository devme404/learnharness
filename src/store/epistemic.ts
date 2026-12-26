/**
 * EpistemicStore — append-only cognitive event ledger (`events.jsonl`),
 * cold archive shard reader (`events-archive-*.jsonl`), and recurring error log
 * (`error-log.jsonl`).
 *
 * Implements `EpistemicStore` from `src/core/ports.ts` using paths centralized in
 * `config.ts` (`EPISTEMIC_FILES`). File reads go through a bounded,
 * revision-aware JSONL cache (`epistemic-cache.ts`); the ledger files remain
 * the sole source of truth and every returned array/object is a caller copy.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { EPISTEMIC_FILES } from "../../config.ts";
import type { EpistemicEvent, RecurringErrorEntry } from "../core/contracts/epistemic.ts";
import type { EpistemicStore } from "../core/ports.ts";
import { setEpistemicEventsMeta } from "../core/epistemic/replay-cache.ts";
import {
	CachedJsonlReader,
	parseJsonlValid,
	peekFileRevision,
	type JsonlCacheStats,
	type JsonlParseResult,
} from "./epistemic-cache.ts";

export { parseJsonlValid };
export type { JsonlCacheStats, JsonlParseResult };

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

function isInvalidEventTimestamp(event: EpistemicEvent): boolean {
	return !Number.isFinite(Date.parse(event.timestamp));
}

export function cloneEpistemicEvent(event: EpistemicEvent): EpistemicEvent {
	return {
		...event,
		...(event.repUsed ? { repUsed: { ...event.repUsed } } : {}),
		...(event.fireCredit ? { fireCredit: { ...event.fireCredit } } : {}),
	};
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
	const reader = new CachedJsonlReader();
	let knownEventIds = new Set<string>();
	let knownCombinedRevision: string | null = null;

	function archiveRevisionPart(archiveFiles: ReadonlyArray<string>): string {
		return archiveFiles.map((file) => peekFileRevision(file)).join("|");
	}

	function combinedRevisionToken(includeArchived: boolean): string {
		const active = peekFileRevision(paths.events);
		if (!includeArchived) return `active:${active};archives:excluded`;
		const archives = archiveRevisionPart(listArchiveFiles(paths));
		return `active:${active};archives:${archives}`;
	}

	function readStoreSnapshot(includeArchived: boolean): {
		events: EpistemicEvent[];
		revision: string;
		timestampsValid: boolean;
	} {
		const archiveFiles = includeArchived ? listArchiveFiles(paths) : [];
		const archiveReads = archiveFiles.map((file) => ({
			file,
			read: reader.read(file, isEpistemicEvent, isInvalidEventTimestamp),
		}));
		const active = reader.read(paths.events, isEpistemicEvent, isInvalidEventTimestamp);
		const events: EpistemicEvent[] = [];
		if (includeArchived) {
			for (const archive of archiveReads) events.push(...archive.read.items);
		}
		events.push(...active.items);
		// Derive the revision from the same validated reads that produced the
		// items, so a concurrent file change can never tag old content with a
		// newer revision and poison replay caches.
		const activeToken = `${path.resolve(/* turbopackIgnore: true */ paths.events)}=${active.revision}`;
		const revision = includeArchived
			? `active:${activeToken};archives:${archiveReads
					.map(({ file, read }) => `${path.resolve(/* turbopackIgnore: true */ file)}=${read.revision}`)
					.join("|")}`
			: `active:${activeToken};archives:excluded`;
		const timestampsValid =
			active.timestampsValid && archiveReads.every((archive) => archive.read.timestampsValid);
		return { events, revision, timestampsValid };
	}

	function ensureKnownIdsLoaded(): void {
		if (knownCombinedRevision !== null && knownCombinedRevision === combinedRevisionToken(true)) {
			return;
		}
		const snapshot = readStoreSnapshot(true);
		knownEventIds = new Set(snapshot.events.map((event) => event.eventId));
		knownCombinedRevision = snapshot.revision;
	}

	const store: EpistemicStore = {
		appendEvents(events: ReadonlyArray<EpistemicEvent>): number {
			if (events.length === 0) return 0;
			ensureKnownIdsLoaded();

			const toAppend: EpistemicEvent[] = [];
			const seenInBatch = new Set<string>();
			for (const event of events) {
				if (!isEpistemicEvent(event)) continue;
				if (knownEventIds.has(event.eventId) || seenInBatch.has(event.eventId)) continue;
				seenInBatch.add(event.eventId);
				toAppend.push(event);
			}
			if (toAppend.length === 0) return 0;

			fs.mkdirSync(path.dirname(paths.events), { recursive: true });
			const payload = toAppend.map((event) => JSON.stringify(event)).join("\n") + "\n";
			fs.appendFileSync(/* turbopackIgnore: true */ paths.events, payload, "utf-8");
			const recorded = reader.recordAppend(
				paths.events,
				toAppend,
				Buffer.byteLength(payload, "utf8"),
				isInvalidEventTimestamp,
			);
			if (recorded === null) reader.invalidate(paths.events);
			for (const event of toAppend) knownEventIds.add(event.eventId);
			knownCombinedRevision = combinedRevisionToken(true);
			return toAppend.length;
		},

		readEvents(includeArchived = false): EpistemicEvent[] {
			const snapshot = readStoreSnapshot(includeArchived);
			const result = snapshot.events.map(cloneEpistemicEvent);
			setEpistemicEventsMeta(result, {
				revision: snapshot.revision,
				timestampsValid: snapshot.timestampsValid,
			});
			return result;
		},

		appendRecurringError(entry: RecurringErrorEntry): void {
			if (!isRecurringErrorEntry(entry)) return;
			fs.mkdirSync(path.dirname(paths.errorLog), { recursive: true });
			const payload = `${JSON.stringify(entry)}\n`;
			fs.appendFileSync(/* turbopackIgnore: true */ paths.errorLog, payload, "utf-8");
			const recorded = reader.recordAppend(paths.errorLog, [entry], Buffer.byteLength(payload, "utf8"));
			if (recorded === null) reader.invalidate(paths.errorLog);
		},

		readRecurringErrors(): RecurringErrorEntry[] {
			const result = reader.read(paths.errorLog, isRecurringErrorEntry);
			return result.items.map((entry) => ({ ...entry }));
		},
	};

	storeCacheReaders.set(store, reader);
	return store;
}

const storeCacheReaders = new WeakMap<EpistemicStore, CachedJsonlReader>();

export function getEpistemicStoreCacheStats(store: EpistemicStore): JsonlCacheStats {
	const reader = storeCacheReaders.get(store);
	if (!reader) {
		throw new Error("Store was not created by createEpistemicStore");
	}
	return reader.getStats();
}

export function resetEpistemicStoreCacheStats(store: EpistemicStore): void {
	const reader = storeCacheReaders.get(store);
	if (!reader) return;
	reader.resetStats();
}

export const epistemicStore: EpistemicStore = createEpistemicStore();
