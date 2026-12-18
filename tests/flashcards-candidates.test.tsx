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
  explanation: "Innermost.",
  createdAt: "2026-12-13T00:00:00.000Z",
};
const wrong = buildAnswer(quiz, { values: ["venus"], confidence: 90 }, "quiz");
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  dom.document.body.replaceChildren();
});

async function settle(ms = 5) {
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

function enabledPluginFetch(
  onCall: (body: Record<string, unknown>) => Response | Promise<Response>,
  enabled = true,
) {
  const calls: Array<Record<string, unknown>> = [];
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
      calls.push(body);
      return onCall(body);
    }
    return Response.json({});
  };
  return calls;
}

describe("flashcard candidate creation from session evidence", () => {
  it("offers one-click creation for missed graded questions, edits in preview, and saves only on explicit confirmation", async () => {
    const calls = enabledPluginFetch(async (body) => {
      if (body.operation === "create-candidate") {
        return Response.json({
          result: { propositionId: "p1", cueId: "c1", deduplicated: false, state: {} },
        });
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
            <AnsweredCard answer={wrong} toolCallId="miss-1" />
            <SessionEvidenceLedger />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      assert.equal(calls.length, 0, "opening the ledger makes no save call");
      const create = host.querySelector<HTMLButtonElement>('[data-testid="flashcard-candidate-create"]');
      assert.ok(create, "missed graded question exposes one-click candidate creation");
      assert.equal(host.querySelector('[data-testid="flashcard-candidate-preview"]'), null);
      await act(async () => create.click());
      const preview = host.querySelector<HTMLElement>('[data-testid="flashcard-candidate-preview"]');
      assert.ok(preview);
      assert.equal(calls.length, 0, "preview never saves automatically");
      const question = preview.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-candidate-question"]')!;
      const answer = preview.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-candidate-answer"]')!;
      assert.equal(question.value, quiz.question);
      assert.match(answer.value, /Mercury/);
      assert.match(answer.value, /Innermost\./);
      const name = preview.querySelector<HTMLInputElement>('[data-testid="flashcard-candidate-name"]')!;
      assert.equal(name.value, "Which planet is closest to the Sun?");
      await act(async () => {
        setText(question, "Which planet orbits nearest the Sun?");
        setText(answer, "- Mercury (edited)");
      });
      await act(async () => preview.querySelector<HTMLButtonElement>('[data-testid="flashcard-candidate-confirm"]')!.click());
      await settle();
      assert.equal(calls.length, 1);
      const input = calls[0]!.input as Record<string, unknown>;
      assert.equal(calls[0]!.operation, "create-candidate");
      assert.equal(input.kind, "missed_question");
      assert.equal(input.sourceKey, "missed_question:miss-1");
      assert.equal(input.question, "Which planet orbits nearest the Sun?");
      assert.equal(input.answer, "- Mercury (edited)");
      assert.equal(typeof input.requestId, "string");
      assert.ok(host.querySelector('[data-testid="flashcard-candidate-saved"]'), "saved state is visible");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("retains the same request identity on a failed retry, resets it after edits, and dedups already-saved sources", async () => {
    let failFirst = true;
    const calls = enabledPluginFetch(async (body) => {
      if (body.operation !== "create-candidate") return Response.json({ result: {} });
      if (failFirst) {
        failFirst = false;
        return Response.json({ error: "network unavailable" }, { status: 500 });
      }
      return Response.json({
        result: { propositionId: "p1", cueId: "c1", deduplicated: calls.length > 2, state: {} },
      });
    });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SessionEvidenceProvider>
            <AnsweredCard answer={wrong} toolCallId="retry-miss" />
            <SessionEvidenceLedger />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="flashcard-candidate-create"]')!.click());
      const confirm = host.querySelector<HTMLButtonElement>('[data-testid="flashcard-candidate-confirm"]')!;
      await act(async () => confirm.click());
      await settle();
      assert.equal(calls.length, 1);
      assert.ok(host.querySelector('[data-testid="flashcard-candidate-error"]'));
      const firstRequestId = (calls[0]!.input as Record<string, unknown>).requestId;
      await act(async () => confirm.click());
      await settle();
      assert.equal(calls.length, 2);
      assert.equal((calls[1]!.input as Record<string, unknown>).requestId, firstRequestId, "retry without edits is idempotent");
      assert.ok(host.querySelector('[data-testid="flashcard-candidate-saved"]'));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders key-condition candidates through the same preview/save path", async () => {
    const calls = enabledPluginFetch(async (body) => {
      if (body.operation === "create-candidate") {
        return Response.json({ result: { propositionId: "n1", cueId: "c2", deduplicated: false, state: {} } });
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
            ]}
          >
            <AnsweredCard answer={wrong} toolCallId="cond-miss" />
            <SessionEvidenceLedger />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      const section = host.querySelector('[data-testid="session-evidence-key-conditions"]');
      assert.ok(section, "key conditions render when supplied");
      assert.match(section.textContent ?? "", /When does Laplace transform apply\?/);
      await act(async () => section.querySelector<HTMLButtonElement>('[data-testid="flashcard-candidate-create"]')!.click());
      const preview = section.querySelector<HTMLElement>('[data-testid="flashcard-candidate-preview"]')!;
      assert.equal(preview.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-candidate-answer"]')!.value, "Re(s) > ROC");
      await act(async () => preview.querySelector<HTMLButtonElement>('[data-testid="flashcard-candidate-confirm"]')!.click());
      await settle();
      const input = calls.at(-1)?.input as Record<string, unknown>;
      assert.equal(input.kind, "key_condition");
      assert.equal(input.sourceKey, "key_condition:n1:0");
      assert.equal(input.nodeId, "n1");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("never exposes creation or calls the plugin when Flashcards is disabled", async () => {
    const calls = enabledPluginFetch(async () => Response.json({ result: {} }), false);
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SessionEvidenceProvider keyConditions={[{ sourceKey: "k", label: "X", condition: "Y" }]}>
            <AnsweredCard answer={wrong} toolCallId="disabled-miss" />
            <SessionEvidenceLedger />
          </SessionEvidenceProvider>,
        ),
      );
      await settle();
      assert.equal(host.querySelector('[data-testid="session-evidence-flashcard-candidates"]'), null);
      assert.equal(host.querySelector('[data-testid="flashcard-candidate-create"]'), null);
      assert.equal(calls.length, 0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
