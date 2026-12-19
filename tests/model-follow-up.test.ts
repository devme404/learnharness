/**
 * Isolated follow-up and high-confidence recurrence tests for the local
 * model-effectiveness report. Pure synthetic fixtures only: no stored chats,
 * ledger files, network or credentials.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatRecord, EpistemicEvent } from "../src/core/contracts.ts";
import {
	MODEL_EFFECTIVENESS_LIMITATIONS,
	buildModelEffectivenessReport,
	type ModelEffectivenessGroup,
	type ModelEffectivenessReport,
} from "../src/core/model-effectiveness.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

type FixtureEvent = EpistemicEvent & {
	provider?: string;
	model?: string;
	role?: "teacher" | "examiner";
};

interface LedgerEventOptions {
	eventId: string;
	timestampMs: number;
	courseId?: string;
	nodeId?: string;
	sourceKind?: "teach_check" | "practice";
	status?: "demonstrated" | "failed" | "slipped" | "bypassed";
	errorKind?: "regime_bypassed" | "structural" | "cue_miss";
	directAttempt?: boolean;
	hintRung?: 0 | 1 | 2 | 3 | 4 | 5;
	confidence?: number;
	provider?: string;
	model?: string;
	role?: "teacher" | "examiner";
}

function ledgerEvent(options: LedgerEventOptions): FixtureEvent {
	return {
		eventId: options.eventId,
		timestamp: iso(options.timestampMs),
		...(options.courseId !== undefined ? { courseId: options.courseId } : {}),
		sourceKind: options.sourceKind ?? "practice",
		nodeId: options.nodeId ?? "n_linear",
		status: options.status ?? "demonstrated",
		...(options.errorKind ? { errorKind: options.errorKind } : {}),
		tierEvaluated: 2,
		directAttempt: options.directAttempt ?? true,
		hintRung: options.hintRung ?? 0,
		...(options.confidence !== undefined ? { confidence: options.confidence } : {}),
		provider: options.provider ?? "provider_a",
		model: options.model ?? "model_a",
		...(options.role ? { role: options.role } : {}),
	};
}

interface QuizChatOptions {
	chatId: string;
	callId: string;
	timestampMs: number;
	correct: boolean;
	courseId?: string;
	nodeId?: string;
	confidencePercent?: number;
	provider?: string;
	model?: string;
}

function quizChat(options: QuizChatOptions): ChatRecord {
	const {
		chatId,
		callId,
		timestampMs,
		correct,
		courseId,
		nodeId = "n_linear",
		confidencePercent = 80,
		provider = "provider_a",
		model = "model_a",
	} = options;
	return {
		id: chatId,
		title: "Synthetic follow-up fixture",
		createdAt: iso(timestampMs - 1000),
		updatedAt: iso(timestampMs + 1000),
		version: 3,
		kind: "teach",
		...(courseId ? { learningContext: { courseId, targetNodeIds: [nodeId], source: "nodes" } } : {}),
		messages: [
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
							question: "Synthetic check?",
							options: [
								{ label: "A", value: "a" },
								{ label: "B", value: "b" },
							],
							correctAnswer: "a",
							explanation: "Synthetic explanation.",
						},
					},
				],
				stopReason: "toolUse",
				timestamp: timestampMs - 1000,
				provider,
				model,
			},
			{
				id: `${chatId}_result_${callId}`,
				role: "toolResult",
				toolCallId: callId,
				toolName: "quiz",
				isError: false,
				timestamp: timestampMs,
				content: [{ type: "text", text: "{}" }],
				details: {
					kind: "quiz",
					tool: "quiz",
					questionType: "check",
					questionText: "Synthetic check?",
					dontKnow: false,
					answers: [],
					correct,
					confidence: confidencePercent,
					answeredAt: iso(timestampMs),
				},
			},
		],
	} as unknown as ChatRecord;
}

function quizLedgerEvent(options: {
	chatId: string;
	callId: string;
	nodeId?: string;
	courseId: string;
	timestampMs: number;
	correct: boolean;
	confidencePercent: number;
	provider?: string;
	model?: string;
}): FixtureEvent {
	const nodeId = options.nodeId ?? "n_linear";
	return ledgerEvent({
		eventId: `${options.chatId}:${options.callId}:${nodeId}`,
		courseId: options.courseId,
		nodeId,
		sourceKind: "teach_check",
		status: options.correct ? "demonstrated" : "failed",
		timestampMs: options.timestampMs,
		directAttempt: true,
		hintRung: 0,
		confidence: options.confidencePercent / 100,
		provider: options.provider ?? "provider_a",
		model: options.model ?? "model_a",
		role: "teacher",
	});
}

function reportOf(
	chats: ReadonlyArray<ChatRecord>,
	events: ReadonlyArray<FixtureEvent>,
): ModelEffectivenessReport {
	return buildModelEffectivenessReport({
		chats: chats.map((record) => ({ record })),
		events,
	});
}

function groupFor(
	report: ModelEffectivenessReport,
	provider: string,
	model: string,
	role: "teacher" | "examiner",
	courseId: string | null,
): ModelEffectivenessGroup {
	const group = report.groups.find(
		(candidate) =>
			candidate.provider === provider &&
			candidate.model === model &&
			candidate.role === role &&
			candidate.courseId === courseId,
	);
	assert.ok(group, `missing group ${provider}/${model}/${role}/${courseId ?? "null"}`);
	return group;
}

describe("model-effectiveness follow-up metric", () => {
	it("uses the first eligible delayed cross-session retry and ignores later success", () => {
		const courseId = "course_1";
		const nodeId = "n_linear";
		const chat = quizChat({
			chatId: "chat_teach_base",
			callId: "call_base",
			timestampMs: T0,
			correct: false,
			courseId,
			nodeId,
			confidencePercent: 20,
		});
		const events: FixtureEvent[] = [
			quizLedgerEvent({
				chatId: "chat_teach_base",
				callId: "call_base",
				courseId,
				nodeId,
				timestampMs: T0,
				correct: false,
				confidencePercent: 20,
			}),
			// Same session: never a cross-session retry.
			ledgerEvent({
				eventId: "chat_teach_base:call_same:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 25 * HOUR,
				status: "demonstrated",
				provider: "provider_same",
				model: "model_same",
				role: "teacher",
			}),
			// Hinted retry.
			ledgerEvent({
				eventId: "chat_teach_hint:call_hint:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 26 * HOUR,
				status: "demonstrated",
				hintRung: 1,
				provider: "provider_hint",
				model: "model_hint",
				role: "teacher",
			}),
			// Bypassed / regime-bypassed retries.
			ledgerEvent({
				eventId: "chat_teach_bypass:call_bypass:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 27 * HOUR,
				status: "bypassed",
				provider: "provider_bypass",
				model: "model_bypass",
				role: "teacher",
			}),
			ledgerEvent({
				eventId: "chat_teach_regime:call_regime:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 28 * HOUR,
				status: "demonstrated",
				errorKind: "regime_bypassed",
				provider: "provider_regime",
				model: "model_regime",
				role: "teacher",
			}),
			// Synthetic source.
			ledgerEvent({
				eventId: "chat_teach_synth:call_synth:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 30 * HOUR,
				status: "demonstrated",
				provider: "synthetic",
				model: "synthetic-conclude",
				role: "teacher",
			}),
			// Same node, different explicit course.
			ledgerEvent({
				eventId: "chat_teach_othercourse:call_other:n_linear",
				courseId: "course_2",
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 35 * HOUR,
				status: "demonstrated",
				provider: "provider_other",
				model: "model_other",
				role: "teacher",
			}),
			// Same course, different node.
			ledgerEvent({
				eventId: "chat_teach_othernode:call_other:n_other",
				courseId,
				nodeId: "n_other",
				sourceKind: "teach_check",
				timestampMs: T0 + 36 * HOUR,
				status: "demonstrated",
				provider: "provider_other",
				model: "model_other",
				role: "teacher",
			}),
			// First eligible independent no-hint cross-session attempt >=24h: failed.
			ledgerEvent({
				eventId: "chat_teach_first:call_first:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 40 * HOUR,
				status: "failed",
				provider: "provider_retry",
				model: "model_retry",
				role: "teacher",
			}),
			// Later success must not replace the failed first retest for 24h.
			ledgerEvent({
				eventId: "chat_teach_later:call_later:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 48 * HOUR,
				status: "demonstrated",
				provider: "provider_later",
				model: "model_later",
				role: "teacher",
			}),
			// First attempt at/after 7d is successful.
			ledgerEvent({
				eventId: "chat_teach_week:call_week:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 8 * DAY,
				status: "demonstrated",
				provider: "provider_week",
				model: "model_week",
				role: "teacher",
			}),
		];
		const unledgeredCandidate = quizChat({
			chatId: "chat_teach_unledgered",
			callId: "call_unledgered",
			timestampMs: T0 + 29 * HOUR,
			correct: true,
			courseId,
			nodeId,
			provider: "provider_unledgered",
			model: "model_unledgered",
		});

		const report = reportOf([chat, unledgeredCandidate], events);
		const group = groupFor(report, "provider_a", "model_a", "teacher", courseId);

		assert.equal(group.followUp24h.denominator, 1);
		assert.equal(group.followUp24h.numerator, 0, "failed first retest must not count later success");
		assert.equal(group.followUp24h.missing, 0);
		assert.equal(group.followUp24h.value, 0);

		assert.equal(group.followUp7d.denominator, 1);
		assert.equal(group.followUp7d.numerator, 1);
		assert.equal(group.followUp7d.missing, 0);
		assert.equal(group.followUp7d.value, 1);
		assert.equal(group.samples.followUp24h, 1);
		assert.equal(group.samples.followUp7d, 1);
	});

	it("requires ledger-recorded teacher baseline and ignores candidates without ledger evidence", () => {
		const courseId = "course_1";
		const nodeId = "n_linear";
		const base = quizChat({
			chatId: "chat_no_ledger_base",
			callId: "call_base",
			timestampMs: T0,
			correct: true,
			courseId,
			nodeId,
			provider: "provider_no_ledger",
			model: "model_no_ledger",
		});
		const candidate = ledgerEvent({
			eventId: "chat_no_ledger_retry:call_retry:n_linear",
			courseId,
			nodeId,
			sourceKind: "teach_check",
			timestampMs: T0 + 25 * HOUR,
			status: "demonstrated",
			provider: "provider_retry",
			model: "model_retry",
			role: "teacher",
		});
		const report = reportOf([base], [candidate]);
		const group = groupFor(report, "provider_no_ledger", "model_no_ledger", "teacher", courseId);
		assert.equal(group.gradedTeachingQuiz.ledgerRecorded, 0);
		assert.equal(group.followUp24h.denominator, 0);
		assert.equal(group.followUp24h.numerator, 0);
		assert.equal(group.followUp24h.missing, 0);
		assert.equal(group.followUp24h.state, "no-denominator");

		// A ledger-recorded baseline ignores a transcript-only candidate.
		const ledgerBaseChat = quizChat({
			chatId: "chat_ledger_base",
			callId: "call_base",
			timestampMs: T0,
			correct: false,
			courseId,
			nodeId,
			provider: "provider_ledger",
			model: "model_ledger",
		});
		const ledgerBaseEvent = quizLedgerEvent({
			chatId: "chat_ledger_base",
			callId: "call_base",
			courseId,
			nodeId,
			timestampMs: T0,
			correct: false,
			confidencePercent: 30,
			provider: "provider_ledger",
			model: "model_ledger",
		});
		const transcriptOnlyCandidate = quizChat({
			chatId: "chat_candidate_only",
			callId: "call_candidate",
			timestampMs: T0 + 30 * HOUR,
			correct: true,
			courseId,
			nodeId,
			provider: "provider_unused",
			model: "model_unused",
		});
		const secondReport = reportOf([ledgerBaseChat, transcriptOnlyCandidate], [ledgerBaseEvent]);
		const ledgerGroup = groupFor(
			secondReport,
			"provider_ledger",
			"model_ledger",
			"teacher",
			courseId,
		);
		assert.equal(ledgerGroup.followUp24h.denominator, 0);
		assert.equal(ledgerGroup.followUp24h.numerator, 0);
		assert.equal(ledgerGroup.followUp24h.missing, 1);
	});

	it("does not guess a course for null-course follow-up baselines", () => {
		const nodeId = "n_linear";
		const baseline = quizChat({
			chatId: "chat_null_course_base",
			callId: "call_base",
			timestampMs: T0,
			correct: false,
			nodeId,
			provider: "provider_null",
			model: "model_null",
		});
		const baseEvent = ledgerEvent({
			eventId: "chat_null_course_base:call_base:n_linear",
			nodeId,
			sourceKind: "teach_check",
			status: "failed",
			timestampMs: T0,
			provider: "provider_null",
			model: "model_null",
			role: "teacher",
		});
		const candidate = ledgerEvent({
			eventId: "chat_null_course_retry:call_retry:n_linear",
			nodeId,
			sourceKind: "teach_check",
			timestampMs: T0 + 25 * HOUR,
			status: "demonstrated",
			provider: "provider_retry",
			model: "model_retry",
			role: "teacher",
		});
		const report = reportOf([baseline], [baseEvent, candidate]);
		const group = groupFor(report, "provider_null", "model_null", "teacher", null);
		assert.equal(group.followUp24h.denominator, 0);
		assert.equal(group.followUp24h.numerator, 0);
		assert.equal(group.followUp24h.missing, 0);
		assert.equal(group.followUp24h.state, "no-denominator");
	});

	it("uses ledger-recorded practice outcomes as examiner follow-up baselines", () => {
		const courseId = "course_1";
		const nodeId = "n_linear";
		const events: FixtureEvent[] = [
			ledgerEvent({
				eventId: "chat_exam_base:call_base:n_linear",
				courseId,
				nodeId,
				sourceKind: "practice",
				timestampMs: T0,
				status: "failed",
				directAttempt: true,
				hintRung: 0,
				provider: "provider_exam",
				model: "model_exam",
				role: "examiner",
			}),
			// Same session must be ignored.
			ledgerEvent({
				eventId: "chat_exam_base:call_same:n_linear",
				courseId,
				nodeId,
				sourceKind: "practice",
				timestampMs: T0 + 25 * HOUR,
				status: "demonstrated",
				provider: "provider_exam_same",
				model: "model_exam_same",
				role: "examiner",
			}),
			// Hinted retry must be ignored.
			ledgerEvent({
				eventId: "chat_exam_hint:call_hint:n_linear",
				courseId,
				nodeId,
				sourceKind: "practice",
				timestampMs: T0 + 26 * HOUR,
				status: "demonstrated",
				hintRung: 2,
				provider: "provider_exam_hint",
				model: "model_exam_hint",
				role: "examiner",
			}),
			// First eligible independent cross-session retry.
			ledgerEvent({
				eventId: "chat_exam_retry:call_retry:n_linear",
				courseId,
				nodeId,
				sourceKind: "practice",
				timestampMs: T0 + 30 * HOUR,
				status: "demonstrated",
				provider: "provider_exam_retry",
				model: "model_exam_retry",
				role: "examiner",
			}),
		];
		const report = reportOf([], events);
		const group = groupFor(report, "provider_exam", "model_exam", "examiner", courseId);
		assert.equal(group.samples.gradedTeachingQuiz, 0);
		assert.equal(group.followUp24h.denominator, 1);
		assert.equal(group.followUp24h.numerator, 1);
		assert.equal(group.followUp24h.missing, 0);
		assert.equal(group.followUp24h.value, 1);
		assert.equal(group.followUp7d.denominator, 0);
		assert.equal(group.followUp7d.missing, 1);
	});
});

describe("model-effectiveness high-confidence error recurrence", () => {
	it("uses the first eligible independent delayed retry and ignores same-session, hinted, bypassed and early attempts", () => {
		const courseId = "course_1";
		const nodeId = "n_linear";
		const chat = quizChat({
			chatId: "chat_rec_base",
			callId: "call_base",
			timestampMs: T0,
			correct: false,
			courseId,
			nodeId,
			confidencePercent: 90,
		});
		const events: FixtureEvent[] = [
			quizLedgerEvent({
				chatId: "chat_rec_base",
				callId: "call_base",
				courseId,
				nodeId,
				timestampMs: T0,
				correct: false,
				confidencePercent: 90,
			}),
			// Same-session early retry.
			ledgerEvent({
				eventId: "chat_rec_base:call_same:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 1 * HOUR,
				status: "demonstrated",
				provider: "provider_same",
				model: "model_same",
				role: "teacher",
			}),
			// Cross-session but before 24h.
			ledgerEvent({
				eventId: "chat_rec_early:call_early:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 12 * HOUR,
				status: "demonstrated",
				provider: "provider_early",
				model: "model_early",
				role: "teacher",
			}),
			// Hinted delayed retry.
			ledgerEvent({
				eventId: "chat_rec_hint:call_hint:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 25 * HOUR,
				status: "demonstrated",
				hintRung: 1,
				provider: "provider_hint",
				model: "model_hint",
				role: "teacher",
			}),
			// Bypassed delayed retry.
			ledgerEvent({
				eventId: "chat_rec_bypass:call_bypass:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 26 * HOUR,
				status: "bypassed",
				provider: "provider_bypass",
				model: "model_bypass",
				role: "teacher",
			}),
			// Synthetic delayed retry.
			ledgerEvent({
				eventId: "chat_rec_synth:call_synth:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 27 * HOUR,
				status: "demonstrated",
				provider: "synthetic",
				model: "synthetic-conclude",
				role: "teacher",
			}),
			// First eligible independent delayed cross-session retry: still wrong.
			ledgerEvent({
				eventId: "chat_rec_first:call_first:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 30 * HOUR,
				status: "failed",
				provider: "provider_retry",
				model: "model_retry",
				role: "teacher",
			}),
			// Later success must not erase the recurrence of the first retry.
			ledgerEvent({
				eventId: "chat_rec_later:call_later:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 40 * HOUR,
				status: "demonstrated",
				provider: "provider_later",
				model: "model_later",
				role: "teacher",
			}),
		];
		const report = reportOf([chat], events);
		const group = groupFor(report, "provider_a", "model_a", "teacher", courseId);
		assert.equal(group.highConfidenceErrorRecurrence.initialHighConfidenceMisses, 1);
		assert.equal(group.highConfidenceErrorRecurrence.denominator, 1);
		assert.equal(group.highConfidenceErrorRecurrence.numerator, 1);
		assert.equal(group.highConfidenceErrorRecurrence.missing, 0);
		assert.equal(group.highConfidenceErrorRecurrence.value, 1);
		assert.equal(group.samples.highConfidenceErrorRecurrence, 1);
	});

	it("reports missing when only same-session, hinted or bypassed retries exist", () => {
		const courseId = "course_1";
		const nodeId = "n_linear";
		const chat = quizChat({
			chatId: "chat_rec2_base",
			callId: "call_base",
			timestampMs: T0,
			correct: false,
			courseId,
			nodeId,
			confidencePercent: 80,
		});
		const events: FixtureEvent[] = [
			quizLedgerEvent({
				chatId: "chat_rec2_base",
				callId: "call_base",
				courseId,
				nodeId,
				timestampMs: T0,
				correct: false,
				confidencePercent: 80,
			}),
			ledgerEvent({
				eventId: "chat_rec2_base:call_same:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 25 * HOUR,
				status: "failed",
				provider: "provider_same",
				model: "model_same",
				role: "teacher",
			}),
			ledgerEvent({
				eventId: "chat_rec2_hint:call_hint:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 26 * HOUR,
				status: "failed",
				hintRung: 1,
				provider: "provider_hint",
				model: "model_hint",
				role: "teacher",
			}),
			ledgerEvent({
				eventId: "chat_rec2_bypass:call_bypass:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 27 * HOUR,
				status: "bypassed",
				provider: "provider_bypass",
				model: "model_bypass",
				role: "teacher",
			}),
		];
		const report = reportOf([chat], events);
		const group = groupFor(report, "provider_a", "model_a", "teacher", courseId);
		assert.equal(group.highConfidenceErrorRecurrence.initialHighConfidenceMisses, 1);
		assert.equal(group.highConfidenceErrorRecurrence.denominator, 0);
		assert.equal(group.highConfidenceErrorRecurrence.numerator, 0);
		assert.equal(group.highConfidenceErrorRecurrence.missing, 1);
		assert.equal(group.highConfidenceErrorRecurrence.state, "missing");
	});

	it("does not count a later success as recurrence when the first delayed retry succeeds", () => {
		const courseId = "course_1";
		const nodeId = "n_linear";
		const chat = quizChat({
			chatId: "chat_rec3_base",
			callId: "call_base",
			timestampMs: T0,
			correct: false,
			courseId,
			nodeId,
			confidencePercent: 85,
		});
		const events: FixtureEvent[] = [
			quizLedgerEvent({
				chatId: "chat_rec3_base",
				callId: "call_base",
				courseId,
				nodeId,
				timestampMs: T0,
				correct: false,
				confidencePercent: 85,
			}),
			ledgerEvent({
				eventId: "chat_rec3_retry:call_retry:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 25 * HOUR,
				status: "demonstrated",
				provider: "provider_retry",
				model: "model_retry",
				role: "teacher",
			}),
		];
		const report = reportOf([chat], events);
		const group = groupFor(report, "provider_a", "model_a", "teacher", courseId);
		assert.equal(group.highConfidenceErrorRecurrence.initialHighConfidenceMisses, 1);
		assert.equal(group.highConfidenceErrorRecurrence.denominator, 1);
		assert.equal(group.highConfidenceErrorRecurrence.numerator, 0);
		assert.equal(group.highConfidenceErrorRecurrence.value, 0);
	});

	it("requires ledger-recorded high-confidence baseline before recurrence measurement", () => {
		const courseId = "course_1";
		const nodeId = "n_linear";
		const chat = quizChat({
			chatId: "chat_rec4_base",
			callId: "call_base",
			timestampMs: T0,
			correct: false,
			courseId,
			nodeId,
			confidencePercent: 95,
		});
		const events: FixtureEvent[] = [
			ledgerEvent({
				eventId: "chat_rec4_retry:call_retry:n_linear",
				courseId,
				nodeId,
				sourceKind: "teach_check",
				timestampMs: T0 + 25 * HOUR,
				status: "failed",
				provider: "provider_retry",
				model: "model_retry",
				role: "teacher",
			}),
		];
		const report = reportOf([chat], events);
		const group = groupFor(report, "provider_a", "model_a", "teacher", courseId);
		assert.equal(group.gradedTeachingQuiz.ledgerRecorded, 0);
		assert.equal(group.highConfidenceErrorRecurrence.initialHighConfidenceMisses, 0);
		assert.equal(group.highConfidenceErrorRecurrence.denominator, 0);
		assert.equal(group.highConfidenceErrorRecurrence.numerator, 0);
		assert.equal(group.highConfidenceErrorRecurrence.missing, 0);
	});

	it("documents the follow-up and recurrence methodology in limitations", () => {
		const joined = MODEL_EFFECTIVENESS_LIMITATIONS.join("\n");
		assert.match(joined, /first chronological eligible independent, no-hint, cross-session ledger-recorded retry/i);
		assert.match(joined, /ledger-recorded practice outcomes/i);
		assert.match(joined, /first eligible independent no-hint delayed \(>=24h\)/i);
		assert.match(joined, /bypassed attempts are excluded/i);
	});
});
