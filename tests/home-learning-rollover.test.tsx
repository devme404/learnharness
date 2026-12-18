/**
 * S3 — real Home cross-day / resume rollover.
 *
 * Mounts the actual Home (the component that owns queue state), drives the
 * visible midnight timer and visibility/focus events against fake timers and
 * a controlled fetch, and asserts real DOM, request counts and day ordering.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
dom.window.HTMLElement.prototype.focus = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(dom.document, "visibilityState", {
  configurable: true,
  get: () => visibility,
});
let storage = new Map<string, string>();
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  CustomEvent: dom.window.CustomEvent,
  Event: dom.window.Event,
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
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
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { Home } = await import("../components/home.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { SidebarProvider } = await import("../components/sidebar.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { PluginsProvider } = await import("../components/plugins.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");
const { learningDateIso } = await import("../src/core/learning-date.ts");

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function wrapHome(node: React.ReactNode) {
  const router = {
    bfcacheId: "fixture",
    back() {},
    forward() {},
    refresh() {},
    hmrRefresh() {},
    push() {},
    replace() {},
    async prefetch() {},
  };
  return (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/">
        <ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
          <PluginsProvider>
            <AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
              <SidebarProvider>
                <ActivityProvider>
                  <InteractionLayersProvider>
                    <SettingsDialogProvider>{node}</SettingsDialogProvider>
                  </InteractionLayersProvider>
                </ActivityProvider>
              </SidebarProvider>
            </AppearanceProvider>
          </PluginsProvider>
        </ServerEventsProvider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

function queue(label: string) {
  return {
    items: [
      {
        itemId: `q:new_encode:${label}`,
        nodeId: `n_${label}`,
        title: label,
        courseId: "course_1",
        actionKind: "new_encode",
        phase: "encode",
        estimatedMinutes: 20,
        expectedReadinessGain: 0.3,
        priorityScore: 0.01,
        retrievability: 0,
        milestoneIds: [],
        reasons: ["outer_fringe_ready"],
      },
    ],
    totalMinutes: 20,
    budgetMinutes: 60,
    remainingMinutes: 40,
    energyLevel: 0.7,
    blockedByConstraints: [],
    outerFringeCount: 1,
    skippedNodeIds: [],
    triageProposal: null,
    externalSyncPrompt: null,
    codeDefenseSummary: { pendingHotspots: 0, recentSnapshots: 0, projects: [], message: null },
    horizonFeasible: true,
    milestoneForecasts: [],
    courseTitles: { course_1: "Course One" },
  };
}

async function flush(ms = 0) {
  await act(async () => {
    if (ms > 0) (globalThis as unknown as { __tick?: (ms: number) => void }).__tick?.(ms);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  host?.remove();
  host = null;
  globalThis.fetch = originalFetch;
  visibility = "visible";
  const mock = (globalThis as unknown as { __mockTimers?: { reset(): void } }).__mockTimers;
  mock?.reset();
});

async function mountHome() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(wrapHome(<Home initialConfigured />));
  });
}

function visibleText() {
  return document.body.textContent ?? "";
}

describe("S3 Home rollover", () => {
  it("visible midnight republishes summary once then queue; hidden 3 days restores; focus+visibility coalesce same-day", async (t) => {
    // 2026-03-05 23:59:59 Asia/Shanghai
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-03-05T15:59:59Z") });
    (globalThis as unknown as { __tick: (ms: number) => void }).__tick = (ms) => t.mock.timers.tick(ms);
    (globalThis as unknown as { __mockTimers: { reset(): void } }).__mockTimers = t.mock.timers;
    let queueDay = learningDateIso();
    let itemLabel = "DAY_ONE_ITEM";
    const counts = { summaryGet: 0, summaryPost: 0, queue: 0 };
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
      }
      if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
      if (url.includes("/api/learning/summary")) {
        if (init?.method === "POST") {
          counts.summaryPost++;
          const day = learningDateIso();
          return Response.json({ status: "current", summary: { version: 1, generatedAt: new Date().toISOString(), date: day, budgetMinutes: 60, courses: [], today: [] } });
        }
        counts.summaryGet++;
        return Response.json({ status: "stale", summary: { version: 1, generatedAt: new Date().toISOString(), date: "2026-03-05", budgetMinutes: 0, courses: [], today: [] } });
      }
      if (url.includes("/api/queue")) {
        counts.queue++;
        itemLabel = learningDateIso() === queueDay && queueDay === "2026-03-05" ? "DAY_ONE_ITEM" : "DAY_TWO_ITEM";
        if (learningDateIso() !== "2026-03-05") queueDay = learningDateIso();
        return Response.json(queue(itemLabel));
      }
      return Response.json({});
    }) as typeof fetch;

    await mountHome();
    await flush();
    assert.match(visibleText(), /DAY_ONE_ITEM/);
    assert.equal(counts.queue, 1);

    // Cross midnight while visible: timer fires, summary recomputed once, queue replaced.
    await flush(1000);
    await flush(10);
    await flush(10);
    assert.match(visibleText(), /DAY_TWO_ITEM/);
    assert.doesNotMatch(visibleText(), /DAY_ONE_ITEM/);
    assert.equal(counts.summaryGet, 0, "resume never probes with GET before POST");
    assert.equal(counts.summaryPost, 1);
    assert.equal(counts.queue, 2);
    const afterMidnight = { ...counts };

    // Focus + visibility together coalesce into one same-day republish + queue read.
    await act(async () => {
      document.dispatchEvent(new dom.window.Event("visibilitychange"));
      window.dispatchEvent(new dom.window.Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush(10);
    assert.equal(counts.summaryGet, 0);
    assert.equal(counts.summaryPost, afterMidnight.summaryPost + 1);
    assert.equal(counts.queue, afterMidnight.queue + 1);
    const afterSameDay = { ...counts };

    // Hidden across three days: no fetch while hidden; restoring refreshes.
    visibility = "hidden";
    await flush(3 * 86_400_000);
    assert.deepEqual(counts, afterSameDay, "no fetch while hidden");
    const beforeHiddenRestore = { ...counts };
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new dom.window.Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush(10);
    assert.equal(counts.summaryGet, 0);
    assert.equal(counts.summaryPost, beforeHiddenRestore.summaryPost + 1);
    assert.equal(counts.queue, beforeHiddenRestore.queue + 1);
    assert.match(visibleText(), /DAY_TWO_ITEM/);
  });

  it("keeps reading today's queue when summary republish fails, reports queue failure instead of yesterday, retries manually, and cleans up on unmount", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-03-05T15:59:59Z") });
    (globalThis as unknown as { __tick: (ms: number) => void }).__tick = (ms) => t.mock.timers.tick(ms);
    (globalThis as unknown as { __mockTimers: { reset(): void } }).__mockTimers = t.mock.timers;
    let failSummary = false;
    let failQueue = false;
    let summaryPosts = 0;
    let queueCalls = 0;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/api/models")) return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
      if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
      if (url.includes("/api/learning/summary")) {
        if (init?.method === "POST") summaryPosts++;
        if (failSummary) return new Response("down", { status: 503 });
        return Response.json({ status: "current", summary: { version: 1, generatedAt: new Date().toISOString(), date: learningDateIso(), budgetMinutes: 60, courses: [], today: [] } });
      }
      if (url.includes("/api/queue")) {
        queueCalls++;
        if (failQueue) return new Response("down", { status: 503 });
        return Response.json(queue(`QUEUE_${queueCalls}`));
      }
      return Response.json({});
    }) as typeof fetch;
    await mountHome();
    await flush();
    assert.match(visibleText(), /QUEUE_1/);
    // Summary republish fails across midnight, but today's queue is still fetched.
    failSummary = true;
    await flush(1000);
    await flush(20);
    assert.equal(summaryPosts, 1);
    assert.equal(queueCalls, 2);
    assert.match(visibleText(), /QUEUE_2/);
    assert.doesNotMatch(visibleText(), /QUEUE_1/);
    assert.equal(document.querySelector('[data-testid="today-queue-rollover"]'), null);
    // A queue failure hides yesterday's queue, shows the error and retries manually.
    failSummary = false;
    failQueue = true;
    await flush(86_400_000);
    await flush(20);
    assert.equal(summaryPosts, 2);
    assert.equal(queueCalls, 3);
    assert.ok(document.querySelector('[data-testid="today-queue-rollover"][data-state="error"]'));
    assert.doesNotMatch(visibleText(), /QUEUE_2/);
    failQueue = false;
    const retry = document.querySelector<HTMLElement>('[data-testid="today-queue-rollover-retry"]');
    assert.ok(retry);
    await act(async () => {
      retry!.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush(10);
    assert.match(visibleText(), /QUEUE_4/);
    // Unmount removes listeners/timers.
    await act(async () => root?.unmount());
    root = null;
    let callsAfterUnmount = 0;
    globalThis.fetch = (async () => {
      callsAfterUnmount++;
      return Response.json({});
    }) as typeof fetch;
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    window.dispatchEvent(new dom.window.Event("focus"));
    await flush(2 * 86_400_000);
    assert.equal(callsAfterUnmount, 0);
  });

  it("republishes before fetching a same-day queue on one focus batch, survives summary failure and does not loop", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-03-05T02:00:00Z") });
    (globalThis as unknown as { __tick: (ms: number) => void }).__tick = (ms) => t.mock.timers.tick(ms);
    (globalThis as unknown as { __mockTimers: { reset(): void } }).__mockTimers = t.mock.timers;
    let queueCalls = 0;
    let summaryPosts = 0;
    let summaryGets = 0;
    let failSummary = false;
    let revision = 0;
    const order: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/api/models")) return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
      if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
      if (url.includes("/api/learning/summary")) {
        if (init?.method === "POST") {
          order.push("summary");
          summaryPosts++;
          if (failSummary) return new Response("down", { status: 503 });
          revision++;
          return Response.json({ status: "current", summary: { version: 1, generatedAt: new Date().toISOString(), date: learningDateIso(), budgetMinutes: 60, courses: [], today: [] } });
        }
        order.push("summary-get");
        summaryGets++;
        return Response.json({ status: "current", summary: { version: 1, generatedAt: new Date().toISOString(), date: learningDateIso(), budgetMinutes: 60, courses: [], today: [] } });
      }
      if (url.includes("/api/queue")) {
        order.push("queue");
        queueCalls++;
        return Response.json(queue(revision === 0 ? "BEFORE_SLOT_CHANGE" : `AFTER_SLOT_CHANGE_${queueCalls - 1}`));
      }
      return Response.json({});
    }) as typeof fetch;
    await mountHome();
    await flush();
    assert.match(visibleText(), /BEFORE_SLOT_CHANGE/);
    assert.equal(queueCalls, 1);
    assert.equal(summaryPosts, 0);
    // Personal System changes confirmed study slots on the same day.
    await act(async () => {
      document.dispatchEvent(new dom.window.Event("visibilitychange"));
      window.dispatchEvent(new dom.window.Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush(10);
    assert.equal(summaryGets, 0, "resume posts instead of GET probing");
    assert.equal(summaryPosts, 1, "one focus batch triggers at most one recompute");
    assert.equal(queueCalls, 2);
    assert.deepEqual(order, ["queue", "summary", "queue"]);
    assert.match(visibleText(), /AFTER_SLOT_CHANGE_1/);
    assert.doesNotMatch(visibleText(), /BEFORE_SLOT_CHANGE/);
    assert.equal(document.querySelector('[data-testid="today-queue-rollover"]'), null);
    // Time passing without a new event does not trigger polling or a loop.
    await flush(60_000);
    await flush(10);
    assert.equal(summaryPosts, 1);
    assert.equal(queueCalls, 2);
    // A same-day republish failure still fetches today's independent queue.
    failSummary = true;
    await act(async () => {
      window.dispatchEvent(new dom.window.Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush(10);
    assert.equal(summaryPosts, 2);
    assert.equal(queueCalls, 3);
    assert.match(visibleText(), /AFTER_SLOT_CHANGE_2/);
    assert.equal(document.querySelector('[data-testid="today-queue-rollover"]'), null);
    await flush(60_000);
    await flush(10);
    assert.equal(summaryPosts, 2);
    assert.equal(queueCalls, 3);
  });

  it("discards a late queue response from an older day and applies only the newer day", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2030-03-05T15:59:59Z") });
    (globalThis as unknown as { __tick: (ms: number) => void }).__tick = (ms) => t.mock.timers.tick(ms);
    (globalThis as unknown as { __mockTimers: { reset(): void } }).__mockTimers = t.mock.timers;
    let queueCalls = 0;
    let releaseOld!: () => void;
    const oldQueue = new Promise<void>((resolve) => (releaseOld = resolve));
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/api/models")) return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
      if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
      if (url.includes("/api/learning/summary")) {
        return Response.json({ status: "current", summary: { version: 1, generatedAt: new Date().toISOString(), date: learningDateIso(), budgetMinutes: 60, courses: [], today: [] } });
      }
      if (url.includes("/api/queue")) {
        queueCalls++;
        if (queueCalls === 1) return Response.json(queue("DAY1_ITEM"));
        if (queueCalls === 2) {
          await oldQueue;
          return Response.json(queue("DAY2_STALE_ITEM"));
        }
        return Response.json(queue("DAY3_FRESH_ITEM"));
      }
      return Response.json({});
    }) as typeof fetch;
    await mountHome();
    await flush();
    assert.match(visibleText(), /DAY1_ITEM/);
    await flush(1000);
    await flush(10);
    assert.equal(queueCalls, 2, "day-2 queue request is in flight");
    // Another visible midnight passes while the day-2 queue request is still slow.
    await flush(86_400_000);
    await flush(10);
    if (queueCalls === 2) {
      // The in-flight request coalesced the new day; release it and let the rerun proceed.
      releaseOld();
      await flush(10);
    }
    await flush(10);
    assert.ok(queueCalls >= 3, `a fresh day-3 queue request follows (calls=${queueCalls})`);
    assert.match(visibleText(), /DAY3_FRESH_ITEM/);
    assert.doesNotMatch(visibleText(), /DAY2_STALE_ITEM|DAY1_ITEM/);
  });

});
