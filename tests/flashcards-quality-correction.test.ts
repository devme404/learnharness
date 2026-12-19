import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCandidateFromSeed,
  buildKeyConditionCandidate,
  buildMissedQuestionCandidate,
  buildPracticeReasoningCandidates,
} from "../components/flashcards/candidate-source.ts";
import type { LhMessage } from "../src/core/index.ts";
import {
  buildAnswer,
  normalizeOptions,
  resolveCorrect,
  type QuestionData,
} from "../src/core/question-core.ts";

const options = normalizeOptions([
  { label: "增大", value: "up" },
  { label: "减小", value: "down" },
]);

function quizWith(question: string, explanation: string): QuestionData {
  return {
    id: "q-context",
    kind: "quiz",
    question,
    mode: "single-select",
    options,
    correctIndices: resolveCorrect("down", options).indices,
    explanation,
    createdAt: "2026-12-13T00:00:00.000Z",
  };
}

const outcome = (question: string) => ({
  key: "miss-context",
  questionText: question,
  correct: false,
  dontKnow: false,
  confidence: 80,
  answeredAt: "2026-12-13T00:01:00.000Z",
});

function practiceWithReviewCard(reviewCard: { question: string; answer: string } | null): LhMessage[] {
  const problem = {
    type: "toolCall",
    id: "call-problem",
    name: "problem",
    arguments: {
      statement: "求两球之间的引力。",
      modelSolution: "使用万有引力定律。",
      mode: "recall",
      target: ["node-1"],
    },
  };
  const conclude = {
    type: "toolCall",
    id: "call-conclude",
    name: "conclude",
    arguments: {
      outcome: "surrendered",
      verdict: "漏掉了距离平方反比。",
      ...(reviewCard === null ? {} : { reviewCard }),
      missClass: "structural",
      rung: null,
      retest: false,
    },
  };
  return [
    { id: "assistant-problem", role: "assistant", content: [problem], timestamp: 1 },
    {
      id: "result-problem",
      role: "toolResult",
      toolCallId: "call-problem",
      toolName: "problem",
      isError: false,
      content: [],
      timestamp: 2,
    },
    {
      id: "thinking-1",
      role: "custom",
      customType: "practice-thinking",
      content: "",
      display: true,
      details: { problemCallId: "call-problem", text: "我用了恒定引力公式。" },
      timestamp: 3,
    },
    { id: "assistant-conclude", role: "assistant", content: [conclude], timestamp: 4 },
    {
      id: "result-conclude",
      role: "toolResult",
      toolCallId: "call-conclude",
      toolName: "conclude",
      isError: false,
      content: [],
      timestamp: 5,
    },
  ] as unknown as LhMessage[];
}

describe("recommendation quality correction", () => {
  it("omits context-dependent missed checks such as 在上述双球近似下 unless the question stands alone", () => {
    const contextQuestion = "在上述双球近似下，两球间距增大时其引力如何变化？";
    const contextAnswer = buildAnswer(
      quizWith(contextQuestion, "万有引力与距离平方成反比。"),
      { values: ["down"], confidence: 80 },
      "quiz",
    );
    assert.equal(
      buildMissedQuestionCandidate(outcome(contextQuestion), contextAnswer),
      null,
      "a check that depends on prior setup is not a usable standalone card",
    );

    const standaloneQuestion = "两个半径均为 R、质量均为 m 的均匀球体相距 d 时，d 增大时引力如何变化？";
    const standaloneAnswer = buildAnswer(
      quizWith(standaloneQuestion, "万有引力与距离平方成反比。"),
      { values: ["down"], confidence: 80 },
      "quiz",
    );
    const standalone = buildMissedQuestionCandidate(outcome(standaloneQuestion), standaloneAnswer);
    assert.ok(standalone);
    assert.match(standalone.question, /两个半径均为 R/);
  });

  it("never exposes raw regime values through missed checks, key conditions, or practice seeds", () => {
    const question = "两个半径均为 R 的均匀球体相距 d 时，d 增大时引力如何变化？";
    const rawExplanation = buildAnswer(
      quizWith(question, "standard"),
      { values: ["down"], confidence: 80 },
      "quiz",
    );
    assert.equal(
      buildMissedQuestionCandidate(outcome(question), rawExplanation),
      null,
      "raw regime explanations are omitted",
    );
    assert.equal(
      buildKeyConditionCandidate({
        sourceKey: "key_condition:ctx",
        question: "在上述双球近似下，这个条件何时成立？",
        answer: "Re(s) > ROC",
      }),
      null,
    );
    assert.equal(
      buildKeyConditionCandidate({
        sourceKey: "key_condition:raw-regime",
        question: "该近似的适用条件是什么？",
        answer: "only_when_finite",
      }),
      null,
    );
    assert.equal(
      buildCandidateFromSeed({
        kind: "missed_question",
        origin: "missed_practice",
        sourceKey: "missed_practice:p:ctx",
        question: "在上述双球近似下，关键一步是什么？",
        answer: "**反馈：** 漏掉了距离平方反比。",
      }),
      null,
    );
    assert.equal(
      buildCandidateFromSeed({
        kind: "missed_question",
        origin: "missed_practice",
        sourceKey: "missed_practice:p:raw",
        question: "两个球体相距 d 时引力随 d 如何变化？",
        answer: "standard",
      }),
      null,
    );
  });

  it("filters context-dependent practice review cards before seeding", () => {
    assert.equal(
      buildPracticeReasoningCandidates(
        practiceWithReviewCard({
          question: "在上述双球近似下，为什么引力与距离平方成反比？",
          answer: "因为万有引力定律中距离因子被平方。",
        }),
        { sessionId: "practice-ctx" },
      ).length,
      0,
    );
    const standalone = buildPracticeReasoningCandidates(
      practiceWithReviewCard({
        question: "两个质点相距 d 时，为什么引力大小与 d 的平方成反比？",
        answer: "万有引力定律中距离项按平方衰减。",
      }),
      { sessionId: "practice-ok" },
    );
    assert.equal(standalone.length, 1);
    assert.match(standalone[0]!.question ?? "", /两个质点相距 d/);
  });
});
