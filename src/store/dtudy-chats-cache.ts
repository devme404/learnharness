/**
 * Dtudy chat-store extensions (thin seam): the bounded summary/cost caches
 * shared by the authoritative and projected list paths, the bounded
 * fd-validated evidence-read cache, Dtudy's creation/learning-context fields,
 * and completion/delete seams. Upstream `chats.ts` keeps the record I/O choke
 * points and delegates only these seams here.
 */

import * as fs from "node:fs";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import type {
	ChatKind,
	ChatRecord,
	ChatSummary,
	ExtractionRunUsage,
	LearningContext,
} from "../core/contracts.ts";
import { CURRENT_CHAT_VERSION } from "../core/contracts.ts";
import { hasNoBoundRecord } from "../core/session-kinds.ts";
import type { StoredChatRecord, StoredSideChatThread } from "../core/antigravity-resume.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { activeProblemOf, danglingQuestionOf } from "../core/native-messages.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import type { ChatStore } from "../core/ports.ts";

interface StoredChatWithSideResume extends StoredChatRecord {
	sideChats?: StoredSideChatThread[];
}

export interface ChatStoreInternals {
	chatFile(id: string): string;
	getStoredChat(id: string): StoredChatWithSideResume | null;
	getChat(id: string): StoredChatRecord | null;
	writeChat(record: StoredChatWithSideResume, requireAtomic?: boolean): void;
	publicChat(record: StoredChatWithSideResume): StoredChatRecord;
}

// ─── Bounded summary/cost list caches ───────────────────────────────────────

/** Bounded summary-only cache shared by authoritative and projected list
 *  paths. Entries never hold transcripts, side threads, images or native resume
 *  references. A projected callback receives a lazy record view built from the
 *  cached summary: they can use the summary directly or return their own
 *  projection, and any attempt to inspect the raw transcript falls back to a
 *  fresh full read. That keeps live callbacks (such as native pose failure
 *  projection) exact without re-reading unchanged files. */
const SUMMARY_CACHE_MAX_ENTRIES = 512;
interface CachedChatSummary {
	path: string;
	version: string;
	summary: ChatSummary;
}
const summaryCache = new Map<string, CachedChatSummary>();

/** Compact extraction-usage cache for graph costs. Negative entries let warm
 *  reads skip chats with no extraction log without reparsing their transcripts. */
const COST_CACHE_MAX_ENTRIES = 512;
const COST_CACHE_MAX_BYTES = 8 * 1024 * 1024;
interface CachedChatCost {
	path: string;
	version: string;
	title: string;
	updatedAt: string;
	extractions: ExtractionRunUsage[];
	bytes: number;
}
const costCache = new Map<string, CachedChatCost>();
let costCacheBytes = 0;

/** High-resolution file identity + timestamps catch both atomic replacements
 *  (new inode/ctime) and in-place rewrites, including same-size/mtime edits. */
function summaryFileVersion(file: string): string | null {
	try {
		const stat = fs.statSync(/* turbopackIgnore: true */ file, { bigint: true });
		if (!stat.isFile()) return null;
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`;
	} catch {
		return null;
	}
}

function cachedSummaryFor(id: string, file: string):
	| { hit: true; summary: ChatSummary }
	| { hit: false; version: string | null } {
	const existing = summaryCache.get(id);
	if (existing && existing.path !== file) summaryCache.delete(id);
	const version = summaryFileVersion(file);
	if (existing && existing.path === file && version !== null && existing.version === version) {
		summaryCache.delete(id);
		summaryCache.set(id, existing);
		return { hit: true, summary: structuredClone(existing.summary) };
	}
	if (existing) summaryCache.delete(id);
	return { hit: false, version };
}

function cacheSummary(id: string, file: string, expectedVersion: string | null, summary: ChatSummary): void {
	if (expectedVersion === null || summaryFileVersion(file) !== expectedVersion) return;
	const previous = summaryCache.get(id);
	// Keep a warm working set stable during sequential scans: skip admission
	// for cold misses when full instead of evicting every cached entry.
	if (!previous && summaryCache.size >= SUMMARY_CACHE_MAX_ENTRIES) return;
	const cloned = structuredClone(summary);
	summaryCache.delete(id);
	summaryCache.set(id, { path: file, version: expectedVersion, summary: cloned });
	while (summaryCache.size > SUMMARY_CACHE_MAX_ENTRIES) {
		const oldest = summaryCache.keys().next().value;
		if (oldest === undefined) break;
		summaryCache.delete(oldest);
	}
}

function removeCachedCost(id: string): void {
	const entry = costCache.get(id);
	if (!entry) return;
	costCache.delete(id);
	costCacheBytes -= entry.bytes;
}

function cachedCostFor(id: string, file: string):
	| { hit: true; title: string; updatedAt: string; extractions: ExtractionRunUsage[] }
	| { hit: false; version: string | null } {
	const existing = costCache.get(id);
	if (existing && existing.path !== file) removeCachedCost(id);
	const version = summaryFileVersion(file);
	if (existing && existing.path === file && version !== null && existing.version === version) {
		try {
			const extractions = structuredClone(existing.extractions);
			costCache.delete(id);
			costCache.set(id, existing);
			return { hit: true, title: existing.title, updatedAt: existing.updatedAt, extractions };
		} catch {
			removeCachedCost(id);
			return { hit: false, version };
		}
	}
	if (existing) removeCachedCost(id);
	return { hit: false, version };
}

function cacheCost(
	id: string,
	file: string,
	expectedVersion: string | null,
	title: string,
	updatedAt: string,
	extractions: ExtractionRunUsage[],
): void {
	if (expectedVersion === null || summaryFileVersion(file) !== expectedVersion) return;
	let cloned: ExtractionRunUsage[];
	try {
		cloned = structuredClone(extractions);
	} catch {
		return;
	}
	const bytes = 96 + (title.length + updatedAt.length) * 2 + (cloned.length > 0 ? JSON.stringify(cloned).length * 2 : 0);
	if (bytes > COST_CACHE_MAX_BYTES) return;
	const previous = costCache.get(id);
	if (!previous && (costCache.size >= COST_CACHE_MAX_ENTRIES || costCacheBytes + bytes > COST_CACHE_MAX_BYTES)) return;
	if (previous) removeCachedCost(id);
	if (costCacheBytes + bytes > COST_CACHE_MAX_BYTES) return;
	costCache.set(id, { path: file, version: expectedVersion, title, updatedAt, extractions: cloned, bytes });
	costCacheBytes += bytes;
}

export interface ChatListCacheStats {
	summaryEntries: number;
	summaryMaxEntries: number;
	costEntries: number;
	costBytes: number;
	costMaxEntries: number;
	costMaxBytes: number;
}

/** Bounded cache sizes for focused performance/memory regressions. */
export function chatListCacheStats(): ChatListCacheStats {
	return {
		summaryEntries: summaryCache.size,
		summaryMaxEntries: SUMMARY_CACHE_MAX_ENTRIES,
		costEntries: costCache.size,
		costBytes: costCacheBytes,
		costMaxEntries: COST_CACHE_MAX_ENTRIES,
		costMaxBytes: COST_CACHE_MAX_BYTES,
	};
}

class NeedsFullChatRecord extends Error {}

function buildChatSummary(id: string, record: StoredChatRecord): ChatSummary | null {
	if (typeof record.updatedAt !== "string") {
		console.error(`[chat ${id}] expected updatedAt to be a string — skipping summary`);
		return null;
	}
	const { messages, tree, turns, extractions, imageSnapshots: _imageSnapshots, sideChats: _sideChats, sessionKindBinding: _sessionKindBinding, antigravityResume: _antigravityResume, hasRecord: _hasRecord, ...summary } = record as StoredChatRecord & { hasRecord?: unknown };
	return {
		// turns and extractions stay out of the list payload (list =
		// summaries; usage aggregates ride the full record, the picker
		// never needs them).
		...summary,
		// Normalized kind: absent record field reads as teach.
		kind: summary.kind ?? "teach",
		...(hasNoBoundRecord(record) ? { hasRecord: false as const } : {}),
		messageCount: messages.length,
		// Record-derived status for the session picker: phase from the
		// transcript's explicit events (probe_done concluded / verdict
		// accepted — docs/archive/probe-teach-split.md §4), pending question
		// from the native dangling-call scan. Wave D: both folds read
		// the NATIVE record (core/phases.ts phaseAt3Lh +
		// native-messages.ts danglingQuestionOf). Liveness (busy) is
		// NOT record-derived — the API route merges it (ChatListItem).
		phase: phaseAt3Lh(messages),
		pendingQuestion: danglingQuestionOf(messages) !== null,
		// Practice: a posed problem with no conclude (the sidebar's
		// "Problem waiting"); false on teaching sessions, which
		// have no problem tool.
		pendingProblem: activeProblemOf(messages) !== null,
	};
}

function withProjectedStatus(base: ChatSummary, projected: readonly LhMessage[]): ChatSummary {
	return {
		...base,
		pendingQuestion: danglingQuestionOf(projected) !== null,
		pendingProblem: activeProblemOf(projected) !== null,
	};
}

/** Summary-only record view for a cached projected list. Returning
 *  `record.messages` unchanged (the no-failure native projection case) needs
 *  no transcript read; touching the transcript or a non-summary field throws
 *  NeedsFullChatRecord so the caller re-reads the file and invokes the callback
 *  on the real record. */
function lazyProjectedSummary(
	base: ChatSummary,
	projectMessages: (record: StoredChatRecord) => readonly LhMessage[],
): { needsFullRead: true } | { needsFullRead: false; summary: ChatSummary } {
	const unavailable = (): never => { throw new NeedsFullChatRecord(); };
	const messages = new Proxy([] as LhMessage[], {
		get: unavailable,
		set: unavailable,
		has: unavailable,
		deleteProperty: unavailable,
		ownKeys: unavailable,
		getOwnPropertyDescriptor: unavailable,
		defineProperty: unavailable,
		getPrototypeOf: unavailable,
		setPrototypeOf: unavailable,
		isExtensible: unavailable,
		preventExtensions: unavailable,
	});
	const record = new Proxy({} as Record<string, unknown>, {
		get(_target, property) {
			if (property === "messages") return messages;
			if (typeof property === "string" && Object.hasOwn(base, property)) {
				return (base as unknown as Record<string, unknown>)[property];
			}
			return unavailable();
		},
		has(_target, property) {
			if (property === "messages" || (typeof property === "string" && Object.hasOwn(base, property))) return true;
			return unavailable();
		},
		set: unavailable,
		deleteProperty: unavailable,
		ownKeys: unavailable,
		getOwnPropertyDescriptor: unavailable,
		defineProperty: unavailable,
		getPrototypeOf: unavailable,
		setPrototypeOf: unavailable,
		isExtensible: unavailable,
		preventExtensions: unavailable,
	});
	try {
		const projected = projectMessages(record as unknown as StoredChatRecord);
		if (projected == null || projected === messages) return { needsFullRead: false, summary: base };
		return { needsFullRead: false, summary: withProjectedStatus(base, projected) };
	} catch (error) {
		if (error instanceof NeedsFullChatRecord) return { needsFullRead: true };
		throw error;
	}
}

function readFreshListEntry(
	id: string,
	file: string,
	projectMessages: ((record: StoredChatRecord) => readonly LhMessage[]) | undefined,
	versionBefore: string | null,
	internals: ChatStoreInternals,
): ChatSummary | null {
	const record = internals.getChat(id);
	if (!record) {
		summaryCache.delete(id);
		removeCachedCost(id);
		return null;
	}
	const base = buildChatSummary(id, record);
	if (!base) {
		summaryCache.delete(id);
		removeCachedCost(id);
		return null;
	}
	cacheSummary(id, file, versionBefore, base);
	if (!projectMessages) return base;
	const projected = projectMessages(record) ?? record.messages;
	return projected === record.messages ? base : withProjectedStatus(base, projected);
}

function cachedListChats(
	projectMessages: ((record: StoredChatRecord) => readonly LhMessage[]) | undefined,
	internals: ChatStoreInternals,
): ChatSummary[] {
	try {
		fs.mkdirSync(PATHS.chats, { recursive: true });
		const files = fs
			.readdirSync(/* turbopackIgnore: true */ PATHS.chats)
			.filter((f) => f.endsWith(".json"));
		const listed = new Set(files.map((f) => f.slice(0, -5)));
		for (const id of [...summaryCache.keys()]) if (!listed.has(id)) summaryCache.delete(id);
		for (const id of [...costCache.keys()]) if (!listed.has(id)) removeCachedCost(id);
		return files
			.map((f) => {
				const id = f.slice(0, -5);
				// Neither reading one record nor projecting its messages may
				// blank the whole sidebar.
				try {
					const file = internals.chatFile(id);
					const cached = cachedSummaryFor(id, file);
					if (cached.hit) {
						if (!projectMessages) return cached.summary;
						const lazy = lazyProjectedSummary(cached.summary, projectMessages);
						if (!lazy.needsFullRead) return lazy.summary;
						return readFreshListEntry(id, file, projectMessages, summaryFileVersion(file), internals);
					}
					return readFreshListEntry(id, file, projectMessages, cached.version, internals);
				} catch (err) {
					console.error(`[chat ${id}] summary read or projection failed:`, err);
					return null;
				}
			})
			.filter((s) => s !== null)
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	} catch {
		return [];
	}
}

export interface ChatCostInput {
	id: string;
	title: string;
	updatedAt: string;
	extractions: ExtractionRunUsage[];
}

let boundInternals: ChatStoreInternals | null = null;

/** Graph-cost inputs from validated per-file cache entries. Warm reads parse
 *  no unchanged chat; delete/corrupt/rewrite/data-dir changes revalidate by
 *  high-resolution file identity and path. */
export function listChatCostInputs(): ChatCostInput[] {
	const internals = boundInternals;
	if (!internals) return [];
	const out: ChatCostInput[] = [];
	try {
		fs.mkdirSync(PATHS.chats, { recursive: true });
		const files = fs.readdirSync(/* turbopackIgnore: true */ PATHS.chats).filter((f) => f.endsWith(".json"));
		const listed = new Set(files.map((f) => f.slice(0, -5)));
		for (const id of [...costCache.keys()]) if (!listed.has(id)) removeCachedCost(id);
		for (const f of files) {
			const id = f.slice(0, -5);
			try {
				const file = internals.chatFile(id);
				const cached = cachedCostFor(id, file);
				if (cached.hit) {
					out.push({ id, title: cached.title, updatedAt: cached.updatedAt, extractions: cached.extractions });
					continue;
				}
				const record = internals.getChat(id);
				if (!record || typeof record.updatedAt !== "string") {
					if (record) console.error(`[chat ${id}] expected updatedAt to be a string — skipping summary`);
					summaryCache.delete(id);
					removeCachedCost(id);
					continue;
				}
				const extractions = record.extractions ?? [];
				const title = record.title ?? id;
				cacheCost(id, file, cached.version, title, record.updatedAt, extractions);
				out.push({ id, title, updatedAt: record.updatedAt, extractions });
			} catch (err) {
				console.error(`[chat ${id}] cost summary read failed:`, err);
			}
		}
	} catch {
		return [];
	}
	return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// ─── Evidence-read cache ────────────────────────────────────────────────────

/** Phase 3 evidence-read acceleration (docs/context-optimization-plan.md §8).
 *  Default on: unset or "1"; "0" disables and clears, other explicit values
 *  stay conservatively off. Only newestFirst reads use the bounded process-local
 *  cache of fully validated records; every other read stays on the old bounded
 *  file path. Entries never hold graph projections and are keyed by file
 *  identity/version revalidated through the per-file O_NOFOLLOW open + fstat,
 *  so rewrites, deletion, directory switches, permissions and corrupt files
 *  fail closed even if the ordering lstat is stale. Returned records are clones;
 *  callers cannot poison cached data, and clone failures bypass the cache. */
export const EVIDENCE_CACHE_ENV = "LH_CONTEXT_EVIDENCE_CACHE";

export function evidenceReadCacheEnabled(): boolean {
	const value = process.env[EVIDENCE_CACHE_ENV];
	return value === undefined || value === "1";
}

export interface EvidenceReadStats {
	enabled: boolean;
	directoryScans: number;
	fileStats: number;
	fileReads: number;
	bytesRead: number;
	jsonParses: number;
	cacheHits: number;
	cacheMisses: number;
	cacheBypasses: number;
	cacheEntries: number;
	cacheBytes: number;
	cacheEvictions: number;
}

const evidenceStats = {
	directoryScans: 0,
	fileStats: 0,
	fileReads: 0,
	bytesRead: 0,
	jsonParses: 0,
	cacheHits: 0,
	cacheMisses: 0,
	cacheBypasses: 0,
	cacheEvictions: 0,
};

const EVIDENCE_CACHE_MAX_ENTRIES = 64;
const EVIDENCE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
interface CachedEvidence {
	path: string;
	version: string;
	size: number;
	record: ChatRecord;
}
const evidenceCache = new Map<string, CachedEvidence>();
let evidenceCacheBytes = 0;
let evidenceCacheDirectory = "";

export function evidenceReadStats(): EvidenceReadStats {
	return {
		enabled: evidenceReadCacheEnabled(),
		...evidenceStats,
		cacheEntries: evidenceCache.size,
		cacheBytes: evidenceCacheBytes,
	};
}

function evidenceFileVersion(stat: fs.BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`;
}

function removeCachedEvidence(id: string): void {
	const entry = evidenceCache.get(id);
	if (!entry) return;
	evidenceCache.delete(id);
	evidenceCacheBytes -= entry.size;
	evidenceStats.cacheEvictions++;
}

function clearEvidenceCache(): void {
	evidenceCache.clear();
	evidenceCacheBytes = 0;
	evidenceCacheDirectory = "";
}

function ensureEvidenceCacheDirectory(): void {
	if (evidenceCacheDirectory !== PATHS.chats) clearEvidenceCache();
	evidenceCacheDirectory = PATHS.chats;
}

function cloneEvidenceRecord(record: ChatRecord): ChatRecord | null {
	try {
		return structuredClone(record);
	} catch {
		return null;
	}
}

function cacheEvidenceRecord(id: string, file: string, version: string, size: number, record: ChatRecord): void {
	if (size > EVIDENCE_CACHE_MAX_BYTES) return;
	const previous = evidenceCache.get(id);
	// Do not evict warm entries for a cold miss in a large sequential scan:
	// that thrashes the whole cache every pass. Skip admission instead; stale
	// or deleted entries are removed on invalidation/pruning, freeing slots.
	if (!previous && (evidenceCache.size >= EVIDENCE_CACHE_MAX_ENTRIES || evidenceCacheBytes + size > EVIDENCE_CACHE_MAX_BYTES)) return;
	// Clone before storing so a caller mutating the cold-read result cannot
	// alter what later readers observe. A clone failure is not a read failure.
	const cloned = cloneEvidenceRecord(record);
	if (!cloned) return;
	if (previous) {
		evidenceCache.delete(id);
		evidenceCacheBytes -= previous.size;
	}
	if (evidenceCacheBytes + size > EVIDENCE_CACHE_MAX_BYTES) return;
	evidenceCache.set(id, { path: file, version, size, record: cloned });
	evidenceCacheBytes += size;
}

/** Per-scan cache enablement: clears the cache when disabled and binds it to
 *  the current data directory. Returns whether newest-first reads may use it. */
export function beginEvidenceRead(newestFirst: boolean): boolean {
	const cacheEnabled = evidenceReadCacheEnabled();
	if (!cacheEnabled && evidenceCache.size > 0) clearEvidenceCache();
	const useCache = cacheEnabled && newestFirst;
	if (useCache) ensureEvidenceCacheDirectory();
	return useCache;
}

/** Count one directory scan (and its directory lstat). */
export function recordEvidenceDirectoryScan(): void {
	evidenceStats.directoryScans++;
	evidenceStats.fileStats++;
}

/** Count one per-file stat (ordering lstat or fstat). */
export function recordEvidenceFileStat(): void {
	evidenceStats.fileStats++;
}

export function noteEvidenceCacheBypass(): void {
	evidenceStats.cacheBypasses++;
}

export function recordEvidenceFileRead(): void {
	evidenceStats.fileReads++;
}

export function recordEvidenceBytesRead(length: number): void {
	evidenceStats.bytesRead += length;
}

export function recordEvidenceJsonParse(): void {
	evidenceStats.jsonParses++;
}

export function evictEvidenceForFailedRead(id: string, useCache: boolean): void {
	if (useCache) removeCachedEvidence(id);
}

export function cacheValidatedEvidenceRecord(
	id: string,
	file: string,
	version: string,
	size: number,
	record: ChatRecord,
): void {
	cacheEvidenceRecord(id, file, version, size, record);
}

/** Order newest-first candidates by sub-millisecond mtime, tie-breaking by
 *  descending id, and prune cached evidence ids no longer listed. */
export async function newestFirstEvidenceEntries(
	candidates: AsyncIterable<{ id: string; isFile: boolean }>,
	options: { sessionId?: string } | undefined,
	chatFilePath: (id: string) => string,
	useCache: boolean,
): Promise<Array<{ id: string; isFile: boolean }>> {
	const files: Array<{ id: string; isFile: boolean; modifiedNs: bigint }> = [];
	for await (const entry of candidates) {
		if (!entry.isFile || !/^[A-Za-z0-9_-]+$/.test(entry.id)) continue;
		evidenceStats.fileStats++;
		const stat = await fs.promises.lstat(/* turbopackIgnore: true */ chatFilePath(entry.id), { bigint: true }).catch(() => null);
		if (stat?.isFile()) files.push({
			id: entry.id,
			isFile: true,
			modifiedNs: stat.mtimeNs,
		});
	}
	if (useCache && options?.sessionId === undefined) {
		const seen = new Set(files.map((file) => file.id));
		for (const id of [...evidenceCache.keys()]) if (!seen.has(id)) removeCachedEvidence(id);
	}
	return files.sort((a, b) => a.modifiedNs === b.modifiedNs
		? b.id.localeCompare(a.id)
		: a.modifiedNs > b.modifiedNs ? -1 : 1);
}

export type EvidenceFileProbe =
	| { kind: "return"; record: ChatRecord }
	| { kind: "reject" }
	| { kind: "read"; size: number; version: string };

/** Probe the cache after opening the file handle and fstat: returns a cloned
 *  cached record, a rejection (non-file/oversized), or a read plan. */
export function probeEvidenceFileRead(
	id: string,
	file: string,
	stat: fs.BigIntStats,
	maxFileBytes: number,
	useCache: boolean,
): EvidenceFileProbe {
	const size = Number(stat.size);
	if (!stat.isFile() || size > maxFileBytes) {
		if (useCache) removeCachedEvidence(id);
		return { kind: "reject" };
	}
	const version = useCache ? evidenceFileVersion(stat) : "";
	if (!useCache) return { kind: "read", size, version };
	const cached = evidenceCache.get(id);
	if (cached && cached.path === file && cached.version === version && cached.size === size) {
		const cloned = cloneEvidenceRecord(cached.record);
		if (cloned) {
			evidenceCache.delete(id);
			evidenceCache.set(id, cached); // LRU touch
			evidenceStats.cacheHits++;
			return { kind: "return", record: cloned };
		}
		removeCachedEvidence(id);
		evidenceStats.cacheBypasses++;
	} else {
		if (cached) removeCachedEvidence(id);
		evidenceStats.cacheMisses++;
	}
	return { kind: "read", size, version };
}

// ─── Dtudy createChat fields + decorated ChatStore seam ─────────────────────

/** Apply Dtudy's creation-time fields over the upstream base record: persisted
 *  non-teach kind, optional activityRef, and the frozen learning identity. */
export function applyChatCreationExtensions(
	record: ChatRecord,
	kind: ChatKind | undefined,
	learningContext: LearningContext | undefined,
	activityRef: string | undefined,
): void {
	const persistedKind = kind && kind !== "teach" ? kind : undefined;
	if (persistedKind) record.kind = persistedKind;
	else delete record.kind;
	if (typeof activityRef === "string" && /^[A-Za-z0-9_-]{4,512}$/.test(activityRef)) {
		record.activityRef = activityRef;
	}
	if (learningContext) {
		record.learningContext = {
			...(learningContext.courseId ? { courseId: learningContext.courseId } : {}),
			...(learningContext.chapterId ? { chapterId: learningContext.chapterId } : {}),
			...(learningContext.material ? { material: { ...learningContext.material } } : {}),
			...(learningContext.source ? { source: learningContext.source } : {}),
			...(learningContext.mode === "chapter-sprint" ? { mode: learningContext.mode } : {}),
			...(Array.isArray(learningContext.targetNodeIds) ? { targetNodeIds: [...learningContext.targetNodeIds] } : {}),
			...(learningContext.goal ? { goal: learningContext.goal } : {}),
			...(typeof learningContext.budgetMinutes === "number" &&
			Number.isInteger(learningContext.budgetMinutes) &&
			learningContext.budgetMinutes > 0 &&
			learningContext.budgetMinutes <= 1440
				? { budgetMinutes: learningContext.budgetMinutes }
				: {}),
		};
	}
}

interface DecoratedChatStoreBase {
	getChat(id: string): StoredChatRecord | null;
	deleteChat(id: string): boolean;
	listChats(projectMessages?: (record: StoredChatRecord) => readonly LhMessage[]): ChatSummary[];
}

function invalidateChatListCaches(id: string): void {
	summaryCache.delete(id);
	removeCachedCost(id);
}

export function decorateChatStore<T extends DecoratedChatStoreBase>(
	base: T,
	internals: ChatStoreInternals,
): ChatStore {
	boundInternals = internals;
	return {
		...(base as unknown as ChatStore),
		listChats(projectMessages?: (record: StoredChatRecord) => readonly LhMessage[]): ChatSummary[] {
			return cachedListChats(projectMessages, internals);
		},
		deleteChat(id: string): boolean {
			const removed = base.deleteChat(id);
			if (removed) invalidateChatListCaches(id);
			return removed;
		},
		/** Mark a session completed (ISO timestamp) or reopen it (null). Like
		 *  saveSettings this is NOT conversation activity: updatedAt stays put so
		 *  sidebar order never churns on finish/reopen. */
		setChatCompleted(id: string, completedAt: string | null): ChatRecord {
			const record = internals.getStoredChat(id);
			if (!record) throw new Error(`Chat not found: ${id}`);
			if (typeof completedAt === "string" && completedAt.length > 0) record.completedAt = completedAt;
			else delete record.completedAt;
			internals.writeChat(record);
			emit("chats-changed", {});
			return internals.publicChat(record);
		},
		saveRecallSummary(id: string, summary: ChatRecord["recallSummary"]): void {
			const record = internals.getStoredChat(id);
			if (!record) throw new Error(`Chat not found: ${id}`);
			if (summary) record.recallSummary = summary;
			else delete record.recallSummary;
			internals.writeChat(record);
		},
	};
}
