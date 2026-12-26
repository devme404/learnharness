/**
 * Personal System source adapter (B2/F1).
 *
 * Dtudy reads fixed GET endpoints on the loopback service and projects the
 * minimum a course page needs. These tests pin the per-course local-file
 * contract, metadata-only MinerU projection and "unavailable is not empty".
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

// Explicit synthetic Personal System endpoint; fetch is mocked in every test.
process.env.PERSONAL_SYSTEM_PORT ??= "9";

const {
  readCourseFileBytes,
  readCourseInsights,
  readCourseLocalFiles,
  readCourseMineru,
  readCourseSource,
  readCourseSourceCatalog,
  readPsStudyBudget,
} = await import("../src/server/personal-system.ts");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mock(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const path = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "");
    const route = routes[path.split("?")[0]!];
    return route
      ? route()
      : Response.json({ error: "not found" }, { status: 404 });
  }) as typeof fetch;
  return calls;
}

describe("course source adapter", () => {
  it("projects the catalogue and filters by name, code or exact id", async () => {
    const calls = mock({
      "/api/courses": () =>
        Response.json({
          items: [
            {
              course: {
                id: "93085",
                name: "Probability Theory",
                course_code: "MATH1207",
                term: { name: "Fall 2026" },
              },
              directory: "/home/owner/materials/math",
            },
            { course: { id: "101", name: "Signals", course_code: "EE2303" } },
            {
              course: {
                id: "102",
                name: "Signals Lab",
                course_code: "EST2303",
              },
            },
            { course: { id: "103" } },
          ],
        }),
    });

    const all = await readCourseSourceCatalog();
    assert.equal(all.status, "ready");
    assert.deepEqual(
      all.items.map((course) => course.id),
      ["93085", "101", "102"],
    );
    assert.equal(all.items[0]!.code, "MATH1207");
    assert.equal(all.items[0]!.term, "Fall 2026");
    assert.equal(all.items[0]!.directory, "/home/owner/materials/math");

    const code = await readCourseSourceCatalog("ee2303");
    assert.deepEqual(
      code.items.map((course) => course.id),
      ["101"],
      "EE2303 and EST2303 stay distinct",
    );
    const byId = await readCourseSourceCatalog("93085");
    assert.equal(byId.items.length, 1);
    assert.equal(
      calls.every((url) => url.startsWith("http://127.0.0.1:")),
      true,
    );
  });

  it("reports an unreachable or failing service as unavailable, never empty", async () => {
    globalThis.fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch;
    const offline = await readCourseSourceCatalog();
    assert.equal(offline.status, "unavailable");
    assert.deepEqual(offline.items, []);
    assert.match(offline.reason ?? "", /unreachable/);

    mock({
      "/api/courses": () => Response.json({ error: "boom" }, { status: 503 }),
    });
    const failing = await readCourseSourceCatalog();
    assert.equal(failing.status, "unavailable");
    assert.match(failing.reason ?? "", /503/);

    mock({ "/api/courses": () => Response.json({ items: "not-a-list" }) });
    const malformed = await readCourseSourceCatalog();
    assert.equal(malformed.status, "ready");
    assert.deepEqual(malformed.items, []);
  });

  it("reads one exact course for the binding confirmation", async () => {
    mock({
      "/api/courses/93085": () =>
        Response.json({
          course: {
            id: "93085",
            name: "Probability Theory",
            course_code: "MATH1207",
          },
        }),
    });
    const found = await readCourseSource("93085");
    assert.equal(found.status, "ready");
    assert.equal(found.course?.code, "MATH1207");
    const missing = await readCourseSource("999");
    assert.equal(missing.status, "unavailable");
  });

  it("projects paged insights with knowledge points and next offset", async () => {
    const calls = mock({
      "/api/courses/93085/insights": () =>
        Response.json({
          items: [
            {
              stem: "lecture-01",
              course_id: "93085",
              chapter: "Expectation",
              lecture_date: "2026-12-01",
              lecture_type: "lecture",
              freshness: "fresh",
              covered_chapters: [
                {
                  chapter: "Expectation",
                  knowledge_points: ["mean", "variance"],
                },
              ],
            },
            { chapter: "no stem" },
          ],
          next_offset: 20,
          errors: [{ file: "bad.insights.json", error: "ValueError" }],
        }),
    });
    const page = await readCourseInsights("93085", 0);
    assert.equal(page.status, "ready");
    assert.equal(page.nextOffset, 20);
    assert.deepEqual(page.errors, ["bad.insights.json: ValueError"]);
    assert.deepEqual(page.items, [
      {
        stem: "lecture-01",
        courseId: "93085",
        chapter: "Expectation",
        lectureDate: "2026-12-01",
        lectureType: "lecture",
        freshness: "fresh",
        knowledgePoints: ["mean", "variance"],
      },
    ]);
    assert.match(calls[0]!, /\/insights\?offset=0&limit=20$/);
  });

  it("merges per-course bound items and local files without inventing verification", async () => {
    const calls = mock({
      "/api/courses/93085/local-files": () =>
        Response.json({
          items: {
            "7": {
              path: "01-Lectures/Lecture 1.pdf",
              name: "Lecture 1.pdf",
              verified: true,
              matched_by: "manifest",
            },
            "8": {
              path: "02-Books/Reading.pdf",
              name: "Reading.pdf",
              folder: "02-Books",
              size_bytes: 120,
              modified_at: "2026-12-01T00:00:00Z",
              matched_canvas: "8",
              verified: false,
              matched_by: "name",
            },
          },
          files: [
            {
              path: "01-Lectures/Lecture 1.pdf",
              name: "Lecture 1.pdf",
              folder: "01-Lectures",
              size_bytes: 999,
              modified_at: "2026-12-02T00:00:00Z",
              matched_canvas: "7",
            },
            {
              path: "03-Assignments/Set 1.pdf",
              name: "Set 1.pdf",
              folder: "03-Assignments",
              size_bytes: 50,
              modified_at: "2026-11-01T00:00:00Z",
              matched_canvas: null,
            },
          ],
          inventory_truncated: true,
          mineru: {
            "01-Lectures/Lecture 1.pdf": {
              parsedAt: "2026-12-03T00:00:00Z",
              pageCount: 12,
              sourceSha256: "a".repeat(64),
              markdownSha256: "b".repeat(64),
              tier: "standard",
            },
          },
        }),
    });
    const listing = await readCourseLocalFiles("93085");
    assert.equal(listing.status, "ready");
    assert.equal(listing.truncated, true);
    assert.deepEqual(
      listing.items.map((item) => [
        item.path,
        item.verified,
        item.mineru?.pageCount ?? null,
      ]),
      [
        ["01-Lectures/Lecture 1.pdf", true, 12],
        ["02-Books/Reading.pdf", false, null],
        ["03-Assignments/Set 1.pdf", false, null],
      ],
    );
    assert.match(calls[0]!, /\/api\/courses\/93085\/local-files$/);
  });

  it("returns metadata-only MinerU and distinguishes missing, conflict and unavailable", async () => {
    mock({
      "/api/courses/93085/mineru/01-Lectures/Lecture%201.pdf": () =>
        Response.json({
          markdown: "# Complete",
          pageCount: 3,
          parsedAt: "2026-12-03T00:00:00Z",
          sourceSha256: "a".repeat(64),
        }),
    });
    const ready = await readCourseMineru("93085", "01-Lectures/Lecture 1.pdf");
    assert.equal(ready.status, "ready");
    assert.equal(ready.markdown, "# Complete");
    assert.equal(ready.pageCount, 3);

    mock({});
    assert.equal(
      (await readCourseMineru("93085", "missing.pdf")).status,
      "missing",
    );

    mock({
      "/api/courses/93085/mineru/changed.pdf": () =>
        Response.json({ error: "source changed" }, { status: 409 }),
    });
    assert.equal(
      (await readCourseMineru("93085", "changed.pdf")).status,
      "conflict",
    );
  });

  it("reads Personal System study minutes and never reports failure as zero", async () => {
    mock({
      "/api/learning/study-budget": () =>
        Response.json({
          date: "2030-03-05",
          minutes: 0,
          intervals: [],
          taskIds: [],
        }),
    });
    const zero = await readPsStudyBudget("2030-03-05");
    assert.equal(zero.status, "ready");
    assert.equal(zero.minutes, 0);
    assert.deepEqual(zero.taskIds, []);

    globalThis.fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch;
    const offline = await readPsStudyBudget("2030-03-05");
    assert.equal(offline.status, "unavailable");
    assert.equal(offline.minutes, undefined);
    assert.match(offline.reason ?? "", /unreachable/);

    mock({
      "/api/learning/study-budget": () =>
        Response.json({
          date: "2030-03-05",
          minutes: 90,
          intervals: [{ taskId: "a", start: "14:00", end: "15:30", minutes: 90 }],
          taskIds: ["a"],
        }),
    });
    const ready = await readPsStudyBudget("2030-03-05");
    assert.equal(ready.status, "ready");
    assert.equal(ready.minutes, 90);
    assert.deepEqual(ready.intervals, [
      { taskId: "a", start: "14:00", end: "15:30", minutes: 90 },
    ]);
  });

  it("reads course file bytes through the fixed loopback path", async () => {
    mock({
      "/api/courses/93085/local-file/01-Lectures/Lecture%201.pdf": () =>
        new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { "content-type": "application/pdf" },
        }),
    });
    const bytes = await readCourseFileBytes(
      "93085",
      "01-Lectures/Lecture 1.pdf",
    );
    assert.equal(bytes.status, "ready");
    assert.deepEqual([...bytes.bytes!], [37, 80, 68, 70]);
    assert.equal(bytes.contentType, "application/pdf");
  });
});
