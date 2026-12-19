/**
 * Practice timing: dedicated server-side timer store + validated API.
 * Timing never rewrites the original chat record, stays idempotent per exact
 * native practice problem, and never infers wall time without a start/report.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PATHS } from "../config.ts";
import { chatStore } from "../src/store/chats.ts";
import { PRACTICE_PROBLEM_TOOL, type LhMessage } from "../src/core/native-messages.ts";
import { readPracticeTiming } from "../src/server/practice-timing.ts";
import * as timingRoute from "../app/api/chats/[id]/practice-timing/route.ts";

function nativeProblem(callId: string): LhMessage[] {
	return [
		{
			id: `msg_a_${callId}`,
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: PRACTICE_PROBLEM_TOOL,
					arguments: { statement: "Show that 2 is even.", mode: "recall", modelSolution: "It equals 1 + 1." },
				},
			],
			timestamp: 1,
			api: "faux",
			provider: "test",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
		} as LhMessage,
		{
			id: `msg_r_${callId}`,
			role: "toolResult",
			toolCallId: callId,
			toolName: PRACTICE_PROBLEM_TOOL,
			content: [{ type: "text", text: "Problem posed." }],
			details: null,
			isError: false,
			timestamp: 2,
		} as LhMessage,
	];
}

function practiceChat(title: string, calls: string[] = ["call_p1"]) {
	const chat = chatStore.createChat(title, "practice");
	chatStore.saveMessages(chat.id, calls.flatMap(nativeProblem));
	return chat;
}

function chatFile(chatId: string): string {
	return path.join(PATHS.chats, `${chatId}.json`);
}

function timerFile(chatId: string): string {
	return path.join(PATHS.data, "practice-timing", `${chatId}.json`);
}

function post(chatId: string, body: unknown): Promise<Response> {
	return timingRoute.POST(
		new Request(`http://localhost/api/chats/${chatId}/practice-timing`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id: chatId }) },
	);
}

function get(chatId: string): Promise<Response> {
	return timingRoute.GET(
		new Request(`http://localhost/api/chats/${chatId}/practice-timing`),
		{ params: Promise.resolve({ id: chatId }) },
	);
}

describe("practice timing store and API", () => {
	it("never infers wall time before a start/report and validates against the saved chat", async () => {
		const chat = practiceChat("Timing: never started");
		const before = fs.readFileSync(chatFile(chat.id), "utf8");
		assert.deepEqual(readPracticeTiming(chat.id), []);
		assert.equal(fs.existsSync(timerFile(chat.id)), false, "no timer record is created before a start");

		const getRes = await get(chat.id);
		assert.equal(getRes.status, 200);
		assert.deepEqual(await getRes.json(), { timings: [] });

		assert.equal((await post(chat.id, { problemCallId: "unknown", activeMs: 100 })).status, 400);
		assert.equal((await post(chat.id, { problemCallId: "call_p1", activeMs: -1 })).status, 400);
		assert.equal((await post(chat.id, { problemCallId: "call_p1", activeMs: 1.5 })).status, 400);
		assert.equal((await post(chat.id, { problemCallId: "call_p1", activeMs: 100, submitted: "yes" })).status, 400);
		assert.equal((await post("chat_missing_timing", { problemCallId: "call_p1", activeMs: 1 })).status, 404);
		assert.equal(
			(
				await timingRoute.GET(
					new Request("http://localhost/api/chats/chat_missing_timing/practice-timing"),
					{ params: Promise.resolve({ id: "chat_missing_timing" }) },
				)
			).status,
			404,
		);
		assert.deepEqual(readPracticeTiming(chat.id), []);
		assert.equal(fs.readFileSync(chatFile(chat.id), "utf8"), before, "chat record is untouched");
	});

	it("persists cumulative active ms idempotently, records submitted stickily, and handles multiple submissions", async () => {
		const chat = practiceChat("Timing: cumulative", ["call_p1", "call_p2"]);
		const before = fs.readFileSync(chatFile(chat.id), "utf8");

		const first = await post(chat.id, { problemCallId: "call_p1", activeMs: 1500, submitted: false });
		assert.equal(first.status, 200);
		assert.deepEqual(await first.json(), {
			ok: true,
			timing: { problemCallId: "call_p1", activeMs: 1500, submitted: false },
			timings: [{ problemCallId: "call_p1", activeMs: 1500, submitted: false }],
		});
		assert.ok(fs.existsSync(timerFile(chat.id)), "dedicated timer store file exists");
		const inodeBefore = fs.statSync(timerFile(chat.id)).ino;

		// Exact retry is a no-op (and does not rewrite the timer file).
		const duplicate = await post(chat.id, { problemCallId: "call_p1", activeMs: 1500, submitted: false });
		assert.equal(duplicate.status, 200);
		assert.equal(fs.statSync(timerFile(chat.id)).ino, inodeBefore, "idempotent duplicate does not rewrite");

		// Stale lower reports never reduce measured time.
		assert.equal((await post(chat.id, { problemCallId: "call_p1", activeMs: 500, submitted: false })).status, 200);
		assert.equal((await post(chat.id, { problemCallId: "call_p1", activeMs: 4200, submitted: true })).status, 200);
		// A later update/submission cannot clear submitted or lose the maximum.
		assert.equal((await post(chat.id, { problemCallId: "call_p1", activeMs: 3000, submitted: false })).status, 200);
		assert.deepEqual(readPracticeTiming(chat.id), [
			{ problemCallId: "call_p1", activeMs: 4200, submitted: true },
		]);

		// Second problem stays independent; body accepts the {input} convention too.
		assert.equal(
			(await post(chat.id, { input: { problemCallId: "call_p2", activeMs: 700, submitted: false } })).status,
			200,
		);
		assert.deepEqual(readPracticeTiming(chat.id), [
			{ problemCallId: "call_p1", activeMs: 4200, submitted: true },
			{ problemCallId: "call_p2", activeMs: 700, submitted: false },
		]);
		assert.equal(fs.readFileSync(chatFile(chat.id), "utf8"), before, "chat record is untouched by timing");
	});

	it("rejects plugin problems even if they reuse the native tool name", async () => {
		const chat = chatStore.createChat("Timing: plugin rejected", "practice");
		chatStore.saveMessages(chat.id, [
			{
				id: "msg_plugin_assistant",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_plugin",
						name: "coding_problem",
						arguments: { statement: "Write code.", mode: "composition", modelSolution: "..." },
					},
				],
				timestamp: 1,
			} as unknown as LhMessage,
			{
				id: "msg_plugin_result",
				role: "toolResult",
				toolCallId: "call_plugin",
				toolName: "coding_problem",
				content: [{ type: "text", text: "Posed." }],
				details: { pluginProblem: { problemId: "p" } },
				isError: false,
				timestamp: 2,
			} as unknown as LhMessage,
		]);
		assert.equal((await post(chat.id, { problemCallId: "call_plugin", activeMs: 100 })).status, 400);
		assert.deepEqual(readPracticeTiming(chat.id), []);

		const spoofed = chatStore.createChat("Timing: plugin spoof", "practice");
		chatStore.saveMessages(spoofed.id, [
			...nativeProblem("call_spoof"),
			{
				id: "msg_spoof_result",
				role: "toolResult",
				toolCallId: "call_spoof",
				toolName: "problem",
				content: [{ type: "text", text: "Posed." }],
				details: { pluginProblem: { problemId: "p" } },
				isError: false,
				timestamp: 3,
			} as LhMessage,
		]);
		assert.equal((await post(spoofed.id, { problemCallId: "call_spoof", activeMs: 100 })).status, 400);
		assert.deepEqual(readPracticeTiming(spoofed.id), []);
	});
});
