/**
 * Materials interaction (F1): explicit selection → preview → teaching/extraction.
 * No absolute path leaves the browser; the server re-reads by opaque id.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", {
  configurable: true,
  value: null,
});
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
const storage = new Map<string, string>();
Object.assign(globalThis, {
  window: dom.window,
  self: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.Event,
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  IS_REACT_ACT_ENVIRONMENT: true,
});
installModalDom(dom);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-materials-ui-"));
process.env.LH_DATA_DIR = path.join(TMP, "data");
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");

const { createRoot } = await import("react-dom/client");
const { AppRouterContext } =
  await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { CourseMaterials } =
  await import("../components/workspace/course-materials.tsx");
const { stores } = await import("../src/server/stores.ts");
const { default: ReactDOM } = await import("react-dom");
void ReactDOM;

let root: import("react-dom/client").Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  host?.remove();
  host = null;
});
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function seed() {
  const directory = path.join(TMP, "course-files");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "notes.md"), "Alpha beta gamma delta");
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "term_ui",
        name: "UI",
        startDate: "2030-01-01",
        endDate: "2030-06-01",
        active: true,
      },
    ],
    courses: [
      {
        courseId: "course_ui",
        termId: "term_ui",
        title: "Materials UI",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        currentChapterId: "ch_ui",
        materialDirectory: directory,
      },
    ],
    chapters: [
      {
        chapterId: "ch_ui",
        courseId: "course_ui",
        order: 1,
        title: "Chapter One",
        materializationStatus: "skeleton",
        nodeIds: [],
      },
    ],
    milestones: [],
    constraints: [],
  });
  return directory;
}

function stubRouter(pushed: string[]) {
  return {
    push: (href: string) => pushed.push(href),
    replace: () => {},
    back: () => {},
    forward: () => {},
    refresh: () => {},
    prefetch: () => {},
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  assert.ok(element, `expected ${selector}`);
  await act(async () => {
    element.dispatchEvent(
      new dom.window.Event("click", { bubbles: true, cancelable: true }),
    );
  });
  await flush();
}

describe("materials UI", () => {
  it("reads one selected local file and sends only the selected passage", async () => {
    const directory = seed();
    const course = stores.curriculumStore.readCourses().courses[0]!;
    const pushed: string[] = [];
    const requests: Array<{ url: string; body?: unknown }> = [];
    const revision = "r".repeat(64);
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      if (url.startsWith("/api/materials/course_ui/read")) {
        return Response.json({
          kind: "local_file",
          sourceId: "local_file:notes.md",
          title: "notes.md",
          sourceLabel: `本地目录 · notes.md`,
          revision,
          text: "Alpha beta gamma delta",
        });
      }
      if (url.startsWith("/api/materials/course_ui")) {
        return Response.json({
          course: {
            id: "course_ui",
            title: "Materials UI",
            materialDirectory: directory,
            currentChapterId: "ch_ui",
            chapters: [{ id: "ch_ui", title: "Chapter One" }],
          },
          personalSystem: {
            status: "unbound",
            items: [],
            mineru: [],
            truncated: false,
          },
          insights: {
            status: "unbound",
            items: [],
            nextOffset: null,
            errors: [],
          },
          local: {
            status: "ready",
            items: [
              {
                id: "local_file:notes.md",
                kind: "local_file",
                title: "notes.md",
                relativePath: "notes.md",
                verified: false,
              },
            ],
            nextOffset: null,
            truncated: false,
          },
        });
      }
      if (url.startsWith("/api/chats") && method === "POST") {
        return Response.json({ id: "chat_material" });
      }
      if (url.startsWith("/api/maintenance") && method === "POST") {
        return Response.json({
          ok: true,
          kind: "chapter_materialize",
          result: { addedNodeIds: ["n1"], linkedNodeIds: [] },
        });
      }
      return Response.json({});
    }) as typeof fetch;

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <AppRouterContext.Provider value={stubRouter(pushed) as never}>
          <CourseMaterials course={course} onSave={async () => true} />
        </AppRouterContext.Provider>,
      );
    });
    await flush();
    assert.match(document.body.textContent ?? "", /notes\.md/);
    assert.ok(document.body.textContent?.includes("Course files"));
    assert.ok(document.body.textContent?.includes("Local materials directory"));
    await click('[data-testid="material-row-local_file:notes.md"]');
    const textarea = document.querySelector<HTMLTextAreaElement>(
      '[data-testid="material-preview-text"]',
    );
    assert.ok(textarea);
    textarea.selectionStart = 0;
    textarea.selectionEnd = 10;
    const propsKey = Object.keys(textarea).find((key) =>
      key.startsWith("__reactProps$"),
    );
    assert.ok(propsKey, "React props are attached to the preview textarea");
    const props = (
      textarea as unknown as Record<
        string,
        { onMouseUp: (event: { currentTarget: HTMLTextAreaElement }) => void }
      >
    )[propsKey];
    await act(async () => {
      props!.onMouseUp({ currentTarget: textarea });
    });
    await flush();
    assert.match(document.body.textContent ?? "", /Selected 10 characters/);

    await click('[data-testid="material-teach"]');
    const chat = requests.find(
      (item) => item.url.startsWith("/api/chats") && item.body,
    );
    assert.ok(chat);
    const context = (
      chat.body as {
        learningContext: {
          courseId: string;
          chapterId: string;
          material: { text: string; revision: string; sourceId: string };
        };
      }
    ).learningContext;
    assert.equal(context.courseId, "course_ui");
    assert.equal(context.chapterId, "ch_ui");
    assert.equal(context.material.text, "Alpha beta");
    assert.equal(context.material.revision, revision);
    assert.equal(context.material.sourceId, "local_file:notes.md");
    assert.deepEqual(pushed, ["/chat/chat_material"]);

    await click('[data-testid="material-extract"]');
    const extraction = requests.find(
      (item) => item.url.startsWith("/api/maintenance") && item.body,
    );
    assert.ok(extraction);
    const payload = extraction.body as {
      chapterId: string;
      material: { courseId: string; text: string; start: number; end: number };
    };
    assert.equal(payload.chapterId, "ch_ui");
    assert.equal(payload.material.courseId, "course_ui");
    assert.equal(payload.material.text, "Alpha beta");
    assert.equal(payload.material.start, 0);
    assert.equal(payload.material.end, 10);
  });
});
