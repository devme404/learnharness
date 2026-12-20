/** Phase 9 final request admission: hard capacity covers the real prepared
 * request (effective prompt/overrides, plugin/dynamic text, tool schemas and
 * scope), without double-counting prompt/tools already inside usage anchors.
 * Synthetic-only; no network, no real records. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { Type } from "typebox";
import {
	createAssistantMessageEventStream,
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
} from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-final-capacity-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENAI_API_KEY = "fixture-presence-only";

const { chatStore } = await import("../src/store/chats.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { piModels } = await import("../src/agent/models.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { AgentBuildOptions } from "../src/agent/teacher-agent.ts";

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

let modelSeq = 0;
function installModel(contextWindow: number, maxTokens: number) {
	const providerId = "openai";
	const modelId = `final-capacity-${++modelSeq}`;
	const faux = createFauxCore({});
	const entry = { ...faux.getModel(), provider: providerId, id: modelId, contextWindow, maxTokens };
	const provider = createProvider({
		id: providerId,
		models: [entry],
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
		api: {
			stream: (m, c, o) => faux.streamSimple(m, c, o),
			streamSimple: (m, c, o) => faux.streamSimple(m, c, o),
		},
	});
	piModels().setProvider(provider);
	writeSettings({
		version: 1,
		graph: { enabled: false },
		compaction: { thresholdTokens: 150_000 },
		models: { strong: { model: { provider: providerId, id: modelId } } },
	});
	const chat = chatStore.createChat("final capacity fixture");
	chatStore.saveSettings(chat.id, { model: { provider: providerId, id: modelId } });
	return {
		chatId: chat.id,
		model: entry,
		cleanup: () => piModels().deleteProvider(providerId),
	};
}

function countingEngine(opts: AgentBuildOptions, onCall: () => void): PiEngine {
	const model = opts.engine!.model;
	return {
		...opts.engine!,
		streamFn: () => {
			onCall();
			const stream = createAssistantMessageEventStream();
			const message = { ...fauxAssistantMessage("Synthetic reply."), provider: model.provider, api: model.api, model: model.id };
			queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
			return stream;
		},
	};
}

async function send(chatId: string, factory: Parameters<typeof handleChatRequest>[1]) {
	const response = await handleChatRequest(
		new Request("http://offline.test/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId, input: { type: "text", text: "Next synthetic turn" } }),
		}),
		factory,
	);
	if (response.ok) {
		const turn = runningTurn(chatId);
		if (turn) await new Response(turn.subscribe()).text();
	}
	return response;
}

describe("Phase 9 final request capacity", () => {
	it("refuses a synthetic oversized actual tool schema before send with a sanitized reason", async () => {
		const env = process.env as Record<string, string | undefined>;
		const previous = env.LH_CONTEXT_CAPACITY;
		const fixture = installModel(40_000, 2_000);
		try {
			env.LH_CONTEXT_CAPACITY = "1";
			const original = [newUserMessage("Keep this saved history intact")] as LhMessage[];
			chatStore.saveMessages(fixture.chatId, original);
			const secret = "SECRET_TOOL_SCHEMA_PAYLOAD";
			let calls = 0;
			const response = await send(fixture.chatId, (opts) => createTeacherAgent(undefined, {
				...opts,
				engine: countingEngine(opts, () => { calls++; }),
				tools: {
					oversized: {
						name: "oversized_tool",
						label: "Oversized synthetic tool",
						description: `${secret} ${"x".repeat(200_000)}`,
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					},
				},
			}));
			assert.equal(response.status, 200);
			assert.equal(calls, 0, "oversized tool request is refused before any provider call");
			const saved = chatStore.getChat(fixture.chatId)!;
			assert.deepEqual(saved.messages.slice(0, original.length), original, "saved history stays intact");
			const last = saved.messages.at(-1)!;
			assert.equal(last.role, "assistant");
			if (last.role === "assistant") {
				assert.match(last.errorMessage ?? "", /Context capacity overload/);
				assert.match(last.errorMessage ?? "", /actual-send-exceeds-hard-capacity/);
				assert.match(last.errorMessage ?? "", /The request was not sent/);
				assert.doesNotMatch(last.errorMessage ?? "", /SECRET_TOOL_SCHEMA_PAYLOAD|x{100}/);
			}
			for (const turn of saved.turns ?? []) {
				for (const step of turn.steps) {
					assert.equal((step.inputTokens ?? 0) + (step.outputTokens ?? 0) + (step.cacheReadTokens ?? 0) + (step.cacheWriteTokens ?? 0), 0, "refused request logs no billable usage");
				}
			}
		} finally {
			if (previous === undefined) delete env.LH_CONTEXT_CAPACITY; else env.LH_CONTEXT_CAPACITY = previous;
			fixture.cleanup();
		}
	});

	it("refuses an oversized dynamic suffix (unknown usage) before send with a sanitized reason", async () => {
		const env = process.env as Record<string, string | undefined>;
		const previous = env.LH_CONTEXT_CAPACITY;
		const fixture = installModel(40_000, 2_000);
		try {
			env.LH_CONTEXT_CAPACITY = "1";
			const original = [newUserMessage("Keep this saved history intact")] as LhMessage[];
			chatStore.saveMessages(fixture.chatId, original);
			const secret = "SECRET_DYNAMIC_SUFFIX";
			let calls = 0;
			const response = await send(fixture.chatId, (opts) => createTeacherAgent(undefined, {
				...opts,
				engine: countingEngine(opts, () => { calls++; }),
				dynamicContextNote: `${secret} ${"y".repeat(200_000)}`,
			}));
			assert.equal(response.status, 200);
			assert.equal(calls, 0, "oversized dynamic suffix is refused before any provider call");
			const saved = chatStore.getChat(fixture.chatId)!;
			assert.deepEqual(saved.messages.slice(0, original.length), original, "saved history stays intact");
			const last = saved.messages.at(-1)!;
			assert.equal(last.role, "assistant");
			if (last.role === "assistant") {
				assert.match(last.errorMessage ?? "", /Context capacity overload/);
				assert.match(last.errorMessage ?? "", /actual-send-exceeds-hard-capacity/);
				assert.doesNotMatch(last.errorMessage ?? "", /SECRET_DYNAMIC_SUFFIX|y{100}/);
			}
			for (const turn of saved.turns ?? []) {
				for (const step of turn.steps) {
					assert.equal((step.inputTokens ?? 0) + (step.outputTokens ?? 0) + (step.cacheReadTokens ?? 0) + (step.cacheWriteTokens ?? 0), 0, "refused request logs no billable usage");
				}
			}
		} finally {
			if (previous === undefined) delete env.LH_CONTEXT_CAPACITY; else env.LH_CONTEXT_CAPACITY = previous;
			fixture.cleanup();
		}
	});

	it("does not double-count prompt/tools when a usage anchor already includes them", async () => {
		const env = process.env as Record<string, string | undefined>;
		const previous = env.LH_CONTEXT_CAPACITY;
		const fixture = installModel(100_000, 2_000);
		try {
			env.LH_CONTEXT_CAPACITY = "1";
			const anchored: LhMessage = {
				id: "usage-anchor",
				role: "assistant",
				content: [{ type: "text", text: "Earlier reply." }],
				stopReason: "stop",
				provider: fixture.model.provider,
				api: fixture.model.api,
				model: fixture.model.id,
				usage: {
					input: 89_999, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 90_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: 1,
			} as unknown as LhMessage;
			chatStore.saveMessages(fixture.chatId, [newUserMessage("Earlier learner turn"), anchored]);
			let calls = 0;
			const response = await send(fixture.chatId, (opts) => createTeacherAgent(undefined, {
				...opts,
				engine: countingEngine(opts, () => { calls++; }),
				dynamicContextNote: `Synthetic dynamic suffix ${"d".repeat(20_000)}`,
			}));
			assert.equal(response.status, 200);
			assert.equal(calls, 1, "usage-anchored request fits hard capacity without re-adding the prompt/tools");
			const saved = chatStore.getChat(fixture.chatId)!;
			const last = saved.messages.at(-1)!;
			assert.equal(last.role, "assistant");
			if (last.role === "assistant") assert.doesNotMatch(last.errorMessage ?? "", /Context capacity overload/);
		} finally {
			if (previous === undefined) delete env.LH_CONTEXT_CAPACITY; else env.LH_CONTEXT_CAPACITY = previous;
			fixture.cleanup();
		}
	});

	it("capacity off preserves the legacy send path for an oversized tool schema", async () => {
		const env = process.env as Record<string, string | undefined>;
		const previous = env.LH_CONTEXT_CAPACITY;
		const fixture = installModel(40_000, 2_000);
		try {
			delete env.LH_CONTEXT_CAPACITY;
			chatStore.saveMessages(fixture.chatId, [newUserMessage("Off path")]);
			let calls = 0;
			const response = await send(fixture.chatId, (opts) => createTeacherAgent(undefined, {
				...opts,
				engine: countingEngine(opts, () => { calls++; }),
				tools: {
					oversized: {
						name: "oversized_tool",
						label: "Oversized synthetic tool",
						description: `OFF_PATH_TOOL ${"x".repeat(200_000)}`,
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					},
				},
			}));
			assert.equal(response.status, 200);
			assert.equal(calls, 1, "default-off capacity leaves the legacy path unchanged");
			const last = chatStore.getChat(fixture.chatId)!.messages.at(-1)!;
			if (last.role === "assistant") assert.doesNotMatch(last.errorMessage ?? "", /Context capacity overload/);
		} finally {
			if (previous === undefined) delete env.LH_CONTEXT_CAPACITY; else env.LH_CONTEXT_CAPACITY = previous;
			fixture.cleanup();
		}
	});
});
