/**
 * Deep-link navigation (B1).
 *
 * The Electron shell hands over an already-parsed link; this bridge only turns
 * it into navigation, one budget write, and a course/chapter URL. Nothing here
 * starts a session or writes progress.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
(
  dom.window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }
).scrollIntoView = () => {};

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { AppRouterContext } =
  await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } =
  await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { DeepLinkBridge } = await import("../components/deep-link-bridge.tsx");

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let handler: ((link: unknown) => void) | null = null;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  host?.remove();
  host = null;
  handler = null;
  globalThis.fetch = originalFetch;
  delete (dom.window as unknown as { lh?: unknown }).lh;
  delete (globalThis as unknown as { lh?: unknown }).lh;
});

interface Recorder {
  pushed: string[];
  refreshed: number;
}

function wrapApp(node: React.ReactNode, recorder: Recorder) {
  const router = {
    bfcacheId: "fixture",
    back() {},
    forward() {},
    refresh() {
      recorder.refreshed += 1;
    },
    hmrRefresh() {},
    push(path: string) {
      recorder.pushed.push(path);
    },
    replace() {},
    async prefetch() {},
  };
  return (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/">{node}</PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

async function mountBridge(recorder: Recorder) {
  (globalThis as unknown as { lh?: unknown }).lh = {
    onDeepLink(callback: (link: unknown) => void) {
      handler = callback;
      return () => {
        handler = null;
      };
    },
  };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(wrapApp(<DeepLinkBridge />, recorder));
  });
  assert.ok(handler, "the bridge subscribes to the shell channel");
}

async function deliver(link: unknown) {
  await act(async () => {
    handler?.(link);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("DeepLinkBridge", () => {
  it("opens Today and stores a deep-linked budget", async () => {
    const writes: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input) === "/api/learning/budget" && init?.method === "POST") {
        writes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ date: "2030-01-01", budgetMinutes: 180 });
      }
      return Response.json({});
    }) as typeof fetch;

    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "today", budgetMinutes: 180 });
    assert.deepEqual(writes, [{ budgetMinutes: 180 }]);
    assert.deepEqual(recorder.pushed, ["/"]);
    assert.equal(recorder.refreshed, 1);
  });

  it("revalidates the current Today Continue candidate and resumes it, or falls back to Today", async () => {
    let response: { status?: number; body?: unknown } = {
      status: 200,
      body: {
        chats: [
          {
            id: "chat_closed",
            title: "Closed",
            updatedAt: "2030-01-03T00:00:00.000Z",
            pendingQuestion: false,
            pendingProblem: false,
            completedAt: "2030-01-03T00:01:00.000Z",
          },
          {
            id: "chat_open",
            title: "Waiting",
            updatedAt: "2030-01-02T00:00:00.000Z",
            pendingQuestion: true,
            pendingProblem: false,
            learningContext: { courseId: "MATH201" },
          },
          {
            id: "chat_old",
            title: "Older",
            updatedAt: "2030-01-01T00:00:00.000Z",
            pendingQuestion: false,
            pendingProblem: true,
          },
        ],
      },
    };
    const calls: Array<{ url: string; method?: string }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), method: init?.method });
      if (response.status && response.status >= 400) {
        return Response.json({}, { status: response.status });
      }
      return Response.json(response.body ?? {});
    }) as typeof fetch;
    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "continue" });
    assert.deepEqual(recorder.pushed, ["/chat/chat_open"]);
    assert.ok(
      calls.every((call) => call.url.startsWith("/api/chats") && call.method === undefined),
      "only reads the current chat summaries; never creates or starts a session",
    );

    response = { status: 200, body: { chats: [] } };
    await deliver({ kind: "continue" });
    assert.deepEqual(recorder.pushed, ["/chat/chat_open", "/"]);

    response = { status: 503, body: {} };
    await deliver({ kind: "continue" });
    assert.deepEqual(recorder.pushed, ["/chat/chat_open", "/", "/"]);
  });

  it("opens a course and a chapter without creating anything", async () => {
    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "course", courseId: "MATH201" });
    assert.deepEqual(recorder.pushed, ["/courses?course=MATH201"]);
    await deliver({
      kind: "course-chapter",
      courseId: "MATH201",
      chapterId: "CH 01",
    });
    assert.deepEqual(recorder.pushed, [
      "/courses?course=MATH201",
      "/courses?course=MATH201&chapter=CH%2001",
    ]);
  });

  it("keeps the old budget and shows a failure when the day-budget write fails", async () => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input) === "/api/learning/budget" && init?.method === "POST") {
        return Response.json(
          { error: "surface is read-only" },
          { status: 409 },
        );
      }
      return Response.json({});
    }) as typeof fetch;
    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "today", budgetMinutes: 0 });
    assert.deepEqual(
      recorder.pushed,
      [],
      "a failed write must not navigate as if it worked",
    );
    assert.equal(recorder.refreshed, 0);
    const alert = document.querySelector(
      '[data-testid="deep-link-budget-error"]',
    );
    assert.ok(alert);
    assert.match(alert.textContent ?? "", /was not saved/);
    assert.match(alert.textContent ?? "", /previous budget remains active/);
  });

  it("does not resume a session from another course with the same chapter", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/curriculum")) {
        return Response.json({
          courses: [{ courseId: "MATH201", currentChapterId: "shared" }],
        });
      }
      if (url.startsWith("/api/chats")) {
        return Response.json({
          chats: [
            {
              id: "chat_other_course",
              kind: "teach",
              updatedAt: "2030-01-09T00:00:00.000Z",
              learningContext: { courseId: "ECE201", chapterId: "shared" },
            },
            {
              id: "chat_math",
              kind: "teach",
              updatedAt: "2030-01-01T00:00:00.000Z",
              learningContext: { courseId: "MATH201", chapterId: "shared" },
            },
          ],
        });
      }
      return Response.json({});
    }) as typeof fetch;
    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "course-resume", courseId: "MATH201" });
    assert.deepEqual(recorder.pushed, ["/chat/chat_math"]);
  });

  it("resumes the newest unfinished teaching session, else opens the course", async () => {
    let withSession = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/curriculum")) {
        return Response.json({
          courses: [{ courseId: "MATH201", currentChapterId: "ch_b" }],
        });
      }
      if (url.startsWith("/api/chats")) {
        return Response.json({
          chats: withSession
            ? [
                {
                  id: "chat_old",
                  kind: "teach",
                  updatedAt: "2030-01-01T00:00:00.000Z",
                  learningContext: { courseId: "MATH201", chapterId: "ch_b" },
                },
                {
                  id: "chat_new",
                  kind: "teach",
                  updatedAt: "2030-01-02T00:00:00.000Z",
                  learningContext: { courseId: "MATH201", chapterId: "ch_b" },
                },
                {
                  id: "chat_done",
                  kind: "teach",
                  completedAt: "2030-01-03T00:00:00.000Z",
                  updatedAt: "2030-01-03T00:00:00.000Z",
                  learningContext: { courseId: "MATH201", chapterId: "ch_b" },
                },
              ]
            : [],
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "course-resume", courseId: "MATH201" });
    assert.deepEqual(recorder.pushed, ["/chat/chat_new"]);

    withSession = false;
    await deliver({ kind: "course-resume", courseId: "MATH201" });
    assert.deepEqual(recorder.pushed, [
      "/chat/chat_new",
      "/courses?course=MATH201",
    ]);
  });

  it("starts an exact activity link once and navigates to the resolved session", async () => {
    const starts: Array<{ activityRef?: unknown }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input) === "/api/queue/start" && init?.method === "POST") {
        starts.push(JSON.parse(String(init.body)) as { activityRef?: unknown });
        return Response.json({
          status: "started",
          chatId: "chat_activity",
          title: "Review (review recall)",
        });
      }
      return Response.json({});
    }) as typeof fetch;
    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "activity", activityRef: "a1_abcDEF-123" });
    assert.deepEqual(starts, [{ activityRef: "a1_abcDEF-123" }]);
    assert.deepEqual(recorder.pushed, ["/chat/chat_activity"]);
  });

  it("shows a clear state and returns to the valid queue for completed or stale activities", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/queue/start" && init?.method === "POST") {
        return Response.json(
          {
            status: "completed",
            message: "这项学习活动已完成，已回到今天的有效队列。",
          },
          { status: 200 },
        );
      }
      return Response.json({});
    }) as typeof fetch;
    const recorder = { pushed: [], refreshed: 0 };
    await mountBridge(recorder);
    await deliver({ kind: "activity", activityRef: "a1_abcDEF-123" });
    assert.deepEqual(recorder.pushed, ["/"]);
    const notice = document.querySelector(
      '[data-testid="deep-link-activity-notice"]',
    );
    assert.ok(notice);
    assert.match(notice.textContent ?? "", /已完成/);

    recorder.pushed.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/queue/start" && init?.method === "POST") {
        return Response.json(
          { status: "stale_day", message: "这项学习活动属于其他日期。" },
          { status: 409 },
        );
      }
      return Response.json({});
    }) as typeof fetch;
    await deliver({ kind: "activity", activityRef: "a1_abcDEF-123" });
    assert.deepEqual(recorder.pushed, ["/"]);
  });

  it("stays put when the shell channel is absent (browser build)", async () => {
    const recorder = { pushed: [], refreshed: 0 };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(wrapApp(<DeepLinkBridge />, recorder));
    });
    assert.equal(handler, null);
    assert.deepEqual(recorder.pushed, []);
  });
});
