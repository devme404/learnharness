/**
 * Locked follow-on teaching forecast for spare minutes after today's queue.
 * Synthetic isolated fixtures only; no real learner data.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-queue-continuation-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { buildQueueContinuation } = await import(
  "../src/server/queue-continuation.ts"
);
const { clearDailyExtension } = await import("../src/server/daily-extension.ts");
const { clearExplicitBudget } = await import("../src/server/daily-budget.ts");
const {
  clearDailyExternalCoverageDismissals,
} = await import("../src/server/external-coverage-dismissals.ts");
const {
  createInitialDerivedNodeState,
  solveDailyQueue,
} = await import("../src/core/index.ts");

const NOW_MS = Date.parse("2030-04-10T02:00:00.000Z");

function scopedNode(id: string, courseId: string, name = id) {
  return {
    id,
    canonicalKey: id,
    name,
    statement: `Statement ${name}`,
    courseIds: [courseId],
    nodeRole: "concept" as const,
    bearer: { kind: "abstract_formal" as const, entity: "test" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle" as const,
    repTags: ["symbolic"],
    surfaceTerms: [{ term: name, lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  };
}

interface SeedChapter {
  chapterId: string;
  title?: string;
  nodeIds: string[];
  materializationStatus?: "skeleton" | "queued" | "materialized" | "skipped";
  estimatedMinutes?: number;
  prerequisiteChapterIds?: string[];
}

function seedCourses(
  courses: Array<{
    courseId: string;
    title?: string;
    chapters: SeedChapter[];
  }>,
  constraints: unknown[] = [],
) {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "t1",
        name: "Term",
        startDate: "2030-01-01",
        endDate: "2030-12-31",
        active: true,
      },
    ],
    courses: courses.map((course) => ({
      courseId: course.courseId,
      termId: "t1",
      title: course.title ?? `Course ${course.courseId}`,
      memoryPoolId: "formal_derivation",
      lifecycle: "active",
      prerequisiteCourseIds: [],
      assessmentProfile: { formats: [] },
      targetRetentionBand: [0.8, 0.9],
    })),
    chapters: courses.flatMap((course) =>
      course.chapters.map((chapter, index) => ({
        chapterId: chapter.chapterId,
        courseId: course.courseId,
        order: index + 1,
        title: chapter.title ?? `Chapter ${index + 1}`,
        materializationStatus: chapter.materializationStatus ?? "materialized",
        estimatedMinutes: chapter.estimatedMinutes ?? 15,
        nodeIds: chapter.nodeIds,
        ...(chapter.prerequisiteChapterIds
          ? { prerequisiteChapterIds: chapter.prerequisiteChapterIds }
          : {}),
      })),
    ),
    milestones: [],
    constraints: constraints as never[],
  });
  const seen = new Set<string>();
  for (const course of courses) {
    for (const chapter of course.chapters) {
      for (const nodeId of chapter.nodeIds) {
        if (seen.has(nodeId)) continue;
        seen.add(nodeId);
        stores.graphStore.appendScopedNode(scopedNode(nodeId, course.courseId));
      }
    }
  }
}

function seedSingleChapterPerNode(
  courseId: string,
  nodeIds: string[],
  overrides: {
    chapterPrefix?: string;
    titlePrefix?: string;
    materializationStatus?: SeedChapter["materializationStatus"];
    estimatedMinutes?: number;
  } = {},
) {
  seedCourses([
    {
      courseId,
      chapters: nodeIds.map((nodeId, index) => ({
        chapterId: `${overrides.chapterPrefix ?? "ch"}_${index + 1}`,
        title: `${overrides.titlePrefix ?? "Chapter"} ${index + 1}`,
        nodeIds: [nodeId],
        ...(overrides.materializationStatus
          ? { materializationStatus: overrides.materializationStatus }
          : {}),
        ...(overrides.estimatedMinutes !== undefined
          ? { estimatedMinutes: overrides.estimatedMinutes }
          : {}),
      })),
    },
  ]);
}

beforeEach(() => {
  clearDailyExtension();
  clearExplicitBudget();
  clearDailyExternalCoverageDismissals();
});

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("today continuation forecast", () => {
  it("forecasts locked follow-on teaching in chapter order without mutating actionable items or persisted state", async () => {
    seedSingleChapterPerNode("course_cont", ["n1", "n2", "n3"]);

    const stateBefore = structuredClone(
      stores.curriculumStore.readState(),
    );
    const eventsBefore = structuredClone(stores.epistemicStore.readEvents());
    const graphBefore = structuredClone(stores.graphStore.readScopedNodes());

    const queue = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });

    assert.deepEqual(
      queue.items.map((item) => item.nodeId),
      ["n1"],
      "today's actionable queue still teaches only the earliest uncovered chapter",
    );
    assert.equal(queue.totalMinutes, 15);
    assert.equal(queue.remainingMinutes, 45);
    assert.ok(queue.continuation);
    assert.deepEqual(
      queue.continuation!.items.map((item) => item.nodeId),
      ["n2", "n3"],
    );
    assert.equal(queue.continuation!.totalMinutes, 30);
    assert.equal(queue.continuation!.unallocatedMinutes, 15);
    assert.equal(queue.continuation!.items[0]!.unlockAfter, "Chapter 1");
    assert.equal(queue.continuation!.items[1]!.unlockAfter, "Chapter 2");
    assert.ok(
      queue.continuation!.blockers.some((blocker) =>
        blocker.includes("No more materialized follow-on lessons"),
      ),
    );
    assert.equal(
      queue.continuation!.totalMinutes +
        queue.continuation!.unallocatedMinutes,
      queue.remainingMinutes,
    );
    assert.equal(
      queue.continuation!.totalMinutes,
      queue.continuation!.items.reduce(
        (sum, item) => sum + item.estimatedMinutes,
        0,
      ),
    );

    assert.deepEqual(stores.curriculumStore.readState(), stateBefore);
    assert.deepEqual(stores.epistemicStore.readEvents(), eventsBefore);
    assert.deepEqual(stores.graphStore.readScopedNodes(), graphBefore);
  });

  it("fills spare time across multiple rounds and remains fair across courses without duplicates", async () => {
    seedCourses([
      {
        courseId: "course_a",
        chapters: ["a1", "a2", "a3"].map((nodeId, index) => ({
          chapterId: `a_ch${index + 1}`,
          title: `A Chapter ${index + 1}`,
          nodeIds: [nodeId],
        })),
      },
      {
        courseId: "course_b",
        chapters: ["b1", "b2", "b3"].map((nodeId, index) => ({
          chapterId: `b_ch${index + 1}`,
          title: `B Chapter ${index + 1}`,
          nodeIds: [nodeId],
        })),
      },
    ]);

    const queue = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 90,
      onBeforeQueueRead: () => {},
    });

    assert.deepEqual(
      queue.items.map((item) => item.nodeId).sort(),
      ["a1", "b1"],
    );
    const continuation = queue.continuation!;
    const nodeIds = continuation.items.map((item) => item.nodeId);
    assert.deepEqual([...nodeIds].sort(), ["a2", "a3", "b2", "b3"]);
    assert.equal(new Set(nodeIds).size, nodeIds.length);
    assert.equal(continuation.totalMinutes, 60);
    assert.equal(continuation.unallocatedMinutes, 0);
    assert.ok(
      nodeIds.slice(0, 2).some((id) => id.startsWith("a")) &&
        nodeIds.slice(0, 2).some((id) => id.startsWith("b")),
      "first forecast round advances each course fairly",
    );
  });

  it("can fill at least 165 of 180 minutes over bounded multi-round forecasts", async () => {
    const nodeIds = Array.from({ length: 12 }, (_, index) => `n${index + 1}`);
    seedSingleChapterPerNode("course_long", nodeIds);

    const queue = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 180,
      onBeforeQueueRead: () => {},
    });

    const totalPlanned = queue.totalMinutes + (queue.continuation?.totalMinutes ?? 0);
    assert.ok(
      totalPlanned >= 165,
      `expected >=165 planned of 180, got ${totalPlanned}`,
    );
    assert.equal(totalPlanned, 180);
    assert.equal(
      queue.continuation!.items.length,
      11,
      "all follow-on materialized chapters are forecast without duplicates",
    );
  });

  it("preserves course minute caps and reports a blocker for unused time", async () => {
    seedSingleChapterPerNode("course_capped", ["c1", "c2", "c3"]);
    // Rewrite with an active course cap.
    const state = stores.curriculumStore.readState();
    stores.curriculumStore.writeState({
      ...state,
      constraints: [
        {
          id: "cap_course",
          kind: "course_cap",
          courseId: "course_capped",
          maxMinutesPerDay: 30,
          active: true,
          createdAt: "2030-03-01T00:00:00.000Z",
        },
      ] as never[],
    });

    const queue = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 90,
      onBeforeQueueRead: () => {},
    });

    assert.deepEqual(
      queue.items.map((item) => item.nodeId),
      ["c1"],
    );
    assert.deepEqual(
      queue.continuation!.items.map((item) => item.nodeId),
      ["c2"],
      "forecast respects the remaining course cap",
    );
    assert.equal(queue.continuation!.totalMinutes, 15);
    assert.equal(queue.continuation!.unallocatedMinutes, 60);
    assert.ok(
      queue.continuation!.blockers.some((blocker) =>
        blocker.includes("course cap") && blocker.includes("Course course_capped"),
      ),
    );
  });

  it("keeps unmaterialized chapters as plain blockers instead of advancing into them", async () => {
    seedCourses([
      {
        courseId: "course_skeleton",
        chapters: [
          {
            chapterId: "ch_ready",
            title: "Ready Chapter",
            nodeIds: ["s1"],
          },
          {
            chapterId: "ch_skeleton",
            title: "Skeleton Chapter",
            nodeIds: ["s2"],
            materializationStatus: "skeleton",
          },
        ],
      },
    ]);

    const queue = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });

    assert.deepEqual(
      queue.items.map((item) => item.nodeId),
      ["s1"],
    );
    assert.deepEqual(queue.continuation!.items, []);
    assert.equal(queue.continuation!.totalMinutes, 0);
    assert.equal(queue.continuation!.unallocatedMinutes, 45);
    assert.ok(
      queue.continuation!.blockers.some((blocker) =>
        blocker.includes('"Skeleton Chapter" is not materialized yet'),
      ),
    );
  });
});

describe("continuation planning pure helpers", () => {
  it("accounts for prerequisite warmup minutes and preserves deferred lessons", () => {
    const nodes = [
      scopedNode("old", "course_warm"),
      scopedNode("ready", "course_warm"),
      scopedNode("next", "course_warm"),
      scopedNode("deferred", "course_warm"),
    ];
    const chapters = [
      {
        chapterId: "ch1",
        courseId: "course_warm",
        order: 1,
        title: "First Chapter",
        materializationStatus: "materialized" as const,
        estimatedMinutes: 15,
        nodeIds: ["ready"],
      },
      {
        chapterId: "ch2",
        courseId: "course_warm",
        order: 2,
        title: "Second Chapter",
        materializationStatus: "materialized" as const,
        estimatedMinutes: 30,
        nodeIds: ["next", "deferred"],
        prerequisiteChapterIds: ["ch1"],
      },
    ];
    const courses = [
      {
        courseId: "course_warm",
        termId: "t1",
        title: "Warmup Course",
        memoryPoolId: "formal_derivation" as const,
        lifecycle: "active" as const,
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.5, 0.9] as [number, number],
      },
    ];
    const oldState = createInitialDerivedNodeState("old");
    const states = new Map([
      [
        "old",
        {
          ...oldState,
          grounding: "derived_once" as const,
          tier: 1 as const,
          regimeVerified: true,
          fsrs: {
            ...oldState.fsrs,
            due: NOW_MS + 30 * 86_400_000,
            stability: 1,
            difficulty: 5,
            lastAnchorMs: NOW_MS - 6 * 86_400_000,
            reps: 1,
            state: 2 as const,
          },
        },
      ],
    ]);
    const chains = [
      { id: "chain_old_next", premises: ["old"], conclusion: "next" },
    ];
    const input = {
      nodes,
      chains,
      states,
      courseStates: { course_warm: states },
      courses,
      chapters,
      constraints: [],
      deferredNodeIdsByCourse: { course_warm: ["deferred"] },
      budgetMinutes: 60,
      usedMinutes: 0,
      nowMs: NOW_MS,
    };
    const result = solveDailyQueue(input);
    assert.deepEqual(
      result.items.map((item) => item.nodeId),
      ["ready"],
      "only chapter one's ready lesson is actionable today",
    );

    const continuation = buildQueueContinuation({ input, result });
    assert.deepEqual(
      continuation.items.map((item) => item.nodeId),
      ["next"],
      "deferred lesson is excluded and forecast does not invent it",
    );
    assert.equal(
      continuation.items[0]!.estimatedMinutes,
      20,
      "5-minute prerequisite warmup is included in the conditional step cost",
    );
    assert.equal(continuation.items[0]!.unlockAfter, "First Chapter");
    assert.equal(continuation.totalMinutes, 20);
    assert.equal(continuation.unallocatedMinutes, 25);
  });

  it("re-evaluates a fresh queue when learner state changes", async () => {
    seedSingleChapterPerNode("course_fresh", ["f1", "f2", "f3"]);
    const first = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      first.continuation!.items.map((item) => item.nodeId),
      ["f2", "f3"],
    );

    await stores.epistemicStore.appendEvents([
      {
        eventId: "evt_f1_demo",
        timestamp: new Date(NOW_MS).toISOString(),
        courseId: "course_fresh",
        sourceKind: "teach_check",
        nodeId: "f1",
        status: "demonstrated",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
      },
    ]);

    const second = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      second.items.map((item) => item.nodeId),
      ["f2"],
      "persisted demonstration changes the actionable queue",
    );
    assert.ok(
      second.continuation!.items.every((item) => item.nodeId !== "f1"),
      "previous ready lesson is not repeated as continuation",
    );
  });
});
