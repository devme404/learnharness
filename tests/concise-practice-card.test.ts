import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import { buildPracticeReasoningCandidates } from "../components/flashcards/candidate-source.ts";
import { concludeInputObject, concludeTool, createPracticeGate } from "../src/agent/tools/practice.ts";
import type { LhMessage } from "../src/core/index.ts";

type ReviewCard = { question: string; answer: string };

function practiceMessages(options: {
  outcome?: string;
  statement?: string;
  verdict?: string;
  reasoning?: string;
  modelSolution?: string;
  reviewCard?: ReviewCard;
} = {}): LhMessage[] {
  const problem = {
    type: "toolCall",
    id: "call-problem",
    name: "problem",
    arguments: {
      statement: options.statement ?? "求复合函数的导数。",
      modelSolution: options.modelSolution ?? "先设内层函数，再逐层求导。",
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
      verdict: options.verdict ?? "应使用链式法则，并乘以内层函数的导数。",
      missClass: "structural",
      rung: null,
      retest: false,
      ...(options.reviewCard ? { reviewCard: options.reviewCard } : {}),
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

const VALID_CARD: ReviewCard = {
  question: "复合函数求导时漏乘内层导数，会漏掉哪一个因子？",
  answer: "\\([f(g(x))]'=f'(g(x))g'(x)\\)，必须乘以内层函数的导数。",
};

const CONCLUDE_BASE = {
  outcome: "surrendered",
  verdict: "应使用链式法则，并乘以内层函数的导数。",
  rung: null,
  missClass: "structural",
  retest: false,
} as const;

describe("concise practice flashcard review suggestion", () => {
  it("exposes an optional reviewCard on conclude without making grading depend on it", async () => {
    const reviewSchema = (concludeInputObject.properties as Record<string, unknown>).reviewCard as {
      description?: string;
      properties?: Record<string, { description?: string }>;
    };
    assert.ok(reviewSchema, "conclude schema carries the optional reviewCard field");
    const described = [
      reviewSchema.description ?? "",
      ...Object.values(reviewSchema.properties ?? {}).map((property) => property.description ?? ""),
    ].join(" ");
    assert.match(described, /OPTIONAL/i);
    assert.match(described, /Chinese/i);
    assert.match(described, /140/);
    assert.match(described, /240/);
    assert.match(described, /misconception|missed condition/i);
    assert.match(described, /verbatim/i);
    assert.match(described, /no new model request/i);

    assert.equal(Value.Check(concludeInputObject, CONCLUDE_BASE), true, "reviewCard is optional");
    assert.equal(Value.Check(concludeInputObject, { ...CONCLUDE_BASE, reviewCard: VALID_CARD }), true);

    const overlong = {
      question: "复合函数求导时漏乘内层导数".repeat(20),
      answer: "应乘以内层导数。".repeat(60),
    };
    assert.equal(
      Value.Check(concludeInputObject, { ...CONCLUDE_BASE, reviewCard: overlong }),
      true,
      "invalid suggestions still pass tool validation so grading cannot break",
    );

    const activeProblemMessages = [
      {
        id: "assistant-problem",
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-problem",
            name: "problem",
            arguments: { statement: "求复合函数的导数。", mode: "recall", target: ["node-1"] },
          },
        ],
        timestamp: 1,
      },
      {
        id: "result-problem",
        role: "toolResult",
        toolCallId: "call-problem",
        toolName: "problem",
        content: [],
        isError: false,
        timestamp: 2,
      },
    ] as unknown as LhMessage[];
    const gate = createPracticeGate({
      chatId: "chat-1",
      chatStore: { getChat: () => ({ messages: activeProblemMessages, kind: "practice" }) },
    });
    const result = await concludeTool(gate).execute("call-conclude", {
      ...CONCLUDE_BASE,
      reviewCard: overlong,
    } as never);
    assert.equal(result.isError, undefined, "conclude grading still succeeds");
    assert.equal(result.terminate, undefined);
    assert.equal(gate.problemActive, false, "the problem gate is freed");
  });

  it("uses a valid grounded reviewCard verbatim and never echoes learner work or model solution", () => {
    const hugeWork = "我直接把外函数求导，忘记乘内层导数。" + "草稿".repeat(3000);
    const hugeSolution = "先设内层函数，再逐层求导。" + "解答".repeat(3000);
    const seeds = buildPracticeReasoningCandidates(
      practiceMessages({
        reasoning: hugeWork,
        modelSolution: hugeSolution,
        reviewCard: VALID_CARD,
      }),
      { sessionId: "practice-1" },
    );
    assert.equal(seeds.length, 1);
    const seed = seeds[0]!;
    assert.equal(seed.question, VALID_CARD.question);
    assert.equal(seed.answer, VALID_CARD.answer);
    assert.equal(seed.origin, "missed_practice");
    assert.equal(seed.sourceKey, "missed_practice:practice-1:call-problem");
    assert.ok([...seed.question!].length <= 140);
    assert.ok([...seed.answer!].length <= 240);
    assert.doesNotMatch(seed.question!, /草稿|我直接把外函数求导/);
    assert.doesNotMatch(seed.answer!, /草稿|解答解答|先设内层函数/);
  });

  it("rejects invalid reviewCard suggestions at recommendation time", () => {
    const cases: Array<{ label: string; card: ReviewCard; reasoning?: string }> = [
      {
        label: "overlong question",
        card: { question: "复合函数求导时漏乘内层导数会怎样？" + "长".repeat(140), answer: VALID_CARD.answer },
      },
      {
        label: "overlong answer",
        card: { question: VALID_CARD.question, answer: "应乘以内层导数。" + "长".repeat(250) },
      },
      {
        label: "non-Chinese question",
        card: { question: "Why is the inner derivative missing here?", answer: VALID_CARD.answer },
      },
      {
        label: "generic question",
        card: { question: "这道题错在哪里？", answer: VALID_CARD.answer },
      },
      {
        label: "generic answer",
        card: { question: VALID_CARD.question, answer: "答案" },
      },
      {
        label: "reference to the original problem",
        card: { question: "原题中复合函数求导漏乘内层导数会怎样？", answer: VALID_CARD.answer },
      },
      {
        label: "boilerplate",
        card: { question: VALID_CARD.question, answer: "参考解答：应乘以内层导数。" },
      },
      {
        label: "verbatim student work",
        card: {
          question: "为什么“我直接把外函数求导，忘记乘内层导数”不对？",
          answer: VALID_CARD.answer,
        },
      },
    ];
    for (const entry of cases) {
      assert.equal(
        buildPracticeReasoningCandidates(
          practiceMessages({ reviewCard: entry.card, ...(entry.reasoning ? { reasoning: entry.reasoning } : {}) }),
        ).length,
        0,
        `${entry.label} must be rejected`,
      );
    }
  });

  it("falls back only to a short standalone statement and compact corrective feedback", () => {
    const hugeWork = "我直接把外函数求导，忘记乘内层导数。" + "草稿".repeat(2000);
    const hugeSolution = "先设内层函数，再逐层求导。" + "解答".repeat(1000);
    const seeds = buildPracticeReasoningCandidates(
      practiceMessages({
        reasoning: hugeWork,
        modelSolution: hugeSolution,
        statement: "求复合函数的导数。",
        verdict: "应使用链式法则，并乘以内层函数的导数。",
      }),
      { sessionId: "legacy" },
    );
    assert.equal(seeds.length, 1);
    const seed = seeds[0]!;
    assert.equal(seed.question, "求复合函数的导数。");
    assert.equal(seed.answer, "应使用链式法则，并乘以内层函数的导数。");
    assert.doesNotMatch(seed.question ?? "", /我直接|请回顾|当时的思路|关键一步/);
    assert.doesNotMatch(seed.answer ?? "", /参考解答|反馈|先设内层函数|解答解答/);
    assert.ok([...seed.question!].length <= 140);
    assert.ok([...seed.answer!].length <= 240);
  });

  it("skips legacy fallback for long, multi-part, referential, boilerplate or non-compact cards", () => {
    const cases: Array<{ label: string; statement?: string; verdict?: string }> = [
      {
        label: "long statement",
        statement: "求复合函数的导数。" + "很长".repeat(100),
      },
      {
        label: "multi-part statement",
        statement: "求复合函数的导数，并说明链式法则的使用条件。",
      },
      {
        label: "referential statement",
        statement: "如图，求复合函数的导数。",
      },
      {
        label: "boilerplate feedback",
        verdict: "参考解答：应使用链式法则。",
      },
      {
        label: "long feedback",
        verdict: "应使用链式法则。" + "很长的反馈".repeat(80),
      },
      {
        label: "non-compact feedback",
        verdict: "第一句。第二句。第三句。第四句。",
      },
    ];
    for (const entry of cases) {
      assert.equal(
        buildPracticeReasoningCandidates(
          practiceMessages({
            ...(entry.statement !== undefined ? { statement: entry.statement } : {}),
            ...(entry.verdict !== undefined ? { verdict: entry.verdict } : {}),
          }),
        ).length,
        0,
        `${entry.label} must be skipped`,
      );
    }
  });

  it("ignores reviewCard for ineligible outcomes or missing learner reasoning", () => {
    assert.equal(
      buildPracticeReasoningCandidates(practiceMessages({ outcome: "solved", reviewCard: VALID_CARD })).length,
      0,
    );
    assert.equal(
      buildPracticeReasoningCandidates(practiceMessages({ outcome: "dismissed", reviewCard: VALID_CARD })).length,
      0,
    );
    assert.equal(
      buildPracticeReasoningCandidates(practiceMessages({ reasoning: "", reviewCard: VALID_CARD })).length,
      0,
    );
  });
});
