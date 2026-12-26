import React, { act, useState } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
const inputType = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "type")!;
Object.defineProperty(dom.window.HTMLInputElement.prototype, "type", {
  ...inputType,
  get() {
    return inputType.get!.call(this) ?? "text";
  },
});
dom.window.HTMLElement.prototype.focus = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(dom.document, "visibilityState", {
  configurable: true,
  get: () => visibility,
});

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  HTMLSelectElement: dom.window.HTMLSelectElement,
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

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { renderToStaticMarkup } = await import("react-dom/server");
const { TodayQueueHome } = await import("../components/harness/today-queue-home.tsx");
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;
type TodayRow = import("../components/harness/today-queue-home.tsx").TodayRow;
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { learningDateIso } = await import("../src/core/learning-date.ts");

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  host?.remove();
  host = null;
  globalThis.fetch = originalFetch;
  visibility = "visible";
});

function baseQueue(): TodayQueueData {
  return {
    items: [
      {
        itemId: "q:new_encode:n_pending",
        nodeId: "n_pending",
        title: "Pending Fourier Transform",
        activityRef: "ref_pending",
        courseId: "ee201",
        chapterId: "ch_fourier",
        actionKind: "new_encode",
        phase: "encode",
        estimatedMinutes: 20,
        expectedReadinessGain: 0.4,
        priorityScore: 0.03,
        retrievability: 0,
        milestoneIds: [],
        reasons: ["outer_fringe_ready"],
      },
      {
        itemId: "q:review_recall:n_stale",
        nodeId: "n_stale",
        title: "Stale pending item never shown",
        activityRef: "ref_done",
        courseId: "ee201",
        actionKind: "review_recall",
        phase: "encode",
        estimatedMinutes: 10,
        expectedReadinessGain: 0.1,
        priorityScore: 0.01,
        retrievability: 0.7,
        milestoneIds: [],
        reasons: ["fsrs_due"],
      },
    ],
    totalMinutes: 30,
    budgetMinutes: 60,
    rawBudgetMinutes: 60,
    budgetAssumption: "term_default",
    timeSource: "dtudy-autonomous",
    remainingMinutes: 25,
    energyLevel: 0.7,
    blockedByConstraints: [],
    outerFringeCount: 1,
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
    nextChapters: [],
    courseTitles: {
      ee201: "Signals & Systems",
      cs301: "Algorithms",
    },
  };
}

function row(
  chatId: string,
  title: string,
  activityRef: string,
  minutes: number,
  measured: boolean,
  courseId = "ee201",
): TodayRow {
  return { chatId, title, activityRef, courseId, minutes, measured };
}

function installFetch(
  handler?: (url: string, init?: RequestInit) => Response | Promise<Response> | null,
) {
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const handled = handler?.(url, init) ?? null;
    if (handled) return handled;
    if (url === "/api/chats") return Response.json({ chats: [] });
    if (url === "/api/curriculum") {
      return Response.json({
        terms: [],
        courses: [],
        chapters: [],
        milestones: [],
        constraints: [],
        patches: [],
      });
    }
    return Response.json({});
  };
}

async function mountNode(node: React.ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <InteractionLayersProvider>{node}</InteractionLayersProvider>,
    );
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function clickEl(selector: string) {
  const el = document.querySelector<HTMLElement>(selector);
  assert.ok(el, `expected element ${selector}`);
  await act(async () => {
    el.dispatchEvent(
      new dom.window.Event("click", { bubbles: true, cancelable: true }),
    );
  });
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    "value",
  )?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function setSelectValue(el: HTMLSelectElement, value: string) {
  const option = [...el.options].find((candidate) => candidate.value === value);
  assert.ok(option, `expected option ${value}`);
  for (const candidate of el.options) candidate.removeAttribute("selected");
  option.setAttribute("selected", "");
  el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

describe("Today progress and direct extension UI", () => {
  it("shows active resume, pending hero only, collapsible completed history with link, and distinct time accounting", () => {
    const queue = baseQueue();
    queue.progress = {
      active: [row("chat_active", "Active problem session", "ref_active", 8, false)],
      completed: [row("chat_done", "Completed check", "ref_done", 12, true)],
      measuredMinutes: 12,
      estimatedMinutes: 8,
      usedMinutes: 20,
      addedMinutes: 15,
      date: learningDateIso(),
      preference: "repair",
      courseId: "ee201",
    };
    const html = renderToStaticMarkup(
      <TodayQueueHome queue={queue} onRefreshQueue={() => {}} />,
    );

    assert.ok(html.includes('data-testid="today-progress-active-chat_active"'));
    assert.ok(html.includes("Active problem session"));
    assert.ok(html.includes('data-testid="today-progress-resume-chat_active"'));
    assert.match(html, /href="\/chat\/chat_active"/);
    assert.ok(html.includes("Resume"));
    assert.ok(html.includes("~8 min estimated"));
    assert.ok(html.includes('data-testid="today-queue-hero"'));
    assert.ok(html.includes("Pending Fourier Transform"));
    assert.ok(!html.includes("Stale pending item never shown"));
    assert.ok(!html.includes('data-testid="today-queue-item-n_stale"'));

    assert.ok(html.includes('data-testid="today-progress-completed"'));
    assert.ok(html.includes("<details"));
    assert.ok(html.includes("Completed today (1)"));
    assert.ok(html.includes('data-testid="today-progress-completed-link-chat_done"'));
    assert.match(html, /href="\/chat\/chat_done"/);
    assert.ok(html.includes("Open session"));
    assert.ok(html.includes("12 min measured"));

    assert.ok(html.includes('data-testid="today-progress-details"'));
    assert.ok(html.includes("Details"));
    assert.match(
      html,
      /data-testid="today-progress-measured"[^>]*>12 min</,
    );
    assert.match(
      html,
      /data-testid="today-progress-estimated"[^>]*>8 min</,
    );
    assert.match(html, /data-testid="today-progress-used"[^>]*>20 min</);
    assert.match(html, /data-testid="today-progress-added"[^>]*>\+15 min</);
    assert.match(html, /data-testid="today-progress-remaining"[^>]*>25 min</);
    assert.ok(!html.includes("nothing is double-counted"));
    assert.ok(!html.includes('data-testid="today-progress-note"'));
    assert.ok(html.includes("Budget 60 min · Available 60 min"));
    assert.ok(!html.includes('data-testid="today-extend-plan"'));
    assert.ok(!html.includes('data-testid="today-budget-editor"'));
    assert.ok(html.includes('data-testid="today-budget-editor-toggle"'));
    assert.ok(html.includes('data-testid="today-extend-plan-toggle"'));
  });

  it("POSTs quick and custom extension with optional course/preference and refreshes, validating input", async () => {
    const posts: Array<Record<string, unknown>> = [];
    installFetch((url, init) => {
      if (url === "/api/queue/extend" && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return Response.json({ ok: true });
      }
      return null;
    });
    let refreshes = 0;
    const queue = baseQueue();
    queue.progress = {
      active: [],
      completed: [],
      measuredMinutes: 0,
      estimatedMinutes: 0,
      usedMinutes: 0,
      addedMinutes: 0,
      date: learningDateIso(),
    };
    await mountNode(
      <TodayQueueHome
        queue={queue}
        onRefreshQueue={() => {
          refreshes += 1;
        }}
      />,
    );

    assert.equal(document.querySelector('[data-testid="today-extend-plan"]'), null);
    await clickEl('[data-testid="today-extend-plan-toggle"]');
    assert.equal(
      document.querySelector('[data-testid="today-extend-plan-toggle"]')?.getAttribute("aria-expanded"),
      "true",
    );
    await clickEl('[data-testid="today-queue-extend-15"]');
    await flush();
    assert.deepEqual(posts[0], { minutes: 15, preference: "auto" });
    assert.equal(refreshes, 1);
    assert.ok(
      document.querySelector('[data-testid="today-queue-extend-notice"]')?.textContent?.includes(
        "Added 15 min",
      ),
    );

    const course = document.querySelector<HTMLSelectElement>(
      '[data-testid="today-queue-extend-course"]',
    );
    const preference = document.querySelector<HTMLSelectElement>(
      '[data-testid="today-queue-extend-preference"]',
    );
    const custom = document.querySelector<HTMLInputElement>(
      '[data-testid="today-queue-extend-custom"]',
    );
    assert.ok(course && preference && custom);
    await act(async () => {
      setSelectValue(course, "cs301");
      setSelectValue(preference, "repair");
      setInputValue(custom, "45");
    });
    const form = custom.closest("form");
    assert.ok(form);
    await act(async () => {
      form.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    assert.deepEqual(posts[1], {
      minutes: 45,
      preference: "repair",
      courseId: "cs301",
    });
    assert.equal(refreshes, 2);
    assert.equal(custom.value, "");

    await act(async () => {
      setInputValue(custom, "2.5");
    });
    await act(async () => {
      form.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    assert.equal(posts.length, 2, "invalid minutes never POST");
    assert.ok(
      document.querySelector('[data-testid="today-queue-extend-error"]')?.textContent?.includes(
        "whole number",
      ),
    );
  });

  it("handles extension errors gracefully and shows the empty effect when no eligible work remains", async () => {
    let allow = false;
    installFetch((url, init) => {
      if (url === "/api/queue/extend" && init?.method === "POST") {
        if (!allow) {
          return Response.json(
            { error: "No eligible work for extra minutes" },
            { status: 409 },
          );
        }
        return Response.json({ ok: true });
      }
      return null;
    });
    let refreshes = 0;
    const queue = baseQueue();
    queue.items = [];
    queue.totalMinutes = 0;
    queue.progress = {
      active: [],
      completed: [row("chat_done", "Done session", "ref_done", 10, true)],
      measuredMinutes: 10,
      estimatedMinutes: 0,
      usedMinutes: 10,
      addedMinutes: 0,
      date: learningDateIso(),
    };
    await mountNode(
      <TodayQueueHome
        queue={queue}
        onRefreshQueue={() => {
          refreshes += 1;
        }}
      />,
    );
    assert.ok(document.querySelector('[data-testid="today-queue-pending-empty"]'));

    await clickEl('[data-testid="today-extend-plan-toggle"]');
    await clickEl('[data-testid="today-queue-extend-30"]');
    await flush();
    assert.equal(refreshes, 0);
    assert.ok(
      document.querySelector('[data-testid="today-queue-extend-error"]')?.textContent?.includes(
        "No eligible work for extra minutes",
      ),
    );
    assert.ok(!document.querySelector('[data-testid="today-queue-extend-30"]')?.hasAttribute("disabled"));

    allow = true;
    await clickEl('[data-testid="today-queue-extend-30"]');
    await flush();
    assert.equal(refreshes, 1);
    assert.equal(document.querySelector('[data-testid="today-queue-extend-error"]'), null);
    assert.ok(document.querySelector('[data-testid="today-extend-empty"]'));
    assert.ok(
      document.querySelector('[data-testid="today-queue-pending-empty"]')?.textContent?.includes(
        "Extend today's plan",
      ),
    );
  });

  it("refreshes on visibility/focus coalesced, pageshow, and drops stale pending after session completion", async () => {
    let refreshes = 0;
    let updated: TodayQueueData | null = null;
    installFetch((url) => {
      if (url.startsWith("/api/queue")) {
        return Response.json(updated ?? baseQueue());
      }
      return null;
    });
    const initial = baseQueue();
    function ControlledHost() {
      const [queue, setQueue] = useState<TodayQueueData>(initial);
      return (
        <TodayQueueHome
          queue={queue}
          onRefreshQueue={async () => {
            refreshes += 1;
            const res = await fetch("/api/queue");
            const next = (await res.json()) as TodayQueueData;
            setQueue(next);
          }}
        />
      );
    }
    await mountNode(<ControlledHost />);
    assert.ok(document.querySelector('[data-testid="today-queue-hero"]'));
    assert.ok(
      document.querySelector('[data-testid="today-queue-hero"]')?.textContent?.includes(
        "Pending Fourier Transform",
      ),
    );

    await act(async () => {
      document.dispatchEvent(new dom.window.Event("visibilitychange"));
      window.dispatchEvent(new dom.window.Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    assert.equal(refreshes, 1, "visibility+focus coalesce into one refresh");

    const next = baseQueue();
    next.items = [];
    next.totalMinutes = 0;
    next.progress = {
      active: [],
      completed: [row("chat_done", "Completed after return", "ref_done", 12, true)],
      measuredMinutes: 12,
      estimatedMinutes: 0,
      usedMinutes: 12,
      addedMinutes: 0,
      date: learningDateIso(),
    };
    updated = next;
    await act(async () => {
      window.dispatchEvent(new dom.window.Event("pageshow"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    assert.equal(refreshes, 2, "pageshow return refreshes the queue");
    assert.ok(!document.body.textContent?.includes("Pending Fourier Transform"));
    assert.ok(document.body.textContent?.includes("Completed today (1)"));
    assert.ok(document.querySelector('[data-testid="today-progress-completed-link-chat_done"]'));
  });
});
