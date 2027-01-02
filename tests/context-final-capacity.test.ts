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


const {
	capacityOverloadMessage,
	capacityReportFromPlan,
	contextCapacityEnabled,
	defaultSummaryReserveTokens,
	detectProtectedMessages,
	estimateCapacityTokens,
	planContextCapacity,
	resolveCapacityLimits,
} = await import("../src/core/context-capacity.ts");
const { ensureCompacted, getCapacityReport, effectiveThresholdTokens } = await import("../src/server/compaction.ts");
type CompactionDeps = import("../src/server/compaction.ts").CompactionDeps;
const {
	activeCompactionOf,
	newCompactionMarker,
	newAnswerResult,
	newGraphContextMessage,
	serializeCitation,
} = await import("../src/core/index.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");

const big = (label: string, chars: number): LhMessage => newUserMessage(`${label}: ${"x".repeat(Math.max(0, chars - label.length - 2))}`);

const capacityModel = { provider: "faux", id: "capacity-fixture", maxTokens: 1_000_000, contextWindow: 200_000 } as never;

let summarizeCalls = 0;
function depsOf(chatId: string, overrides: Partial<CompactionDeps> & { summary?: string } = {}): CompactionDeps {
	const { summary = "CAPACITY SUMMARY", ...rest } = overrides;
	return {
		chatStore,
		engine: { model: capacityModel } as unknown as CompactionDeps["engine"],
		modelId: "faux:capacity-fixture",
		kind: "teach",
		thresholdTokens: 150_000,
		configuredThresholdTokens: 150_000,
		contextWindowTokens: 200_000,
		reserveTokens: 16_384,
		systemPromptTokens: 100,
		summaryReserveTokens: 1_000,
		enableCapacity: true,
		summarize: async () => {
			summarizeCalls++;
			return {
				summary,
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			};
		},
		...rest,
	};
}

describe("dynamic capacity planner", () => {
	it("default-off switch and W−R limits separate hard capacity from the trigger", () => {
		assert.equal(contextCapacityEnabled({}), false);
		assert.equal(contextCapacityEnabled({ LH_CONTEXT_CAPACITY: "0" }), false);
		assert.equal(contextCapacityEnabled({ LH_CONTEXT_CAPACITY: "1" }), true);
		const limits = resolveCapacityLimits({ configuredThresholdTokens: 150_000, contextWindowTokens: 200_000, reserveTokens: 16_384 });
		assert.equal(limits.hardCapacityTokens, 183_616);
		assert.equal(limits.triggerThresholdTokens, 150_000);
		assert.equal(limits.configuredThresholdTokens, 150_000);
		assert.equal(limits.windowKnown, true);
		const small = resolveCapacityLimits({ configuredThresholdTokens: 150_000, contextWindowTokens: 100_000, reserveTokens: 16_384 });
		assert.equal(small.hardCapacityTokens, 83_616);
		assert.equal(small.triggerThresholdTokens, 83_616);
		const unknown = resolveCapacityLimits({ configuredThresholdTokens: 150_000, contextWindowTokens: undefined });
		assert.equal(unknown.hardCapacityTokens, null);
		assert.equal(unknown.triggerThresholdTokens, 150_000);
		assert.equal(unknown.windowKnown, false);
		assert.equal(effectiveThresholdTokens(150_000, 100_000), 83_616);
	});

	it("known prompt/usage budget is deducted once: anchored usage already includes prompt", () => {
		const anchored = [{
			id: "a1", role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop",
			usage: { input: 59_000, output: 1_000, cacheRead: 0, cacheWrite: 0, totalTokens: 60_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 1,
		}] as LhMessage[];
		const est = estimateCapacityTokens(anchored, 5_000);
		assert.equal(est.usageAnchored, true);
		assert.equal(est.promptAccounting, "included-in-usage");
		assert.equal(est.totalTokens, 60_000, "prompt is not added a second time to an anchored usage total");
		const unanchored = estimateCapacityTokens([newUserMessage("x".repeat(400))], 5_000);
		assert.equal(unanchored.usageAnchored, false);
		assert.equal(unanchored.promptAccounting, "added-heuristic");
		assert.equal(unanchored.totalTokens, 100 + 5_000, "unanchored heuristic charges prompt exactly once");
		assert.ok(unanchored.unknownMarkers.includes("usage-unknown"));

		const cargo = newUserMessage("y".repeat(4_000));
		const plan = planContextCapacity({
			messages: anchored, projectedMessages: [...anchored, cargo], systemPromptTokens: 5_000,
			configuredThresholdTokens: 150_000, contextWindowTokens: 200_000, reserveTokens: 16_384,
			summaryReserveTokens: 0,
		});
		assert.equal(plan.before.totalTokens, 61_000, "only the trailing cargo is added to the usage anchor");
		assert.equal(plan.triggered, false);
	});

	it("150k trigger boundary: below is a no-op, just above triggers while distinct from hard capacity", () => {
		const assistantAt = (total: number): LhMessage => ({
			id: `u-${total}`, role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop",
			usage: { input: total - 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 1,
		}) as unknown as LhMessage;
		for (const [total, expectedTriggered] of [[149_999, false], [150_001, true]] as const) {
			const plan = planContextCapacity({
				messages: [assistantAt(total)], systemPromptTokens: 100,
				configuredThresholdTokens: 150_000, contextWindowTokens: 200_000, reserveTokens: 16_384,
				summaryReserveTokens: 1_000,
			});
			assert.equal(plan.limits.hardCapacityTokens, 183_616);
			assert.equal(plan.limits.triggerThresholdTokens, 150_000);
			assert.equal(plan.triggered, expectedTriggered);
			const report = capacityReportFromPlan(plan);
			assert.equal(report.triggerThresholdTokens, 150_000);
			assert.equal(report.hardCapacityTokens, 183_616);
			assert.equal(report.windowKnown, true);
			assert.equal(report.reclaim[0]!.tier, "early-layers");
			assert.equal(report.reclaim[0]!.outcome, "not-run", "layers not actually invoked are never recorded already-applied");
			assert.match(report.reclaim[0]!.reason, /not-invoked/);
			assert.ok(report.reclaim.some((step) => step.tier === "low-relevance-evidence" && step.outcome === "retained" && step.reason === "relevance-not-guessed"));
		}
	});

	it("unknown window keeps configured threshold, marks unknown, and never invents a hard overload", () => {
		const messages = [big("old", 300_000), big("mid", 300_000), big("recent", 100)];
		const plan = planContextCapacity({
			messages, systemPromptTokens: 100, configuredThresholdTokens: 150_000,
			contextWindowTokens: undefined, summaryReserveTokens: 500,
		});
		assert.equal(plan.limits.hardCapacityTokens, null);
		assert.equal(plan.limits.triggerThresholdTokens, 150_000);
		assert.equal(plan.triggered, true);
		assert.equal(plan.overload, false);
		assert.ok(plan.unknownMarkers.includes("window-unknown"));
		assert.ok(plan.unknownMarkers.includes("usage-unknown"));
		const report = capacityReportFromPlan(plan, { status: "compacted", estimatedTokensAfter: plan.plannedAfterTokens });
		assert.equal(report.windowKnown, false);
		assert.equal(report.estimatedTokensAfter, plan.plannedAfterTokens);
		assert.ok(report.unknownMarkers.includes("window-unknown"));
	});

	it("protected items are structural, preserved, and cannot be guessed away", () => {
		const protectedSelection = {
			id: "sel-1", role: "custom", customType: "graph-context", content: "Selected node",
			details: { propositions: [{ id: "n1" }] }, timestamp: 1,
		} as never as LhMessage;
		const pending = {
			id: "pose-1", role: "assistant", content: [{ type: "toolCall", id: "q1", name: "quiz", arguments: { question: "Q?" } }],
			stopReason: "toolUse", timestamp: 2,
		} as never as LhMessage;
		const messages = [newUserMessage("old"), protectedSelection, newUserMessage("later"), pending];
		const found = detectProtectedMessages(messages, 0);
		assert.ok(found.indices.has(1), "explicit graph selection protected");
		assert.ok(found.indices.has(3), "pending pose protected");
		assert.ok((found.categories["explicit-selection"] ?? 0) > 0);
		assert.ok((found.categories["pending-pose"] ?? 0) > 0);
		const fromCaller = detectProtectedMessages(messages, 0, undefined, [messages[0]!.id]);
		assert.ok(fromCaller.indices.has(0));
		assert.ok((fromCaller.categories.caller ?? 0) > 0);
		assert.ok(defaultSummaryReserveTokens(183_616) > 0 && defaultSummaryReserveTokens(183_616) <= 4_096);
	});

	it("overload reports threshold, window, protected/tail usage, recoverable budget and explicit reasons", () => {
		const protectedHuge = {
			id: "sel-huge", role: "custom", customType: "graph-context", content: "x".repeat(200_000),
			details: { propositions: [{ id: "n1" }] }, timestamp: 1,
		} as never as LhMessage;
		const plan = planContextCapacity({
			messages: [protectedHuge, newUserMessage("latest")], systemPromptTokens: 100,
			configuredThresholdTokens: 150_000, contextWindowTokens: 50_000, reserveTokens: 16_384,
			summaryReserveTokens: 500,
		});
		assert.equal(plan.overload, true);
		assert.ok(plan.unresolvedReasons.includes("protected-items-exceed-hard-capacity"));
		assert.ok(plan.unresolvedReasons.includes("cut-cannot-advance"));
		const report = capacityReportFromPlan(plan, { status: "overload" });
		assert.equal(report.status, "overload");
		assert.equal(report.hardCapacityTokens, 33_616);
		assert.equal(report.triggerThresholdTokens, 33_616);
		assert.equal(report.modelWindowTokens, 50_000);
		assert.equal(report.protectedTokens, plan.protection.protectedTokens);
		assert.equal(report.recoverableBudgetTokens, 0);
		assert.ok(report.unresolvedReasons.length >= 2);
		const text = capacityOverloadMessage(report);
		assert.match(text, /protected|capacity|exceed/i);
		assert.match(text, /33,?616/);
		assert.doesNotMatch(text, /x{100}/, "report never leaks message content");
	});
});

describe("dynamic capacity service", () => {
	it("unknown-window compaction commits a marker and reports unknown markers", async () => {
		const chat = chatStore.createChat("capacity unknown window");
		const messages = Array.from({ length: 12 }, (_, i) => big(`m${i}`, 80_000));
		chatStore.saveMessages(chat.id, messages);
		const before = summarizeCalls;
		await ensureCompacted(depsOf(chat.id, { contextWindowTokens: undefined }), chat.id);
		assert.equal(summarizeCalls, before + 1);
		const record = chatStore.getChat(chat.id)!;
		const marker = activeCompactionOf(record.messages);
		assert.ok(marker, "compaction committed under unknown window");
		const report = getCapacityReport(chat.id)!;
		assert.equal(report.status, "compacted");
		assert.equal(report.windowKnown, false);
		assert.equal(report.modelWindowTokens, null);
		assert.ok(report.unknownMarkers.includes("window-unknown"));
		assert.deepEqual(record.messages.slice(0, -1), messages, "saved history stays unchanged");
	});

	it("protected tail is preserved verbatim and a non-advancing repeat cannot summarize again", async () => {
		const chat = chatStore.createChat("capacity protected repeat");
		const old = Array.from({ length: 4 }, (_, i) => big(`old${i}`, 20_000));
		const selection = {
			id: "protected-selection", role: "custom", customType: "graph-context", content: "Selected node",
			details: { propositions: [{ id: "n1" }] }, timestamp: 1,
		} as never as LhMessage;
		const afterProtected = Array.from({ length: 32 }, (_, i) => big(`after${i}`, 20_000));
		const messages = [...old, selection, ...afterProtected];
		chatStore.saveMessages(chat.id, messages);
		const before = summarizeCalls;
		let promptSeen = "";
		await ensureCompacted(depsOf(chat.id, {
			summarize: async (prompt) => {
				summarizeCalls++;
				promptSeen = prompt;
				return {
					summary: "CAPACITY SUMMARY",
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
			},
		}), chat.id);
		assert.equal(summarizeCalls, before + 1);
		assert.match(promptSeen, /do not duplicate/i, "capacity note avoids duplicate protected/retained facts");
		const record = chatStore.getChat(chat.id)!;
		const marker = activeCompactionOf(record.messages);
		assert.ok(marker);
		assert.equal(marker!.details.firstKeptMessageId, "protected-selection", "cut clamped before protected selection");
		const keptIds = new Set(record.messages.slice(record.messages.findIndex((m) => m.id === marker!.details.firstKeptMessageId)).map((m) => m.id));
		assert.ok(keptIds.has("protected-selection"), "protected item remains verbatim in kept tail");
		assert.ok(keptIds.has(afterProtected[0]!.id) && keptIds.has(afterProtected[31]!.id));
		assert.ok(marker!.details.capacity, "capacity provenance attached to marker details");
		assert.equal(marker!.details.capacity!.status, "compacted");
		assert.ok(marker!.details.capacity!.estimatedTokensAfter > marker!.details.capacity!.triggerThresholdTokens);
		assert.ok(marker!.details.capacity!.estimatedTokensAfter <= marker!.details.capacity!.hardCapacityTokens!);
		const firstReport = getCapacityReport(chat.id)!;
		assert.equal(firstReport.status, "compacted");
		assert.ok(firstReport.unresolvedReasons.includes("retained-tail-above-trigger-within-hard-capacity"));

		// Force the same over-trigger projection again: cut cannot advance past
		// the previously kept protected boundary, so no second summary is made.
		const againBefore = summarizeCalls;
		await ensureCompacted(depsOf(chat.id), chat.id);
		assert.equal(summarizeCalls, againBefore, "non-advancing cut prohibits repeated summary");
		const secondReport = getCapacityReport(chat.id)!;
		assert.equal(secondReport.status, "no-progress");
		assert.equal(secondReport.cutAdvanced, false);
		assert.equal(activeCompactionOf(chatStore.getChat(chat.id)!.messages)!.id, marker!.id, "no duplicate marker");
	});

	it("protected overload does not summarize and leaves the record untouched", async () => {
		const chat = chatStore.createChat("capacity protected overload");
		const messages: LhMessage[] = [
			{
				id: "protected-huge", role: "custom", customType: "graph-context", content: "x".repeat(200_000),
				details: { propositions: [{ id: "n1" }] }, timestamp: 1,
			} as never,
			newUserMessage("latest"),
		];
		chatStore.saveMessages(chat.id, messages);
		const before = summarizeCalls;
		await ensureCompacted(depsOf(chat.id, { contextWindowTokens: 50_000, configuredThresholdTokens: 150_000, thresholdTokens: 33_616, summaryReserveTokens: 500 }), chat.id);
		assert.equal(summarizeCalls, before, "overload does not spend a summary call");
		assert.deepEqual(chatStore.getChat(chat.id)!.messages, messages);
		const report = getCapacityReport(chat.id)!;
		assert.equal(report.status, "overload");
		assert.equal(report.hardCapacityTokens, 33_616);
		assert.ok(report.unresolvedReasons.includes("protected-items-exceed-hard-capacity"));
	});

	it("post-summary re-estimation rejects an oversized summary before committing it", async () => {
		const chat = chatStore.createChat("capacity post-summary overload");
		const messages = Array.from({ length: 300 }, (_, i) => big(`m${i}`, 800));
		chatStore.saveMessages(chat.id, messages);
		const before = summarizeCalls;
		await ensureCompacted(depsOf(chat.id, {
			contextWindowTokens: 60_000, configuredThresholdTokens: 40_000, thresholdTokens: 40_000,
			reserveTokens: 16_384, summaryReserveTokens: 0, summary: "s".repeat(200_000),
		}), chat.id);
		assert.equal(summarizeCalls, before + 1);
		const after = chatStore.getChat(chat.id)!;
		assert.deepEqual(after.messages, messages, "oversized checkpoint is never committed");
		assert.equal(activeCompactionOf(after.messages), null);
		assert.equal(after.turns?.length ?? 0, 0, "rejected summary usage is not logged");
		const report = getCapacityReport(chat.id)!;
		assert.equal(report.status, "overload");
		assert.ok(report.unresolvedReasons.includes("post-compaction-exceeds-hard-capacity"));
		assert.ok(report.estimatedTokensAfter !== null && report.estimatedTokensAfter > report.hardCapacityTokens!);
		const callsAfterReject = summarizeCalls;
		await ensureCompacted(depsOf(chat.id, {
			contextWindowTokens: 60_000, configuredThresholdTokens: 40_000, thresholdTokens: 40_000,
			reserveTokens: 16_384, summaryReserveTokens: 0, summary: "s".repeat(200_000),
		}), chat.id);
		assert.equal(summarizeCalls, callsAfterReject, "unchanged history does not regenerate an oversized summary");
		assert.deepEqual(chatStore.getChat(chat.id)!.messages, messages);
		assert.ok(getCapacityReport(chat.id)!.unresolvedReasons.includes("summary-blocked-awaiting-history-change"));
	});

	it("preflight overload returns an explicit 413 report before constructing an agent or sending", async () => {
		const id = "openai";
		const faux = createFauxCore({});
		const entry = { ...faux.getModel(), provider: id, id: "capacity-model", contextWindow: 50_000, maxTokens: 4_096 };
		const provider = createProvider({
			id, models: [entry],
			auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
			api: { stream: (m, c, o) => faux.streamSimple(m, c, o), streamSimple: (m, c, o) => faux.streamSimple(m, c, o) },
		});
		piModels().setProvider(provider);
		const env = process.env as Record<string, string | undefined>;
		const previousNodeEnv = env.NODE_ENV;
		const previousCapacity = env.LH_CONTEXT_CAPACITY;
		const previousKey = env.OPENAI_API_KEY;
		env.OPENAI_API_KEY = "fixture";
		try {
			writeSettings({
				version: 1, graph: { enabled: false }, compaction: { thresholdTokens: 30_000 },
				models: { strong: { model: { provider: id, id: "capacity-model" } } },
			});
			const chat = chatStore.createChat("capacity preflight overload");
			chatStore.saveSettings(chat.id, { model: { provider: id, id: "capacity-model" } });
			const protectedHuge = {
				id: "preflight-protected", role: "custom", customType: "graph-context", content: "x".repeat(300_000),
				details: { propositions: [{ id: "n1" }] }, timestamp: 1,
			} as never as LhMessage;
			chatStore.saveMessages(chat.id, [protectedHuge, newUserMessage("hello")]);
			env.NODE_ENV = "production";
			env.LH_CONTEXT_CAPACITY = "1";
			let factoryCalls = 0;
			const response = await handleChatInput(chat.id, { type: "text", text: "hello" }, () => {
				factoryCalls++;
				throw new Error("agent construction must not happen after capacity overload");
			});
			assert.equal(response.status, 413);
			assert.equal(factoryCalls, 0);
			assert.equal((chatStore.getChat(chat.id)!.turns?.length ?? 0), 0, "no model call or usage logged");
			const body = await response.json() as { code: string; error: string; capacity: { status: string; hardCapacityTokens: number; triggerThresholdTokens: number; modelWindowTokens: number; unresolvedReasons: string[]; protectedTokens: number } };
			assert.equal(body.code, "context-capacity-overload");
			assert.match(body.error, /capacity|protected/i);
			assert.equal(body.capacity.status, "overload");
			assert.equal(body.capacity.hardCapacityTokens, 45_904);
			assert.equal(body.capacity.triggerThresholdTokens, 32_000);
			assert.equal(body.capacity.modelWindowTokens, 50_000);
			assert.ok(body.capacity.protectedTokens > 0);
			assert.ok(body.capacity.unresolvedReasons.length > 0);
		} finally {
			if (previousNodeEnv === undefined) delete env.NODE_ENV; else env.NODE_ENV = previousNodeEnv;
			if (previousCapacity === undefined) delete env.LH_CONTEXT_CAPACITY; else env.LH_CONTEXT_CAPACITY = previousCapacity;
			if (previousKey === undefined) delete env.OPENAI_API_KEY; else env.OPENAI_API_KEY = previousKey;
			piModels().deleteProvider(id);
		}
	});

	it("protects real-format early high-confidence miss/repair, symbolic derivation, citations, commitments and goal context", async () => {
		const call = (id: string, tool: string, callId: string, args: unknown): LhMessage => ({
			id, role: "assistant", content: [{ type: "toolCall", id: callId, name: tool, arguments: args }],
			api: "openai-completions", provider: "faux", model: "fixture",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse", timestamp: 1,
		}) as unknown as LhMessage;
		const answer = (callId: string, correct: boolean, confidence: number) => newAnswerResult(callId, "quiz", {
			kind: "quiz", questionType: "check", questionText: "Integrate 1/x.", dontKnow: false,
			answers: [{ index: 0, label: "ln|x| + C" }], correct, confidence, thinking: "worked it",
			answeredAt: "2026-12-20T00:00:00Z",
		}) as LhMessage;
		const missCall = call("miss-call", "quiz", "q-miss", {
			question: "Integrate 1/x.", type: "check", nodeId: "node-calc",
			options: [{ value: "a", label: "ln|x| + C" }, { value: "b", label: "1/x^2" }],
			explanation: "Power rule does not apply to x^-1.", correctAnswer: "a",
		});
		const miss = answer("q-miss", false, 95);
		const repairCall = call("repair-call", "quiz", "q-repair", {
			question: "Integrate 1/x again.", type: "check", nodeId: "node-calc",
			options: [{ value: "a", label: "ln|x| + C" }, { value: "b", label: "x^2/2" }],
			explanation: "Use the logarithm rule.", correctAnswer: "a",
		});
		const repair = answer("q-repair", true, 90);
		const derivation: LhMessage = {
			id: "derivation", role: "assistant", stopReason: "stop",
			content: [{ type: "text", text: "Assume $x > 0$ and $a$ is a constant; then \\frac{d}{dx}\\ln x = \\frac{1}{x}$." }],
			timestamp: 2,
		} as unknown as LhMessage;
		const citation = newUserMessage(`Keep this quote ${serializeCitation({
			version: 1, chatId: "c1", messageId: "m2", text: "ln|x| + C", start: 0, end: 9, prefix: "", suffix: "",
		})}`) as LhMessage;
		const commitment = call("commitment", "explain", "explain-1", {
			question: "State the chain rule.", correctAnswer: "Committed answer: derivative of f(g(x)) is f'(g(x))g'(x).",
			explanation: "Committed before seeing the learner answer.",
		});
		const goal = newGraphContextMessage([], [], {
			goal: "Master integration", courseTitle: "Calculus", chapterTitle: "Integration",
			chapterKeyPoints: ["Substitution", "Logarithmic rule"], targetNodeIds: ["node-calc"], source: "course",
		}) as LhMessage;
		const latest = newUserMessage("latest learner requirement") as LhMessage;
		const messages = [missCall, miss, repairCall, repair, derivation, citation, commitment, goal, latest];
		const found = detectProtectedMessages(messages, 0);
		for (let i = 0; i < messages.length - 1; i++) {
			assert.ok(found.indices.has(i), `message ${i} (${messages[i]!.id}) stays structurally protected`);
		}
		assert.ok((found.categories["high-confidence-error"] ?? 0) > 0);
		assert.ok((found.categories["evidence-repair"] ?? 0) > 0);
		assert.ok((found.categories["symbolic-derivation"] ?? 0) > 0);
		assert.ok((found.categories["source-citation"] ?? 0) > 0);
		assert.ok((found.categories["commitment"] ?? 0) > 0);
		assert.ok((found.categories["goal-plan"] ?? 0) > 0);
		assert.deepEqual(found.unverifiedReasons, []);

		const chat = chatStore.createChat("capacity protected real formats");
		const droppableOld = big("dropped-old", 500_000);
		const recent = big("recent-after-protected", 200_000);
		chatStore.saveMessages(chat.id, [droppableOld, ...messages, recent]);
		await ensureCompacted(depsOf(chat.id, {
			contextWindowTokens: 200_000, configuredThresholdTokens: 30_000, thresholdTokens: 30_000,
			summaryReserveTokens: 500,
		}), chat.id);
		const record = chatStore.getChat(chat.id)!;
		const marker = activeCompactionOf(record.messages)!;
		assert.ok(marker);
		assert.equal(marker.details.firstKeptMessageId, missCall.id, "cut cannot skip the earliest protected item");
		const kept = record.messages.slice(record.messages.findIndex((m) => m.id === marker.details.firstKeptMessageId));
		for (const protectedMessage of messages) {
			assert.ok(kept.some((m) => m.id === protectedMessage.id), `${protectedMessage.id} survives verbatim`);
		}
	});

	it("malformed structural evidence conservatively blocks compaction and marks it unverified", () => {
		const malformed = [
			{ id: "bad-role", role: "bogus", content: "x", timestamp: 1 },
			newUserMessage("latest"),
		] as unknown as LhMessage[];
		const plan = planContextCapacity({
			messages: malformed, systemPromptTokens: 100, configuredThresholdTokens: 100,
			contextWindowTokens: 200_000, summaryReserveTokens: 100,
		});
		assert.equal(plan.cutAdvanced, false);
		assert.equal(plan.noProgress, true);
		assert.ok(plan.unknownMarkers.includes("structural-evidence-unverifiable"));
		assert.ok(plan.unresolvedReasons.includes("structural-evidence-unverifiable"));
	});

	it("concurrent record append during summary rejects the stale cut and keeps appended history", async () => {
		const chat = chatStore.createChat("capacity stale snapshot");
		const original = Array.from({ length: 12 }, (_, i) => big(`stale${i}`, 80_000));
		chatStore.saveMessages(chat.id, original);
		const appended = newUserMessage("concurrent learner message");
		let calls = 0;
		await ensureCompacted(depsOf(chat.id, {
			contextWindowTokens: 200_000, configuredThresholdTokens: 30_000, thresholdTokens: 30_000,
			summaryReserveTokens: 500,
			summarize: async () => {
				calls++;
				chatStore.saveMessages(chat.id, [...original, appended]);
				return {
					summary: "STALE SUMMARY",
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
			},
		}), chat.id);
		assert.equal(calls, 1);
		const record = chatStore.getChat(chat.id)!;
		assert.equal(activeCompactionOf(record.messages), null, "no marker from a superseded snapshot");
		assert.deepEqual(record.messages, [...original, appended], "concurrent append is preserved");
		assert.equal(record.turns?.length ?? 0, 0, "rejected summary usage is not logged");
		const report = getCapacityReport(chat.id)!;
		assert.equal(report.status, "no-progress");
		assert.ok(report.unresolvedReasons.includes("stale-record-during-summary"));
	});

	it("capacity off preserves the legacy compaction path and records no capacity provenance", async () => {
		const chat = chatStore.createChat("capacity legacy off");
		const messages = Array.from({ length: 6 }, (_, i) => big(`legacy${i}`, 80_000));
		chatStore.saveMessages(chat.id, messages);
		await ensureCompacted(depsOf(chat.id, {
			enableCapacity: false, thresholdTokens: 10_000, configuredThresholdTokens: undefined,
			contextWindowTokens: undefined, summaryReserveTokens: undefined,
		}), chat.id);
		const record = chatStore.getChat(chat.id)!;
		const marker = activeCompactionOf(record.messages);
		assert.ok(marker, "legacy threshold path still compacts");
		assert.equal(marker!.details.capacity, undefined);
		assert.equal(getCapacityReport(chat.id), undefined);
	});

	it("pre-existing markers are not replaced when a proxy cut cannot advance", async () => {
		const chat = chatStore.createChat("capacity existing marker no-progress");
		const kept = newUserMessage("kept");
		const marker = newCompactionMarker("PRIOR", { firstKeptMessageId: kept.id, tokensBefore: 150_000, at: "fixture" });
		const messages = [newUserMessage("x".repeat(300_000)), kept, marker as unknown as LhMessage];
		chatStore.saveMessages(chat.id, messages);
		const before = summarizeCalls;
		await ensureCompacted(depsOf(chat.id, { contextWindowTokens: 50_000, configuredThresholdTokens: 150_000, thresholdTokens: 33_616, summaryReserveTokens: 500 }), chat.id);
		assert.equal(summarizeCalls, before);
		assert.equal(activeCompactionOf(chatStore.getChat(chat.id)!.messages)!.content, marker.content);
	});
});
