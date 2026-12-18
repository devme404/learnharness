/**
 * Read-only chapter progress route and course-scoped replay isolation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chapter-progress-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { stores } = await import("../src/server/stores.ts");
const route = await import("../app/api/curriculum/progress/route.ts");

function node(id: string, courseIds: string[]) {
  return {
    id,
    canonicalKey: id,
    name: id,
    statement: `Statement ${id}`,
    courseIds,
    nodeRole: "concept" as const,
    bearer: { kind: "abstract_formal" as const, entity: "entity" },
    regime: [] as string[],
    corePolarity: "positive",
    kliType: "principle" as const,
    repTags: [] as string[],
    surfaceTerms: [],
    aliases: [] as string[],
    provenance: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    enrichmentStatus: "complete" as const,
  };
}

before(() => {
  stores.curriculumStore.writeState({
    terms: [],
    courses: [
      {
        courseId: "course_a",
        title: "Course A",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
      },
      {
        courseId: "course_b",
        title: "Course B",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
      },
    ],
    chapters: [
      {
        chapterId: "ch_a",
        courseId: "course_a",
        order: 1,
        title: "A1",
        materializationStatus: "materialized",
        nodeIds: ["n_shared", "n_a"],
      },
      {
        chapterId: "ch_b",
        courseId: "course_b",
        order: 1,
        title: "B1",
        materializationStatus: "materialized",
        nodeIds: ["n_shared", "n_b"],
      },
    ],
    milestones: [],
    constraints: [],
  });
  stores.graphStore.appendScopedNode(node("n_shared", ["course_a", "course_b"]));
  stores.graphStore.appendScopedNode(node("n_a", ["course_a"]));
  stores.graphStore.appendScopedNode(node("n_b", ["course_b"]));
  stores.epistemicStore.appendEvents([
    {
      eventId: "ev_a_shared",
      timestamp: "2026-12-02T00:00:00.000Z",
      courseId: "course_a",
      sourceKind: "practice",
      nodeId: "n_shared",
      status: "demonstrated",
      tierEvaluated: 2,
      directAttempt: true,
      hintRung: 0,
    },
    {
      eventId: "ev_a_lecture",
      timestamp: "2026-12-02T00:00:00.000Z",
      courseId: "course_a",
      sourceKind: "external_sync",
      nodeId: "n_a",
      status: "slipped",
      tierEvaluated: 0,
      directAttempt: false,
      hintRung: 0,
    },
  ]);
});

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("GET /api/curriculum/progress", () => {
  it("projects evidence counts with course-scoped state isolation and never writes", async () => {
    const beforeEvents = stores.epistemicStore.readEvents().length;
    const beforeCourses = stores.curriculumStore.readState();

    const aRes = await route.GET(
      new Request("http://localhost/api/curriculum/progress?courseId=course_a"),
    );
    const a = (await aRes.json()) as {
      courseId: string;
      chapters: Record<string, Record<string, unknown>>;
    };
    assert.equal(aRes.status, 200);
    assert.equal(a.courseId, "course_a");
    assert.equal(a.chapters.ch_a!.totalNodes, 2);
    assert.equal(a.chapters.ch_a!.demonstratedNodes, 1);
    assert.equal(a.chapters.ch_a!.externallyCoveredOnlyNodes, 1);
    assert.equal(a.chapters.ch_a!.readyToMarkDone, false);
    assert.equal(a.chapters.ch_b, undefined);

    const bRes = await route.GET(
      new Request("http://localhost/api/curriculum/progress?courseId=course_b"),
    );
    const b = (await bRes.json()) as {
      chapters: Record<string, Record<string, unknown>>;
    };
    assert.equal(b.chapters.ch_b!.demonstratedNodes, 0);
    assert.equal(b.chapters.ch_b!.unseenNodes, 2);
    assert.equal(
      b.chapters.ch_b!.demonstratedNodes,
      0,
      "course A evidence on the shared node must not leak into course B",
    );

    assert.equal(stores.epistemicStore.readEvents().length, beforeEvents);
    const afterCourses = stores.curriculumStore.readState();
    assert.deepEqual(afterCourses, beforeCourses);
  });
});
