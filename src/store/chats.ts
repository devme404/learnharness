/**
 * ChatStore — the fs JSON adapter (one file per chat in data/chats/).
 *
 * Implements core/ports.ts ChatStore; the record shapes live in
 * core/contracts.ts (ChatRecord/ChatSummary). Idioms: sync fs, tiny
 * records, id-guarded filenames, JSON with tab indentation. Wired in the
 * composition root (src/server/stores.ts); nothing else constructs it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import type { ChatStore, ChatWriteOptions } from "../core/ports.ts";
import type {
  ChatKind,
  ChatRecord,
  ChatSettings,
  ChatSummary,
  ExtractionRunUsage,
  ImageSnapshot,
  LearningContext,
  PlanTree,
  SideChatThread,
  TurnUsage,
} from "../core/contracts.ts";
import { CURRENT_CHAT_VERSION } from "../core/contracts.ts";
import { sameAntigravityResume, validAntigravityResume, type AntigravityResumeReference, type StoredChatRecord, type StoredSideChatThread } from "../core/antigravity-resume.ts";
import type { LhMessage } from "../core/native-messages.ts";
import {
  activeProblemOf,
  danglingQuestionOf,
} from "../core/native-messages.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

function chatFile(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid chat id: ${id}`);
  return path.join(/* turbopackIgnore: true */ PATHS.chats, `${id}.json`);
}

/** Bounded summary-only cache for the authoritative (unprojected) list path.
 *  Entries never hold transcripts, side threads, images or native resume
 *  references; getChat and projected list reads bypass it entirely. */
const SUMMARY_CACHE_MAX_ENTRIES = 512;
interface CachedChatSummary {
  path: string;
  version: string;
  summary: ChatSummary;
}
const summaryCache = new Map<string, CachedChatSummary>();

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
  summaryCache.delete(id);
  summaryCache.set(id, { path: file, version: expectedVersion, summary: structuredClone(summary) });
  while (summaryCache.size > SUMMARY_CACHE_MAX_ENTRIES) {
    const oldest = summaryCache.keys().next().value;
    if (oldest === undefined) break;
    summaryCache.delete(oldest);
  }
}

/** THE SILENCE LAW (push S6, 2026-10-02): chats-changed announces ONLY
 *  list-SHAPE mutations — createChat, renameChat, deleteChat (below,
 *  each emits post-write). The content writers (saveMessages,
 *  appendTurnUsage, appendExtractionUsage, saveSettings, saveTree) are
 *  DELIBERATELY SILENT: saveMessages fires per turn-persist and would
 *  spam the bus, and every list-visible change it causes (title, order,
 *  phase, busy, pendingQuestion) is already announced by turn-started /
 *  turn-settled, which the sidebar refetches on. Silence here is law,
 *  not oversight. */
function createChat(
  title: string,
  kind?: ChatKind,
  learningContext?: LearningContext,
  activityRef?: string,
): ChatRecord {
  const now = new Date().toISOString();
  const persistedKind = kind && kind !== "teach" ? kind : undefined;
  const record: ChatRecord = {
    id: `chat_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
    title: title.trim() || "Untitled session",
    createdAt: now,
    updatedAt: now,
    messages: [],
    // Non-teach sessions carry the marker; teach stays ABSENT (absence
    // reads as teach — pre-practice records never migrate).
    ...(persistedKind ? { kind: persistedKind } : {}),
    ...(typeof activityRef === "string" && /^[A-Za-z0-9_-]{4,512}$/.test(activityRef)
      ? { activityRef }
      : {}),
    // The session's learning identity is written once, at birth.
    ...(learningContext
      ? {
          learningContext: {
            ...(learningContext.courseId
              ? { courseId: learningContext.courseId }
              : {}),
            ...(learningContext.chapterId
              ? { chapterId: learningContext.chapterId }
              : {}),
            ...(learningContext.material
              ? { material: { ...learningContext.material } }
              : {}),
            ...(learningContext.source
              ? { source: learningContext.source }
              : {}),
            ...(Array.isArray(learningContext.targetNodeIds)
              ? { targetNodeIds: [...learningContext.targetNodeIds] }
              : {}),
            ...(learningContext.goal ? { goal: learningContext.goal } : {}),
            ...(typeof learningContext.budgetMinutes === "number" &&
            Number.isInteger(learningContext.budgetMinutes) &&
            learningContext.budgetMinutes > 0 &&
            learningContext.budgetMinutes <= 1440
              ? { budgetMinutes: learningContext.budgetMinutes }
              : {}),
          },
        }
      : {}),
  };
  fs.mkdirSync(PATHS.chats, { recursive: true });
  writeChat(record);
  emit("chats-changed", {});
  return { ...record, version: CURRENT_CHAT_VERSION }; // the in-memory twin of what landed on disk
}

/** THE WRITE CHOKE POINT (schema-versioning wave, owner 2026-10-10): every
 *  record persist goes through here and carries the CURRENT version stamp —
 *  lazy migration means existing files only get stamped on their next write.
 *  A future-version guard lives on the read side (getChat). */
interface StoredChatWithSideResume extends StoredChatRecord { sideChats?: StoredSideChatThread[] }
const publicSide = ({ antigravityResume: _native, ...thread }: StoredSideChatThread): SideChatThread => thread;
function publicChat(record: StoredChatWithSideResume): StoredChatRecord {
	return { ...record, ...(record.sideChats ? { sideChats: record.sideChats.map(publicSide) } : {}) };
}
// Ordinary saves keep the Windows in-place fallback even if they carry a
// resume reference forward. Native input, settlement and reference barriers do not.
function writeChat(record: StoredChatWithSideResume, requireAtomic = false): void {
	writeFileAtomicSync(chatFile(record.id), JSON.stringify({ ...record, version: CURRENT_CHAT_VERSION }, null, "\t"), { allowInPlaceFallback: !requireAtomic });
}

function isJsonObject(value: unknown): value is object {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getStoredChat(id: string): StoredChatWithSideResume | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ chatFile(id), "utf-8"));
	} catch {
		return null;
	}
	if (!isJsonObject(parsed)) {
		console.error(`[chat ${id}] expected a JSON object — refusing to read it`);
		return null;
	}
	// Honest refusal (owner ruling 2026-10-10): a record stamped NEWER than
	// this build (the downgrade scenario) reads as absent, never misparsed —
	// the next read-modify-write must not rewrite what it doesn't understand.
	const v = "version" in parsed ? parsed.version : undefined;
	if (typeof v === "number" && v > CURRENT_CHAT_VERSION) {
		console.error(`[chat ${id}] record stamped with schema version ${v} > ${CURRENT_CHAT_VERSION} — this app build is older; refusing to read it`);
		return null;
	}
	const record = parsed as StoredChatWithSideResume;
	// Refuse malformed side threads before reading resume refs or letting a
	// read-modify-write silently persist a damaged record.
	const { sideChats } = record;
	if (sideChats !== undefined && (!Array.isArray(sideChats) || !sideChats.every(thread =>
		isJsonObject(thread) && Array.isArray(thread.messages) && thread.messages.every(isJsonObject)
	))) {
		console.error(`[chat ${id}] malformed sideChats: expected thread objects with arrays of message objects — refusing to read it`);
		return null;
	}
	if (!validAntigravityResume(record.antigravityResume, record.messages?.length ?? 0)) delete record.antigravityResume;
	for (const thread of record.sideChats ?? []) if (!validAntigravityResume(thread.antigravityResume, thread.messages?.length ?? 0)) delete thread.antigravityResume;
	return record;
}

function getChat(id: string): StoredChatRecord | null {
	const record = getStoredChat(id);
	return record && publicChat(record);
}

/** Phase 3 evidence-read acceleration (docs/context-optimization-plan.md §8).
 *  Opt-in: LH_CONTEXT_EVIDENCE_CACHE=1. Only newestFirst reads use the bounded
 *  process-local cache of fully validated records; every other read, and the
 *  disabled path, stays byte-for-byte on the old bounded file path. Entries
 *  never hold graph projections and are keyed by file identity/version so
 *  rewrites, deletion, directory switches, permissions and corrupt files fail
 *  closed. Returned records are clones; callers cannot poison cached data. */
export const EVIDENCE_CACHE_ENV = "LH_CONTEXT_EVIDENCE_CACHE";

export function evidenceReadCacheEnabled(): boolean {
	return process.env[EVIDENCE_CACHE_ENV] === "1";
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

export function evidenceReadStats(): EvidenceReadStats {
	return {
		enabled: evidenceReadCacheEnabled(),
		...evidenceStats,
		cacheEntries: evidenceCache.size,
		cacheBytes: evidenceCacheBytes,
	};
}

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

function cacheEvidenceRecord(id: string, file: string, version: string, size: number, record: ChatRecord): void {
	if (size > EVIDENCE_CACHE_MAX_BYTES) return;
	const previous = evidenceCache.get(id);
	// Do not evict warm entries for a cold miss in a large sequential scan:
	// that thrashes the whole cache every pass. Skip admission instead; stale
	// or deleted entries are removed on invalidation/pruning, freeing slots.
	if (!previous && (evidenceCache.size >= EVIDENCE_CACHE_MAX_ENTRIES || evidenceCacheBytes + size > EVIDENCE_CACHE_MAX_BYTES)) return;
	if (previous) {
		evidenceCache.delete(id);
		evidenceCacheBytes -= previous.size;
	}
	if (evidenceCacheBytes + size > EVIDENCE_CACHE_MAX_BYTES) return;
	// Clone before storing so a caller mutating the cold-read result cannot
	// alter what later readers observe.
	evidenceCache.set(id, { path: file, version, size, record: structuredClone(record) });
	evidenceCacheBytes += size;
}

async function readEvidenceFileCached(
	id: string,
	maxFileBytes: number,
	signal: AbortSignal,
	current: { version: string; size: number },
): Promise<ChatRecord | null> {
	const file = chatFile(id);
	const cached = evidenceCache.get(id);
	if (current.size > maxFileBytes) {
		removeCachedEvidence(id);
		return null;
	}
	if (cached && cached.path === file && cached.version === current.version && cached.size === current.size) {
		evidenceCache.delete(id);
		evidenceCache.set(id, cached); // LRU touch
		evidenceStats.cacheHits++;
		return structuredClone(cached.record);
	}
	if (cached) removeCachedEvidence(id);
	evidenceStats.cacheMisses++;
	// Cold miss: the directory-order lstat already established identity and
	// permissions; go straight to the O_NOFOLLOW open/read validation.
	return readEvidenceFile(id, maxFileBytes, signal, true);
}

/** Read canonical saved records for session evidence, without the list view's
 * mkdir, UI folds, or second read. Null is a coverage gap, not an empty chat.
 * Do not follow links to other files or read anything named in a record. */
export async function* readSavedChatsForEvidence(
	maxFileBytes: number,
	signal: AbortSignal,
	options?: { sessionId?: string; ordered?: boolean; newestFirst?: boolean },
): AsyncGenerator<ChatRecord | null> {
	signal.throwIfAborted();
	const cacheEnabled = evidenceReadCacheEnabled();
	if (!cacheEnabled && evidenceCache.size > 0) clearEvidenceCache();
	const useCache = cacheEnabled && options?.newestFirst === true;
	if (useCache) ensureEvidenceCacheDirectory();
	let directory: fs.Dir;
	try {
		evidenceStats.directoryScans++;
		evidenceStats.fileStats++;
		const info = await fs.promises.lstat(/* turbopackIgnore: true */ PATHS.chats);
		if (!info.isDirectory()) throw new Error("Saved sessions path is not a directory");
		directory = await fs.promises.opendir(/* turbopackIgnore: true */ PATHS.chats);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	async function* candidates(): AsyncGenerator<{ id: string; isFile: boolean; version?: string; size?: number }> {
		for await (const entry of directory) {
			signal.throwIfAborted();
			if (!entry.name.endsWith(".json")) continue;
			const id = entry.name.slice(0, -5);
			if (options?.sessionId === undefined || id === options.sessionId) yield { id, isFile: entry.isFile() };
		}
	}
	// Grep exposes source order and can stop at its hit cap. Sort IDs before
	// reading bodies, so first matches don't depend on directory enumeration.
	// Course evidence is capped. Read recent files first so that an arbitrary
	// filesystem enumeration cannot crowd out the latest attempts.
	async function newestFirst() {
		const files = [];
		for await (const entry of candidates()) {
			if (!entry.isFile || !/^[A-Za-z0-9_-]+$/.test(entry.id)) continue;
			evidenceStats.fileStats++;
			const stat = await fs.promises.lstat(/* turbopackIgnore: true */ chatFile(entry.id), { bigint: true }).catch(() => null);
			if (stat?.isFile()) files.push({
				...entry,
				modifiedNs: stat.mtimeNs,
				version: evidenceFileVersion(stat),
				size: Number(stat.size),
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
	const entries = options?.newestFirst ? await newestFirst() : options?.ordered
		? (await Array.fromAsync(candidates())).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
		: candidates();
	for await (const { id, isFile, version, size } of entries) {
		signal.throwIfAborted();
		if (!isFile || !/^[A-Za-z0-9_-]+$/.test(id)) {
			yield null;
			continue;
		}
		if (useCache) {
			yield await readEvidenceFileCached(id, maxFileBytes, signal, {
				version: version ?? "",
				size: size ?? 0,
			});
		} else {
			evidenceStats.cacheBypasses++;
			yield await readEvidenceFile(id, maxFileBytes, signal, false);
		}
	}
}

async function readEvidenceFile(id: string, maxFileBytes: number, signal: AbortSignal, storeCache = false): Promise<ChatRecord | null> {
	const file = chatFile(id);
	try {
		evidenceStats.fileReads++;
		const handle = await fs.promises.open(/* turbopackIgnore: true */ file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
		try {
			evidenceStats.fileStats++;
			const stat = await handle.stat({ bigint: true });
			const size = Number(stat.size);
			if (!stat.isFile() || size > maxFileBytes) {
				if (storeCache) removeCachedEvidence(id);
				return null;
			}
			const version = storeCache ? evidenceFileVersion(stat) : "";
			const bytes = Buffer.allocUnsafe(size + 1);
			let length = 0;
			while (length < bytes.length) {
				signal.throwIfAborted();
				const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
				if (!bytesRead) break;
				length += bytesRead;
			}
			evidenceStats.bytesRead += length;
			// Store writes normally rename. An in-place change in length is not
			// a complete observation and must not grow an unbounded allocation.
			if (length !== size) {
				if (storeCache) removeCachedEvidence(id);
				return null;
			}
			signal.throwIfAborted();
			evidenceStats.jsonParses++;
			const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))) as ChatRecord | null;
			if (!record || record.id !== id || typeof record.title !== "string" || typeof record.createdAt !== "string" ||
				typeof record.updatedAt !== "string" || !Array.isArray(record.messages) ||
				(record.version !== undefined && (!Number.isInteger(record.version) || record.version < 1 || record.version > CURRENT_CHAT_VERSION))) {
				if (storeCache) removeCachedEvidence(id);
				return null;
			}
			if (storeCache) cacheEvidenceRecord(id, file, version, size, record);
			return record;
		} finally {
			await handle.close();
		}
	} catch {
		signal.throwIfAborted();
		if (storeCache) removeCachedEvidence(id);
		return null;
	}
}

function listChats(projectMessages?: (record: StoredChatRecord) => readonly LhMessage[]): ChatSummary[] {
	const unprojected = projectMessages === undefined;
	try {
		fs.mkdirSync(PATHS.chats, { recursive: true });
		const files = fs
			.readdirSync(/* turbopackIgnore: true */ PATHS.chats)
			.filter((f) => f.endsWith(".json"));
		if (unprojected) {
			const listed = new Set(files.map((f) => f.slice(0, -5)));
			for (const id of summaryCache.keys()) if (!listed.has(id)) summaryCache.delete(id);
		}
		return files
			.map((f) => {
				const id = f.slice(0, -5);
				// Neither reading one record nor projecting its messages may
				// blank the whole sidebar.
				try {
					let versionBefore: string | null = null;
					if (unprojected) {
						const cached = cachedSummaryFor(id, chatFile(id));
						if (cached.hit) return cached.summary;
						versionBefore = cached.version;
					}
					const record = getChat(id);
					if (!record) {
						if (unprojected) summaryCache.delete(id);
						return null;
					}
					if (typeof record.updatedAt !== "string") {
						console.error(`[chat ${id}] expected updatedAt to be a string — skipping summary`);
						if (unprojected) summaryCache.delete(id);
						return null;
					}
					const { messages, tree, turns, extractions, imageSnapshots: _imageSnapshots, sideChats: _sideChats, antigravityResume: _antigravityResume, ...summary } = record;
					const projected = projectMessages?.(record) ?? messages;
					const result: ChatSummary = {
						// turns and extractions stay out of the list payload (list =
						// summaries; usage aggregates ride the full record, the picker
						// never needs them).
						...summary,
						// Normalized kind: absent record field reads as teach.
						kind: summary.kind ?? "teach",
						messageCount: messages.length,
						// Record-derived status for the session picker: phase from the
						// transcript's explicit events (probe_done concluded / verdict
						// accepted — docs/archive/probe-teach-split.md §4), pending question
						// from the native dangling-call scan. Wave D: both folds read
						// the NATIVE record (core/phases.ts phaseAt3Lh +
						// native-messages.ts danglingQuestionOf). Liveness (busy) is
						// NOT record-derived — the API route merges it (ChatListItem).
						phase: phaseAt3Lh(messages),
						pendingQuestion: danglingQuestionOf(projected) !== null,
						// Practice: a posed problem with no conclude (the sidebar's
						// "Problem waiting"); false on teaching sessions, which
						// have no problem tool.
						pendingProblem: activeProblemOf(projected) !== null,
					};
					if (unprojected) cacheSummary(id, chatFile(id), versionBefore, result);
					return result;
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

/** Persist the full native message list (the record IS the agent state —
 *  Wave B: replay is state.messages = record.messages). SILENT by the
 *  events law — see the SILENCE LAW comment at createChat. */
function saveMessages(
  id: string,
  messages: LhMessage[],
  options: ChatWriteOptions = {},
): void {
  const record = getStoredChat(id);
  if (!record) throw new Error(`Chat not found: ${id}`);
  // Invalidate a synchronized prefix on rewrite/truncation or compaction.
  // Ordinary write-ahead append keeps it eligible until runtime verifies
  // the actual projection and invalidates before mutating the native session.
  const count = record.antigravityResume?.messageCount;
  if (
    count !== undefined &&
    (messages.length < count ||
      JSON.stringify(messages.slice(0, count)) !==
        JSON.stringify(record.messages.slice(0, count)) ||
      messages
        .slice(count)
        .some((m) => m.role === "custom" && m.customType === "compaction"))
  ) {
    delete record.antigravityResume;
  }
  // Side-delivery watermarks are part of the appended native entries,
  // so input + updates commit together without mutating thread history.
  const hasSideResume =
    record.sideChats?.some((thread) => thread.antigravityResume) ?? false;
  if (
    hasSideResume &&
    (messages.length < record.messages.length ||
      JSON.stringify(messages.slice(0, record.messages.length)) !==
        JSON.stringify(record.messages) ||
      messages
        .slice(record.messages.length)
        .some((m) => m.role === "custom" && m.customType === "compaction"))
  ) {
    for (const thread of record.sideChats ?? [])
      delete thread.antigravityResume;
  }
  record.messages = messages;
  // Lifecycle cleanup (finish's silent dismissals) is not conversation
  // activity: it must not reorder the sidebar. Ordinary sends keep the
  // timestamp bump.
  if (!options.preserveUpdatedAt) record.updatedAt = new Date().toISOString();
  writeChat(record, options.nativeSettlement === true);
}

/** Persist only a verified native reference, never a transcript or prompt.
 * Silent and not conversation activity. Invalidating is a synchronous write
 * barrier before the native runtime can mutate its session. */
function saveAntigravityResume(
  id: string,
  reference?: AntigravityResumeReference,
): void {
  const record = getStoredChat(id);
  if (!record) throw new Error(`Chat not found: ${id}`);
  if (reference) {
    if (!validAntigravityResume(reference, record.messages.length))
      throw new Error("Invalid Antigravity resume reference");
    record.antigravityResume = {
      sessionId: reference.sessionId,
      messageCount: reference.messageCount,
      fingerprint: reference.fingerprint,
    };
  } else {
    if (!record.antigravityResume) return;
    delete record.antigravityResume;
  }
  // In particular, a Windows sharing violation must refuse native
  // mutation rather than proceed after a non-atomic in-place cache clear.
  writeChat(record, true);
}

/** A synchronous read/merge/write keeps concurrent worker and turn writes from losing snapshots. */
function saveImageSnapshot(
  id: string,
  snapshotId: string,
  image: ImageSnapshot,
): void {
  if (
    !/^[a-f0-9]{64}$/.test(snapshotId) ||
    createHash("sha256")
      .update(Buffer.from(image.data, "base64"))
      .digest("hex") !== snapshotId
  ) {
    throw new Error("Invalid image snapshot identity");
  }
  const record = getStoredChat(id);
  if (!record) throw new Error(`Chat not found: ${id}`);
  if (record.imageSnapshots?.[snapshotId]) return;
  record.imageSnapshots = {
    ...record.imageSnapshots,
    [snapshotId]: {
      mimeType: image.mimeType,
      data: image.data,
      width: image.width,
      height: image.height,
    },
  };
  writeChat(record);
}

/** Append one usage entry to the record's turn log — idempotent per
 * turn id: each REQUEST carries its own id, so a replay of the same turn's
 * persist appends once, while continuation turns (which share a response
 *  message id) each keep their usage. */
function appendTurnUsage(id: string, entry: TurnUsage, options?: ChatWriteOptions): void {
	const record = getStoredChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.turns = record.turns?.some((t) => t.id === entry.id)
		? record.turns
		: [...(record.turns ?? []), entry];
	writeChat(record, options?.nativeSettlement === true);
}

/** Append one extraction-run usage entry to the record's extractions
 * log — idempotent per startedAt: a retry that reaches the append twice
 * (abort replays) does not double-count spend. */
function appendExtractionUsage(id: string, entry: ExtractionRunUsage): void {
	const record = getStoredChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.extractions = record.extractions?.some((r) => r.startedAt === entry.startedAt)
		? record.extractions
		: [...(record.extractions ?? []), entry];
	writeChat(record);
}

/** Persist the per-chat model/thinking settings — replace-whole (the
 * picker sends the complete object; absent = config defaults). */
function saveSettings(id: string, settings: ChatSettings): void {
  const record = getStoredChat(id);
  if (!record) throw new Error(`Chat not found: ${id}`);
  // Like saveTree: a settings tweak is not conversation activity, so it
  // deliberately does NOT bump updatedAt (sidebar order must not churn).
  // A picker change does not mutate any native session or canonical prefix.
  // The next native use must still prove the reference against its selection.
  record.settings = settings;
  writeChat(record);
}

/** Mark a session completed (ISO timestamp) or reopen it (null). Like
 *  saveSettings this is NOT conversation activity: updatedAt stays put so
 *  sidebar order never churns on finish/reopen. */
function setChatCompleted(id: string, completedAt: string | null): ChatRecord {
  const record = getStoredChat(id);
  if (!record) throw new Error(`Chat not found: ${id}`);
  if (typeof completedAt === "string" && completedAt.length > 0)
    record.completedAt = completedAt;
  else delete record.completedAt;
  writeChat(record);
  emit("chats-changed", {});
  return publicChat(record);
}

/** Rename a session (the header's click-to-edit title, 2026-09-17). Like
 * saveSettings, a rename is NOT conversation activity: updatedAt stays put
 * so sidebar order never churns. Same fallback as createChat — the empty
 * string becomes "Untitled session" (the API gate rejects it first; this
 * is the honest floor for any other caller). */
function renameChat(id: string, title: string): ChatRecord {
	const record = getStoredChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.title = title.trim() || "Untitled session";
	writeChat(record);
	emit("chats-changed", {});
	return publicChat(record);
}

/** Delete the session record file entirely (session-deletion wave 6,
 *  owner 2026-09-22). False when the id is unknown — the route turns that
 *  into a 404. The record's graph traces and jobs are the route's
 *  choreography (core/graph-deletion.ts), not the store's. */
function deleteChat(id: string): boolean {
  try {
    fs.unlinkSync(chatFile(id));
    removeLeftoverTemps(chatFile(id));
    summaryCache.delete(id);
    emit("chats-changed", {}); // only a real removal — the present-entry law
    return true;
  } catch {
    return false; // never existed, already deleted, or unreadable — same answer
  }
}

/** Persist the session plan tree (plan tools call this in execute). */
function saveTree(id: string, tree: PlanTree): void {
	const record = getStoredChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.tree = tree;
	// Deliberately does NOT bump updatedAt: tree mutations piggyback on the
	// turn's saveMessages, and sidebar ordering shouldn't churn on tree edits.
	writeChat(record);
}

/** Side-question threads (2026-11-02): one synchronous read-modify-write,
 *  so a concurrent turn's saveMessages (which re-reads the record) never
 *  loses a thread and a thread write never loses messages. Null when the
 *  chat is gone (a side answer finishing after session deletion). Silent
 *  and not conversation activity, like saveSettings. */
function updateSideChats(id: string, update: (threads: SideChatThread[]) => SideChatThread[], options?: ChatWriteOptions): SideChatThread[] | null {
	const record = getStoredChat(id);
	if (!record) return null;
	const previous = record.sideChats ?? [];
	const next = update(previous.map(thread => structuredClone(publicSide(thread)))).map(publicSide);
	const stored = next.map(thread => {
		const old = previous.find(entry => entry.id === thread.id);
		const ref = old?.antigravityResume;
		return ref && JSON.stringify(thread.anchor) === JSON.stringify(old!.anchor) && thread.createdAt === old!.createdAt && JSON.stringify(thread.messages.slice(0, ref.messageCount)) === JSON.stringify(old!.messages.slice(0, ref.messageCount))
			? { ...thread, antigravityResume: ref } : thread;
	});
	if (stored.length > 0) record.sideChats = stored;
	else delete record.sideChats;
	writeChat(record, options?.nativeSettlement === true);
	return next;
}

function getSideAntigravityResume(id: string, threadId: string): AntigravityResumeReference | undefined {
	return getStoredChat(id)?.sideChats?.find(thread => thread.id === threadId)?.antigravityResume;
}

function saveSideAntigravityResume(id: string, thread: SideChatThread, expected: AntigravityResumeReference | undefined, reference?: AntigravityResumeReference, messages?: SideChatThread["messages"]): void {
	const record = getStoredChat(id);
	const stored = record?.sideChats?.find(entry => entry.id === thread.id);
	if (!record || !stored || stored.createdAt !== thread.createdAt || JSON.stringify(stored.anchor) !== JSON.stringify(thread.anchor) || JSON.stringify(stored.messages) !== JSON.stringify(thread.messages) || !sameAntigravityResume(stored.antigravityResume, expected)) throw new Error("Native side thread or reference changed or was removed");
	// Optional settlement replacement shares this exact compare-and-save
	// barrier with the private ref, without overwriting the live open flag.
	if (messages) stored.messages = messages;
	if (reference) {
		if (!validAntigravityResume(reference, stored.messages.length)) throw new Error("Invalid Antigravity resume reference");
		stored.antigravityResume = { sessionId: reference.sessionId, messageCount: reference.messageCount, fingerprint: reference.fingerprint };
	} else delete stored.antigravityResume;
	writeChat(record, true);
}

export const chatStore: ChatStore = {
  createChat,
  getChat,
  listChats,
  saveAntigravityResume,
  saveMessages,
  saveImageSnapshot,
  saveTree,
  saveSettings,
  setChatCompleted,
  renameChat,
  deleteChat,
  appendTurnUsage,
  appendExtractionUsage,
  updateSideChats,
  getSideAntigravityResume,
  saveSideAntigravityResume,
};
