/**
 * Bounded, revision-aware JSONL file cache for the epistemic ledger.
 *
 * The ledger files remain the source of truth. Cache entries are keyed by the
 * filesystem revision (device/inode/size/mtime/ctime, bigint precision) and are
 * validated on every read. A same-inode growth is only treated as an append
 * after the previously-read prefix hash matches; replacements, truncations,
 * deletions and corruption fall back to a fresh parse. Entries are bounded by
 * an LRU file-count limit and returned arrays are cloned by the store so
 * callers cannot poison the cache.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";

export interface JsonlParseResult<T> {
	items: T[];
	corruptLines: number;
	invalidLines: number;
}

export interface JsonlParseCounters {
	linesParsed: number;
	timestampsValid: boolean;
}

export interface JsonlCacheStats {
	fileReads: number;
	bytesRead: number;
	parseCalls: number;
	linesParsed: number;
	cacheHits: number;
	cacheMisses: number;
	fullReparses: number;
	tailParses: number;
	cacheEntries: number;
}

interface FileEntry<T> {
	signature: string;
	dev: bigint;
	ino: bigint;
	byteLength: number;
	/** SHA-256 of the full bytes when known; null after a trusted own append
	 *  (an external growth then safely falls back to a full reparse). */
	digest: string | null;
	items: T[];
	corruptLines: number;
	invalidLines: number;
	endsWithNewline: boolean;
	timestampsValid: boolean;
}

export interface JsonlReadResult<T> {
	items: T[];
	revision: string;
	timestampsValid: boolean;
}

function parseJsonlDetailed<T>(
	raw: string,
	isValid: (v: unknown) => v is T,
	isInvalidTimestamp?: (item: T) => boolean,
): JsonlParseResult<T> & JsonlParseCounters {
	const items: T[] = [];
	let corruptLines = 0;
	let invalidLines = 0;
	let linesParsed = 0;
	let timestampsValid = true;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		linesParsed++;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isValid(parsed)) {
				items.push(parsed);
				if (timestampsValid && isInvalidTimestamp?.(parsed)) timestampsValid = false;
			} else {
				invalidLines++;
			}
		} catch {
			// Skip corrupt/truncated lines so one torn append never blocks replay.
			corruptLines++;
		}
	}
	return { items, corruptLines, invalidLines, linesParsed, timestampsValid };
}

export function parseJsonlValid<T>(
	raw: string,
	isValid: (v: unknown) => v is T,
): JsonlParseResult<T> {
	const { items, corruptLines, invalidLines } = parseJsonlDetailed(raw, isValid);
	return { items, corruptLines, invalidLines };
}

function digestBuffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function statIfPresent(file: string): fs.BigIntStats | null {
	try {
		return fs.statSync(/* turbopackIgnore: true */ file, { bigint: true });
	} catch {
		return null;
	}
}

function signatureOf(stat: fs.BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Current file revision token without reading/parsing the file contents. */
export function peekFileRevision(file: string): string {
	const stat = statIfPresent(file);
	return stat ? `${path.resolve(/* turbopackIgnore: true */ file)}=${signatureOf(stat)}` : `${path.resolve(/* turbopackIgnore: true */ file)}=missing`;
}

export class CachedJsonlReader {
	private readonly entries = new Map<string, FileEntry<unknown>>();
	private readonly stats: JsonlCacheStats = {
		fileReads: 0,
		bytesRead: 0,
		parseCalls: 0,
		linesParsed: 0,
		cacheHits: 0,
		cacheMisses: 0,
		fullReparses: 0,
		tailParses: 0,
		cacheEntries: 0,
	};

	constructor(private readonly maxEntries = 64) {}

	getStats(): JsonlCacheStats {
		return { ...this.stats, cacheEntries: this.entries.size };
	}

	resetStats(): void {
		this.stats.fileReads = 0;
		this.stats.bytesRead = 0;
		this.stats.parseCalls = 0;
		this.stats.linesParsed = 0;
		this.stats.cacheHits = 0;
		this.stats.cacheMisses = 0;
		this.stats.fullReparses = 0;
		this.stats.tailParses = 0;
	}

	invalidate(file: string): void {
		this.entries.delete(file);
		this.stats.cacheEntries = this.entries.size;
	}

	private touch(file: string, entry: FileEntry<unknown>): void {
		this.entries.delete(file);
		this.entries.set(file, entry);
	}

	private setEntry(file: string, entry: FileEntry<unknown>): void {
		if (this.entries.has(file)) this.entries.delete(file);
		while (this.entries.size >= this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
		this.entries.set(file, entry);
		this.stats.cacheEntries = this.entries.size;
	}

	read<T>(
		file: string,
		isValid: (v: unknown) => v is T,
		isInvalidTimestamp?: (item: T) => boolean,
	): JsonlReadResult<T> {
		const stat = statIfPresent(file);
		if (!stat) {
			this.entries.delete(file);
			this.stats.cacheEntries = this.entries.size;
			this.stats.cacheMisses++;
			return { items: [], revision: "missing", timestampsValid: true };
		}

		const signature = signatureOf(stat);
		const existing = this.entries.get(file) as FileEntry<T> | undefined;
		if (existing && existing.signature === signature) {
			this.touch(file, existing as FileEntry<unknown>);
			this.stats.cacheHits++;
			return {
				items: existing.items,
				revision: signature,
				timestampsValid: existing.timestampsValid,
			};
		}

		this.stats.cacheMisses++;
		let buf: Buffer;
		try {
			buf = fs.readFileSync(/* turbopackIgnore: true */ file);
		} catch {
			this.entries.delete(file);
			this.stats.cacheEntries = this.entries.size;
			return { items: [], revision: "missing", timestampsValid: true };
		}
		this.stats.fileReads++;
		this.stats.bytesRead += buf.length;

		const statMatchesRead = BigInt(buf.length) === stat.size;
		const contentSignature = statMatchesRead ? signature : `${signature}:read:${buf.length}`;

		const canTailParse =
			existing !== undefined &&
			existing.dev === stat.dev &&
			existing.ino === stat.ino &&
			existing.endsWithNewline &&
			existing.digest !== null &&
			buf.length > existing.byteLength;

		if (canTailParse) {
			const prefixDigest = digestBuffer(buf.subarray(0, existing.byteLength));
			if (prefixDigest === existing.digest) {
				const tailRaw = buf.subarray(existing.byteLength).toString("utf8");
				const tail = parseJsonlDetailed(tailRaw, isValid, isInvalidTimestamp);
				this.stats.parseCalls++;
				this.stats.linesParsed += tail.linesParsed;
				this.stats.tailParses++;
				const entry: FileEntry<T> = {
					signature: contentSignature,
					dev: stat.dev,
					ino: stat.ino,
					byteLength: buf.length,
					digest: digestBuffer(buf),
					items: existing.items.concat(tail.items),
					corruptLines: existing.corruptLines + tail.corruptLines,
					invalidLines: existing.invalidLines + tail.invalidLines,
					endsWithNewline: buf.length > 0 && buf[buf.length - 1] === 0x0a,
					timestampsValid: existing.timestampsValid && tail.timestampsValid,
				};
				this.setEntry(file, entry as FileEntry<unknown>);
				return {
					items: entry.items,
					revision: contentSignature,
					timestampsValid: entry.timestampsValid,
				};
			}
		}

		const parsed = parseJsonlDetailed(buf.toString("utf8"), isValid, isInvalidTimestamp);
		this.stats.parseCalls++;
		this.stats.linesParsed += parsed.linesParsed;
		this.stats.fullReparses++;
		const entry: FileEntry<T> = {
			signature: contentSignature,
			dev: stat.dev,
			ino: stat.ino,
			byteLength: buf.length,
			digest: digestBuffer(buf),
			items: parsed.items,
			corruptLines: parsed.corruptLines,
			invalidLines: parsed.invalidLines,
			endsWithNewline: buf.length > 0 && buf[buf.length - 1] === 0x0a,
			timestampsValid: parsed.timestampsValid,
		};
		this.setEntry(file, entry as FileEntry<unknown>);
		return {
			items: entry.items,
			revision: contentSignature,
			timestampsValid: entry.timestampsValid,
		};
	}

	/**
	 * Updates an existing cached entry after this store appended complete JSONL
	 * lines. Returns the new revision token, or null when the entry cannot be
	 * updated safely (caller then re-reads from disk).
	 */
	recordAppend<T>(
		file: string,
		appendedItems: ReadonlyArray<T>,
		payloadByteLength: number,
		isInvalidTimestamp?: (item: T) => boolean,
	): string | null {
		const existing = this.entries.get(file) as FileEntry<T> | undefined;
		if (!existing) return null;
		if (existing.byteLength !== 0 && !existing.endsWithNewline) return null;
		const stat = statIfPresent(file);
		if (!stat) return null;
		if (stat.dev !== existing.dev || stat.ino !== existing.ino) return null;
		if (BigInt(existing.byteLength + payloadByteLength) !== stat.size) return null;
		let appended: T[];
		try {
			// Callers keep ownership of their input objects; cache its own copy.
			appended = appendedItems.map((item) => structuredClone(item));
		} catch {
			return null;
		}
		const appendedValid = appended.every((item) => !isInvalidTimestamp?.(item));
		const entry: FileEntry<T> = {
			signature: signatureOf(stat),
			dev: stat.dev,
			ino: stat.ino,
			byteLength: existing.byteLength + payloadByteLength,
			digest: null,
			items: existing.items.concat(appended),
			corruptLines: existing.corruptLines,
			invalidLines: existing.invalidLines,
			endsWithNewline: true,
			timestampsValid: existing.timestampsValid && appendedValid,
		};
		this.setEntry(file, entry as FileEntry<unknown>);
		return entry.signature;
	}
}
