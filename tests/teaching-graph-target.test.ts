import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { Value } from "typebox/value";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { PATHS } from "../config.ts";
import {
	teachExplainToolFor,
	teachQuizToolFor,
	createTeacherTools,
} from "../src/agent/tools.ts";
import {
	explainInputObject,
	explainInputObjectFor,
	quizInputObject,
	quizInputObjectFor,
} from "../src/core/question-core.ts";
import type { ToolScope } from "../src/core/session-scope.ts";
import type { ResolvedSessionScope } from "../src/core/session-scope.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { newGraphContextMessage } from "../src/core/native-messages.ts";
import { extractEffectiveChatEpistemicRecords, syncChatEpistemicEvents } from "../src/server/epistemic-sync.ts";
import { stores } from "../src/server/stores.ts";
import { derivePlanStatusesLh } from "../src/core/contracts/plan.ts";
import { derivePlanStatuses, type PlanTree } from "../src/core/contracts.ts";
import { phaseAt3, phaseAt3Lh } from "../src/core/phases.ts";
import { projectView } from "../src/core/view.ts";

const quiz = {
	question: "Which step is this?",
	options: [
		{ label: "A", value: "a" },
		{ label: "B", value: "b" },
	],
	correctAnswer: "a",
	explanation: "because a",
	type: "check",
	nodeId: "plan-a",
} as const;

const explain = {
	question: "Explain the idea.",
	correctAnswer: "The committed answer.",
	type: "check",
	nodeId: "plan-a",
} as const;

const tree = {
	nodes: [
		{ id: "plan-a", title: "Derivative" },
		{ id: "plan-b", title: "Limit" },
	],
	edges: [{ from: "plan-a", to: "plan-b" }],
	version: 1,
};

function scopeFor(chatId: string, ids: string[] | null, overrides: Partial<ToolScope> = {}): ToolScope {
	return {
		chatId,
		status: ids === null ? "free" : "active",
		source: ids === null ? "free" : "nodes",
		courseBound: false,
		materialOnly: false,
		allowedNodeIds: ids === null ? null : new Set(ids),
		graphReadable: true,
		graphWritable: true,
		...overrides,
	};
}

function fullScope(chatId: string, ids: string[], overrides: Partial<ResolvedSessionScope> = {}): ResolvedSessionScope {
	return {
		chatId,
		status: "active",
		source: "nodes",
		courseBound: false,
		targetNodes: ids.map((id) => ({ id, name: `Node ${id}`, statement: "", courseIds: [] })),
		allowedNodeIds: new Set(ids),
		graphReadable: true,
		graphWritable: true,
		...overrides,
	};
}

function newPlanChat(title: string): string {
	const chat = stores.chatStore.createChat(title, "teach");
	stores.chatStore.saveTree(chat.id, tree);
	return chat.id;
}

async function runTool(
	tool: { parameters: unknown; execute?: (id: string, input: never) => Promise<unknown> },
	input: unknown,
): Promise<{ schema: boolean; isError: boolean; problems: string[] }> {
	const schema = Value.Check(tool.parameters as never, input);
	if (!schema) return { schema: false, isError: false, problems: [] };
	const result = (await tool.execute!("tc", input as never)) as AgentToolResult<{ problems?: string[] }>;
	return { schema: true, isError: result.isError === true, problems: result.details?.problems ?? [] };
}

function assistantCall(id: string, name: string, args: Record<string, unknown>): LhMessage {
	return {
		id: `msg_${id}`,
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		stopReason: "toolUse",
		timestamp: 1000,
	} as unknown as LhMessage;
}

function toolResult(id: string, name: string, details: Record<string, unknown>, timestamp = 2000): LhMessage {
	return {
		id: `res_${id}`,
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text: JSON.stringify(details) }],
		details,
		isError: false,
		timestamp,
	} as unknown as LhMessage;
}

function scopedNode(id: string, name: string, courseIds: string[] = []) {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `statement of ${name}`,
		courseIds,
		nodeRole: "concept" as const,
		bearer: { kind: "abstract_formal" as const, entity: "entity" },
		regime: [] as string[],
		corePolarity: "positive",
		kliType: "principle" as const,
		repTags: [] as string[],
		surfaceTerms: [],
		aliases: [] as string[],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
		enrichmentStatus: "complete" as const,
	};
}

function teachRecord(
	id: string,
	messages: LhMessage[],
	plan: PlanTree = tree,
): ChatRecord {
	return { id, kind: "teach", title: "fixture", messages, tree: plan, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" } as unknown as ChatRecord;
}

after(async () => {
	await stores.derivedIndex.close();
});

describe("teaching quiz/explain graphNodeId schema + runtime validation", () => {
	it("exposes graphNodeId in the teaching schema and makes it required in multi-target scopes", async () => {
		const chatId = newPlanChat("Graph target: schema");
		const wireKeys = Object.keys((quizInputObject as { properties: Record<string, unknown> }).properties);
		assert.ok(wireKeys.includes("graphNodeId"));
		assert.ok(Object.keys((explainInputObject as { properties: Record<string, unknown> }).properties).includes("graphNodeId"));
		assert.equal(Value.Check(quizInputObject, quiz), true, "single-target/legacy schema remains backwards-compatible");
		assert.equal(Value.Check(explainInputObject, explain), true);
		assert.equal(Value.Check(quizInputObjectFor(true), quiz), false, "multi-target schema requires graphNodeId");
		assert.equal(Value.Check(explainInputObjectFor(true), explain), false);
		assert.equal(Value.Check(quizInputObjectFor(true), { ...quiz, graphNodeId: "n_a" }), true);
		assert.equal(Value.Check(explainInputObjectFor(true), { ...explain, graphNodeId: "n_a" }), true);

		const multiScope = scopeFor(chatId, ["n_a", "n_b"]);
		const quizTool = teachQuizToolFor({ chatId, chatStore: stores.chatStore, toolScope: multiScope });
		const explainTool = teachExplainToolFor({ chatId, chatStore: stores.chatStore, toolScope: multiScope });
		const missingQuiz = await runTool(quizTool, quiz);
		assert.equal(missingQuiz.schema, false, "missing graphNodeId is rejected by the schema boundary");
		const missingExplain = await runTool(explainTool, explain);
		assert.equal(missingExplain.schema, false);
		const direct = await quizTool.execute!("tc", { ...quiz } as never) as AgentToolResult<{ problems: string[] }>;
		assert.equal(direct.isError, true, "execute also rejects if called directly");
		assert.match(direct.details.problems.join("\n"), /graphNodeId is required/);
		assert.match(direct.details.problems.join("\n"), /n_a, n_b/);

		const factory = createTeacherTools({ chatId, chatStore: stores.chatStore, jobStore: {} as never, spawn: () => {}, toolScope: multiScope });
		assert.equal(Value.Check(factory.quiz!.parameters, quiz), false);
		const factoryFree = createTeacherTools({ chatId, chatStore: stores.chatStore, jobStore: {} as never, spawn: () => {}, toolScope: multiScope }, { explain: true });
		assert.equal(Value.Check(factoryFree.explain!.parameters, explain), false);
	});

	it("rejects invalid/out-of-scope ids without mutating the plan; a valid retry succeeds", async () => {
		const chatId = newPlanChat("Graph target: retry");
		const before = structuredClone(stores.chatStore.getChat(chatId)!.tree);
		const tool = teachQuizToolFor({ chatId, chatStore: stores.chatStore, toolScope: scopeFor(chatId, ["n_a", "n_b"]) });

		for (const bad of ["Derivative", "n_c", "plan-a"]) {
			const res = await runTool(tool, { ...quiz, graphNodeId: bad });
			assert.equal(res.schema, true);
			assert.equal(res.isError, true, `${bad} must be rejected`);
			assert.match(res.problems.join("\n"), /not an allowed graph target/);
			assert.match(res.problems.join("\n"), /n_a, n_b/);
		}
		assert.deepEqual(stores.chatStore.getChat(chatId)!.tree, before, "rejected attempts never rewrite the plan");

		const ok = await runTool(tool, { ...quiz, graphNodeId: "n_b" });
		assert.equal(ok.isError, false);
		assert.deepEqual(stores.chatStore.getChat(chatId)!.tree, before);
	});

	it("preserves single-target omission and rejects a wrong explicit id there", async () => {
		const chatId = newPlanChat("Graph target: single");
		const tool = teachQuizToolFor({ chatId, chatStore: stores.chatStore, toolScope: scopeFor(chatId, ["n_a"]) });
		assert.equal((await runTool(tool, quiz)).isError, false, "single-target missing graphNodeId still accepted");
		assert.equal((await runTool(tool, { ...quiz, graphNodeId: "n_a" })).isError, false);
		const wrong = await runTool(tool, { ...quiz, graphNodeId: "n_b" });
		assert.equal(wrong.isError, true);
		assert.match(wrong.problems.join("\n"), /only allowed target is "n_a"/);
		const legacy = teachQuizToolFor({ chatId, chatStore: stores.chatStore });
		assert.equal((await runTool(legacy, quiz)).isError, false, "no scope keeps legacy behavior");
	});

	it("prompts and tool descriptions carry the explicit graphNodeId contract", () => {
		const prompt = fs.readFileSync(path.join(PATHS.root, "src/agent/prompts/teacher/10-planning.md"), "utf-8");
		assert.match(prompt, /graphNodeId/);
		const teaching = fs.readFileSync(path.join(PATHS.root, "src/agent/prompts/teacher/20-teaching.md"), "utf-8");
		assert.match(teaching, /graphNodeId/);
		const chatId = newPlanChat("Graph target: descriptions");
		for (const tool of [
			teachQuizToolFor({ chatId, chatStore: stores.chatStore }),
			teachExplainToolFor({ chatId, chatStore: stores.chatStore }),
		]) {
			assert.match(tool.description, /graphNodeId/);
			assert.match(tool.description, /multi/);
		}
	});
});

describe("explicit scoped teaching evidence extraction", () => {
	const nodes: Array<Pick<GraphNode, "id" | "name">> = [
		{ id: "n_a", name: "Derivative" },
		{ id: "n_b", name: "Limit" },
		{ id: "n_c", name: "Integral" },
	];

	it("credits graphNodeId exactly and preserves confidence + answer timestamp", () => {
		const marker = newGraphContextMessage(
			[
				{ id: "n_a", name: "Derivative", statement: "s" },
				{ id: "n_b", name: "Limit", statement: "s" },
			],
			[],
		);
		const record = teachRecord("chat_explicit", [
			marker,
			assistantCall("call_q", "quiz", { ...quiz, nodeId: "plan-a", graphNodeId: "n_b" }),
			toolResult("call_q", "quiz", { correct: false, confidence: 90 }, 5000),
		]);
		const extracted = extractEffectiveChatEpistemicRecords(record, [], nodes);
		assert.equal(extracted.events.length, 1);
		const event = extracted.events[0]!;
		assert.equal(event.nodeId, "n_b", "explicit graphNodeId wins over the title match to n_a");
		assert.equal(event.status, "failed");
		assert.equal(event.confidence, 0.9);
		assert.equal(event.timestamp, new Date(5000).toISOString());
		assert.equal(event.eventId, `chat_explicit:call_q:n_b`);
	});

	it("never falls back when an explicit graphNodeId is unknown or out of scope", () => {
		const marker = newGraphContextMessage(
			[
				{ id: "n_a", name: "Derivative", statement: "s" },
				{ id: "n_b", name: "Limit", statement: "s" },
			],
			[],
		);
		const unknown = teachRecord("chat_unknown_explicit", [
			marker,
			assistantCall("call_q", "quiz", { ...quiz, nodeId: "plan-a", graphNodeId: "n_missing" }),
			toolResult("call_q", "quiz", { correct: true }),
		]);
		assert.equal(extractEffectiveChatEpistemicRecords(unknown, [], nodes).events.length, 0, "unknown explicit id skips, never guesses from the title");

		const outOfScope = teachRecord("chat_out_explicit", [
			marker,
			assistantCall("call_q", "quiz", { ...quiz, nodeId: "plan-a", graphNodeId: "n_c" }),
			toolResult("call_q", "quiz", { correct: true }),
		]);
		const scope = fullScope("chat_out_explicit", ["n_a", "n_b"]);
		assert.equal(extractEffectiveChatEpistemicRecords(outOfScope, [], nodes, scope).events.length, 0, "out-of-scope explicit id is not written");
	});

	it("preserves single-target and unambiguous legacy matches, never ambiguous titles", () => {
		const single = teachRecord("chat_single_legacy", [
			newGraphContextMessage([{ id: "n_a", name: "Derivative", statement: "s" }], []),
			assistantCall("call_q", "quiz", { ...quiz, nodeId: "plan-any-name" }),
			toolResult("call_q", "quiz", { correct: true }),
		]);
		assert.deepEqual(
			extractEffectiveChatEpistemicRecords(single, [], nodes).events.map((e) => e.nodeId),
			["n_a"],
		);

		const unambiguous = teachRecord("chat_unambiguous_legacy", [
			newGraphContextMessage(
				[
					{ id: "n_a", name: "Derivative", statement: "s" },
					{ id: "n_b", name: "Limit", statement: "s" },
				],
				[],
			),
			assistantCall("call_q", "quiz", { ...quiz, nodeId: "plan-a" }),
			toolResult("call_q", "quiz", { correct: true }),
		]);
		assert.equal(extractEffectiveChatEpistemicRecords(unambiguous, [], nodes).events[0]?.nodeId, "n_a");

		const ambiguous = teachRecord("chat_ambiguous_legacy", [
			newGraphContextMessage(
				[
					{ id: "n_a", name: "Derivative", statement: "s" },
					{ id: "n_b", name: "Derivative", statement: "s" },
				],
				[],
			),
			assistantCall("call_q", "quiz", { ...quiz, nodeId: "plan-a" }),
			toolResult("call_q", "quiz", { correct: true }),
		]);
		assert.equal(extractEffectiveChatEpistemicRecords(ambiguous, [], nodes).events.length, 0, "two same-title targets is ambiguous");
	});

	it("keeps restricted scopes unwritable even with an explicit id", () => {
		const record = teachRecord("chat_restricted", [
			newGraphContextMessage([{ id: "n_a", name: "Derivative", statement: "s" }], []),
			assistantCall("call_q", "quiz", { ...quiz, nodeId: "plan-a", graphNodeId: "n_a" }),
			toolResult("call_q", "quiz", { correct: true }),
		]);
		const restricted = fullScope("chat_restricted", [], {
			status: "restricted",
			allowedNodeIds: new Set(),
			graphReadable: false,
			graphWritable: false,
		});
		assert.equal(extractEffectiveChatEpistemicRecords(record, [], nodes, restricted).events.length, 0);
	});
});

describe("teaching evidence idempotency and plan progress safety", () => {
	it("does not double-credit a call already recorded under a legacy/backfilled id", async () => {
		for (const id of ["n_a", "n_b", "n_c"]) {
			if (!stores.graphStore.readNodes().some((n) => n.id === id)) {
				stores.graphStore.appendScopedNode(scopedNode(id, id === "n_a" ? "Derivative" : id === "n_b" ? "Limit" : "Integral"));
			}
		}
		const chat = stores.chatStore.createChat("Graph target: backfilled", "teach");
		stores.chatStore.saveTree(chat.id, tree);
		const messages: LhMessage[] = [
			newGraphContextMessage(
				[
					{ id: "n_a", name: "Derivative", statement: "s" },
					{ id: "n_b", name: "Limit", statement: "s" },
				],
				[],
			),
			assistantCall("call_quiz", "quiz", { ...quiz, nodeId: "plan-a", graphNodeId: "n_b" }),
			toolResult("call_quiz", "quiz", { correct: true, confidence: 70 }, 7000),
		];
		stores.chatStore.saveMessages(chat.id, messages);
		stores.epistemicStore.appendEvents([
			{
				eventId: `${chat.id}:call_quiz:plan-a`,
				timestamp: new Date(7000).toISOString(),
				sourceKind: "teach_check",
				nodeId: "plan-a",
				status: "demonstrated",
				tierEvaluated: 1,
				directAttempt: true,
				hintRung: 0,
				confidence: 0.7,
			},
		]);
		const before = stores.epistemicStore.readEvents().filter((ev) => ev.eventId.startsWith(`${chat.id}:`));
		assert.equal(before.length, 1);
		const res = await syncChatEpistemicEvents(
			{ chatStore: stores.chatStore, graphStore: stores.graphStore, epistemicStore: stores.epistemicStore },
			chat.id,
		);
		assert.equal(res.appendedEvents, 0, "the backfilled call is already credited");
		const after = stores.epistemicStore.readEvents().filter((ev) => ev.eventId.startsWith(`${chat.id}:`));
		assert.equal(after.length, 1);
		const again = await syncChatEpistemicEvents(
			{ chatStore: stores.chatStore, graphStore: stores.graphStore, epistemicStore: stores.epistemicStore },
			chat.id,
		);
		assert.equal(again.appendedEvents, 0);

		const freshChat = stores.chatStore.createChat("Graph target: explicit sync", "teach");
		stores.chatStore.saveTree(freshChat.id, tree);
		stores.chatStore.saveMessages(freshChat.id, messages);
		const fresh = await syncChatEpistemicEvents(
			{ chatStore: stores.chatStore, graphStore: stores.graphStore, epistemicStore: stores.epistemicStore },
			freshChat.id,
		);
		assert.equal(fresh.appendedEvents, 1, "same fixture without a prior row writes the explicit target once");
		const freshEvents = stores.epistemicStore.readEvents().filter((ev) => ev.eventId.startsWith(`${freshChat.id}:`));
		assert.equal(freshEvents.length, 1);
		assert.equal(freshEvents[0]!.nodeId, "n_b");
		assert.equal(freshEvents[0]!.confidence, 0.7);
		assert.equal(freshEvents[0]!.timestamp, new Date(7000).toISOString());
	});

	it("rejected quiz calls do not move plan progress or the teaching phase; the clean retry does", () => {
		const plan: PlanTree = { nodes: [{ id: "a", title: "A" }, { id: "b", title: "B" }], edges: [], version: 1 };
		const failed = assistantCall("call_bad", "quiz", { ...quiz, nodeId: "b" });
		const failedResult: LhMessage = {
			...toolResult("call_bad", "quiz", { tool: "quiz", problems: ["graphNodeId is required"] }),
			isError: true,
		} as LhMessage;
		const retry = assistantCall("call_ok", "quiz", { ...quiz, nodeId: "a" });
		const done: LhMessage = {
			id: "done",
			role: "toolResult",
			toolCallId: "probe_done",
			toolName: "probe_done",
			content: [{ type: "text", text: "ok" }],
			details: { ok: true },
			isError: false,
			timestamp: 900,
		} as LhMessage;
		const probeCall = assistantCall("probe_done", "probe_done", {});

		assert.equal(derivePlanStatusesLh(plan, [failed, failedResult]).current, null);
		const statuses = derivePlanStatusesLh(plan, [failed, failedResult, retry]);
		assert.equal(statuses.current, "a");
		assert.equal(statuses.visited.size, 0);

		const native = [probeCall, done, failed, failedResult];
		assert.equal(phaseAt3Lh(native), "plan");
		assert.equal(phaseAt3Lh([...native, retry]), "teach");
		const view = projectView([probeCall, done, failed, failedResult, retry]);
		assert.equal(phaseAt3(view), "teach");
		const partsOnlyFailed = projectView([probeCall, done, failed, failedResult]);
		assert.equal(phaseAt3(partsOnlyFailed), "plan");
		assert.equal(derivePlanStatuses(plan, partsOnlyFailed).current, null);
	});
});
