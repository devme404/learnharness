/**
 * Summary read performance and cache safety for the unprojected list path.
 *
 * Runs entirely on synthetic chats under an isolated LH_DATA_DIR set before
 * any config-loading import. Verifies that repeated authoritative list reads
 * reuse a bounded summary-only cache while changed/atomic/deleted/corrupt
 * records stay honest, getChat semantics stay untouched, and projected list
 * reads bypass the cache for live state.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, test } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chat-summary-perf-"));
process.env.LH_DATA_DIR = TMP;

const { chatStore } = await import("../src/store/chats.ts");
const { PATHS } = await import("../config.ts");
const { PRACTICE_PROBLEM_TOOL } = await import("../src/core/native-messages.ts");

const chatsDir = path.join(TMP, "chats");

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

beforeEach(() => {
	fs.rmSync(chatsDir, { recursive: true, force: true });
	fs.mkdirSync(chatsDir, { recursive: true });
	chatStore.listChats(); // prune cached ids for the cleared directory
});

function tick(ms = 15): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function countParses<T>(fn: () => T): { value: T; parses: number } {
	const original = JSON.parse;
	let parses = 0;
	JSON.parse = ((...args: unknown[]) => {
		parses++;
		return (original as (...args: unknown[]) => unknown)(...args);
	}) as typeof JSON.parse;
	try {
		return { value: fn(), parses };
	} finally {
		JSON.parse = original;
	}
}

function makeRecord(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const updatedAt = typeof overrides.updatedAt === "string" ? overrides.updatedAt : "2026-01-02T03:04:05.000Z";
	return {
		id,
		title: `Synthetic ${id}`,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt,
		messages: [{ id: `${id}_m1`, role: "user", content: "Synthetic question", timestamp: 1 }],
		kind: "teach",
		version: 3,
		...overrides,
	};
}

function writeRecord(id: string, record: Record<string, unknown>): string {
	const file = path.join(chatsDir, `${id}.json`);
	fs.writeFileSync(file, JSON.stringify(record, null, "\t"));
	return file;
}

function largeRecord(id: string, messageCount = 400): Record<string, unknown> {
	const filler = "Representative long learner transcript material with formulas and reasoning. ".repeat(4);
	const messages = Array.from({ length: messageCount }, (_, index) => ({
		id: `${id}_m_${index}`,
		role: index % 2 === 0 ? "user" : "assistant",
		content: index % 2 === 0 ? `${filler} question ${index}` : [{ type: "text", text: `${filler} answer ${index}` }],
		timestamp: index + 1,
	}));
	return makeRecord(id, {
		title: `Large session ${id}`,
		messages,
		settings: { model: { provider: "synthetic", id: "summary-model" }, thinkingLevel: "high" },
		learningContext: { courseId: "course_synthetic", chapterId: "chapter_1", targetNodeIds: ["n1", "n2"] },
		activityRef: "activity_ref_synthetic",
		turns: [{ id: "turn_1", messageId: `${id}_m_1`, at: "2026-01-01T00:00:00.000Z", model: "synthetic:summary-model", steps: [] }],
		extractions: [],
		sideChats: [{
			id: "side_1",
			anchor: { messageId: `${id}_m_0`, partId: `${id}_m_0-t0`, blockIndex: 0, blockText: "anchor" },
			open: false,
			createdAt: "2026-01-01T00:00:00.000Z",
			messages: [{ id: "side_m1", role: "user", text: "PRIVATE_SIDE_THREAD_CONTENT", at: "2026-01-01T00:00:00.000Z" }],
		}],
		antigravityResume: { sessionId: "PRIVATE_NATIVE_SESSION_ID", messageCount: 1, fingerprint: "a".repeat(64) },
	});
}

function practiceProblemMessages(prefix = "p"): unknown[] {
	return [
		{
			id: `${prefix}_a`,
			role: "assistant",
			content: [{ type: "toolCall", id: `${prefix}_call`, name: PRACTICE_PROBLEM_TOOL, arguments: { statement: "Prove it", mode: "recall", modelSolution: "Proof" } }],
			api: "faux",
			provider: "test",
			model: "test-model",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 1,
		},
		{
			id: `${prefix}_r`,
			role: "toolResult",
			toolCallId: `${prefix}_call`,
			toolName: PRACTICE_PROBLEM_TOOL,
			content: [{ type: "text", text: "Posed" }],
			details: null,
			isError: false,
			timestamp: 2,
		},
	];
}

test("repeated unprojected list reads reuse summary-only cache instead of re-parsing large chats", () => {
	const ids = ["chat_perf_a", "chat_perf_b", "chat_perf_c"];
	for (const id of ids) writeRecord(id, largeRecord(id));

	const first = countParses(() => chatStore.listChats());
	assert.equal(first.parses, ids.length, "the first list parses each chat record once");
	assert.deepEqual(first.value.map((c) => c.id).sort(), [...ids].sort());

	const serialized = JSON.stringify(first.value);
	assert.equal(serialized.includes("PRIVATE_SIDE_THREAD_CONTENT"), false, "cached summary never carries side threads");
	assert.equal(serialized.includes("PRIVATE_NATIVE_SESSION_ID"), false, "cached summary never carries native resume keys");
	for (const summary of first.value) {
		const raw = summary as unknown as Record<string, unknown>;
		assert.equal("messages" in raw, false, "summary has no raw transcript");
		assert.equal("tree" in raw, false);
		assert.equal("turns" in raw, false);
		assert.equal("extractions" in raw, false);
		assert.equal("imageSnapshots" in raw, false);
		assert.equal("sideChats" in raw, false);
		assert.equal("antigravityResume" in raw, false);
		assert.equal(raw.messageCount, 400);
	}

	const second = countParses(() => chatStore.listChats());
	assert.equal(second.parses, 0, "an unchanged second list parses zero files");
	assert.deepEqual(second.value, first.value, "cached summaries match a fresh read exactly");
});

test("mutating returned summaries cannot poison later list reads, while fresh writes invalidate once", async () => {
	const id = "chat_fresh_mutation";
	writeRecord(id, largeRecord(id, 8));
	const first = chatStore.listChats().find((chat) => chat.id === id)!;
	assert.equal(first.title, `Large session ${id}`);

	// Callers historically receive fresh parsed objects; nested mutation must
	// not leak into the cache or later readers.
	first.title = "MUTATED_BY_CALLER";
	first.messageCount = 999999;
	(first.settings as { model?: { id?: string } }).model!.id = "MUTATED_MODEL";
	(first.learningContext as { targetNodeIds?: string[] }).targetNodeIds!.push("MUTATED_NODE");
	(first as unknown as { pendingQuestion?: boolean }).pendingQuestion = true;

	const cached = countParses(() => chatStore.listChats());
	assert.equal(cached.parses, 0);
	const second = cached.value.find((chat) => chat.id === id)!;
	assert.equal(second.title, `Large session ${id}`);
	assert.equal(second.messageCount, 8);
	assert.equal(second.settings?.model?.id, "summary-model");
	assert.deepEqual(second.learningContext?.targetNodeIds, ["n1", "n2"]);
	assert.equal(second.pendingQuestion, false);

	await tick();
	const renamed = chatStore.renameChat(id, "Freshly renamed session");
	assert.equal(renamed.title, "Freshly renamed session");
	const refreshed = countParses(() => chatStore.listChats());
	assert.equal(refreshed.parses, 1, "a store write reparses only its changed file");
	assert.equal(refreshed.value.find((chat) => chat.id === id)?.title, "Freshly renamed session");
});

test("atomic replacements and same-size same-mtime in-place edits invalidate by high-resolution identity", async () => {
	const id = "chat_atomic_edit";
	const base = makeRecord(id, { title: "Original session" });
	const file = writeRecord(id, base);
	const fixedTime = new Date("2026-01-01T00:00:00.000Z");
	fs.utimesSync(file, fixedTime, fixedTime);
	const originalStat = fs.statSync(file);
	assert.equal(chatStore.listChats()[0]?.title, "Original session");

	await tick();
	const replaced = { ...base, title: "Replaced session" };
	const temp = `${file}.tmp-atomic`;
	fs.writeFileSync(temp, JSON.stringify(replaced, null, "\t"));
	fs.utimesSync(temp, fixedTime, fixedTime);
	fs.renameSync(temp, file);
	const afterReplace = fs.statSync(file);
	assert.equal(afterReplace.size, originalStat.size, "synthetic replacement keeps byte size");
	assert.equal(afterReplace.mtimeMs, originalStat.mtimeMs, "synthetic replacement keeps mtime");

	const atomic = countParses(() => chatStore.listChats());
	assert.equal(atomic.parses, 1, "new inode/identity forces a reparse despite equal size/mtime");
	assert.equal(atomic.value[0]?.title, "Replaced session");

	await tick();
	const inPlace = { ...base, title: "In-place session" };
	const inPlaceBytes = JSON.stringify(inPlace, null, "\t");
	assert.equal(Buffer.byteLength(inPlaceBytes), afterReplace.size, "in-place edit keeps byte size");
	fs.writeFileSync(file, inPlaceBytes);
	fs.utimesSync(file, fixedTime, fixedTime);
	assert.equal(fs.statSync(file).size, originalStat.size);
	assert.equal(fs.statSync(file).mtimeMs, originalStat.mtimeMs);

	const rewritten = countParses(() => chatStore.listChats());
	assert.equal(rewritten.parses, 1, "same-size/mtime in-place write is caught by ctime/version");
	assert.equal(rewritten.value[0]?.title, "In-place session");
});

test("malformed siblings, future versions, and corruption never reuse stale cached summaries", (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const healthy = "chat_healthy_sibling";
	const damaged = "chat_damaged_sibling";
	writeRecord(healthy, makeRecord(healthy, { title: "Healthy sibling" }));
	const validDamaged = makeRecord(damaged, { title: "Damaged before corruption" });
	writeRecord(damaged, validDamaged);
	assert.deepEqual(chatStore.listChats().map((chat) => chat.id).sort(), [damaged, healthy].sort());

	const expectOnlyHealthy = (expectedLog?: RegExp) => {
		const listed = countParses(() => chatStore.listChats());
		assert.deepEqual(listed.value.map((chat) => chat.id), [healthy], "only the healthy sibling lists");
		assert.equal(listed.parses, 1, "healthy summary stays cached; only the damaged file is re-read");
		if (expectedLog) {
			const last = logged.mock.calls.at(-1);
			assert.ok(last, "expected an error log for the rejected sibling");
			assert.match(String(last.arguments[0]), expectedLog);
		}
	};

	fs.writeFileSync(path.join(chatsDir, `${damaged}.json`), "{ not valid json");
	expectOnlyHealthy();

	writeRecord(damaged, { ...validDamaged, version: 99 });
	expectOnlyHealthy(/schema version 99/);

	writeRecord(damaged, { ...validDamaged, sideChats: [{ id: "bad" }] });
	expectOnlyHealthy(/malformed sideChats/);

	writeRecord(damaged, { ...validDamaged, updatedAt: 17 });
	expectOnlyHealthy(/expected updatedAt to be a string/);

	writeRecord(damaged, { ...validDamaged, title: "Recovered sibling" });
	const recovered = countParses(() => chatStore.listChats());
	assert.equal(recovered.parses, 1);
	assert.equal(recovered.value.find((chat) => chat.id === damaged)?.title, "Recovered sibling");
});

test("deleted chats disappear and recreated ids read fresh instead of stale cached summaries", () => {
	const keep = "chat_keep_deleted";
	const remove = "chat_remove_deleted";
	writeRecord(keep, makeRecord(keep, { title: "Keep me" }));
	writeRecord(remove, makeRecord(remove, { title: "Delete me" }));
	assert.equal(chatStore.listChats().length, 2);

	const removed = countParses(() => chatStore.deleteChat(remove));
	assert.equal(removed.parses, 0);
	assert.equal(removed.value, true);
	const afterDelete = countParses(() => chatStore.listChats());
	assert.equal(afterDelete.parses, 0, "remaining cached chat needs no reparse");
	assert.deepEqual(afterDelete.value.map((chat) => chat.id), [keep]);

	// Recreate the same id: the old summary must never resurface.
	writeRecord(remove, makeRecord(remove, { title: "Recreated fresh" }));
	const recreated = countParses(() => chatStore.listChats());
	assert.equal(recreated.parses, 1, "the recreated file is parsed as new");
	assert.equal(recreated.value.find((chat) => chat.id === remove)?.title, "Recreated fresh");

	// External deletion is pruned as well.
	fs.unlinkSync(path.join(chatsDir, `${keep}.json`));
	const externalDelete = countParses(() => chatStore.listChats());
	assert.equal(externalDelete.parses, 0);
	assert.deepEqual(externalDelete.value.map((chat) => chat.id), [remove]);
});

test("projected list path shares validated summaries and still reflects live projection state", () => {
	const id = "chat_projected_live";
	writeRecord(id, makeRecord(id, {
		title: "Practice with question",
		kind: "practice",
		messages: practiceProblemMessages("live"),
	}));

	const stored = countParses(() => chatStore.listChats());
	assert.equal(stored.parses, 1);
	assert.equal(stored.value[0]?.pendingProblem, true, "authoritative summary derives posed problem");
	const storedPending = stored.value[0]?.pendingProblem;

	let project = true;
	const projected = () => chatStore.listChats((record) => (
		project ? record.messages : record.messages.filter((message) => message.role !== "assistant")
	));

	const identityProjected = countParses(projected);
	assert.equal(identityProjected.parses, 0, "summary-only projection uses the unchanged cached record");
	assert.equal(identityProjected.value[0]?.pendingProblem, true, "unchanged cached status matches the raw messages");

	// Filtering the transcript needs its content: one fresh read, then the
	// unchanged summary cache serves later projections without another parse.
	project = false;
	const filtered = countParses(projected);
	assert.equal(filtered.parses, 1, "content-inspecting projection falls back to a fresh read");
	assert.equal(filtered.value[0]?.pendingProblem, false);

	project = true;
	const secondProjected = countParses(projected);
	assert.equal(secondProjected.parses, 0, "identity projection reuses the unchanged cached summary");
	assert.equal(secondProjected.value[0]?.pendingProblem, true, "live projection change is visible immediately");

	const cachedStored = countParses(() => chatStore.listChats());
	assert.equal(cachedStored.parses, 0, "projected reads populate and reuse the same validated summary cache");
	assert.equal(cachedStored.value[0]?.pendingProblem, storedPending);
});

test("getChat keeps full-record semantics, fresh reads, and private resume metadata", () => {
	const id = "chat_get_semantics";
	const record = makeRecord(id, {
		title: "GetChat original",
		messages: [{ id: "m1", role: "user", content: "Full transcript survives", timestamp: 1 }],
		antigravityResume: { sessionId: "private-session", messageCount: 1, fingerprint: "b".repeat(64) },
	});
	const file = writeRecord(id, record);

	const cachedList = countParses(() => chatStore.listChats());
	assert.equal(cachedList.parses, 1);
	assert.equal((cachedList.value[0] as unknown as Record<string, unknown>).antigravityResume, undefined);

	const firstGet = countParses(() => chatStore.getChat(id));
	assert.equal(firstGet.parses, 1, "getChat always reads from disk");
	assert.equal(firstGet.value?.messages.length, 1);
	assert.deepEqual(firstGet.value?.antigravityResume, record.antigravityResume);

	const updated = { ...record, title: "GetChat updated" };
	fs.writeFileSync(file, JSON.stringify(updated, null, "\t"));
	const secondGet = countParses(() => chatStore.getChat(id));
	assert.equal(secondGet.parses, 1);
	assert.equal(secondGet.value?.title, "GetChat updated");

	const refreshedList = countParses(() => chatStore.listChats());
	assert.equal(refreshedList.parses, 1);
	assert.equal(refreshedList.value[0]?.title, "GetChat updated");
});
