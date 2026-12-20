/**
 * Same-day failed teach-check lesson gaps.
 * Synthetic isolated fixtures; no real learner data.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lesson-gaps-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { clearDailyExtension } = await import("../src/server/daily-extension.ts");
const { clearExplicitBudget } = await import("../src/server/daily-budget.ts");
const {
  clearDailyExternalCoverageDismissals,
} = await import("../src/server/external-coverage-dismissals.ts");
const { encodeActivityReference, learningDateIso } = await import(
  "../src/core/index.ts"
);

const NOW_MS = Date.parse("2030-04-20T02:00:00.000Z");

function scopedNode(id: string, courseId: string) {
  return {
    id,
    canonicalKey: id,
    name: id,
    statement: `Statement ${id}`,
    courseIds: [courseId],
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

function seedCourse(courseId: string, nodeIds: string[]) {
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
        courseId,
        termId: "t1",
        title: `Course ${courseId}`,
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
      },
    ],
    chapters: nodeIds.map((nodeId, index) => ({
      chapterId: `ch_${courseId}_${index + 1}`,
      courseId,
      order: index + 1,
      title: `Chapter ${index + 1}`,
      materializationStatus: "materialized",
      nodeIds: [nodeId],
    })),
    milestones: [],
    constraints: [],
  });
  for (const nodeId of nodeIds) {
    stores.graphStore.appendScopedNode(scopedNode(nodeId, courseId));
  }
}

function todayRef(courseId: string, nodeId: string) {
  return encodeActivityReference({
    date: learningDateIso(NOW_MS),
    courseId,
    itemId: `q:new_encode:${nodeId}`,
  });
}

function completedLesson(
  courseId: string,
  nodeId: string,
  title: string,
  itemId = `q:new_encode:${nodeId}`,
) {
  const ref = encodeActivityReference({
    date: learningDateIso(NOW_MS),
    courseId,
    itemId,
  });
  const chat = stores.chatStore.createChat(
    title,
    "teach",
    { courseId },
    ref,
  );
  stores.chatStore.setChatCompleted(
    chat.id,
    new Date(NOW_MS - 30_000).toISOString(),
  );
  return chat;
}

function failedTeachCheck(
  eventId: string,
  courseId: string,
  nodeId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    eventId,
    timestamp: new Date(NOW_MS - 60_000).toISOString(),
    courseId,
    sourceKind: "teach_check" as const,
    nodeId,
    status: "failed" as const,
    errorKind: "structural" as const,
    tierEvaluated: 1 as const,
    directAttempt: true,
    hintRung: 0 as const,
    ...overrides,
  };
}

beforeEach(() => {
  clearDailyExtension();
  clearExplicitBudget();
  clearDailyExternalCoverageDismissals();
});

after(async () => {
  clearDailyExtension();
  clearExplicitBudget();
  clearDailyExternalCoverageDismissals();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("today lesson gaps for failed teach checks", () => {
  it("returns only completed same-day formal new_encode lessons with a substantive session-scoped failed teach check", async () => {
    const courseId = "course_lesson_gaps";
    const nodeIds = [
      "n_failed",
      "n_no_evidence",
      "n_active",
      "n_careless",
      "n_practice_fail",
      "n_wrong_course",
      "n_other_session",
      "n_not_new_encode",
    ];
    seedCourse(courseId, nodeIds);

    const failed = completedLesson(
      courseId,
      "n_failed",
      "Failed Laplace lesson",
    );
    completedLesson(courseId, "n_no_evidence", "No evidence lesson");

    const active = stores.chatStore.createChat(
      "Active lesson",
      "teach",
      { courseId },
      todayRef(courseId, "n_active"),
    );
    const careless = completedLesson(
      courseId,
      "n_careless",
      "Careless lesson",
    );
    const practiceFail = completedLesson(
      courseId,
      "n_practice_fail",
      "Practice failure lesson",
    );
    const wrongCourse = completedLesson(
      courseId,
      "n_wrong_course",
      "Wrong course event lesson",
    );
    const otherSession = completedLesson(
      courseId,
      "n_other_session",
      "Other session event lesson",
    );
    const notNewEncode = completedLesson(
      courseId,
      "n_not_new_encode",
      "Review lesson",
      "q:practice_interleave:n_not_new_encode",
    );

    stores.epistemicStore.appendEvents([
      failedTeachCheck(`${failed.id}:call_fail:n_failed`, courseId, "n_failed"),
      failedTeachCheck(`${active.id}:call_fail:n_active`, courseId, "n_active"),
      failedTeachCheck(
        `${careless.id}:call_fail:n_careless`,
        courseId,
        "n_careless",
        { errorKind: "careless" },
      ),
      failedTeachCheck(
        `${practiceFail.id}:call_fail:n_practice_fail`,
        courseId,
        "n_practice_fail",
        { sourceKind: "practice" },
      ),
      failedTeachCheck(
        `${wrongCourse.id}:call_fail:n_wrong_course`,
        "course_other",
        "n_wrong_course",
      ),
      failedTeachCheck(
        `${otherSession.id}:other_change:n_other_session`,
        courseId,
        "n_other_session",
        { eventId: `someone_else:call_fail:n_other_session` },
      ),
      failedTeachCheck(
        `${notNewEncode.id}:call_fail:n_not_new_encode`,
        courseId,
        "n_not_new_encode",
      ),
    ]);

    const queue = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });

    assert.deepEqual(queue.lessonGaps, [
      {
        courseId,
        nodeId: "n_failed",
        chatId: failed.id,
        title: "Failed Laplace lesson",
      },
    ]);
    assert.ok(
      !queue.items.some(
        (item) =>
          item.actionKind === "new_encode" && item.nodeId === "n_failed",
      ),
      "the failed target is still not repeated as a new task today",
    );
  });

  it("clears after a later independent pass but ignores a regime-bypassed non-pass", async () => {
    const courseId = "course_lesson_gap_clear";
    seedCourse(courseId, ["n_clear", "n_bypass"]);

    const clearChat = completedLesson(courseId, "n_clear", "Cleared lesson");
    const bypassChat = completedLesson(courseId, "n_bypass", "Bypass lesson");
    stores.epistemicStore.appendEvents([
      failedTeachCheck(`${clearChat.id}:call_fail:n_clear`, courseId, "n_clear"),
      failedTeachCheck(`${bypassChat.id}:call_fail:n_bypass`, courseId, "n_bypass"),
    ]);

    const before = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      before.lessonGaps
        ?.filter((gap) => gap.courseId === courseId)
        .map((gap) => gap.nodeId)
        .sort(),
      ["n_bypass", "n_clear"],
    );

    stores.epistemicStore.appendEvents([
      {
        eventId: "pass_clear_independent",
        timestamp: new Date(NOW_MS - 10_000).toISOString(),
        courseId,
        sourceKind: "practice",
        nodeId: "n_clear",
        status: "demonstrated",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
      },
      {
        eventId: "pass_bypass_not_independent",
        timestamp: new Date(NOW_MS - 10_000).toISOString(),
        courseId,
        sourceKind: "practice",
        nodeId: "n_bypass",
        status: "demonstrated",
        errorKind: "regime_bypassed",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
      },
    ]);

    const after = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      after.lessonGaps
        ?.filter((gap) => gap.courseId === courseId)
        .map((gap) => ({ nodeId: gap.nodeId, chatId: gap.chatId })),
      [{ nodeId: "n_bypass", chatId: bypassChat.id }],
      "independent pass clears the prompt; regime-bypassed demonstration does not",
    );
  });
});
