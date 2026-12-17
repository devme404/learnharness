import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	calibrationFor,
	CONFIDENT_THRESHOLD,
	formatSessionEvidenceSummary,
	gradedOutcomesFromAnswers,
	gradedQuizAnswersFromView,
	readGradedOutcome,
	summarizeAnswerRecords,
	summarizeConfidenceCalibration,
	type GradedQuizOutcome,
} from "../src/core/confidence-calibration.ts";
import { buildAnswer, normalizeOptions, resolveCorrect, type QuestionAnswerData, type QuestionData } from "../src/core/question-core.ts";

const quiz: QuestionData = {
	id: "q",
	kind: "quiz",
	question: "Which planet is closest to the Sun?",
	mode: "single-select",
	options: normalizeOptions([{ label: "Mercury", value: "mercury" }, { label: "Venus", value: "venus" }]),
	correctIndices: resolveCorrect("mercury", normalizeOptions([{ label: "Mercury", value: "mercury" }, { label: "Venus", value: "venus" }])).indices,
	explanation: "Mercury is innermost.",
	createdAt: "2026-12-13T00:00:00.000Z",
};
const ask: QuestionData = {
	id: "a",
	kind: "ask",
	question: "How confident are you?",
	mode: "single-select",
	options: normalizeOptions([{ label: "Very" }, { label: "Somewhat" }]),
	createdAt: "2026-12-13T00:00:00.000Z",
};

function right(confidence?: number): QuestionAnswerData {
	return buildAnswer(quiz, { values: ["mercury"], ...(confidence === undefined ? {} : { confidence }) }, "quiz");
}
function wrong(confidence?: number): QuestionAnswerData {
	return buildAnswer(quiz, { values: ["venus"], ...(confidence === undefined ? {} : { confidence }) }, "quiz");
}

describe("confidence calibration helper", () => {
	it("keeps the 70% confidence boundary and reads verdict/confidence without scores", () => {
		assert.equal(CONFIDENT_THRESHOLD, 70);
		assert.deepEqual(calibrationFor(true, 70), {
			kind: "confident-right", label: "Confident, correct", correct: true, confidence: 70, confident: true, tone: "aligned",
		});
		assert.equal(calibrationFor(true, 50)?.label, "Unsure, correct");
		assert.equal(calibrationFor(false, 70)?.label, "Confident, incorrect");
		assert.equal(calibrationFor(false, 30)?.label, "Unsure, incorrect");
		assert.equal(calibrationFor(true, null), null);
		assert.equal(calibrationFor(true, Number.NaN), null);
		assert.equal(calibrationFor(true, 101), null);
	});

	it("derives only graded submitted quiz outcomes; ungraded and dismissed answers are absent", () => {
		const dismissed = { ...right(90), dismissed: true };
		const malformed = { ...wrong(90), correct: undefined } as unknown as QuestionAnswerData;
		const answerAsAsk = buildAnswer(ask, { values: ["Very"] });
		const explain = buildAnswer({ ...quiz, kind: "explain", mode: "text", options: [] }, { text: "Answer", confidence: 90 });
		const unknown = buildAnswer(quiz, { dontKnow: true });
		assert.equal(readGradedOutcome(dismissed, "x"), null);
		assert.equal(readGradedOutcome(malformed, "x"), null);
		assert.equal(readGradedOutcome(answerAsAsk, "x"), null);
		assert.equal(readGradedOutcome(explain, "x"), null);
		const idk = readGradedOutcome(unknown, "idk");
		assert.deepEqual(idk && { correct: idk.correct, dontKnow: idk.dontKnow, confidence: idk.confidence }, {
			correct: false, dontKnow: true, confidence: null,
		});
		const outcomes = gradedOutcomesFromAnswers([answerAsAsk, dismissed, explain, right(100)]);
		assert.deepEqual(outcomes.map((outcome) => [outcome.correct, outcome.confidence]), [[true, 100]]);
	});

	it("summarizes counts and high-confidence misses in confidence order without zero clutter", () => {
		const outcomes: GradedQuizOutcome[] = [
			{ key: "a", questionText: "Right 100", correct: true, dontKnow: false, confidence: 100 },
			{ key: "b", questionText: "Miss 90", correct: false, dontKnow: false, confidence: 90 },
			{ key: "c", questionText: "Right 50", correct: true, dontKnow: false, confidence: 50 },
			{ key: "d", questionText: "Miss 100", correct: false, dontKnow: false, confidence: 100 },
			{ key: "e", questionText: "Panic 30", correct: false, dontKnow: false, confidence: 30 },
			{ key: "f", questionText: "IDK", correct: false, dontKnow: true, confidence: null },
			{ key: "g", questionText: "Miss no confidence", correct: false, dontKnow: false, confidence: null },
		];
		const summary = summarizeConfidenceCalibration(outcomes);
		assert.equal(summary.checks, 7);
		assert.equal(summary.correct, 2);
		assert.equal(summary.misses, 5);
		assert.equal(summary.notKnown, 1);
		assert.equal(summary.withConfidence, 5);
		assert.equal(summary.confidentRight, 1);
		assert.equal(summary.confidentMisses, 2);
		assert.equal(summary.unsureButRight, 1);
		assert.equal(summary.caughtGaps, 1);
		assert.deepEqual(summary.highConfidenceMisses.map((miss) => [miss.key, miss.confidence]), [["d", 100], ["b", 90]]);
		assert.equal(formatSessionEvidenceSummary(summary), "Evidence from this session: 7 checks · 2 confident misses · 1 unsure but right · 1 unsure miss");
	});

	it("summarizes raw local answers and omits the line when no graded answers exist", () => {
		const summary = summarizeAnswerRecords([
			right(90),
			wrong(100),
			wrong(50),
			buildAnswer(ask, { values: ["Very"] }),
			buildAnswer(quiz, { dontKnow: true }),
		]);
		assert.equal(summary.checks, 4);
		assert.equal(summary.confidentMisses, 1);
		assert.equal(summary.unsureButRight, 0);
		assert.equal(formatSessionEvidenceSummary(summary), "Evidence from this session: 4 checks · 1 confident miss · 1 unsure miss");
		assert.equal(formatSessionEvidenceSummary(summarizeAnswerRecords([buildAnswer(ask, { values: ["Very"] })])), null);
	});

	it("omits zero counts from the summary line and keeps a single-check line concise", () => {
		const summary = summarizeAnswerRecords([right(100)]);
		assert.equal(formatSessionEvidenceSummary(summary), "Evidence from this session: 1 check");
	});

	it("gathers native graded quiz answers once, ignoring plugins, compaction, and ungraded records", () => {
		const answers = gradedQuizAnswersFromView([
			{
				id: "assistant-1",
				parts: [
					{ type: "tool-quiz", state: "output-available", output: right(90), sourceMessageId: "pose-1", sourceContentIndex: 0, toolCallId: "call-1" },
					{ type: "tool-probe", state: "output-available", output: wrong(90), sourceMessageId: "pose-2", sourceContentIndex: 0, toolCallId: "call-2" },
					// Duplicate variant/occurrence never counts twice.
					{ type: "tool-quiz", state: "output-available", output: right(90), sourceMessageId: "pose-1", sourceContentIndex: 0, toolCallId: "call-1" },
					// Plugin question annotation/output never leaks into native evidence.
					{ type: "tool-quiz", state: "output-available", pluginQuestion: { status: "posed" }, output: right(100), sourceMessageId: "pose-3", sourceContentIndex: 0, toolCallId: "call-3" },
					{ type: "tool-quiz", state: "output-available", output: buildAnswer(ask, { values: ["Very"] }), sourceMessageId: "pose-4", sourceContentIndex: 0, toolCallId: "call-4" },
					{ type: "tool-explain", state: "output-available", output: buildAnswer({ ...quiz, kind: "explain", mode: "text", options: [] }, { text: "Answer", confidence: 90 }), sourceMessageId: "pose-5", sourceContentIndex: 0, toolCallId: "call-5" },
					{ type: "tool-quiz", state: "input-available", output: right(100), sourceMessageId: "pose-6", sourceContentIndex: 0, toolCallId: "call-6" },
				],
			},
			{ id: "compaction", parts: [{ type: "data-compaction", output: right(100) }] },
		]);
		assert.deepEqual(answers.map((answer) => [answer.kind, answer.correct, answer.confidence]), [
			["quiz", true, 90],
			["quiz", false, 90],
		]);
	});
});
