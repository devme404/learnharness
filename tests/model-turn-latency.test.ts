/** Synthetic latency tests for model-effectiveness response-turn timing. Nothing here is copied from real data. */
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatRecord, TurnUsage } from "../src/core/contracts/chat.ts";
import { buildModelEffectivenessReport } from "../src/core/model-effectiveness.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const BASE = Date.parse("2025-04-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function assistant(
	id: string,
	timestamp: number,
	content: unknown[],
	overrides: Record<string, unknown> = {},
): LhMessage {
	return {
		id,
		role: "assistant",
		timestamp,
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-2.5-pro",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(
			(block) => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "toolCall",
		)
			? "toolUse"
			: "stop",
		content,
		...overrides,
	} as unknown as LhMessage;
}

function user(id: string, timestamp: number, content: string): LhMessage {
	return { id, role: "user", timestamp, content } as unknown as LhMessage;
}

function toolResult(
	id: string,
	timestamp: number,
	toolCallId: string,
	toolName: string,
	details: unknown = null,
): LhMessage {
	return {
		id,
		role: "toolResult",
		timestamp,
		toolCallId,
		toolName,
		content: [{ type: "text", text: "ok" }],
		details,
		isError: false,
	} as unknown as LhMessage;
}

function turn(messageId: string, at: number, id = "turn_1"): TurnUsage {
	return {
		id,
		messageId,
		at: iso(at),
		model: "google:gemini-2.5-pro",
		steps: [],
	};
}

interface PracticeOptions {
	answerAt?: number;
	firstAssistantAt?: number;
	concludeResultAt?: number;
	lastAssistantAt?: number;
	turnAt?: number | null;
	turns?: TurnUsage[];
	lastDurationMs?: number;
	nextLearnerAt?: number;
	sideMarkerAt?: number;
	sideChats?: ChatRecord["sideChats"];
}

function practiceRecord(options: PracticeOptions = {}): ChatRecord {
	const problemAt = BASE;
	const answerAt = options.answerAt ?? BASE + 10_000;
	const firstAt = options.firstAssistantAt ?? answerAt + 1_000;
	const concludeAt = options.concludeResultAt ?? firstAt + 500;
	const lastAt = options.lastAssistantAt ?? firstAt + 1_000;
	const defaultTurnAt = options.turnAt === undefined ? lastAt + 2_000 : options.turnAt;
	const messages: LhMessage[] = [
		assistant("m_problem", problemAt, [
			{
				type: "toolCall",
				id: "call_problem",
				name: "problem",
				arguments: {
					statement: "Synthetic problem.",
					mode: "composition",
					modelSolution: "Synthetic solution.",
					target: ["node_rates"],
				},
			},
		]),
		toolResult("m_problem_ack", problemAt, "call_problem", "problem"),
		{
			id: "m_learner_work",
			role: "custom",
			customType: "practice-thinking",
			timestamp: answerAt,
			content: "Your thinking:\nSynthetic formal learner answer.",
			display: true,
			details: {
				problemCallId: "call_problem",
				text: "Synthetic formal learner answer.",
			},
		} as unknown as LhMessage,
		assistant("m_response_first", firstAt, [
			{ type: "text", text: "Checking your synthetic work." },
			{
				type: "toolCall",
				id: "call_conclude",
				name: "conclude",
				arguments: {
					outcome: "solved",
					verdict: "Synthetic verdict.",
					rung: "R0",
					missClass: null,
					retest: false,
				},
			},
		]),
		toolResult("m_conclude_ack", concludeAt, "call_conclude", "conclude"),
	];
	if (options.sideMarkerAt !== undefined) {
		messages.push({
			id: "m_side_marker",
			role: "custom",
			customType: "side-question",
			timestamp: options.sideMarkerAt,
			content: "Recorded learner-helper conversation update.",
			display: false,
			details: {
				threadId: "thread_side",
				updates: [
					{ id: "side_answer", role: "assistant", text: "Synthetic side reply.", at: iso(options.sideMarkerAt) },
				],
			},
		} as unknown as LhMessage);
	}
	messages.push(
		assistant(
			"m_response_last",
			lastAt,
			[{ type: "text", text: "Nice work." }],
			options.lastDurationMs === undefined ? {} : { durationMs: options.lastDurationMs },
		),
	);
	if (options.nextLearnerAt !== undefined) {
		messages.push({
			id: "m_next_learner",
			role: "custom",
			customType: "practice-next",
			timestamp: options.nextLearnerAt,
			content: "[NEXT PROBLEM]",
			display: true,
			details: {},
		} as unknown as LhMessage);
	}
	const turns =
		options.turns ??
		(defaultTurnAt === null ? [] : [turn("m_response_first", defaultTurnAt)]);
	return {
		id: "chat_synthetic_practice_latency",
		title: "Synthetic practice latency",
		createdAt: iso(problemAt),
		updatedAt: iso(defaultTurnAt ?? lastAt),
		kind: "practice",
		messages,
		turns,
		sideChats: options.sideChats,
		version: 2,
	};
}

function teachQuizRecord(options: {
	turnAt?: number | null;
	turns?: TurnUsage[];
	lastDurationMs?: number;
	nextLearnerAt?: number;
} = {}): ChatRecord {
	const openAt = BASE;
	const poseAt = BASE + 1_000;
	const answerAt = BASE + 5_000;
	const firstAt = answerAt + 1_000;
	const lastAt = firstAt + 1_000;
	const defaultTurnAt = options.turnAt === undefined ? lastAt + 2_000 : options.turnAt;
	const messages: LhMessage[] = [
		user("m_open", openAt, "Synthetic teaching question."),
		assistant("m_quiz_pose", poseAt, [
			{
				type: "toolCall",
				id: "call_quiz",
				name: "quiz",
				arguments: {
					type: "check",
					nodeId: "node_rates",
					question: "Synthetic quiz?",
					options: [
						{ label: "Synthetic A", value: "a" },
						{ label: "Synthetic B", value: "b" },
					],
					correctAnswer: "a",
					explanation: "Synthetic explanation.",
				},
			},
		]),
		toolResult("m_quiz_answer", answerAt, "call_quiz", "quiz", {
			kind: "quiz",
			tool: "quiz",
			questionType: "check",
			questionText: "Synthetic quiz?",
			dontKnow: false,
			options: [
				{ index: 0, label: "Synthetic A" },
				{ index: 1, label: "Synthetic B" },
			],
			answers: [{ index: 0, label: "Synthetic A", value: "a" }],
			correctIndices: [0],
			correct: true,
			confidence: 80,
			explanation: "Synthetic explanation.",
			answeredAt: iso(answerAt),
		}),
		assistant("m_quiz_response_first", firstAt, [
			{ type: "toolCall", id: "call_send", name: "send_to_user", arguments: { message: "Correct." } },
		]),
		toolResult("m_quiz_send_ack", firstAt + 500, "call_send", "send_to_user"),
		assistant(
			"m_quiz_response_last",
			lastAt,
			[{ type: "text", text: "Synthetic closing." }],
			options.lastDurationMs === undefined ? {} : { durationMs: options.lastDurationMs },
		),
	];
	if (options.nextLearnerAt !== undefined) {
		messages.push(user("m_quiz_next_learner", options.nextLearnerAt, "Synthetic next learner input."));
	}
	const turns =
		options.turns ??
		(defaultTurnAt === null ? [] : [turn("m_quiz_response_first", defaultTurnAt)]);
	return {
		id: "chat_synthetic_teach_latency",
		title: "Synthetic teach latency",
		createdAt: iso(openAt),
		updatedAt: iso(defaultTurnAt ?? lastAt),
		kind: "teach",
		messages,
		turns,
		version: 2,
	};
}

function latencyReport(record: ChatRecord) {
	const report = buildModelEffectivenessReport({ chats: [{ record }], events: [] });
	assert.equal(report.groups.length, 1, "expected one latency group");
	return report.groups[0]!;
}

test("Gemini practice-thinking answer uses exact turn completion on a multi-step conclude turn", () => {
	const answerAt = BASE + 10_000;
	const firstAt = answerAt + 1_000;
	const lastAt = firstAt + 1_000;
	const turnAt = firstAt + 4_000;
	const record = practiceRecord({ answerAt, firstAssistantAt: firstAt, lastAssistantAt: lastAt, turnAt });
	const group = latencyReport(record);
	assert.equal(group.provider, "google");
	assert.equal(group.model, "gemini-2.5-pro");
	assert.equal(group.role, "examiner");
	assert.equal(group.samples.latency, 1, "only the formal learner answer is observed, not the conclude outcome");
	assert.equal(group.latencyAnswerToTurnEndMs.state, "observed");
	assert.equal(group.latencyAnswerToTurnEndMs.missing, 0);
	assert.equal(group.latencyAnswerToTurnEndMs.meanMs, turnAt - answerAt);
});

test("teach quiz answer uses multi-step responding turn completion when assistant duration is absent", () => {
	const record = teachQuizRecord();
	const group = latencyReport(record);
	assert.equal(group.role, "teacher");
	assert.equal(group.samples.gradedTeachingQuiz, 1);
	assert.equal(group.samples.latency, 1);
	assert.equal(group.latencyAnswerToTurnEndMs.state, "observed");
	assert.equal(group.latencyAnswerToTurnEndMs.meanMs, 4_000);
});

test("assistant durationMs stays primary over a different turn completion timestamp", () => {
	const record = practiceRecord({
		lastDurationMs: 1_200,
		turnAt: BASE + 10_000 + 9_000,
	});
	const group = latencyReport(record);
	assert.equal(group.samples.latency, 1);
	assert.equal(group.latencyAnswerToTurnEndMs.meanMs, 3_200);
});

test("no assistant duration and no exact turn match stays missing without guessing", () => {
	const noTurns = latencyReport(practiceRecord({ turns: [] }));
	assert.equal(noTurns.samples.latency, 0);
	assert.equal(noTurns.latencyAnswerToTurnEndMs.state, "missing");
	assert.equal(noTurns.latencyAnswerToTurnEndMs.missing, 1);

	const wrongAssistantId = latencyReport(
		practiceRecord({ turns: [turn("m_response_last", BASE + 15_000)] }),
	);
	assert.equal(wrongAssistantId.samples.latency, 0);
	assert.equal(wrongAssistantId.latencyAnswerToTurnEndMs.state, "missing");
	assert.equal(wrongAssistantId.latencyAnswerToTurnEndMs.missing, 1);
});

test("invalid turn completion timestamps are rejected as missing", async (t) => {
	const answerAt = BASE + 10_000;
	const firstAt = answerAt + 1_000;
	await t.test("unparseable turn.at", () => {
		const record = practiceRecord({ turns: [{
			...turn("m_response_first", answerAt),
			at: "not-a-timestamp",
		}] });
		const group = latencyReport(record);
		assert.equal(group.samples.latency, 0);
		assert.equal(group.latencyAnswerToTurnEndMs.missing, 1);
	});
	await t.test("turn.at before the answer", () => {
		const record = practiceRecord({ turnAt: answerAt - 1 });
		const group = latencyReport(record);
		assert.equal(group.samples.latency, 0);
		assert.equal(group.latencyAnswerToTurnEndMs.missing, 1);
	});
	await t.test("turn.at before the responding assistant message", () => {
		const record = practiceRecord({ firstAssistantAt: firstAt, turnAt: firstAt - 1 });
		const group = latencyReport(record);
		assert.equal(group.samples.latency, 0);
		assert.equal(group.latencyAnswerToTurnEndMs.missing, 1);
	});
	await t.test("conflicting duplicate turn rows for the same first assistant", () => {
		const record = practiceRecord({ turns: [
			turn("m_response_first", BASE + 15_000, "turn_a"),
			turn("m_response_first", BASE + 16_000, "turn_b"),
		] });
		const group = latencyReport(record);
		assert.equal(group.samples.latency, 0);
		assert.equal(group.latencyAnswerToTurnEndMs.missing, 1);
	});
});

test("a turn completion crossing or reaching the next learner submission is rejected", async (t) => {
	const answerAt = BASE + 10_000;
	const firstAt = answerAt + 1_000;
	const lastAt = firstAt + 1_000;
	const turnAt = answerAt + 5_000;
	for (const [label, nextLearnerAt] of [
		["earlier than completion", answerAt + 4_000],
		["equal to completion", turnAt],
	] as const) {
		await t.test(label, () => {
			const record = practiceRecord({
				answerAt,
				firstAssistantAt: firstAt,
				lastAssistantAt: lastAt,
				nextLearnerAt,
				turnAt,
			});
			const group = latencyReport(record);
			assert.equal(group.samples.latency, 0);
			assert.equal(group.latencyAnswerToTurnEndMs.state, "missing");
			assert.equal(group.latencyAnswerToTurnEndMs.missing, 1);
		});
	}
});

test("a valid turn completion before the next learner submission is accepted", () => {
	const answerAt = BASE + 10_000;
	const firstAt = answerAt + 1_000;
	const lastAt = firstAt + 1_000;
	const turnAt = answerAt + 5_000;
	const record = practiceRecord({
		answerAt,
		firstAssistantAt: firstAt,
		lastAssistantAt: lastAt,
		nextLearnerAt: turnAt + 1_000,
		turnAt,
	});
	const group = latencyReport(record);
	assert.equal(group.samples.latency, 1);
	assert.equal(group.latencyAnswerToTurnEndMs.meanMs, turnAt - answerAt);
});

test("unrelated side questions and side-chat turns neither break nor supply the responding turn", () => {
	const answerAt = BASE + 10_000;
	const firstAt = answerAt + 1_000;
	const lastAt = firstAt + 1_000;
	const turnAt = answerAt + 5_000;
	const sideThread = {
		id: "thread_side",
		createdAt: iso(answerAt + 1_500),
		open: false,
		anchor: { messageId: "m_response_first", partId: "m_response_first-t0", blockIndex: 0, blockText: "Checking" },
		messages: [
			{ id: "side_question", role: "user" as const, text: "Synthetic side question?", at: iso(answerAt + 1_500) },
			{ id: "side_answer", role: "assistant" as const, text: "Synthetic side reply.", at: iso(answerAt + 2_000) },
		],
	};
	const record = practiceRecord({
		answerAt,
		firstAssistantAt: firstAt,
		lastAssistantAt: lastAt,
		sideMarkerAt: answerAt + 2_000,
		sideChats: [sideThread],
		turns: [
			turn("side_answer", answerAt + 9_000, "side_turn"),
			turn("m_response_first", turnAt, "main_turn"),
		],
	});
	const group = latencyReport(record);
	assert.equal(group.samples.latency, 1);
	assert.equal(group.latencyAnswerToTurnEndMs.meanMs, turnAt - answerAt);

	const onlySideTurn = practiceRecord({
		answerAt,
		firstAssistantAt: firstAt,
		lastAssistantAt: lastAt,
		sideMarkerAt: answerAt + 2_000,
		sideChats: [sideThread],
		turns: [turn("side_answer", answerAt + 9_000, "side_turn")],
	});
	const missing = latencyReport(onlySideTurn);
	assert.equal(missing.samples.latency, 0);
	assert.equal(missing.latencyAnswerToTurnEndMs.state, "missing");
	assert.equal(missing.latencyAnswerToTurnEndMs.missing, 1);
});
