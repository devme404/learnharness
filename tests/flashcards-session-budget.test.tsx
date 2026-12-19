import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { AnsweredCard } from "../components/answered-card.tsx";
import {
  MAX_FLASHCARD_RECOMMENDATIONS,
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

interface RecordedCall {
  operation: string;
  input: Record<string, unknown>;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  dom.document.body.replaceChildren();
});

async function settle(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function click(el: Element | null) {
  assert.ok(el, "expected clickable element");
  return act(async () => {
    (el as HTMLElement).click();
  });
}

function makeQuiz(index: number, question: string): QuestionData {
  const options = normalizeOptions([
    { label: `${index}号正整数`, value: `${index}` },
    { label: `${index + 1}号正整数`, value: `${index + 1}` },
  ]);
  return {
    id: `q-${index}`,
    kind: "quiz",
    question,
    mode: "single-select",
    options,
    correctIndices: resolveCorrect(String(index), options).indices,
    explanation: `由题意代入可得第${index}个结论。`,
    createdAt: "2026-12-13T00:00:00.000Z",
  };
}

const cards = [1, 2, 3, 4, 5, 6].map((index) => {
  const quiz = makeQuiz(index, `第${index}题：若 $x=${index}$，则 $2x$ 等于多少？`);
  return {
    id: `card-${index}`,
    answer: buildAnswer(quiz, { values: [`${index + 1}`], confidence: 90 - index }, "quiz"),
  };
});

function enabledPluginFetch(onCall: (call: RecordedCall) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "/api/plugins") {
      return Response.json({
        plugins: [
          { id: "flashcards", origin: "core", enabled: true, status: "active", revision: "1" },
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

function renderEvidenceSet() {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host);
  const tree = (
    <SessionEvidenceProvider sessionId="budget-session" singleTargetId="node-1">
      {cards.map((card) => (
        <AnsweredCard key={card.id} answer={card.answer} toolCallId={card.id} />
      ))}
      {/* Same saved question/answer content as card-1 (different tool call id):
          the recommendation pool must deduplicate it before status/UI. */}
      <AnsweredCard key="card-duplicate" answer={cards[0]!.answer} toolCallId="card-duplicate" />
      <SessionEvidenceLedger completed />
    </SessionEvidenceProvider>
  );
  return { host, root, tree };
}

describe("per-session flashcard recommendation budget", () => {
  it("shows at most two unique cards, never refills after saving/ignoring, and does not churn status fetches", async () => {
    const calls = enabledPluginFetch(async (call) => {
      if (call.operation === "candidate-status") {
        return Response.json({ result: { saved: {}, sources: [], suppressedSourceKeys: [] } });
      }
      if (call.operation === "create-candidate") {
        return Response.json({ result: { propositionId: "p1", cueId: "c1", deduplicated: false, state: {} } });
      }
      if (call.operation === "ignore-candidate") {
        return Response.json({ result: { ok: true } });
      }
      return Response.json({ result: {} });
    });
    const { host, root, tree } = renderEvidenceSet();
    try {
      await act(async () => root.render(tree));
      await settle();
      const statusCalls = () => calls.filter((call) => call.operation === "candidate-status");
      assert.equal(statusCalls().length, 1);
      const uniqueQuestions = [
        ...new Set((statusCalls()[0]!.input.candidates as Array<{ question: string }>).map((c) => c.question)),
      ];
      assert.equal(statusCalls()[0]!.input.sourceKeys instanceof Array, true);
      assert.equal((statusCalls()[0]!.input.sourceKeys as string[]).length, 6, "duplicate content is filtered");
      assert.equal(uniqueQuestions.length, 6, "no duplicate question is sent to status");

      await click(host.querySelector('[data-testid="flashcard-recommendations-toggle"]'));
      const initialItems = [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')];
      assert.equal(initialItems.length, MAX_FLASHCARD_RECOMMENDATIONS);
      const initialKeys = initialItems.map((item) => item.getAttribute("data-source-key"));
      assert.equal(new Set(initialKeys).size, initialKeys.length, "visible recommendations are unique");

      // Save the first card: it stays visible as saved, and no third card enters.
      await click(initialItems[0]!.querySelector('[data-testid="flashcard-candidate-create"]'));
      const preview = host.querySelector<HTMLElement>('[data-testid="flashcard-candidate-preview"]')!;
      await click(preview.querySelector('[data-testid="flashcard-candidate-confirm"]'));
      await settle();
      assert.ok(host.querySelector('[data-testid="flashcard-candidate-saved"]'));
      assert.deepEqual(
        [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')].map((item) => item.getAttribute("data-source-key")),
        initialKeys,
        "saving never pulls a replacement from the larger pool",
      );
      assert.equal(statusCalls().length, 1);

      // Ignore the remaining card: recommendations disappear instead of refilling.
      const second = host.querySelector<HTMLElement>('[data-testid="flashcard-candidate-item"][data-source-key="' + initialKeys[1] + '"]')!;
      await click(second.querySelector('[data-testid="flashcard-candidate-ignore"]'));
      await settle();
      const remaining = [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')];
      assert.deepEqual(remaining.map((item) => item.getAttribute("data-source-key")), [initialKeys[0]]);
      assert.equal(calls.filter((call) => call.operation === "ignore-candidate").length, 1);
      assert.equal(statusCalls().length, 1);

      // A parent-level rerender with the same session evidence must not refetch status.
      await act(async () => root.render(renderTreeAgain()));
      await settle();
      assert.equal(statusCalls().length, 1, "status fetch does not churn on rerenders or item state");
      assert.deepEqual(
        [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')].map((item) => item.getAttribute("data-source-key")),
        [initialKeys[0]],
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("hides recommendations after both shown cards are ignored without exposing the rest of the pool", async () => {
    const calls = enabledPluginFetch(async (call) => {
      if (call.operation === "candidate-status") {
        return Response.json({ result: { saved: {}, sources: [], suppressedSourceKeys: [] } });
      }
      if (call.operation === "ignore-candidate") return Response.json({ result: { ok: true } });
      return Response.json({ result: {} });
    });
    const { host, root, tree } = renderEvidenceSet();
    try {
      await act(async () => root.render(tree));
      await settle();
      await click(host.querySelector('[data-testid="flashcard-recommendations-toggle"]'));
      let items = [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')];
      assert.equal(items.length, 2);
      const initialKeys = items.map((item) => item.getAttribute("data-source-key"));
      await click(items[0]!.querySelector('[data-testid="flashcard-candidate-ignore"]'));
      await settle();
      items = [...host.querySelectorAll<HTMLElement>('[data-testid="flashcard-candidate-item"]')];
      assert.deepEqual(items.map((item) => item.getAttribute("data-source-key")), [initialKeys[1]]);
      await click(items[0]!.querySelector('[data-testid="flashcard-candidate-ignore"]'));
      await settle();
      assert.equal(host.querySelector('[data-testid="flashcard-recommendations"]'), null);
      assert.equal(host.querySelector('[data-testid="flashcard-candidate-item"]'), null);
      assert.equal(calls.filter((call) => call.operation === "candidate-status").length, 1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

function renderTreeAgain() {
  return (
    <SessionEvidenceProvider sessionId="budget-session" singleTargetId="node-1">
      {cards.map((card) => (
        <AnsweredCard key={card.id} answer={card.answer} toolCallId={card.id} />
      ))}
      <AnsweredCard key="card-duplicate" answer={cards[0]!.answer} toolCallId="card-duplicate" />
      <SessionEvidenceLedger completed />
    </SessionEvidenceProvider>
  );
}
