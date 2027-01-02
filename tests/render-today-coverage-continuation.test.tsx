import React, { act } from "react";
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

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
  window: dom.window,
  self: dom.window,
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

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { renderToStaticMarkup } = await import("react-dom/server");
const { TodayQueueHome } = await import("../components/harness/today-queue-home.tsx");
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");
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
});

function sampleQueue(): TodayQueueData {
  return {
    items: [
      {
        itemId: "q:new_encode:n_laplace",
        nodeId: "n_laplace",
        title: "Laplace Transform Region of Convergence",
        courseId: "ee201",
        chapterId: "ch_laplace",
        actionKind: "new_encode",
        phase: "encode",
        estimatedMinutes: 20,
        expectedReadinessGain: 0.42,
        priorityScore: 0.021,
        retrievability: 0,
        milestoneIds: [],
        reasons: ["outer_fringe_ready"],
      },
      {
        itemId: "q:practice_interleave:n_mutex",
        nodeId: "n_mutex",
        title: "Mutex Lock Ordering Deadlock Avoidance",
        courseId: "cs301",
        chapterId: "ch_sync",
        actionKind: "practice_interleave",
        phase: "interleave_practice",
        estimatedMinutes: 10,
        expectedReadinessGain: 0.18,
        priorityScore: 0.018,
        retrievability: 0.78,
        milestoneIds: [],
        reasons: ["fsrs_due"],
      },
    ],
    totalMinutes: 30,
    budgetMinutes: 60,
    rawBudgetMinutes: 60,
    budgetAssumption: "term_default",
    timeSource: "dtudy-autonomous",
    remainingMinutes: 30,
    energyLevel: 0.7,
    blockedByConstraints: [],
    outerFringeCount: 0,
    skippedNodeIds: [],
    triageProposal: null,
    externalSyncPrompt: {
      pendingChapters: [
        {
          chapterId: "ch_fourier",
          courseId: "ee201",
          title: "Fourier Series & Convergence",
          targetDate: "2030-04-12",
          nodeCount: 4,
        },
      ],
      message: "1 scheduled chapter(s) have uncovered nodes ready for external coverage confirmation.",
    },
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
      cs301: "Algorithms",
    },
  };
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
    root!.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
  });
}

async function clickEl(selector: string) {
  const el = document.querySelector<HTMLElement>(selector);
  assert.ok(el, `expected element ${selector}`);
  await act(async () => {
    el.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Today lecture coverage choices", () => {
  it("renders the primary follow action, secondary test-first action, skip, defer, and concise distinctions", () => {
    const html = renderToStaticMarkup(<TodayQueueHome queue={sampleQueue()} />);
    assert.ok(html.includes('data-testid="external-sync-prompt"'));
    assert.ok(html.includes("Confirm what class has covered to shape today"));
    assert.ok(!html.includes("Coverage choices never mark the chapter done or demonstrate mastery."));
    assert.ok(!html.includes("Study with Dtudy still teaches and practices it normally."));
    assert.ok(!html.includes("Test first checks what you already know."));
    assert.ok(!html.includes("Not covered hides this prompt for today only and keeps the lesson."));
    assert.ok(!html.includes("Keep for later leaves it pending."));
    assert.ok(html.includes('data-testid="external-note-toggle-ch_fourier"'));
    assert.ok(!html.includes('data-testid="external-note-ch_fourier"'));

    const follow = html.match(
      /<button[^>]*data-testid="external-follow-ch_fourier"[^>]*>/,
    );
    assert.ok(follow, "primary follow action is present");
    assert.ok(follow[0].includes('data-variant="default"'), "follow is the default primary action");
    assert.ok(follow[0].includes("Covered · study with Dtudy") || html.includes("Covered · study with Dtudy"));

    const confirm = html.match(
      /<button[^>]*data-testid="external-confirm-ch_fourier"[^>]*>/,
    );
    assert.ok(confirm, "secondary confirm action keeps its legacy test id");
    assert.ok(confirm[0].includes('data-variant="outline"'));
    assert.ok(html.includes("Covered · test first"));
    assert.ok(html.includes("Keep for later"));
    assert.ok(html.includes("Not covered"));
    assert.ok(
      html.includes('class="flex flex-wrap items-center gap-1.5"'),
      "action controls wrap on narrow screens",
    );
  });

  it("sends follow from the primary action and refreshes the queue", async () => {
    const posts: Array<Record<string, unknown>> = [];
    installFetch((url, init) => {
      if (url === "/api/queue/external-confirm") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        posts.push(body);
        return Response.json({
          ok: true,
          chapterId: "ch_fourier",
          courseId: "ee201",
          action: body.action,
          updatedNodeIds: [],
          appendedEvents: 0,
        });
      }
      return null;
    });
    const confirmed: Array<{ id: string; action: string }> = [];
    let refreshes = 0;
    await mountNode(
      <TodayQueueHome
        queue={sampleQueue()}
        onExternalConfirmed={(id, action) => confirmed.push({ id, action })}
        onRefreshQueue={() => {
          refreshes += 1;
        }}
      />,
    );

    await clickEl('[data-testid="external-follow-ch_fourier"]');
    await flush();
    assert.deepEqual(posts.at(-1), { chapterId: "ch_fourier", action: "follow" });
    assert.deepEqual(confirmed.at(-1), { id: "ch_fourier", action: "follow" });
    assert.equal(refreshes, 1);
    assert.equal(document.querySelector('[data-testid="external-chapter-ch_fourier"]'), null);
  });

  it("discloses long pending check-in lists while keeping every chapter usable", () => {
    const queue = sampleQueue();
    queue.externalSyncPrompt = {
      pendingChapters: [1, 2, 3, 4, 5].map((index) => ({
        chapterId: `ch_pending_${index}`,
        courseId: "ee201",
        title: `Pending chapter ${index}`,
        targetDate: "2030-04-12",
        nodeCount: 2,
      })),
      message: "5 pending chapters",
    };
    const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
    const moreIndex = html.indexOf('data-testid="external-pending-more"');
    assert.ok(moreIndex > 0);
    assert.ok(html.includes("Show 2 more pending chapters"));
    assert.ok(html.indexOf('data-testid="external-chapter-ch_pending_3"') < moreIndex);
    assert.ok(html.indexOf('data-testid="external-chapter-ch_pending_4"') > moreIndex);
    assert.ok(html.indexOf('data-testid="external-chapter-ch_pending_5"') > moreIndex);
    assert.ok(html.includes("5 pending"));
  });

  it("edits previous lectureChoices with the same actions even when no prompts are pending", async () => {
    const queue = sampleQueue();
    queue.externalSyncPrompt = null;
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
      {
        courseId: "cs301",
        chapterId: "ch_sync",
        title: "Mutex Sync",
        mode: "skip",
      },
      {
        courseId: "cs301",
        chapterId: "ch_extra_4",
        title: "Extra choice 4",
        mode: "follow",
      },
      {
        courseId: "cs301",
        chapterId: "ch_extra_5",
        title: "Extra choice 5",
        mode: "follow",
      },
    ];
    const posts: Array<Record<string, unknown>> = [];
    installFetch((url, init) => {
      if (url === "/api/queue/external-confirm") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        posts.push(body);
        return Response.json({
          ok: true,
          chapterId: body.chapterId,
          courseId: "ee201",
          action: body.action,
          updatedNodeIds: [],
          appendedEvents: 0,
        });
      }
      return null;
    });
    const confirmed: Array<{ id: string; action: string }> = [];
    let refreshes = 0;
    await mountNode(
      <TodayQueueHome
        queue={queue}
        onExternalConfirmed={(id, action) => confirmed.push({ id, action })}
        onRefreshQueue={() => {
          refreshes += 1;
        }}
      />,
    );
    await flush();

    assert.ok(document.querySelector('[data-testid="external-sync-prompt"]'));
    assert.ok(!document.querySelector('[data-testid="external-choices-panel"]')?.hasAttribute("open"));
    assert.equal(document.querySelector('[data-testid="external-chapter-ch_fourier"]'), null);
    assert.ok(
      document.querySelector('[data-testid="external-choice-ch_fourier"]')?.textContent?.includes(
        "Current: Study with Dtudy",
      ),
    );
    assert.ok(
      document.querySelector('[data-testid="external-choices-panel"]')?.textContent?.includes(
        "Covered · study with Dtudy",
      ),
    );
    assert.ok(
      document.querySelector('[data-testid="external-choice-ch_laplace"]')?.textContent?.includes(
        "Current: Test first",
      ),
    );
    assert.ok(
      document.querySelector('[data-testid="external-choice-ch_sync"]')?.textContent?.includes(
        "Current: Not covered",
      ),
    );
    assert.ok(document.querySelector('[data-testid="external-choices-more"]'));
    assert.ok(document.body.textContent?.includes("Show 1 more choice"));
    assert.ok(
      document.querySelector('[data-testid="external-choice-follow-ch_fourier"]')?.getAttribute("aria-pressed"),
      "current choice is marked pressed",
    );

    await clickEl('[data-testid="external-choice-confirm-ch_fourier"]');
    await flush();
    assert.deepEqual(posts.at(-1), { chapterId: "ch_fourier", action: "confirm" });
    assert.deepEqual(confirmed.at(-1), { id: "ch_fourier", action: "confirm" });

    await clickEl('[data-testid="external-choice-follow-ch_laplace"]');
    await flush();
    assert.deepEqual(posts.at(-1), { chapterId: "ch_laplace", action: "follow" });
    assert.deepEqual(confirmed.at(-1), { id: "ch_laplace", action: "follow" });

    await clickEl('[data-testid="external-choice-skip-ch_laplace"]');
    await flush();
    assert.deepEqual(posts.at(-1), { chapterId: "ch_laplace", action: "skip" });
    assert.deepEqual(confirmed.at(-1), { id: "ch_laplace", action: "skip" });
    assert.equal(refreshes, 3);
  });
});

describe("Today telemetry-gated explanatory prose", () => {
  it("keeps verbose coverage, continuation, and accounting notes gated behind telemetry mode", () => {
    const queue = sampleQueue();
    queue.progress = {
      active: [],
      completed: [],
      measuredMinutes: 0,
      estimatedMinutes: 10,
      usedMinutes: 0,
      addedMinutes: 0,
      date: learningDateIso(),
    };
    queue.continuation = {
      items: [
        {
          courseId: "ee201",
          chapterId: "ch_laplace",
          nodeId: "n_inverse",
          title: "Inverse Laplace Transform",
          estimatedMinutes: 20,
          unlockAfter: "Laplace Transform Region of Convergence",
        },
      ],
      totalMinutes: 20,
      unallocatedMinutes: 0,
      blockers: [],
    };
    const html = renderToStaticMarkup(
      <AppearanceProvider
        initialAppearance={{ telemetryMode: true }}
        initialTheme={DEFAULT_THEME}
      >
        <TodayQueueHome queue={queue} />
      </AppearanceProvider>,
    );
    assert.ok(html.includes("Coverage choices never mark the chapter done or demonstrate mastery."));
    assert.ok(html.includes("Keep for later leaves it pending."));
    assert.ok(
      html.includes("Conditional continuation for after earlier work unlocks."),
    );
    assert.ok(html.includes("not counted in ready-now minutes"));
    assert.ok(html.includes("Ready-now plan minutes are separate estimates."));
    assert.ok(html.includes("Planned estimate — not measured."));
    assert.ok(!html.includes('data-testid="today-progress-details"'));
  });
});

describe("Today locked continuation preview and accounting distinctions", () => {
  it("shows bounded research recommendations alongside unchanged ordinary tasks and exposes budget controls", async () => {
    const queue = sampleQueue();
    const recommendation = { courseId: "research_course", workId: "goal", kind: "stage-goal" as const, title: "Explore a result", reason: "Make progress toward a research checkpoint.", estimatedMinutes: 10, activityRef: "research-ref" };
    queue.courseTitles = { ...queue.courseTitles, research_course: "Research course", constrained: "Constrained course" };
    queue.research = { items: [recommendation], totalMinutes: 10, courses: [{ courseId: "research_course", limitMinutes: 20, usedMinutes: 0, plannedMinutes: 10, status: "ready" }, { courseId: "constrained", limitMinutes: 20, usedMinutes: 0, plannedMinutes: 0, status: "no-spare-time" }] };
    queue.budgetMinutes = 80;
    queue.rawBudgetMinutes = 80;
    queue.remainingMinutes = 20;
    queue.progress = { active: [], completed: [], usedMinutes: 20, measuredMinutes: 0, estimatedMinutes: 20, addedMinutes: 0, date: learningDateIso() };
    queue.continuation = {
      items: [{ courseId: "ee201", chapterId: "ch_laplace", nodeId: "n_inverse", title: "Inverse transform", estimatedMinutes: 5, unlockAfter: "Laplace Transform Region of Convergence" }],
      totalMinutes: 5,
      unallocatedMinutes: 15,
      blockers: [],
    };
    const started: string[] = [];
    installFetch();
    await mountNode(<TodayQueueHome queue={queue} onStartResearch={(item) => started.push(item.activityRef)} />);
    await flush();
    const research = document.querySelector('[data-testid="today-research"]')!;
    assert.match(research.textContent!, /Explore a result/);
    assert.match(research.textContent!, /10 min reserved/);
    assert.match(research.textContent!, /ready queue and follow-on study use today's available time/);
    assert.ok(research.querySelector('a[href="/courses?course=research_course&section=research"]'));
    assert.equal(document.querySelector('[data-testid="today-budget-breakdown"]')?.textContent, "20 used + 30 ready + 10 research + 5 locked + 15 unallocated = 80 min");
    assert.equal(document.querySelector('[data-testid="today-budget-active"]')?.getAttribute("data-active-minutes"), "40");
    assert.equal(document.querySelector('[data-action-kind="research"]')?.getAttribute("data-minutes"), "10");
    assert.match(document.querySelector('[data-testid="today-budget-legend-2"]')!.textContent!, /Research · Explore a result/);
    await clickEl('[data-testid="research-recommendation-goal"] button');
    assert.deepEqual(started, ["research-ref"]);
    assert.ok(document.querySelector('[data-testid="today-queue-list"]'));
  });
  it("displays fully consumed time even when nothing remains to plan", () => {
    const queue = sampleQueue();
    queue.items = [];
    queue.totalMinutes = 0;
    queue.budgetMinutes = 75;
    queue.rawBudgetMinutes = 75;
    queue.remainingMinutes = 0;
    queue.progress = { active: [], completed: [], usedMinutes: 75, measuredMinutes: 0, estimatedMinutes: 75, addedMinutes: 0, date: learningDateIso() };
    queue.continuation = { items: [], totalMinutes: 0, unallocatedMinutes: 0, blockers: [] };
    const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
    assert.ok(html.includes("75 used + 0 ready + 0 locked + 0 unallocated = 75 min"));
    assert.match(html, /data-testid="today-budget-used-segment"[^>]*data-minutes="75"/);
    assert.ok(!html.includes('data-testid="today-budget-ratio"'));
  });
  it("renders a locked, nonclickable conditional schedule below the ready agenda with unallocated time and blockers", () => {
    const queue = sampleQueue();
    queue.continuation = {
      items: [
        {
          courseId: "ee201",
          chapterId: "ch_laplace",
          nodeId: "n_inverse",
          title: "Inverse Laplace Transform",
          estimatedMinutes: 20,
          unlockAfter: "Laplace Transform Region of Convergence",
        },
        {
          courseId: "cs301",
          chapterId: "ch_sync",
          nodeId: "n_deadlock",
          title: "Deadlock Recovery",
          estimatedMinutes: 15,
          unlockAfter: "Mutex Lock Ordering Deadlock Avoidance",
        },
      ],
      totalMinutes: 35,
      unallocatedMinutes: 25,
      blockers: ["Prerequisite gap on Laplace inversion", "Daily budget cap"],
    };
    const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
    const listIndex = html.indexOf('data-testid="today-queue-list"');
    const continuationIndex = html.indexOf('data-testid="today-continuation-preview"');
    assert.ok(listIndex >= 0);
    assert.ok(continuationIndex > listIndex, "continuation preview sits below the ready agenda");

    const start = continuationIndex;
    const end = html.indexOf("</section>", start);
    const previewHtml = html.slice(start, end);
    assert.ok(previewHtml.includes('data-locked="true"'));
    assert.ok(previewHtml.includes('data-testid="today-continuation-details"'));
    assert.ok(previewHtml.includes("Later today · 2 steps (~35 min)"));
    assert.ok(previewHtml.includes("Locked · not ready yet"));
    assert.ok(
      !previewHtml.includes(
        "Conditional continuation for after earlier work unlocks.",
      ),
    );
    assert.ok(!previewHtml.includes("not counted in ready-now minutes"));
    assert.ok(previewHtml.includes('data-testid="today-continuation-item-n_inverse"'));
    assert.ok(previewHtml.includes("Inverse Laplace Transform"));
    assert.ok(previewHtml.includes("Unlocks after Laplace Transform Region of Convergence"));
    assert.ok(previewHtml.includes("~20 min conditional"));
    assert.ok(previewHtml.includes("Deadlock Recovery"));
    assert.ok(previewHtml.includes("Conditional plan: 2 steps · ~35 min (locked, not ready now)"));
    assert.ok(previewHtml.includes('data-testid="today-continuation-unallocated"'));
    assert.ok(previewHtml.includes("Still unallocated: 25 min"));
    assert.ok(previewHtml.includes("Prerequisite gap on Laplace inversion"));
    assert.ok(previewHtml.includes("Daily budget cap"));
    assert.ok(!previewHtml.includes("<button"), "continuation preview is nonclickable");
    assert.ok(!previewHtml.includes("<a "), "continuation preview has no navigation links");
    assert.ok(!previewHtml.includes("today-queue-start"), "no start action is exposed");
  });

  it("does not invent continuation counts or time for empty, unallocated-only, or malformed data", () => {
    const empty = sampleQueue();
    empty.continuation = {
      items: [],
      totalMinutes: 0,
      unallocatedMinutes: 0,
      blockers: [],
    };
    const emptyHtml = renderToStaticMarkup(<TodayQueueHome queue={empty} />);
    assert.ok(!emptyHtml.includes('data-testid="today-continuation-preview"'));

    const unallocatedOnly = sampleQueue();
    unallocatedOnly.continuation = {
      items: [],
      totalMinutes: 0,
      unallocatedMinutes: 12,
      blockers: ["All remaining topics need prerequisites"],
    };
    const unallocatedHtml = renderToStaticMarkup(
      <TodayQueueHome queue={unallocatedOnly} />,
    );
    assert.ok(unallocatedHtml.includes('data-testid="today-continuation-preview"'));
    assert.ok(!unallocatedHtml.includes('data-testid="today-continuation-item-'));
    assert.ok(!unallocatedHtml.includes('data-testid="today-continuation-total"'));
    assert.ok(!unallocatedHtml.includes("0 steps"));
    assert.ok(unallocatedHtml.includes("Still unallocated: 12 min"));
    assert.ok(unallocatedHtml.includes("All remaining topics need prerequisites"));

    const malformed = sampleQueue();
    malformed.continuation = {
      items: [
        {
          courseId: "ee201",
          chapterId: "ch_bad",
          nodeId: "n_bad",
          title: "Broken estimate",
          estimatedMinutes: Number.NaN,
          unlockAfter: "",
        },
      ],
      totalMinutes: Number.NaN,
      unallocatedMinutes: Number.NaN,
      blockers: [],
    };
    const malformedHtml = renderToStaticMarkup(
      <TodayQueueHome queue={malformed} />,
    );
    assert.ok(!malformedHtml.includes('data-testid="today-continuation-preview"'));
    assert.ok(!malformedHtml.includes("NaN"));
  });

  it("separates measured/estimated used time, ready-now plans, conditional plans, and truly unallocated time", () => {
    const queue = sampleQueue();
    queue.budgetMinutes = 100;
    queue.rawBudgetMinutes = 100;
    queue.remainingMinutes = 50;
    queue.progress = {
      active: [],
      completed: [],
      measuredMinutes: 12,
      estimatedMinutes: 8,
      usedMinutes: 20,
      addedMinutes: 15,
      date: learningDateIso(),
    };
    queue.continuation = {
      items: [
        {
          courseId: "ee201",
          chapterId: "ch_laplace",
          nodeId: "n_inverse",
          title: "Inverse Laplace Transform",
          estimatedMinutes: 35,
          unlockAfter: "Laplace Transform Region of Convergence",
        },
      ],
      totalMinutes: 35,
      unallocatedMinutes: 15,
      blockers: ["Waiting on prerequisite practice"],
    };
    const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
    assert.match(html, /data-testid="today-progress-measured"[^>]*>12 min</);
    assert.match(html, /data-testid="today-progress-estimated"[^>]*>8 min</);
    assert.match(html, /data-testid="today-progress-used"[^>]*>20 min</);
    assert.match(html, /data-testid="today-progress-remaining"[^>]*>15 min</);
    assert.ok(html.includes("Unallocated"));
    assert.ok(!html.includes("Left after used and ready plans"));
    assert.ok(!html.includes("Ready-now plan minutes are separate estimates."));
    assert.ok(
      !html.includes(
        "Locked conditional minutes are separate, not ready now or used.",
      ),
    );
    assert.ok(html.includes('data-testid="today-progress-details"'));
    assert.ok(!html.includes("50 min left after used and ready plans"));
    assert.ok(!html.includes('data-testid="today-budget-ratio"'));
    assert.ok(!html.includes("30 / 100 min"));
    assert.ok(html.includes('data-testid="today-budget-breakdown"'));
    assert.ok(html.includes("20 used"));
    assert.ok(html.includes("30 ready"));
    assert.ok(html.includes("35 locked"));
    assert.ok(html.includes("15 unallocated"));
    assert.ok(html.includes("= 100 min"));
    assert.ok(
      html.match(
        /data-testid="today-budget-used-segment"[^>]*data-minutes="20"/,
      ),
      "used minutes are included in the time bar",
    );
    assert.ok(html.includes('aria-label="Used: 20 minutes already spent"'));
    assert.ok(
      html.match(
        /data-testid="today-budget-locked-segment"[^>]*data-minutes="35"/,
      ),
      "locked minutes are included in the time bar",
    );
    assert.ok(
      html.includes(
        'aria-label="Locked: 35 conditional minutes, not ready now or spent"',
      ),
    );
    const unallocatedSegment = html.match(
      /data-testid="today-budget-unallocated-segment"[^>]*data-minutes="15"/,
    );
    assert.ok(unallocatedSegment, "unallocated minutes are included in the time bar");
    assert.match(
      html,
      /data-testid="today-budget-active"[^>]*data-active-minutes="30"/,
    );
    assert.match(
      html,
      /data-testid="today-budget-track"[^>]*data-used-minutes="20"[^>]*data-locked-minutes="35"[^>]*data-unallocated-minutes="15"/,
    );
    assert.ok(html.includes("Conditional plan: 1 step · ~35 min (locked, not ready now)"));
    assert.ok(html.includes("Still unallocated: 15 min"));
    assert.ok(html.includes("Waiting on prerequisite practice"));
    assert.ok(!html.includes("NaN"));
  });

  it("shows the four-way continuation breakdown instead of a misleading leftover total", () => {
    const queue = sampleQueue();
    queue.budgetMinutes = 180;
    queue.rawBudgetMinutes = 180;
    queue.remainingMinutes = 103;
    queue.items = [
      {
        ...queue.items[0]!,
        estimatedMinutes: 67,
        itemId: "q:new_encode:n_ready_1",
        nodeId: "n_ready_1",
        title: "Ready lesson one",
      },
      {
        ...queue.items[1]!,
        estimatedMinutes: 10,
        itemId: "q:practice_interleave:n_ready_2",
        nodeId: "n_ready_2",
        title: "Ready lesson two",
      },
    ];
    queue.totalMinutes = 77;
    queue.continuation = {
      items: [
        {
          courseId: "ee201",
          chapterId: "ch_laplace",
          nodeId: "n_conditional",
          title: "Conditional lesson",
          estimatedMinutes: 90,
          unlockAfter: "Ready lesson one",
        },
      ],
      totalMinutes: 90,
      unallocatedMinutes: 13,
      blockers: [],
    };
    const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
    assert.ok(html.includes('data-testid="today-budget-breakdown"'));
    assert.ok(html.includes("0 used"));
    assert.ok(html.includes("77 ready"));
    assert.ok(html.includes("90 locked"));
    assert.ok(html.includes("13 unallocated"));
    assert.ok(html.includes("= 180 min"));
    assert.ok(!html.includes("77 / 180 min"));
    assert.ok(!html.includes("103 min left"));
    assert.ok(!html.includes("left after used and ready plans"));
    assert.ok(
      !html.includes('data-testid="today-budget-used-segment"'),
      "zero used minutes do not invent a used segment",
    );
    assert.ok(
      html.match(
        /data-testid="today-budget-locked-segment"[^>]*data-minutes="90"/,
      ),
    );
    assert.match(
      html,
      /data-testid="today-budget-unallocated-segment"[^>]*data-minutes="13"/,
    );
    assert.match(
      html,
      /data-testid="today-budget-active"[^>]*data-active-minutes="77"/,
    );
    assert.ok(!html.includes("NaN"));
  });
});
