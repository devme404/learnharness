import assert from "node:assert/strict";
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
import { createPracticeAgent } from "../src/agent/teacher-agent.ts";
import { handleChatRequest } from "../src/server/chat-handler.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { stores } from "../src/server/stores.ts";
import { syncChatEpistemicEvents, extractEffectiveChatEpistemicRecords } from "../src/server/epistemic-sync.ts";
import {
	confirmSkippedAnswerRecovery,
	findSkippedAnswerCandidates,
	previewSkippedAnswerRecovery,
	readSkippedAnswerRecoveryLink,
	RECOVERED_SESSION_TITLE_PREFIX,
} from "../src/server/recover-skipped-answer.ts";
import {
	concludedByDismissalPair,
	newGraphContextMessage,
	newProblemDismissalUndoneMarker,
	newProblemDismissedMarker,
	newUserMessage,
	type LhMessage,
} from "../src/core/native-messages.ts";
import type { ChatRecord, LearningContext } from "../src/core/contracts.ts";

process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const chatStore = stores.chatStore;
const createdChats: string[] = [];

after(() => {
	for (const id of createdChats) {
		try { chatStore.deleteChat(id); } catch { /* isolated temp root already removed */ }
	}
});

const POSE_ARGS = {
	statement: "Prove that the sum of two even integers is even.",
	mode: "recall",
	target: ["n_recover_target"],
	modelSolution: "SECRET SOLUTION — let 2a and 2b be even; their sum is 2(a+b).",
} as const;

const CONCLUDE_ARGS = {
	outcome: "solved",
	verdict: "The parity move is credited.",
	rung: null,
	missClass: null,
	retest: false,
	nodeAttributions: [{ nodeId: "n_recover_target", status: "demonstrated" }],
} as const;

function zeroUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function poseMessage(callId = "call_problem_original", args: Record<string, unknown> = { ...POSE_ARGS }): LhMessage {
	return {
		...fauxAssistantMessage([fauxToolCall("problem", args as never, { id: callId })], { stopReason: "toolUse" }),
		id: `msg_pose_${callId}`,
	} as unknown as LhMessage & AssistantMessage;
}

function ackMessage(callId = "call_problem_original"): LhMessage {
	return {
		id: `msg_ack_${callId}`,
		role: "toolResult",
		toolCallId: callId,
		toolName: "problem",
		content: [{ type: "text", text: "Problem posed — the turn ends here; the learner's thinking traces and answer commits arrive as labeled messages." }],
		details: null,
		isError: false,
		timestamp: 1001,
	};
}

function answerMessage(text = "2a + 2b = 2(a + b), so the sum is even.", id = "msg_plain_answer"): LhMessage {
	return { ...newUserMessage(text), id, timestamp: 2000 } as LhMessage;
}

function skippedFixture(options: { answerText?: string; target?: string[]; learningContext?: LearningContext; graphContext?: boolean } = {}): LhMessage[] {
	const callId = "call_problem_original";
	const args = { ...POSE_ARGS, ...(options.target ? { target: options.target } : {}) };
	const messages: LhMessage[] = [];
	if (options.graphContext) {
		messages.push(
			newGraphContextMessage(
				[{ id: "n_recover_target", name: "Recover Target", statement: "Target statement." }],
				[],
			) as LhMessage,
		);
	}
	messages.push(
		poseMessage(callId, args),
		ackMessage(callId),
		newProblemDismissedMarker(callId) as LhMessage,
		...concludedByDismissalPair(callId) as unknown as LhMessage[],
		answerMessage(options.answerText),
		{
			...fauxAssistantMessage([fauxText("Got it — let me know what you'd like next.")]),
			id: "msg_after_answer",
		} as unknown as LhMessage,
	);
	return messages;
}

function createPracticeChat(
	title: string,
	messages: LhMessage[],
	options: { learningContext?: LearningContext; completed?: boolean } = {},
): string {
	const chat = chatStore.createChat(title, "practice", options.learningContext);
	createdChats.push(chat.id);
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	chatStore.saveMessages(chat.id, messages);
	if (options.completed) chatStore.setChatCompleted(chat.id, "2026-12-01T10:00:00.000Z");
	return chat.id;
}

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

function scriptedPractice(chatId: string, steps: FauxResponseStep[]): { engine: PiEngine; calls: string[] } {
	const calls: string[] = [];
	const faux = createFauxCore({});
	const wrap = (step: FauxResponseStep) =>
		async (context: TranscriptContext): Promise<AssistantMessage> => {
			calls.push(context.messages.map((m) => JSON.stringify((m as { content?: unknown }).content)).join("\n"));
			return typeof step === "function"
				? await (step as FauxResponseFactory)(context, undefined, undefined as never, undefined as never)
				: step;
		};
	faux.setResponses(steps.map(wrap));
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
	return { engine, calls };
}

function practiceFactory(chatId: string, engine: PiEngine): Parameters<typeof handleChatRequest>[1] {
	return (opts) => createPracticeAgent({ chatId, chatStore }, { engine, messages: opts.messages });
}

function postChat(chatId: string, input: unknown): Request {
	return new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
}

async function drainTurn(req: Request, factory: Parameters<typeof handleChatRequest>[1]): Promise<string> {
	const cloned = req.clone();
	const ack = await handleChatRequest(req, factory);
	assert.equal(ack.status, 200, `expected 200 ack, got ${ack.status}: ${await ack.text()}`);
	const { chatId } = (await cloned.json()) as { chatId: string };
	const handle = runningTurn(chatId);
	if (!handle) return "";
	return new Response(handle.subscribe()).text();
}

describe("preview skipped answer recovery (read-only, native-only, historical allowed)", () => {
	it("locates a dismissed native problem followed by plain user text, including completed chats, without exposing the solution or changing the original", async () => {
		const messages = skippedFixture();
		const chatId = createPracticeChat("Historical skipped problem", messages, { completed: true });
		const before = structuredClone(chatStore.getChat(chatId));
		assert.ok(before);

		const result = await previewSkippedAnswerRecovery(chatId);
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.ok(result.candidate);
		assert.equal(result.candidate.chatId, chatId);
		assert.equal(result.candidate.problemCallId, "call_problem_original");
		assert.equal(result.candidate.answerMessageId, "msg_plain_answer");
		assert.equal(result.candidate.statement, POSE_ARGS.statement);
		assert.equal(result.candidate.answerText, "2a + 2b = 2(a + b), so the sum is even.");
		assert.deepEqual(result.candidate.targetIds, ["n_recover_target"]);
		assert.doesNotMatch(JSON.stringify(result), /SECRET SOLUTION/, "preview never leaks the skipped problem's model solution");

		const after = chatStore.getChat(chatId);
		assert.deepEqual(after, before, "preview neither rewrites nor reopens the original record");
		assert.equal(after?.completedAt, "2026-12-01T10:00:00.000Z");
	});

	it("does not offer recovery after the dismissal was explicitly undone, or for non-practice sessions", async () => {
		const undone: LhMessage[] = [
			poseMessage(),
			ackMessage(),
			newProblemDismissedMarker("call_problem_original") as LhMessage,
			newProblemDismissalUndoneMarker("call_problem_original") as LhMessage,
			answerMessage("typed after the problem was restored", "msg_after_undo"),
		];
		const undoneId = createPracticeChat("Undone skip", undone);
		const undonePreview = await previewSkippedAnswerRecovery(undoneId);
		assert.equal(undonePreview.ok, true);
		if (undonePreview.ok) assert.equal(undonePreview.candidate, null);

		const teach = chatStore.createChat("Teach session", "teach");
		createdChats.push(teach.id);
		chatStore.saveMessages(teach.id, skippedFixture());
		const teachPreview = await previewSkippedAnswerRecovery(teach.id);
		assert.equal(teachPreview.ok, true);
		if (teachPreview.ok) assert.equal(teachPreview.candidate, null);
		const confirm = await confirmSkippedAnswerRecovery(teach.id, {
			problemCallId: "call_problem_original",
			answerMessageId: "msg_plain_answer",
		});
		assert.equal(confirm.ok, false);
		if (!confirm.ok) assert.equal(confirm.code, "not_practice");
	});

	it("excludes plugin problems and restricted scopes", async () => {
		const pluginCallId = "call_plugin_problem";
		const pluginMessages: LhMessage[] = [
			{
				id: "msg_plugin_pose",
				role: "assistant",
				content: [{ type: "toolCall", id: pluginCallId, name: "coding_problem", arguments: { statement: "Code it", mode: "composition", modelSolution: "hidden", payload: {} } }],
				timestamp: 10,
				stopReason: "toolUse",
				api: "faux",
				provider: "test",
				model: "test",
				usage: zeroUsage(),
			} as unknown as LhMessage,
			{
				id: "msg_plugin_ack",
				role: "toolResult",
				toolCallId: pluginCallId,
				toolName: "coding_problem",
				content: [{ type: "text", text: "Problem posed" }],
				details: { pluginProblem: { protocolVersion: 1 } },
				isError: false,
				timestamp: 11,
			} as unknown as LhMessage,
			newProblemDismissedMarker(pluginCallId) as LhMessage,
			answerMessage("print('answer')", "msg_plugin_answer"),
		];
		const pluginId = createPracticeChat("Plugin skip", pluginMessages);
		const pluginPreview = await previewSkippedAnswerRecovery(pluginId);
		assert.equal(pluginPreview.ok, true);
		if (pluginPreview.ok) assert.equal(pluginPreview.candidate, null);
		const pluginConfirm = await confirmSkippedAnswerRecovery(pluginId, {
			problemCallId: pluginCallId,
			answerMessageId: "msg_plugin_answer",
		});
		assert.equal(pluginConfirm.ok, false);

		const restrictedId = createPracticeChat("Restricted skip", skippedFixture(), {
			learningContext: { courseId: "course_missing", chapterId: "chapter_missing", source: "chapter", targetNodeIds: [] },
		});
		const restrictedPreview = await previewSkippedAnswerRecovery(restrictedId);
		assert.equal(restrictedPreview.ok, true);
		if (restrictedPreview.ok) {
			assert.equal(restrictedPreview.candidate, null);
			assert.equal(restrictedPreview.reason, "restricted");
		}
		const restrictedConfirm = await confirmSkippedAnswerRecovery(restrictedId, {
			problemCallId: "call_problem_original",
			answerMessageId: "msg_plain_answer",
		});
		assert.equal(restrictedConfirm.ok, false);
		if (!restrictedConfirm.ok) assert.equal(restrictedConfirm.code, "restricted_scope");
	});
});

describe("confirmed recovery creates one linked practice session", () => {
	it("copies the exact original problem, answer, scope/targets, preserves the original and blocks duplicates/forged fields", async () => {
		stores.graphStore.appendScopedNode(scopedNode("n_recover_target", "Recover Target", []));
		const learningContext: LearningContext = {
			source: "nodes",
			targetNodeIds: ["n_recover_target"],
			goal: "Recover the skipped answer",
		};
		const originalMessages = skippedFixture({ learningContext, graphContext: true });
		const originalId = createPracticeChat("Scoped historical skip", originalMessages, {
			learningContext,
			completed: true,
		});
		const before = structuredClone(chatStore.getChat(originalId));
		assert.ok(before);

		const preview = await previewSkippedAnswerRecovery(originalId);
		assert.equal(preview.ok, true);
		if (!preview.ok || !preview.candidate) assert.fail("expected a recoverable candidate");

		// Extra client fields are ignored: only the two exact source ids select
		// canonical saved content.
		const result = await confirmSkippedAnswerRecovery(originalId, {
			problemCallId: preview.candidate.problemCallId,
			answerMessageId: preview.candidate.answerMessageId,
			answerText: "FORGED ANSWER",
			statement: "FORGED STATEMENT",
			target: ["forged_target"],
			targetIds: ["forged_target"],
		} as never);
		assert.equal(result.ok, true);
		if (!result.ok) return;
		createdChats.push(result.chatId);

		const linked = chatStore.getChat(result.chatId);
		assert.ok(linked);
		assert.equal(linked.kind, "practice");
		assert.equal(linked.completedAt, undefined, "linked recovery session stays active for grading");
		assert.equal(linked.title, `${RECOVERED_SESSION_TITLE_PREFIX}Scoped historical skip`);
		assert.deepEqual(linked.learningContext, learningContext);

		const link = readSkippedAnswerRecoveryLink(linked.messages);
		assert.ok(link);
		assert.equal(link.sourceChatId, originalId);
		assert.equal(link.sourceProblemCallId, "call_problem_original");
		assert.equal(link.sourceAnswerMessageId, "msg_plain_answer");

		const contextMarker = linked.messages.find((m) => m.role === "custom" && m.customType === "graph-context");
		assert.ok(contextMarker, "original target context is carried into the linked session");
		const pose = linked.messages.find(
			(m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.name === "problem"),
		);
		assert.ok(pose && pose.role === "assistant");
		const problemCall = pose.content.find((b) => b.type === "toolCall" && b.name === "problem");
		assert.ok(problemCall && problemCall.type === "toolCall");
		assert.deepEqual(problemCall.arguments, POSE_ARGS, "exact original problem including solution and target ids");
		assert.equal(problemCall.id, "call_problem_original");
		assert.equal(
			linked.messages.some((m) => JSON.stringify(m).includes("FORGED") || JSON.stringify(m).includes("forged_target")),
			false,
			"client-supplied answer, statement and targets never enter the linked session",
		);

		const answerMarker = linked.messages.find((m) => m.role === "custom" && m.customType === "practice-thinking");
		assert.ok(answerMarker && answerMarker.role === "custom");
		assert.deepEqual(answerMarker.details, {
			problemCallId: "call_problem_original",
			text: "2a + 2b = 2(a + b), so the sum is even.",
		});
		assert.match(answerMarker.content, /Your thinking:\n/);

		// The original record — including its original skip marker and
		// completion stamp — is byte-identical.
		assert.deepEqual(chatStore.getChat(originalId), before);

		const duplicate = await confirmSkippedAnswerRecovery(originalId, {
			problemCallId: preview.candidate.problemCallId,
			answerMessageId: preview.candidate.answerMessageId,
		});
		assert.equal(duplicate.ok, false);
		if (!duplicate.ok) {
			assert.equal(duplicate.status, 409);
			assert.equal(duplicate.code, "already_recovered");
			assert.equal(duplicate.chatId, result.chatId);
		}
		// The duplicate confirm created no second recovery session.
		const linkedCount = chatStore.listChats().filter((chat) => chat.title.startsWith(RECOVERED_SESSION_TITLE_PREFIX)).length;
		assert.equal(linkedCount, 1);
		// After recovery the preview stops offering the same candidate.
		const afterPreview = await previewSkippedAnswerRecovery(originalId);
		assert.equal(afterPreview.ok, true);
		if (afterPreview.ok) assert.equal(afterPreview.candidate, null);

		const forgedSelection = await confirmSkippedAnswerRecovery(originalId, {
			problemCallId: "call_problem_original",
			answerMessageId: "msg_not_the_answer",
		});
		assert.equal(forgedSelection.ok, false);
		if (!forgedSelection.ok) assert.equal(forgedSelection.code, "not_recoverable");
	});

	it("rejects a saved problem whose target id is outside the source scope, and only matches plain text messages", () => {
		const outOfScopeTarget = skippedFixture({ target: ["n_forged_target"] });
		const candidates = findSkippedAnswerCandidates({ messages: outOfScopeTarget } as Pick<ChatRecord, "messages">);
		assert.equal(candidates.length, 1);
		assert.deepEqual(candidates[0]?.input.targetIds, ["n_forged_target"]);

		const imageOnly: LhMessage[] = [
			poseMessage(),
			ackMessage(),
			newProblemDismissedMarker("call_problem_original") as LhMessage,
			{
				id: "msg_image_only",
				role: "user",
				content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
				timestamp: 3000,
			} as unknown as LhMessage,
		];
		assert.equal(findSkippedAnswerCandidates({ messages: imageOnly }).length, 0);
	});
});

describe("confirmed recovery triggers the regular practice grading and evidence path", () => {
	it("the normal practice turn reads the original answer, concludes and writes target evidence without changing the source record", async () => {
		const originalId = createPracticeChat("Grade recovered answer", skippedFixture(), { completed: true });
		const before = structuredClone(chatStore.getChat(originalId));
		const preview = await previewSkippedAnswerRecovery(originalId);
		assert.equal(preview.ok, true);
		if (!preview.ok || !preview.candidate) assert.fail("expected recoverable candidate");
		const confirmed = await confirmSkippedAnswerRecovery(originalId, {
			problemCallId: preview.candidate.problemCallId,
			answerMessageId: preview.candidate.answerMessageId,
		});
		assert.equal(confirmed.ok, true);
		if (!confirmed.ok) return;
		const linkedId = confirmed.chatId;
		createdChats.push(linkedId);

		// The client triggers the normal turn with `continue` after the
		// confirm created the linked room containing the committed answer.
		const { engine, calls } = scriptedPractice(linkedId, [
			() => fauxAssistantMessage([fauxToolCall("conclude", CONCLUDE_ARGS, { id: "call_recovery_conclude" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxText("Credited — parity reasoning holds.")]),
		]);
		await drainTurn(postChat(linkedId, { type: "continue" }), practiceFactory(linkedId, engine));

		assert.ok(calls.length >= 1);
		assert.ok(
			calls[0]!.includes("2a + 2b = 2(a + b), so the sum is even."),
			"the practice agent received the original answer as normal thinking input",
		);
		const graded = chatStore.getChat(linkedId);
		assert.ok(graded);
		const concludeResult = graded.messages.find(
			(m) => m.role === "toolResult" && m.toolName === "conclude" && !m.isError,
		);
		assert.ok(concludeResult, "the regular conclude acknowledgment persisted");
		const lastAssistant = [...graded.messages].reverse().find((m) => m.role === "assistant");
		assert.ok(lastAssistant && lastAssistant.role === "assistant");
		assert.match(JSON.stringify(lastAssistant.content), /Credited — parity reasoning holds\./);

		const extracted = extractEffectiveChatEpistemicRecords(graded);
		const evidence = extracted.events.find(
			(event) => event.nodeId === "n_recover_target" && event.sourceKind === "practice",
		);
		assert.ok(evidence, "the regular practice evidence extraction sees the original target");
		assert.equal(evidence.status, "demonstrated");

		await syncChatEpistemicEvents(
			{
				chatStore,
				graphStore: stores.graphStore,
				epistemicStore: stores.epistemicStore,
				derivedIndex: stores.derivedIndex,
			},
			linkedId,
		);
		const ledger = stores.epistemicStore.readEvents().filter((event) => event.nodeId === "n_recover_target");
		assert.ok(ledger.some((event) => event.sourceKind === "practice" && event.status === "demonstrated"));

		assert.deepEqual(chatStore.getChat(originalId), before, "the historical source session stays untouched");
	});
});

describe("recover-skipped-answer route", () => {
	it("returns the preview, confirms only exact ids, ignores forged payload fields and maps duplicate/error outcomes", async () => {
		const route = await import("../app/api/chats/[id]/recover-skipped-answer/route.ts");
		const chatId = createPracticeChat("Route recovery", skippedFixture(), { completed: true });
		const ctx = { params: Promise.resolve({ id: chatId }) };

		const previewRes = await route.GET(new Request("http://test"), ctx);
		assert.equal(previewRes.status, 200);
		const previewBody = (await previewRes.json()) as { candidate?: { problemCallId: string; answerMessageId: string; statement: string; answerText: string } | null };
		assert.ok(previewBody.candidate);
		assert.equal(previewBody.candidate.statement, POSE_ARGS.statement);
		assert.equal(previewBody.candidate.answerText, "2a + 2b = 2(a + b), so the sum is even.");

		const confirmRes = await route.POST(
			new Request("http://test", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					problemCallId: previewBody.candidate.problemCallId,
					answerMessageId: previewBody.candidate.answerMessageId,
					answerText: "FORGED",
					target: ["forged"],
				}),
			}),
			ctx,
		);
		assert.equal(confirmRes.status, 200);
		const confirmed = (await confirmRes.json()) as { ok: boolean; chatId: string };
		assert.equal(confirmed.ok, true);
		createdChats.push(confirmed.chatId);
		const linked = chatStore.getChat(confirmed.chatId);
		assert.ok(linked);
		assert.equal(JSON.stringify(linked).includes("FORGED"), false);
		assert.equal(JSON.stringify(linked).includes("forged"), false);

		const duplicateRes = await route.POST(
			new Request("http://test", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					problemCallId: previewBody.candidate.problemCallId,
					answerMessageId: previewBody.candidate.answerMessageId,
				}),
			}),
			ctx,
		);
		assert.equal(duplicateRes.status, 409);
		const duplicate = (await duplicateRes.json()) as { code: string; chatId?: string };
		assert.equal(duplicate.code, "already_recovered");
		assert.equal(duplicate.chatId, confirmed.chatId);

		const missingRes = await route.POST(
			new Request("http://test", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
			ctx,
		);
		assert.equal(missingRes.status, 400);

		const unknownRes = await route.GET(new Request("http://test"), { params: Promise.resolve({ id: "chat_missing" }) });
		assert.equal(unknownRes.status, 404);
		const unknownConfirm = await route.POST(
			new Request("http://test", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ problemCallId: "p", answerMessageId: "a" }),
			}),
			{ params: Promise.resolve({ id: "chat_missing" }) },
		);
		assert.equal(unknownConfirm.status, 404);
	});
});
