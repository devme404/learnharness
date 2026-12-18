import { test } from "node:test";
import assert from "node:assert/strict";
import { quizConfidence, recoverQuizConfidence } from "../src/core/epistemic/quiz-confidence.ts";
import type { EpistemicEvent } from "../src/core/contracts/epistemic.ts";

test("quiz confidence is recovered only for the same course, call and verdict, without ledger writes", () => {
	assert.equal(quizConfidence(90), 0.9);
	assert.equal(quizConfidence(1), 0.01);
	assert.equal(quizConfidence(101), undefined);
	const event: EpistemicEvent = {
		eventId: "chat_example:call:1:n", nodeId: "n", courseId: "c",
		timestamp: "2026-12-01T00:00:00Z", status: "failed", sourceKind: "teach_check",
		tierEvaluated: 1, directAttempt: true, hintRung: 0,
	};
	const results = recoverQuizConfidence([event, { ...event, courseId: "other" },
		{ ...event, status: "demonstrated" }, { ...event, confidence: 0.3 }], id => ({
		id, learningContext: { courseId: "c" }, messages: [{
			id: "m", role: "toolResult", toolCallId: "call:1", toolName: "quiz", timestamp: 1,
			content: [], isError: false, details: { correct: false, confidence: 100 },
		}],
	}));
	assert.deepEqual(results.map(x => x.confidence), [1, undefined, undefined, 0.3]);
	assert.equal(event.confidence, undefined);
});
