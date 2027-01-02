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
const progressRoute = await import("../app/api/curriculum/progress/route.ts");
const chatsRoute = await import("../app/api/chats/route.ts");
const baselineRoute = await import("../app/api/curriculum/baseline/route.ts");
const outlineContextRoute = await import("../app/api/curriculum/improve-outline/context/route.ts");
const outlineVersionsRoute = await import("../app/api/curriculum/outline-versions/route.ts");
const researchRoute = await import("../app/api/curriculum/research/route.ts");
const { encodeActivityReference, learningDateIso } = await import("../src/core/index.ts");
const materialsRoute = await import("../app/api/materials/[courseId]/route.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");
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

function wrapApp(
  node: React.ReactNode,
  pushed: string[] = [],
  connect?: () => {
    close(): void;
    onOpen(cb: () => void): void;
    onEvent(name: string, cb: (data: string) => void): void;
  },
) {
  return (
    <AppRouterContext.Provider value={stubRouter(pushed)}>
      <PathnameContext.Provider value="/courses">
        <ServerEventsProvider
          connect={
            connect ?? (() => ({ close() {}, onOpen() {}, onEvent() {} }))
          }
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
    if (url.startsWith("/api/curriculum/improve-outline/context"))
      return outlineContextRoute.POST(toRequest(url, init));
    if (url.startsWith("/api/curriculum/outline-versions"))
      return method === "POST" ? outlineVersionsRoute.POST(toRequest(url, init)) : outlineVersionsRoute.GET(toRequest(url));
    if (url.startsWith("/api/curriculum/research"))
      return method === "POST" ? researchRoute.POST(toRequest(url, init)) : researchRoute.GET(toRequest(url));
    if (url.startsWith("/api/curriculum/baseline"))
      return baselineRoute.GET(toRequest(url));
    if (url.startsWith("/api/curriculum/progress"))
      return progressRoute.GET(toRequest(url));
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

async function openChapterActions(chapterId: string) {
  const selector = `[data-testid="chapter-actions-toggle-${chapterId}"]`;
  const toggle = document.querySelector<HTMLElement>(selector);
  assert.ok(toggle, `expected actions toggle for ${chapterId}`);
  if (toggle.getAttribute("aria-expanded") !== "true") await clickEl(selector);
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
  covered?: number[];
  groupTitles?: Record<number, string>;
  materialized?: number[];
  materializedEmpty?: number[];
  skipped?: number[];
  overdueOrders?: number[];
  undatedOrders?: number[];
  targetDate?: string;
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
  const chapters = chapterIds.map((chapterId, index) => {
    const order = index + 1;
    const targetDate = options.undatedOrders?.includes(order)
      ? undefined
      : options.overdueOrders?.includes(order)
        ? "2020-01-01"
        : (options.targetDate ?? "2030-01-01");
    return {
      chapterId,
      courseId,
      order,
      title: `Chapter ${String(order).padStart(2, "0")}`,
      ...(targetDate ? { targetDate } : {}),
      ...(options.completed?.includes(order)
        ? { completedAt: "2026-12-01T00:00:00.000Z" }
        : {}),
      ...(options.covered?.includes(order)
        ? { externallyCoveredAt: "2026-12-02T00:00:00.000Z" }
        : {}),
      materializationStatus:
        options.materialized?.includes(order) ||
        options.materializedEmpty?.includes(order)
          ? ("materialized" as const)
          : options.skipped?.includes(order)
            ? ("skipped" as const)
            : ("skeleton" as const),
      nodeIds:
        (options.materialized?.includes(order) ||
          options.materializedEmpty?.includes(order)) &&
        !options.materializedEmpty?.includes(order)
          ? [`n_ui_${order}`]
          : [],
      ...(options.groupTitles?.[order]
        ? { groupTitle: options.groupTitles[order] }
        : options.groups && index < 2
          ? { groupTitle: "Module A" }
          : options.groups && index < 4
            ? { groupTitle: "Module B" }
            : {}),
      keyPoints: [`point ${order}`],
    };
  });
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

describe("Courses workspace — evolving research", () => {
  it("enables research, pauses a topic and previews an inbox integration before applying", async () => {
    resetCurriculum();
    const { courseId, chapterIds } = seedCourse({ chapters: 2, completed: [1] });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} initialCourseId={courseId} initialDetailTab="research" />));
    await flush();
    assert.match(document.querySelector('[data-testid="course-research-tab"]')!.textContent!, /Fixed course/);
    await clickEl('[data-testid="research-switch-mode"]');
    await flush();
    const profile = () => stores.curriculumStore.readCourses().researchProfiles!.find((entry) => entry.courseId === courseId)!;
    assert.deepEqual(profile().foundationChapterIds, chapterIds);
    await act(async () => { await setFieldValue('[data-testid="research-topic-title"]', "Research topic"); });
    await submitForm('[data-testid="research-topics"] form');
    await flush();
    const topic = profile().topics[0]!;
    assert.equal(topic.title, "Research topic");
    await clickEl(`[data-testid="research-topic-status-${topic.id}"]`);
    assert.equal(profile().topics[0]?.status, "paused");
    await clickEl(`[data-testid="research-topic-status-${topic.id}"]`);
    assert.equal(profile().topics[0]?.status, "active");
    await act(async () => { await setFieldValue('[data-testid="research-inbox-title"]', "New finding"); });
    await act(async () => { await setFieldValue('[data-testid="research-inbox-content"]', "Local excerpt"); });
    await act(async () => { await setFieldValue('[data-testid="research-inbox-points"]', "Point for extraction"); });
    await submitForm('[data-testid="research-inbox"] form');
    await flush();
    const item = profile().inbox[0]!;
    assert.equal(item.status, "ready");
    await clickEl(`[data-testid="research-integrate-${item.id}"]`);
    await clickEl('[data-testid="research-integration-preview"]');
    await flush();
    assert.match(document.querySelector('[data-testid="research-integration-diff"]')!.textContent!, /Point for extraction/);
    assert.equal(stores.curriculumStore.readCourses().chapters.length, 2);
    await clickEl('[data-testid="research-integration-apply"]');
    await flush();
    const snapshot = stores.curriculumStore.readCourses();
    assert.equal(snapshot.chapters.length, 3);
    assert.equal(snapshot.chapters[0]?.chapterId, chapterIds[0]);
    assert.ok(snapshot.chapters[0]?.completedAt);
    assert.equal(profile().inbox[0]?.status, "integrated");
    assert.deepEqual(snapshot.chapters[2]?.keyPoints, ["Point for extraction"]);
    assert.equal(snapshot.chapters[2]?.materializationStatus, "skeleton");
    await clickEl(`[data-testid="research-open-chapter-${item.id}"]`);
    await flush();
    assert.equal(document.querySelector('[data-testid="course-tab-outline"]')?.getAttribute("aria-current"), "page");
    assert.match(document.querySelector('[data-testid="course-outline-tab"]')!.textContent!, /New finding/);
    await clickEl('[data-testid="course-tab-research"]');
    await flush();
    await act(async () => { await setFieldValue('[data-testid="research-daily-limit"]', "15"); });
    await submitForm('[data-testid="research-limit-form"]');
    assert.equal(profile().dailyLimitMinutes, 15);
    const researchChat = stores.chatStore.createChat("Research result", "free_explore", { courseId, budgetMinutes: 10, goal: "Research result" }, encodeActivityReference({ date: learningDateIso(), courseId, itemId: `research:${topic.id}` }));
    stores.chatStore.setChatCompleted(researchChat.id, new Date().toISOString());
    await clickEl('[data-testid="course-tab-outline"]');
    await clickEl('[data-testid="course-tab-research"]');
    await flush();
    const progressLabels = Array.from(document.querySelectorAll('[data-testid="research-progress"] span'), (entry) => entry.textContent);
    assert.ok(progressLabels.includes("1 active topic"));
    assert.ok(progressLabels.includes("1 research session finished"));
    await clickEl(`[data-testid="research-record-feedback-${researchChat.id}"]`);
    await act(async () => { await setFieldValue('[data-testid="research-feedback-finding"]', "New conclusion from the session"); });
    await submitForm('[data-testid="research-feedback-form"]');
    await flush();
    assert.deepEqual(profile().feedback?.[0]?.suggestedPoints, ["New conclusion from the session"]);
    await clickEl(`[data-testid="research-prepare-feedback-${researchChat.id}"]`);
    await flush();
    assert.ok(profile().feedback?.[0]?.suggestionItemId);
    assert.match(document.querySelector('[data-testid="research-inbox"]')!.textContent!, /New conclusion from the session/);
    assert.equal(stores.curriculumStore.readCourses().chapters.length, 3, "feedback prepares an inbox candidate without applying it");
    await clickEl('[data-testid="research-switch-mode"]');
    await flush();
    assert.equal(snapshot.courses[0]?.learningMode, "evolving");
    assert.equal(stores.curriculumStore.readCourses().courses[0]?.learningMode, "fixed");
    assert.equal(profile().inbox[0]?.content, "Local excerpt");
    stores.chatStore.deleteChat(researchChat.id);
  });
});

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
      "0 of 100 chapters have concepts extracted",
    );
    assert.ok(document.body.textContent?.includes("Target 2030-01-01"));
    assert.ok(
      document.querySelector('[data-testid="chapter-spine"]'),
      "a long outline gets a compact chapter spine",
    );
    assert.equal(
      document.querySelectorAll('[data-testid^="chapter-spine-ch_ui_"]').length,
      100,
    );
  });

  it("keeps one create and refresh action in the global Courses header", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const create = document.querySelectorAll('[data-testid="course-new-toggle"]');
    assert.equal(create.length, 1);
    assert.ok(create[0]?.textContent?.includes("New Course"));
    assert.equal(
      document.querySelectorAll('[data-testid="courses-refresh-btn"]').length,
      1,
    );
    assert.equal(
      document.querySelectorAll('[data-testid="course-negotiate-btn"]').length,
      1,
      "one schedule control",
    );
    assert.equal(document.querySelector('[data-testid="course-new-btn"]'), null);
    assert.equal(
      document.querySelector('[data-testid="course-overview-new"]'),
      null,
    );
    assert.equal(
      document.querySelector('[data-testid="course-overview-refresh"]'),
      null,
    );
    assert.equal(
      document
        .querySelector('[data-testid="course-rail"]')
        ?.textContent?.includes("New Course"),
      false,
    );
  });

  it("keeps the empty onboarding as the single create entry", async () => {
    resetCurriculum();
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const empty = document.querySelector('[data-testid="courses-empty-state"]');
    assert.ok(empty);
    assert.equal(document.querySelector('[data-testid="course-new-toggle"]'), null);
    assert.equal(document.querySelector('[data-testid="courses-refresh-btn"]'), null);
    assert.equal(document.querySelector('[data-testid="course-rail"]'), null);
    const emptyCreate = empty.querySelector<HTMLElement>("button");
    assert.ok(emptyCreate);
    assert.ok(emptyCreate.textContent?.includes("New Course"));
    await act(async () => {
      emptyCreate.dispatchEvent(
        new dom.window.Event("click", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    assert.ok(document.querySelector('[data-testid="course-create-form"]'));
    assert.ok(
      document
        .querySelector('[data-testid="course-new-toggle"]')
        ?.textContent?.includes("Back to Courses"),
    );
  });

  it("gives chapter titles wrapping space and removes duplicated group metadata", async () => {
    resetCurriculum();
    seedCourse({ chapters: 4, groups: true });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const title = document.querySelector<HTMLElement>(
      '[data-testid="chapter-title-ch_ui_1"]',
    );
    assert.ok(title);
    assert.match(title.className, /(^|\s)break-words(\s|$)/);
    assert.doesNotMatch(title.className, /(^|\s)truncate(\s|$)/);
    const row = document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]');
    assert.equal(
      row?.textContent?.includes("Module A"),
      false,
      "the sticky module header owns the unit name",
    );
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

    await openChapterActions("ch_ui_1");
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

    await openChapterActions("ch_ui_1");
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

  it("reveals row actions from a labelled disclosure and closes with Escape", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const toggleSelector =
      '[data-testid="chapter-actions-toggle-ch_ui_1"]';
    const toggle = document.querySelector<HTMLElement>(toggleSelector);
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(
      toggle.getAttribute("aria-label"),
      "More actions for Chapter 01",
    );
    assert.equal(
      document.querySelector('[data-testid="chapter-actions-ch_ui_1"]'),
      null,
    );
    await clickEl(toggleSelector);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const actions = document.querySelector<HTMLElement>(
      '[data-testid="chapter-actions-ch_ui_1"]',
    );
    assert.ok(actions);
    assert.ok(actions.querySelector('[data-testid="chapter-edit-ch_ui_1"]'));
    assert.ok(
      actions.querySelector('[data-testid="chapter-complete-ch_ui_1"]'),
    );
    await act(async () => {
      const escape = new dom.window.Event("keydown", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(escape, "key", { value: "Escape" });
      actions.dispatchEvent(escape);
    });
    await flush();
    assert.equal(
      document.querySelector('[data-testid="chapter-actions-ch_ui_1"]'),
      null,
    );
  });

  it("renames a chapter through the inline editor", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await openChapterActions("ch_ui_1");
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
    await openChapterActions("ch_ui_2");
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

    await openChapterActions("ch_ui_2");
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
    await openChapterActions("ch_ui_2");
    await clickEl('[data-testid="chapter-set-current-ch_ui_2"]');
    await flush();
    await openChapterActions("ch_ui_1");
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
  it("compares saved versions and restores only after showing protected learning and removals", async () => {
    resetCurriculum();
    const { courseId } = seedCourse({ chapters: 2, materialized: [1] });
    const original = stores.curriculumStore.readCourses();
    stores.curriculumStore.writeCourses({ ...original, chapters: [
      { ...original.chapters[0]!, title: "Revised first", keyPoints: ["point 1", "New concept"], completedAt: "2030-01-01T00:00:00Z" },
      original.chapters[1]!,
      { chapterId: "later_learned", courseId, order: 3, title: "Later learned", materializationStatus: "skeleton", nodeIds: [], completedAt: "2030-01-02T00:00:00Z" },
      { chapterId: "later_unused", courseId, order: 4, title: "Later unused", materializationStatus: "skeleton", nodeIds: [] },
    ] });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    await clickEl('[data-testid="course-toggle-completed"]');
    await flush();
    assert.match(document.querySelector('[data-testid="chapter-outline-gap-ch_ui_1"]')!.textContent!, /new outline point/);
    await clickEl('[data-testid="ws-materialize-toggle-ch_ui_1"]');
    await flush();
    assert.equal(document.querySelector<HTMLTextAreaElement>('[data-testid="ws-materialize-source-ch_ui_1"]')!.value, "- New concept");
    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    await clickEl('[data-testid="outline-versions-toggle"]');
    await flush();
    const comparison = document.querySelector('[data-testid="outline-version-comparison"]')!;
    assert.match(comparison.textContent!, /Chapter 01 → Revised first/);
    assert.match(comparison.textContent!, /Added: New concept/);
    assert.equal(document.querySelector('[data-testid="outline-restore-confirm"]'), null);
    await clickEl('[data-testid="outline-restore-preview"]');
    await flush();
    const preview = document.querySelector('[data-testid="outline-restore-plan"]')!;
    assert.match(preview.textContent!, /Later chapters preserved/);
    assert.match(preview.textContent!, /Later learned/);
    assert.match(preview.textContent!, /Later unused/);
    assert.ok(stores.curriculumStore.readCourses().chapters.some((entry) => entry.chapterId === "later_unused"));
    assert.equal(document.querySelector('[data-testid="outline-restore-confirm"]')?.textContent, "Remove 1 unstudied chapter and restore");
    await clickEl('[data-testid="outline-restore-confirm"]');
    await flush();
    const restored = stores.curriculumStore.readCourses().chapters;
    assert.equal(restored.find((entry) => entry.chapterId === "ch_ui_1")?.title, "Chapter 01");
    assert.equal(restored.find((entry) => entry.chapterId === "ch_ui_1")?.completedAt, "2030-01-01T00:00:00Z");
    assert.ok(restored.some((entry) => entry.chapterId === "later_learned"));
    assert.ok(!restored.some((entry) => entry.chapterId === "later_unused"));
  });

  it("calls AI only from the explicit action, refines the latest candidate, and waits for apply", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    const routeFetch = globalThis.fetch;
    const requests: Array<{ previewText: string; candidate: string; baseline: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/curriculum/improve-outline/generate") {
        const request = JSON.parse(String(init?.body)) as typeof requests[number];
        requests.push(request);
        return Response.json({ baseline: request.baseline, candidate: `### Suggestion ${requests.length} <!-- dtudy:keep:ch_ui_1 -->\n### Chapter 02 <!-- dtudy:keep:ch_ui_2 -->` });
      }
      return routeFetch(input, init);
    }) as typeof fetch;
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    await clickEl('[data-testid="improve-outline-toggle"]');
    assert.equal(requests.length, 0);
    assert.ok(document.querySelector<HTMLButtonElement>('[data-testid="improve-outline-ai-btn"]')!.disabled);
    await act(async () => { await setFieldValue('[data-testid="improve-outline-intent"]', "Improve the chapter"); });
    await clickEl('[data-testid="improve-outline-preview-btn"]');
    await flush();
    assert.equal(requests.length, 0);
    const preview = document.querySelector<HTMLTextAreaElement>('[data-testid="improve-outline-context-preview"]')!.value;
    await clickEl('[data-testid="improve-outline-ai-btn"]');
    await flush();
    assert.equal(requests[0]?.previewText, preview);
    assert.match(document.querySelector<HTMLTextAreaElement>('[data-testid="course-revise-text"]')!.value, /Suggestion 1/);
    assert.equal(stores.curriculumStore.readCourses().chapters[0]?.title, "Chapter 01");
    await act(async () => { await setFieldValue('[data-testid="improve-outline-intent"]', "Refine the previous suggestion"); });
    await clickEl('[data-testid="improve-outline-preview-btn"]');
    await flush();
    await clickEl('[data-testid="improve-outline-ai-btn"]');
    await flush();
    assert.match(requests[1]?.candidate ?? "", /Suggestion 1/);
    assert.match(document.querySelector<HTMLTextAreaElement>('[data-testid="course-revise-text"]')!.value, /Suggestion 2/);
    assert.equal(stores.curriculumStore.readCourses().chapters[0]?.title, "Chapter 01");
    await clickEl('[data-testid="revision-apply"]');
    await flush();
    assert.equal(stores.curriculumStore.readCourses().chapters[0]?.title, "Suggestion 2");
  });

  it("opens against the same latest chapter snapshot as its baseline", async () => {
    resetCurriculum();
    const { courseId } = seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    const current = stores.curriculumStore.readState();
    current.chapters.push({ chapterId: "newer_chapter", courseId, order: 3, title: "Added in another window", materializationStatus: "skeleton", nodeIds: [] });
    stores.curriculumStore.writeState(current);
    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    assert.match(document.querySelector<HTMLTextAreaElement>('[data-testid="course-revise-text"]')!.value, /Added in another window <!-- dtudy:keep:newer_chapter -->/);
    assert.equal(document.querySelector('[data-testid="revision-deletions"]'), null);
    await clickEl('[data-testid="revision-apply"]');
    await flush();
    assert.ok(stores.curriculumStore.readCourses().chapters.some((chapter) => chapter.chapterId === "newer_chapter"));
  });

  it("includes only materials and recent sessions explicitly checked before context preview", async () => {
    resetCurriculum();
    const { courseId } = seedCourse({ chapters: 2 });
    const directory = path.join(TMP_ROOT, "outline-improvements-materials");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "chosen.md"), "CHOSEN COURSE CONTENT");
    fs.writeFileSync(path.join(directory, "omitted.md"), "OMITTED COURSE CONTENT");
    const curriculum = stores.curriculumStore.readState();
    curriculum.courses[0]!.materialDirectory = directory;
    stores.curriculumStore.writeState(curriculum);
    const chosen = stores.chatStore.createChat("Chosen learning session", "teach", { courseId });
    stores.chatStore.saveMessages(chosen.id, [newUserMessage("CHOSEN SESSION CONTENT")]);
    const omitted = stores.chatStore.createChat("Omitted learning session", "teach", { courseId });
    stores.chatStore.saveMessages(omitted.id, [newUserMessage("OMITTED SESSION CONTENT")]);
    try {
      installRouteFetch();
      const routeFetch = globalThis.fetch;
      let materialListReads = 0;
      let materialLoad: Promise<Response> | undefined;
      let contextLoad: Promise<Response> | undefined;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).startsWith(`/api/materials/${courseId}?`)) {
          materialListReads += 1;
          materialLoad = materialsRoute.GET(toRequest(String(input)), { params: Promise.resolve({ courseId }) });
          return materialLoad;
        }
        const response = routeFetch(input, init);
        if (String(input).startsWith("/api/curriculum/improve-outline/context")) contextLoad = response;
        return response;
      }) as typeof fetch;
      await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
      await flush();
      await clickEl('[data-testid="course-revise-replace"]');
      await flush();
      await clickEl('[data-testid="improve-outline-toggle"]');
      assert.equal(materialListReads, 0);
      await clickEl('[data-testid="improve-outline-materials"]');
      await act(async () => { await materialLoad; });
      await flush();
      await clickEl('[data-testid="improve-outline-history"]');
      assert.equal(materialListReads, 1);
      const choose = async (title: string) => {
        const label = [...document.querySelectorAll('[data-testid="improve-outline"] label')].find((entry) => entry.textContent?.includes(title));
        assert.ok(label, `missing selection ${title}`);
        const input = label.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        assert.ok(input);
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "checked")?.set;
          if (setter) setter.call(input, true);
          else input.checked = true;
          input.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
        });
      };
      await choose("chosen.md");
      await choose("Chosen learning session");
      await act(async () => { await setFieldValue('[data-testid="improve-outline-intent"]', "Review evidence"); });
      await clickEl('[data-testid="improve-outline-preview-btn"]');
      await act(async () => { await contextLoad; });
      await flush();
      const text = document.querySelector<HTMLTextAreaElement>('[data-testid="improve-outline-context-preview"]')!.value;
      assert.match(text, /CHOSEN COURSE CONTENT/);
      assert.match(text, /CHOSEN SESSION CONTENT/);
      assert.doesNotMatch(text, /OMITTED COURSE CONTENT|OMITTED SESSION CONTENT/);
    } finally {
      stores.chatStore.deleteChat(chosen.id);
      stores.chatStore.deleteChat(omitted.id);
    }
  });

  it("previews the exact external AI context before copying and applies a candidate with retained identities", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3, completed: [1], groupTitles: { 1: "Module A", 3: "Module B" } });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    await clickEl('[data-testid="improve-outline-toggle"]');
    assert.ok(document.querySelector<HTMLButtonElement>('[data-testid="improve-outline-copy-btn"]')!.disabled);
    await act(async () => { await setFieldValue('[data-testid="improve-outline-intent"]', "Focus on exam gaps"); });
    await clickEl('[data-testid="improve-outline-preview-btn"]');
    await flush();
    const preview = document.querySelector<HTMLTextAreaElement>('[data-testid="improve-outline-context-preview"]')!.value;
    assert.match(preview, /Focus on exam gaps/);
    assert.match(preview, /### Chapter 01 <!-- dtudy:keep:ch_ui_1 -->/);
    assert.match(preview, /## Module A/);
    assert.doesNotMatch(preview, /Learner-selected course material excerpts|Learner-selected recent main-session excerpts/);
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let copied = "";
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied = text; } } });
    try {
      await clickEl('[data-testid="improve-outline-copy-btn"]');
      await flush();
      assert.equal(copied, preview);
    } finally {
      if (saved) Object.defineProperty(navigator, "clipboard", saved);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
    await act(async () => { await setFieldValue('[data-testid="improve-outline-intent"]', "Changed intent"); });
    assert.ok(document.querySelector<HTMLButtonElement>('[data-testid="improve-outline-copy-btn"]')!.disabled);
    await act(async () => { await setFieldValue('[data-testid="course-revise-text"]', "### Attempt <!-- dtudy:keep:unknown -->"); });
    assert.match(document.querySelector('[data-testid="revision-parse-error"]')!.textContent!, /Unknown chapter identity/);
    assert.ok(document.querySelector<HTMLButtonElement>('[data-testid="revision-apply"]')!.disabled);
    assert.equal(document.querySelector('[data-testid="revision-deletions"]'), null);
    await act(async () => { await setFieldValue('[data-testid="course-revise-text"]', "## New module\n### Renamed first <!-- dtudy:keep:ch_ui_1 -->\n- updated points\n### Chapter 03 <!-- dtudy:keep:ch_ui_3 -->\n### New chapter\n- point"); });
    await flush();
    assert.match(document.querySelector('[data-testid="revision-row-0"]')!.textContent!, /was “Chapter 01”/);
    assert.match(document.querySelector('[data-testid="revision-row-0"]')!.textContent!, /Module changed/);
    assert.match(document.querySelector('[data-testid="revision-deletions"]')!.textContent!, /Chapter 02/);
    const before = stores.curriculumStore.readCourses().chapters;
    assert.equal(before.length, 3);
    await clickEl('[data-testid="revision-apply-with-deletes"]');
    await flush();
    const revised = stores.curriculumStore.readCourses().chapters;
    assert.equal(revised.find((chapter) => chapter.title === "Renamed first")?.chapterId, "ch_ui_1");
    assert.ok(revised.find((chapter) => chapter.chapterId === "ch_ui_1")?.completedAt);
    assert.ok(!revised.some((chapter) => chapter.chapterId === "ch_ui_2"));
  });
  it("keeps grouped and ungrouped chapters when applying the unchanged replace preview", async () => {
    resetCurriculum();
    seedCourse({ chapters: 5, groupTitles: { 2: "Module A", 3: "Module A", 5: "Module B" }, completed: [2] });
    const before = stores.curriculumStore.readCourses().chapters;
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    const markdown = document.querySelector<HTMLTextAreaElement>('[data-testid="course-revise-text"]')!.value;
    assert.match(markdown, /## Module A/);
    assert.match(markdown, /<!-- dtudy:ungrouped -->/);
    await clickEl('[data-testid="revision-apply"]');
    await flush();
    const after = stores.curriculumStore.readCourses().chapters;
    assert.deepEqual(after, before);
  });

  it("clears explicit chapter associations after editing, while keeping unique title matches", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();
    await clickEl('[data-testid="course-revise-replace"]');
    await flush();
    await setFieldValue('[data-testid="course-revise-text"]', "### Renamed chapter\n### Chapter 02");
    await flush();
    const select = document.querySelector<HTMLSelectElement>('[data-testid="revision-retain-0"]')!;
    const option = select.querySelector<HTMLOptionElement>('option[value="ch_ui_1"]')!;
    await act(async () => {
      option.selected = true;
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.match(document.querySelector('[data-testid="revision-row-0"]')!.textContent!, /was “Chapter 01”/);
    await setFieldValue('[data-testid="course-revise-text"]', "### Another entry\n### Renamed chapter\n### Chapter 02");
    await flush();
    const dialog = document.querySelector('[data-testid="course-revise-dialog"]')!;
    assert.match(dialog.textContent!, /Manual chapter associations were cleared/);
    assert.match(dialog.textContent!, /1 kept/);
    assert.doesNotMatch(dialog.textContent!, /was “Chapter 01”/);
    assert.equal(document.querySelector<HTMLSelectElement>('[data-testid="revision-retain-2"]')!.value, "ch_ui_2");
  });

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
    await openChapterActions("ch_ui_1");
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

    await openChapterActions("ch_ui_1");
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

describe("Courses workspace — chapter states and filters", () => {
  it("shows personal completion, lecture coverage, concept readiness and overdue on the learning day", async () => {
    resetCurriculum();
    seedCourse({
      chapters: 5,
      completed: [1],
      covered: [2],
      materialized: [2, 3],
      skipped: [4],
      overdueOrders: [2, 4],
      undatedOrders: [5],
      currentOrder: 5,
    });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const row = (order: number) =>
      document.querySelector(`[data-testid="workspace-chapter-ch_ui_${order}"]`);
    assert.equal(row(1), null, "completed chapters stay hidden until shown");
    assert.equal(row(2)?.getAttribute("data-state"), "lecture_covered");
    assert.equal(row(2)?.getAttribute("data-overdue"), "true");
    assert.ok(row(2)?.textContent?.includes("Lecture covered"));
    assert.match(row(2)?.textContent ?? "", /\d+d overdue/);
    assert.ok(row(2)?.textContent?.includes("Target 2020-01-01"));
    assert.equal(row(3)?.getAttribute("data-state"), "concepts_ready");
    assert.equal(row(3)?.getAttribute("data-overdue"), null);
    assert.ok(row(3)?.textContent?.includes("Concepts ready"));
    assert.equal(row(4)?.getAttribute("data-state"), "skipped");
    assert.equal(row(4)?.getAttribute("data-overdue"), "true");
    assert.equal(row(5)?.getAttribute("data-state"), "outline");
    assert.equal(row(5)?.getAttribute("data-overdue"), null);
    assert.ok(row(5)?.textContent?.includes("No date"));
    assert.equal(/\bReady\b/.test(document.body.textContent ?? ""), false);

    const stored = stores.curriculumStore.readCourses().chapters;
    assert.equal(
      stored.find((chapter) => chapter.chapterId === "ch_ui_2")?.completedAt,
      undefined,
      "lecture coverage never marks personal completion",
    );
    assert.equal(
      stored.find((chapter) => chapter.chapterId === "ch_ui_2")
        ?.externallyCoveredAt,
      "2026-12-02T00:00:00.000Z",
    );

    await clickEl('[data-testid="course-toggle-completed"]');
    assert.ok(row(1)?.textContent?.includes("Done"));
    assert.equal(row(1)?.getAttribute("data-overdue"), null);
    assert.equal(row(1)?.getAttribute("data-state"), "done");
  });

  it("filters overdue and lecture-covered chapters while preserving the completed toggle", async () => {
    resetCurriculum();
    seedCourse({
      chapters: 5,
      covered: [1],
      materialized: [1, 2],
      overdueOrders: [3],
      completed: [5],
    });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const row = (order: number) =>
      document.querySelector(`[data-testid="workspace-chapter-ch_ui_${order}"]`);
    assert.ok(row(1));
    assert.ok(row(2));
    assert.ok(row(3));
    assert.ok(row(4));
    assert.equal(row(5), null);

    await clickEl('[data-testid="course-filter-overdue"]');
    assert.equal(
      document
        .querySelector('[data-testid="course-filter-overdue"]')
        ?.getAttribute("aria-pressed"),
      "true",
    );
    assert.ok(row(3));
    assert.equal(row(1), null);
    assert.equal(row(2), null);
    assert.equal(row(4), null);

    await clickEl('[data-testid="course-filter-covered"]');
    assert.ok(row(1));
    assert.equal(row(3), null);
    assert.equal(row(2), null);

    await clickEl('[data-testid="course-filter-all"]');
    await clickEl('[data-testid="course-toggle-completed"]');
    assert.ok(row(5), "Show completed still reveals done chapters");
  });

  it("renders only filtered chapters inside mixed units and toggles completed rows", async () => {
    resetCurriculum();
    seedCourse({
      chapters: 6,
      groupTitles: {
        1: "Unit A",
        2: "Unit A",
        3: "Unit A",
        4: "Unit B",
        5: "Unit B",
        6: "Unit B",
      },
      covered: [1],
      materialized: [1],
      overdueOrders: [2, 5],
      completed: [3, 6],
    });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const rowId = (order: number) => `workspace-chapter-ch_ui_${order}`;
    const visibleRowIds = () =>
      Array.from(
        document.querySelectorAll(
          'li[data-testid^="workspace-chapter-ch_ui_"]',
        ),
      ).map((row) => row.getAttribute("data-testid"));
    const groupHeader = (index: number) =>
      document.querySelector(`[data-testid="workspace-chapter-group-toggle-${index}"]`);

    assert.deepEqual(visibleRowIds(), [
      rowId(1),
      rowId(2),
      rowId(4),
      rowId(5),
    ]);
    assert.match(groupHeader(1)?.textContent ?? "", /3 chapters · 1 done/);

    await clickEl('[data-testid="course-filter-overdue"]');
    assert.deepEqual(visibleRowIds(), [rowId(2), rowId(5)]);
    assert.match(groupHeader(1)?.textContent ?? "", /1 of 3 chapters/);
    assert.match(groupHeader(2)?.textContent ?? "", /1 of 3 chapters/);

    await clickEl('[data-testid="course-filter-covered"]');
    assert.deepEqual(visibleRowIds(), [rowId(1)]);
    assert.match(groupHeader(1)?.textContent ?? "", /1 of 3 chapters/);
    assert.equal(
      document.querySelector('[data-testid="workspace-chapter-group-2"]'),
      null,
      "a unit with no matching chapters is omitted",
    );

    await clickEl('[data-testid="course-filter-all"]');
    assert.deepEqual(visibleRowIds(), [
      rowId(1),
      rowId(2),
      rowId(4),
      rowId(5),
    ]);
    await clickEl('[data-testid="course-toggle-completed"]');
    assert.deepEqual(visibleRowIds(), [
      rowId(1),
      rowId(2),
      rowId(3),
      rowId(4),
      rowId(5),
      rowId(6),
    ]);
    await clickEl('[data-testid="course-toggle-completed"]');
    assert.deepEqual(visibleRowIds(), [
      rowId(1),
      rowId(2),
      rowId(4),
      rowId(5),
    ]);
  });

  it("clears Concepts ready when materialized chapters have zero concepts", async () => {
    resetCurriculum();
    seedCourse({
      chapters: 3,
      completed: [1],
      materializedEmpty: [1, 2],
      currentOrder: 2,
    });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const row = (order: number) =>
      document.querySelector(`[data-testid="workspace-chapter-ch_ui_${order}"]`);
    assert.equal(row(2)?.getAttribute("data-state"), "outline");
    assert.ok(row(2)?.textContent?.includes("Outline"));
    assert.equal(row(2)?.textContent?.includes("Concepts ready"), false);
    assert.ok(row(2)?.textContent?.includes("0 concepts"));
    assert.ok(
      document.querySelector('[data-testid="ws-materialize-toggle-ch_ui_2"]'),
      "a zero-concept chapter can be materialized again",
    );
    assert.equal(
      document.querySelector('[data-testid="course-concepts"]')?.textContent,
      "0 of 3 chapters have concepts extracted",
    );

    await clickEl('[data-testid="course-toggle-completed"]');
    assert.equal(row(1)?.getAttribute("data-state"), "done");
    assert.ok(row(1)?.textContent?.includes("Done"));
    assert.equal(row(1)?.textContent?.includes("Concepts ready"), false);
  });

  it("shows the completed toggle only on All so its checked state is truthful", async () => {
    resetCurriculum();
    seedCourse({ chapters: 4, completed: [2] });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const row = (order: number) =>
      document.querySelector(`[data-testid="workspace-chapter-ch_ui_${order}"]`);
    const toggle = () =>
      document.querySelector<HTMLElement>(
        '[data-testid="course-toggle-completed"]',
      );
    assert.equal(row(2), null);
    assert.equal(toggle()?.getAttribute("aria-pressed"), "false");
    await clickEl('[data-testid="course-toggle-completed"]');
    assert.equal(toggle()?.getAttribute("aria-pressed"), "true");
    assert.ok(toggle()?.textContent?.includes("Hide completed (1)"));
    assert.ok(row(2));

    await clickEl('[data-testid="course-filter-overdue"]');
    assert.equal(toggle(), null);
    assert.equal(row(2), null);
    await clickEl('[data-testid="course-filter-covered"]');
    assert.equal(toggle(), null);
    await clickEl('[data-testid="course-filter-all"]');
    assert.equal(toggle()?.getAttribute("aria-pressed"), "true");
    assert.ok(toggle()?.textContent?.includes("Hide completed (1)"));
    assert.ok(row(2));
  });

  it("shows an honest empty filter state when nothing matches", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await clickEl('[data-testid="course-filter-overdue"]');
    assert.ok(document.querySelector('[data-testid="course-filter-empty"]'));
    assert.equal(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]'),
      null,
    );
    await clickEl('[data-testid="course-filter-all"]');
    assert.ok(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]'),
    );
  });
});

describe("Courses workspace — manual completion and pointer", () => {
  it("shows an Undo notice after marking a chapter done", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2, currentOrder: 1 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    await openChapterActions("ch_ui_1");
    await clickEl('[data-testid="chapter-complete-ch_ui_1"]');
    await flush();
    assert.equal(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]'),
      null,
      "the completed row is hidden under Show completed",
    );
    assert.equal(
      document.querySelector('[data-testid="course-progress"]')?.textContent,
      "1 / 2 chapters done",
    );
    const notice = document.querySelector('[data-testid="courses-notice"]');
    assert.ok(notice?.textContent?.includes('Marked "Chapter 01" done'));
    const undo = document.querySelector<HTMLElement>(
      '[data-testid="courses-notice-action"]',
    );
    assert.ok(undo);
    assert.ok(undo.textContent?.includes("Undo"));
    assert.ok(
      stores.curriculumStore
        .readCourses()
        .chapters.find((chapter) => chapter.chapterId === "ch_ui_1")
        ?.completedAt,
    );

    await clickEl('[data-testid="courses-notice-action"]');
    await flush();
    await flush();
    assert.equal(
      document.querySelector('[data-testid="course-progress"]')?.textContent,
      "0 / 2 chapters done",
    );
    assert.ok(
      document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]'),
      "Undo restores the row",
    );
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .chapters.find((chapter) => chapter.chapterId === "ch_ui_1")
        ?.completedAt,
      undefined,
    );
  });

  it("prompts manual completion for a lecture-covered current chapter without auto-completing", async () => {
    resetCurriculum();
    seedCourse({
      chapters: 2,
      covered: [1],
      materialized: [1],
      currentOrder: 1,
    });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const band = document.querySelector(
      '[data-testid="course-current-chapter"]',
    );
    assert.ok(
      band?.textContent?.includes(
        "Lecture covered — mark done when you are satisfied.",
      ),
    );
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .chapters.find((chapter) => chapter.chapterId === "ch_ui_1")
        ?.completedAt,
      undefined,
      "coverage is not personal completion",
    );
    await clickEl('[data-testid="current-chapter-mark-done"]');
    await flush();
    assert.ok(
      stores.curriculumStore
        .readCourses()
        .chapters.find((chapter) => chapter.chapterId === "ch_ui_1")
        ?.completedAt,
    );
    assert.equal(
      document.querySelector('[data-testid="course-progress"]')?.textContent,
      "1 / 2 chapters done",
    );
  });

  it("shows the explicit next chapter and Make current action when no pointer exists", async () => {
    resetCurriculum();
    seedCourse({ chapters: 2 });
    installRouteFetch();
    await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
    await flush();

    const band = document.querySelector(
      '[data-testid="course-current-chapter"]',
    );
    assert.ok(
      band?.textContent?.includes("No current chapter set — next: Chapter 01"),
    );
    assert.equal(
      stores.curriculumStore.readCourses().courses[0]!.currentChapterId,
      undefined,
      "reading the outline does not select a chapter automatically",
    );
    const makeCurrent = document.querySelector<HTMLElement>(
      '[data-testid="course-start-first-chapter"]',
    );
    assert.ok(makeCurrent);
    assert.ok(makeCurrent.textContent?.includes("Make current"));
    await clickEl('[data-testid="course-start-first-chapter"]');
    await flush();
    await flush();
    assert.equal(
      stores.curriculumStore.readCourses().courses[0]!.currentChapterId,
      "ch_ui_1",
    );
    assert.equal(
      document
        .querySelector('[data-testid="workspace-chapter-ch_ui_1"]')
        ?.getAttribute("data-current"),
      "true",
    );
  });
});

describe("Courses workspace — spine and deep-link reveal", () => {
  it("jumps from the spine, expanding collapsed modules and revealing completed chapters", async () => {
    resetCurriculum();
    seedCourse({
      chapters: 100,
      groups: true,
      completed: [50],
      currentOrder: 1,
    });
    installRouteFetch();
    const scrolled: string[] = [];
    const proto = dom.window.HTMLElement.prototype as unknown as {
      scrollIntoView?: (options?: unknown) => void;
    };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.getAttribute("data-testid") ?? "");
    };
    try {
      await mountNode(wrapApp(<CoursesWorkspace initialCurriculum={null} />));
      await flush();
      await clickEl('[data-testid="workspace-chapter-group-toggle-1"]');
      assert.equal(
        document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]'),
        null,
      );
      await clickEl('[data-testid="chapter-spine-ch_ui_1"]');
      for (let index = 0; index < 4; index += 1) await flush();
      assert.ok(
        document.querySelector('[data-testid="workspace-chapter-ch_ui_1"]'),
        "the collapsed module is expanded for the jump",
      );
      assert.equal(scrolled.at(-1), "workspace-chapter-ch_ui_1");

      assert.equal(
        document.querySelector('[data-testid="workspace-chapter-ch_ui_50"]'),
        null,
      );
      await clickEl('[data-testid="chapter-spine-ch_ui_50"]');
      for (let index = 0; index < 4; index += 1) await flush();
      const row50 = document.querySelector(
        '[data-testid="workspace-chapter-ch_ui_50"]',
      );
      assert.ok(row50, "a completed target is revealed behind Show completed");
      assert.equal(row50?.getAttribute("data-located"), "true");
      assert.equal(scrolled.at(-1), "workspace-chapter-ch_ui_50");
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it("reveals a completed deep-linked chapter and marks it located", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3, completed: [2] });
    installRouteFetch();
    const scrolled: string[] = [];
    const proto = dom.window.HTMLElement.prototype as unknown as {
      scrollIntoView?: (options?: unknown) => void;
    };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.getAttribute("data-testid") ?? "");
    };
    try {
      await mountNode(
        wrapApp(
          <CoursesWorkspace
            initialCurriculum={null}
            initialCourseId="course_ui"
            initialChapterId="ch_ui_2"
          />,
        ),
      );
      for (let index = 0; index < 4; index += 1) await flush();
      const row = document.querySelector(
        '[data-testid="workspace-chapter-ch_ui_2"]',
      );
      assert.ok(row);
      assert.equal(row?.getAttribute("data-located"), "true");
      assert.ok(scrolled.includes("workspace-chapter-ch_ui_2"));
      assert.equal(
        stores.curriculumStore
          .readCourses()
          .chapters.find((chapter) => chapter.chapterId === "ch_ui_2")
          ?.completedAt,
        "2026-12-01T00:00:00.000Z",
      );
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it("follows a warm chapter link to the exact row within the same course", async () => {
    resetCurriculum();
    seedCourse({ chapters: 3 });
    installRouteFetch();
    const scrolled: string[] = [];
    const proto = dom.window.HTMLElement.prototype as unknown as {
      scrollIntoView?: (options?: unknown) => void;
    };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.getAttribute("data-testid") ?? "");
    };
    try {
      await mountNode(
        wrapApp(
          <CoursesWorkspace
            initialCurriculum={null}
            initialCourseId="course_ui"
            initialChapterId="ch_ui_1"
          />,
        ),
      );
      for (let index = 0; index < 4; index += 1) await flush();
      assert.equal(scrolled.at(-1), "workspace-chapter-ch_ui_1");

      await act(async () => {
        root!.render(
          wrapApp(
            <CoursesWorkspace
              initialCurriculum={null}
              initialCourseId="course_ui"
              initialChapterId="ch_ui_2"
            />,
          ),
        );
      });
      for (let index = 0; index < 4; index += 1) await flush();
      assert.equal(scrolled.at(-1), "workspace-chapter-ch_ui_2");
      assert.equal(
        document
          .querySelector('[data-testid="workspace-chapter-ch_ui_2"]')
          ?.getAttribute("data-located"),
        "true",
      );
      assert.equal(
        document
          .querySelector('[data-testid="workspace-chapter-ch_ui_1"]')
          ?.getAttribute("data-located"),
        null,
      );
    } finally {
      proto.scrollIntoView = original;
    }
  });
});

describe("Courses workspace — refresh coalescing and races", () => {
  it("coalesces same-tick curriculum, queue and chat invalidations into one refresh", async () => {
    resetCurriculum();
    seedCourse({ chapters: 1 });
    installRouteFetch();
    const innerFetch = globalThis.fetch;
    let curriculumCalls = 0;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (
        String(input).split("?")[0] === "/api/curriculum" &&
        (init?.method ?? "GET").toUpperCase() === "GET"
      ) {
        curriculumCalls += 1;
      }
      return innerFetch(input, init);
    }) as typeof fetch;
    const listeners = new Map<string, Array<(data: string) => void>>();
    const source = {
      close() {},
      onOpen() {},
      onEvent(name: string, callback: (data: string) => void) {
        const existing = listeners.get(name) ?? [];
        existing.push(callback);
        listeners.set(name, existing);
      },
    };
    await mountNode(
      wrapApp(<CoursesWorkspace initialCurriculum={null} />, [], () => source),
    );
    await flush();
    assert.equal(curriculumCalls, 1, "the mount refresh runs once");
    curriculumCalls = 0;

    await act(async () => {
      for (const name of [
        "curriculum-changed",
        "queue-changed",
        "chats-changed",
      ]) {
        for (const callback of listeners.get(name) ?? []) callback("{}");
      }
    });
    await flush();
    await flush();
    assert.equal(
      curriculumCalls,
      1,
      "same-tick invalidations coalesce into one workspace refresh",
    );
  });

  it("keeps the newest refresh when an older response resolves later", async () => {
    resetCurriculum();
    seedCourse({ chapters: 1 });
    installRouteFetch();
    const baseOverview = (await (await curriculumRoute.GET()).json()) as {
      courses: Array<Record<string, unknown>>;
    } & Record<string, unknown>;
    const innerFetch = globalThis.fetch;
    let calls = 0;
    const pending: Array<{ resolve: (response: Response) => void }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (
        String(input).split("?")[0] === "/api/curriculum" &&
        (init?.method ?? "GET").toUpperCase() === "GET"
      ) {
        calls += 1;
        if (calls > 1) {
          return new Promise<Response>((resolve) => {
            pending.push({ resolve });
          });
        }
      }
      return innerFetch(input, init);
    }) as typeof fetch;
    const listeners = new Map<string, Array<(data: string) => void>>();
    const source = {
      close() {},
      onOpen() {},
      onEvent(name: string, callback: (data: string) => void) {
        const existing = listeners.get(name) ?? [];
        existing.push(callback);
        listeners.set(name, existing);
      },
    };
    await mountNode(
      wrapApp(<CoursesWorkspace initialCurriculum={null} />, [], () => source),
    );
    await flush();

    await act(async () => {
      for (const callback of listeners.get("curriculum-changed") ?? []) {
        callback("{}");
      }
    });
    await flush();
    assert.equal(pending.length, 1);

    await act(async () => {
      for (const callback of listeners.get("queue-changed") ?? []) {
        callback("{}");
      }
    });
    await flush();
    assert.equal(pending.length, 2);

    const newer = {
      ...baseOverview,
      courses: baseOverview.courses.map((course) => ({
        ...course,
        title: "Newer Course",
      })),
    };
    await act(async () => {
      pending[1]!.resolve(Response.json(newer));
      await Promise.resolve();
    });
    await flush();
    assert.ok(document.body.textContent?.includes("Newer Course"));

    const older = {
      ...baseOverview,
      courses: baseOverview.courses.map((course) => ({
        ...course,
        title: "Older Course",
      })),
    };
    await act(async () => {
      pending[0]!.resolve(Response.json(older));
      await Promise.resolve();
    });
    await flush();
    assert.ok(
      document.body.textContent?.includes("Newer Course"),
      "the newest response stays on screen",
    );
    assert.equal(
      document.body.textContent?.includes("Older Course"),
      false,
      "a stale response cannot overwrite newer truth",
    );
  });
});
