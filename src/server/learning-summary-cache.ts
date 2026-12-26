/**
 * Bounded, revision-aware caches for the read-only learning summary export.
 *
 * The published summary is derived from chat summaries, course lifecycles and
 * separate practice-timing files. Re-reading every unchanged timing file and
 * recomputing the same duration calibration on every refresh is avoidable:
 *
 *  - Practice timing entries are keyed by the timing file's high-resolution
 *    filesystem revision (device/inode/mode/size/mtime/ctime/birthtime) and
 *    validated on every read. Missing files are cached only after the normal
 *    reader returned an empty list; corrupt or unreadable files are never
 *    cached and delete any stale entry.
 *  - Duration calibration results are keyed by a caller-computed semantic
 *    revision. The cache is small and LRU-bounded; callers may decline
 *    admission (for example when a timing read failed), and hits return a
 *    fresh clone so callers cannot poison the cached value.
 *
 * Nothing here is authoritative: disk stays the source of truth and every
 * access revalidates its revision before reuse.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import type { DurationCalibrationResult } from "../core/scheduler/calibration.ts";

export interface PracticeTimingLike {
	problemCallId: string;
	activeMs: number;
	submitted: boolean;
}

export interface PracticeTimingCacheStats {
	entries: number;
	maxEntries: number;
	bytes: number;
	maxBytes: number;
	hits: number;
	misses: number;
	reads: number;
	errors: number;
}

export interface CalibrationResultCacheStats {
	entries: number;
	maxEntries: number;
	bytes: number;
	maxBytes: number;
	hits: number;
	misses: number;
}

export interface LearningSummaryCacheStats {
	practiceTiming: PracticeTimingCacheStats;
	calibration: CalibrationResultCacheStats;
}

const TIMING_CACHE_MAX_ENTRIES = 512;
const TIMING_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const CALIBRATION_CACHE_MAX_ENTRIES = 16;
const CALIBRATION_CACHE_MAX_BYTES = 256 * 1024;
const CHAT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

interface CachedTimingFile {
	revision: string;
	timings: PracticeTimingLike[];
	bytes: number;
}

interface CachedCalibrationResult {
	result: DurationCalibrationResult;
	bytes: number;
}

const timingCache = new Map<string, CachedTimingFile>();
let timingCacheBytes = 0;
const timingStats = {
	hits: 0,
	misses: 0,
	reads: 0,
	errors: 0,
};

const calibrationCache = new Map<string, CachedCalibrationResult>();
let calibrationCacheBytes = 0;
const calibrationStats = {
	hits: 0,
	misses: 0,
};

type FileRevision =
	| { ok: true; revision: string }
	| { ok: false };

/** Same path rules as the practice-timing store (derived here so this helper
 *  does not modify or depend on that store's write lock surface). */
function timingFile(chatId: string): string | null {
	if (!CHAT_ID_PATTERN.test(chatId)) return null;
	return path.join(PATHS.data, "practice-timing", `${chatId}.json`);
}

function timingFileRevision(file: string): FileRevision {
	try {
		const stat = fs.statSync(file, { bigint: true });
		if (!stat.isFile()) {
			return {
				ok: true,
				revision: `nonfile:${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}`,
			};
		}
		return {
			ok: true,
			revision: `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`,
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { ok: true, revision: "missing" };
		}
		return { ok: false };
	}
}

function cloneTimings<T extends PracticeTimingLike>(
	timings: ReadonlyArray<T>,
): T[] {
	return timings.map((timing) => ({ ...timing }));
}

function timingBytes(timings: ReadonlyArray<PracticeTimingLike>): number {
	try {
		return 128 + JSON.stringify(timings).length * 2;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

function removeTimingEntry(file: string): void {
	const previous = timingCache.get(file);
	if (!previous) return;
	timingCache.delete(file);
	timingCacheBytes -= previous.bytes;
}

function cacheTimingFile(
	file: string,
	revision: string,
	timings: ReadonlyArray<PracticeTimingLike>,
): void {
	const bytes = timingBytes(timings);
	removeTimingEntry(file);
	if (
		!Number.isFinite(bytes) ||
		bytes > TIMING_CACHE_MAX_BYTES ||
		timingCache.size >= TIMING_CACHE_MAX_ENTRIES ||
		timingCacheBytes + bytes > TIMING_CACHE_MAX_BYTES
	) {
		return;
	}
	timingCache.set(file, {
		revision,
		timings: cloneTimings(timings),
		bytes,
	});
	timingCacheBytes += bytes;
}

/** Current timing-file revision, or null when only an uncached read is safe. */
export function practiceTimingRevision(chatId: string): string | null {
	const file = timingFile(chatId);
	if (!file) return null;
	const current = timingFileRevision(file);
	return current.ok ? current.revision : null;
}

/** Reads practice timing through a bounded revision-validated cache. The
 *  ordinary reader is still called on every miss; reader failures propagate
 *  unchanged and are never cached. */
export function readPracticeTimingCached<T extends PracticeTimingLike>(
	chatId: string,
	reader: (chatId: string) => T[],
): T[] {
	const file = timingFile(chatId);
	if (!file) {
		timingStats.reads++;
		return cloneTimings(reader(chatId));
	}
	const before = timingFileRevision(file);
	if (!before.ok) {
		removeTimingEntry(file);
		try {
			const records = reader(chatId);
			timingStats.reads++;
			return cloneTimings(records);
		} catch (error) {
			timingStats.errors++;
			throw error;
		}
	}
	const existing = timingCache.get(file) as CachedTimingFile | undefined;
	if (existing && existing.revision === before.revision) {
		// Refresh LRU order.
		timingCache.delete(file);
		timingCache.set(file, existing);
		timingStats.hits++;
		return cloneTimings(existing.timings as T[]);
	}
	timingStats.misses++;
	if (existing) removeTimingEntry(file);
	let records: T[];
	try {
		records = reader(chatId);
		timingStats.reads++;
	} catch (error) {
		removeTimingEntry(file);
		timingStats.errors++;
		throw error;
	}
	const after = timingFileRevision(file);
	if (after.ok && after.revision === before.revision) {
		cacheTimingFile(file, before.revision, records);
	} else {
		// The file changed mid-read (or its revision became unavailable):
		// return what was read, but do not admit it under a stale revision.
		removeTimingEntry(file);
	}
	return cloneTimings(records);
}

function cloneCalibrationResult(
	result: DurationCalibrationResult,
): DurationCalibrationResult {
	return {
		...result,
		groups: result.groups.map((group) => ({ ...group })),
	};
}

function calibrationResultBytes(result: DurationCalibrationResult): number {
	try {
		return 128 + JSON.stringify(result).length * 2;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

function removeCalibrationEntry(key: string): void {
	const previous = calibrationCache.get(key);
	if (!previous) return;
	calibrationCache.delete(key);
	calibrationCacheBytes -= previous.bytes;
}

/** Returns a cached calibration result keyed by the caller's semantic input
 *  revision, or computes it. Callers return `cacheable: false` for failed or
 *  unstable reads so errors are never stored. */
export function cachedCalibrationResult(
	key: string,
	compute: () => { result: DurationCalibrationResult; cacheable: boolean },
): DurationCalibrationResult {
	const existing = calibrationCache.get(key);
	if (existing) {
		// Refresh LRU order and return a caller-safe clone.
		calibrationCache.delete(key);
		calibrationCache.set(key, existing);
		calibrationStats.hits++;
		return cloneCalibrationResult(existing.result);
	}
	calibrationStats.misses++;
	const { result, cacheable } = compute();
	if (!cacheable) return result;
	const stored = cloneCalibrationResult(result);
	const bytes = calibrationResultBytes(stored);
	if (!Number.isFinite(bytes) || bytes > CALIBRATION_CACHE_MAX_BYTES) {
		return result;
	}
	removeCalibrationEntry(key);
	while (
		calibrationCache.size >= CALIBRATION_CACHE_MAX_ENTRIES ||
		calibrationCacheBytes + bytes > CALIBRATION_CACHE_MAX_BYTES
	) {
		const oldest = calibrationCache.keys().next().value;
		if (oldest === undefined) break;
		removeCalibrationEntry(oldest);
	}
	if (calibrationCacheBytes + bytes > CALIBRATION_CACHE_MAX_BYTES) {
		return result;
	}
	calibrationCache.set(key, { result: stored, bytes });
	calibrationCacheBytes += bytes;
	return result;
}

export function learningSummaryCacheStats(): LearningSummaryCacheStats {
	return {
		practiceTiming: {
			entries: timingCache.size,
			maxEntries: TIMING_CACHE_MAX_ENTRIES,
			bytes: timingCacheBytes,
			maxBytes: TIMING_CACHE_MAX_BYTES,
			...timingStats,
		},
		calibration: {
			entries: calibrationCache.size,
			maxEntries: CALIBRATION_CACHE_MAX_ENTRIES,
			bytes: calibrationCacheBytes,
			maxBytes: CALIBRATION_CACHE_MAX_BYTES,
			...calibrationStats,
		},
	};
}

/** Test seam: clears cached snapshots and counters. */
export function resetLearningSummaryCaches(): void {
	timingCache.clear();
	timingCacheBytes = 0;
	timingStats.hits = 0;
	timingStats.misses = 0;
	timingStats.reads = 0;
	timingStats.errors = 0;
	calibrationCache.clear();
	calibrationCacheBytes = 0;
	calibrationStats.hits = 0;
	calibrationStats.misses = 0;
}
