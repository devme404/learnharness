/**
 * Course materials server contract (F1).
 *
 * Uses the isolated LH_DATA_DIR, a synthetic course and a temp material
 * directory. Personal System responses are mocked at fetch, so no real
 * service, credential or profile is touched.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-materials-"));
process.env.LH_DATA_DIR = path.join(TMP, "data");
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");
// Explicit synthetic Personal System endpoint; fetch is mocked in these tests.
process.env.PERSONAL_SYSTEM_PORT ??= "9";

const { stores } = await import("../src/server/stores.ts");
const {
  listCourseMaterials,
  materialChapter,
  readMaterial,
  resolveMaterialSelection,
} = await import("../src/server/course-materials.ts");

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function seedCourse(materialDirectory: string, canvasCourseId = "93085") {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "term_f1",
        name: "F1",
        startDate: "2030-01-01",
        endDate: "2030-06-01",
        active: true,
      },
    ],
    courses: [
      {
        courseId: "course_f1",
        termId: "term_f1",
        title: "Probability",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        currentChapterId: "ch_f1",
        canvasCourseId,
        materialDirectory,
      },
    ],
    chapters: [
      {
        chapterId: "ch_f1",
        courseId: "course_f1",
        order: 1,
        title: "Expectation",
        materializationStatus: "skeleton",
        nodeIds: [],
      },
    ],
    milestones: [],
    constraints: [],
  });
}

function mockPs(routes: Record<string, () => Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const key = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "").split("?")[0]!;
    const route = routes[key];
    return route
      ? route()
      : Response.json({ error: "not found" }, { status: 404 });
  }) as typeof fetch;
}

describe("course materials", () => {
  it("groups PS files, valid MinerU metadata, insights and local files", async () => {
    const directory = path.join(TMP, "materials");
    fs.mkdirSync(path.join(directory, "notes"), { recursive: true });
    fs.writeFileSync(path.join(directory, "notes", "a.md"), "# A");
    fs.writeFileSync(path.join(directory, ".hidden.md"), "# hidden");
    fs.writeFileSync(
      path.join(directory, "empty.bin"),
      new Uint8Array([0, 1, 2]),
    );
    fs.symlinkSync(
      path.join(directory, "notes", "a.md"),
      path.join(directory, "link.md"),
    );
    seedCourse(directory);
    mockPs({
      "/api/courses/93085/local-files": () =>
        Response.json({
          items: {
            "7": {
              path: "notes/a.md",
              name: "a.md",
              verified: true,
              matched_by: "manifest",
            },
          },
          files: [],
          inventory_truncated: false,
          mineru: {
            "notes/a.md": {
              parsedAt: "2026-12-03T00:00:00Z",
              pageCount: 2,
              sourceSha256: "a".repeat(64),
              markdownSha256: "b".repeat(64),
              tier: "standard",
            },
          },
        }),
      "/api/courses/93085/insights": () =>
        Response.json({
          items: [
            {
              stem: "lecture-1",
              chapter: "Lecture 1",
              covered_chapters: [{ knowledge_points: ["mean"] }],
            },
          ],
          next_offset: null,
          errors: [],
        }),
    });
    const list = await listCourseMaterials("course_f1");
    assert.equal(list.course.canvasCourseId, "93085");
    assert.equal(list.personalSystem.status, "ready");
    assert.deepEqual(
      list.personalSystem.items.map((item) => [item.title, item.verified]),
      [["a.md", true]],
    );
    assert.deepEqual(
      list.personalSystem.mineru.map((item) => item.kind),
      ["mineru"],
    );
    assert.equal(list.insights.status, "ready");
    assert.equal(list.insights.items[0]?.kind, "insight");
    assert.equal(list.local.status, "ready");
    assert.deepEqual(
      list.local.items.map((item) => item.relativePath),
      ["empty.bin", "notes/a.md"],
      "hidden files and symlinks are skipped",
    );
  });

  it("keeps local reading available when Personal System is down and rejects unsafe paths", async () => {
    const directory = path.join(TMP, "offline");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "notes.txt"), "hello materials");
    seedCourse(directory);
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const list = await listCourseMaterials("course_f1");
    assert.equal(list.personalSystem.status, "unavailable");
    assert.equal(list.insights.status, "unavailable");
    assert.equal(list.local.status, "ready");
    const local = list.local.items[0]!;
    const read = await readMaterial("course_f1", "local_file", local.id);
    assert.equal(read.text, "hello materials");
    assert.equal(read.revision.length, 64);
    await assert.rejects(
      () =>
        readMaterial(
          "course_f1",
          "local_file",
          `local_file:${encodeURIComponent("../escape.txt")}`,
        ),
      /Unknown local material/,
    );
  });

  it("reads a verified MinerU result and rejects a changed selection", async () => {
    const directory = path.join(TMP, "mineru");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "notes.md"), "# Source");
    seedCourse(directory);
    mockPs({
      "/api/courses/93085/local-files": () =>
        Response.json({
          items: {
            "7": { path: "notes.md", name: "notes.md", verified: true },
          },
          files: [],
          inventory_truncated: false,
          mineru: {
            "notes.md": {
              parsedAt: "2026-12-03T00:00:00Z",
              pageCount: null,
              sourceSha256: "a".repeat(64),
              markdownSha256: "b".repeat(64),
              tier: "standard",
            },
          },
        }),
      "/api/courses/93085/mineru/notes.md": () =>
        Response.json({
          markdown: "# Parsed\n\nEvidence",
          pageCount: 4,
          parsedAt: "2026-12-03T00:00:00Z",
        }),
    });
    const read = await readMaterial(
      "course_f1",
      "mineru",
      `mineru:${encodeURIComponent("notes.md")}`,
    );
    assert.equal(read.text, "# Parsed\n\nEvidence");
    assert.equal(read.pageCount, 4);
    const snapshot = await resolveMaterialSelection("course_f1", {
      kind: "mineru",
      sourceId: `mineru:${encodeURIComponent("notes.md")}`,
      revision: read.revision,
      start: 0,
      end: 8,
      text: "# Parsed",
    });
    assert.equal(snapshot.text, "# Parsed");
    await assert.rejects(
      () =>
        resolveMaterialSelection("course_f1", {
          kind: "mineru",
          sourceId: `mineru:${encodeURIComponent("notes.md")}`,
          revision: "0".repeat(64),
          start: 0,
          end: 8,
          text: "# Parsed",
        }),
      /source changed/,
    );
  });

  it("rejects a chapter from another course", () => {
    const directory = path.join(TMP, "chapter");
    fs.mkdirSync(directory, { recursive: true });
    seedCourse(directory);
    assert.equal(materialChapter("course_f1", "ch_f1"), "ch_f1");
    assert.throws(
      () => materialChapter("course_f1", "other"),
      /Chapter not found/,
    );
  });
});

describe("PDF reading", () => {
  it("reads page text from a local PDF without applying the syllabus cap", async () => {
    const directory = path.join(TMP, "pdf");
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(
      path.join(import.meta.dirname, "fixtures", "sample-3page.pdf"),
      path.join(directory, "sample.pdf"),
    );
    seedCourse(directory);
    const list = await listCourseMaterials("course_f1");
    const item = list.local.items.find((entry) => entry.title === "sample.pdf");
    assert.ok(item);
    const read = await readMaterial("course_f1", "local_file", item.id);
    assert.equal(read.totalPages, 3);
    assert.equal(read.pages?.length, 3);
    assert.ok((read.text ?? "").trim().length > 0);
    const firstPage = read.pages![0]!;
    const selection = await resolveMaterialSelection("course_f1", {
      kind: "local_file",
      sourceId: item.id,
      revision: read.revision,
      start: firstPage.start,
      end: Math.max(
        firstPage.start + 1,
        Math.min(firstPage.end, firstPage.start + 5),
      ),
      text: read.text.slice(firstPage.start, firstPage.end).slice(0, 5),
    });
    assert.equal(selection.page, 1);
  });
});
