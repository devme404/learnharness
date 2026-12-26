/**
 * Bounded, version-validated file record reuse for fs JSON adapters.
 *
 * Entries are keyed by absolute file path and only reused while the file's
 * high-resolution identity (device/inode/size/mtime/ctime/birthtime) matches.
 * Atomic replacements, in-place rewrites, deletion, and symlink swaps therefore
 * miss or are rejected by the caller's safety checks. Callers must return a
 * clone to consumers so cached records cannot be poisoned, and must invalidate
 * before/after writes. Memory stays bounded by entry count and byte size; a
 * cold miss never evicts warm entries during a large sequential scan.
 */

import type { BigIntStats } from "node:fs";

export interface BoundedFileRecordCacheOptions {
	maxEntries: number;
	maxBytes: number;
}

interface CachedFileRecord<T> {
	version: string;
	bytes: number;
	record: T;
}

export class BoundedFileRecordCache<T> {
	private readonly entries = new Map<string, CachedFileRecord<T>>();
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private totalBytes = 0;

	constructor(options: BoundedFileRecordCacheOptions) {
		this.maxEntries = options.maxEntries;
		this.maxBytes = options.maxBytes;
	}

	get size(): number {
		return this.entries.size;
	}

	get bytes(): number {
		return this.totalBytes;
	}

	get(file: string, version: string): T | undefined {
		const entry = this.entries.get(file);
		if (!entry || entry.version !== version) return undefined;
		// LRU touch.
		this.entries.delete(file);
		this.entries.set(file, entry);
		return entry.record;
	}

	set(file: string, version: string, record: T, bytes: number): void {
		if (!Number.isFinite(bytes) || bytes < 0 || bytes > this.maxBytes) {
			this.delete(file);
			return;
		}
		const previous = this.entries.get(file);
		if (previous) {
			this.entries.delete(file);
			this.totalBytes -= previous.bytes;
		} else if (
			this.entries.size >= this.maxEntries ||
			this.totalBytes + bytes > this.maxBytes
		) {
			// Skip admission rather than thrashing warm entries on a cold scan.
			return;
		}
		if (this.totalBytes + bytes > this.maxBytes) return;
		this.entries.set(file, { version, bytes, record });
		this.totalBytes += bytes;
	}

	delete(file: string): void {
		const previous = this.entries.get(file);
		if (!previous) return;
		this.entries.delete(file);
		this.totalBytes -= previous.bytes;
	}

	/** Drop entries whose path is not in `keep`; used after directory scans. */
	prune(keep: ReadonlySet<string>): void {
		for (const file of [...this.entries.keys()]) {
			if (!keep.has(file)) this.delete(file);
		}
	}

	clear(): void {
		this.entries.clear();
		this.totalBytes = 0;
	}
}

export function fileVersionFromStat(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`;
}

export function cloneCachedRecord<T>(record: T): T {
	return structuredClone(record);
}
