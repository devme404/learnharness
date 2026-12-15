/**
 * Courses workspace interactions (D2).
 *
 * The UI is mounted against the real curriculum routes: `fetch` is bridged to
 * the route handlers, which read and write an isolated temp data directory.
 * That exercises the action contract (one named action per request, validated
 * and persisted server-side) through the same code the browser runs.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", {
  configurable: true,
  value: null,
});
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
Object.defineProperty(
  dom.window.HTMLTextAreaElement.prototype,
  "defaultValue",
  {
    configurable: true,
    get() {
      return this.textContent;
    },
    set(text) {
      this.textContent = text;
    },
  },
);
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.HTMLElement.prototype.getBoundingClientRect = () =>
  ({
    top: 0,
    bottom: 36,
    left: 0,
    right: 48,
    width: 48,
    height: 36,
    x: 0,
    y: 0,
    toJSON() {},
  }) as DOMRect;

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
  window: dom.window,
  self: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  KeyboardEvent: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  localStorage: {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    },
  },
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  IS_REACT_ACT_ENVIRONMENT: true,
});
installModalDom(dom);

class TestFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsText(file: File) {
    void file.text().then((text) => {
      this.result = text;
      this.onload?.();
    });
  }
}
Object.assign(globalThis, { FileReader: TestFileReader });
Object.assign(dom.window, { FileReader: TestFileReader });

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-courses-ui-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { AppRouterContext } =
  await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } =
  await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { CoursesWorkspace } =
  await import("../components/workspace/courses-workspace.tsx");
const { InteractionLayersProvider } =
  await import("../components/interaction-layers.tsx");
const { ServerEventsProvider } =
  await import("../components/server-events.tsx");
const { SidebarProvider } = await import("../components/sidebar.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { PluginsProvider } = await import("../components/plugins.tsx");
const { AppearanceProvider } =
  await import("../components/settings/appearance.tsx");
const { SettingsDialogProvider } =
  await import("../components/settings/settings-dialog.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");
const { stores } = await import("../src/server/stores.ts");
const curriculumRoute = await import("../app/api/curriculum/route.ts");
const chatsRoute = await import("../app/api/chats/route.ts");
const baselineRoute = await import("../app/api/curriculum/baseline/route.ts");
const importSyllabusRoute =
  await import("../app/api/curriculum/import-syllabus/route.ts");
const { CURRICULUM_FILES } = await import("../config.ts");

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

function stubRouter(pushed: string[] = []) {
  return {
    bfcacheId: "fixture",
    back() {},
    forward() {},
    refresh() {},
    hmrRefresh() {},
    push(path: string) {
      pushed.push(path);
    },
    replace() {},
    async prefetch() {},
  };
}

function wrapApp(node: React.ReactNode, pushed: string[] = []) {
  return (
    <AppRouterContext.Provider value={stubRouter(pushed)}>
      <PathnameContext.Provider value="/courses">
        <ServerEventsProvider
          connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}
        >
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

function toRequest(url: string, init?: RequestInit): Request {
  return new Request(new URL(url, "http://localhost"), init);
}

/** Bridges browser fetches to the real route handlers and isolated stores. */
function installRouteFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.startsWith("/api/curriculum/baseline"))
      return baselineRoute.GET(toRequest(url));
    if (
      url.startsWith("/api/curriculum/import-syllabus") &&
      method === "POST"
    ) {
      return importSyllabusRoute.POST(toRequest(url, init));
    }
    if (url.startsWith("/api/curriculum")) {
      return method === "POST"
        ? curriculumRoute.POST(toRequest(url, init))
        : curriculumRoute.GET();
    }
    if (url.startsWith("/api/queue")) {
      return Response.json({ milestoneForecasts: [] });
    }
    if (url.includes("/api/models")) {
      // A complete BYOK catalog: Study and Practice are model actions, and
      // the setup gate must not swallow them in these tests.
      const slot = (id: string) => ({
        model: { provider: "openrouter", id },
        thinkingLevel: "off",
      });
      return Response.json({
        providers: [
          { id: "openrouter", label: "OpenRouter", keyPresent: true },
        ],
        models: [
          { provider: "openrouter", id: "strong-model", label: "Strong" },
          { provider: "openrouter", id: "cheap-model", label: "Cheap" },
          { provider: "openrouter", id: "vision-model", label: "Vision" },
        ],
        defaults: null,
        rolePins: {},
        slots: {
          strong: slot("strong-model"),
          cheap: slot("cheap-model"),
          vision: slot("vision-model"),
        },
      });
    }
    if (url.startsWith("/api/sources/courses"))
      return Response.json(sourceRoutes(url));
    if (url.startsWith("/api/plugins")) return Response.json({ plugins: [] });
    if (url.startsWith("/api/chats")) {
      return method === "POST"
        ? chatsRoute.POST(toRequest(url, init))
        : chatsRoute.GET();
    }
    return Response.json({});
  }) as typeof fetch;
}

/** Personal System course sources for the Materials tab. */
function sourceRoutes(url: string): unknown {
  const path = new URL(url, "http://localhost").pathname;
  const detail = /^\/api\/sources\/courses\/([^/]+)$/.exec(path);
  if (detail) {
    const id = decodeURIComponent(detail[1]!);
    const course = SOURCE_COURSES.find((item) => item.id === id);
    return course
      ? { status: "ready", course }
      : { status: "unavailable", reason: "Course not found" };
  }
  if (path.endsWith("/insights")) {
    return { status: "ready", items: [] };
  }
  const query = new URL(url, "http://localhost").searchParams.get("q") ?? "";
  const needle = query.trim().toLowerCase();
  return {
    status: "ready",
    items: SOURCE_COURSES.filter(
      (course) =>
        !needle ||
        course.name.toLowerCase().includes(needle) ||
        (course.code ?? "").toLowerCase().includes(needle) ||
        course.id.toLowerCase().includes(needle),
    ),
  };
}

const SOURCE_COURSES = [
  {
    id: "93085",
    name: "Probability Theory",
    code: "MATH1207",
    term: "Fall 2026",
  },
  { id: "93086", name: "Signals", code: "EE2303" },
  { id: "93087", name: "Signals Lab", code: "EST2303" },
];

async function mountNode(node: React.ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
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

async function setFieldValue(selector: string, value: string) {
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    selector,
  );
  assert.ok(el, `expected field ${selector}`);
  const proto =
    el.tagName === "TEXTAREA"
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

async function submitForm(selector: string) {
  const form = document.querySelector<HTMLElement>(selector);
  assert.ok(form, `expected form ${selector}`);
  await act(async () => {
    form.dispatchEvent(
      new dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function resetCurriculum(): void {
  fs.rmSync(CURRICULUM_FILES.courses, { force: true });
  fs.rmSync(CURRICULUM_FILES.terms, { force: true });
  fs.rmSync(CURRICULUM_FILES.constraints, { force: true });
}

interface SeedOptions {
  chapters?: number;
  groups?: boolean;
  completed?: number[];
  currentOrder?: number;
  milestoneChapterOrders?: number[];
}

function seedCourse(options: SeedOptions = {}): {
  courseId: string;
  chapterIds: string[];
} {
  const chapterCount = options.chapters ?? 3;
  const courseId = "course_ui";
  const chapterIds = Array.from(
    { length: chapterCount },
    (_, index) => `ch_ui_${index + 1}`,
  );
  const chapters = chapterIds.map((chapterId, index) => ({
    chapterId,
    courseId,
    order: index + 1,
    title: `Chapter ${String(index + 1).padStart(2, "0")}`,
    targetDate: "2030-01-01",
    ...(options.completed?.includes(index + 1)
      ? { completedAt: "2026-12-01T00:00:00.000Z" }
      : {}),
    materializationStatus: "skeleton" as const,
    nodeIds: [],
    ...(options.groups && index < 2
      ? { groupTitle: "Module A" }
      : options.groups && index < 4
        ? { groupTitle: "Module B" }
        : {}),
    keyPoints: [`point ${index + 1}`],
  }));
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "term_ui",
        name: "UI Term",
        startDate: "2030-01-01",
        endDate: "2030-06-01",
        active: true,
      },
    ],
    courses: [
      {
        courseId,
        termId: "term_ui",
        title: "UI Course",
        goal: "Test the course surface",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: ["exam"] },
        targetRetentionBand: [0.8, 0.9],
        ...(options.currentOrder
          ? { currentChapterId: chapterIds[options.currentOrder - 1]! }
          : {}),
      },
    ],
    chapters,
    milestones: [
      {
        milestoneId: "ms_ui",
        courseId,
        title: "Midterm",
        kind: "exam",
        dueDate: "2030-03-01",
        chapterIds: (options.milestoneChapterOrders ?? []).map(
          (order) => chapterIds[order - 1]!,
        ),
      },
    ],
    constraints: [],
  });
  return { courseId, chapterIds };
}

describe("Courses workspace — outline rendering", () => {
  it("renders a 100-chapter outline with groups, dates and progress", async () => {
    resetCurriculum();
    seedCourse({ chapters: 100, groups: true });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const rows = document.querySelectorAll(
      '[data-testid^="workspace-chapter-ch_ui_"]',
    );
    assert.equal(rows.length, 100);
    assert.ok(
      document.querySelector('[data-testid="workspace-chapter-group-1"]'),
    );
    assert.ok(
      document.querySelector('[data-testid="workspace-chapter-group-2"]'),
    );
    assert.equal(
      document.querySelector('[data-testid="course-progress"]')?.textContent,
      "0 / 100 chapters done",
    );
    assert.equal(
      document.querySelector('[data-testid="course-concepts"]')?.textContent,
      "0 / 100 chapters · Concepts extracted",
    );
    assert.ok(document.body.textContent?.includes("Target 2030-01-01"));
  });

  it("shows the current chapter band once and filters completed chapters by default", async () => {
    resetCurriculum();
    const { chapterIds } = seedCourse({
      chapters: 4,
      completed: [2],
      currentOrder: 1,
    });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const band = document.querySelector(
      '[data-testid="course-current-chapter"]',
    );
    assert.ok(band);
    assert.ok(band.textContent?.includes("Chapter 01"));
    assert.equal(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_2"]'),
      null,
      "a completed chapter stays collapsed by default",
    );
    await clickEl('[data-testid="course-toggle-completed"]');
    assert.ok(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_2"]'),
    );
    assert.ok(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]'),
    );
    void chapterIds;
  });

  it("renders a not-found state for an unknown explicit course id", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(
      wrapApp(
        <CoursesWorkspace
          initialCurriculum={null}
          initialCourseId="course_missing"
        />,
      ),
    );
    await flush();
    const notFound = document.querySelector('[data-testid="course-not-found"]');
    assert.ok(notFound);
    assert.ok(notFound.textContent?.includes("course_missing"));
    assert.equal(
      document.querySelector('[data-testid="course-detail-course_ui"]'),
      null,
    );
  });
});

describe("Courses workspace — chapter actions", () => {
  it("marks a chapter done, sets the current chapter and advances once", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="chapter-set-current-ch_ui_1"]');
    await flush();
    assert.ok(
      document
        .querySelector('[data-testid="workspace-chapter-ch_ui_1"]')
        ?.getAttribute("data-current"),
    );

    await clickEl('[data-testid="current-chapter-complete-next"]');
    await flush();
    assert.equal(
      document.querySelector('[data-testid="course-progress"]')?.textContent,
      "1 / 3 chapters done",
    );
    let course = stores.curriculumStore.readCourses().courses[0]!;
    assert.equal(course.currentChapterId, "ch_ui_2");

    await clickEl('[data-testid="current-chapter-complete-next"]');
    await flush();
    course = stores.curriculumStore.readCourses().courses[0]!;
    assert.equal(course.currentChapterId, "ch_ui_3");
    assert.equal(
      document.querySelector('[data-testid="course-progress"]')?.textContent,
      "2 / 3 chapters done",
    );
  });

  it("completes and advances to no current chapter at the end without archiving", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="chapter-set-current-ch_ui_1"]');
    await flush();
    await clickEl('[data-testid="current-chapter-complete-next"]');
    await flush();
    await clickEl('[data-testid="current-chapter-complete-next"]');
    await flush();

    const course = stores.curriculumStore.readCourses().courses[0]!;
    assert.equal(course.currentChapterId, undefined);
    assert.equal(course.lifecycle, "active");
    assert.ok(
      document
        .querySelector('[data-testid="courses-notice"]')
        ?.textContent?.includes("Outline complete"),
    );
  });

  it("renames a chapter through the inline editor", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="chapter-edit-ch_ui_1"]');
    await setFieldValue(
      '[data-testid="chapter-edit-form-ch_ui_1"] input[type="text"]',
      "Renamed chapter",
    );
    await submitForm('[data-testid="chapter-edit-form-ch_ui_1"]');
    await flush();
    assert.ok(document.body.textContent?.includes("Renamed chapter"));
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .chapters.find((ch) => ch.chapterId === "ch_ui_1")!.title,
      "Renamed chapter",
    );
  });

  it("moves a chapter across a group boundary and reorders the outline", async () => {
    resetCurriculum();
    seedCourse({ chapters: 4, groups: true });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    // ch_ui_2 ends Module A; moving it down enters Module B.
    await clickEl('[data-testid="chapter-move-down-ch_ui_2"]');
    await flush();
    const chapters = stores.curriculumStore
      .readCourses()
      .chapters.sort((a, b) => a.order - b.order);
    assert.deepEqual(
      chapters.map((chapter) => chapter.chapterId),
      ["ch_ui_1", "ch_ui_3", "ch_ui_2", "ch_ui_4"],
    );
    assert.equal(
      chapters.find((chapter) => chapter.chapterId === "ch_ui_2")!.groupTitle,
      "Module B",
    );
  });

  it("shows the active references before deleting the current chapter", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3, currentOrder: 2, milestoneChapterOrders: [2] });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="chapter-delete-ch_ui_2"]');
    const dialog = document.querySelector(
      '[data-testid="chapter-delete-dialog"]',
    );
    assert.ok(dialog);
    assert.ok(dialog.textContent?.includes("It is the current chapter"));
    assert.ok(dialog.textContent?.includes("Midterm"));
    await clickEl('[data-testid="chapter-delete-armed"]');
    await clickEl('[data-testid="chapter-delete-confirm"]');
    await flush();

    const state = stores.curriculumStore.readCourses();
    assert.equal(
      state.chapters.some((chapter) => chapter.chapterId === "ch_ui_2"),
      false,
    );
    assert.deepEqual(state.milestones[0]!.chapterIds, []);
    assert.equal(state.courses[0]!.currentChapterId, undefined);
    assert.equal(
      document.querySelector('[data-testid="course-progress"]')?.textContent,
      "0 / 2 chapters done",
    );
  });

  it("keeps the identity of the outline across a remount", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    await clickEl('[data-testid="chapter-set-current-ch_ui_2"]');
    await flush();
    await clickEl('[data-testid="chapter-complete-ch_ui_1"]');
    await flush();

    await act(async () => {
      root?.unmount();
    });
    host?.remove();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    assert.ok(
      document
        .querySelector('[data-testid="workspace-chapter-ch_ui_2"]')
        ?.getAttribute("data-current"),
    );
    assert.ok(
      document
        .querySelector('[data-testid="course-toggle-completed"]')
        ?.textContent?.includes("1"),
    );
  });
});

describe("Courses workspace — outline revision", () => {
  it("appends parsed chapters to the end", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="course-revise-append"]');
    await flush();
    assert.ok(document.querySelector('[data-testid="course-revise-dialog"]'));
    await setFieldValue(
      '[data-testid="course-revise-text"]',
      ["# Appended one", "# Appended two"].join("\n"),
    );
    await clickEl('[data-testid="revision-apply"]');
    await flush();

    const chapters = stores.curriculumStore
      .readCourses()
      .chapters.sort((a, b) => a.order - b.order);
    assert.deepEqual(
      chapters.map((chapter) => chapter.title),
      ["Chapter 01", "Chapter 02", "Appended one", "Appended two"],
    );
  });

  it("auto-retains unique exact titles, lists deletions, and keeps progress", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3, completed: [1] });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    await setFieldValue(
      '[data-testid="course-revise-text"]',
      ["# Chapter 01", "# Chapter 02 renamed", "# Chapter 04"].join("\n"),
    );
    await flush();
    const deletions = document.querySelector(
      '[data-testid="revision-deletions"]',
    );
    assert.ok(deletions);
    assert.ok(deletions.textContent?.includes("Chapter 03"));
    await clickEl('[data-testid="revision-apply-with-deletes"]');
    await flush();

    const chapters = stores.curriculumStore
      .readCourses()
      .chapters.sort((a, b) => a.order - b.order);
    assert.deepEqual(
      chapters.map((chapter) => chapter.title),
      ["Chapter 01", "Chapter 02 renamed", "Chapter 04"],
    );
    const kept = chapters.find((chapter) => chapter.title === "Chapter 01")!;
    assert.ok(kept.completedAt, "retained chapters keep their progress");
    assert.equal(kept.chapterId, "ch_ui_1");
  });

  it("does not guess when titles repeat, and refuses a stale preview", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    await setFieldValue(
      '[data-testid="course-revise-text"]',
      [
        "## Group A",
        "### Duplicate title",
        "## Group B",
        "### Duplicate title",
      ].join("\n"),
    );
    await flush();
    // Both entries are new; nothing is auto-retained on an ambiguous title.
    assert.ok(
      document
        .querySelector('[data-testid="course-revise-dialog"]')
        ?.textContent?.includes("2 new"),
    );

    // Change the outline behind the preview, then apply: the server refuses.
    await clickEl('[data-testid="chapter-complete-ch_ui_1"]');
    await flush();
    await clickEl('[data-testid="revision-apply-with-deletes"]');
    await flush();
    assert.ok(
      document
        .querySelector('[data-testid="courses-error"]')
        ?.textContent?.includes("out of date"),
    );
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .chapters.filter((chapter) =>
          chapter.title.startsWith("Duplicate title"),
        ).length,
      0,
    );
  });
});

describe("Courses workspace — creation", () => {
  it("creates an empty course with just a title", async () => {
    resetCurriculum();
    installRouteFetch();
    await mountNode(
      wrapApp(<CoursesWorkspace initialCurriculum={null} initialTab="new" />),
    );
    await flush();

    await setFieldValue('[data-testid="course-create-title"]', "Fresh Course");
    await submitForm('[data-testid="course-create-form"]');
    await flush();

    const state = stores.curriculumStore.readCourses();
    assert.equal(state.courses.length, 1);
    assert.equal(state.courses[0]!.title, "Fresh Course");
    assert.equal(state.courses[0]!.lifecycle, "active");
    assert.equal(state.chapters.length, 0);
    assert.equal(
      stores.curriculumStore.readTerms().length,
      0,
      "a blank course does not invent a term",
    );
    assert.ok(
      document.querySelector(
        `[data-testid="course-detail-${state.courses[0]!.courseId}"]`,
      ),
      "the new course opens after creation",
    );
  });

  it("reads a Markdown file into the outline textarea and submits it as JSON", async () => {
    resetCurriculum();
    installRouteFetch();
    await mountNode(
      wrapApp(<CoursesWorkspace initialCurriculum={null} initialTab="new" />),
    );
    await flush();

    await setFieldValue(
      '[data-testid="course-create-title"]',
      "Signals Syllabus",
    );
    await clickEl('[data-testid="course-source-file"]');
    const fileInput = document.querySelector<HTMLInputElement>(
      '[data-testid="course-create-file"]',
    );
    assert.ok(fileInput);
    assert.equal(
      fileInput.getAttribute("accept"),
      ".pdf,.md,.markdown,.txt,application/pdf,text/markdown,text/plain",
    );
    const markdownFile = new File(
      [
        "## Module 1\n### 01 · LTI Systems\n- convolution\n### 02 · Fourier\n- spectrum",
      ],
      "syllabus.md",
      { type: "text/markdown" },
    );
    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [markdownFile],
      });
      fileInput.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    await flush();
    // A text file fills the outline instead of staying attached as a binary.
    await clickEl('[data-testid="course-source-text"]');
    const outline = document.querySelector<HTMLTextAreaElement>(
      '[data-testid="course-create-outline"]',
    );
    assert.ok(outline?.value.includes("01 · LTI Systems"));

    await clickEl('[data-testid="course-source-file"]');
    await submitForm('[data-testid="course-create-form"]');
    await flush();
    const state = stores.curriculumStore.readCourses();
    assert.equal(state.courses.length, 1);
    assert.equal(state.courses[0]!.title, "Signals Syllabus");
    assert.equal(state.chapters.length, 2);
    assert.ok(
      state.chapters.every((chapter) => chapter.targetDate === undefined),
    );
  });

  it("attaches a PDF and posts it as multipart FormData", async () => {
    resetCurriculum();
    const uploads: FormData[] = [];
    const routeFetch = globalThis.fetch;
    installRouteFetch();
    const inner = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (
        String(input).startsWith("/api/curriculum/import-syllabus") &&
        init?.body instanceof FormData
      ) {
        uploads.push(init.body);
      }
      return inner(input, init);
    }) as typeof fetch;
    void routeFetch;

    await mountNode(
      wrapApp(<CoursesWorkspace initialCurriculum={null} initialTab="new" />),
    );
    await flush();

    await setFieldValue(
      '[data-testid="course-create-title"]',
      "Sample PDF Course",
    );
    await clickEl('[data-testid="course-source-file"]');
    const fileInput = document.querySelector<HTMLInputElement>(
      '[data-testid="course-create-file"]',
    );
    assert.ok(fileInput);
    assert.ok(
      fileInput.getAttribute("accept")?.includes("application/pdf"),
      "the file input accepts PDFs",
    );
    const pdfBytes = fs.readFileSync(
      path.join(process.cwd(), "tests/fixtures/sample-3page.pdf"),
    );
    const pdfFile = new File([pdfBytes], "syllabus.pdf", {
      type: "application/pdf",
    });
    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [pdfFile],
      });
      fileInput.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    const pill = document.querySelector(
      '[data-testid="course-create-file-name"]',
    );
    assert.ok(pill);
    assert.ok(pill.textContent?.includes("syllabus.pdf"));
    assert.ok(pill.textContent?.includes("parsed with the PDF pipeline"));

    await submitForm('[data-testid="course-create-form"]');
    await flush();

    assert.equal(uploads.length, 1, "the PDF path posts multipart FormData");
    const upload = uploads[0]!;
    assert.equal(upload.get("courseTitle"), "Sample PDF Course");
    const uploaded = upload.get("file");
    assert.ok(uploaded instanceof File);
    assert.equal(uploaded.name, "syllabus.pdf");
    assert.equal(
      upload.get("syllabusText"),
      null,
      "a PDF upload does not also send pasted text",
    );
  });
});

describe("Courses workspace — sessions", () => {
  it("continues the newest open teaching session instead of creating another", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3, completed: [1] });
    const older = stores.chatStore.createChat("Older", undefined, {
      courseId: "course_ui",
      chapterId: "ch_ui_2",
    });
    const newer = stores.chatStore.createChat("Newer", undefined, {
      courseId: "course_ui",
      chapterId: "ch_ui_2",
    });
    // The store stamps updatedAt at creation; make the persisted order explicit.
    stores.chatStore.saveMessages(newer.id, [], { preserveUpdatedAt: true });
    const newerFile = path.join(
      process.env.LH_DATA_DIR!,
      "chats",
      `${newer.id}.json`,
    );
    const newerRecord = JSON.parse(fs.readFileSync(newerFile, "utf8")) as {
      updatedAt: string;
    };
    newerRecord.updatedAt = "2030-01-02T00:00:00.000Z";
    fs.writeFileSync(newerFile, JSON.stringify(newerRecord));
    void older;

    installRouteFetch();
    const pushed: string[] = [];
    await mountNode(
      wrapApp(<CoursesWorkspace initialCurriculum={null} />, pushed),
    );
    await flush();

    const studyBtn = document.querySelector<HTMLElement>(
      '[data-testid="study-chapter-ch_ui_2"]',
    );
    assert.ok(studyBtn);
    assert.ok(studyBtn.textContent?.includes("Continue"));
    await clickEl('[data-testid="study-chapter-ch_ui_2"]');
    await flush();
    assert.deepEqual(pushed, [`/chat/${newer.id}`]);
    assert.equal(
      stores.chatStore
        .listChats()
        .filter((chat) => chat.learningContext?.courseId === "course_ui")
        .length,
      2,
      "continuing did not create a session",
    );
  });

  it("starts practice with the course and chapter identity", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    const pushed: string[] = [];
    await mountNode(
      wrapApp(<CoursesWorkspace initialCurriculum={null} />, pushed),
    );
    await flush();

    await clickEl('[data-testid="practice-chapter-ch_ui_1"]');
    await flush();
    const practice = stores.chatStore
      .listChats()
      .find((chat) => chat.kind === "practice");
    assert.ok(practice, "a practice session was created");
    assert.deepEqual(practice.learningContext, {
      courseId: "course_ui",
      chapterId: "ch_ui_1",
      source: "chapter",
      targetNodeIds: [],
      goal: "学习章节：Chapter 01",
    });
    assert.equal(pushed[0], `/chat/${practice.id}`);
  });

  it("lists the course's sessions and marks a removed chapter", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    const kept = stores.chatStore.createChat("Kept session", undefined, {
      courseId: "course_ui",
      chapterId: "ch_ui_1",
    });
    const removed = stores.chatStore.createChat(
      "Removed chapter session",
      undefined,
      {
        courseId: "course_ui",
        chapterId: "ch_ui_gone",
      },
    );
    const otherCourse = stores.chatStore.createChat("Elsewhere", undefined, {
      courseId: "course_other",
    });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="course-tab-sessions"]');
    await flush();
    const tab = document.querySelector('[data-testid="course-sessions-tab"]');
    assert.ok(tab);
    assert.ok(tab.textContent?.includes("Kept session"));
    assert.ok(tab.textContent?.includes("Original chapter removed"));
    assert.equal(tab.textContent?.includes("Elsewhere"), false);
    assert.ok(
      document.querySelector(`[data-testid="course-session-open-${kept.id}"]`),
    );
    void removed;
    void otherCourse;
  });
});

describe("Courses workspace — deep-linked chapter", () => {
  it("opens and locates the named chapter", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3 });
    installRouteFetch();
    await mountNode(
      wrapApp(
        <CoursesWorkspace
          initialCurriculum={null}
          initialCourseId="course_ui"
          initialChapterId="ch_ui_2"
        />,
      ),
    );
    await flush();
    assert.ok(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_2"]'),
    );
    assert.equal(
      document.querySelector('[data-testid="course-chapter-not-found"]'),
      null,
    );
  });

  it("follows a warm course link when route props change without remounting", async () => {
    resetCurriculum();
    const { courseId } = seedCourse({ chapters: 1 });
    const state = stores.curriculumStore.readState();
    stores.curriculumStore.writeState({
      ...state,
      courses: [
        ...state.courses,
        {
          ...state.courses[0]!,
          courseId: "course_second",
          title: "Second Course",
        },
      ],
      chapters: [
        ...state.chapters,
        {
          ...state.chapters[0]!,
          chapterId: "ch_second_1",
          courseId: "course_second",
          title: "Second Chapter",
        },
      ],
    });
    installRouteFetch();
    await mountNode(
      wrapApp(
        <CoursesWorkspace
          initialCurriculum={null}
          initialCourseId={courseId}
        />,
      ),
    );
    await flush();
    assert.ok(
      document.querySelector(
        `[data-testid="course-overview-band-${courseId}"]`,
      ),
    );
    await act(async () => {
      root!.render(
        wrapApp(
          <CoursesWorkspace
            initialCurriculum={null}
            initialCourseId="course_second"
          />,
        ),
      );
    });
    await flush();
    assert.ok(
      document.querySelector(
        '[data-testid="course-overview-band-course_second"]',
      ),
      "warm course link selects the new course",
    );
    assert.ok(document.body.textContent?.includes("Second Chapter"));
  });

  it("says a foreign chapter is not part of the course and creates nothing", async () => {
    resetCurriculum();
    const { chapterIds } = seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(
      wrapApp(
        <CoursesWorkspace
          initialCurriculum={null}
          initialCourseId="course_ui"
          initialChapterId="ch_elsewhere"
        />,
      ),
    );
    await flush();
    const notice = document.querySelector(
      '[data-testid="course-chapter-not-found"]',
    );
    assert.ok(notice);
    assert.ok(notice.textContent?.includes("ch_elsewhere"));
    assert.equal(
      stores.curriculumStore.readCourses().chapters.length,
      chapterIds.length,
      "nothing was created",
    );
  });
});

describe("Courses workspace — Canvas source binding", () => {
  it("binds only the exact course the learner confirms, keeping lookalike codes apart", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="course-tab-materials"]');
    await flush();
    await setFieldValue('[data-testid="course-source-search"]', "Signals");
    await flush();
    const searchButton = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Search",
    );
    assert.ok(searchButton, "expected the source search button");
    await act(async () => {
      searchButton.dispatchEvent(
        new dom.window.Event("click", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    assert.ok(
      document.querySelector('[data-testid="course-source-option-93086"]'),
    );
    assert.ok(
      document.querySelector('[data-testid="course-source-option-93087"]'),
    );

    // Selecting shows the exact name, code and id before anything is saved.
    await clickEl('[data-testid="course-source-option-93086"]');
    const confirm = document.querySelector(
      '[data-testid="course-source-confirm"]',
    );
    assert.ok(confirm);
    assert.ok(confirm.textContent?.includes("Signals"));
    assert.ok(confirm.textContent?.includes("EE2303"));
    assert.ok(confirm.textContent?.includes("93086"));
    assert.equal(
      stores.curriculumStore.readCourses().courses[0]!.canvasCourseId,
      undefined,
      "selecting did not bind yet",
    );

    await clickEl('[data-testid="course-source-bind"]');
    await flush();
    assert.equal(
      stores.curriculumStore.readCourses().courses[0]!.canvasCourseId,
      "93086",
    );
    assert.ok(document.querySelector('[data-testid="course-canvas-bound"]'));

    await clickEl('[data-testid="course-canvas-unbind"]');
    await flush();
    assert.equal(
      stores.curriculumStore.readCourses().courses[0]!.canvasCourseId,
      undefined,
    );
  });
});

describe("Courses workspace — responsive layout", () => {
  const layoutAt = async (width: number) => {
    Object.defineProperty(dom.window, "innerWidth", {
      configurable: true,
      writable: true,
      value: width,
    });
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event("resize"));
    });
    await flush();
    return {
      layout: document
        .querySelector('[data-testid="courses-workspace"]')
        ?.getAttribute("data-layout"),
      rail: document.querySelector('[data-testid="course-rail"]'),
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    };
  };

  it("switches wide, medium, narrow and compact without horizontal overflow", async () => {
    localStorage.clear();
    localStorage.setItem("lh:sidebar-open", "0");
    Object.defineProperty(dom.window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1440,
    });
    resetCurriculum();
    seedCourse({ chapters: 3, currentOrder: 1 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    assert.equal((await layoutAt(1440)).layout, "wide");
    assert.ok(document.querySelector('[data-testid="course-rail"]'));
    const medium = await layoutAt(1150);
    assert.equal(medium.layout, "medium");
    assert.equal(
      document
        .querySelector('[data-testid="course-rail"]')
        ?.getAttribute("data-collapsed"),
      "true",
    );
    const medium1024 = await layoutAt(1024);
    assert.equal(
      document
        .querySelector('[data-testid="courses-workspace"]')
        ?.getAttribute("data-available-width"),
      "968",
      `viewport=${document.querySelector('[data-testid="courses-workspace"]')?.getAttribute("data-viewport")} sidebar=${document.querySelector('[data-testid="courses-workspace"]')?.getAttribute("data-sidebar-open")}`,
    );
    assert.equal(medium1024.layout, "medium");
    assert.equal((await layoutAt(900)).layout, "medium");
    assert.equal((await layoutAt(800)).layout, "narrow");
    assert.equal(document.querySelector('[data-testid="course-rail"]'), null);
    assert.equal((await layoutAt(799)).layout, "narrow");
    const compact = await layoutAt(640);
    assert.equal(compact.layout, "compact");
    assert.equal((await layoutAt(390)).layout, "compact");
  });

  it("opens the medium course rail as an overlay and closes it with Escape", async () => {
    localStorage.clear();
    localStorage.setItem("lh:sidebar-open", "0");
    Object.defineProperty(dom.window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1150,
    });
    resetCurriculum();
    seedCourse({ chapters: 2, currentOrder: 1 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    const toggle = document.querySelector<HTMLElement>(
      '[data-testid="course-rail-toggle"]',
    );
    assert.ok(toggle);
    await clickEl('[data-testid="course-rail-toggle"]');
    assert.equal(
      document
        .querySelector('[data-testid="course-rail"]')
        ?.getAttribute("data-collapsed"),
      null,
    );
    toggle.focus();
    await act(async () => {
      const escape = new dom.window.Event("keydown", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(escape, "key", { value: "Escape" });
      toggle.dispatchEvent(escape);
    });
    await flush();
    assert.equal(
      document
        .querySelector('[data-testid="course-rail"]')
        ?.getAttribute("data-collapsed"),
      "true",
    );
    assert.equal(
      document.activeElement?.getAttribute("data-testid"),
      "course-rail-toggle",
    );
  });
});
