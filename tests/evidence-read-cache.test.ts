/**
 * Phase 3 evidence-read cache: fallback, cold/warm hits, bounded memory,
 * invalidation on rewrites/permissions/symlinks/corruption/directory switches,
 * clone isolation, and synthetic performance.
 *
 * Runs entirely on synthetic chats under an isolated LH_DATA_DIR set before
 * any config-loading import. Never reads the repository's data directory.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { after, beforeEach, test } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-evidence-read-cache-"));
process.env.LH_DATA_DIR = TMP;
delete process.env.LH_CONTEXT_EVIDENCE_CACHE;

const { readSavedChatsForEvidence, evidenceReadStats } = await import("../src/store/chats.ts");
const { PATHS } = await import("../config.ts");

const chatsDir = PATHS.chats;
const LIMIT = 32 * 1024 * 1024;
const signal = new AbortController().signal;

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

async function collect(maxBytes = LIMIT, options?: { sessionId?: string; ordered?: boolean; newestFirst?: boolean }) {
	const records = [];
	for await (const record of readSavedChatsForEvidence(maxBytes, signal, options)) records.push(record);
	return records;
}

function tick(ms = 20): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function resetDir(): void {
	fs.rmSync(chatsDir, { recursive: true, force: true });
	fs.mkdirSync(chatsDir, { recursive: true });
}

async function clearCache(): Promise<void> {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "0";
	await collect(LIMIT, { newestFirst: true });
	delete process.env.LH_CONTEXT_EVIDENCE_CACHE;
}

beforeEach(async () => {
	resetDir();
	await clearCache();
});

function makeRecord(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		title: `Synthetic ${id}`,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-02T03:04:05.000Z",
		messages: [{ id: `${id}_m1`, role: "user", content: "Synthetic question", timestamp: 1 }],
		kind: "teach",
		version: 3,
		...overrides,
	};
}

function writeRecord(id: string, record: Record<string, unknown>, dir = chatsDir): string {
	const file = path.join(dir, `${id}.json`);
	fs.writeFileSync(file, JSON.stringify(record, null, "\t"));
	return file;
}

function writeOrderedPair(prefix: string) {
	const newerId = `${prefix}_new`;
	const olderId = `${prefix}_old`;
	const newerFile = writeRecord(newerId, makeRecord(newerId, { title: "Newer" }));
	const olderFile = writeRecord(olderId, makeRecord(olderId, { title: "Older" }));
	const base = Date.UTC(2026, 2, 1) / 1000;
	fs.utimesSync(olderFile, base, base);
	fs.utimesSync(newerFile, base + 1, base + 1);
	return { newerId, olderId, newerFile, olderFile };
}

function largeRecord(id: string, messageCount: number, fillerRepeat: number): Record<string, unknown> {
	const filler = "Synthetic long learner transcript material with formulas and reasoning. ".repeat(fillerRepeat);
	const messages = Array.from({ length: messageCount }, (_, index) => ({
		id: `${id}_m_${index}`,
		role: index % 2 === 0 ? "user" : "assistant",
		content: index % 2 === 0
			? `${filler} question ${index}`
			: [{ type: "text", text: `${filler} answer ${index}` }],
		timestamp: index + 1,
	}));
	return makeRecord(id, {
		title: `Large session ${id}`,
		learningContext: { courseId: "course_synthetic", chapterId: "chapter_1", source: "course" },
		messages,
	});
}

function delta(before: ReturnType<typeof evidenceReadStats>, after: ReturnType<typeof evidenceReadStats>) {
	return Object.fromEntries(
		Object.entries(after).map(([key, value]) => [
			key,
			typeof value === "number" && typeof before[key as keyof typeof before] === "number"
				? value - (before[key as keyof typeof before] as number)
				: value,
		]),
	) as ReturnType<typeof evidenceReadStats>;
}

test("cache defaults on when unset and explicit 0 falls back to full bounded reads", async () => {
	delete process.env.LH_CONTEXT_EVIDENCE_CACHE;
	const ids = ["chat_fallback_a", "chat_fallback_b"];
	for (const id of ids) writeRecord(id, largeRecord(id, 20, 2));

	const before = evidenceReadStats();
	const first = await collect(LIMIT, { newestFirst: true });
	const second = await collect(LIMIT, { newestFirst: true });
	const used = delta(before, evidenceReadStats());

	assert.deepEqual(first.map((record) => record?.id), [...ids].sort().reverse());
	assert.deepEqual(second.map((record) => record?.id), [...ids].sort().reverse());
	assert.equal(used.directoryScans, 2);
	assert.equal(used.fileReads, 2, "only the cold pass reads both files");
	assert.equal(used.jsonParses, 2);
	assert.equal(used.cacheHits, 2, "default-on second pass is served from cache");
	assert.equal(used.cacheMisses, 2);
	assert.equal(used.cacheBypasses, 0);
	assert.equal(used.cacheEntries, 2);
	assert.ok(used.bytesRead > 0);

	process.env.LH_CONTEXT_EVIDENCE_CACHE = "0";
	const offBefore = evidenceReadStats();
	const third = await collect(LIMIT, { newestFirst: true });
	const offAfter = evidenceReadStats();
	const offUsed = delta(offBefore, offAfter);
	assert.deepEqual(third, first);
	assert.equal(offUsed.fileReads, 2, "explicit 0 reads every file");
	assert.equal(offUsed.jsonParses, 2);
	assert.equal(offUsed.cacheHits, 0);
	assert.equal(offUsed.cacheMisses, 0);
	assert.equal(offUsed.cacheBypasses, 2);
	assert.equal(offAfter.cacheEntries, 0, "explicit 0 clears the warm cache");
});

test("explicit invalid cache values stay conservatively disabled and clear cache", async () => {
	const ids = ["chat_invalid_a", "chat_invalid_b"];
	for (const id of ids) writeRecord(id, makeRecord(id));
	for (const value of ["", "true", "2", "yes"]) {
		process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
		await collect(LIMIT, { newestFirst: true });
		assert.equal(evidenceReadStats().cacheEntries, ids.length);
		process.env.LH_CONTEXT_EVIDENCE_CACHE = value;
		const before = evidenceReadStats();
		const records = await collect(LIMIT, { newestFirst: true });
		const used = delta(before, evidenceReadStats());
		assert.deepEqual(records.map((record) => record?.id), [...ids].sort().reverse());
		assert.equal(used.fileReads, ids.length);
		assert.equal(used.jsonParses, ids.length);
		assert.equal(used.cacheHits, 0);
		assert.equal(used.cacheMisses, 0);
		assert.equal(used.cacheBypasses, ids.length);
		assert.equal(evidenceReadStats().cacheEntries, 0, `value ${JSON.stringify(value)} disables and clears cache`);
	}
});

test("cold reads populate cache and warm newest-first reads avoid file reads and parses", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const writers = [
		{ id: "chat_warm_a", mtime: "2026-01-01T00:00:00.000Z" },
		{ id: "chat_warm_b", mtime: "2026-01-03T00:00:00.000Z" },
		{ id: "chat_warm_c", mtime: "2026-01-02T00:00:00.000Z" },
	];
	for (const { id, mtime } of writers) {
		const file = writeRecord(id, largeRecord(id, 30, 2));
		fs.utimesSync(file, new Date(mtime), new Date(mtime));
	}
	// Two files share the same mtime: tie-break must stay newest id first.
	const tieA = writeRecord("chat_warm_tie_a", largeRecord("chat_warm_tie_a", 10, 1));
	const tieB = writeRecord("chat_warm_tie_b", largeRecord("chat_warm_tie_b", 10, 1));
	const tieTime = new Date("2026-01-04T00:00:00.000Z");
	fs.utimesSync(tieA, tieTime, tieTime);
	fs.utimesSync(tieB, tieTime, tieTime);
	const expectedOrder = ["chat_warm_tie_b", "chat_warm_tie_a", "chat_warm_b", "chat_warm_c", "chat_warm_a"];

	const coldBefore = evidenceReadStats();
	const cold = await collect(LIMIT, { newestFirst: true });
	const coldUsed = delta(coldBefore, evidenceReadStats());
	assert.deepEqual(cold.map((record) => record?.id), expectedOrder);
	assert.equal(cold.every((record) => record !== null), true);
	assert.equal(coldUsed.fileReads, 5);
	assert.equal(coldUsed.jsonParses, 5);
	assert.equal(coldUsed.cacheHits, 0);
	assert.equal(coldUsed.cacheMisses, 5);
	assert.equal(coldUsed.cacheEntries, 5);
	assert.ok(coldUsed.bytesRead > 0);

	const warmBefore = evidenceReadStats();
	const warm = await collect(LIMIT, { newestFirst: true });
	const warmAfter = evidenceReadStats();
	const warmUsed = delta(warmBefore, warmAfter);
	assert.deepEqual(warm, cold, "warm records match cold records exactly");
	assert.equal(warmUsed.fileReads, 0, "warm reads do not open/read chat bodies");
	assert.equal(warmUsed.jsonParses, 0, "warm reads do not reparse JSON");
	assert.equal(warmUsed.bytesRead, 0);
	assert.equal(warmUsed.cacheHits, 5);
	assert.equal(warmUsed.cacheMisses, 0);
	assert.equal(warmAfter.cacheEntries, 5);
});

test("mutating returned records cannot poison cached records", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const id = "chat_mutation_guard";
	writeRecord(id, makeRecord(id, {
		title: "Original title",
		learningContext: { courseId: "course_original", targetNodeIds: ["n1", "n2"] },
		messages: [
			{ id: "m1", role: "user", content: "Original question", timestamp: 1 },
			{ id: "m2", role: "assistant", content: [{ type: "text", text: "Original answer" }], timestamp: 2 },
		],
	}));

	const cold = (await collect(LIMIT, { newestFirst: true }))[0]!;
	cold.title = "MUTATED_COLD";
	cold.messages[0] = { ...cold.messages[0], content: "MUTATED_COLD_MESSAGE" } as typeof cold.messages[0];
	(cold.learningContext!.targetNodeIds as string[]).push("MUTATED_NODE");

	const warm = (await collect(LIMIT, { newestFirst: true }))[0]!;
	assert.equal(warm.title, "Original title");
	assert.equal(warm.messages[0]?.role === "user" ? warm.messages[0].content : "", "Original question");
	assert.deepEqual(warm.learningContext?.targetNodeIds, ["n1", "n2"]);

	warm.title = "MUTATED_WARM";
	warm.messages.length = 0;
	const secondWarm = (await collect(LIMIT, { newestFirst: true }))[0]!;
	assert.equal(secondWarm.title, "Original title");
	assert.equal(secondWarm.messages.length, 2);
});

test("structured clone failures bypass the cache without turning readable records into null", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const coldId = "chat_clone_cold";
	writeRecord(coldId, makeRecord(coldId, { title: "Clone fallback" }));
	const originalClone = globalThis.structuredClone;
	try {
		globalThis.structuredClone = (() => {
			throw new Error("synthetic clone failure");
		}) as typeof structuredClone;
		const cold = await collect(LIMIT, { newestFirst: true });
		assert.equal(cold.length, 1);
		assert.equal(cold[0]?.title, "Clone fallback");
		assert.equal(evidenceReadStats().cacheEntries, 0, "uncloneable cold record is not cached");
	} finally {
		globalThis.structuredClone = originalClone;
	}
	assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "Clone fallback");
	assert.equal(evidenceReadStats().cacheEntries, 1);

	try {
		globalThis.structuredClone = (() => {
			throw new Error("synthetic clone failure");
		}) as typeof structuredClone;
		const before = evidenceReadStats();
		const warm = await collect(LIMIT, { newestFirst: true });
		const used = delta(before, evidenceReadStats());
		assert.equal(warm.length, 1);
		assert.equal(warm[0]?.title, "Clone fallback");
		assert.equal(used.fileReads, 1, "clone failure reads the same handle body");
		assert.equal(used.jsonParses, 1);
		assert.equal(used.cacheHits, 0);
		assert.equal(used.cacheBypasses, 1);
		assert.equal(evidenceReadStats().cacheEntries, 0, "uncloneable hit is evicted and not recached");
	} finally {
		globalThis.structuredClone = originalClone;
	}
});

test("same-size/mtime rewrites, course changes, and atomic replacements invalidate by identity", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const id = "chat_invalidate_rewrite";
	const fixedTime = new Date("2026-01-01T00:00:00.000Z");
	const first = writeRecord(id, makeRecord(id, {
		title: "Original session",
		learningContext: { courseId: "course_alpha", source: "course" },
	}));
	fs.utimesSync(first, fixedTime, fixedTime);
	const originalSize = fs.statSync(first).size;

	const cold = (await collect(LIMIT, { newestFirst: true }))[0]!;
	assert.equal(cold.learningContext?.courseId, "course_alpha");

	await tick();
	const rewritten = writeRecord(id, makeRecord(id, {
		title: "In-place session",
		learningContext: { courseId: "course_bravo", source: "course" },
	}));
	fs.utimesSync(rewritten, fixedTime, fixedTime);
	assert.equal(fs.statSync(rewritten).size, originalSize, "synthetic rewrite keeps byte size");
	assert.equal(fs.statSync(rewritten).mtimeMs, fixedTime.getTime());

	const beforeRewrite = evidenceReadStats();
	const afterRewrite = await collect(LIMIT, { newestFirst: true });
	const rewriteUsed = delta(beforeRewrite, evidenceReadStats());
	assert.equal(afterRewrite[0]?.title, "In-place session");
	assert.equal(afterRewrite[0]?.learningContext?.courseId, "course_bravo");
	assert.equal(rewriteUsed.fileReads, 1, "same-size/mtime rewrite forces a fresh read");
	assert.equal(rewriteUsed.jsonParses, 1);
	assert.equal(rewriteUsed.cacheMisses, 1);
	assert.equal(rewriteUsed.cacheHits, 0);

	await tick();
	const replacedBase = makeRecord(id, {
		title: "Replaced session",
		learningContext: { courseId: "course_charl", source: "course" },
	});
	const bytes = JSON.stringify(replacedBase, null, "\t");
	assert.equal(Buffer.byteLength(bytes), originalSize, "atomic replacement keeps byte size");
	const temp = `${rewritten}.tmp-atomic`;
	fs.writeFileSync(temp, bytes);
	fs.utimesSync(temp, fixedTime, fixedTime);
	fs.renameSync(temp, rewritten);

	const beforeReplace = evidenceReadStats();
	const afterReplace = await collect(LIMIT, { newestFirst: true });
	const replaceUsed = delta(beforeReplace, evidenceReadStats());
	assert.equal(afterReplace[0]?.title, "Replaced session");
	assert.equal(replaceUsed.fileReads, 1, "new inode identity invalidates despite equal size/mtime");
	assert.equal(replaceUsed.cacheHits, 0);
});

test("deletion, symlinks, corruption, and permissions never reuse stale cached records", async (t) => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const id = "chat_invalidate_safety";
	const record = makeRecord(id, { title: "Cached before damage" });
	const file = writeRecord(id, record);
	assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "Cached before damage");

	// Corruption: invalid JSON must yield null and evict the old record.
	await tick();
	fs.writeFileSync(file, "{ not valid json");
	const corrupt = await collect(LIMIT, { newestFirst: true });
	assert.deepEqual(corrupt, [null]);
	const afterCorrupt = evidenceReadStats();
	assert.equal(afterCorrupt.cacheEntries, 0, "corrupt replacement evicts cached record");

	// Future schema versions are also rejected rather than served from cache.
	writeRecord(id, { ...record, version: 999 });
	const future = await collect(LIMIT, { newestFirst: true });
	assert.deepEqual(future, [null]);
	writeRecord(id, record);
	assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "Cached before damage");

	// Deletion prunes the entry; recreating the same id reads fresh content.
	fs.unlinkSync(file);
	assert.deepEqual(await collect(LIMIT, { newestFirst: true }), []);
	assert.equal(evidenceReadStats().cacheEntries, 0);
	writeRecord(id, makeRecord(id, { title: "Recreated after deletion" }));
	assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "Recreated after deletion");

	if (process.platform !== "win32") {
		// Symlink replacement must not follow outside the chat directory.
		const outsideFile = path.join(TMP, "outside.json");
		fs.writeFileSync(outsideFile, JSON.stringify(makeRecord(id, { title: "Outside secret title" }), null, "\t"));
		fs.unlinkSync(file);
		fs.symlinkSync(outsideFile, file);
		const linked = await collect(LIMIT, { newestFirst: true });
		assert.deepEqual(linked, [], "symlinked chat is not served from cache or disk");
		assert.equal(evidenceReadStats().cacheEntries, 0, "symlink replacement prunes cached entry");
		fs.unlinkSync(file);
		writeRecord(id, makeRecord(id, { title: "Restored regular file" }));
		assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "Restored regular file");

		// Permission removal invalidates and fails closed when not running as root.
		if (typeof process.getuid === "function" && process.getuid() !== 0) {
			await tick();
			fs.chmodSync(file, 0o000);
			const denied = await collect(LIMIT, { newestFirst: true });
			assert.deepEqual(denied, [null], "unreadable file yields a coverage gap");
			fs.chmodSync(file, 0o644);
			const restored = await collect(LIMIT, { newestFirst: true });
			assert.equal(restored[0]?.title, "Restored regular file");
		}
	} else {
		t.diagnostic("symlink/permission checks skipped on win32");
	}
});

test("mid-iteration edit after newest-first sorting reads fresh content instead of stale cache", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const { newerId, olderId } = writeOrderedPair("chat_mid_edit");
	const warm = await collect(LIMIT, { newestFirst: true });
	assert.deepEqual(warm.map((record) => record?.id), [newerId, olderId]);
	const iterator = readSavedChatsForEvidence(LIMIT, signal, { newestFirst: true })[Symbol.asyncIterator]();
	const first = await iterator.next();
	assert.equal(first.value?.id, newerId);
	await tick();
	writeRecord(olderId, makeRecord(olderId, { title: "Edited between sort and yield" }));
	const before = evidenceReadStats();
	const second = await iterator.next();
	const used = delta(before, evidenceReadStats());
	assert.equal(second.value?.title, "Edited between sort and yield");
	assert.equal(used.fileReads, 1);
	assert.equal(used.jsonParses, 1);
	assert.equal(used.cacheMisses, 1);
	await iterator.return(undefined);
});

test("mid-iteration deletion after sorting yields a gap instead of stale cache", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const { newerId, olderFile } = writeOrderedPair("chat_mid_delete");
	await collect(LIMIT, { newestFirst: true });
	const iterator = readSavedChatsForEvidence(LIMIT, signal, { newestFirst: true })[Symbol.asyncIterator]();
	const first = await iterator.next();
	assert.equal(first.value?.id, newerId);
	fs.unlinkSync(olderFile);
	const second = await iterator.next();
	assert.equal(second.value, null);
	assert.equal(evidenceReadStats().cacheEntries, 1, "deleted mid-iteration entry is evicted");
	await iterator.return(undefined);
});

test("mid-iteration symlink replacement after sorting fails closed instead of stale cache", async (t) => {
	if (process.platform === "win32") {
		t.diagnostic("symlink check skipped on win32");
		return;
	}
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const { newerId, olderId, olderFile } = writeOrderedPair("chat_mid_link");
	await collect(LIMIT, { newestFirst: true });
	const iterator = readSavedChatsForEvidence(LIMIT, signal, { newestFirst: true })[Symbol.asyncIterator]();
	const first = await iterator.next();
	assert.equal(first.value?.id, newerId);
	const outsideFile = path.join(TMP, "mid-outside.json");
	fs.writeFileSync(outsideFile, JSON.stringify(makeRecord(olderId, { title: "Outside secret title" }), null, "\t"));
	fs.unlinkSync(olderFile);
	fs.symlinkSync(outsideFile, olderFile);
	const second = await iterator.next();
	assert.equal(second.value, null);
	assert.equal(evidenceReadStats().cacheEntries, 1, "symlinked mid-iteration entry is evicted");
	await iterator.return(undefined);
});

test("mid-iteration permission revocation after sorting fails closed instead of stale cache", async (t) => {
	if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) {
		t.diagnostic("permission check skipped on win32 or root");
		return;
	}
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const { newerId, olderFile } = writeOrderedPair("chat_mid_perm");
	await collect(LIMIT, { newestFirst: true });
	const iterator = readSavedChatsForEvidence(LIMIT, signal, { newestFirst: true })[Symbol.asyncIterator]();
	const first = await iterator.next();
	assert.equal(first.value?.id, newerId);
	fs.chmodSync(olderFile, 0o000);
	try {
		const second = await iterator.next();
		assert.equal(second.value, null);
		assert.equal(evidenceReadStats().cacheEntries, 1, "revoked mid-iteration entry is evicted");
	} finally {
		fs.chmodSync(olderFile, 0o644);
		await iterator.return(undefined);
	}
});

test("directory switch clears cached records and reads the new directory", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const id = "chat_dir_switch";
	writeRecord(id, makeRecord(id, { title: "From directory one" }));
	assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "From directory one");
	assert.equal(evidenceReadStats().cacheEntries, 1);

	const secondDir = path.join(TMP, "chats-two");
	fs.mkdirSync(secondDir, { recursive: true });
	writeRecord(id, makeRecord(id, { title: "From directory two" }), secondDir);
	const mutablePaths = PATHS as unknown as { chats: string };
	const original = mutablePaths.chats;
	try {
		mutablePaths.chats = secondDir;
		const before = evidenceReadStats();
		const records = await collect(LIMIT, { newestFirst: true });
		const after = evidenceReadStats();
		const used = delta(before, after);
		assert.equal(records[0]?.title, "From directory two");
		assert.equal(used.fileReads, 1, "new directory is not served from old directory cache");
		assert.equal(used.cacheHits, 0);
		assert.equal(after.cacheEntries, 1);
	} finally {
		mutablePaths.chats = original;
	}
	const originalAgain = await collect(LIMIT, { newestFirst: true });
	assert.equal(originalAgain[0]?.title, "From directory one", "switching back also misses old cached data");
});

test("cache is bounded by entry count", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const ids = Array.from({ length: 70 }, (_, index) => `chat_bound_${String(index).padStart(2, "0")}`);
	for (const id of ids) writeRecord(id, makeRecord(id));
	await collect(LIMIT, { newestFirst: true });
	const bounded = evidenceReadStats();
	assert.ok(bounded.cacheEntries <= 64, `entries bounded, got ${bounded.cacheEntries}`);
	assert.equal(bounded.cacheEntries, 64);
});

test("oversized or unreadable records are never cached", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const id = "chat_too_large";
	writeRecord(id, largeRecord(id, 30, 2));
	const records = await collect(500, { newestFirst: true, sessionId: id });
	assert.deepEqual(records, [null]);
	assert.equal(evidenceReadStats().cacheEntries, 0, "oversized record is not cached");
	writeRecord("chat_small_ok", makeRecord("chat_small_ok"));
	const all = await collect(500, { newestFirst: true });
	assert.equal(all.filter((record) => record !== null).length, 1, "only the small sibling reads");
	assert.equal(evidenceReadStats().cacheEntries, 1, "only the small sibling caches");
});


test("newest-first ordering preserves sub-millisecond precision with cache on and off", async () => {
	const olderId = "chat_precision_z_old";
	const newerId = "chat_precision_a_new";
	const older = writeRecord(olderId, makeRecord(olderId));
	const newer = writeRecord(newerId, makeRecord(newerId));
	const base = Date.UTC(2026, 1, 1, 0, 0, 0) / 1000;
	fs.utimesSync(older, base, base);
	fs.utimesSync(newer, base + 0.0004, base + 0.0004);
	const expected = [newerId, olderId];

	process.env.LH_CONTEXT_EVIDENCE_CACHE = "0";
	assert.deepEqual((await collect(LIMIT, { newestFirst: true })).map((record) => record?.id), expected);
	assert.deepEqual((await collect(LIMIT, { newestFirst: true })).map((record) => record?.id), expected);

	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	assert.deepEqual((await collect(LIMIT, { newestFirst: true })).map((record) => record?.id), expected);
	assert.deepEqual((await collect(LIMIT, { newestFirst: true })).map((record) => record?.id), expected);
});

test("cold cached reads avoid a second per-file lstat; warm reads revalidate via open/fstat without body reads", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const ids = ["chat_lstat_a", "chat_lstat_b", "chat_lstat_c"];
	for (const id of ids) writeRecord(id, makeRecord(id));

	const coldBefore = evidenceReadStats();
	const cold = await collect(LIMIT, { newestFirst: true });
	const coldUsed = delta(coldBefore, evidenceReadStats());
	assert.equal(cold.filter((record) => record !== null).length, ids.length);
	assert.equal(coldUsed.directoryScans, 1);
	assert.equal(coldUsed.fileStats, 1 + ids.length * 2, "directory lstat + one ordering lstat + one fstat per file");
	assert.equal(coldUsed.fileReads, ids.length);
	assert.equal(coldUsed.jsonParses, ids.length);
	assert.equal(coldUsed.cacheHits, 0);
	assert.equal(coldUsed.cacheMisses, ids.length);

	const warmBefore = evidenceReadStats();
	const warm = await collect(LIMIT, { newestFirst: true });
	const warmUsed = delta(warmBefore, evidenceReadStats());
	assert.deepEqual(warm, cold);
	assert.equal(warmUsed.fileStats, 1 + ids.length * 2, "warm reads revalidate via O_NOFOLLOW open + fstat");
	assert.equal(warmUsed.fileReads, 0, "warm reads do not read bodies");
	assert.equal(warmUsed.jsonParses, 0);
	assert.equal(warmUsed.bytesRead, 0);
	assert.equal(warmUsed.cacheHits, ids.length);
});

test("sequential scan over more than 100 candidates does not thrash the bounded cache", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const ids = Array.from({ length: 120 }, (_, index) => `chat_scan_${String(index).padStart(3, "0")}`);
	for (const id of ids) writeRecord(id, makeRecord(id));

	const firstBefore = evidenceReadStats();
	const first = await collect(LIMIT, { newestFirst: true });
	const firstUsed = delta(firstBefore, evidenceReadStats());
	assert.equal(first.length, ids.length);
	assert.equal(first.every((record) => record !== null), true);
	assert.equal(firstUsed.fileReads, ids.length);
	assert.equal(firstUsed.jsonParses, ids.length);
	assert.equal(firstUsed.cacheMisses, ids.length);
	assert.equal(firstUsed.cacheHits, 0);
	assert.equal(firstUsed.cacheEntries, 64);
	assert.equal(firstUsed.cacheEvictions, 0);

	const secondBefore = evidenceReadStats();
	const second = await collect(LIMIT, { newestFirst: true });
	const secondUsed = delta(secondBefore, evidenceReadStats());
	assert.deepEqual(second, first);
	assert.equal(secondUsed.fileReads, ids.length - 64, "only the uncached remainder is read again");
	assert.equal(secondUsed.jsonParses, ids.length - 64);
	assert.equal(secondUsed.cacheHits, 64);
	assert.equal(secondUsed.cacheMisses, ids.length - 64);
	assert.equal(secondUsed.cacheEvictions, 0, "cold misses do not evict warm entries");
	const stats = evidenceReadStats();
	assert.ok(stats.cacheEntries <= 64);
	assert.ok(stats.cacheBytes > 0 && stats.cacheBytes <= 64 * 1024 * 1024);
});

test("malformed payloads fall back to rejection and never poison the cache", async () => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const id = "chat_malformed_fallback";
	const file = writeRecord(id, makeRecord(id, { title: "Before malformed" }));
	assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "Before malformed");

	await tick();
	writeRecord(id, makeRecord(id, { id: "wrong_record_id" }));
	assert.deepEqual(await collect(LIMIT, { newestFirst: true }), [null]);
	assert.equal(evidenceReadStats().cacheEntries, 0, "id mismatch is rejected and evicts old entry");

	await tick();
	fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0xfd]));
	assert.deepEqual(await collect(LIMIT, { newestFirst: true }), [null]);
	assert.equal(evidenceReadStats().cacheEntries, 0, "invalid UTF-8 is rejected without caching");

	await tick();
	writeRecord(id, makeRecord(id, { title: "Restored after malformed" }));
	assert.equal((await collect(LIMIT, { newestFirst: true }))[0]?.title, "Restored after malformed");
});

test("synthetic cold/warm performance and counters", async (t) => {
	process.env.LH_CONTEXT_EVIDENCE_CACHE = "1";
	const ids = ["chat_perf_a", "chat_perf_b", "chat_perf_c", "chat_perf_d"];
	for (const id of ids) writeRecord(id, largeRecord(id, 350, 120));
	const totalBytes = ids.reduce((sum, id) => sum + fs.statSync(path.join(chatsDir, `${id}.json`)).size, 0);
	assert.ok(totalBytes > 4 * 1024 * 1024, `fixture should be multi-megabyte, got ${totalBytes}`);

	const coldBefore = evidenceReadStats();
	const coldStart = performance.now();
	const cold = await collect(LIMIT, { newestFirst: true });
	const coldMs = performance.now() - coldStart;
	const coldStats = delta(coldBefore, evidenceReadStats());

	const warmBefore = evidenceReadStats();
	const warmStart = performance.now();
	const warm = await collect(LIMIT, { newestFirst: true });
	const warmMs = performance.now() - warmStart;
	const warmStats = delta(warmBefore, evidenceReadStats());

	assert.equal(cold.length, ids.length);
	assert.deepEqual(warm, cold);
	assert.equal(coldStats.fileReads, ids.length);
	assert.equal(coldStats.jsonParses, ids.length);
	assert.equal(warmStats.fileReads, 0);
	assert.equal(warmStats.jsonParses, 0);
	assert.equal(warmStats.bytesRead, 0);
	assert.equal(warmStats.cacheHits, ids.length);
	assert.ok(warmMs < coldMs, `warm ${warmMs.toFixed(1)}ms should beat cold ${coldMs.toFixed(1)}ms`);
	t.diagnostic(
		`fixture=${totalBytes}B cold=${coldMs.toFixed(1)}ms reads=${coldStats.fileReads} parses=${coldStats.jsonParses} bytes=${coldStats.bytesRead} ` +
		`warm=${warmMs.toFixed(1)}ms hits=${warmStats.cacheHits} reads=${warmStats.fileReads} parses=${warmStats.jsonParses}`,
	);
});
