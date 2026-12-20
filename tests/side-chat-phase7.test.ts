/**
 * Phase 7 acceptance: deterministic seven-intent side-chat selection,
 * conservative public fallback, private-answer isolation, separate ordinary
 * and ACP channels, and explicit source/visibility markers returning to main.
 */
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, type AssistantMessage, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { LhMessage, SideChatAnchor, SideChatThread } from "../src/core/index.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { RunAcpBinary } from "../src/agent/antigravity/acp-agent.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-side-phase7-"));
// These imports happen after tests/setup/isolated-data.ts was preloaded.
const { chatStore } = await import("../src/store/chats.ts");
const { createSideChatService } = await import("../src/server/side-chat.ts");
const { nativeSideLessonHandoff } = await import("../src/agent/side-chat.ts");
const { createAssistantSnapshot } = await import("../src/agent/antigravity/acp-agent.ts");
const { modelFromAntigravityOffer, setAntigravityModels } = await import("../src/agent/antigravity/catalog.ts");
const core = await import("../src/core/index.ts");
const {
	classifySideChatIntent,
	selectSideChatLesson,
	sideChatContextOptimizationEnabled,
} = await import("../src/core/side-chat-context.ts");
const {
	sideChatLessonDocument,
	sideConversationEntries,
	newCompactionMarker,
	newUserMessage,
	newThinkingMessage,
} = core;

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
const text = (value: string) => ({ type: "text" as const, text: value });
const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({ type: "toolCall", id, name, arguments: args as ToolCall["arguments"] });
function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): LhMessage {
	return { ...fauxAssistantMessage("x"), content, stopReason, id: `msg_p7_a${seq++}`, timestamp: seq } as LhMessage;
}
function result(toolCallId: string, toolName: string, details: unknown, isError = false): LhMessage {
	return { role: "toolResult", toolCallId, toolName, content: [text("ok")], details, isError, timestamp: seq++, id: `msg_p7_r${seq++}` } as LhMessage;
}
const learner = (value: string) => ({ ...newUserMessage(value), id: `msg_p7_u${seq++}`, timestamp: seq++ });
function threadFor(anchorMessageId: string, question: string): SideChatThread {
	const anchor: SideChatAnchor = { messageId: anchorMessageId, partId: `${anchorMessageId}-t0`, blockIndex: 0, blockText: "anchor" };
	return { id: `side_${anchorMessageId}`, anchor, open: true, createdAt: "2026-01-01T00:00:00Z", messages: [
		{ id: `q_${seq++}`, role: "user", text: question, at: "2026-01-01T00:00:01Z" },
	] };
}
function withEnv(overrides: Record<string, string | undefined>, run: () => Promise<void> | void) {
	const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	return Promise.resolve()
		.then(run)
		.finally(() => {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		});
}

const QUIZ_PRIVATE = {
	type: "check",
	nodeId: "derivative",
	question: "What is the derivative of x?",
	options: [
		{ label: "1", value: "one" },
		{ label: "x", value: "x" },
	],
	correctAnswer: "one",
	explanation: "SECRET-OPEN-EXPLANATION",
	details: "Explore the slope.",
};
const PROBLEM_PRIVATE = { statement: "Integrate x dx.", modelSolution: "SECRET-PROBLEM-SOLUTION", answer: "SECRET-PROBLEM-ANSWER" };

function richLesson() {
	const first = assistant([text("FIRST-SEGMENT derivative measures instantaneous change; x is a variable.")]);
	const second = assistant([text("SECOND-SEGMENT formula f'(x)=lim_{h→0} (f(x+h)-f(x))/h; continuity is the prerequisite premise.")]);
	const third = assistant([text("THIRD-SEGMENT integral computes area under a curve.")]);
	const fourth = assistant([text("FOURTH-SEGMENT matrix determinant is a different topic.")]);
	const openQuestion = assistant([call("open_q", "quiz", QUIZ_PRIVATE)], "toolUse");
	const problem = assistant([text("Try this practice problem."), call("open_p", "problem", PROBLEM_PRIVATE)], "toolUse");
	const problemResult = result("open_p", "problem", null);
	const note = newThinkingMessage("open_p", "MY-PUBLIC-NOTE");
	const messages: LhMessage[] = [
		learner("Teach me"),
		first,
		learner("Next part"),
		second,
		learner("Next part"),
		third,
		learner("Next part"),
		fourth,
		learner("Practice now"),
		problem,
		problemResult,
		note,
	];
	return { messages, first, second, third, fourth, openQuestion, problem };
}

describe("Phase 7 classification and selection", () => {
	it("classifies all seven intents deterministically without a model", () => {
		const cases: Array<[string, string]> = [
			["这句话里的 instantaneous 是什么意思？", "wording"],
			["这个公式怎么化简？", "formula"],
			["证明这个结论为什么成立", "proof"],
			["回顾一下之前学过的内容", "review"],
			["比较 derivative 和 integral 的区别", "comparison"],
			["这道练习题下一步提示是什么？", "practice"],
			["请总结一下这一节要点", "summary"],
		];
		for (const [textValue, expected] of cases) assert.equal(classifySideChatIntent(textValue), expected, textValue);
		assert.equal(classifySideChatIntent("随便聊聊"), "general");
		assert.equal(classifySideChatIntent(""), "general");
	});

	it("selects the correct public boundary for all seven intents and excludes private material", () => {
		const { messages, second, problem } = richLesson();
		const all = messages;
		const cases: Array<[string, string]> = [
			["这句话里的 formula 是什么意思？", second.id],
			["这个公式怎么化简？", second.id],
			["证明这个结论为什么成立", second.id],
			["回顾一下之前学过的内容", second.id],
			["比较 derivative 和 integral 的区别", second.id],
			["这道练习题下一步提示是什么？", problem.id],
			["请总结一下这一节要点", second.id],
		];
		for (const [question, anchorId] of cases) {
			const selection = selectSideChatLesson(all, threadFor(anchorId, question));
			assert.notEqual(selection.intent, "general", question);
			assert.ok(selection.text.length > 0, question);
			assert.doesNotMatch(selection.text, /SECRET-PRIVATE-SUMMARY|SECRET-OPEN-CORRECT|SECRET-OPEN-EXPLANATION|SECRET-PROBLEM-SOLUTION|SECRET-PROBLEM-ANSWER/);
		}
		const wording = selectSideChatLesson(all, threadFor(second.id, "这句话里的 instantaneous 是什么意思？"));
		assert.match(wording.text, /SECOND-SEGMENT/);
		assert.doesNotMatch(wording.text, /FIRST-SEGMENT|THIRD-SEGMENT|FOURTH-SEGMENT|SECRET-/);
		assert.equal(wording.mode, "selected");

		const formula = selectSideChatLesson(all, threadFor(second.id, "这个公式怎么化简？"));
		assert.match(formula.text, /FIRST-SEGMENT|SECOND-SEGMENT/);
		assert.doesNotMatch(formula.text, /THIRD-SEGMENT|FOURTH-SEGMENT|SECRET-/);

		const proof = selectSideChatLesson(all, threadFor(second.id, "证明这个结论为什么成立"));
		assert.match(proof.text, /FIRST-SEGMENT/);
		assert.match(proof.text, /SECOND-SEGMENT/);
		assert.doesNotMatch(proof.text, /THIRD-SEGMENT|FOURTH-SEGMENT|SECRET-/);

		const comparison = selectSideChatLesson(all, threadFor(second.id, "比较 derivative 和 integral 的区别"));
		assert.match(comparison.text, /FIRST-SEGMENT/);
		assert.match(comparison.text, /SECOND-SEGMENT/);
		assert.match(comparison.text, /THIRD-SEGMENT/);
		assert.doesNotMatch(comparison.text, /FOURTH-SEGMENT|SECRET-/);

		const practice = selectSideChatLesson(all, threadFor(problem.id, "这道练习题下一步提示是什么？"));
		assert.match(practice.text, /Integrate x dx\./);
		assert.match(practice.text, /MY-PUBLIC-NOTE/);
		assert.doesNotMatch(practice.text, /SECRET-|matrix determinant/);

		for (const question of ["回顾一下之前学过的内容", "请总结一下这一节要点"]) {
			const selection = selectSideChatLesson(all, threadFor(second.id, question));
			assert.equal(selection.mode, "expanded");
			assert.match(selection.text, /FIRST-SEGMENT/);
			assert.match(selection.text, /FOURTH-SEGMENT/);
			assert.doesNotMatch(selection.text, /SECRET-PRIVATE-SUMMARY|SECRET-OPEN-CORRECT|SECRET-OPEN-EXPLANATION|SECRET-PROBLEM-SOLUTION|SECRET-PROBLEM-ANSWER/);
		}
	});

	it("expands conservatively to the original authorized public lesson when information is missing or ambiguous", () => {
		const { messages, second } = richLesson();
		const full = sideChatLessonDocument(messages);
		const missingAnchor = selectSideChatLesson(messages, threadFor("missing-message", "这句话是什么意思？"));
		assert.equal(missingAnchor.mode, "expanded");
		assert.equal(missingAnchor.reason, "expanded_insufficient_anchor");
		assert.equal(missingAnchor.text, full);

		const unknown = selectSideChatLesson(messages, threadFor(second.id, "随便聊聊"));
		assert.equal(unknown.intent, "general");
		assert.equal(unknown.mode, "expanded");
		assert.equal(unknown.reason, "expanded_unclassified");
		assert.equal(unknown.text, full);

		const empty = selectSideChatLesson([], threadFor(second.id, "这句话是什么意思？"));
		assert.equal(empty.mode, "expanded");
		assert.equal(empty.reason, "expanded_insufficient_context");
	});

	it("isolates unanswered keys, hidden plugin grading, unpublished solutions, and private summaries", () => {
		const openQuestion = assistant([call("q-private", "quiz", QUIZ_PRIVATE)], "toolUse");
		const publicOnly = selectSideChatLesson([learner("Start"), openQuestion], threadFor(openQuestion.id, "这句话是什么意思？"));
		assert.match(publicOnly.text, /What is the derivative of x\?/);
		assert.match(publicOnly.text, /Explore the slope\./);
		assert.match(publicOnly.text, /OPEN question/);
		assert.doesNotMatch(publicOnly.text, /SECRET-OPEN-CORRECT|SECRET-OPEN-EXPLANATION/);
		const problem = assistant([text("Try this."), call("p-private", "problem", PROBLEM_PRIVATE)], "toolUse");
		const problemResult = result("p-private", "problem", null);
		const messages: LhMessage[] = [learner("Start"), openQuestion, problem, problemResult,
			newCompactionMarker("SECRET-SUMMARY", { firstKeptMessageId: openQuestion.id, tokensBefore: 1, at: "2026-01-01T00:00:00Z" })];
		for (const question of ["这句话是什么意思？", "这个公式怎么化简？", "证明它", "回顾之前", "比较 derivative 和 integral", "这道练习题提示？", "总结一下", "随便聊聊"]) {
			const selection = selectSideChatLesson(messages, threadFor(openQuestion.id, question));
			assert.doesNotMatch(selection.text, /SECRET-OPEN-CORRECT|SECRET-OPEN-EXPLANATION|SECRET-PROBLEM-SOLUTION|SECRET-PROBLEM-ANSWER|SECRET-SUMMARY/);
		}
	});
});

describe("Phase 7 switches, markers, and ordinary/ACP separation", () => {
	it("defaults off and uses independent ordinary and ACP environment switches", async () => {
		await withEnv({ LH_CONTEXT_SIDE_CHAT: undefined, LH_CONTEXT_SIDE_CHAT_ACP: undefined }, () => {
			assert.equal(sideChatContextOptimizationEnabled("ordinary"), false);
			assert.equal(sideChatContextOptimizationEnabled("acp"), false);
		});
		await withEnv({ LH_CONTEXT_SIDE_CHAT: "1", LH_CONTEXT_SIDE_CHAT_ACP: undefined }, () => {
			assert.equal(sideChatContextOptimizationEnabled("ordinary"), true);
			assert.equal(sideChatContextOptimizationEnabled("acp"), false);
		});
		await withEnv({ LH_CONTEXT_SIDE_CHAT: undefined, LH_CONTEXT_SIDE_CHAT_ACP: "1" }, () => {
			assert.equal(sideChatContextOptimizationEnabled("ordinary"), false);
			assert.equal(sideChatContextOptimizationEnabled("acp"), true);
		});
	});

	it("marks exchanges returning to main with explicit source and public visibility only when enabled", async () => {
		const messages = [learner("Teach"), assistant([text("Public lesson.")])];
		const thread: SideChatThread = { ...threadFor(messages[1]!.id, "Why?"), messages: [
			{ id: "q", role: "user", text: "Why?", at: "2026-01-01T00:00:01Z" },
			{ id: "a", role: "assistant", text: "Public helper reply.", at: "2026-01-01T00:00:02Z" },
		] };
		await withEnv({ LH_CONTEXT_SIDE_CHAT: undefined, LH_CONTEXT_SIDE_CHAT_ACP: undefined }, () => {
			const entries = sideConversationEntries({ messages, sideChats: [thread] });
			assert.equal(entries.length, 2);
			assert.ok(entries.every((entry) => !entry.content.includes("Source: side-conversation") && !entry.content.includes("Visibility: public-shared")));
			assert.ok(entries.every((entry) => (entry.details as { source?: unknown } | undefined)?.source === undefined));
		});
		await withEnv({ LH_CONTEXT_SIDE_CHAT: "1", LH_CONTEXT_SIDE_CHAT_ACP: undefined }, () => {
			const entries = sideConversationEntries({ messages, sideChats: [thread] });
			assert.equal(entries.length, 2);
			for (const entry of entries) {
				assert.match(entry.content, /Source: side-conversation/);
				assert.match(entry.content, /Visibility: public-shared/);
				assert.doesNotMatch(entry.content, /SECRET/);
				assert.equal((entry.details as { source?: unknown }).source, "side-conversation");
				assert.equal((entry.details as { visibility?: unknown }).visibility, "public-shared");
			}
		});
	});

	it("keeps ordinary side chat tool-less and applies selection only with its own flag", async () => {
		const faux = createFauxCore({});
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const contexts: TranscriptContext[] = [];
		const service = createSideChatService({
			chatStore,
			engineFor: async () => engine,
			instructions: () => "SIDE-INSTRUCTIONS",
		});
		const chat = chatStore.createChat("phase7 ordinary");
		const first = assistant([text("FAR-FIRST-SEGMENT old explanation.")]);
		const second = assistant([text("ANCHOR-SECOND-SEGMENT selected explanation.")]);
		const last = assistant([text("FAR-LAST-SEGMENT later explanation.")]);
		const save = (messages: LhMessage[]) => chatStore.saveMessages(chat.id, messages);
		save([learner("Start"), first, learner("Next"), second, learner("Next"), last]);
		const anchor: SideChatAnchor = { messageId: second.id, partId: `${second.id}-t0`, blockIndex: 0, blockText: "ANCHOR-SECOND-SEGMENT selected explanation." };
		const answer = (reply: string) => faux.appendResponses([(context) => { contexts.push(context); return fauxAssistantMessage(reply); }]);

		await withEnv({ LH_CONTEXT_SIDE_CHAT: undefined, LH_CONTEXT_SIDE_CHAT_ACP: undefined }, async () => {
			answer("default full");
			await (await service.ask(chat.id, { anchor, text: "这句话是什么意思？", quotes: [] })).text();
			assert.match(JSON.stringify(contexts.at(-1)), /FAR-FIRST-SEGMENT/);
			assert.match(JSON.stringify(contexts.at(-1)), /FAR-LAST-SEGMENT/);
		});
		await withEnv({ LH_CONTEXT_SIDE_CHAT: undefined, LH_CONTEXT_SIDE_CHAT_ACP: "1" }, async () => {
			answer("acp flag only");
			await (await service.ask(chat.id, { threadId: `side_${second.id}`, text: "这句话是什么意思？", quotes: [] })).text();
			assert.match(JSON.stringify(contexts.at(-1)), /FAR-FIRST-SEGMENT/);
		});
		await withEnv({ LH_CONTEXT_SIDE_CHAT: "1", LH_CONTEXT_SIDE_CHAT_ACP: undefined }, async () => {
			const before = chatStore.getChat(chat.id)!.messages;
			answer("selected");
			const response = await service.ask(chat.id, { threadId: `side_${second.id}`, text: "这句话里的 anchor 是什么意思？", quotes: [] });
			const wire = await response.text();
			assert.match(wire, /selected/);
			const context = contexts.at(-1)!;
			assert.match(JSON.stringify(context), /ANCHOR-SECOND-SEGMENT/);
			assert.doesNotMatch(JSON.stringify(context), /FAR-FIRST-SEGMENT|FAR-LAST-SEGMENT/);
			assert.equal(((context as { tools?: unknown[] }).tools ?? []).length, 0, "ordinary side chat never inherits ACP/tools");
			assert.deepEqual(chatStore.getChat(chat.id)!.messages, before, "side chat never rewrites main increments");
			const entries = sideConversationEntries(chatStore.getChat(chat.id)!);
			assert.ok(entries.some((entry) => entry.content.includes("Source: side-conversation") && entry.content.includes("Visibility: public-shared")));
			assert.ok(entries.every((entry) => !entry.content.includes("FAR-FIRST-SEGMENT") || entry.content.includes("Learner") || entry.content.includes("Helper")));
		});
	});

	it("applies ACP selection only to the native handoff with its own flag and preserves public assessments", () => {
		const first = assistant([text("ACP-FAR-FIRST old lesson.")]);
		const second = assistant([text("ACP-SECOND anchor explanation.")]);
		const problem = assistant([text("Try this."), call("p-acp", "problem", PROBLEM_PRIVATE)], "toolUse");
		const problemResult = result("p-acp", "problem", null);
		const messages: LhMessage[] = [learner("Start"), first, learner("Next"), second, learner("Practice"), problem, problemResult,
			newCompactionMarker("SECRET-ACP-SUMMARY", { firstKeptMessageId: first.id, tokensBefore: 1, at: "2026-01-01T00:00:00Z" })];
		const thread = threadFor(second.id, "这句话里的 ACP-SECOND 是什么意思？");
		const fallback = nativeSideLessonHandoff(messages, thread, true, { optimized: false });
		const selected = nativeSideLessonHandoff(messages, thread, true, { optimized: true });
		const fallbackWire = JSON.stringify(fallback);
		const selectedWire = JSON.stringify(selected);
		assert.match(fallbackWire, /ACP-FAR-FIRST/);
		assert.match(selectedWire, /ACP-SECOND/);
		assert.doesNotMatch(selectedWire, /ACP-FAR-FIRST/);
		assert.match(selectedWire, /OPEN problem/);
		assert.match(selectedWire, /Integrate x dx\./);
		for (const wire of [fallbackWire, selectedWire]) {
			assert.doesNotMatch(wire, /SECRET-ACP-SUMMARY|SECRET-PROBLEM-SOLUTION|SECRET-PROBLEM-ANSWER/);
		}
		const compactedThread = threadFor(problem.id, "这道练习题下一步提示是什么？");
		const practice = nativeSideLessonHandoff(messages, compactedThread, true, { optimized: true });
		assert.match(JSON.stringify(practice), /OPEN problem/);
		assert.match(JSON.stringify(practice), /Integrate x dx\./);
		assert.doesNotMatch(JSON.stringify(practice), /SECRET-/);
	});

	it("runs an actual ACP side thread with selected handoff, isolated history, and unchanged main record", { timeout: 20_000 }, async () => {
		const native = (id: string): PiEngine => ({
			model: modelFromAntigravityOffer({ id, name: id }), level: "off",
			streamFn: () => { throw new Error("Native side must not dispatch via Pi"); },
		});
		const engine = native("phase7-fixture");
		setAntigravityModels([engine.model]);
		const trace = path.join(TMP, `acp-${randomUUID()}.ndjson`);
		fs.writeFileSync(trace, "");
		const runAcp: RunAcpBinary = (_args, options) => spawn(process.execPath, ["-e", `
const rl = require('node:readline').createInterface({ input: process.stdin });
const { appendFileSync } = require('node:fs');
const model = ${JSON.stringify(engine.model.id)};
let sessionId = 'phase7-private-' + Math.random().toString(36).slice(2);
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
rl.on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ method, sessionId: params?.sessionId, prompt: params?.prompt }) + '\\n');
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    if (method === 'session/resume') sessionId = params.sessionId;
    reply(id, { sessionId, configOptions: [{ id: 'model', type: 'select', currentValue: model, options: [{ value: model, name: model }] }] });
  } else if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP selected side answer' },
    } } });
    reply(id, { stopReason: 'end_turn' });
  } else if (method === 'session/close') {
    reply(id, {});
  }
});`], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
		const requests = () => readFileSync(trace, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
		const service = createSideChatService({ chatStore, engineFor: async () => engine, cachedEngineFor: () => engine, instructions: () => "ACP side instructions", runAcp });
		const makeChat = () => {
			const chat = chatStore.createChat("phase7 acp");
			const first = { ...createAssistantSnapshot(engine.model), id: `acp-first-${seq++}`, stopReason: "stop" as const, content: [text("ACP-FAR-FIRST old lesson.")] };
			const second = { ...createAssistantSnapshot(engine.model), id: `acp-second-${seq++}`, stopReason: "stop" as const, content: [text("ACP-ANCHOR selected lesson.")] };
			chatStore.saveMessages(chat.id, [learner("Start"), first, learner("Next"), second]);
			return { chat, second };
		};
		const { chat, second } = makeChat();
		const anchor: SideChatAnchor = { messageId: second.id, partId: `${second.id}-t0`, blockIndex: 0, blockText: "ACP-ANCHOR selected lesson." };
		const before = chatStore.getChat(chat.id)!.messages;

		await withEnv({ LH_CONTEXT_SIDE_CHAT: "1", LH_CONTEXT_SIDE_CHAT_ACP: undefined }, async () => {
			const wire = await (await service.ask(chat.id, { anchor, text: "这句话是什么意思？", quotes: [] })).text();
			assert.match(wire, /ACP selected side answer/);
			const prompt = JSON.stringify(requests().filter((entry) => entry.method === "session/prompt"));
			assert.match(prompt, /ACP-FAR-FIRST/, "ordinary flag must not narrow ACP context");
		});
		await withEnv({ LH_CONTEXT_SIDE_CHAT: undefined, LH_CONTEXT_SIDE_CHAT_ACP: "1" }, async () => {
			const threadId = chatStore.getChat(chat.id)!.sideChats![0]!.id;
			const wire = await (await service.ask(chat.id, { threadId, text: "这句话里的 ACP-ANCHOR 是什么意思？", quotes: [] })).text();
			assert.match(wire, /ACP selected side answer/);
			const prompts = requests().filter((entry) => entry.method === "session/prompt");
			const latest = JSON.stringify(prompts.at(-1));
			assert.match(latest, /ACP-ANCHOR/);
			assert.doesNotMatch(latest, /FAR-FIRST|PRIVATE|SECRET/);
			const saved = chatStore.getChat(chat.id)!;
			assert.equal(saved.sideChats!.length, 1, "ACP lifecycle keeps one durable thread");
			assert.equal(saved.sideChats![0]!.messages.length, 4, "history appends only new question and answer");
			assert.deepEqual(saved.messages, before, "ACP side settlement never rewrites main increments");
			const entries = sideConversationEntries(saved);
			assert.ok(entries.length > 0);
			assert.ok(entries.every((entry) => entry.content.includes("Source: side-conversation") && entry.content.includes("Visibility: public-shared")));
		});
	});
});
