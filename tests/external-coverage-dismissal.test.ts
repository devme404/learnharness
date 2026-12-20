/**
 * Lecture-coverage "Not covered" is a same-day prompt dismissal only.
 * Synthetic isolated fixtures; no curriculum, ledger or graph writes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-coverage-dismissal-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  getTodayQueue,
  confirmExternalChapter,
} = await import("../src/server/queue-service.ts");
const {
  readDailyExternalCoverageDismissals,
  clearDailyExternalCoverageDismissals,
} = await import("../src/server/external-coverage-dismissals.ts");
const { clearDailyExtension } = await import("../src/server/daily-extension.ts");
const { clearExplicitBudget } = await import("../src/server/daily-budget.ts");
const { learningDateIso } = await import("../src/core/learning-date.ts");
const externalConfirmRoute =
  await import("../app/api/queue/external-confirm/route.ts");

const COURSE_ID = "course_coverage";
const CHAPTER_A = "ch_coverage_a";
const CHAPTER_B = "ch_coverage_b";
const NODE_A = "n_coverage_a";
const NODE_B = "n_coverage_b";
const DAY1_MS = Date.parse("2030-04-10T15:30:00.000Z"); // Apr 10 23:30 Shanghai
const DAY2_MS = Date.parse("2030-04-10T16:30:00.000Z"); // Apr 11 00:30 Shanghai

function scopedNode(id: string) {
  return {
    id,
    canonicalKey: id,
    name: id,
    statement: `Statement ${id}`,
    courseIds: [COURSE_ID],
    nodeRole: "concept" as const,
    bearer: { kind: "abstract_formal" as const, entity: "test" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle" as const,
    repTags: ["symbolic"],
    surfaceTerms: [{ term: id, lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  };
}

function seedCourse() {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "t1",
        name: "Term",
        startDate: "2030-01-01",
        endDate: "2030-12-31",
        active: true,
        dailyBudgetMinutes: 60,
      },
    ],
    courses: [
      {
        courseId: COURSE_ID,
        termId: "t1",
        title: "Coverage Course",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
      },
    ],
    chapters: [
      {
        chapterId: CHAPTER_A,
        courseId: COURSE_ID,
        order: 1,
        title: "Lecture A",
        targetDate: "2030-04-12",
        materializationStatus: "materialized",
        nodeIds: [NODE_A],
      },
      {
        chapterId: CHAPTER_B,
        courseId: COURSE_ID,
        order: 2,
        title: "Lecture B",
        targetDate: "2030-04-12",
        materializationStatus: "materialized",
        nodeIds: [NODE_B],
      },
    ],
    milestones: [],
    constraints: [],
  });
  stores.graphStore.appendScopedNode(scopedNode(NODE_A));
  stores.graphStore.appendScopedNode(scopedNode(NODE_B));
}

beforeEach(() => {
  clearDailyExternalCoverageDismissals();
  clearDailyExtension();
  clearExplicitBudget();
});

after(async () => {
  clearDailyExternalCoverageDismissals();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("lecture coverage Not covered dismissal", () => {
  it("suppresses only that chapter's prompt today, keeps other prompts and teaching, and returns next Shanghai day", async () => {
    seedCourse();

    const initial = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      initial.externalSyncPrompt?.pendingChapters
        .map((chapter) => chapter.chapterId)
        .sort(),
      [CHAPTER_A, CHAPTER_B],
    );
    const initialTeachingNodeIds = initial.items.map((item) => item.nodeId);
    assert.ok(initialTeachingNodeIds.includes(NODE_A));

    const curriculumBefore = stores.curriculumStore.readState();
    const eventsBefore = stores.epistemicStore.readEvents();
    const chatsBefore = stores.chatStore.listChats();
    const graphBefore = stores.graphStore.readScopedNodes();
    const originalWriteCourses = stores.curriculumStore.writeCourses;
    let courseWrites = 0;
    stores.curriculumStore.writeCourses = (...args) => {
      courseWrites += 1;
      return originalWriteCourses(...args);
    };

    try {
      const skipped = await confirmExternalChapter({
        chapterId: CHAPTER_A,
        action: "skip",
        nowIso: new Date(DAY1_MS).toISOString(),
      });
      assert.equal(skipped.ok, true);
      assert.equal(skipped.action, "skip");
      assert.equal(skipped.appendedEvents, 0);
      assert.deepEqual(skipped.updatedNodeIds, []);
      assert.equal(courseWrites, 0, "skip never writes curriculum");
    } finally {
      stores.curriculumStore.writeCourses = originalWriteCourses;
    }

    assert.deepEqual(readDailyExternalCoverageDismissals(DAY1_MS), {
      date: learningDateIso(DAY1_MS),
      chapterIds: [CHAPTER_A],
    });
    assert.deepEqual(stores.curriculumStore.readState(), curriculumBefore);
    assert.deepEqual(stores.epistemicStore.readEvents(), eventsBefore);
    assert.deepEqual(stores.chatStore.listChats(), chatsBefore);
    assert.deepEqual(stores.graphStore.readScopedNodes(), graphBefore);
    const chapterA = stores.curriculumStore
      .readCourses()
      .chapters.find((chapter) => chapter.chapterId === CHAPTER_A);
    assert.equal(chapterA?.materializationStatus, "materialized");
    assert.equal(chapterA?.externallyCoveredAt, undefined);

    const sameDayAfterA = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      sameDayAfterA.externalSyncPrompt?.pendingChapters.map(
        (chapter) => chapter.chapterId,
      ),
      [CHAPTER_B],
      "only the dismissed chapter prompt is hidden; reload keeps the suppression",
    );
    assert.deepEqual(
      sameDayAfterA.items.map((item) => item.nodeId),
      initialTeachingNodeIds,
      "dismissing the prompt leaves today's teaching untouched",
    );

    const deferred = await confirmExternalChapter({
      chapterId: CHAPTER_B,
      action: "defer",
      nowIso: new Date(DAY1_MS).toISOString(),
    });
    assert.equal(deferred.action, "defer");
    assert.equal(deferred.appendedEvents, 0);
    assert.deepEqual(readDailyExternalCoverageDismissals(DAY1_MS)?.chapterIds, [
      CHAPTER_A,
    ]);
    const sameDayAfterDefer = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      sameDayAfterDefer.externalSyncPrompt?.pendingChapters.map(
        (chapter) => chapter.chapterId,
      ),
      [CHAPTER_B],
      "defer keeps the prompt visible and records nothing",
    );

    await confirmExternalChapter({
      chapterId: CHAPTER_B,
      action: "skip",
      nowIso: new Date(DAY1_MS).toISOString(),
    });
    assert.deepEqual(
      readDailyExternalCoverageDismissals(DAY1_MS)?.chapterIds,
      [CHAPTER_A, CHAPTER_B],
      "a later dismissal preserves chapters hidden earlier the same day",
    );
    const sameDayAfterBoth = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(sameDayAfterBoth.externalSyncPrompt, null);
    assert.deepEqual(
      sameDayAfterBoth.items.map((item) => item.nodeId),
      initialTeachingNodeIds,
      "teaching stays unaffected after every prompt is hidden",
    );

    const nextDay = await getTodayQueue({
      nowMs: DAY2_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      nextDay.externalSyncPrompt?.pendingChapters
        .map((chapter) => chapter.chapterId)
        .sort(),
      [CHAPTER_A, CHAPTER_B],
      "dismissals expire at Shanghai midnight and prompts return after restart",
    );
  });

  it("serializes concurrent same-day dismissals without losing earlier chapter ids", async () => {
    seedCourse();
    await Promise.all([
      confirmExternalChapter({
        chapterId: CHAPTER_A,
        action: "skip",
        nowIso: new Date(DAY1_MS).toISOString(),
      }),
      confirmExternalChapter({
        chapterId: CHAPTER_B,
        action: "skip",
        nowIso: new Date(DAY1_MS).toISOString(),
      }),
    ]);
    assert.deepEqual(
      readDailyExternalCoverageDismissals(DAY1_MS)?.chapterIds.slice().sort(),
      [CHAPTER_A, CHAPTER_B],
    );
  });

  it("keeps the legacy POST skip action compatible without writing curriculum or ledger", async () => {
    seedCourse();
    const curriculumBefore = stores.curriculumStore.readState();
    const eventsBefore = stores.epistemicStore.readEvents();
    const response = await externalConfirmRoute.POST(
      new Request("http://localhost/api/queue/external-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chapterId: CHAPTER_A, action: "skip" }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      chapterId: string;
      action: string;
      appendedEvents: number;
      updatedNodeIds: string[];
    };
    assert.deepEqual(body, {
      ok: true,
      chapterId: CHAPTER_A,
      courseId: COURSE_ID,
      action: "skip",
      updatedNodeIds: [],
      appendedEvents: 0,
    });
    assert.deepEqual(stores.curriculumStore.readState(), curriculumBefore);
    assert.deepEqual(stores.epistemicStore.readEvents(), eventsBefore);
  });
});
