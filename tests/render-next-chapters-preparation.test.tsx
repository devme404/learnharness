/**
 * Today next chapters: preserves manual prepare links, explains automatic
 * preparation cost/status, reads status with GET on mount/SSE/frontier
 * changes without triggering runs from the client, and keeps POST only for
 * explicit retry/opt-out actions.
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
const { createRoot } = await import("react-dom/client");
const { NextChapters } = await import(
  "../components/harness/today/NextChapters.tsx"
);
const { ServerEventsProvider } = await import(
  "../components/server-events.tsx"
);
type NextChapter = import("../components/harness/today/types.ts").NextChapter;

const originalFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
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

function sampleChapter(
  overrides: Partial<NextChapter> = {},
): NextChapter {
  return {
    courseId: "ee201",
    chapterId: "ch_fourier",
    order: 2,
    title: "Fourier Transform",
    ...overrides,
  };
}

function statusPayload(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    running: false,
    lookahead: 2,
    activeChapterId: null,
    costNotice:
      "Automatic preparation calls your configured Strong model at most once per uncovered chapter, up to 2 chapters ahead per active course. It uses only the chapter title and existing outline key points and never marks a chapter done or demonstrates mastery.",
    chapters: [],
    failures: [],
    lastRun: null,
    ...overrides,
  };
}

function mount() {
  host = dom.document.createElement("div") as unknown as HTMLDivElement;
  dom.document.body.appendChild(host);
  root = createRoot(host);
  return host;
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

describe("Today next chapters continuous preparation UI", () => {
  it("preserves manual links and explains the model cost, status and opt-out", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ ok: true, status: statusPayload() }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;
    const container = mount();
    await act(async () => {
      root!.render(
        <NextChapters
          chapters={[sampleChapter()]}
          courseName={() => "Signals & Systems"}
          telemetry
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const section = container.querySelector(
      '[data-testid="today-next-chapters"]',
    );
    assert.ok(section);
    assert.ok(section.textContent?.includes("Next chapters (1)"));
    assert.ok(!section.textContent?.includes("Fourier Transform"));

    const disclosure = section.querySelector<HTMLButtonElement>(
      '[data-testid="today-next-chapters-toggle"]',
    );
    assert.ok(disclosure);
    assert.equal(disclosure.getAttribute("aria-expanded"), "false");
    await act(async () => {
      disclosure.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
    });
    assert.equal(disclosure.getAttribute("aria-expanded"), "true");

    assert.ok(section.textContent?.includes("Fourier Transform"));
    assert.ok(section.textContent?.includes("Signals & Systems"));
    assert.match(
      section.textContent ?? "",
      /Materialize.*before they can be scheduled/i,
    );
    assert.match(section.textContent ?? "", /Strong model/);
    assert.match(section.textContent ?? "", /at most once per uncovered chapter/i);
    assert.match(section.textContent ?? "", /never marks a chapter done/i);
    const link = section.querySelector<HTMLAnchorElement>(
      '[data-testid="today-next-chapter-link-ch_fourier"]',
    );
    assert.equal(link?.textContent?.trim(), "Prepare concepts");
    assert.equal(
      link?.getAttribute("href"),
      "/courses?course=ee201&chapter=ch_fourier",
    );
    const toggle = section.querySelector(
      '[data-testid="chapter-preparation-toggle"]',
    );
    assert.ok(toggle);
    assert.match(toggle?.textContent ?? "", /Automatic prep: On/);
  });

  it("triggers read-only GET /api/chapter-preparation on mount even when chapters are empty and again after frontier changes", async () => {
    const requests: Array<{ url: string; method?: string; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method,
        body:
          typeof init?.body === "string"
            ? JSON.parse(init.body)
            : init?.body,
      });
      return new Response(
        JSON.stringify({ ok: true, status: statusPayload() }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const container = mount();
    await act(async () => {
      root!.render(
        <NextChapters chapters={[]} courseName={() => "Signals"} />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, "/api/chapter-preparation");
    assert.equal(requests[0]!.method, "GET");
    assert.equal(requests[0]!.body, undefined);
    assert.equal(container.innerHTML, "");

    await act(async () => {
      root!.render(
        <NextChapters
          chapters={[sampleChapter()]}
          courseName={() => "Signals"}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.method, "GET");
    assert.equal(requests[1]!.body, undefined);
    assert.ok(
      requests.every(
        (request) =>
          request.method === "GET" &&
          !(
            typeof request.body === "object" &&
            request.body !== null &&
            (request.body as { action?: string }).action === "run"
          ),
      ),
      "automatic refreshes never POST action run",
    );
    assert.match(container.innerHTML, /Next chapters \(1\)/);
    assert.doesNotMatch(container.innerHTML, /Fourier Transform/);
    const disclosure = container.querySelector(
      '[data-testid="today-next-chapters-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(disclosure);
    await act(async () => {
      disclosure!.dispatchEvent(
        new dom.window.Event("click", { bubbles: true }),
      );
    });
    assert.match(container.innerHTML, /Fourier Transform/);
    assert.match(container.innerHTML, /Prepare concepts/);
  });

  it("refreshes with a read-only GET coalesced after SSE updates and never POSTs action run", async () => {
    const requests: Array<{ url: string; method?: string; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method,
        body:
          typeof init?.body === "string"
            ? JSON.parse(init.body)
            : init?.body,
      });
      return new Response(
        JSON.stringify({ ok: true, status: statusPayload() }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const events = makeEventSource();
    const container = mount();
    await act(async () => {
      root!.render(
        <ServerEventsProvider connect={() => events.source}>
          <NextChapters
            chapters={[sampleChapter()]}
            courseName={() => "Signals"}
          />
        </ServerEventsProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "GET");
    assert.equal(requests[0]!.body, undefined);

    await act(async () => {
      events.emit("curriculum-changed", {});
      events.emit("epistemic-changed", {});
      events.emit("queue-changed", {});
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 2, "SSE burst coalesces into one GET read");
    assert.equal(requests[1]!.method, "GET");
    assert.equal(requests[1]!.body, undefined);

    await act(async () => {
      events.emit("curriculum-changed", {});
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 3);
    assert.ok(
      requests.every(
        (request) =>
          request.url === "/api/chapter-preparation" &&
          request.method === "GET" &&
          request.body === undefined,
      ),
      "SSE refreshes are read-only GETs",
    );
    assert.ok(
      !requests.some(
        (request) =>
          request.method === "POST" &&
          typeof request.body === "object" &&
          request.body !== null &&
          (request.body as { action?: string }).action === "run",
      ),
      "client never POSTs action run",
    );
    assert.ok(container.querySelector('[data-testid="today-next-chapters"]'));
  });

  it("shows persisted opt-out and manual retry controls from the server status", async () => {
    const requests: Array<{ body: unknown }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      requests.push({ body });
      if (
        typeof body === "object" &&
        body !== null &&
        (body as { action?: string }).action === "retry"
      ) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: statusPayload({
              failures: [],
              chapters: [
                {
                  courseId: "ee201",
                  courseTitle: "Signals",
                  chapterId: "ch_fourier",
                  order: 2,
                  title: "Fourier Transform",
                  status: "preparing",
                },
              ],
            }),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          status: statusPayload({
            enabled: false,
            running: false,
            chapters: [
              {
                courseId: "ee201",
                courseTitle: "Signals",
                chapterId: "ch_fourier",
                order: 2,
                title: "Fourier Transform",
                status: "backoff",
                reason: "model temporarily unavailable",
                attempts: 1,
                nextRetryAt: Date.now() + 60_000,
              },
            ],
            failures: [
              {
                chapterId: "ch_fourier",
                courseId: "ee201",
                order: 2,
                title: "Fourier Transform",
                attempts: 1,
                failedAt: new Date().toISOString(),
                nextRetryAt: Date.now() + 60_000,
                code: "preparation_failed",
                message: "model temporarily unavailable",
              },
            ],
          }),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const container = mount();
    await act(async () => {
      root!.render(
        <NextChapters
          chapters={[sampleChapter()]}
          courseName={() => "Signals"}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 1);
    assert.match(container.innerHTML, /Automatic prep: Off/);
    assert.match(container.innerHTML, /Retry later/);
    assert.match(container.innerHTML, /Retry preparation/);

    const retry = container.querySelector(
      '[data-testid="chapter-preparation-retry"]',
    ) as HTMLButtonElement | null;
    assert.ok(retry);
    await act(async () => {
      retry!.dispatchEvent(
        new dom.window.Event("click", { bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1]!.body, { action: "retry" });
  });

  it("auto-expands on preparation errors so the failure notice and retry are immediately visible", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Provider unavailable" }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const container = mount();
    await act(async () => {
      root!.render(
        <NextChapters
          chapters={[sampleChapter()]}
          courseName={() => "Signals"}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="today-next-chapters-toggle"]',
    );
    assert.equal(toggle?.getAttribute("aria-expanded"), "true");
    assert.ok(container.querySelector('[data-testid="chapter-preparation-error"]'));
    assert.ok(container.querySelector('[data-testid="chapter-preparation-retry"]'));
  });

  it("keeps a compact persisted control when status only has ready chapters and no outline frontier", async () => {
    const requests: Array<{ body: unknown }> = [];
    const readyChapters = [
      {
        courseId: "ee201",
        courseTitle: "Signals",
        chapterId: "ch_a",
        order: 1,
        title: "First",
        status: "ready",
      },
      {
        courseId: "ee201",
        courseTitle: "Signals",
        chapterId: "ch_b",
        order: 2,
        title: "Second",
        status: "ready",
      },
    ];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      requests.push({ body });
      const enabled =
        typeof body === "object" &&
        body !== null &&
        (body as { action?: string }).action === "set_enabled"
          ? Boolean((body as { enabled?: boolean }).enabled)
          : true;
      return new Response(
        JSON.stringify({
          ok: true,
          status: statusPayload({ enabled, chapters: readyChapters }),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    assert.equal(
      renderToStaticMarkup(
        <NextChapters chapters={[]} courseName={() => "Signals"} />,
      ),
      "",
      "empty SSR without status stays empty",
    );

    const container = mount();
    await act(async () => {
      root!.render(
        <NextChapters chapters={[]} courseName={() => "Signals"} />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(
      container.querySelector('[data-testid="today-next-chapters"]'),
      "compact section remains visible when status has ready chapters",
    );
    assert.match(container.innerHTML, /Automatic prep on/);
    assert.doesNotMatch(container.innerHTML, /Materialize their concepts/);
    assert.doesNotMatch(container.innerHTML, /Automatic prep: On/);

    const disclosure = container.querySelector(
      '[data-testid="today-next-chapters-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(disclosure);
    await act(async () => {
      disclosure!.dispatchEvent(
        new dom.window.Event("click", { bubbles: true }),
      );
    });
    assert.match(container.innerHTML, /Automatic prep: On/);

    const toggle = container.querySelector(
      '[data-testid="chapter-preparation-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(toggle);
    await act(async () => {
      toggle!.dispatchEvent(
        new dom.window.Event("click", { bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(requests[1]!.body, {
      action: "set_enabled",
      enabled: false,
    });
    assert.match(container.innerHTML, /Automatic prep: Off/);
  });

  it("allows opt-out during an in-flight read, ignores stale read status, and respects switching back on", async () => {
    const pending: Array<{
      method?: string;
      body: unknown;
      resolve: (response: Response) => void;
    }> = [];
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        pending.push({
          method: init?.method,
          body:
            typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
          resolve,
        });
      })) as typeof fetch;

    const container = mount();
    await act(async () => {
      root!.render(
        <NextChapters
          chapters={[sampleChapter()]}
          courseName={() => "Signals"}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.method, "GET");
    assert.equal(pending[0]!.body, undefined);

    const disclosure = container.querySelector(
      '[data-testid="today-next-chapters-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(disclosure);
    await act(async () => {
      disclosure!.dispatchEvent(
        new dom.window.Event("click", { bubbles: true }),
      );
    });

    const clickToggle = async () => {
      const toggle = container.querySelector(
        '[data-testid="chapter-preparation-toggle"]',
      ) as HTMLButtonElement;
      assert.ok(toggle);
      await act(async () => {
        toggle.dispatchEvent(
          new dom.window.Event("click", { bubbles: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    await clickToggle();
    assert.equal(pending.length, 2);
    assert.equal(pending[1]!.method, "POST");
    assert.deepEqual(pending[1]!.body, {
      action: "set_enabled",
      enabled: false,
    });

    await act(async () => {
      pending[1]!.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            status: statusPayload({
              enabled: false,
              running: true,
              chapters: [],
            }),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(container.innerHTML, /Automatic prep: Off/);

    await act(async () => {
      pending[0]!.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            status: statusPayload({
              enabled: true,
              running: false,
              chapters: [
                {
                  courseId: "ee201",
                  courseTitle: "Signals",
                  chapterId: "ch_fourier",
                  order: 2,
                  title: "Fourier Transform",
                  status: "ready",
                },
              ],
            }),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(container.innerHTML, /Automatic prep: Off/);
    assert.doesNotMatch(container.innerHTML, /Automatic prep: On/);

    await clickToggle();
    assert.equal(pending.length, 3);
    assert.equal(pending[2]!.method, "POST");
    assert.deepEqual(pending[2]!.body, {
      action: "set_enabled",
      enabled: true,
    });
    await act(async () => {
      pending[2]!.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            status: statusPayload({
              enabled: true,
              running: false,
              chapters: [],
            }),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(container.innerHTML, /Automatic prep: On/);
  });
});
