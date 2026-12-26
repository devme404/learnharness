/**
 * Phase 4 UI regression coverage: event-burst coalescing, dirty trailing
 * refreshes, and scope isolation for Today, Home, and NextChapters. Uses
 * synthetic fetch responses and a fake event source only.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
const storageMap = new Map<string, string>();
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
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
const { AppRouterContext } = await import(
  "next/dist/shared/lib/app-router-context.shared-runtime.js"
);
const { PathnameContext } = await import(
  "next/dist/shared/lib/hooks-client-context.shared-runtime.js"
);
const { TodayQueueHome } = await import(
  "../components/harness/today-queue-home.tsx"
);
const { Home } = await import("../components/home.tsx");
const { NextChapters } = await import(
  "../components/harness/today/NextChapters.tsx"
);
const { ServerEventsProvider } = await import(
  "../components/server-events.tsx"
);
const { PluginsProvider } = await import("../components/plugins.tsx");
const { AppearanceProvider } = await import(
  "../components/settings/appearance.tsx"
);
const { SidebarProvider } = await import("../components/sidebar.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { InteractionLayersProvider } = await import(
  "../components/interaction-layers.tsx"
);
const { SettingsDialogProvider } = await import(
  "../components/settings/settings-dialog.tsx"
);
const { DEFAULT_THEME } = await import("../src/core/themes.ts");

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

function queueWith(label: string) {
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
    codeDefenseSummary: {
      pendingHotspots: 0,
      recentSnapshots: 0,
      projects: [],
      message: null,
    },
    horizonFeasible: true,
    milestoneForecasts: [],
    courseTitles: { course_1: "Course One" },
    progress: null,
  };
}

function statusPayload() {
  return {
    enabled: true,
    running: false,
    lookahead: 2,
    activeChapterId: null,
    chapters: [],
    failures: [],
    lastRun: null,
  };
}

function makeEventSource() {
  const listeners = new Map<string, Array<(data: string) => void>>();
  let openCb: (() => void) | null = null;
  const source = {
    close() {},
    onOpen(cb: () => void) {
      openCb = cb;
    },
    onEvent(name: string, cb: (data: string) => void) {
      const list = listeners.get(name) ?? [];
      list.push(cb);
      listeners.set(name, list);
    },
  };
  return {
    source,
    emit(name: string, payload: Record<string, unknown> = {}) {
      for (const cb of [...(listeners.get(name) ?? [])]) {
        cb(JSON.stringify(payload));
      }
    },
    open() {
      openCb?.();
    },
  };
}

async function mount(node: React.ReactNode) {
  host = dom.document.createElement("div") as unknown as HTMLDivElement;
  dom.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
    await Promise.resolve();
  });
  return host;
}

async function flush(ms = 0) {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

interface PendingResponse {
  url: string;
  resolve: (response: Response) => void;
}

function installQueueFetch() {
  const queueRequests: PendingResponse[] = [];
  const allQueueUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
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
    if (url.includes("/api/models")) {
      return Response.json({
        providers: [],
        models: [],
        slots: { strong: null, cheap: null, vision: null },
      });
    }
    if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
    if (url.startsWith("/api/queue")) {
      allQueueUrls.push(url);
      return new Promise<Response>((resolve) => {
        queueRequests.push({ url, resolve });
      });
    }
    return Response.json({});
  }) as typeof fetch;
  return { queueRequests, allQueueUrls };
}

function wrapHome(node: React.ReactNode, source: ReturnType<typeof makeEventSource>) {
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
        <ServerEventsProvider connect={() => source.source}>
          <PluginsProvider>
            <AppearanceProvider
              initialAppearance={undefined}
              initialTheme={DEFAULT_THEME}
            >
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

describe("Today/Home refresh coalescing", () => {
  it("coalesces TodayQueueHome event bursts and performs one dirty follow-up", async () => {
    const { queueRequests, allQueueUrls } = installQueueFetch();
    const events = makeEventSource();
    const container = await mount(
      <ServerEventsProvider connect={() => events.source}>
        <TodayQueueHome />
      </ServerEventsProvider>,
    );
    await flush();
    assert.equal(queueRequests.length, 1);
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("INITIAL")));
      await Promise.resolve();
    });
    await flush();
    assert.match(container.textContent ?? "", /INITIAL/);

    await act(async () => {
      events.emit("queue-changed", {});
      events.emit("curriculum-changed", {});
      events.emit("epistemic-changed", {});
      events.emit("chats-changed", {});
      events.emit("turn-settled", { chatId: "c1" });
      await Promise.resolve();
    });
    await flush();
    assert.equal(
      allQueueUrls.length,
      2,
      "a synchronous event burst starts one queue read",
    );

    await act(async () => {
      events.emit("queue-changed", {});
      await Promise.resolve();
    });
    await flush();
    assert.equal(
      allQueueUrls.length,
      2,
      "an update during an in-flight read waits for one trailing read",
    );
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("STALE")));
      await Promise.resolve();
    });
    await flush();
    assert.equal(
      allQueueUrls.length,
      3,
      "the dirty in-flight read schedules exactly one follow-up",
    );
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("FRESH")));
      await Promise.resolve();
    });
    await flush();
    assert.match(container.textContent ?? "", /FRESH/);
    assert.doesNotMatch(container.textContent ?? "", /STALE/);
  });

  it("does not let a stale scope response overwrite the latest energy scope", async () => {
    const { queueRequests, allQueueUrls } = installQueueFetch();
    const events = makeEventSource();
    const container = await mount(
      <ServerEventsProvider connect={() => events.source}>
        <TodayQueueHome />
      </ServerEventsProvider>,
    );
    await flush();
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("INITIAL")));
      await Promise.resolve();
    });
    await flush();

    const high = container.querySelector(
      '[data-testid="energy-high"]',
    ) as HTMLButtonElement | null;
    assert.ok(high);
    await act(async () => {
      high!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    assert.equal(queueRequests.length, 1);
    assert.match(queueRequests[0]!.url, /energyLevel=high/);
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("HIGH_SCOPE")));
      await Promise.resolve();
    });
    await flush();
    assert.match(container.textContent ?? "", /HIGH_SCOPE/);

    const low = container.querySelector(
      '[data-testid="energy-low"]',
    ) as HTMLButtonElement | null;
    const normal = container.querySelector(
      '[data-testid="energy-normal"]',
    ) as HTMLButtonElement | null;
    assert.ok(low && normal);
    await act(async () => {
      low!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    assert.equal(queueRequests.length, 1);
    await act(async () => {
      normal!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("LOW_STALE")));
      await Promise.resolve();
    });
    await flush();
    assert.equal(queueRequests.length, 1);
    assert.match(queueRequests[0]!.url, /energyLevel=normal/);
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("NORMAL_FRESH")));
      await Promise.resolve();
    });
    await flush();
    assert.match(container.textContent ?? "", /NORMAL_FRESH/);
    assert.doesNotMatch(container.textContent ?? "", /LOW_STALE/);
    assert.ok(allQueueUrls.length >= 4);
  });

  it("coalesces Home event bursts and follows up when updates arrive in flight", async () => {
    const { queueRequests, allQueueUrls } = installQueueFetch();
    const events = makeEventSource();
    const container = await mount(wrapHome(<Home initialConfigured initialQueue={queueWith("SEED") as never} />, events));
    await flush(5);
    assert.equal(allQueueUrls.length, 0, "seeded Home waits for an event or rollover");
    assert.match(container.textContent ?? "", /SEED/);

    await act(async () => {
      events.emit("queue-changed", {});
      events.emit("curriculum-changed", {});
      events.emit("epistemic-changed", {});
      events.emit("chats-changed", {});
      events.emit("turn-settled", { chatId: "c1" });
      events.open();
      await Promise.resolve();
    });
    await flush();
    assert.equal(
      allQueueUrls.length,
      1,
      "a burst including resync triggers one Home queue read",
    );
    await act(async () => {
      events.emit("queue-changed", {});
      await Promise.resolve();
    });
    await flush();
    assert.equal(allQueueUrls.length, 1);
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("HOME_STALE")));
      await Promise.resolve();
    });
    await flush();
    assert.equal(allQueueUrls.length, 2);
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("HOME_FRESH")));
      await Promise.resolve();
    });
    await flush();
    assert.match(container.textContent ?? "", /HOME_FRESH/);
    assert.doesNotMatch(container.textContent ?? "", /HOME_STALE/);
  });

  it("preserves the selected energy scope across Home refreshes", async () => {
    const { queueRequests, allQueueUrls } = installQueueFetch();
    const events = makeEventSource();
    const container = await mount(
      wrapHome(<Home initialConfigured initialQueue={queueWith("SEED") as never} />, events),
    );
    await flush(5);
    assert.equal(allQueueUrls.length, 0, "seeded Home waits for an event or action");

    const low = container.querySelector(
      '[data-testid="energy-low"]',
    ) as HTMLButtonElement | null;
    assert.ok(low);
    await act(async () => {
      low!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    assert.equal(allQueueUrls.length, 1, "energy change issues exactly one queue request");
    assert.match(allQueueUrls[0]!, /energyLevel=low/);
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("LOW_SCOPE")));
      await Promise.resolve();
    });
    await flush();
    assert.match(container.textContent ?? "", /LOW_SCOPE/);

    await act(async () => {
      events.emit("queue-changed", {});
      await Promise.resolve();
    });
    await flush();
    assert.equal(allQueueUrls.length, 2, "SSE refresh issues one queue request");
    assert.match(
      allQueueUrls[1]!,
      /energyLevel=low/,
      "SSE refresh preserves the selected energy scope",
    );
    await act(async () => {
      queueRequests.shift()!.resolve(Response.json(queueWith("LOW_REFRESH")));
      await Promise.resolve();
    });
    await flush();
    assert.match(container.textContent ?? "", /LOW_REFRESH/);
  });

  it("persists energy changes via POST /api/learning/energy and restores server energy on remount", async () => {
    const energyPosts: Array<{ method?: string; body: unknown }> = [];
    const queueRequests: PendingResponse[] = [];
    const allQueueUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/learning/energy") {
        energyPosts.push({
          method: init?.method,
          body:
            typeof init?.body === "string"
              ? JSON.parse(init.body)
              : init?.body,
        });
        return Response.json({ ok: true, date: "2026-12-27", energyLevel: "low" });
      }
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
      if (url.includes("/api/models")) {
        return Response.json({
          providers: [],
          models: [],
          slots: { strong: null, cheap: null, vision: null },
        });
      }
      if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
      if (url.startsWith("/api/queue")) {
        allQueueUrls.push(url);
        return new Promise<Response>((resolve) => {
          queueRequests.push({ url, resolve });
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const events = makeEventSource();
    const first = await mount(
      wrapHome(<Home initialConfigured initialQueue={queueWith("SEED") as never} />, events),
    );
    await flush(5);
    const low = first.querySelector(
      '[data-testid="energy-low"]',
    ) as HTMLButtonElement | null;
    assert.ok(low);
    await act(async () => {
      low!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    assert.equal(energyPosts.length, 1);
    assert.equal(energyPosts[0]!.method, "POST");
    assert.deepEqual(energyPosts[0]!.body, { energyLevel: "low" });
    await act(async () => {
      queueRequests.shift()!.resolve(
        Response.json({ ...queueWith("LOW_SCOPE"), energyLevel: 0.25 }),
      );
      await Promise.resolve();
    });
    await flush();

    // Simulate route navigation: unmount Home, then remount with server-returned low energy.
    await act(async () => {
      root?.unmount();
    });
    root = null;
    host?.remove();
    host = null;

    const second = await mount(
      wrapHome(
        <Home
          initialConfigured
          initialQueue={{ ...queueWith("REMOUNTED"), energyLevel: 0.25 } as never}
        />,
        events,
      ),
    );
    await flush(5);
    const restoredLow = second.querySelector(
      '[data-testid="energy-low"]',
    ) as HTMLButtonElement | null;
    assert.ok(restoredLow);
    assert.equal(restoredLow!.getAttribute("aria-pressed"), "true");
    assert.equal(allQueueUrls.length, 1, "remount with seeded queue does not refetch");
  });

  it("requests bare /api/queue on uncontrolled TodayQueueHome mount", async () => {
    const { queueRequests, allQueueUrls } = installQueueFetch();
    const events = makeEventSource();
    const container = await mount(
      <ServerEventsProvider connect={() => events.source}>
        <TodayQueueHome />
      </ServerEventsProvider>,
    );
    await flush();
    assert.equal(allQueueUrls.length, 1);
    assert.equal(allQueueUrls[0], "/api/queue");
    await act(async () => {
      queueRequests.shift()!.resolve(
        Response.json({ ...queueWith("SERVER_LOW"), energyLevel: 0.25 }),
      );
      await Promise.resolve();
    });
    await flush();
    const low = container.querySelector(
      '[data-testid="energy-low"]',
    ) as HTMLButtonElement | null;
    assert.ok(low);
    assert.equal(low!.getAttribute("aria-pressed"), "true");
  });

  it("coalesces NextChapters event bursts and performs one trailing read", async () => {
    const requests: Array<{
      method?: string;
      body: unknown;
      resolve: (r: Response) => void;
    }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), "/api/chapter-preparation");
      return new Promise<Response>((resolve) => {
        requests.push({
          method: init?.method,
          body:
            typeof init?.body === "string"
              ? JSON.parse(init.body)
              : init?.body,
          resolve,
        });
      });
    }) as typeof fetch;
    const events = makeEventSource();
    const container = await mount(
      <ServerEventsProvider connect={() => events.source}>
        <NextChapters
          chapters={[
            {
              courseId: "course_1",
              chapterId: "ch_1",
              order: 1,
              title: "Chapter One",
            },
          ]}
          courseName={() => "Course One"}
        />
      </ServerEventsProvider>,
    );
    await flush();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "GET");
    assert.equal(requests[0]!.body, undefined);
    await act(async () => {
      requests.shift()!.resolve(
        Response.json({ ok: true, status: statusPayload() }),
      );
      await Promise.resolve();
    });
    await flush();

    await act(async () => {
      events.emit("curriculum-changed", {});
      events.emit("epistemic-changed", {});
      events.emit("queue-changed", {});
      await Promise.resolve();
    });
    await flush();
    assert.equal(requests.length, 1, "event burst coalesces to one read");
    await act(async () => {
      events.emit("queue-changed", {});
      await Promise.resolve();
    });
    await flush();
    assert.equal(requests.length, 1, "in-flight update waits for trailing read");
    await act(async () => {
      requests.shift()!.resolve(
        Response.json({ ok: true, status: statusPayload() }),
      );
      await Promise.resolve();
    });
    await flush();
    assert.equal(requests.length, 1, "one dirty follow-up read is queued");
    await act(async () => {
      requests.shift()!.resolve(
        Response.json({ ok: true, status: statusPayload() }),
      );
      await Promise.resolve();
    });
    await flush();
    assert.equal(container.querySelector('[data-testid="today-next-chapters"]') !== null, true);
  });
});
