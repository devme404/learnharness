/**
 * Dedicated practice-timing store: per-chat JSON records under
 * data/practice-timing/<chatId>.json. Timer measurements are deliberately
 * kept out of the original chat record — reading or updating timing never
 * rewrites conversation history.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export interface PracticeTimingRecord {
	problemCallId: string;
	activeMs: number;
	submitted: boolean;
}

interface StoredPracticeTimingFile {
	version: 1;
	chatId: string;
	timings: PracticeTimingRecord[];
}

const CHAT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function timingDirectory(): string {
	return path.join(/* turbopackIgnore: true */ PATHS.data, "practice-timing");
}

function timingFile(chatId: string): string | null {
	if (!CHAT_ID_PATTERN.test(chatId)) return null;
	return path.join(/* turbopackIgnore: true */ timingDirectory(), `${chatId}.json`);
}

function validRecord(value: unknown): value is PracticeTimingRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.problemCallId === "string" &&
		record.problemCallId.length > 0 &&
		typeof record.activeMs === "number" &&
		Number.isSafeInteger(record.activeMs) &&
		record.activeMs >= 0 &&
		typeof record.submitted === "boolean"
	);
}

function readStoredTimings(chatId: string): PracticeTimingRecord[] {
	const file = timingFile(chatId);
	if (!file) return [];
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`Corrupt practice timing JSON: ${chatId}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Corrupt practice timing record: ${chatId}`);
	}
	const stored = parsed as Record<string, unknown>;
	if (stored.version !== 1 || stored.chatId !== chatId || !Array.isArray(stored.timings)) {
		throw new Error(`Unsupported practice timing record: ${chatId}`);
	}
	const seen = new Set<string>();
	const records: PracticeTimingRecord[] = [];
	for (const item of stored.timings) {
		if (!validRecord(item)) throw new Error(`Corrupt practice timing entry: ${chatId}`);
		if (seen.has(item.problemCallId)) throw new Error(`Duplicate practice timing problem: ${chatId}`);
		seen.add(item.problemCallId);
		records.push({
			problemCallId: item.problemCallId,
			activeMs: item.activeMs,
			submitted: item.submitted,
		});
	}
	return records;
}

/** Read the persisted timing entries for one chat. Missing data returns an
 *  empty list; corrupt data throws instead of being silently rewritten. */
export function readPracticeTimingStore(chatId: string): PracticeTimingRecord[] {
	return readStoredTimings(chatId);
}

/** Merge one cumulative report. Active milliseconds are monotonic (max) and
 *  `submitted` is sticky, so retries, stale reports and multiple submissions
 *  are idempotent and cannot erase measured time. */
export function updatePracticeTimingStore(chatId: string, update: PracticeTimingRecord): PracticeTimingRecord[] {
	if (!validRecord(update)) throw new Error("Invalid practice timing update");
	const file = timingFile(chatId);
	if (!file) throw new Error("Invalid practice timing chat id");
	const records = readStoredTimings(chatId);
	const index = records.findIndex((record) => record.problemCallId === update.problemCallId);
	if (index < 0) {
		records.push({
			problemCallId: update.problemCallId,
			activeMs: update.activeMs,
			submitted: update.submitted,
		});
	} else {
		const previous = records[index]!;
		const next: PracticeTimingRecord = {
			problemCallId: previous.problemCallId,
			activeMs: Math.max(previous.activeMs, update.activeMs),
			submitted: previous.submitted || update.submitted,
		};
		if (next.activeMs === previous.activeMs && next.submitted === previous.submitted) {
			return records;
		}
		records[index] = next;
	}
	const stored: StoredPracticeTimingFile = {
		version: 1,
		chatId,
		timings: records,
	};
	fs.mkdirSync(/* turbopackIgnore: true */ timingDirectory(), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify(stored, null, "\t"));
	return records;
}
