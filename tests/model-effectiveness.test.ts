/**
 * Local model-effectiveness dashboard semantics:
 * - actual per-turn assistant model/provider + role + explicit course grouping
 * - transcript-backed graded teaching quiz evidence even when ledger is missing
 * - teacher confidence normalization (percent vs fraction)
 * - independently verified follow-ups >=24h and >=7d, high-confidence recurrence
 * - measured submitted timer-only problem time/efficiency
 * - exclusions (summaries, drills, external sync, synthetic, sidecar kinds)
 * - missing vs no-denominator vs real 0/n, mixed models, sample limits
 * - server/API aggregate-only payload (no transcript content)
 */
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ChatRecord, EpistemicEvent } from "../src/core/contracts.ts";
import { ModelEffectivenessPanel } from "../components/model-effectiveness-panel.tsx";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	buildModelEffectivenessReport,
	MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS,
	MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS,
	normalizeTeacherConfidence,
	ratioMetric,
	type ModelEffectivenessInput,
} from "../src/core/model-effectiveness.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;
const DAY = 86_400_000;
const SECRET_QUESTION = "SECRET_QUESTION_TEXT_SHOULD_NEVER_APPEAR";
const SECRET_ANSWER = "SECRET_ANSWER_TEXT_SHOULD_NEVER_APPEAR";

const usage: AssistantMessage["usage"] = {
	input: 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(id: string, timestamp: number, content = "learner message"): LhMessage {
	return { id, role: "user", content, timestamp } as unknown as LhMessage;
}

function assistant(
	id: string,
	timestamp: number,
	provider: string,
	model: string,
	content: AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
): LhMessage {
	return {
		id,
		role: "assistant",
		content,
		api: "openai-completions",
		provider,
		model,
		usage,
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
		...extra,
	} as unknown as LhMessage;
}

function toolResult(
	id: string,
	timestamp: number,
	toolCallId: string,
	toolName: string,
	details: unknown,
): LhMessage {
	return {
		id,
		role: "toolResult",
		toolCallId,
		toolName,
		content: [],
		details,
		isError: false,
		timestamp,
	} as unknown as LhMessage;
}

function quizCall(
	callId: string,
	nodeId: string,
	graphNodeId?: string,
): AssistantMessage["content"][number] {
	return {
		type: "toolCall",
		id: callId,
		name: "quiz",
		arguments: {
			type: "check",
			nodeId,
			...(graphNodeId ? { graphNodeId } : {}),
			question: SECRET_QUESTION,
			options: [
				{ label: "Right", value: "right" },
				{ label: "Wrong", value: "wrong" },
			],
			correctAnswer: "right",
			explanation: SECRET_ANSWER,
		},
	};
}

function quizAnswerResult(
	id: string,
	timestamp: number,
	callId: string,
	correct: boolean,
	confidence?: number,
): LhMessage {
	return toolResult(id, timestamp, callId, "quiz", {
		kind: "quiz",
		tool: "quiz",
		questionType: "check",
		questionText: SECRET_QUESTION,
		dontKnow: false,
		options: [],
		answers: [{ index: 1, label: "Right", value: "right" }],
		correct,
		...(confidence === undefined ? {} : { confidence }),
		answeredAt: iso(timestamp),
	});
}

function teachChat(input: {
	id: string;
	courseId: string;
	targetNodeIds?: string[];
	messages: LhMessage[];
	settingsModel?: { provider: string; id: string };
}): ChatRecord {
	return {
		id: input.id,
		title: `SECRET_TITLE_${input.id}`,
		createdAt: iso(T0),
		updatedAt: iso(T0 + 30 * DAY),
		kind: "teach",
		messages: input.messages,
		learningContext: {
			courseId: input.courseId,
			...(input.targetNodeIds ? { targetNodeIds: input.targetNodeIds } : {}),
		},
		settings: input.settingsModel
			? { model: input.settingsModel }
			: undefined,
	};
}

function event(partial: Partial<EpistemicEvent> & Pick<EpistemicEvent, "eventId" | "nodeId">): EpistemicEvent {
	return {
		timestamp: iso(T0),
		courseId: "course_a",
		sourceKind: "practice",
		status: "failed",
		tierEvaluated: 1,
		directAttempt: true,
		hintRung: 0,
		...partial,
	};
}

function problemCall(callId: string, target: string[]): AssistantMessage["content"][number] {
	return {
		type: "toolCall",
		id: callId,
		name: "problem",
		arguments: {
			statement: "SECRET_PROBLEM",
			mode: "recall",
			target,
			modelSolution: "SECRET_SOLUTION",
		},
	};
}

function concludeCall(
	callId: string,
	outcome: string,
	rung: string | null,
	nodeId: string,
	status = "demonstrated",
): AssistantMessage["content"][number] {
	return {
		type: "toolCall",
		id: callId,
		name: "conclude",
		arguments: {
			outcome,
			verdict: "SECRET_VERDICT",
			rung,
			missClass: null,
			retest: false,
			nodeAttributions: [{ nodeId, status }],
		},
	};
}

function practiceChat(input: {
	id: string;
	courseId: string;
	provider: string;
	model: string;
	items: Array<
		| {
				kind: "concluded";
				problemCallId: string;
				concludeCallId: string;
				target: string;
				outcome: string;
				rung: string | null;
				status?: string;
				baseMs: number;
		  }
		| { kind: "dismissed"; problemCallId: string; baseMs: number }
	>;
}): ChatRecord {
	const messages: LhMessage[] = [user(`${input.id}_u0`, T0)];
	for (const item of input.items) {
		const target = "target" in item ? item.target : "n_dismissed";
		messages.push(
			assistant(
				`${input.id}_pose_${item.problemCallId}`,
				item.baseMs,
				input.provider,
				input.model,
				[problemCall(item.problemCallId, [target])],
			),
			toolResult(
				`${input.id}_pose_ack_${item.problemCallId}`,
				item.baseMs,
				item.problemCallId,
				"problem",
				null,
			),
		);
		if (item.kind === "concluded") {
			messages.push(
				assistant(
					`${input.id}_conclude_${item.concludeCallId}`,
					item.baseMs + 60_000,
					input.provider,
					input.model,
					[
						concludeCall(
							item.concludeCallId,
							item.outcome,
							item.rung,
							item.target,
							item.status ?? "demonstrated",
						),
					],
				),
				toolResult(
					`${input.id}_conclude_ack_${item.concludeCallId}`,
					item.baseMs + 60_000,
					item.concludeCallId,
					"conclude",
					null,
				),
			);
		} else {
			messages.push({
				id: `${input.id}_dismiss_${item.problemCallId}`,
				role: "custom",
				customType: "problem-dismissed",
				content: "",
				display: true,
				details: { problemCallId: item.problemCallId },
				timestamp: item.baseMs + 30_000,
			} as unknown as LhMessage);
		}
	}
	return {
		id: input.id,
		title: `SECRET_TITLE_${input.id}`,
		createdAt: iso(T0),
		updatedAt: iso(T0 + 30 * DAY),
		kind: "practice",
		messages,
		learningContext: { courseId: input.courseId },
	};
}

function buildMainFixture(): {
	input: ModelEffectivenessInput;
	teachA: ChatRecord;
	teachB: ChatRecord;
	practiceT: ChatRecord;
	practiceE: ChatRecord;
} {
	const answer1 = T0 + 2_000;
	const answer2 = T0 + 12_000;
	const answer3 = T0 + 22_000;
	const answer4 = T0 + 32_000;

	const teachA = teachChat({
		id: "chat_eff_teach_a",
		courseId: "course_a",
		targetNodeIds: ["n_a", "n_b"],
		settingsModel: { provider: "decoy-provider", id: "decoy-model" },
		messages: [
			user("ta_u0", T0),
			assistant("ta_pose1", T0 + 1_000, "prov-a", "model-a", [quizCall("q1", "plan-1", "n_a")]),
			quizAnswerResult("ta_ans1", answer1, "q1", true, 90),
			assistant("ta_resp1", answer1 + 500, "prov-a", "model-a", [{ type: "text", text: "ok" }], {
				durationMs: 2_000,
			}),
			user("ta_u1", answer1 + 3_000),
			assistant("ta_pose2", T0 + 11_000, "prov-b", "model-b", [quizCall("q2", "plan-1", "n_a")]),
			quizAnswerResult("ta_ans2", answer2, "q2", false, 50),
			assistant("ta_resp2", answer2 + 500, "prov-b", "model-b", [{ type: "text", text: "ok" }], {
				durationMs: 1_000,
			}),
			user("ta_u2", answer2 + 3_000),
			assistant("ta_pose3", T0 + 21_000, "prov-c", "model-c", [quizCall("q3", "plan-2", "n_c")]),
			quizAnswerResult("ta_ans3", answer3, "q3", false, 80),
			assistant("ta_resp3", answer3 + 500, "prov-c", "model-c", [{ type: "text", text: "ok" }]),
			user("ta_u3", answer3 + 3_000),
			assistant("ta_pose4", T0 + 31_000, "prov-g", "model-g", [quizCall("q4", "plan-3", "n_g")]),
			quizAnswerResult("ta_ans4", answer4, "q4", false),
			assistant("ta_resp4", answer4 + 500, "prov-g", "model-g", [{ type: "text", text: "ok" }], {
				durationMs: 500,
			}),
			user("ta_u4", answer4 + 3_000),
			{
				id: "ta_summary",
				role: "custom",
				customType: "compaction",
				content: "SECRET_SUMMARY_CONTENT",
				display: true,
				details: { firstKeptMessageId: "ta_u4", tokensBefore: 100, at: iso(answer4 + 4_000) },
				timestamp: answer4 + 4_000,
			} as unknown as LhMessage,
		],
	});

	const teachB = teachChat({
		id: "chat_eff_teach_b",
		courseId: "course_b",
		targetNodeIds: ["n_c"],
		messages: [
			user("tb_u0", T0),
			assistant("tb_pose1", T0 + 100_000, "prov-c", "model-c", [quizCall("bq1", "plan-b", "n_c")]),
			quizAnswerResult("tb_ans1", T0 + 101_000, "bq1", true, 100),
			assistant("tb_resp1", T0 + 101_500, "prov-c", "model-c", [{ type: "text", text: "ok" }], {
				durationMs: 1_000,
			}),
			user("tb_u1", T0 + 102_000),
		],
	});

	const practiceT = practiceChat({
		id: "chat_eff_practice_t",
		courseId: "course_a",
		provider: "prov-t",
		model: "model-t",
		items: [
			{
				kind: "concluded",
				problemCallId: "p1",
				concludeCallId: "c1",
				target: "n_p",
				outcome: "solved",
				rung: "R0",
				baseMs: T0 + 200_000,
			},
			{
				kind: "concluded",
				problemCallId: "p2",
				concludeCallId: "c2",
				target: "n_p",
				outcome: "solvedWithHints",
				rung: "R1",
				baseMs: T0 + 300_000,
			},
			{ kind: "dismissed", problemCallId: "p3", baseMs: T0 + 400_000 },
			{
				kind: "concluded",
				problemCallId: "p4",
				concludeCallId: "c4",
				target: "n_p",
				outcome: "solved",
				rung: "R0",
				baseMs: T0 + 500_000,
			},
		],
	});

	const practiceE = practiceChat({
		id: "chat_eff_practice_e",
		courseId: "course_a",
		provider: "prov-e",
		model: "model-e",
		items: [
			{
				kind: "concluded",
				problemCallId: "pe1",
				concludeCallId: "ce1",
				target: "n_e",
				outcome: "solved",
				rung: "R0",
				baseMs: T0 + 600_000,
			},
		],
	});

	const events: EpistemicEvent[] = [
		// q1 ledger match (normalized fraction).
		event({
			eventId: `${teachA.id}:q1:n_a`,
			timestamp: iso(answer1),
			courseId: "course_a",
			nodeId: "n_a",
			sourceKind: "teach_check",
			status: "demonstrated",
			confidence: 0.9,
		}),
		// q4 ledger match with legacy percentage confidence 90 -> 0.9.
		event({
			eventId: `${teachA.id}:q4:n_g`,
			timestamp: iso(answer4),
			courseId: "course_a",
			nodeId: "n_g",
			sourceKind: "teach_check",
			status: "failed",
			confidence: 90,
		}),
		// q3 ledger match (fraction confidence) — needed for verified follow-up/recurrence baselines.
		event({
			eventId: `${teachA.id}:q3:n_c`,
			timestamp: iso(answer3),
			courseId: "course_a",
			nodeId: "n_c",
			sourceKind: "teach_check",
			status: "failed",
			confidence: 0.8,
		}),
		// Course B's quiz has a matching ledger row too.
		event({
			eventId: `${teachB.id}:bq1:n_c`,
			timestamp: iso(T0 + 101_000),
			courseId: "course_b",
			nodeId: "n_c",
			sourceKind: "teach_check",
			status: "demonstrated",
			confidence: 1,
		}),
		// Later recurrence evidence for q4's high-confidence miss (independent session, >=24h).
		event({
			eventId: `chat_eff_followup_g:n_g`,
			timestamp: iso(answer4 + 25 * HOUR),
			courseId: "course_a",
			nodeId: "n_g",
			status: "failed",
		}),
		// Independent follow-ups for n_a in course_a from a different session (24h+ and 7d+).
		event({
			eventId: `chat_eff_followup:follow24:n_a`,
			timestamp: iso(T0 + 2 * DAY),
			courseId: "course_a",
			nodeId: "n_a",
			status: "demonstrated",
		}),
		event({
			eventId: `chat_eff_followup:follow7d:n_a`,
			timestamp: iso(T0 + 8 * DAY),
			courseId: "course_a",
			nodeId: "n_a",
			status: "demonstrated",
		}),
		// Same node n_c verified only in course_b: must not verify course_a's q3.
		event({
			eventId: `chat_eff_followup_b:follow24:n_c`,
			timestamp: iso(T0 + 2 * DAY),
			courseId: "course_b",
			nodeId: "n_c",
			status: "demonstrated",
		}),
		// Excluded ledger rows: summary, external sync, legacy drill, session_complete.
		event({
			eventId: `${teachA.id}:summary:n_a`,
			timestamp: iso(T0 + 3 * DAY),
			courseId: "course_a",
			nodeId: "n_a",
			sourceKind: "section_summary",
			status: "demonstrated",
		}),
		event({
			eventId: `${teachA.id}:external:n_a`,
			timestamp: iso(T0 + 3 * DAY),
			courseId: "course_a",
			nodeId: "n_a",
			sourceKind: "external_sync",
			status: "demonstrated",
		}),
		event({
			eventId: "drill:legacy:n_a",
			timestamp: iso(T0 + 3 * DAY),
			courseId: "course_a",
			nodeId: "n_a",
			status: "demonstrated",
		}),
		event({
			eventId: `${teachA.id}:complete:n_a`,
			timestamp: iso(T0 + 3 * DAY),
			courseId: "course_a",
			nodeId: "n_a",
			sourceKind: "session_complete",
			status: "demonstrated",
		}),
	];

	return {
		input: {
			chats: [
				{ record: teachA },
				{ record: teachB },
				{
					record: practiceT,
					timing: [
						{ problemCallId: "p1", activeMs: 60_000, submitted: true },
						{ problemCallId: "p2", activeMs: 90_000, submitted: true },
						{ problemCallId: "p3", activeMs: 30_000, submitted: true },
						{ problemCallId: "p4", activeMs: -1, submitted: true },
						{ problemCallId: "p5", activeMs: 5_000, submitted: false },
						{ problemCallId: "unknown", activeMs: 1_000, submitted: true },
					],
				},
				{ record: practiceE },
			],
			events,
		},
		teachA,
		teachB,
		practiceT,
		practiceE,
	};
}

function groupFor(
	report: ReturnType<typeof buildModelEffectivenessReport>,
	provider: string,
	model: string,
	role: "teacher" | "examiner",
	courseId: string | null,
) {
	const found = report.groups.find(
		(group) =>
			group.provider === provider &&
			group.model === model &&
			group.role === role &&
			group.courseId === courseId,
	);
	assert.ok(found, `group ${provider}:${model}/${role}/${courseId}`);
	return found;
}

describe("model effectiveness — confidence and metric states", () => {
	it("normalizes teacher confidence from fraction and percentage conventions", () => {
		assert.equal(normalizeTeacherConfidence(0.7), 0.7);
		assert.equal(normalizeTeacherConfidence(70), 0.7);
		assert.equal(normalizeTeacherConfidence(90, "percent"), 0.9);
		assert.equal(normalizeTeacherConfidence(1, "percent"), 0.01);
		assert.equal(normalizeTeacherConfidence(1), 1);
		assert.equal(normalizeTeacherConfidence(90, "fraction"), null);
		assert.equal(normalizeTeacherConfidence(-1), null);
		assert.equal(normalizeTeacherConfidence(101), null);
		assert.equal(normalizeTeacherConfidence(Number.NaN), null);
	});

	it("distinguishes missing, no-denominator and a real 0/n result", () => {
		const none = ratioMetric(0, 0, 0);
		assert.equal(none.state, "no-denominator");
		assert.equal(none.value, null);
		const missing = ratioMetric(0, 0, 3);
		assert.equal(missing.state, "missing");
		assert.equal(missing.value, null);
		assert.equal(missing.missing, 3);
		const zero = ratioMetric(0, 4);
		assert.equal(zero.state, "observed");
		assert.equal(zero.value, 0);
		assert.equal(zero.numerator, 0);
		assert.equal(zero.denominator, 4);
		assert.equal(zero.lowSample, true);
		const full = ratioMetric(5, 5);
		assert.equal(full.value, 1);
		assert.equal(full.lowSample, false);
	});
});

describe("model effectiveness — real evidence semantics", () => {
	it("groups by actual per-turn assistant model/provider, role and explicit course", () => {
		const { input } = buildMainFixture();
		const report = buildModelEffectivenessReport(input);
		const a = groupFor(report, "prov-a", "model-a", "teacher", "course_a");
		const b = groupFor(report, "prov-b", "model-b", "teacher", "course_a");
		const cA = groupFor(report, "prov-c", "model-c", "teacher", "course_a");
		const cB = groupFor(report, "prov-c", "model-c", "teacher", "course_b");
		const g = groupFor(report, "prov-g", "model-g", "teacher", "course_a");
		const t = groupFor(report, "prov-t", "model-t", "examiner", "course_a");
		const e = groupFor(report, "prov-e", "model-e", "examiner", "course_a");

		// The decoy chat settings model never wins over the actual assistant turn.
		assert.equal(report.groups.some((group) => group.model === "decoy-model"), false);

		// A: 1/1 correct, ledger recorded, latency 2500ms, follow-ups verified.
		assert.equal(a.gradedTeachingQuiz.correct, 1);
		assert.equal(a.gradedTeachingQuiz.total, 1);
		assert.equal(a.gradedTeachingQuiz.ratio.state, "observed");
		assert.equal(a.gradedTeachingQuiz.ratio.value, 1);
		assert.equal(a.gradedTeachingQuiz.ratio.lowSample, true);
		assert.equal(a.gradedTeachingQuiz.ledgerRecorded, 1);
		assert.equal(a.gradedTeachingQuiz.ledgerMissing, 0);
		assert.equal(a.latencyAnswerToTurnEndMs.sampleSize, 1);
		assert.equal(a.latencyAnswerToTurnEndMs.meanMs, 2_500);
		assert.equal(a.followUp24h.state, "observed");
		assert.equal(a.followUp24h.windowMs, MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS);
		assert.equal(a.followUp24h.numerator, 1);
		assert.equal(a.followUp24h.denominator, 1);
		assert.equal(a.followUp7d.windowMs, MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS);
		assert.equal(a.followUp7d.numerator, 1);
		assert.equal(a.followUp7d.denominator, 1);

		// B: real 0/1 result (not missing), missing ledger, latency 1500ms.
		assert.equal(b.gradedTeachingQuiz.correct, 0);
		assert.equal(b.gradedTeachingQuiz.total, 1);
		assert.equal(b.gradedTeachingQuiz.ratio.state, "observed");
		assert.equal(b.gradedTeachingQuiz.ratio.value, 0);
		assert.equal(b.gradedTeachingQuiz.ledgerRecorded, 0);
		assert.equal(b.gradedTeachingQuiz.ledgerMissing, 1);
		assert.equal(b.latencyAnswerToTurnEndMs.meanMs, 1_500);
		// Without a ledger baseline the follow-up metrics have no denominator
		// (never fabricated from transcript-only evidence).
		assert.equal(b.followUp24h.state, "no-denominator");
		assert.equal(b.followUp7d.state, "no-denominator");

		// C course_a: no duration metadata -> latency missing; no same-course
		// follow-up on n_c -> follow-up missing, not verified by course_b.
		assert.equal(cA.gradedTeachingQuiz.ratio.state, "observed");
		assert.equal(cA.gradedTeachingQuiz.ratio.value, 0);
		assert.equal(cA.latencyAnswerToTurnEndMs.state, "missing");
		assert.equal(cA.latencyAnswerToTurnEndMs.missing, 1);
		assert.equal(cA.followUp24h.state, "missing");
		assert.equal(cA.followUp24h.missing, 1);
		assert.equal(cA.followUp7d.state, "missing");
		assert.equal(cA.highConfidenceErrorRecurrence.state, "missing");
		assert.equal(cA.highConfidenceErrorRecurrence.initialHighConfidenceMisses, 1);

		// C course_b: same model, different course -> own group with verified follow-up.
		assert.equal(cB.gradedTeachingQuiz.ratio.value, 1);
		assert.equal(cB.followUp24h.state, "observed");
		assert.equal(cB.followUp24h.numerator, 1);
		assert.equal(cB.followUp24h.denominator, 1);
		assert.equal(cB.followUp7d.state, "missing");

		// G: transcript confidence missing, ledger percentage 90 normalizes to
		// 0.9 and counts as high-confidence; next outcome failed -> recurrence.
		assert.equal(g.gradedTeachingQuiz.total, 1);
		assert.equal(g.gradedTeachingQuiz.ledgerRecorded, 1);
		assert.equal(g.highConfidenceErrorRecurrence.state, "observed");
		assert.equal(g.highConfidenceErrorRecurrence.numerator, 1);
		assert.equal(g.highConfidenceErrorRecurrence.denominator, 1);
		assert.equal(g.highConfidenceErrorRecurrence.initialHighConfidenceMisses, 1);
		assert.equal(g.latencyAnswerToTurnEndMs.meanMs, 1_000);

		// G follow-up: delayed retry was >=24h and failed -> real 0/1 at 24h.
		assert.equal(g.followUp24h.state, "observed");
		assert.equal(g.followUp24h.numerator, 0);
		assert.equal(g.followUp24h.denominator, 1);
		assert.equal(g.followUp7d.state, "missing");

		// T examiner: measured submitted timed items only; unresolved item is
		// missing for efficiency, invalid active time is missing for time.
		assert.equal(t.role, "examiner");
		assert.equal(t.timedProblems.submitted, 4);
		assert.equal(t.timedProblems.measuredTime.state, "observed");
		assert.equal(t.timedProblems.measuredTime.sampleSize, 3);
		assert.equal(t.timedProblems.measuredTime.missing, 1);
		assert.equal(t.timedProblems.measuredTime.meanMs, 60_000);
		assert.equal(t.timedProblems.measuredTime.medianMs, 60_000);
		assert.equal(t.timedProblems.measuredTime.minMs, 30_000);
		assert.equal(t.timedProblems.measuredTime.maxMs, 90_000);
		assert.equal(t.timedProblems.measuredTime.lowSample, true);
		assert.equal(t.timedProblems.independentSolved.state, "observed");
		assert.equal(t.timedProblems.independentSolved.numerator, 2);
		assert.equal(t.timedProblems.independentSolved.denominator, 3);
		assert.equal(t.timedProblems.independentSolved.missing, 1);
		assert.equal(t.timedProblems.independentSolvedCount, 2);
		assert.equal(t.timedProblems.assistedSolvedCount, 1);
		assert.equal(t.timedProblems.unsolvedCount, 0);
		assert.equal(t.timedProblems.unresolvedOutcomeCount, 1);
		assert.equal(t.timedProblems.timePerIndependentSolvedMs.sampleSize, 1);
		assert.equal(t.timedProblems.timePerIndependentSolvedMs.missing, 1);
		assert.equal(t.latencyAnswerToTurnEndMs.state, "no-denominator");
		assert.equal(t.gradedTeachingQuiz.ratio.state, "no-denominator");
		assert.equal(t.highConfidenceErrorRecurrence.state, "no-denominator");

		// E has no submitted timing rows: timed metrics are no-denominator.
		assert.equal(e.timedProblems.submitted, 0);
		assert.equal(e.timedProblems.measuredTime.state, "no-denominator");
		assert.equal(e.timedProblems.independentSolved.state, "no-denominator");
		assert.equal(e.timedProblems.timePerIndependentSolvedMs.state, "no-denominator");

		// Exclusions: summary/external/drill/session_complete ledger rows never count.
		assert.ok(report.totals.ledgerEventsIgnored >= 4);
		assert.equal(a.gradedTeachingQuiz.ledgerRecorded, 1);
		assert.equal(b.gradedTeachingQuiz.ledgerRecorded, 0);
		assert.equal(cA.gradedTeachingQuiz.ledgerRecorded, 1);
		assert.equal(cB.gradedTeachingQuiz.ledgerRecorded, 1);
		assert.equal(g.gradedTeachingQuiz.ledgerRecorded, 1);
		// Unattributed follow-up ledger rows are visible in totals but never
		// fabricated into an "unknown" model group.
		assert.ok(report.totals.unattributedEvidence >= 3);
		assert.equal(report.groups.some((group) => group.provider === "unknown"), false);

		// Transcript/problem text never appears in the DTO.
		const serialized = JSON.stringify(report);
		for (const secret of [
			SECRET_QUESTION,
			SECRET_ANSWER,
			"SECRET_PROBLEM",
			"SECRET_SOLUTION",
			"SECRET_VERDICT",
			"SECRET_SUMMARY_CONTENT",
			"SECRET_TITLE",
		]) {
			assert.equal(serialized.includes(secret), false, `${secret} must not reach the report`);
		}
	});

	it("applies sample limits: low-sample flags, group cap, and explicit truncation coverage", () => {
		const { input } = buildMainFixture();
		const report = buildModelEffectivenessReport(input);
		const limited = buildModelEffectivenessReport({
			...input,
			options: { maxGroups: 2, minSampleSize: 10 },
		});
		assert.equal(limited.groups.length, 2);
		assert.equal(limited.totals.groupsBeforeLimit, report.totals.groupsBeforeLimit);
		assert.equal(limited.totals.truncatedGroups, report.totals.groupsBeforeLimit - 2);
		assert.ok(limited.totals.truncatedGroups > 0);
		const first = limited.groups[0]!;
		if (first.gradedTeachingQuiz.ratio.state === "observed") {
			assert.equal(first.gradedTeachingQuiz.ratio.lowSample, true);
		}
	});
});

describe("model effectiveness — unique delayed retest occurrences", () => {
	it("counts one independent delayed retest once across six repeated teaching baselines per window", () => {
		const chat = teachChat({
			id: "chat_dup_teach",
			courseId: "course_dup",
			targetNodeIds: ["n_dup"],
			messages: [],
		});
		const messages: LhMessage[] = [user("dup_u0", T0)];
		const ledgerEvents: EpistemicEvent[] = [];
		for (let i = 0; i < 6; i++) {
			const poseAt = T0 + 1_000 + i * 10_000;
			const answerAt = poseAt + 1_000;
			messages.push(
				assistant(`dup_pose_${i}`, poseAt, "prov-dup", "model-dup", [
					quizCall(`dq${i}`, "plan-dup", "n_dup"),
				]),
				quizAnswerResult(`dup_ans_${i}`, answerAt, `dq${i}`, true, 80),
				assistant(`dup_resp_${i}`, answerAt + 500, "prov-dup", "model-dup", [
					{ type: "text", text: "ok" },
				]),
				user(`dup_u${i + 1}`, answerAt + 3_000),
			);
			ledgerEvents.push(
				event({
					eventId: `${chat.id}:dq${i}:n_dup`,
					timestamp: iso(answerAt),
					courseId: "course_dup",
					nodeId: "n_dup",
					sourceKind: "teach_check",
					status: "demonstrated",
					confidence: 0.8,
				}),
			);
		}
		const teach = { ...chat, messages };
		const report = buildModelEffectivenessReport({
			chats: [{ record: teach }],
			events: [
				...ledgerEvents,
				// Same-session retry is excluded even though it is earlier.
				event({
					eventId: `${teach.id}:call_same:n_dup`,
					timestamp: iso(T0 + 30 * HOUR),
					courseId: "course_dup",
					nodeId: "n_dup",
					status: "failed",
				}),
				// First independent eligible retry wins over the later failure.
				event({
					eventId: "chat_dup_retest:call_first:n_dup",
					timestamp: iso(T0 + 2 * DAY),
					courseId: "course_dup",
					nodeId: "n_dup",
					status: "demonstrated",
				}),
				event({
					eventId: "chat_dup_retest_late:call_late:n_dup",
					timestamp: iso(T0 + 3 * DAY),
					courseId: "course_dup",
					nodeId: "n_dup",
					status: "failed",
				}),
				// Separate 7d window occurrence, still counted once for all baselines.
				event({
					eventId: "chat_dup_retest_7d:call_7d:n_dup",
					timestamp: iso(T0 + 8 * DAY),
					courseId: "course_dup",
					nodeId: "n_dup",
					status: "demonstrated",
				}),
			],
		});
		const group = groupFor(report, "prov-dup", "model-dup", "teacher", "course_dup");
		assert.equal(group.gradedTeachingQuiz.total, 6);
		assert.equal(group.gradedTeachingQuiz.correct, 6);
		assert.equal(group.gradedTeachingQuiz.ledgerRecorded, 6);
		assert.equal(group.followUp24h.state, "observed");
		assert.equal(group.followUp24h.numerator, 1);
		assert.equal(group.followUp24h.denominator, 1);
		assert.equal(group.samples.followUp24h, 1);
		assert.equal(group.followUp7d.state, "observed");
		assert.equal(group.followUp7d.numerator, 1);
		assert.equal(group.followUp7d.denominator, 1);
		assert.equal(group.samples.followUp7d, 1);
	});

	it("uses conservative mixed multi-node verdicts for follow-up and recurrence while keeping raw initial counts", () => {
		const chat = teachChat({
			id: "chat_mix_teach",
			courseId: "course_mix",
			targetNodeIds: ["n_mix"],
			messages: [
				user("mix_u0", T0),
				assistant("mix_pose_1", T0 + 1_000, "prov-mix", "model-mix", [
					quizCall("mix_q1", "plan-mix", "n_mix"),
				]),
				quizAnswerResult("mix_ans_1", T0 + 2_000, "mix_q1", false, 90),
				assistant("mix_resp_1", T0 + 2_500, "prov-mix", "model-mix", [
					{ type: "text", text: "ok" },
				]),
				user("mix_u1", T0 + 5_000),
				assistant("mix_pose_2", T0 + 10_000, "prov-mix", "model-mix", [
					quizCall("mix_q2", "plan-mix", "n_mix"),
				]),
				quizAnswerResult("mix_ans_2", T0 + 11_000, "mix_q2", false, 90),
				assistant("mix_resp_2", T0 + 11_500, "prov-mix", "model-mix", [
					{ type: "text", text: "ok" },
				]),
				user("mix_u2", T0 + 14_000),
			],
		});
		const report = buildModelEffectivenessReport({
			chats: [{ record: chat }],
			events: [
				event({
					eventId: `${chat.id}:mix_q1:n_mix`,
					timestamp: iso(T0 + 2_000),
					courseId: "course_mix",
					nodeId: "n_mix",
					sourceKind: "teach_check",
					status: "failed",
					confidence: 0.9,
				}),
				event({
					eventId: `${chat.id}:mix_q2:n_mix`,
					timestamp: iso(T0 + 11_000),
					courseId: "course_mix",
					nodeId: "n_mix",
					sourceKind: "teach_check",
					status: "failed",
					confidence: 0.9,
				}),
				// One retest occurrence (same session + tool call) with mixed node verdicts.
				event({
					eventId: "chat_mix_retest:call_mix:n_mix",
					timestamp: iso(T0 + 2 * DAY),
					courseId: "course_mix",
					nodeId: "n_mix",
					status: "demonstrated",
				}),
				event({
					eventId: "chat_mix_retest:call_mix:n_other",
					timestamp: iso(T0 + 2 * DAY + 60_000),
					courseId: "course_mix",
					nodeId: "n_other",
					status: "failed",
				}),
			],
		});
		const group = groupFor(report, "prov-mix", "model-mix", "teacher", "course_mix");
		assert.equal(group.gradedTeachingQuiz.total, 2);
		assert.equal(group.highConfidenceErrorRecurrence.initialHighConfidenceMisses, 2);
		assert.equal(group.samples.highConfidenceErrorRecurrence, 2);
		assert.equal(group.followUp24h.state, "observed");
		assert.equal(group.followUp24h.numerator, 0);
		assert.equal(group.followUp24h.denominator, 1);
		assert.equal(group.highConfidenceErrorRecurrence.state, "observed");
		assert.equal(group.highConfidenceErrorRecurrence.numerator, 1);
		assert.equal(group.highConfidenceErrorRecurrence.denominator, 1);
	});

	it("counts one all-pass multi-node retest occurrence once across nodes", () => {
		const chat = teachChat({
			id: "chat_multi_teach",
			courseId: "course_multi",
			targetNodeIds: ["n_a", "n_b"],
			messages: [
				user("multi_u0", T0),
				assistant("multi_pose_1", T0 + 1_000, "prov-multi", "model-multi", [
					quizCall("multi_q1", "plan-multi", "n_a"),
				]),
				quizAnswerResult("multi_ans_1", T0 + 2_000, "multi_q1", true, 80),
				assistant("multi_resp_1", T0 + 2_500, "prov-multi", "model-multi", [
					{ type: "text", text: "ok" },
				]),
				user("multi_u1", T0 + 5_000),
				assistant("multi_pose_2", T0 + 10_000, "prov-multi", "model-multi", [
					quizCall("multi_q2", "plan-multi", "n_b"),
				]),
				quizAnswerResult("multi_ans_2", T0 + 11_000, "multi_q2", true, 80),
				assistant("multi_resp_2", T0 + 11_500, "prov-multi", "model-multi", [
					{ type: "text", text: "ok" },
				]),
				user("multi_u2", T0 + 14_000),
			],
		});
		const report = buildModelEffectivenessReport({
			chats: [{ record: chat }],
			events: [
				event({
					eventId: `${chat.id}:multi_q1:n_a`,
					timestamp: iso(T0 + 2_000),
					courseId: "course_multi",
					nodeId: "n_a",
					sourceKind: "teach_check",
					status: "demonstrated",
					confidence: 0.8,
				}),
				event({
					eventId: `${chat.id}:multi_q2:n_b`,
					timestamp: iso(T0 + 11_000),
					courseId: "course_multi",
					nodeId: "n_b",
					sourceKind: "teach_check",
					status: "demonstrated",
					confidence: 0.8,
				}),
				event({
					eventId: "chat_multi_retest:call_multi:n_a",
					timestamp: iso(T0 + 2 * DAY),
					courseId: "course_multi",
					nodeId: "n_a",
					status: "demonstrated",
				}),
				event({
					eventId: "chat_multi_retest:call_multi:n_b",
					timestamp: iso(T0 + 2 * DAY + 60_000),
					courseId: "course_multi",
					nodeId: "n_b",
					status: "demonstrated",
				}),
			],
		});
		const group = groupFor(report, "prov-multi", "model-multi", "teacher", "course_multi");
		assert.equal(group.gradedTeachingQuiz.total, 2);
		assert.equal(group.followUp24h.state, "observed");
		assert.equal(group.followUp24h.numerator, 1);
		assert.equal(group.followUp24h.denominator, 1);
		assert.equal(group.samples.followUp24h, 1);
	});
});

describe("model effectiveness — server and API aggregate surface", () => {
	it("reads saved chats, ledger and measured practice timing without exposing transcripts", async () => {
		const { chatStore } = await import("../src/store/chats.ts");
		const { epistemicStore } = await import("../src/store/epistemic.ts");
		const { recordPracticeTiming } = await import("../src/server/practice-timing.ts");
		const { readModelEffectiveness } = await import("../src/server/model-effectiveness.ts");
		const route = await import("../app/api/model-effectiveness/route.ts");

		const t0 = Date.now() - 3 * DAY;
		const teach = chatStore.createChat("SECRET_API_TITLE", "teach", {
			courseId: "course_api",
			targetNodeIds: ["n_api"],
		});
		chatStore.saveMessages(teach.id, [
			user("api_u0", t0),
			assistant("api_pose", t0 + 1_000, "api-prov", "api-model", [
				quizCall("api_q1", "plan-api", "n_api"),
			]),
			quizAnswerResult("api_ans", t0 + 2_000, "api_q1", true, 80),
			assistant("api_resp", t0 + 2_500, "api-prov", "api-model", [{ type: "text", text: "ok" }], {
				durationMs: 1_200,
			}),
			user("api_u1", t0 + 4_000),
		]);
		const practice = practiceChat({
			id: chatStore.createChat("SECRET_API_PRACTICE", "practice", {
				courseId: "course_api",
			}).id,
			courseId: "course_api",
			provider: "api-exam",
			model: "exam-model",
			items: [
				{
					kind: "concluded",
					problemCallId: "api_p1",
					concludeCallId: "api_c1",
					target: "n_api",
					outcome: "solved",
					rung: "R0",
					baseMs: t0 + 10_000,
				},
			],
		});
		chatStore.saveMessages(practice.id, practice.messages);
		const timed = recordPracticeTiming(practice.id, {
			problemCallId: "api_p1",
			activeMs: 4_200,
			submitted: true,
		});
		assert.equal(timed.ok, true);
		const appended = epistemicStore.appendEvents([
			event({
				eventId: `${teach.id}:api_q1:n_api`,
				timestamp: iso(t0 + 2_000),
				courseId: "course_api",
				nodeId: "n_api",
				sourceKind: "teach_check",
				status: "demonstrated",
			}),
		]);
		assert.equal(appended, 1);

		const report = readModelEffectiveness();
		const teacher = groupFor(report, "api-prov", "api-model", "teacher", "course_api");
		assert.equal(teacher.gradedTeachingQuiz.correct, 1);
		assert.equal(teacher.gradedTeachingQuiz.ledgerRecorded, 1);
		assert.equal(teacher.latencyAnswerToTurnEndMs.meanMs, 1_700);
		const examiner = groupFor(report, "api-exam", "exam-model", "examiner", "course_api");
		assert.equal(examiner.timedProblems.measuredTime.meanMs, 4_200);
		assert.equal(examiner.timedProblems.independentSolved.value, 1);

		const response = await route.GET();
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.ok(Array.isArray(body.groups));
		const serialized = JSON.stringify(body);
		assert.equal(serialized.includes("SECRET_API_TITLE"), false);
		assert.equal(serialized.includes(SECRET_QUESTION), false);
		assert.equal(serialized.includes(SECRET_ANSWER), false);
	});

	it("renders the compact Today panel collapsed without fetching", () => {
		const html = renderToStaticMarkup(React.createElement(ModelEffectivenessPanel));
		assert.match(html, /data-testid="model-effectiveness-panel"/);
		assert.match(html, /Model effectiveness/);
		assert.match(html, /aria-expanded="false"/);
		assert.doesNotMatch(html, /Reading local observations/);
		assert.match(html, /max-w-\[1240px\]/);
		const embeddedHtml = renderToStaticMarkup(
			React.createElement(ModelEffectivenessPanel, { embedded: true }),
		);
		assert.match(embeddedHtml, /data-testid="model-effectiveness-panel"/);
		assert.doesNotMatch(embeddedHtml, /max-w-\[1240px\]/);
	});
});
