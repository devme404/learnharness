/**
 * Model-effectiveness transcript/ledger evidence join.
 *
 * Synthetic in-memory fixtures only. Covers denominator completeness for
 * unmapped legacy plan slugs, exact occurrence joins to canonical ledger
 * nodes, course/sourceKind/explicit-target guards, duplicate rejection and
 * the formal graded-attempt guard.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import { buildModelEffectivenessReport } from "../src/core/model-effectiveness.ts";

const DAY = 86_400_000;
const T0 = 1_760_000_000_000;

interface QuizOptions {
	chatId: string;
	callId: string;
	nodeId?: string;
	graphNodeId?: string;
	atMs?: number;
	correct?: boolean;
	dontKnow?: boolean;
	dismissed?: boolean;
	ungraded?: boolean;
	confidence?: number;
}

function quizMessages(options: QuizOptions): unknown[] {
	const {
		chatId,
		callId,
		nodeId = "plan-x",
		graphNodeId,
		atMs = T0,
		correct = true,
		dontKnow = false,
		dismissed = false,
		ungraded = false,
		confidence = 90,
	} = options;
	const details = ungraded
		? {
				kind: "quiz",
				tool: "quiz",
				questionType: "check",
				questionText: "Question?",
				text: "learner prose answer",
				answeredAt: "2026-01-01T00:00:00.000Z",
			}
		: dismissed
			? {
					kind: "quiz",
					tool: "quiz",
					questionType: "check",
					questionText: "Question?",
					dismissed: true,
					answers: [],
					answeredAt: "2026-01-01T00:00:00.000Z",
				}
			: {
					kind: "quiz",
					tool: "quiz",
					questionType: "check",
					questionText: "Question?",
					dontKnow,
					answers: [],
					correct: dontKnow ? false : correct,
					confidence,
					answeredAt: "2026-01-01T00:00:00.000Z",
				};
	return [
		{
			id: `${chatId}_assistant_${callId}`,
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "quiz",
					arguments: {
						type: "check",
						nodeId,
						...(graphNodeId ? { graphNodeId } : {}),
						question: "Question?",
						options: [
							{ label: "Option A", value: "a" },
							{ label: "Option B", value: "b" },
						],
						correctAnswer: "a",
						explanation: "Because A.",
					},
				},
			],
			stopReason: "toolUse",
			timestamp: atMs - 1000,
			provider: "fixture-provider",
			model: "fixture-model",
		},
		{
			id: `${chatId}_result_${callId}`,
			role: "toolResult",
			toolCallId: callId,
			toolName: "quiz",
			isError: false,
			timestamp: atMs,
			content: [{ type: "text", text: "{}" }],
			details,
		},
	];
}

function graphContext(chatId: string): unknown {
	return {
		id: `${chatId}_graph_context`,
		role: "custom",
		customType: "graph-context",
		timestamp: T0 - 5000,
		details: {
			propositions: [
				{ id: "n_a", name: "Derivative", statement: "s" },
				{ id: "n_b", name: "Limit", statement: "s" },
			],
		},
	};
}

function teachChat(
	id: string,
	messages: unknown[],
	options: {
		courseId?: string;
		targetNodeIds?: string[];
		treeTitle?: string;
		withGraphContext?: boolean;
	} = {},
): ChatRecord {
	const allMessages = options.withGraphContext
		? [graphContext(id), ...messages]
		: messages;
	return {
		id,
		title: "Fixture",
		kind: "teach",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		messages: allMessages,
		learningContext: {
			...(options.courseId ? { courseId: options.courseId } : {}),
			...(options.targetNodeIds ? { targetNodeIds: options.targetNodeIds } : {}),
		},
		tree: {
			nodes: [
				{ id: "plan-x", title: options.treeTitle ?? "No matching target title" },
			],
			edges: [],
			version: 1,
		},
	} as unknown as ChatRecord;
}

function ledgerEvent(options: {
	chatId: string;
	callId: string;
	nodeId: string;
	courseId?: string | null;
	sourceKind?: EpistemicEvent["sourceKind"];
	status?: EpistemicEvent["status"];
	atMs?: number;
	eventId?: string;
	directAttempt?: boolean;
	hintRung?: EpistemicEvent["hintRung"];
	provider?: string;
	model?: string;
}): EpistemicEvent {
	const {
		chatId,
		callId,
		nodeId,
		courseId,
		sourceKind = "teach_check",
		status = "demonstrated",
		atMs = T0,
		eventId = `${chatId}:${callId}:${nodeId}`,
		directAttempt = true,
		hintRung = 0,
		provider,
		model,
	} = options;
	return {
		eventId,
		timestamp: new Date(atMs).toISOString(),
		...(courseId !== undefined && courseId !== null ? { courseId } : {}),
		sourceKind,
		nodeId,
		status,
		tierEvaluated: 1,
		directAttempt,
		hintRung,
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
	} as EpistemicEvent;
}

const multiTargetUnresolved = {
	courseId: "course_a",
	targetNodeIds: ["n_a", "n_b"],
	withGraphContext: true,
};

describe("model-effectiveness transcript/ledger evidence join", () => {
	it("keeps every graded quiz in the denominator and isolates unmapped call placeholders", () => {
		const chat = teachChat(
			"chat_unmapped",
			[
				...quizMessages({ chatId: "chat_unmapped", callId: "call_1", atMs: T0, correct: false }),
				...quizMessages({
					chatId: "chat_unmapped",
					callId: "call_2",
					atMs: T0 + 2 * DAY,
					correct: true,
				}),
			],
			multiTargetUnresolved,
		);
		const report = buildModelEffectivenessReport({ chats: [{ record: chat }], events: [] });
		assert.equal(report.totals.transcriptGradedQuizzes, 2);
		assert.equal(report.totals.ledgerRecordedQuizzes, 0);
		assert.equal(report.totals.evidenceOccurrences, 2);
		assert.equal(report.groups.length, 1);
		const group = report.groups[0]!;
		assert.equal(group.gradedTeachingQuiz.total, 2);
		assert.equal(group.gradedTeachingQuiz.correct, 1);
		assert.equal(group.gradedTeachingQuiz.incorrect, 1);
		assert.equal(group.gradedTeachingQuiz.ledgerRecorded, 0);
		assert.equal(group.gradedTeachingQuiz.ledgerMissing, 2);
		// Unmapped quizzes stay in the graded denominator but are ineligible as
		// follow-up baselines, so they are not counted as missing evidence.
		assert.equal(group.followUp24h.state, "no-denominator");
		assert.equal(group.followUp24h.denominator, 0);
		assert.equal(group.followUp24h.numerator, 0);
		assert.equal(group.followUp24h.missing, 0);
		assert.equal(group.followUp7d.state, "no-denominator");
		assert.equal(group.followUp7d.denominator, 0);
		assert.equal(group.followUp7d.numerator, 0);
		assert.equal(group.followUp7d.missing, 0);
	});

	it("joins the exact chat and tool call to the canonical ledger node without duplicating evidence", () => {
		const chat = teachChat(
			"chat_join",
			quizMessages({ chatId: "chat_join", callId: "call_q", correct: true }),
			multiTargetUnresolved,
		);
		const events = [
			ledgerEvent({
				chatId: "chat_join",
				callId: "call_q",
				nodeId: "n_canonical",
				courseId: "course_a",
			}),
			ledgerEvent({
				chatId: "chat_join_follow",
				callId: "call_follow",
				nodeId: "n_canonical",
				courseId: "course_a",
				sourceKind: "practice",
				atMs: T0 + 2 * DAY,
				provider: "fixture-provider",
				model: "fixture-model",
			}),
		];
		const report = buildModelEffectivenessReport({ chats: [{ record: chat }], events });
		assert.equal(report.totals.transcriptGradedQuizzes, 1);
		assert.equal(report.totals.ledgerRecordedQuizzes, 1);
		assert.equal(report.totals.ledgerOnlyEvidence, 1);
		assert.equal(report.totals.evidenceOccurrences, 2);
		const teacher = report.groups.find((group) => group.role === "teacher")!;
		assert.equal(teacher.gradedTeachingQuiz.total, 1);
		assert.equal(teacher.gradedTeachingQuiz.ledgerRecorded, 1);
		assert.equal(teacher.gradedTeachingQuiz.ledgerMissing, 0);
		assert.equal(teacher.gradedTeachingQuiz.ledgerCoverage.numerator, 1);
		assert.equal(teacher.gradedTeachingQuiz.ledgerCoverage.denominator, 1);
		assert.equal(teacher.followUp24h.state, "observed");
		assert.equal(teacher.followUp24h.denominator, 1);
		assert.equal(teacher.followUp24h.numerator, 1);
		assert.equal(teacher.followUp24h.missing, 0);
	});

	it("accepts a missing course on the ledger row as compatible", () => {
		const chat = teachChat(
			"chat_missing_course",
			quizMessages({ chatId: "chat_missing_course", callId: "call_q", correct: true }),
			multiTargetUnresolved,
		);
		const report = buildModelEffectivenessReport({
			chats: [{ record: chat }],
			events: [
				ledgerEvent({
					chatId: "chat_missing_course",
					callId: "call_q",
					nodeId: "n_canonical",
					courseId: null,
				}),
			],
		});
		assert.equal(report.totals.transcriptGradedQuizzes, 1);
		assert.equal(report.totals.ledgerRecordedQuizzes, 1);
		assert.equal(report.totals.evidenceOccurrences, 1);
		assert.equal(report.groups[0]!.gradedTeachingQuiz.ledgerRecorded, 1);
	});

	it("rejects a ledger row bound to a different course", () => {
		const chat = teachChat(
			"chat_wrong_course",
			quizMessages({ chatId: "chat_wrong_course", callId: "call_q", correct: true }),
			multiTargetUnresolved,
		);
		const report = buildModelEffectivenessReport({
			chats: [{ record: chat }],
			events: [
				ledgerEvent({
					chatId: "chat_wrong_course",
					callId: "call_q",
					nodeId: "n_canonical",
					courseId: "course_b",
				}),
			],
		});
		assert.equal(report.totals.transcriptGradedQuizzes, 1);
		assert.equal(report.totals.ledgerRecordedQuizzes, 0);
		const teacher = report.groups.find((group) => group.role === "teacher" && group.courseId === "course_a")!;
		assert.equal(teacher.gradedTeachingQuiz.total, 1);
		assert.equal(teacher.gradedTeachingQuiz.ledgerRecorded, 0);
		assert.equal(teacher.gradedTeachingQuiz.ledgerMissing, 1);
	});

	it("rejects a ledger node that conflicts with an explicit graphNodeId", () => {
		const chat = teachChat(
			"chat_explicit_conflict",
			quizMessages({
				chatId: "chat_explicit_conflict",
				callId: "call_q",
				graphNodeId: "n_a",
				correct: true,
			}),
			multiTargetUnresolved,
		);
		const report = buildModelEffectivenessReport({
			chats: [{ record: chat }],
			events: [
				ledgerEvent({
					chatId: "chat_explicit_conflict",
					callId: "call_q",
					nodeId: "n_b",
					courseId: "course_a",
				}),
				ledgerEvent({
					chatId: "chat_explicit_conflict",
					callId: "call_follow",
					nodeId: "n_a",
					courseId: "course_a",
					sourceKind: "practice",
					atMs: T0 + 2 * DAY,
					provider: "fixture-provider",
					model: "fixture-model",
				}),
			],
		});
		assert.equal(report.totals.transcriptGradedQuizzes, 1);
		assert.equal(report.totals.ledgerRecordedQuizzes, 0);
		const teacher = report.groups.find((group) => group.role === "teacher")!;
		assert.equal(teacher.gradedTeachingQuiz.total, 1);
		assert.equal(teacher.gradedTeachingQuiz.ledgerRecorded, 0);
		// The transcript keeps its explicit target, but an unlinked quiz is not a
		// ledger-backed follow-up baseline and gets no follow-up credit.
		assert.equal(teacher.followUp24h.state, "no-denominator");
		assert.equal(teacher.followUp24h.denominator, 0);
		assert.equal(teacher.followUp24h.numerator, 0);
		assert.equal(teacher.followUp24h.missing, 0);
		assert.equal(teacher.samples.followUp24h, 0);
		assert.equal(teacher.followUp7d.state, "no-denominator");
		assert.equal(teacher.followUp7d.denominator, 0);
		assert.equal(teacher.followUp7d.numerator, 0);
		assert.equal(teacher.followUp7d.missing, 0);
	});

	it("rejects conflicting duplicate ledger rows for one quiz source and ignores repeated eventIds", () => {
		const conflictingChat = teachChat(
			"chat_conflict_dupe",
			quizMessages({ chatId: "chat_conflict_dupe", callId: "call_q", correct: true }),
			multiTargetUnresolved,
		);
		const conflicting = buildModelEffectivenessReport({
			chats: [{ record: conflictingChat }],
			events: [
				ledgerEvent({
					chatId: "chat_conflict_dupe",
					callId: "call_q",
					nodeId: "n_a",
					courseId: "course_a",
				}),
				ledgerEvent({
					chatId: "chat_conflict_dupe",
					callId: "call_q",
					nodeId: "n_b",
					courseId: "course_a",
				}),
			],
		});
		assert.equal(conflicting.totals.transcriptGradedQuizzes, 1);
		assert.equal(conflicting.totals.ledgerRecordedQuizzes, 0);
		assert.equal(conflicting.totals.ledgerOnlyEvidence, 0);
		assert.equal(conflicting.totals.evidenceOccurrences, 1);

		const duplicateChat = teachChat(
			"chat_repeat_id",
			quizMessages({ chatId: "chat_repeat_id", callId: "call_q", correct: true }),
			multiTargetUnresolved,
		);
		const repeated = ledgerEvent({
			chatId: "chat_repeat_id",
			callId: "call_q",
			nodeId: "n_canonical",
			courseId: "course_a",
		});
		const duplicate = buildModelEffectivenessReport({
			chats: [{ record: duplicateChat }],
			events: [repeated, { ...repeated }],
		});
		assert.equal(duplicate.totals.transcriptGradedQuizzes, 1);
		assert.equal(duplicate.totals.ledgerRecordedQuizzes, 1);
		assert.equal(duplicate.totals.evidenceOccurrences, 1);
		assert.equal(duplicate.totals.ledgerEventsIgnored, 1);
		assert.equal(duplicate.totals.ledgerEventsUsed, 1);
	});

	it("only links ledger sourceKind teach_check to graded teaching quiz occurrences", () => {
		const chat = teachChat(
			"chat_source_kind",
			quizMessages({ chatId: "chat_source_kind", callId: "call_q", correct: true }),
			multiTargetUnresolved,
		);
		const report = buildModelEffectivenessReport({
			chats: [{ record: chat }],
			events: [
				ledgerEvent({
					chatId: "chat_source_kind",
					callId: "call_q",
					nodeId: "plan-x",
					courseId: "course_a",
					sourceKind: "practice",
				}),
			],
		});
		assert.equal(report.totals.transcriptGradedQuizzes, 1);
		assert.equal(report.totals.ledgerRecordedQuizzes, 0);
		const teacher = report.groups.find((group) => group.role === "teacher")!;
		assert.equal(teacher.gradedTeachingQuiz.ledgerRecorded, 0);
		assert.equal(teacher.gradedTeachingQuiz.ledgerMissing, 1);
	});

	it("keeps the formal graded-attempt guard for ungraded and dismissed answers", () => {
		const chat = teachChat(
			"chat_formal",
			[
				...quizMessages({
					chatId: "chat_formal",
					callId: "call_unjudged",
					nodeId: "slug",
					ungraded: true,
				}),
				...quizMessages({
					chatId: "chat_formal",
					callId: "call_dismissed",
					nodeId: "slug",
					dismissed: true,
					atMs: T0 + 1000,
				}),
				...quizMessages({
					chatId: "chat_formal",
					callId: "call_graded",
					nodeId: "slug",
					correct: true,
					atMs: T0 + 2000,
				}),
			],
			{ courseId: "course_a", targetNodeIds: [] },
		);
		const report = buildModelEffectivenessReport({ chats: [{ record: chat }], events: [] });
		assert.equal(report.totals.transcriptGradedQuizzes, 1);
		assert.equal(report.totals.evidenceOccurrences, 1);
		const group = report.groups[0]!;
		assert.equal(group.gradedTeachingQuiz.total, 1);
		assert.equal(group.gradedTeachingQuiz.correct, 1);
	});
});
