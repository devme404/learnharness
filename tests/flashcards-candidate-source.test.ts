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
  { label: "Mercury", value: "mercury" },
  { label: "Venus", value: "venus" },
]);
const quiz: QuestionData = {
  id: "q",
  kind: "quiz",
  question: "Which planet is closest to the Sun?",
  mode: "single-select",
  options,
  correctIndices: resolveCorrect("mercury", options).indices,
  explanation: "Mercury is innermost.",
  createdAt: "2026-12-13T00:00:00.000Z",
};
const outcome = {
  key: "miss-1",
  questionText: quiz.question,
  correct: false,
  dontKnow: false,
  confidence: 90,
  answeredAt: "2026-12-13T00:01:00.000Z",
};

describe("flashcard candidate source quality", () => {
  it("grounds a missed check in a self-contained question, correct options and saved explanation", () => {
    const answer = buildAnswer(quiz, { values: ["venus"], confidence: 90 }, "quiz");
    const source = buildMissedQuestionCandidate(outcome, answer, {
      sessionId: "chat-1",
      nodeId: "node-1",
    });
    assert.ok(source);
    assert.equal(source.kind, "missed_question");
    assert.equal(source.origin, "missed_check");
    assert.equal(source.sourceKey, "missed_question:chat-1:miss-1");
    assert.equal(source.question, quiz.question);
    assert.match(source.answer, /正确答案：.*Mercury/);
    assert.match(source.answer, /解析：.*Mercury is innermost\./);
    assert.equal(source.nodeId, "node-1");
    assert.doesNotMatch(source.answer, /Venus/, "never copies the incorrect submission as the key");
  });

  it("expands option-referential questions and rejects low-quality missed checks", () => {
    const answer = buildAnswer(
      { ...quiz, question: "Which of the following is closest to the Sun?" },
      { values: ["venus"], confidence: 90 },
      "quiz",
    );
    const referential = buildMissedQuestionCandidate(
      { ...outcome, questionText: "Which of the following is closest to the Sun?" },
      answer,
    );
    assert.ok(referential);
    assert.match(referential.question, /选项：/);
    assert.match(referential.question, /- Mercury/);

    assert.equal(
      buildMissedQuestionCandidate(outcome, buildAnswer({ ...quiz, explanation: "" }, { values: ["venus"] }, "quiz")),
      null,
      "missing explanation is not a high-quality recommendation",
    );
    assert.equal(
      buildMissedQuestionCandidate({ ...outcome, questionText: "Why?" }, answer),
      null,
      "bare prompts are not self-contained",
    );
    assert.equal(
      buildMissedQuestionCandidate({ ...outcome, correct: true }, answer),
      null,
      "correct checks are not missed checks",
    );
  });

  it("never offers generic English regime templates or raw regime values as key conditions", () => {
    assert.equal(
      buildKeyConditionCandidate({
        sourceKey: "key_condition:n1:0",
        label: "Laplace transform",
        condition: "Re(s) > ROC",
      }),
      null,
      "no generic English template is invented",
    );
    assert.equal(
      buildKeyConditionCandidate({
        sourceKey: "key_condition:n1:1",
        question: "When does Laplace transform apply?",
        answer: "Re(s) > ROC",
      }),
      null,
    );
    assert.equal(
      buildKeyConditionCandidate({
        sourceKey: "key_condition:n1:2",
        question: "拉普拉斯变换在什么条件下收敛？",
        answer: "standard",
      }),
      null,
      "raw regime values are never offered",
    );
    const source = buildKeyConditionCandidate({
      sourceKey: "key_condition:n1:3",
      nodeId: "n1",
      question: "拉普拉斯变换在什么条件下收敛？",
      answer: "Re(s) > ROC",
    });
    assert.ok(source);
    assert.equal(source.kind, "key_condition");
    assert.equal(source.origin, "key_condition");
    assert.equal(source.deckName, "关键条件");
    assert.equal(source.sourceKey, "key_condition:n1:3");
  });

  it("keeps explicit practice-reasoning seeds grounded and rejects raw key-condition seeds without questions", () => {
    const practice = buildCandidateFromSeed({
      kind: "missed_question",
      origin: "missed_practice",
      sourceKey: "missed_practice:chat:call",
      question: "原题……\n\n请指出关键一步。",
      answer: "**反馈：** 漏了边界条件。",
      nodeId: "node-1",
      sessionId: "chat",
    });
    assert.ok(practice);
    assert.equal(practice.origin, "missed_practice");
    assert.equal(practice.kind, "missed_question");
    assert.equal(
      buildCandidateFromSeed({
        sourceKey: "key_condition:raw",
        nodeId: "n1",
        label: "X",
        condition: "only_when_finite",
      }),
      null,
    );
  });
});

function practiceMessages(options: { outcome?: string; verdict?: string; reasoning?: string } = {}): LhMessage[] {
  const problem = {
    type: "toolCall",
    id: "call-problem",
    name: "problem",
    arguments: {
      statement: "求复合函数的导数并说明链式法则的使用条件。",
      modelSolution: "先设内层函数，再逐层求导。",
      mode: "composition",
      target: ["node-1"],
    },
  };
  const conclude = {
    type: "toolCall",
    id: "call-conclude",
    name: "conclude",
    arguments: {
      outcome: options.outcome ?? "surrendered",
      verdict: options.verdict ?? "漏掉了内层函数的导数，链式法则要乘以内层导数。",
      reviewCard: {
        question: "链式法则求导时，为什么还要乘以内层函数的导数？",
        answer: "复合变化率是两层变化率的乘积，漏掉内层导数会只计算外层变化率。",
      },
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
      details: {
        problemCallId: "call-problem",
        text: options.reasoning ?? "我直接把外函数求导，忘记乘内层导数。",
      },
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

describe("practice reasoning candidates from saved feedback", () => {
  it("builds one grounded Chinese reasoning card from missed practice, learner reasoning and saved feedback", () => {
    const seeds = buildPracticeReasoningCandidates(practiceMessages(), { sessionId: "practice-1" });
    assert.equal(seeds.length, 1);
    const seed = seeds[0]!;
    assert.equal(seed.kind, "missed_question");
    assert.equal(seed.origin, "missed_practice");
    assert.equal(seed.sourceKey, "missed_practice:practice-1:call-problem");
    assert.equal(seed.nodeId, "node-1");
    assert.match(seed.question ?? "", /链式法则求导时/);
    assert.match(seed.question ?? "", /内层函数的导数/);
    assert.doesNotMatch(seed.question ?? "", /我直接把外函数求导/, "never quotes the learner's work verbatim");
    assert.match(seed.answer ?? "", /复合变化率是两层变化率的乘积/);
    assert.match(seed.answer ?? "", /漏掉内层导数/);
  });

  it("skips solved work, missing feedback or missing learner reasoning", () => {
    assert.equal(
      buildPracticeReasoningCandidates(practiceMessages({ outcome: "solved" }), { sessionId: "p" }).length,
      0,
    );
    assert.equal(
      buildPracticeReasoningCandidates(practiceMessages({ verdict: "" }), { sessionId: "p" }).length,
      0,
    );
    assert.equal(
      buildPracticeReasoningCandidates(practiceMessages({ reasoning: "" }), { sessionId: "p" }).length,
      0,
    );
  });
});
