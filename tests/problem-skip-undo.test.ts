/**
 * UNDO SKIP for a standard practice problem: append-only retraction before
 * the learner's next input, robust reload/stale/turn handling, and no reopen
 * of settled or plugin problems.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type FauxResponseFactory,
	type FauxResponseStep,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
	activeProblemOf,
	activeProblemOccurrenceOf,
	asAgentMessages,
	concludedByDismissalPair,
	newProblemDismissalUndoneMarker,
	newProblemDismissedMarker,
	newThinkingMessage,
	newUserMessage,
	pendingProblemDismissalOf,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	problemDismissalUndoTargetOf,
	toLlmMessages,
	type LhMessage,
} from "../src/core/native-messages.ts";
import { serializeForSummary } from "../src/core/compaction.ts";
import {
	dismissAppends,
	inputAppends,
	parseUndoProblemDismissalInput,
	undoProblemDismissalAppends,
} from "../src/core/input-events.ts";
import { projectView } from "../src/core/view.ts";
import { projectSessionEvidence } from "../src/core/session-evidence.ts";
import { SessionModel } from "../components/session-core.ts";
import { dismissedPractice, pluginPractice } from "./helpers/session-query-fixtures.ts";

// Isolate server/storage imports from the real data directory (and set the
// BYOK presence-gate key before any config-loading module evaluates).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-problem-undo-"));
process.env.LH_DATA_DIR = TMP;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { chatStore } = await import("../src/store/chats.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const dismissRoute = await import("../app/api/chats/[id]/dismiss/route.ts");
const undoRoute = await import("../app/api/chats/[id]/undo-skip/route.ts");

after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

const STAMPS = {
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
} as const;

function problemPose(callId = "call_p1", statement = "Show that…"): LhMessage[] {
	const assistant: LhMessage & AssistantMessage = {
		id: `msg_a_${callId}`,
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: callId,
				name: PRACTICE_PROBLEM_TOOL,
				arguments: { statement, mode: "recall", modelSolution: statement },
			},
		],
		timestamp: 1,
		...STAMPS,
	};
	const ack: LhMessage & ToolResultMessage = {
		id: `msg_r_${callId}`,
		role: "toolResult",
		toolCallId: callId,
		toolName: PRACTICE_PROBLEM_TOOL,
		content: [{ type: "text", text: "Problem posed — the turn ends here." }],
		details: null,
		isError: false,
		timestamp: 2,
	};
	return [assistant, ack];
}

function solvedConclude(callId = "call_c1"): LhMessage[] {
	return [
		{
			id: `msg_ca_${callId}`,
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: PRACTICE_CONCLUDE_TOOL,
					arguments: {
						outcome: "solved",
						verdict: "Clean proof.",
						rung: null,
						missClass: null,
						retest: false,
					},
				},
			],
			timestamp: 3,
			...STAMPS,
		},
		{
			id: `msg_cr_${callId}`,
			role: "toolResult",
			toolCallId: callId,
			toolName: PRACTICE_CONCLUDE_TOOL,
			content: [{ type: "text", text: "Problem concluded." }],
			details: null,
			isError: false,
			timestamp: 4,
		},
	];
}

function chatWithPose(title: string, callId = "call_p1") {
	const chat = chatStore.createChat(title, "practice");
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	chatStore.saveMessages(chat.id, problemPose(callId));
	return chat;
}

function request(chatId: string, input: unknown): Request {
	return new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
}

async function drainTurn(
	req: Request,
	factory: Parameters<typeof handleChatRequest>[1],
): Promise<void> {
	const cloned = req.clone();
	const ack = await handleChatRequest(req, factory);
	if (ack.status !== 200) {
		assert.fail(`expected 200 ack, got ${ack.status}: ${await ack.text()}`);
	}
	const { chatId } = (await cloned.json()) as { chatId: string };
	const handle = runningTurn(chatId);
	if (!handle) return;
	await new Response(handle.subscribe()).text();
}

function practiceFactory(chatId: string, engine: PiEngine): Parameters<typeof handleChatRequest>[1] {
	return (opts) => createPracticeAgent({ chatId, chatStore }, { engine, messages: opts.messages });
}

function scripted(steps: FauxResponseStep[]): { engine: PiEngine; calls: string[] } {
	const calls: string[] = [];
	const faux = createFauxCore({});
	const wrap = (step: FauxResponseStep) =>
		async (context: TranscriptContext): Promise<AssistantMessage> => {
			calls.push(
				context.messages
					.map((m) => JSON.stringify((m as { content?: unknown }).content))
					.join("\n"),
			);
			return typeof step === "function"
				? await (step as FauxResponseFactory)(context, undefined, undefined as never, undefined as never)
				: step;
		};
	faux.setResponses(steps.map(wrap));
	return { engine: { model: faux.getModel(), streamFn: faux.streamSimple }, calls };
}

function postDismiss(chatId: string, problemCallId: string) {
	return dismissRoute.POST(
		new Request(`http://test/api/chats/${chatId}/dismiss`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ input: { type: "dismiss-problem", problemCallId } }),
		}),
		{ params: Promise.resolve({ id: chatId }) },
	);
}

function postUndo(chatId: string, input: unknown) {
	return undoRoute.POST(
		new Request(`http://test/api/chats/${chatId}/undo-skip`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ input }),
		}),
		{ params: Promise.resolve({ id: chatId }) },
	);
}

// ── pure folds + input appends ───────────────────────────────────────────────

describe("problem skip undo — pure folds", () => {
	it("appends a clear retraction while preserving the original dismissal marker", () => {
		const posed = problemPose();
		const dismissed = [...posed, ...dismissAppends({ messages: posed }, { type: "dismiss-problem", problemCallId: "call_p1" })];
		assert.equal(activeProblemOf(dismissed), null);
		assert.equal(pendingProblemDismissalOf(dismissed), "call_p1");
		assert.deepEqual(problemDismissalUndoTargetOf(posed), null);
		assert.deepEqual(problemDismissalUndoTargetOf(dismissed), {
			problemCallId: "call_p1",
			input: { statement: "Show that…", mode: "recall", modelSolution: "Show that…" },
		});

		const input = parseUndoProblemDismissalInput({ type: "undo-problem-dismissal", problemCallId: "call_p1" });
		const appends = undoProblemDismissalAppends({ messages: dismissed }, input);
		assert.equal(appends.length, 1);
		assert.equal((appends[0] as { customType?: string }).customType, "problem-dismissal-undone");
		const restored = [...dismissed, ...appends];
		assert.deepEqual(restored.slice(0, dismissed.length), dismissed, "original records stay untouched");
		assert.equal(activeProblemOf(restored)?.toolCallId, "call_p1");
		assert.equal(activeProblemOccurrenceOf(restored)?.toolCallId, "call_p1");
		assert.equal(pendingProblemDismissalOf(restored), null);
		assert.deepEqual(problemDismissalUndoTargetOf(restored), null);
	});

	it("undo then thinking answers the restored problem with no synthesized dismissal pair", () => {
		const posed = problemPose();
		const dismissed = [...posed, newProblemDismissedMarker("call_p1")];
		const restored = [...dismissed, newProblemDismissalUndoneMarker("call_p1")];
		const appends = inputAppends({ messages: restored, kind: "practice" }, {
			type: "thinking",
			problemCallId: "call_p1",
			text: "My actual attempt.",
		});
		assert.equal(appends.length, 1);
		assert.equal((appends[0] as { customType?: string }).customType, "practice-thinking");
		assert.equal((appends[0] as { details?: { problemCallId?: string } }).details?.problemCallId, "call_p1");
	});

	it("without undo, the next input synthesizes the dismissal pair and closes the window", () => {
		const dismissed = [...problemPose(), newProblemDismissedMarker("call_p1")];
		const appends = inputAppends({ messages: dismissed, kind: "practice" }, { type: "text", text: "something else" });
		assert.equal(appends.length, 3);
		assert.equal((appends[0] as { provider?: string }).provider, "synthetic");
		assert.equal((appends[0] as { role?: string }).role, "assistant");
		const afterNext = [...dismissed, ...appends];
		assert.equal(problemDismissalUndoTargetOf(afterNext), null);
		assert.equal(pendingProblemDismissalOf(afterNext), null);
		assert.throws(
			() => undoProblemDismissalAppends({ messages: afterNext }, { type: "undo-problem-dismissal", problemCallId: "call_p1" }),
			/no longer be undone/,
		);
		// The optimistic next input (before the server's synthesized pair lands)
		// also closes the window immediately.
		assert.equal(problemDismissalUndoTargetOf([...dismissed, newUserMessage("next")]), null);
	});

	it("a second skip can be undone again; stale/wrong ids cannot", () => {
		const first = [...problemPose(), newProblemDismissedMarker("call_p1"), newProblemDismissalUndoneMarker("call_p1")];
		const second = [...first, newProblemDismissedMarker("call_p1")];
		assert.equal(problemDismissalUndoTargetOf(second)?.problemCallId, "call_p1");
		assert.equal(problemDismissalUndoTargetOf([...second, newProblemDismissalUndoneMarker("call_p1")]), null);
		assert.throws(
			() => undoProblemDismissalAppends({ messages: second }, { type: "undo-problem-dismissal", problemCallId: "call_ghost" }),
			/no longer be undone/,
		);
		assert.throws(() => parseUndoProblemDismissalInput({ type: "undo-problem-dismissal" }), /requires problemCallId/);
	});

	it("never reopens a settled problem, a plugin problem, or a dangling pose", () => {
		const settled = [...problemPose(), ...solvedConclude(), newProblemDismissedMarker("call_p1")];
		assert.equal(problemDismissalUndoTargetOf(settled), null);
		assert.throws(
			() => undoProblemDismissalAppends({ messages: settled }, { type: "undo-problem-dismissal", problemCallId: "call_p1" }),
			/no longer be undone/,
		);

		const plugin = [...pluginPractice.messages, newProblemDismissedMarker("call_draw")];
		assert.equal(problemDismissalUndoTargetOf(plugin), null);
		assert.throws(
			() => undoProblemDismissalAppends({ messages: plugin }, { type: "undo-problem-dismissal", problemCallId: "call_draw" }),
			/no longer be undone/,
		);

		const dangling = [problemPose()[0]!, newProblemDismissedMarker("call_p1")];
		assert.equal(problemDismissalUndoTargetOf(dangling), null);
	});

	it("model projection and compaction keep both markers UI-only", () => {
		const messages = [
			...problemPose(),
			newProblemDismissedMarker("call_p1"),
			newProblemDismissalUndoneMarker("call_p1"),
			newThinkingMessage("call_p1", "attempt"),
		];
		const wire = toLlmMessages(asAgentMessages(messages));
		assert.deepEqual(wire.map((m) => m.role), ["assistant", "toolResult", "user"]);
		assert.doesNotMatch(JSON.stringify(wire), /problem-dismissed|problem-dismissal-undone|dismissed/);
		assert.equal(
			serializeForSummary(messages),
			serializeForSummary([...problemPose(), newThinkingMessage("call_p1", "attempt")]),
			"skip and retraction markers add no summary noise",
		);
		const view = projectView(messages);
		assert.ok(view.some((m) => m.role === "assistant" && m.parts.some((p) => p.type === "tool-problem")));
		assert.equal(view.some((m) => m.parts.some((p) => p.type.includes("problem-dismiss"))), false);
	});

	it("session evidence retracts a dismissed outcome and keeps the pose for later work/conclusion", () => {
		const restarted = [
			...dismissedPractice.messages,
			newProblemDismissalUndoneMarker("call_problem_skipped"),
			newThinkingMessage("call_problem_skipped", "New working trace."),
			...solvedConclude("call_conclude_after_undo"),
		];
		const evidence = projectSessionEvidence({ ...dismissedPractice, messages: restarted });
		assert.ok(evidence);
		assert.equal(evidence.events.some((e) => e.dismissed === true), false);
		assert.equal(evidence.events.at(-1)?.outcome, "solved");
		assert.equal(evidence.events.at(-1)?.pose?.messageId, "msg_skipped_problem");
		assert.equal(evidence.events.filter((e) => e.kind === "work").length, 2);
	});

	it("one dismissed pair still records the skip when no undo follows", () => {
		const withPair = [...dismissedPractice.messages, ...concludedByDismissalPair("call_problem_skipped")];
		const evidence = projectSessionEvidence({ ...dismissedPractice, messages: withPair });
		assert.ok(evidence);
		assert.equal(evidence.events.filter((e) => e.outcome === "dismissed").length, 1);
	});
});

// ── SessionModel: optimistic retraction, reload, failure, active turn ────────

describe("SessionModel undo skip", () => {
	const dismissed = [...problemPose(), newProblemDismissedMarker("call_p1")];

	it("hides the active problem after skip, restores it optimistically on undo, and works after reload", async () => {
		const records: string[] = [];
		const m = new SessionModel({
			chatId: "chat_undo_model",
			initialMessages: dismissed,
			fetch: async (url, init) => {
				records.push(`${String(url)} ${String(init?.body ?? "")}`);
				return Response.json({ ok: true });
			},
		});
		assert.equal(activeProblemOf(m.getState().nativeMessages), null, "skipped problem is not active");
		assert.equal(problemDismissalUndoTargetOf(m.getState().nativeMessages)?.problemCallId, "call_p1");
		await m.undoProblemDismissal("call_p1");
		const restored = m.getState().nativeMessages;
		assert.equal(activeProblemOf(restored)?.toolCallId, "call_p1", "problem is visible/active again");
		assert.equal(problemDismissalUndoTargetOf(restored), null, "undo notice retires after retraction");
		assert.match(records[0]!, /\/api\/chats\/chat_undo_model\/undo-skip/);
		assert.match(records[0]!, /"type":"undo-problem-dismissal"/);
	});

	it("a stale 400 removes only the optimistic retraction, keeps the original skip, and surfaces the error", async () => {
		const m = new SessionModel({
			chatId: "chat_undo_stale",
			initialMessages: dismissed,
			fetch: async () => Response.json({ error: "This skipped problem can no longer be undone. Refresh the session." }, { status: 400 }),
		});
		await m.undoProblemDismissal("call_p1");
		assert.equal(activeProblemOf(m.getState().nativeMessages), null);
		assert.equal(problemDismissalUndoTargetOf(m.getState().nativeMessages)?.problemCallId, "call_p1");
		assert.match(m.getState().error?.message ?? "", /no longer be undone/);
		assert.ok(m.getState().nativeMessages.some((message) => (message as { customType?: string }).customType === "problem-dismissed"));
	});

	it("waits out a 409 turn-in-flight response and retries against current truth", async () => {
		let posts = 0;
		let jobs = 0;
		const m = new SessionModel({
			chatId: "chat_undo_turn",
			initialMessages: dismissed,
			pollMs: 0,
			waitMaxMs: 1000,
			fetch: async (url) => {
				const value = String(url);
				if (value.endsWith("/undo-skip")) {
					posts++;
					return posts === 1
						? Response.json({ error: "Wait for the current response to finish.", code: "turn_in_flight" }, { status: 409 })
						: Response.json({ ok: true });
				}
				if (value.startsWith("/api/jobs")) {
					jobs++;
					return Response.json({ turnInFlight: jobs === 1 });
				}
				throw new Error(`unexpected fetch: ${value}`);
			},
		});
		await m.undoProblemDismissal("call_p1");
		assert.equal(posts, 2, "retried after settle");
		assert.ok(jobs >= 2, "polled turn liveness until idle");
		assert.equal(activeProblemOf(m.getState().nativeMessages)?.toolCallId, "call_p1");
		assert.equal(m.getState().error, null);
	});

	it("skips a standard problem while its own turn is streaming; plugin skips keep their existing gate", async () => {
		let releaseChat!: (response: Response) => void;
		const posts: string[] = [];
		const m = new SessionModel({
			chatId: "chat_busy_skip",
			initialMessages: problemPose(),
			fetch: async (url) => {
				const value = String(url);
				if (value === "/api/chat") {
					posts.push("chat");
					return new Promise<Response>((resolve) => { releaseChat = resolve; });
				}
				if (value.endsWith("/dismiss")) {
					posts.push("dismiss");
					return Response.json({ ok: true });
				}
				throw new Error(`unexpected fetch: ${value}`);
			},
		});
		const sending = m.send({ type: "text", text: "working" });
		await m.dismissProblem("call_p1");
		assert.ok(posts.includes("dismiss"), "the standard problem skip is not swallowed mid-turn");
		assert.equal(activeProblemOf(m.getState().nativeMessages), null);
		assert.equal(problemDismissalUndoTargetOf(m.getState().nativeMessages)?.problemCallId, "call_p1");
		releaseChat(new Response("busy", { status: 500 }));
		await sending;

		let releasePluginChat!: (response: Response) => void;
		const pluginPosts: string[] = [];
		const pluginModel = new SessionModel({
			chatId: "chat_busy_plugin_skip",
			initialMessages: pluginPractice.messages,
			fetch: async (url) => {
				const value = String(url);
				if (value === "/api/chat") {
					pluginPosts.push("chat");
					return new Promise<Response>((resolve) => { releasePluginChat = resolve; });
				}
				if (value.endsWith("/dismiss")) pluginPosts.push("dismiss");
				throw new Error(`unexpected fetch: ${value}`);
			},
		});
		const pluginSending = pluginModel.send({ type: "text", text: "working" });
		await pluginModel.dismissProblem("call_draw");
		assert.equal(pluginPosts.includes("dismiss"), false, "plugin problem keeps its existing mid-turn gate");
		assert.equal(problemDismissalUndoTargetOf(pluginModel.getState().nativeMessages), null);
		releasePluginChat(new Response("busy", { status: 500 }));
		await pluginSending;
	});

	it("next input closes the undo target immediately in the model record", () => {
		const nextRecord = [...dismissed, newUserMessage("next message")];
		assert.equal(problemDismissalUndoTargetOf(nextRecord), null);
		const m = new SessionModel({ chatId: "chat_undo_next", initialMessages: dismissed });
		m.setMessages(nextRecord);
		assert.equal(problemDismissalUndoTargetOf(m.getState().nativeMessages), null);
		assert.equal(activeProblemOf(m.getState().nativeMessages), null);
	});
});

// ── route + full practice flow ───────────────────────────────────────────────

describe("undo-skip route and practice flow", () => {
	it("persists the retraction append-only, restores problem visibility, and lets the answer run", async () => {
		const chat = chatWithPose("Undo skip flow", "call-u");
		const beforeDismiss = chatStore.getChat(chat.id)!.messages;
		assert.equal((await postDismiss(chat.id, "call-u")).status, 200);
		const dismissed = chatStore.getChat(chat.id)!.messages;
		assert.equal(activeProblemOf(dismissed), null);
		assert.equal(problemDismissalUndoTargetOf(dismissed)?.problemCallId, "call-u");

		const undo = await postUndo(chat.id, { type: "undo-problem-dismissal", problemCallId: "call-u" });
		assert.equal(undo.status, 200);
		assert.deepEqual(await undo.json(), { ok: true });
		const restored = chatStore.getChat(chat.id)!.messages;
		assert.deepEqual(restored.slice(0, dismissed.length), dismissed, "original records preserved");
		assert.deepEqual(restored.slice(0, beforeDismiss.length), beforeDismiss);
		const marker = restored.at(-1) as { customType?: string; details?: { problemCallId?: string } };
		assert.equal(marker.customType, "problem-dismissal-undone");
		assert.equal(marker.details?.problemCallId, "call-u");
		assert.equal(activeProblemOf(restored)?.toolCallId, "call-u");
		assert.equal(problemDismissalUndoTargetOf(restored), null);

		// Undo then answer: the thinking turn carries no synthesized dismissal
		// pair, and the model sees the actual submission.
		const CONCLUSION = {
			outcome: "solved",
			verdict: "Clean proof.",
			rung: null,
			missClass: null,
			retest: false,
		} as const;
		const { engine, calls } = scripted([
			() =>
				fauxAssistantMessage([fauxToolCall("conclude", CONCLUSION, { id: "call-conc-u" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxText("Clean proof.")]),
		]);
		const factory = practiceFactory(chat.id, engine);
		await drainTurn(request(chat.id, { type: "thinking", problemCallId: "call-u", text: "My restored answer." }), factory);
		const answered = chatStore.getChat(chat.id)!.messages;
		assert.ok(answered.some((m) => (m as { customType?: string }).customType === "problem-dismissed"), "original skip kept");
		assert.ok(answered.some((m) => (m as { customType?: string }).customType === "problem-dismissal-undone"));
		assert.equal(answered.some((m) => (m as { toolCallId?: string }).toolCallId === "call_conc_call-u"), false);
		assert.ok(answered.some((m) => (m as { customType?: string }).customType === "practice-thinking"));
		assert.equal(activeProblemOf(answered), null, "the solved conclusion settles it");
		assert.match(calls.at(-1) ?? "", /Your thinking:/);
		assert.match(calls.at(-1) ?? "", /My restored answer\./);
	});

	it("skip without undo synthesizes the dismissal pair and refuses a stale undo", async () => {
		const chat = chatWithPose("Skip without undo", "call-p");
		assert.equal((await postDismiss(chat.id, "call-p")).status, 200);
		const { engine, calls } = scripted([() => fauxAssistantMessage([fauxText("Dropped. Something else?")])]);
		const factory = practiceFactory(chat.id, engine);
		await drainTurn(request(chat.id, { type: "text", text: "something easier" }), factory);
		const after = chatStore.getChat(chat.id)!.messages;
		assert.ok(after.some((m) => (m as { role?: string; toolCallId?: string }).toolCallId === "call_conc_call-p"));
		assert.ok(after.some((m) => (m as { customType?: string }).customType === "problem-dismissed"));
		assert.match(calls.at(-1) ?? "", /dismissed/);
		assert.equal(problemDismissalUndoTargetOf(after), null);

		const beforeStale = chatStore.getChat(chat.id)!.messages;
		const stale = await postUndo(chat.id, { type: "undo-problem-dismissal", problemCallId: "call-p" });
		assert.equal(stale.status, 400);
		assert.match(((await stale.json()) as { error: string }).error, /no longer be undone/);
		assert.deepEqual(chatStore.getChat(chat.id)!.messages, beforeStale, "stale undo never rewrites the record");
	});

	it("reports 409 while a turn owns the record, then succeeds after settle", async () => {
		const chat = chatWithPose("Undo active turn", "call-t");
		assert.equal((await postDismiss(chat.id, "call-t")).status, 200);
		const marked = chatStore.getChat(chat.id)!.messages;
		beginTurn(chat.id);
		try {
			const busy = await postUndo(chat.id, { type: "undo-problem-dismissal", problemCallId: "call-t" });
			assert.equal(busy.status, 409);
			assert.equal(((await busy.json()) as { code: string }).code, "turn_in_flight");
			assert.deepEqual(chatStore.getChat(chat.id)!.messages, marked);
		} finally {
			endTurn(chat.id);
		}
		assert.equal((await postUndo(chat.id, { type: "undo-problem-dismissal", problemCallId: "call-t" })).status, 200);
		assert.equal(activeProblemOf(chatStore.getChat(chat.id)!.messages)?.toolCallId, "call-t");
	});

	it("rejects settled problems, plugin problems and malformed bodies without touching records", async () => {
		// A stale dismissal marker on an already-concluded problem must not reopen it.
		const settledChat = chatStore.createChat("Settled undo refusal", "practice");
		const settled = [...problemPose("call-s"), ...solvedConclude("call-sc"), newProblemDismissedMarker("call-s")];
		chatStore.saveMessages(settledChat.id, settled);
		const settledRes = await postUndo(settledChat.id, { type: "undo-problem-dismissal", problemCallId: "call-s" });
		assert.equal(settledRes.status, 400);
		assert.deepEqual(chatStore.getChat(settledChat.id)!.messages, settled);

		// Plugin problem dismissal stays silent and cannot be undone.
		const pluginChat = chatStore.createChat("Plugin undo refusal", "practice");
		chatStore.saveMessages(pluginChat.id, pluginPractice.messages);
		assert.equal((await postDismiss(pluginChat.id, "call_draw")).status, 200);
		const pluginDismissed = chatStore.getChat(pluginChat.id)!.messages;
		const pluginRes = await postUndo(pluginChat.id, { type: "undo-problem-dismissal", problemCallId: "call_draw" });
		assert.equal(pluginRes.status, 400);
		assert.deepEqual(chatStore.getChat(pluginChat.id)!.messages, pluginDismissed);

		// Malformed body/type validation.
		const badChat = chatWithPose("Bad undo body", "call-b");
		assert.equal((await postDismiss(badChat.id, "call-b")).status, 200);
		const beforeBad = chatStore.getChat(badChat.id)!.messages;
		assert.equal((await postUndo(badChat.id, { type: "dismiss-problem", problemCallId: "call-b" })).status, 400);
		assert.equal((await postUndo(badChat.id, { type: "undo-problem-dismissal" })).status, 400);
		assert.deepEqual(chatStore.getChat(badChat.id)!.messages, beforeBad);
	});
});
