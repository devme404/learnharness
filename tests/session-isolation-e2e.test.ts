/**
 * F4 — scripted multi-turn isolation across two courses.
 *
 * Real chat route, chat handler, tool dispatch, settlement and compaction;
 * only the provider stream is a faux engine. A starts at T, B starts at U,
 * and the A transcript keeps its scope across B's turn, compaction and a
 * continue. Assertions cover the final dynamic note, tool output, persisted
 * events and the reloaded record.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-session-isolation-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { stores } = await import("../src/server/stores.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { skipProbeToTeaching } = await import("../src/server/session-lifecycle.ts");
const { ensureCompacted } = await import("../src/server/compaction.ts");
const { activeCompactionOf } = await import("../src/core/index.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { resolveChatScope } = await import("../src/server/session-scope.ts");
const { toolScopeFromResolved } = await import("../src/core/session-scope.ts");
const { buildAnswer, normalizeOptions, resolveCorrect } = await import(
	"../src/core/question-core.ts"
);
type QuestionData = import("../src/core/question-core.ts").QuestionData;
const chatRoute = await import("../app/api/chats/route.ts");
import type { PiEngine } from "../src/agent/models.ts";

after(async () => {
	// A settled turn may still be finishing its fire-and-forget epistemic
	// index refresh; let it drain before closing the worker.
	await new Promise((resolve) => setTimeout(resolve, 100));
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const N = {
	t: "n_e2e_t",
	x: "n_e2e_x",
	y: "n_e2e_y",
	u: "n_e2e_u",
	p: "n_e2e_p",
} as const;

let chatA = "";
let chatB = "";

function scopedNode(id: string, name: string, courseIds: string[]) {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `SENTINEL statement of ${name}`,
		courseIds,
		nodeRole: "concept" as const,
		bearer: { kind: "abstract_formal" as const, entity: "entity" },
		regime: [] as string[],
		corePolarity: "positive",
		kliType: "principle" as const,
		repTags: [] as string[],
		surfaceTerms: [],
		aliases: [] as string[],
		provenance: [] as Array<{ chatId: string; messageId: string }>,
		createdAt: "2026-12-01T00:00:00.000Z",
		enrichmentStatus: "complete" as const,
	};
}

before(async () => {
	stores.curriculumStore.writeState({
		terms: [
			{
				termId: "term_e2e",
				name: "Fixture term",
				startDate: "2026-09-01",
				endDate: "2026-12-31",
				active: true,
			},
		],
		courses: [
			{
				courseId: "course_a",
				termId: "term_e2e",
				title: "Probability A",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
			{
				courseId: "course_b",
				termId: "term_e2e",
				title: "Circuits B",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [
			{
				chapterId: "ch_e2e_a",
				courseId: "course_a",
				order: 1,
				title: "A chapter",
				materializationStatus: "materialized",
				nodeIds: [N.t, N.x, N.y],
			},
			{
				chapterId: "ch_e2e_b",
				courseId: "course_b",
				order: 1,
				title: "B chapter",
				materializationStatus: "materialized",
				nodeIds: [N.u],
			},
		],
		milestones: [],
		constraints: [],
	});
	for (const node of [
		scopedNode(N.t, "TARGET_T", ["course_a"]),
		scopedNode(N.x, "NON_TARGET_X", ["course_a"]),
		scopedNode(N.y, "OTHER_Y", ["course_a"]),
		scopedNode(N.u, "EXCLUSIVE_U", ["course_b"]),
		scopedNode(N.p, "SHARED_P", ["course_a", "course_b"]),
	]) {
		stores.graphStore.appendScopedNode(node);
	}
	stores.graphStore.appendChain({
		id: "arg_p_t",
		premises: [N.p],
		conclusion: N.t,
		provenance: [{ chatId: "fixture", messageId: "fixture" }],
		createdAt: "2026-12-01T00:00:00.000Z",
	});

	async function create(body: Record<string, unknown>): Promise<string> {
		const res = await chatRoute.POST(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		if (res.status !== 200) assert.fail(await res.text());
		return ((await res.json()) as { id: string }).id;
	}
	chatA = await create({
		title: "A T session",
		learningContext: { courseId: "course_a", chapterId: "ch_e2e_a", goal: "Learn T only" },
		graphContext: { propositions: [{ id: N.t }] },
	});
	chatB = await create({
		title: "B U session",
		learningContext: { courseId: "course_b", chapterId: "ch_e2e_b", goal: "Learn U only" },
		graphContext: { propositions: [{ id: N.u }] },
	});
	for (const chatId of [chatA, chatB]) {
		stores.chatStore.saveSettings(chatId, {
			model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
		});
	}
	// Use the real probe fast-lane instead of hand-writing a teacher marker.
	for (const chatId of [chatA, chatB]) {
		const skipped = skipProbeToTeaching(chatId, { deliverProbeHandoff: () => {} });
		assert.equal(skipped.ok, true);
	}
});

function engineFor(
	steps: Array<FauxResponseStep | ((context: { messages: Array<{ role: string; content: unknown }> }) => FauxResponseStep)>,
	calls: Array<{ note: string; messages: unknown[] }>,
): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(steps as FauxResponseStep[]);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function post(chatId: string, input: unknown): Request {
	return new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
}

function teacherFactory(
	engine: PiEngine,
	captured: Array<{ note: string; messages: unknown[] }>,
): Parameters<typeof handleChatRequest>[1] {
	return (opts) => {
		captured.push({
			note: opts.dynamicContextNote ?? "",
			messages: (opts.messages ?? []).map((message) => ({
				role: message.role,
				content: (message as { content?: unknown }).content,
			})),
		});
		const chatId = opts.chatId!;
		const scope = resolveChatScope(stores.chatStore.getChat(chatId)!);
		const toolScope = toolScopeFromResolved(scope);
		return createTeacherAgent(
			{
				chatId,
				chatStore: stores.chatStore,
				jobStore: stores.jobStore as never,
				spawn: () => {},
				searchAvailable: false,
				toolScope,
				graph: {
					chatStore: stores.chatStore,
					graphStore: stores.graphStore,
					epistemicStore: stores.epistemicStore,
					derivedIndex: stores.derivedIndex,
					scope: toolScope,
				},
			} as never,
			{ ...opts, engine },
		);
	};
}

async function runTurn(
	chatId: string,
	input: unknown,
	steps: Parameters<typeof engineFor>[0],
	captured: Array<{ note: string; messages: unknown[] }>,
): Promise<void> {
	const engine = engineFor(steps, captured);
	const ack = await handleChatRequest(post(chatId, input), teacherFactory(engine, captured));
	if (ack.status !== 200) assert.fail(`turn ack ${ack.status}: ${await ack.text()}`);
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	const deadline = Date.now() + 5000;
	while (isTurnRunning(chatId) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.equal(isTurnRunning(chatId), false, "the turn settles");
}

function quizInput(nodeId: string, correct: string) {
	return {
		question: `Which proposition is ${nodeId}?`,
		options: [{ label: "A" }, { label: "B" }],
		correctAnswer: correct,
		explanation: "fixture",
		type: "check",
		nodeId,
	};
}

function gradedAnswer(input: ReturnType<typeof quizInput>, values: string[]) {
	const options = normalizeOptions(input.options);
	const qd: QuestionData = {
		id: "call-quiz",
		kind: "quiz",
		question: input.question,
		mode: "single-select",
		options,
		correctIndices: resolveCorrect(input.correctAnswer, options).indices,
		explanation: input.explanation,
		createdAt: new Date().toISOString(),
	};
	return buildAnswer(qd, { values });
}

describe("F4 scripted A → B → A isolation", () => {
	it("keeps A's tool candidates, note, quiz and settlement while B works independently", async () => {
		const capturesA: Array<{ note: string; messages: unknown[] }> = [];
		const qa = quizInput(N.t, "B");
		const toolTexts: string[] = [];
		const engineA = engineFor(
			[
				() =>
					fauxAssistantMessage(
						[
							fauxToolCall(
								"plan_init",
								{ mermaid: `graph TD\n  ${N.t}[TARGET_T]` },
								{ id: "call-plan-a" },
							),
							fauxToolCall(
								"query_misconception_history",
								{ nodeId: N.t },
								{ id: "call-tool-t" },
							),
							fauxToolCall(
								"query_misconception_history",
								{ nodeId: N.u },
								{ id: "call-tool-u" },
							),
						],
						{ stopReason: "toolUse" },
					),
				(context: { messages: Array<{ role: string; content: unknown }> }) => {
					toolTexts.push(
						JSON.stringify(
							context.messages.filter((message) => message.role === "toolResult"),
						),
					);
					return fauxAssistantMessage([fauxToolCall("quiz", qa, { id: "call-quiz" })], {
						stopReason: "toolUse",
					});
				},
			],
			capturesA,
		);
		const ackA = await handleChatRequest(
			post(chatA, { type: "text", text: "Compare T with X." }),
			teacherFactory(engineA, capturesA),
		);
		assert.equal(ackA.status, 200, await ackA.text());
		const handleA = runningTurn(chatA);
		if (handleA) await new Response(handleA.subscribe()).text();
		for (let i = 0; i < 200 && isTurnRunning(chatA); i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(isTurnRunning(chatA), false);

		const noteA = capturesA.map((capture) => capture.note).join("\n");
		assert.match(noteA, /TARGET_T|n_e2e_t/, "A's dynamic note names A's target");
		assert.doesNotMatch(noteA, /EXCLUSIVE_U|n_e2e_u/, "A's note never names B's target");
		const toolText = toolTexts.join("\n");
		assert.match(toolText, /outside this session's scope/i, "the out-of-scope tool call is refused");
		assert.doesNotMatch(toolText, /SENTINEL statement of EXCLUSIVE_U|EXCLUSIVE_U/, "no B private content leaks");

		// Answer A's quiz through the real answer event; settle the evidence.
		const answerA = gradedAnswer(qa, ["B"]);
		await runTurn(
			chatA,
			{ type: "answer", toolCallId: "call-quiz", answer: answerA },
			[() => fauxAssistantMessage([fauxText("A answer received.")])],
			capturesA,
		);
		const aEvent = stores.epistemicStore
			.readEvents()
			.find((event) => event.nodeId === N.t && event.sourceKind === "teach_check");
		assert.ok(aEvent, "A's quiz answer writes A evidence");
		assert.equal(aEvent?.courseId, "course_a");

		// B works while A is idle. Its target and note must not mention A.
		const capturesB: Array<{ note: string; messages: unknown[] }> = [];
		const qb = quizInput(N.u, "A");
		await runTurn(
			chatB,
			{ type: "text", text: "Teach U." },
			[
				() =>
					fauxAssistantMessage(
						[
							fauxToolCall(
								"plan_init",
								{ mermaid: `graph TD\n  ${N.u}[EXCLUSIVE_U]` },
								{ id: "call-plan-b" },
							),
						],
						{ stopReason: "toolUse" },
					),
				() =>
					fauxAssistantMessage([fauxToolCall("quiz", qb, { id: "call-quiz-b" })], {
						stopReason: "toolUse",
					}),
			],
			capturesB,
		);
		const answerB = gradedAnswer(qb, ["A"]);
		await runTurn(
			chatB,
			{ type: "answer", toolCallId: "call-quiz-b", answer: answerB },
			[() => fauxAssistantMessage([fauxText("B answer received.")])],
			capturesB,
		);
		const bNote = capturesB.map((capture) => capture.note).join("\n");
		assert.match(bNote, /EXCLUSIVE_U|n_e2e_u/);
		assert.doesNotMatch(bNote, /TARGET_T|n_e2e_t/, "B's note never names A's target");
		const bEvent = stores.epistemicStore
			.readEvents()
			.find((event) => event.nodeId === N.u && event.sourceKind === "teach_check");
		assert.ok(bEvent, "B's quiz answer writes B evidence");
		assert.equal(bEvent?.courseId, "course_b");
		assert.equal(
			stores.epistemicStore
				.readEvents()
				.some((event) => event.nodeId === N.u && event.courseId === "course_a"),
			false,
		);

		// Return to A, grow the real conversation, compact, reload and continue.
		const capturesLong: Array<{ note: string; messages: unknown[] }> = [];
		await runTurn(
			chatA,
			{ type: "text", text: `${"dense context ".repeat(8000)}` },
			[() => fauxAssistantMessage([fauxText("Long A turn recorded.")])],
			capturesLong,
		);
		await ensureCompacted(
			{
				chatStore: stores.chatStore,
				engine: engineFor(
					[() => fauxAssistantMessage([fauxText("compaction")])],
					[],
				),
				modelId: "faux:compaction",
				kind: "teach",
				thresholdTokens: -1,
				systemPromptTokens: 0,
				summarize: async () => ({
					summary: "A studied T; B is a separate session.",
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}),
			},
			chatA,
		);
		const reloaded = stores.chatStore.getChat(chatA)!;
		assert.ok(activeCompactionOf(reloaded.messages), "A actually compacted");
		const capturesA2: Array<{ note: string; messages: unknown[] }> = [];
		await runTurn(
			chatA,
			{ type: "text", text: "Continue from where we stopped." },
			[() => fauxAssistantMessage([fauxText("Continuing T.")])],
			capturesA2,
		);
		const noteA2 = capturesA2[0]?.note ?? "";
		assert.match(noteA2, /TARGET_T|n_e2e_t/, "A resumes its own target after compaction");
		assert.doesNotMatch(noteA2, /EXCLUSIVE_U|n_e2e_u|OTHER_Y|NON_TARGET_X/);
		const finalRecord = stores.chatStore.getChat(chatA)!;
		assert.ok(finalRecord.messages.length > reloaded.messages.length);
		assert.equal(finalRecord.learningContext?.courseId, "course_a");
		assert.deepEqual(finalRecord.learningContext?.targetNodeIds, [N.t]);
	});
});
