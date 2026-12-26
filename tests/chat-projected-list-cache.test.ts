/**
 * Projected listChats cache: the native-pose projection used by /api/chats,
 * learning-summary and plugin sessions must avoid unchanged full reads while
 * preserving live pose failure projection and file/directory invalidation.
 * Runs entirely on synthetic chats under an isolated LH_DATA_DIR.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chat-projected-list-"));
process.env.LH_DATA_DIR = TMP;

const { chatStore, chatListCacheStats, listChatCostInputs } = await import("../src/store/chats.ts");
const { listChats: serverListChats } = await import("../src/server/chats.ts");
const { projectNativePoseMessages } = await import("../src/server/antigravity-pose.ts");
const { clearTurnFailure, rememberTurnFailure } = await import("../src/server/turn-runs.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { danglingQuestionOf } = await import("../src/core/native-messages.ts");
const { PATHS } = await import("../config.ts");

const chatsDir = path.join(TMP, "chats");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

beforeEach(() => {
	fs.rmSync(chatsDir, { recursive: true, force: true });
	fs.mkdirSync(chatsDir, { recursive: true });
	chatStore.listChats(); // prune cached ids for the cleared directory
	chatStore.listChats((record) => projectNativePoseMessages(record));
});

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

function countRecordParses<T>(fn: () => T): { value: T; parses: number } {
	const original = JSON.parse;
	let parses = 0;
	JSON.parse = ((...args: unknown[]) => {
		const text = String(args[0] ?? "");
		if (text.includes('"messages"') && text.includes('"createdAt"')) parses++;
		return (original as (...args: unknown[]) => unknown)(...args);
	}) as typeof JSON.parse;
	try {
		return { value: fn(), parses };
	} finally {
		JSON.parse = original;
	}
}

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

function largeRecord(id: string, messageCount: number): Record<string, unknown> {
	const filler = "Synthetic long learner transcript material with formulas and reasoning. ".repeat(4);
	const messages = Array.from({ length: messageCount }, (_, index) => ({
		id: `${id}_m_${index}`,
		role: index % 2 === 0 ? "user" : "assistant",
		content: index % 2 === 0
			? `${filler} question ${index}`
			: [{ type: "text", text: `${filler} answer ${index}` }],
		timestamp: index + 1,
	}));
	return makeRecord(id, { title: `Large session ${id}`, messages });
}

test("warm projected list over many synthetic chats avoids unchanged full reads", () => {
	const ids = Array.from({ length: 48 }, (_, index) => `chat_many_${String(index).padStart(2, "0")}`);
	for (const id of ids) writeRecord(id, largeRecord(id, 120));

	const cold = countParses(() => serverListChats());
	assert.equal(cold.parses, ids.length, "the cold projected list parses every chat once");
	assert.deepEqual(cold.value.map((chat) => chat.id).sort(), [...ids].sort());

	const warmServer = countParses(() => serverListChats());
	assert.equal(warmServer.parses, 0, "the warm server projected list reads no unchanged transcript");
	assert.deepEqual(warmServer.value, cold.value);

	const warmProjected = countParses(() => chatStore.listChats((record) => projectNativePoseMessages(record)));
	assert.equal(warmProjected.parses, 0, "the store projected path shares the validated summary cache");
	assert.deepEqual(warmProjected.value, cold.value);

	const warmRaw = countParses(() => chatStore.listChats());
	assert.equal(warmRaw.parses, 0, "authoritative list reads reuse the same cache");
	assert.deepEqual(warmRaw.value, cold.value);
	assert.ok(chatListCacheStats().summaryEntries <= chatListCacheStats().summaryMaxEntries);
});

test("projected list preserves live native pose failure and busy-state parity", () => {
	const chat = chatStore.createChat("Native pose cache fixture");
	const pose = {
		...fauxAssistantMessage([
			fauxToolCall("ask_user_question", { question: "What next?" }, { id: "pose-call" }),
		], { stopReason: "toolUse" }),
		id: "pose-message",
		provider: "antigravity",
		model: "fixture-model",
	} as LhMessage;
	chatStore.saveMessages(chat.id, [pose]);
	assert.ok(danglingQuestionOf([pose]), "fixture is an answerable native pose");

	const cold = countRecordParses(() => serverListChats());
	assert.equal(cold.parses, 1);
	assert.equal(cold.value.find((entry) => entry.id === chat.id)?.pendingQuestion, true);
	const warm = countRecordParses(() => serverListChats());
	assert.equal(warm.parses, 0);
	assert.equal(warm.value.find((entry) => entry.id === chat.id)?.pendingQuestion, true);

	// A live settlement failure blocks the dangling pose in the projected view.
	rememberTurnFailure(chat.id, "native continuation is not synchronized", [
		{ messageId: "pose-message", errorMessage: "native continuation is not synchronized", pose: true },
	]);
	const failed = countRecordParses(() => serverListChats());
	assert.equal(failed.parses, 1, "live failure projection falls back to the full transcript");
	assert.equal(failed.value.find((entry) => entry.id === chat.id)?.pendingQuestion, false);

	// While busy, projection returns raw history (no live error terminal), and
	// the cached summary can answer without opening the transcript.
	assert.equal(beginTurn(chat.id), true);
	try {
		rememberTurnFailure(chat.id, "native continuation is not synchronized", [
			{ messageId: "pose-message", errorMessage: "native continuation is not synchronized", pose: true },
		]);
		const busy = countRecordParses(() => serverListChats());
		assert.equal(busy.parses, 0);
		assert.equal(busy.value.find((entry) => entry.id === chat.id)?.pendingQuestion, true);
	} finally {
		endTurn(chat.id);
	}
	const settledFailure = countRecordParses(() => serverListChats());
	assert.equal(settledFailure.parses, 1);
	assert.equal(settledFailure.value.find((entry) => entry.id === chat.id)?.pendingQuestion, false);

	clearTurnFailure(chat.id);
	const recovered = countRecordParses(() => serverListChats());
	assert.equal(recovered.parses, 0);
	assert.equal(recovered.value.find((entry) => entry.id === chat.id)?.pendingQuestion, true);
});

test("projected cache invalidates on rename, same-size edit, corruption, delete and data-dir switch", async (t) => {
	const keep = "chat_proj_keep";
	const edit = "chat_proj_edit";
	const damaged = "chat_proj_damaged";
	writeRecord(keep, makeRecord(keep, { title: "Keep original" }));
	const editRecord = makeRecord(edit, { title: "Edit original" });
	const editFile = writeRecord(edit, editRecord);
	writeRecord(damaged, makeRecord(damaged, { title: "Damaged original" }));
	assert.equal(serverListChats().length, 3);
	assert.equal(countParses(() => serverListChats()).parses, 0);

	chatStore.renameChat(keep, "Keep renamed");
	const renamed = countParses(() => serverListChats());
	assert.equal(renamed.parses, 1, "rename invalidates only its changed file");
	assert.equal(renamed.value.find((entry) => entry.id === keep)?.title, "Keep renamed");

	const fixedTime = new Date("2026-01-01T00:00:00.000Z");
	fs.utimesSync(editFile, fixedTime, fixedTime);
	const sizeBefore = fs.statSync(editFile).size;
	assert.equal(serverListChats().find((entry) => entry.id === edit)?.title, "Edit original");
	const edited = makeRecord(edit, { title: "Edit modified" });
	const editedBytes = JSON.stringify(edited, null, "\t");
	assert.equal(Buffer.byteLength(editedBytes), sizeBefore, "same-size in-place rewrite");
	fs.writeFileSync(editFile, editedBytes);
	fs.utimesSync(editFile, fixedTime, fixedTime);
	const rewritten = countParses(() => serverListChats());
	assert.equal(rewritten.parses, 1);
	assert.equal(rewritten.value.find((entry) => entry.id === edit)?.title, "Edit modified");

	t.mock.method(console, "error", () => {});
	fs.writeFileSync(path.join(chatsDir, `${damaged}.json`), "{ not valid json");
	const corrupt = countParses(() => serverListChats());
	assert.equal(corrupt.parses, 1, "corrupt sibling is re-read and never served from cache");
	assert.deepEqual(corrupt.value.map((entry) => entry.id).sort(), [edit, keep].sort());
	assert.equal(serverListChats().some((entry) => entry.id === damaged), false);
	fs.unlinkSync(path.join(chatsDir, `${damaged}.json`));

	assert.equal(chatStore.deleteChat(edit), true);
	const deleted = countParses(() => serverListChats());
	assert.equal(deleted.parses, 0);
	assert.equal(deleted.value.some((entry) => entry.id === edit), false);
	writeRecord(edit, makeRecord(edit, { title: "Edit recreated" }));
	const recreated = countParses(() => serverListChats());
	assert.equal(recreated.parses, 1);
	assert.equal(recreated.value.find((entry) => entry.id === edit)?.title, "Edit recreated");

	const secondDir = path.join(TMP, "chats-other-dir");
	fs.mkdirSync(secondDir, { recursive: true });
	const switchId = "chat_proj_dir_switch";
	writeRecord(switchId, makeRecord(switchId, { title: "From directory one" }));
	assert.equal(serverListChats().find((entry) => entry.id === switchId)?.title, "From directory one");
	writeRecord(switchId, makeRecord(switchId, { title: "From directory two" }), secondDir);
	const mutablePaths = PATHS as unknown as { chats: string };
	const originalPath = mutablePaths.chats;
	try {
		mutablePaths.chats = secondDir;
		const switched = countParses(() => serverListChats());
		assert.equal(switched.parses, 1);
		assert.equal(switched.value.find((entry) => entry.id === switchId)?.title, "From directory two");
	} finally {
		mutablePaths.chats = originalPath;
	}
	const switchedBack = countParses(() => serverListChats());
	assert.equal(switchedBack.parses, 3, "switching directories discards the other directory's cached ids");
	assert.equal(switchedBack.value.find((entry) => entry.id === switchId)?.title, "From directory one");
});

test("summary and cost caches stay bounded under many chats", () => {
	const ids = Array.from({ length: 530 }, (_, index) => `chat_bound_${String(index).padStart(3, "0")}`);
	for (const id of ids) writeRecord(id, makeRecord(id));

	const coldList = countParses(() => chatStore.listChats((record) => record.messages));
	assert.equal(coldList.parses, ids.length);
	const statsAfterList = chatListCacheStats();
	assert.equal(statsAfterList.summaryEntries, statsAfterList.summaryMaxEntries);
	const warmList = countParses(() => chatStore.listChats((record) => record.messages));
	assert.equal(warmList.parses, ids.length - statsAfterList.summaryMaxEntries, "overflow stays bounded without thrashing warm entries");

	const coldCost = countParses(() => listChatCostInputs());
	assert.equal(coldCost.parses, ids.length);
	const statsAfterCost = chatListCacheStats();
	assert.equal(statsAfterCost.costEntries, statsAfterCost.costMaxEntries);
	assert.ok(statsAfterCost.costBytes <= statsAfterCost.costMaxBytes);
	const warmCost = countParses(() => listChatCostInputs());
	assert.equal(warmCost.parses, ids.length - statsAfterCost.costMaxEntries);
	assert.equal(warmCost.value.length, ids.length);
});
