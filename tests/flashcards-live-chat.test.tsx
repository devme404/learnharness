import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Chat } from "../components/chat.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import type { LhMessage } from "../src/core/index.ts";

const COMPLETED_AT = "2026-12-13T01:00:00.000Z";
const question = "链式法则求导时，为什么还要乘以内层函数的导数？";
const answer = "复合变化率是两层变化率的乘积，漏掉内层导数会只计算外层变化率。";

function practiceMessages(): LhMessage[] {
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
      outcome: "surrendered",
      verdict: "漏掉了内层函数的导数，链式法则要乘以内层导数。",
      reviewCard: { question, answer },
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
      details: { problemCallId: "call-problem", text: "我直接把外函数求导，忘记乘内层导数。" },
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

const originalFetch = globalThis.fetch;
const savedResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
Object.assign(globalThis, {
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
});
after(() => {
  globalThis.fetch = originalFetch;
  if (savedResizeObserver) Object.defineProperty(globalThis, "ResizeObserver", savedResizeObserver);
  else Reflect.deleteProperty(globalThis, "ResizeObserver");
});

async function settle(ms = 25) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function fixtureFetch(options: { restricted?: boolean }) {
  const calls: Array<{ operation: string; input: Record<string, unknown> }> = [];
  let finished = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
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
      if (call.operation === "candidate-status") {
        return Response.json({ result: { saved: {}, sources: [], suppressedSourceKeys: [] } });
      }
      return Response.json({ result: {} });
    }
    if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
    if (url === "/api/settings") return Response.json({});
    if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
    if (url.startsWith("/api/jobs?chatId=one")) return Response.json({ jobs: [], turnInFlight: false });
    if (url === "/api/chats/one/complete" && method === "POST") {
      finished = true;
      return Response.json({
        completedAt: COMPLETED_AT,
        settledNodeIds: [],
        extractionStarted: false,
      });
    }
    if (url === "/api/chats/one") {
      return Response.json({
        id: "one",
        title: "Practice live",
        kind: "practice",
        messages: practiceMessages(),
        completedAt: finished ? COMPLETED_AT : undefined,
      });
    }
    if (url.startsWith("/api/chats/one?view=stats")) {
      return Response.json({ turns: [], pricing: null });
    }
    assert.fail(`Unexpected fixture request: ${method} ${url}`);
  };
  return { fetch, calls };
}

async function mountPracticeChat(options: {
  initialCompletedAt?: string | null;
  restricted?: boolean;
} = {}) {
  const { fetch, calls } = fixtureFetch({ restricted: options.restricted });
  const fixture = await mountPluginChrome(
    { activate() {} },
    <Chat
      chatId="one"
      title="Practice live"
      kind="practice"
      initialMessages={practiceMessages()}
      initialCompletedAt={options.initialCompletedAt ?? null}
      scopeRestricted={options.restricted}
      scopeRestrictedReason={options.restricted ? "material-only scope" : undefined}
    />,
    {
      pathname: "/chat/one",
      fetch,
      prepareDom(dom) {
        const prototype = dom.window.HTMLElement.prototype;
        const saved = [
          [dom.window, "location"],
          [dom.window, "localStorage"],
          [prototype, "getAnimations"],
          [prototype, "offsetWidth"],
        ].map(([object, key]) => ({
          object: object as object,
          key: key as string,
          descriptor: Object.getOwnPropertyDescriptor(object, key as string),
        }));
        const values = new Map<string, string>();
        Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
        Object.defineProperty(dom.window, "localStorage", {
          configurable: true,
          value: {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => values.set(key, value),
            removeItem: (key: string) => values.delete(key),
          },
        });
        Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
        Object.defineProperty(prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
        return () => {
          for (const { object, key, descriptor } of saved) {
            if (descriptor) Object.defineProperty(object, key, descriptor);
            else Reflect.deleteProperty(object, key);
          }
        };
      },
    },
  );
  return { fixture, calls };
}

describe("live practice flashcard candidates on completion", () => {
  it("surfaces the saved reviewCard from live native messages after completing without reload", async () => {
    const { fixture, calls } = await mountPracticeChat();
    try {
      await settle();
      assert.equal(fixture.document.querySelector('[data-testid="flashcard-recommendations"]'), null);
      assert.equal(calls.filter((call) => call.operation === "candidate-status").length, 0);

      const finish = fixture.document.querySelector<HTMLElement>('[data-testid="finish-session-btn"]');
      assert.ok(finish, "unfinished practice session offers Finish");
      await fixture.click(finish);
      await settle();
      const confirm = fixture.document.querySelector<HTMLElement>('[data-testid="finish-session-confirm"]');
      assert.ok(confirm, "finish confirmation renders");
      await fixture.click(confirm);
      await settle(50);

      const toggle = fixture.document.querySelector<HTMLElement>('[data-testid="flashcard-recommendations-toggle"]');
      assert.ok(toggle, "completed practice session exposes the reviewCard recommendation");
      await fixture.click(toggle);
      assert.equal(fixture.document.querySelector('[data-testid="flashcard-candidate-item-question"]')?.textContent, question);
      assert.match(
        fixture.document.querySelector('[data-testid="flashcard-candidate-item-answer"]')?.textContent ?? "",
        /复合变化率是两层变化率的乘积/,
      );
      const statusCalls = calls.filter((call) => call.operation === "candidate-status");
      assert.equal(statusCalls.length, 1);
      assert.deepEqual(
        statusCalls[0]!.input.sourceKeys,
        ["missed_practice:one:call-problem"],
      );
    } finally {
      await fixture.close();
    }
  });

  it("keeps restricted completed sessions free of practice recommendations and plugin calls", async () => {
    const { fixture, calls } = await mountPracticeChat({
      initialCompletedAt: COMPLETED_AT,
      restricted: true,
    });
    try {
      await settle();
      assert.equal(fixture.document.querySelector('[data-testid="flashcard-recommendations"]'), null);
      assert.equal(calls.filter((call) => call.operation === "candidate-status").length, 0);
    } finally {
      await fixture.close();
    }
  });
});
