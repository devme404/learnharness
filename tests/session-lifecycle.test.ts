/**
 * SESSION LIFECYCLE (owner, 2026-12-12): completing, reopening, and the
 * data-loop repairs behind them.
 *
 * Pins both halves: the service contract (completeChatSession /
 * reopenChatSession under an isolated LH_DATA_DIR, the birth-stamp
 * discipline) and the seams it protects — dangling questions settle, the
 * bound nodes reach the epistemic ledger so Today Queue drops a completed
 * `new_encode`, a plan_init-local slug never pollutes the global ledger, a
 * chapter-started session carries its graph context, and completed plans
 * read N/N.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-session-lifecycle-"));
process.env.LH_DATA_DIR = TMP_DATA;
// The key-presence turn gate reads env-first truth (chat-flow precedent).
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { stores } = await import("../src/server/stores.ts");
const { completeChatSession, reopenChatSession, skipProbeToTeaching } = await import(
	"../src/server/session-lifecycle.ts"
);
const { extractEffectiveChatEpistemicRecords, syncChatEpistemicEvents } = await import(
	"../src/server/epistemic-sync.ts"
);
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const {
	activeProblemOf,
	hasUnresolvedQuestion,
	newGraphContextMessage,
	newThinkingMessage,
	newUserMessage,
	pendingPluginQuestionOf,
} = await import("../src/core/native-messages.ts");
import type { LhMessage } from "../src/core/native-messages.ts";
const { derivePlanStatusesLh } = await import("../src/core/contracts/plan.ts");
const { phaseAt3Lh } = await import("../src/core/phases.ts");
const { probeSkippedPair } = await import("../src/core/native-messages.ts");
const { probeDoneInputSchema } = await import("../src/core/contracts/probe.ts");
const { Value } = await import("typebox/value");
const skipProbeRoute = await import("../app/api/chats/[id]/skip-probe/route.ts");
const { POST: createChatRoute } = await import("../app/api/chats/route.ts");
const { POST: completeRoute, DELETE: reopenRoute } = await import(
	"../app/api/chats/[id]/complete/route.ts"
);
const { derivePlanStatuses } = await import("../src/core/contracts/plan.ts");
const { createTombstoneChainResolver, resolveTombstoneChain } = await import(
	"../src/core/hypergraph/tombstones.ts"
);

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const NOW = "2026-12-12T10:00:00.000Z";

function scopedNode(id: string, name: string, courseIds: string[]) {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `Statement of ${name}`,
		courseIds,
		nodeRole: "concept" as const,
		bearer: { kind: "abstract_formal" as const, entity: "graph" },
		regime: ["finite"],
		corePolarity: "positive" as const,
		kliType: "principle" as const,
		repTags: ["symbolic"],
		surfaceTerms: [{ term: name, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

async function seedCurriculum(
	courseId: string,
	chapterId: string,
	nodeIds: string[],
): Promise<void> {
	stores.curriculumStore.writeState({
		terms: [
			{
				termId: `term_${courseId}`,
				name: "Lifecycle Term",
				startDate: "2020-01-01",
				endDate: "2030-12-31",
				dailyBudgetMinutes: 60,
				active: true,
			},
		],
		courses: [
			{
				courseId,
				termId: `term_${courseId}`,
				title: `Course ${courseId}`,
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: ["exam"] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [
			{
				chapterId,
				courseId,
				order: 1,
				title: `Chapter ${chapterId}`,
				targetDate: "2030-01-01",
				materializationStatus: "materialized",
				nodeIds,
			},
		],
		milestones: [],
		constraints: [],
	});
}

function chatWithContext(propositions: Array<{ id: string; name: string; statement: string }>, extra: LhMessage[] = []) {
	const chat = stores.chatStore.createChat("Lifecycle test");
	stores.chatStore.saveMessages(chat.id, [
		newGraphContextMessage(propositions, []) as LhMessage,
		newUserMessage("Teach me this"),
		...extra,
	]);
	return chat.id;
}

/** A saved plugin question pose (annotation-owned; the native fold skips it). */
function pluginQuestionFixture() {
	const occurrence = { messageId: "plugin_pose", contentIndex: 0, toolCallId: "plugin_call", toolName: "plugin_code" };
	const snapshot = {
		protocolVersion: 1 as const,
		pluginId: "fixture",
		typeId: "code",
		label: "Code",
		variant: "probe" as const,
		questionId: "plugin_question",
		occurrence,
		contractVersion: 1,
		input: { question: "Write code", payload: {} },
		questionSchema: { type: "object" },
		answerSchema: { type: "string" },
		showThinking: false,
		requiresAnswerRefinement: false,
	};
	const message = {
		...fauxAssistantMessage([fauxToolCall("plugin_code", { question: "Write code", payload: {} }, { id: occurrence.toolCallId })], { stopReason: "toolUse" }),
		id: occurrence.messageId,
		lhQuestions: { "0": snapshot },
	} as unknown as LhMessage;
	return { occurrence, snapshot, message };
}

/** A plugin practice problem pose, acknowledged by its tool result. */
function pluginProblemMessages(): LhMessage[] {
	const input = { statement: "Implement f", mode: "composition", modelSolution: "solution", payload: {} };
	const snapshot = {
		protocolVersion: 1,
		problemId: "plugin_problem",
		pluginId: "fixture",
		typeId: "code",
		label: "Coding problem",
		contractVersion: 1,
		input,
		problemSchema: { type: "object" },
		submissionSchema: { type: "string" },
		requiresSubmissionRefinement: false,
		requiresProcessing: true,
	};
	return [
		{ id: "problem_pose", role: "assistant", content: [{ type: "toolCall", id: "problem_call", name: "coding_problem", arguments: input }], timestamp: Date.now(), stopReason: "toolUse" } as unknown as LhMessage,
		{ id: "problem_ack", role: "toolResult", toolCallId: "problem_call", toolName: "coding_problem", content: [{ type: "text", text: "Problem posed" }], details: { pluginProblem: snapshot }, isError: false, timestamp: Date.now() } as LhMessage,
	];
}

/** One answered inline question — real learner engagement, but no graded
 *  teach event (ask answers never write epistemic evidence). */
function askAnswered(): LhMessage[] {
	const callId = "call_ask_progress";
	return [
		{
			id: "m_ask_progress",
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: "ask_user_question", arguments: { question: "What should we focus on?" } }],
			timestamp: Date.now(),
			stopReason: "toolUse",
		} as unknown as LhMessage,
		{
			id: "m_ask_progress_result",
			role: "toolResult",
			toolCallId: callId,
			toolName: "ask_user_question",
			content: [{ type: "text", text: "{}" }],
			details: { kind: "ask", questionText: "What should we focus on?", dismissed: false },
			isError: false,
			timestamp: Date.now(),
		} as LhMessage,
	];
}

/** One cleanly paired, WRONG teach check on `nodeId`. */
function failedQuiz(nodeId: string): LhMessage[] {
	const callId = "call_failed_progress";
	return [
		{
			id: "m_failed_progress",
			role: "assistant",
			content: [{
				type: "toolCall",
				id: callId,
				name: "quiz",
				arguments: {
					question: "Which one?",
					options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
					correctAnswer: "a",
					explanation: "A is correct.",
					type: "check",
					nodeId,
				},
			}],
			timestamp: Date.now(),
			stopReason: "toolUse",
		} as unknown as LhMessage,
		{
			id: "m_failed_progress_result",
			role: "toolResult",
			toolCallId: callId,
			toolName: "quiz",
			content: [{ type: "text", text: "{}" }],
			details: { kind: "quiz", correct: false, dismissed: false },
			isError: false,
			timestamp: Date.now(),
		} as LhMessage,
	];
}

function assistantText(text: string): LhMessage {
	return {
		id: `m_${Math.random().toString(36).slice(2, 10)}`,
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
		stopReason: "stop",
	} as LhMessage;
}

function queueHasNode(items: ReadonlyArray<{ itemId: string }>, nodeId: string): boolean {
	return items.some((item) => item.itemId === `q:new_encode:${nodeId}`);
}

describe("completeChatSession", () => {
	it("records the recall summary and settles the bound node out of Today Queue", async () => {
		const nodeId = "n_lifecycle_summary";
		stores.graphStore.appendScopedNode(scopedNode(nodeId, "Chain rule", ["course_lifecycle_summary"]));
		await seedCurriculum("course_lifecycle_summary", "ch_lifecycle_summary", [nodeId]);

		const chatId = chatWithContext([{ id: nodeId, name: "Chain rule", statement: "Statement of Chain rule" }], [
			assistantText("The chain rule composes derivatives."),
		]);
		const stamp = stores.chatStore.getChat(chatId)!.updatedAt;
		const before = await getTodayQueue({ nowMs: Date.parse(NOW) });
		assert.ok(queueHasNode(before.items, nodeId), "the unseen bound node queues as new_encode");

		const result = await completeChatSession(chatId, {
			summaryText: "The chain rule composes derivatives of nested functions in the finite regime.",
			confidence: 0.75,
			nowIso: NOW,
		});
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.equal(result.completedAt, NOW);
		assert.ok(result.settledNodeIds.includes(nodeId), "the bound node was settled");
		assert.ok(result.summaryRecordedEvents >= 1, "the summary recorded epistemic events");
		assert.equal(result.summaryEvaluation?.mode, "deterministic");

		const events = stores.epistemicStore.readEvents();
		assert.ok(
			events.some((ev) => ev.sourceKind === "section_summary" && ev.nodeId === nodeId),
			"section_summary events landed in the ledger",
		);

		const record = stores.chatStore.getChat(chatId)!;
		assert.equal(record.completedAt, NOW, "the completion stamp is persisted");
		assert.equal(record.updatedAt, stamp, "updatedAt is NOT bumped by completion");

		const afterQueue = await getTodayQueue({ nowMs: Date.parse(NOW) });
		assert.equal(queueHasNode(afterQueue.items, nodeId), false, "a completed node leaves Today Queue");
	});

	it("finishing without a summary writes one idempotent session_complete demonstration", async () => {
		const nodeId = "n_lifecycle_nosummary";
		stores.graphStore.appendScopedNode(scopedNode(nodeId, "Product rule", ["course_lifecycle_nosummary"]));
		await seedCurriculum("course_lifecycle_nosummary", "ch_lifecycle_nosummary", [nodeId]);

		const chatId = chatWithContext(
			[{ id: nodeId, name: "Product rule", statement: "Statement of Product rule" }],
			[assistantText("A worked example follows."), ...askAnswered()],
		);

		const first = await completeChatSession(chatId, { nowIso: NOW });
		assert.equal(first.ok, true);
		if (!first.ok) return;
		assert.deepEqual(first.settledNodeIds, [nodeId]);
		assert.equal(first.summaryRecordedEvents, 1);

		const eventId = `session_complete:${chatId}:${nodeId}`;
		const event = stores.epistemicStore.readEvents().find((ev) => ev.eventId === eventId);
		assert.ok(event, "the session_complete event is in the ledger");
		assert.equal(event!.sourceKind, "session_complete");
		assert.equal(event!.status, "demonstrated");
		assert.equal(event!.tierEvaluated, 1);
		assert.equal(event!.directAttempt, true);
		assert.equal(event!.hintRung, 0);
		assert.equal(event!.confidence, undefined, "no confidence means no field");

		// Idempotent: the same session re-completed writes nothing new.
		const second = await completeChatSession(chatId, { nowIso: "2026-12-12T11:00:00.000Z" });
		assert.equal(second.ok, true);
		if (!second.ok) return;
		assert.equal(second.summaryRecordedEvents, 0);
		assert.deepEqual(second.settledNodeIds, []);
		const copies = stores.epistemicStore.readEvents().filter((ev) => ev.eventId === eventId);
		assert.equal(copies.length, 1, "exactly one session_complete event");

		const queue = await getTodayQueue({ nowMs: Date.parse(NOW) });
		assert.equal(queueHasNode(queue.items, nodeId), false, "the completed node left Today Queue");
	});

	it("a plan-only session writes no completion demonstration", async () => {
		const nodeId = "n_lifecycle_planonly";
		stores.graphStore.appendScopedNode(scopedNode(nodeId, "Plan only", ["course_lifecycle_planonly"]));
		await seedCurriculum("course_lifecycle_planonly", "ch_lifecycle_planonly", [nodeId]);
		const chatId = chatWithContext(
			[{ id: nodeId, name: "Plan only", statement: "Statement of Plan only" }],
			[assistantText("Here is the plan; let's begin.")],
		);
		const result = await completeChatSession(chatId, { nowIso: NOW });
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.deepEqual(result.settledNodeIds, [], "reading a plan is not a demonstrated interaction");
		assert.equal(
			stores.epistemicStore.readEvents().some((ev) => ev.eventId === `session_complete:${chatId}:${nodeId}`),
			false,
		);
	});

	it("never overwrites a failed check with a completion demonstration", async () => {
		const nodeId = "n_lifecycle_failed";
		stores.graphStore.appendScopedNode(scopedNode(nodeId, "Failed check", ["course_lifecycle_failed"]));
		await seedCurriculum("course_lifecycle_failed", "ch_lifecycle_failed", [nodeId]);
		const chatId = chatWithContext(
			[{ id: nodeId, name: "Failed check", statement: "Statement of Failed check" }],
			[...failedQuiz(nodeId)],
		);
		// Record the failed evidence the way a real turn settlement does.
		await syncChatEpistemicEvents(
			{ chatStore: stores.chatStore, graphStore: stores.graphStore, epistemicStore: stores.epistemicStore },
			chatId,
		);
		assert.ok(
			stores.epistemicStore.readEvents().some((ev) => ev.eventId === `${chatId}:call_failed_progress:${nodeId}` && ev.status === "failed"),
			"the failed check is in the ledger",
		);

		const result = await completeChatSession(chatId, { nowIso: NOW });
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.deepEqual(result.settledNodeIds, [], "negative evidence is never overridden by finishing");
		assert.equal(
			stores.epistemicStore.readEvents().some((ev) => ev.eventId === `session_complete:${chatId}:${nodeId}`),
			false,
		);
	});

	it("practice traces count as learner evidence (no ask/quiz required)", async () => {
		const nodeId = "n_lifecycle_practice_trace";
		stores.graphStore.appendScopedNode(scopedNode(nodeId, "Practice trace", ["course_lifecycle_practice_trace"]));
		const chat = stores.chatStore.createChat("Practice trace finish", "practice");
		stores.chatStore.saveMessages(chat.id, [
			newGraphContextMessage([{ id: nodeId, name: "Practice trace", statement: "S" }], []) as LhMessage,
			newUserMessage("Practice this"),
			newThinkingMessage("problem_call", "I tried the substitution and got a sign error."),
		]);
		const result = await completeChatSession(chat.id, { nowIso: NOW });
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.deepEqual(result.settledNodeIds, [nodeId]);
	});

	it("silently settles a dangling question so the session never reads 'Waiting for input'", async () => {
		const chat = stores.chatStore.createChat("Dangling question");
		stores.chatStore.saveMessages(chat.id, [
			{
				id: "m_pose",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_lifecycle_q",
						name: "quiz",
						arguments: {
							question: "What is a group?",
							options: [{ label: "A set with a binary operation" }, { label: "A ring" }],
							correctAnswer: "A set with a binary operation",
							explanation: "Groups are sets with an associative operation, identity and inverses.",
							type: "check",
							nodeId: "local-slug",
						},
					},
				],
				timestamp: Date.now(),
				stopReason: "toolUse",
				api: "faux",
				provider: "synthetic",
				model: "synthetic-test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			} as LhMessage,
		]);
		assert.equal(stores.chatStore.listChats().find((c) => c.id === chat.id)?.pendingQuestion, true);

		const result = await completeChatSession(chat.id, { nowIso: NOW });
		assert.equal(result.ok, true);
		const record = stores.chatStore.getChat(chat.id)!;
		const tail = record.messages.at(-1)!;
		assert.equal(tail.role, "toolResult");
		assert.equal((tail as { toolCallId?: string }).toolCallId, "call_lifecycle_q");
		assert.equal((tail as { details?: { dismissed?: boolean } }).details?.dismissed, true);
		assert.equal(stores.chatStore.listChats().find((c) => c.id === chat.id)?.pendingQuestion, false);
	});

	it("refuses while a turn is running (409) and unknown chats 404", async () => {
		const chat = stores.chatStore.createChat("Busy session");
		beginTurn(chat.id);
		try {
			const busy = await completeChatSession(chat.id, { nowIso: NOW });
			assert.equal(busy.ok, false);
			if (busy.ok) return;
			assert.equal(busy.status, 409);
			assert.equal(busy.code, "turn_in_flight");
			assert.equal(stores.chatStore.getChat(chat.id)!.completedAt, undefined);
		} finally {
			endTurn(chat.id);
		}
		const missing = await completeChatSession("chat_missing", { nowIso: NOW });
		assert.equal(missing.ok, false);
		if (missing.ok) return;
		assert.equal(missing.status, 404);
		assert.equal(missing.code, "not_found");
	});

	it("settles a pending PLUGIN question with the record-level cancellation", async () => {
		const fixture = pluginQuestionFixture();
		const chat = stores.chatStore.createChat("Plugin question finish");
		stores.chatStore.saveMessages(chat.id, [newUserMessage("Teach me"), fixture.message]);
		assert.ok(pendingPluginQuestionOf(stores.chatStore.getChat(chat.id)!.messages));
		assert.equal(hasUnresolvedQuestion(stores.chatStore.getChat(chat.id)!.messages), true);

		const result = await completeChatSession(chat.id, { nowIso: NOW });
		assert.equal(result.ok, true);
		const record = stores.chatStore.getChat(chat.id)!;
		const cancellation = record.messages.at(-1) as { details?: { kind?: string } };
		assert.equal(cancellation.details?.kind, "plugin-question-cancelled");
		assert.equal(pendingPluginQuestionOf(record.messages), undefined);
		assert.equal(hasUnresolvedQuestion(record.messages), false);
		assert.equal(record.completedAt, NOW);
	});

	it("settles a pending PLUGIN problem with the conclude-dismissal pair", async () => {
		const chat = stores.chatStore.createChat("Plugin problem finish", "practice");
		stores.chatStore.saveMessages(chat.id, pluginProblemMessages());
		assert.ok(activeProblemOf(stores.chatStore.getChat(chat.id)!.messages)?.pluginProblem);
		assert.equal((await completeChatSession(chat.id, { nowIso: NOW })).ok, true);
		const record = stores.chatStore.getChat(chat.id)!;
		assert.equal(activeProblemOf(record.messages), null, "the plugin problem is concluded");
		const conclusion = record.messages.at(-1) as { toolName?: string; details?: { outcome?: string } };
		assert.equal(conclusion.toolName, "conclude");
		assert.equal(conclusion.details?.outcome, "dismissed");
	});

	it("refuses when a turn starts during the summary evaluation", async () => {
		const nodeId = "n_lifecycle_mid_summary";
		stores.graphStore.appendScopedNode(scopedNode(nodeId, "Mid summary", ["course_lifecycle_mid"]));
		const chatId = chatWithContext(
			[{ id: nodeId, name: "Mid summary", statement: "S" }],
			[assistantText("Let us begin.")],
		);
		let startedTurn = false;
		const result = await completeChatSession(
			chatId,
			{ summaryText: "The key idea is composition.", nowIso: NOW },
			{
				submitSummary: (async () => {
					beginTurn(chatId);
					startedTurn = true;
					return {
						ok: true,
						recordedEvents: 0,
						nodeIds: [nodeId],
						summaryLength: 30,
						recordedAt: NOW,
						evaluation: { mode: "deterministic", coveredPoints: [], missedPoints: [], followUpPrompt: null },
					};
				}) as never,
			},
		);
		endTurn(chatId);
		assert.equal(startedTurn, true);
		assert.equal(result.ok, false);
		if (result.ok) return;
		assert.equal(result.status, 409);
		assert.equal(result.code, "turn_in_flight");
		assert.equal(stores.chatStore.getChat(chatId)!.completedAt, undefined, "a running session is never marked completed");
	});

	it("does not bump updatedAt while settling a dangling question", async () => {
		const chat = stores.chatStore.createChat("Quiet finish");
		stores.chatStore.saveMessages(chat.id, [{
			id: "a_q",
			role: "assistant",
			content: [{
				type: "toolCall",
				id: "call_q",
				name: "quiz",
				arguments: { question: "Q?", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], correctAnswer: "a", explanation: "e", type: "check", nodeId: "local" },
			}],
			timestamp: Date.now(),
			stopReason: "toolUse",
		} as unknown as LhMessage]);
		const before = stores.chatStore.getChat(chat.id)!.updatedAt;
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal((await completeChatSession(chat.id, { nowIso: NOW })).ok, true);
		assert.equal(stores.chatStore.getChat(chat.id)!.updatedAt, before);
	});
});

describe("reopenChatSession", () => {
	it("clears the completion stamp and keeps the transcript", async () => {
		const chat = stores.chatStore.createChat("Reopen me");
		stores.chatStore.saveMessages(chat.id, [newUserMessage("Hello"), assistantText("Hi")]);
		const completed = await completeChatSession(chat.id, { nowIso: NOW });
		assert.equal(completed.ok, true);
		assert.equal(stores.chatStore.getChat(chat.id)!.completedAt, NOW);

		const reopened = reopenChatSession(chat.id);
		assert.deepEqual(reopened, { ok: true });
		const record = stores.chatStore.getChat(chat.id)!;
		assert.equal(record.completedAt, undefined, "the stamp is deleted, not blanked");
		assert.equal(record.messages.length, 2, "the transcript survives");
		assert.equal(reopenChatSession("chat_missing").ok, false);
	});

	it("the routes expose POST/DELETE with the honest status codes", async () => {
		const chat = stores.chatStore.createChat("Route session");
		stores.chatStore.saveMessages(chat.id, [newUserMessage("Hello"), assistantText("Hi")]);
		const post = await completeRoute(
			new Request("http://test/api/chats/x/complete", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ confidence: 0.5 }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(post.status, 200);
		const body = (await post.json()) as { completedAt: string };
		assert.equal(typeof body.completedAt, "string");

		const bad = await completeRoute(
			new Request("http://test/api/chats/x/complete", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ confidence: 9 }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(bad.status, 400);

		const del = await reopenRoute(new Request("http://test", { method: "DELETE" }), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(del.status, 200);
		assert.equal(stores.chatStore.getChat(chat.id)!.completedAt, undefined);
		const unknown = await reopenRoute(new Request("http://test", { method: "DELETE" }), {
			params: Promise.resolve({ id: "chat_missing" }),
		});
		assert.equal(unknown.status, 404);
	});
});

describe("sending into a completed session", () => {
	it("auto-reopens the record on the next message", async () => {
		const chat = stores.chatStore.createChat("Continue after finish");
		stores.chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
		stores.chatStore.saveMessages(chat.id, [newUserMessage("Teach me"), assistantText("What do you want to learn?")]);
		assert.equal((await completeChatSession(chat.id, { nowIso: NOW })).ok, true);
		assert.equal(stores.chatStore.getChat(chat.id)!.completedAt, NOW);

		const faux = createFauxCore({});
		faux.setResponses([() => fauxAssistantMessage([fauxText("Picking up where we left off.")])]);
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const res = await handleChatRequest(
			new Request("http://test/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "One more thing" } }),
			}),
			(opts) => createTeacherAgent(undefined, { engine, messages: opts.messages }),
		);
		assert.equal(res.status, 200);
		await res.arrayBuffer().catch(() => undefined);
		assert.equal(
			stores.chatStore.getChat(chat.id)!.completedAt,
			undefined,
			"the write-ahead of a fresh message clears the completion stamp",
		);
	});
});

describe("epistemic settlement of plan-local slugs", () => {
	function quizRecord(localNodeId: string, propositions: Array<{ id: string; name: string; statement: string }>) {
		const messages: LhMessage[] = [];
		if (propositions.length > 0) messages.push(newGraphContextMessage(propositions, []) as LhMessage);
		messages.push(
			{
				id: "m_quiz",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_quiz",
						name: "quiz",
						arguments: { question: "Q?", type: "check", nodeId: localNodeId },
					},
				],
					timestamp: Date.now(),
					stopReason: "toolUse",
					api: "faux",
					provider: "synthetic",
					model: "synthetic-test",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				} as LhMessage,
			{
				id: "m_result",
				role: "toolResult",
				toolCallId: "call_quiz",
				toolName: "quiz",
				content: [{ type: "text", text: "{}" }],
				details: { correct: true },
				isError: false,
				timestamp: Date.now(),
			} as LhMessage,
		);
		return { id: "chat_slug", messages, tree: {
			nodes: [{ id: localNodeId, title: "Chain rule" }],
			edges: [],
			version: 1,
		} };
	}

	it("aligns a single graph-context target and never writes the local slug", () => {
		const record = quizRecord("local-chain-rule", [{ id: "n_real", name: "Chain rule", statement: "S" }]);
		const aligned = extractEffectiveChatEpistemicRecords(record, [], [{ id: "n_real", name: "Chain rule" }]);
		assert.equal(aligned.events.length, 1);
		assert.equal(aligned.events[0]!.nodeId, "n_real");

		// Back-compat: without known graph nodes the pure extractor is unchanged.
		const legacy = extractEffectiveChatEpistemicRecords(record, []);
		assert.equal(legacy.events[0]!.nodeId, "local-chain-rule");
	});

	it("skips the write when no honest graph node can be found", () => {
		const record = quizRecord("local-orphan", []);
		const aligned = extractEffectiveChatEpistemicRecords(record, [], [{ id: "n_other", name: "Other" }]);
		assert.equal(aligned.events.length, 0, "a fake slug never pollutes the global ledger");

		// The live sync path reads the same alignment through the graph store.
		const chat = stores.chatStore.createChat("Slug sync");
		stores.chatStore.saveMessages(chat.id, record.messages);
		return syncChatEpistemicEvents(
			{ chatStore: stores.chatStore, graphStore: stores.graphStore, epistemicStore: stores.epistemicStore },
			chat.id,
		).then((res) => {
			assert.equal(res.appendedEvents, 0);
			assert.equal(
				stores.epistemicStore.readEvents().some((ev) => ev.nodeId === "local-orphan"),
				false,
			);
		});
	});

	it("treats an explicitly empty live graph as empty, not as the legacy mode", () => {
		// Review fix: a fresh profile's graph is legitimately []. The old
		// length check conflated that with "the pure extractor was called
		// without graph knowledge" and wrote fake plan slugs to the ledger.
		const record = quizRecord("local-fresh", []);
		assert.equal(extractEffectiveChatEpistemicRecords(record, [], []).events.length, 0);
		// No third argument keeps the pure/legacy contract.
		assert.equal(extractEffectiveChatEpistemicRecords(record, []).events[0]!.nodeId, "local-fresh");
	});

	it("does not name-match outside the session's graph-context targets", () => {
		// Two picks + a plan node whose title equals an unrelated graph node:
		// only the picks are legitimate alignment targets.
		const record = quizRecord("local-intuition", [
			{ id: "n_a", name: "Derivative", statement: "S" },
			{ id: "n_b", name: "Limit", statement: "S" },
		]);
		(record as { tree: { nodes: Array<{ id: string; title: string }> } }).tree.nodes[0]!.title = "Intuition";
		const events = extractEffectiveChatEpistemicRecords(
			record,
			[],
			[
				{ id: "n_a", name: "Derivative" },
				{ id: "n_b", name: "Limit" },
				{ id: "n_unrelated", name: "Intuition" },
			],
		).events;
		assert.equal(events.length, 0, "a graph-wide name collision is not evidence alignment");
	});
});

describe("chapter-started sessions", () => {
	it("POST /api/chats resolves the learning context chapter into the graph-context marker", async () => {
		const nodeId = "n_chapter_target";
		stores.graphStore.appendScopedNode(scopedNode(nodeId, "Eigenvalues", ["course_chapter"]));
		await seedCurriculum("course_chapter", "ch_eigen", [nodeId]);

		const res = await createChatRoute(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title: "Study Eigenvalues",
					learningContext: { courseId: "course_chapter", chapterId: "ch_eigen" },
				}),
			}),
		);
		assert.equal(res.status, 200);
		const { id } = (await res.json()) as { id: string };
		const record = stores.chatStore.getChat(id)!;
		assert.deepEqual(record.learningContext, {
			courseId: "course_chapter",
			chapterId: "ch_eigen",
		});
		const marker = record.messages[0] as Extract<LhMessage, { role: "custom" }>;
		assert.equal(marker.role, "custom");
		assert.equal(marker.customType, "graph-context");
		const props = (marker.details as { propositions: Array<{ id: string; name: string }> }).propositions;
		assert.deepEqual(props.map((p) => p.id), [nodeId]);

		// An unknown chapter is refused before a session exists (no empty chat,
		// no context-free fallback that would lose the chapter).
		const before = stores.chatStore.listChats().length;
		const unknown = await createChatRoute(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title: "Plain",
					learningContext: { courseId: "course_chapter", chapterId: "ch_unknown" },
				}),
			}),
		);
		assert.equal(unknown.status, 400);
		assert.equal(stores.chatStore.listChats().length, before);
	});
});

describe("completed plan statuses", () => {
	const tree = {
		nodes: [
			{ id: "n1", title: "One" },
			{ id: "n2", title: "Two" },
		],
		edges: [],
		version: 1,
	};
	const messages = [
		{
			id: "a1",
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "quiz", arguments: { nodeId: "n1" } }],
			timestamp: 1,
		},
		{
			id: "a2",
			role: "assistant",
			content: [{ type: "toolCall", id: "c2", name: "quiz", arguments: { nodeId: "n2" } }],
			timestamp: 2,
		},
	] as unknown as LhMessage[];

	it("derivePlanStatusesLh collapses the last current into visited when completed", () => {
		const live = derivePlanStatusesLh(tree, messages);
		assert.equal(live.current, "n2");
		assert.deepEqual([...live.visited], ["n1"]);

		const done = derivePlanStatusesLh(tree, messages, { completed: true });
		assert.equal(done.current, null);
		assert.deepEqual([...done.visited].sort(), ["n1", "n2"]);
	});

	it("derivePlanStatuses (parts shape) behaves the same, and default stays byte-identical", () => {
		const parts = messages.map((m) => ({
			parts: [
				{
					type: "tool-quiz",
					state: "input-available",
					input: (m as { content: Array<{ arguments: unknown }> }).content[0]!.arguments,
				},
			],
		}));
		const live = derivePlanStatuses(tree, parts);
		assert.equal(live.current, "n2");
		assert.deepEqual([...live.visited], ["n1"]);
		const done = derivePlanStatuses(tree, parts, { completed: true });
		assert.equal(done.current, null);
		assert.deepEqual([...done.visited].sort(), ["n1", "n2"]);
	});
});

describe("skipProbeToTeaching (the probing fast lane)", () => {
	it("the synthetic probe_done pair is schema-valid and phase-complete", () => {
		const [call, result] = probeSkippedPair("  Chain rule  ");
		assert.equal(call.role, "assistant");
		const block = (call as { content: Array<{ type: string; name: string; arguments: unknown }> }).content[0]!;
		assert.equal(block.type, "toolCall");
		assert.equal(block.name, "probe_done");
		assert.equal(Value.Check(probeDoneInputSchema, block.arguments), true, "passes the SAME schema the tool enforces");
		const assessment = (block.arguments as { assessment: { strands: Array<{ strand: string }> } }).assessment;
		assert.equal(assessment.strands[0]!.strand, "Chain rule", "the topic label is trimmed");
		assert.equal(result.role, "toolResult");
		assert.equal(result.isError, false);
		assert.equal((result as { toolCallId?: string }).toolCallId, (call as unknown as { content: Array<{ id: string }> }).content[0]!.id);
		// The seam the whole state machine reads: a clean pair reads as plan.
		assert.equal(phaseAt3Lh([call, result]), "plan");
	});

	it("cleans a dangling probe question, writes the seam, and queues the handoff", () => {
		const chat = stores.chatStore.createChat("Skip the probe");
		stores.chatStore.saveMessages(chat.id, [
			newUserMessage("Teach me the chain rule"),
			{
				id: "m_probe_q",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_probe_q",
						name: "probe",
						arguments: {
							question: "What is a derivative?",
							options: [{ label: "A rate of change" }, { label: "A sum" }],
							correctAnswer: "A rate of change",
							explanation: "A derivative is an instantaneous rate of change.",
						},
					},
				],
				timestamp: Date.now(),
				stopReason: "toolUse",
				api: "faux",
				provider: "synthetic",
				model: "synthetic-test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			} as LhMessage,
		]);

		const delivered: Array<{ id: string; customType: string }> = [];
		const result = skipProbeToTeaching(chat.id, {
			deliverProbeHandoff: (steer) => {
				delivered.push({ id: steer.id, customType: steer.customType });
			},
		});
		assert.deepEqual(result, { ok: true, alreadyTeaching: false });
		assert.deepEqual(delivered, [{ id: `steer_probe_${chat.id}`, customType: "probe-handoff" }]);

		const record = stores.chatStore.getChat(chat.id)!;
		// The dangling question got its silent dismissal before the seam.
		const questionResult = record.messages.find(
			(m) => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "call_probe_q",
		) as { details?: { dismissed?: boolean } } | undefined;
		assert.equal(questionResult?.details?.dismissed, true);
		assert.equal(phaseAt3Lh(record.messages), "plan");
		assert.equal(
			stores.chatStore.listChats().find((c) => c.id === chat.id)?.pendingQuestion,
			false,
			"no pending question survives the skip",
		);

		// Idempotent: the second call is a no-op that reports the phase.
		const again = skipProbeToTeaching(chat.id, {
			deliverProbeHandoff: () => {
				throw new Error("must not fire twice");
			},
		});
		assert.deepEqual(again, { ok: true, alreadyTeaching: true });
	});

	it("starts an empty session from its title (provider history needs a user turn)", () => {
		const chat = stores.chatStore.createChat("Learn eigenvectors");
		const result = skipProbeToTeaching(chat.id, { deliverProbeHandoff: () => {} });
		assert.deepEqual(result, { ok: true, alreadyTeaching: false });
		const record = stores.chatStore.getChat(chat.id)!;
		assert.equal(record.messages[0]!.role, "user");
		assert.equal(phaseAt3Lh(record.messages), "plan");
	});

	it("refuses a running turn (409) and non-teach sessions (400)", () => {
		const chat = stores.chatStore.createChat("Busy probe");
		beginTurn(chat.id);
		try {
			const busy = skipProbeToTeaching(chat.id, { deliverProbeHandoff: () => {} });
			assert.equal(busy.ok, false);
			if (busy.ok) return;
			assert.equal(busy.status, 409);
			assert.equal(busy.code, "turn_in_flight");
		} finally {
			endTurn(chat.id);
		}
		const practice = stores.chatStore.createChat("Practice only", "practice");
		const refused = skipProbeToTeaching(practice.id, { deliverProbeHandoff: () => {} });
		assert.equal(refused.ok, false);
		if (refused.ok) return;
		assert.equal(refused.status, 400);
		assert.equal(refused.code, "not_teach");
		const missing = skipProbeToTeaching("chat_missing", { deliverProbeHandoff: () => {} });
		assert.equal(missing.ok, false);
		if (missing.ok) return;
		assert.equal(missing.status, 404);
	});

	it("settles a pending PLUGIN question before queuing the handoff", () => {
		const fixture = pluginQuestionFixture();
		const chat = stores.chatStore.createChat("Skip with plugin question");
		stores.chatStore.saveMessages(chat.id, [newUserMessage("Teach me"), fixture.message]);
		const delivered: string[] = [];
		const result = skipProbeToTeaching(chat.id, { deliverProbeHandoff: (steer) => delivered.push(steer.id) });
		assert.deepEqual(result, { ok: true, alreadyTeaching: false });
		assert.equal(delivered.length, 1);
		const record = stores.chatStore.getChat(chat.id)!;
		assert.equal(pendingPluginQuestionOf(record.messages), undefined);
		assert.equal(hasUnresolvedQuestion(record.messages), false);
		assert.equal(phaseAt3Lh(record.messages), "plan");
	});

	it("the route maps the outcomes", async () => {
		// An already-concluded session: the route's 200 shape without firing a
		// real wake (the wake delivery itself is pinned at the service seam).
		const chat = stores.chatStore.createChat("Skip route");
		stores.chatStore.saveMessages(chat.id, [...probeSkippedPair("Skip route")]);
		const res = await skipProbeRoute.POST(new Request("http://test", { method: "POST" }), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as { ok: boolean; alreadyTeaching: boolean };
		assert.equal(body.ok, true);
		assert.equal(body.alreadyTeaching, true);
		const unknown = await skipProbeRoute.POST(new Request("http://test", { method: "POST" }), {
			params: Promise.resolve({ id: "chat_missing" }),
		});
		assert.equal(unknown.status, 404);
	});
});

describe("tombstone resolution factory (review perf fix)", () => {
	it("matches resolveTombstoneChain across merge, split and cycle entries", () => {
		const tombstones = [
			{ id: "t1", kind: "merge_into" as const, fromIds: ["old-a", "old-b"], toId: "mid", reason: "merge", createdAt: "2026-01-01T00:00:00.000Z" },
			{ id: "t2", kind: "merge_into" as const, fromIds: ["mid"], toId: "final", reason: "merge", createdAt: "2026-01-01T00:00:00.000Z" },
			{ id: "t3", kind: "split_into" as const, fromId: "split", coreId: "final", deltaId: "delta", reason: "split", createdAt: "2026-01-01T00:00:00.000Z" },
		];
		const resolve = createTombstoneChainResolver(tombstones);
		for (const id of ["old-a", "old-b", "mid", "final", "split", "delta", "unknown"]) {
			assert.equal(resolve(id), resolveTombstoneChain(id, tombstones), id);
		}
		// Empty snapshots are the identity.
		const identity = createTombstoneChainResolver([]);
		assert.equal(identity("anything"), "anything");
	});
});
