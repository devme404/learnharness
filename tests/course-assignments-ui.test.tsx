/**
 * Assignment association UI: pagination, explicit linking with chapters/kind/
 * date, user-triggered AI recommendation with manual fallback, source-change
 * resolution and unlinking. No internal ids are required from the learner.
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
Object.assign(globalThis, {
  window: dom.window,
  self: dom.window,
  document: dom.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
installModalDom(dom);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-associations-ui-"));
process.env.LH_DATA_DIR = path.join(TMP, "data");
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP, "xdg");

const { createRoot } = await import("react-dom/client");
const { CourseAssignments } =
  await import("../components/workspace/course-assignments.tsx");

const course = {
  courseId: "course_ui",
  termId: "term_ui",
  title: "Probability UI",
  memoryPoolId: "formal_derivation",
  lifecycle: "active",
  prerequisiteCourseIds: [],
  assessmentProfile: { formats: [] },
  targetRetentionBand: [0.8, 0.9],
  canvasCourseId: "93085",
} as never;
const chapters = [
  {
    chapterId: "ch1",
    courseId: "course_ui",
    order: 1,
    title: "Conditioning",
    materializationStatus: "materialized",
    nodeIds: ["n1"],
  },
  {
    chapterId: "ch2",
    courseId: "course_ui",
    order: 2,
    title: "Expectation",
    materializationStatus: "materialized",
    nodeIds: ["n2"],
  },
] as never;

const originalFetch = globalThis.fetch;
let root: import("react-dom/client").Root | null = null;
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
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function assignment(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    assignmentId: id,
    courseId: "93085",
    title: `Assignment ${id}`,
    dueAt: "2030-03-10T15:59:00.000Z",
    submitted: false,
    submissionState: "unsubmitted",
    submittedAt: null,
    availability: "available",
    actionState: "action_required",
    version: "v1",
    observedAt: "2030-03-05T00:00:00.000Z",
    missing: false,
    late: false,
    redoRequested: false,
    ...overrides,
  };
}

function discovery(overrides: Record<string, unknown> = {}) {
  return {
    status: "ready",
    courseId: "course_ui",
    canvasCourseId: "93085",
    observedAt: "2030-03-05T00:00:00.000Z",
    attemptedAt: "2030-03-05T00:00:00.000Z",
    complete: true,
    error: null,
    nextOffset: null,
    total: 0,
    candidates: [],
    milestones: [
      {
        milestoneId: "m_existing",
        title: "Midterm",
        kind: "exam",
        dueDate: "2030-03-12T04:00:00.000Z",
        chapterIds: ["ch1"],
        nodeIds: ["n1"],
      },
    ],
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitFor(check: () => boolean, label: string) {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (check()) return;
    await flush();
  }
  assert.ok(check(), label);
}

async function mount(props: {
  onChanged?: () => Promise<boolean | void>;
  onOpenMaterials?: () => void;
}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <CourseAssignments
        course={course}
        chapters={chapters}
        onChanged={props.onChanged ?? (async () => undefined)}
        onOpenMaterials={props.onOpenMaterials ?? (() => {})}
      />,
    );
  });
  await flush();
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

async function setValue(selector: string, value: string) {
  const element = document.querySelector<HTMLInputElement>(selector);
  assert.ok(element, `expected field ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

async function setSelectValue(selector: string, value: string) {
  const element = document.querySelector<HTMLSelectElement>(selector);
  assert.ok(element, `expected select ${selector}`);
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  assert.ok(key, "React props are attached to the select");
  const props = (element as unknown as Record<string, { onChange?: (event: { target: { value: string } }) => void }>)[key];
  await act(async () => {
    props!.onChange?.({ target: { value } });
  });
}

async function submit(selector: string) {
  const form = document.querySelector<HTMLElement>(selector);
  assert.ok(form, `expected form ${selector}`);
  await act(async () => {
    form.dispatchEvent(
      new dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  });
  await flush();
}

describe("course assignments UI", () => {
  it("distinguishes unbound, unavailable, incomplete, empty and ready states", async () => {
    let response = discovery({ status: "unbound", canvasCourseId: undefined, milestones: [] });
    globalThis.fetch = (async () => Response.json(response)) as typeof fetch;
    let openedMaterials = 0;
    await mount({ onOpenMaterials: () => (openedMaterials += 1) });
    await waitFor(() => Boolean(document.querySelector('[data-testid="associations-unbound"]')), "unbound state");
    await click('[data-testid="associations-unbound"] button');
    assert.equal(openedMaterials, 1);
    await act(async () => root?.unmount());
    root = null;
    host?.remove();

    response = discovery({ status: "source_unavailable", reason: "PS offline", milestones: [] });
    await mount({});
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="associations-source-unavailable"]')),
      "unavailable state",
    );
    assert.match(document.body.textContent ?? "", /PS offline/);
    await act(async () => root?.unmount());
    root = null;
    host?.remove();

    response = discovery({ status: "incomplete", complete: false, error: "partial sync" });
    await mount({});
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="associations-source-incomplete"]')),
      "incomplete state",
    );
    assert.match(document.body.textContent ?? "", /partial sync/);
    await act(async () => root?.unmount());
    root = null;
    host?.remove();

    response = discovery();
    await mount({});
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="associations-empty"]')),
      "empty state",
    );
    assert.match(document.body.textContent ?? "", /No assignments found/);
  });

  it("loads later pages and confirms a hand-picked new goal with chapters, kind and date", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const pages = new Map<number, Record<string, unknown>>([
      [
        0,
        discovery({
          nextOffset: 20,
          total: 21,
          candidates: [{ assignment: assignment("1") }],
        }),
      ],
      [
        20,
        discovery({
          candidates: [{ assignment: assignment("21", { title: "Later page lab" }) }],
        }),
      ],
    ]);
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body });
      if (url.startsWith("/api/learning/associations/confirm")) {
        return Response.json({
          ok: true,
          milestone: { milestoneId: "m_new", title: "Exam prep" },
          idempotent: false,
        });
      }
      if (url.startsWith("/api/learning/associations?")) {
        const offset = Number(new URL(url, "http://local").searchParams.get("offset"));
        return Response.json(
          offset === 0 && requests.filter((r) => r.url.includes("/associations?")).length > 1
            ? discovery({
                nextOffset: 20,
                total: 21,
                candidates: [
                  { assignment: assignment("1") },
                  {
                    assignment: assignment("21", { title: "Later page lab" }),
                    linkedMilestoneId: "m_existing",
                    linkState: "active",
                    sourceLink: {
                      sourceVersion: "v21",
                      sourceObservedAt: "2030-03-05T00:00:00.000Z",
                      officialDueAt: "2030-03-10T15:59:00.000Z",
                      submissionState: "unsubmitted",
                      state: "active",
                    },
                  },
                ],
              })
            : pages.get(offset)!,
        );
      }
      return Response.json({});
    }) as typeof fetch;

    let changed = 0;
    await mount({ onChanged: async () => { changed += 1; } });
    await waitFor(() => Boolean(document.querySelector('[data-testid="association-assignment-1"]')), "first page");
    await click('[data-testid="associations-load-more"]');
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="association-assignment-21"]')),
      "second page",
    );
    assert.match(document.body.textContent ?? "", /Later page lab/);
    assert.ok(requests.some((r) => r.url.includes("offset=20")));

    await click('[data-testid="association-link-21"]');
    await waitFor(() => Boolean(document.querySelector('[data-testid="association-form-21"]')), "link form");
    await click('[data-testid="association-mode-new-21"]');
    await setValue('[data-testid="association-title-21"]', "Exam prep");
    await setSelectValue('[data-testid="association-kind-21"]', "exam");
    await setValue('[data-testid="association-due-21"]', "2030-03-12");
    const chapter = document.querySelector<HTMLInputElement>(
      '[data-testid="association-chapter-21-ch2"]',
    );
    assert.ok(chapter);
    await act(async () => {
      chapter.click();
    });
    await submit('[data-testid="association-form-21"]');
    await waitFor(
      () => requests.some((r) => r.url.includes("/associations/confirm")),
      "confirm request",
    );
    const confirm = requests.find((r) => r.url.includes("/associations/confirm"));
    assert.deepEqual(confirm?.body, {
      courseId: "course_ui",
      assignmentId: "21",
      expectedSourceVersion: "v1",
      target: {
        mode: "new",
        title: "Exam prep",
        kind: "exam",
        dueDate: "2030-03-12T15:59:00.000Z",
        chapterIds: ["ch2"],
        nodeIds: [],
      },
    });
    assert.equal(changed, 1);
  });

  it("only calls the model on explicit request and never persists a cancelled recommendation", async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      if (url.startsWith("/api/learning/associations?")) {
        return Response.json(
          discovery({ candidates: [{ assignment: assignment("1") }] }),
        );
      }
      if (url.startsWith("/api/materials/course_ui/read")) {
        return Response.json({ text: "Conditioning notes for the assignment" });
      }
      if (url.startsWith("/api/materials/course_ui")) {
        return Response.json({
          course: { id: "course_ui", title: "Probability UI", chapters: [] },
          personalSystem: {
            status: "ready",
            items: [
              {
                id: "course_file:notes.md",
                kind: "course_file",
                title: "notes.md",
              },
            ],
            mineru: [],
            truncated: false,
          },
          insights: { status: "ready", items: [], nextOffset: null, errors: [] },
          local: { status: "unconfigured", items: [], nextOffset: null, truncated: false },
        });
      }
      if (url.startsWith("/api/learning/associations/recommend")) {
        return Response.json({
          status: "ready",
          candidates: [
            {
              title: "Conditioning refresh",
              kind: "quiz",
              chapterIds: ["ch1"],
              nodeIds: ["n1"],
              reason: "matches the selected notes",
            },
          ],
          rejected: [],
        });
      }
      if (url.startsWith("/api/learning/associations/confirm")) {
        return Response.json({
          ok: true,
          milestone: { milestoneId: "m_rec", title: "Conditioning refresh" },
          idempotent: false,
        });
      }
      return Response.json({});
    }) as typeof fetch;

    await mount({});
    await waitFor(() => Boolean(document.querySelector('[data-testid="association-link-1"]')), "assignment row");
    await click('[data-testid="association-link-1"]');
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="association-form-1"]')),
      "link form",
    );
    await click('[data-testid="association-mode-new-1"]');
    await click('[data-testid="association-materials-toggle-1"]');
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="association-material-1-course_file:notes.md"]')),
      "material option",
    );
    assert.equal(
      requests.filter((r) => r.url.includes("/recommend")).length,
      0,
      "opening materials does not call the model",
    );
    const material = document.querySelector<HTMLInputElement>(
      '[data-testid="association-material-1-course_file:notes.md"]',
    );
    assert.ok(material);
    await act(async () => {
      material.click();
    });
    await click('[data-testid="association-recommend-1"]');
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="association-recommendation-1"]')),
      "recommendation",
    );
    assert.equal(
      requests.filter((r) => r.url.includes("/associations/confirm")).length,
      0,
      "preview does not persist",
    );
    await click('[data-testid="association-use-recommendation-1-0"]');
    const title = document.querySelector<HTMLInputElement>('[data-testid="association-title-1"]');
    assert.equal(title?.value, "Conditioning refresh");
    const chapter = document.querySelector<HTMLInputElement>(
      '[data-testid="association-chapter-1-ch1"]',
    );
    assert.equal(chapter?.checked, true);
    await click('[data-testid="association-cancel-recommendation-1"]');
    await click('[data-testid="association-cancel-form-1"]');
    assert.equal(
      requests.filter((r) => r.url.includes("/associations/confirm")).length,
      0,
      "cancel leaves no association",
    );

    // Without a model, manual selection still works.
    await click('[data-testid="association-link-1"]');
    await click('[data-testid="association-mode-new-1"]');
    await setValue('[data-testid="association-title-1"]', "Manual goal");
    await setValue('[data-testid="association-due-1"]', "2030-03-11");
    const manualChapter = document.querySelector<HTMLInputElement>(
      '[data-testid="association-chapter-1-ch1"]',
    );
    assert.ok(manualChapter);
    await act(async () => {
      manualChapter.click();
    });
    await submit('[data-testid="association-form-1"]');
    await waitFor(
      () => requests.some((r) => r.url.includes("/associations/confirm")),
      "manual confirm",
    );
  });

  it("links an existing course goal and unlinks an active association", async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    let linked = false;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      if (url.startsWith("/api/learning/associations/confirm")) {
        linked = true;
        return Response.json({
          ok: true,
          milestone: { milestoneId: "m_existing", title: "Midterm" },
          idempotent: false,
        });
      }
      if (url.startsWith("/api/learning/associations/unlink")) {
        linked = false;
        return Response.json({ ok: true, removed: true });
      }
      if (url.startsWith("/api/learning/associations?")) {
        return Response.json(
          discovery({
            candidates: [
              {
                assignment: assignment("1"),
                ...(linked
                  ? {
                      linkedMilestoneId: "m_existing",
                      linkState: "active",
                      sourceLink: {
                        sourceVersion: "v1",
                        sourceObservedAt: "2030-03-05T00:00:00.000Z",
                        officialDueAt: "2030-03-10T15:59:00.000Z",
                        submissionState: "unsubmitted",
                        state: "active",
                      },
                    }
                  : {}),
              },
            ],
          }),
        );
      }
      return Response.json({});
    }) as typeof fetch;

    await mount({});
    await waitFor(() => Boolean(document.querySelector('[data-testid="association-link-1"]')), "unlinked row");
    await click('[data-testid="association-link-1"]');
    await waitFor(() => Boolean(document.querySelector('[data-testid="association-form-1"]')), "form");
    await setSelectValue('[data-testid="association-existing-1"]', "m_existing");
    await submit('[data-testid="association-form-1"]');
    await waitFor(
      () => requests.some((r) => r.url.includes("/associations/confirm")),
      "existing confirm",
    );
    const confirm = requests.find((r) => r.url.includes("/associations/confirm"));
    assert.deepEqual(confirm?.body, {
      courseId: "course_ui",
      assignmentId: "1",
      expectedSourceVersion: "v1",
      target: { mode: "existing", milestoneId: "m_existing" },
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="association-unlink-1"]')),
      "active linked row",
    );
    await click('[data-testid="association-unlink-1"]');
    await waitFor(
      () => requests.some((r) => r.url.includes("/associations/unlink")),
      "unlink request",
    );
    const unlink = requests.find((r) => r.url.includes("/associations/unlink"));
    assert.deepEqual(unlink?.body, {
      courseId: "course_ui",
      assignmentId: "1",
    });
  });

  it("shows pending source changes with old/new values and sends explicit decisions", async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      if (url.startsWith("/api/learning/associations?")) {
        return Response.json(
          discovery({
            candidates: [
              {
                assignment: assignment("1", { version: "v2" }),
                linkedMilestoneId: "m_existing",
                linkState: "paused",
                sourceLink: {
                  sourceVersion: "v1",
                  sourceObservedAt: "2030-03-05T00:00:00.000Z",
                  officialDueAt: "2030-03-10T15:59:00.000Z",
                  submissionState: "unsubmitted",
                  state: "paused",
                  pendingChange: {
                    kind: "due_changed",
                    sourceVersion: "v2",
                    officialDueAt: "2030-03-08T15:59:00.000Z",
                    submissionState: "unsubmitted",
                    observedAt: "2030-03-05T02:00:00.000Z",
                    detectedAt: "2030-03-05T02:30:00.000Z",
                  },
                },
              },
            ],
          }),
        );
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    await mount({});
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="association-pending-1"]')),
      "pending change",
    );
    const pending = document.querySelector('[data-testid="association-pending-1"]');
    assert.match(pending?.textContent ?? "", /Official due date changed/);
    assert.match(pending?.textContent ?? "", /unsubmitted/);
    await click('[data-testid="association-align-1"]');
    await waitFor(
      () => requests.some((r) => r.url.includes("/associations/resolve")),
      "resolve request",
    );
    const resolve = requests.find((r) => r.url.includes("/associations/resolve"));
    assert.deepEqual(resolve?.body, {
      courseId: "course_ui",
      assignmentId: "1",
      expectedSourceVersion: "v2",
      decision: "align_plan",
    });
  });
});
