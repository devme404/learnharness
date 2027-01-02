import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { AnsweredCard } from "../components/answered-card.tsx";
import {
  SessionEvidenceLedger,
  SessionEvidenceProvider,
} from "../components/session/session-evidence.tsx";
import {
  buildAnswer,
  normalizeOptions,
  resolveCorrect,
  type QuestionData,
} from "../src/core/question-core.ts";

const dom = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  CustomEvent: dom.window.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  getComputedStyle: () => ({ overflowY: "visible" }),
});
Object.defineProperty(dom.window.HTMLElement.prototype, "focus", { configurable: true, writable: true, value() {} });
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value() {} });
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, "defaultValue", {
  configurable: true,
  get() { return this.textContent; },
  set(text: string) { this.textContent = text; },
});
const { createRoot } = await import("react-dom/client");

function makeQuiz(
  id: string,
  question: string,
  labels: Array<[label: string, value: string]>,
  correctValue: string,
  explanation: string,
): QuestionData {
  const options = normalizeOptions(labels.map(([label, value]) => ({ label, value })));
  return {
    id,
    kind: "quiz",
    question,
    mode: "single-select",
    options,
    correctIndices: resolveCorrect(correctValue, options).indices,
    explanation,
    createdAt: "2026-12-13T00:00:00.000Z",
  };
}

const mathQuiz = makeQuiz(
  "q-math",
  "若 $f(x)=x^2$，则 $f'(2)$ 等于多少？",
  [["$4$", "4"], ["$2$", "2"]],
  "4",
  "幂函数求导得 $2x$，代入 $x=2$ 得 $4$。",
);
const whyQuiz = makeQuiz(
  "q-why",
  "为什么导数符号可以判断单调区间？",
  [["导数正负决定函数增减", "sign"], ["导数绝对值决定增减", "abs"]],
  "sign",
  "在区间上导数大于零则递增，小于零则递减。",
);
const chainQuiz = makeQuiz(
  "q-chain",
  "链式法则中内层导数为什么不能省略？",
  [["复合变化率要乘以内层变化率", "chain"], ["外层导数已经包含内层", "outer"]],
  "chain",
  "复合函数的瞬时变化率是两层变化率的乘积。",
);
const noExplanationQuiz = makeQuiz(
  "q-no-explanation",
  "这个缺少解析的题目不应被推荐。",
  [["正确选项", "a"], ["错误选项", "b"]],
  "a",
  "",
);
const wrongMath = buildAnswer(mathQuiz, { values: ["2"], confidence: 95 }, "quiz");
const wrongWhy = buildAnswer(whyQuiz, { values: ["abs"], confidence: 50 }, "quiz");
const wrongChain = buildAnswer(chainQuiz, { values: ["outer"], confidence: 80 }, "quiz");
const wrongNoExplanation = buildAnswer(noExplanationQuiz, { values: ["b"], confidence: 90 }, "quiz");

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  dom.document.body.replaceChildren();
});

async function settle(ms = 8) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function setText(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

interface RecordedCall {
  operation: string;
  input: Record<string, unknown>;
}

function enabledPluginFetch(
  onCall: (call: RecordedCall) => Response | Promise<Response>,
  enabled = true,
) {
  const calls: RecordedCall[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "/api/plugins") {
      return Response.json({
        plugins: [
          {
            id: "flashcards",
            origin: "core",
            enabled,
            status: enabled ? "active" : "disabled",
            revision: "1",
          },
        ],
      });
    }
    if (url === "/api/plugins/flashcards/call") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const call = {
        operation: String(body.operation ?? ""),
        input: (body.input && typeof body.input === "object" ? body.input : {}) as Record<string, unknown>,
      };
      calls.push(call);
      return onCall(call);
    }
    return Response.json({});
  };
  return calls;
}

function statusEmpty() {
  return Response.json({ result: { saved: {}, sources: [], suppressedSourceKeys: [] } });
}

function click(el: Element | null) {
  assert.ok(el, "expected clickable element");
  return act(async () => {
    (el as HTMLElement).click();
  });
}

describe("flashcard recommendations from session evidence", () => {
  it("stays hidden until completed, collapsed by default, shows max two high-quality Chinese candidates with rich Markdown math and confirm flow", async () => {
    const calls = enabledPluginFetch(async (call) => {
      if (call.operation === "candidate-status") return statusEmpty();
      if (call.operation === "create-candidate") {
        return Response.json({ result: { propositionId: "p1", cueId: "c1", deduplicated: false, state: {} } });
      }
      return Response.json({ result: {} });
    });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SessionEvidenceProvider sessionId="sess-1" singleTargetId="node-1">
            <AnsweredCard answer={wrongMath} toolCallId="math-miss" />
            <AnsweredCard answer={wrongChain} toolCallId="chain-miss" />
            <AnsweredCard answer={wrongWhy} toolCallId="why-miss" />
            <AnsweredCard answer={wrongNoExplanation} toolCallId="bad-miss" />
            <SessionEvidenceLedger />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      assert.ok(host.querySelector('[data-testid="session-evidence-retrospective"]'));
      assert.equal(host.querySelector('[data-testid="flashcard-recommendations"]'), null, "incomplete sessions never show recommendations");
      assert.equal(calls.filter((call) => call.operation === "candidate-status").length, 0, "no status request before completion");

      await act(async () =>
        root.render(
          <SessionEvidenceProvider sessionId="sess-1" singleTargetId="node-1">
            <AnsweredCard answer={wrongMath} toolCallId="math-miss" />
            <AnsweredCard answer={wrongChain} toolCallId="chain-miss" />
            <AnsweredCard answer={wrongWhy} toolCallId="why-miss" />
            <AnsweredCard answer={wrongNoExplanation} toolCallId="bad-miss" />
            <SessionEvidenceLedger completed />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      const statusCalls = calls.filter((call) => call.operation === "candidate-status");
      assert.equal(statusCalls.length, 1);
      const statusInput = statusCalls[0]!.input;
      assert.deepEqual(
        [...(statusInput.sourceKeys as string[])].sort(),
        ["missed_question:sess-1:chain-miss", "missed_question:sess-1:math-miss", "missed_question:sess-1:why-miss"],
        "low-quality missing-explanation checks are filtered before status",
      );
      const sentCandidates = statusInput.candidates as Array<Record<string, unknown>>;
      assert.equal(sentCandidates.length, 3);
      for (const candidate of sentCandidates) {
        assert.equal(typeof candidate.sourceKey, "string");
        assert.equal(typeof candidate.question, "string");
        assert.equal(typeof candidate.answer, "string");
        assert.equal(candidate.nodeId, "node-1");
      }
      assert.equal(calls.filter((call) => call.operation === "create-candidate").length, 0);
      const toggle = host.querySelector<HTMLButtonElement>('[data-testid="flashcard-recommendations-toggle"]');
      assert.ok(toggle);
      assert.match(toggle.textContent ?? "", /Recommended flashcards/);
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(host.querySelector('[data-testid="flashcard-candidate-create"]'), null, "collapsed by default");

      await click(toggle);
      const items = [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')];
      assert.equal(items.length, 2, "at most two recommendations");
      const firstQuestion = items[0]!.querySelector<HTMLElement>('[data-testid="flashcard-candidate-item-question"]')!;
      assert.match(firstQuestion.textContent ?? "", /等于多少/);
      assert.ok(firstQuestion.querySelector(".katex"), "question uses rich Markdown math rendering");
      assert.match(items[0]!.querySelector('[data-testid="flashcard-candidate-item-answer"]')?.textContent ?? "", /正确答案/);
      assert.match(items[0]!.querySelector('[data-testid="flashcard-candidate-item-answer"]')?.textContent ?? "", /解析/);

      await click(items[0]!.querySelector('[data-testid="flashcard-candidate-create"]'));
      const preview = host.querySelector<HTMLElement>('[data-testid="flashcard-candidate-preview"]');
      assert.ok(preview);
      assert.equal(calls.filter((call) => call.operation === "create-candidate").length, 0, "preview never saves automatically");
      assert.ok(preview.querySelector('[data-testid="flashcard-candidate-preview-question"] .katex'), "question preview renders math");
      assert.ok(preview.querySelector('[data-testid="flashcard-candidate-preview-answer"] .katex'), "answer preview renders math");
      const question = preview.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-candidate-question"]')!;
      const answer = preview.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-candidate-answer"]')!;
      assert.match(question.value, /若 \$f\(x\)=x\^2\$/);
      assert.match(answer.value, /正确答案/);
      assert.match(answer.value, /解析/);
      const name = preview.querySelector<HTMLInputElement>('[data-testid="flashcard-candidate-name"]')!;
      assert.match(name.value, /若/);
      const editedQuestion = "若 $f(x)=x^2$，则 $f'(2)$ 等于多少？（已编辑）";
      const editedAnswer = "**正确答案：** $4$\n\n**解析：** 幂函数求导得 $2x$，代入 $x=2$ 得 $4$。";
      await act(async () => {
        setText(question, editedQuestion);
        setText(answer, editedAnswer);
      });
      await settle();
      assert.match(host.querySelector('[data-testid="flashcard-candidate-preview-question"]')?.textContent ?? "", /已编辑/);
      await click(preview.querySelector('[data-testid="flashcard-candidate-confirm"]'));
      await settle();
      const createCalls = calls.filter((call) => call.operation === "create-candidate");
      assert.equal(createCalls.length, 1);
      const input = createCalls[0]!.input;
      assert.equal(input.kind, "missed_question");
      assert.equal(input.sourceKey, "missed_question:sess-1:math-miss");
      assert.equal(input.question, editedQuestion);
      assert.equal(input.answer, editedAnswer);
      assert.equal(input.nodeId, "node-1");
      assert.equal(typeof input.requestId, "string");
      assert.ok(host.querySelector('[data-testid="flashcard-candidate-saved"]'));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("retains the same request identity on a failed retry and resets it after edits", async () => {
    let failFirst = true;
    const calls = enabledPluginFetch(async (call) => {
      if (call.operation === "candidate-status") return statusEmpty();
      if (call.operation !== "create-candidate") return Response.json({ result: {} });
      if (failFirst) {
        failFirst = false;
        return Response.json({ error: "network unavailable" }, { status: 500 });
      }
      return Response.json({ result: { propositionId: "p1", cueId: "c1", deduplicated: false, state: {} } });
    });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SessionEvidenceProvider>
            <AnsweredCard answer={wrongWhy} toolCallId="retry-miss" />
            <SessionEvidenceLedger completed />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      await click(host.querySelector('[data-testid="flashcard-recommendations-toggle"]'));
      await click(host.querySelector('[data-testid="flashcard-recommendations-body"] [data-testid="flashcard-candidate-create"]'));
      const preview = host.querySelector<HTMLElement>('[data-testid="flashcard-candidate-preview"]')!;
      const confirm = preview.querySelector<HTMLButtonElement>('[data-testid="flashcard-candidate-confirm"]')!;
      await click(confirm);
      await settle();
      assert.equal(calls.filter((call) => call.operation === "create-candidate").length, 1);
      assert.ok(host.querySelector('[data-testid="flashcard-candidate-error"]'));
      const firstRequestId = calls.find((call) => call.operation === "create-candidate")!.input.requestId;
      await click(confirm);
      await settle();
      const creates = calls.filter((call) => call.operation === "create-candidate");
      assert.equal(creates.length, 2);
      assert.equal(creates[1]!.input.requestId, firstRequestId, "retry without edits is idempotent");
      assert.ok(host.querySelector('[data-testid="flashcard-candidate-saved"]'));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("suppresses existing and ignored candidates across reloads via candidate-status and ignore-candidate", async () => {
    const suppressed = ["missed_question:miss-a"];
    const savedKeys: Record<string, unknown> = { "missed_question:miss-c": { propositionId: "p-c", cueId: "c-c" } };
    const calls = enabledPluginFetch(async (call) => {
      if (call.operation === "candidate-status") {
        return Response.json({ result: { saved: savedKeys, sources: [], suppressedSourceKeys: [...suppressed] } });
      }
      if (call.operation === "ignore-candidate") {
        if (!suppressed.includes(String(call.input.sourceKey))) suppressed.push(String(call.input.sourceKey));
        return Response.json({ result: { ok: true } });
      }
      return Response.json({ result: {} });
    });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SessionEvidenceProvider>
            <AnsweredCard answer={wrongMath} toolCallId="miss-a" />
            <AnsweredCard answer={wrongWhy} toolCallId="miss-b" />
            <AnsweredCard answer={wrongChain} toolCallId="miss-c" />
            <SessionEvidenceLedger completed />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      const status = calls.find((call) => call.operation === "candidate-status")!;
      assert.equal((status.input.sourceKeys as string[]).length, 3);
      assert.equal((status.input.candidates as unknown[]).length, 3);
      await click(host.querySelector('[data-testid="flashcard-recommendations-toggle"]'));
      let items = [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')];
      assert.equal(items.length, 1);
      assert.equal(items[0]!.getAttribute("data-source-key"), "missed_question:miss-b");
      await click(items[0]!.querySelector('[data-testid="flashcard-candidate-ignore"]'));
      await settle();
      const ignore = calls.find((call) => call.operation === "ignore-candidate")!;
      assert.equal(ignore.input.sourceKey, "missed_question:miss-b");
      assert.equal(ignore.input.question, whyQuiz.question);
      assert.match(String(ignore.input.answer), /正确答案/);
      assert.equal(ignore.input.nodeId, undefined);
      assert.equal(host.querySelector('[data-testid="flashcard-recommendations"]'), null, "ignoring hides immediately");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }

    const reloadedHost = dom.document.createElement("div");
    dom.document.body.append(reloadedHost);
    const reloadedRoot = createRoot(reloadedHost);
    try {
      await act(async () =>
        reloadedRoot.render(
          <SessionEvidenceProvider>
            <AnsweredCard answer={wrongMath} toolCallId="miss-a" />
            <AnsweredCard answer={wrongWhy} toolCallId="miss-b" />
            <AnsweredCard answer={wrongChain} toolCallId="miss-c" />
            <SessionEvidenceLedger completed />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      assert.equal(reloadedHost.querySelector('[data-testid="flashcard-recommendations"]'), null, "suppressed candidates stay hidden after reload");
      assert.ok(calls.filter((call) => call.operation === "candidate-status").length >= 2);
    } finally {
      await act(async () => reloadedRoot.unmount());
      reloadedHost.remove();
    }
  });

  it("offers only explicit pedagogical key conditions and grounded practice-reasoning seeds", async () => {
    const calls = enabledPluginFetch(async (call) => {
      if (call.operation === "candidate-status") return statusEmpty();
      if (call.operation === "create-candidate") {
        return Response.json({ result: { propositionId: "n2", cueId: "c2", deduplicated: false, state: {} } });
      }
      return Response.json({ result: {} });
    });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SessionEvidenceProvider
            keyConditions={[
              {
                sourceKey: "key_condition:n1:0",
                nodeId: "n1",
                label: "Laplace transform",
                condition: "Re(s) > ROC",
              },
              {
                sourceKey: "key_condition:raw",
                nodeId: "n1",
                question: "When does Laplace transform apply?",
                answer: "Re(s) > ROC",
              },
              {
                sourceKey: "key_condition:raw-regime",
                nodeId: "n1",
                question: "这个条件在什么时候成立？",
                answer: "standard",
              },
              {
                sourceKey: "key_condition:n2:0",
                nodeId: "n2",
                question: "拉普拉斯变换在什么条件下收敛？",
                answer: "Re(s) > ROC",
              },
              {
                kind: "missed_question",
                origin: "missed_practice",
                sourceKey: "missed_practice:practice-1:call-problem",
                nodeId: "n3",
                question: "求复合函数的导数时，关键一步是什么？\n\n我的思路：直接对 x 求导。",
                answer: "**反馈：** 漏掉了内层导数。\n\n**参考解答：** 链式法则要乘以内层导数。",
              },
            ]}
          >
            <SessionEvidenceLedger completed />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      const status = calls.find((call) => call.operation === "candidate-status")!;
      assert.deepEqual(
        status.input.sourceKeys,
        ["missed_practice:practice-1:call-problem", "key_condition:n2:0"],
        "generic templates, raw regimes and missing-question seeds are filtered out",
      );
      const toggle = host.querySelector('[data-testid="flashcard-recommendations-toggle"]');
      assert.ok(toggle, "completed practice session without graded checks still offers recommendations");
      await click(toggle);
      const items = [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')];
      assert.equal(items.length, 2);
      const keyItem = items.find((item) => item.getAttribute("data-origin") === "key_condition")!;
      assert.match(keyItem.textContent ?? "", /拉普拉斯变换在什么条件下收敛/);
      assert.doesNotMatch(keyItem.textContent ?? "", /When does/);
      await click(keyItem.querySelector('[data-testid="flashcard-candidate-create"]'));
      let preview = host.querySelector<HTMLElement>('[data-testid="flashcard-candidate-preview"]')!;
      assert.equal(preview.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-candidate-answer"]')!.value, "Re(s) > ROC");
      await click(preview.querySelector('[data-testid="flashcard-candidate-confirm"]'));
      await settle();
      const keyInput = calls.find((call) => call.operation === "create-candidate")!.input;
      assert.equal(keyInput.kind, "key_condition");
      assert.equal(keyInput.sourceKey, "key_condition:n2:0");
      assert.equal(keyInput.nodeId, "n2");

      const practiceItem = host.querySelector<HTMLElement>('[data-origin="missed_practice"]')!;
      assert.match(practiceItem.textContent ?? "", /关键一步是什么/);
      assert.match(practiceItem.textContent ?? "", /漏掉了内层导数/);
      await click(practiceItem.querySelector('[data-testid="flashcard-candidate-create"]'));
      preview = host.querySelector<HTMLElement>('[data-testid="flashcard-candidate-preview"]')!;
      assert.match(preview.textContent ?? "", /Preview missed-reasoning flashcard/);
      await click(preview.querySelector('[data-testid="flashcard-candidate-confirm"]'));
      await settle();
      const practiceInput = calls.filter((call) => call.operation === "create-candidate").at(-1)!.input;
      assert.equal(practiceInput.kind, "missed_question");
      assert.equal(practiceInput.sourceKey, "missed_practice:practice-1:call-problem");
      assert.equal(practiceInput.nodeId, "n3");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("never calls the plugin or exposes recommendations when Flashcards is disabled", async () => {
    const calls = enabledPluginFetch(async () => Response.json({ result: {} }), false);
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SessionEvidenceProvider
            keyConditions={[{
              kind: "missed_question",
              sourceKey: "missed_practice:p:call",
              question: "这道题的关键一步是什么？",
              answer: "**反馈：** 缺少关键条件。",
            }]}
          >
            <AnsweredCard answer={wrongMath} toolCallId="disabled-miss" />
            <SessionEvidenceLedger completed />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      assert.equal(host.querySelector('[data-testid="flashcard-recommendations"]'), null);
      assert.equal(host.querySelector('[data-testid="flashcard-candidate-create"]'), null);
      assert.equal(calls.length, 0, "disabled plugin receives no status/ignore/create calls");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
