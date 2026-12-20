import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
const inputType = Object.getOwnPropertyDescriptor(
  dom.window.HTMLInputElement.prototype,
  "type",
)!;
Object.defineProperty(dom.window.HTMLInputElement.prototype, "type", {
  ...inputType,
  get() {
    return inputType.get!.call(this) ?? "text";
  },
});
dom.window.HTMLElement.prototype.focus = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  CustomEvent: dom.window.CustomEvent,
  localStorage: {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, value);
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
  },
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  MutationObserver: class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
  getComputedStyle: () => ({
    paddingLeft: "0px",
    paddingRight: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
    borderLeftWidth: "0px",
    borderRightWidth: "0px",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
    getPropertyValue: () => "",
  }),
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const { renderToStaticMarkup } = await import("react-dom/server");
const { TodayQueueHome } = await import("../components/harness/today-queue-home.tsx");
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function sampleQueue(): TodayQueueData {
  return {
    items: [],
    totalMinutes: 0,
    budgetMinutes: 60,
    rawBudgetMinutes: 60,
    budgetAssumption: "term_default",
    timeSource: "dtudy-autonomous",
    remainingMinutes: 60,
    energyLevel: 0.7,
    blockedByConstraints: [],
    outerFringeCount: 0,
    skippedNodeIds: [],
    triageProposal: null,
    externalSyncPrompt: null,
    codeDefenseSummary: {
      pendingHotspots: 0,
      recentSnapshots: 0,
      projects: [],
      message: null,
    },
    horizonFeasible: true,
    milestoneForecasts: [],
    courseTitles: {
      ee201: "Signals & Systems",
    },
  };
}

describe("Today lesson gaps prompt", () => {
  it("renders a compact actionable revisit link to the existing completed chat before the continuation preview", () => {
    const queue = sampleQueue();
    queue.lessonGaps = [
      {
        courseId: "ee201",
        nodeId: "n_laplace",
        chatId: "chat_failed_lesson",
        title: "Laplace Transform (new encode)",
      },
    ];
    const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
    const gapsIndex = html.indexOf('data-testid="today-lesson-gaps"');
    const continuationIndex = html.indexOf(
      'data-testid="today-continuation-preview"',
    );
    assert.ok(gapsIndex > 0, "lesson gaps prompt is present");
    assert.ok(
      continuationIndex === -1 || gapsIndex < continuationIndex,
      "lesson gaps prompt renders before the continuation preview",
    );
    assert.ok(html.includes("Laplace Transform (new encode)"));
    assert.ok(html.includes("Signals &amp; Systems") || html.includes("Signals & Systems"));
    assert.ok(
      html.includes('href="/chat/chat_failed_lesson"'),
      "link reuses the existing completed-chat /chat/id pattern",
    );
    assert.ok(html.includes('data-testid="today-lesson-gap-link-chat_failed_lesson"'));
    assert.ok(html.includes("Revisit session"));
    assert.ok(html.includes("no new task or repair was scheduled"));
  });

  it("renders nothing for missing, empty, or malformed lesson gaps", () => {
    const empty = sampleQueue();
    empty.lessonGaps = [];
    assert.ok(
      !renderToStaticMarkup(<TodayQueueHome queue={empty} />).includes(
        'data-testid="today-lesson-gaps"',
      ),
    );
    const malformed = sampleQueue();
    malformed.lessonGaps = [
      { courseId: "ee201", nodeId: "n_bad", chatId: "", title: "Bad" },
      null as never,
    ];
    assert.ok(
      !renderToStaticMarkup(<TodayQueueHome queue={malformed} />).includes(
        'data-testid="today-lesson-gaps"',
      ),
    );
  });

  it("labels persisted lecture choices without claiming they were chosen today", () => {
    const queue = sampleQueue();
    queue.lectureChoices = [
      {
        courseId: "ee201",
        chapterId: "ch_fourier",
        title: "Fourier Series",
        mode: "follow",
      },
      {
        courseId: "ee201",
        chapterId: "ch_laplace",
        title: "Laplace Transform",
        mode: "confirm",
      },
    ];
    const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
    assert.ok(html.includes("2 saved choices"));
    assert.ok(html.includes("Lecture choices (2)"));
    assert.ok(!html.includes("chosen today"));
    assert.ok(!html.includes("Today&#x27;s lecture choices"));
  });
});
