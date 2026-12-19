/**
 * Today learning-summary duration calibration from explicitly measured
 * learner-submitted practice timing (never session timestamps/wall clock).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-timing-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { PATHS } = await import("../config.ts");
const { stores } = await import("../src/server/stores.ts");
const {
  computeLearningSummary,
  refreshLearningSummary,
  readLearningSummary,
} = await import("../src/server/learning-summary.ts");
const { encodeActivityReference } = await import("../src/core/learning-activity.ts");
const { groupStudyBlocks } = await import("../src/core/study-blocks.ts");
const { updatePracticeTimingStore } = await import("../src/store/practice-timing.ts");
import type { CourseLifecycle } from "../src/core/contracts.ts";
import type { QueueItem } from "../src/core/scheduler/daily-queue.ts";

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");
const DATE = "2030-03-05";

const createdChats: string[] = [];

function seedCourses(
  courses: Array<{ courseId: string; title?: string; lifecycle?: CourseLifecycle }>,
): void {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "t1",
        name: "Term",
        startDate: "2030-01-01",
        endDate: "2030-06-01",
        active: true,
        dailyBudgetMinutes: 60,
      },
    ],
    courses: courses.map((course) => ({
      courseId: course.courseId,
      termId: "t1",
      title: course.title ?? course.courseId,
      memoryPoolId: "formal_derivation" as const,
      lifecycle: course.lifecycle ?? "active",
      prerequisiteCourseIds: [],
      assessmentProfile: { formats: [] },
      targetRetentionBand: [0.8, 0.9] as [number, number],
    })),
    chapters: [],
    milestones: [],
    constraints: [],
  });
}

function makeActivity(options: {
  idPrefix: string;
  courseId: string;
  itemId: string;
  budgetMinutes?: number;
  completedAt?: string;
  kind?: "practice" | "teach";
  title?: string;
  activityRef?: string;
}): ReturnType<typeof stores.chatStore.createChat> {
  const activityRef =
    options.activityRef ??
    encodeActivityReference({
      date: DATE,
      courseId: options.courseId,
      itemId: options.itemId,
    });
  const chat = stores.chatStore.createChat(
    options.title ?? `${options.idPrefix} activity`,
    options.kind ?? "practice",
    {
      courseId: options.courseId,
      ...(options.budgetMinutes !== undefined
        ? { budgetMinutes: options.budgetMinutes }
        : {}),
    },
    activityRef,
  );
  createdChats.push(chat.id);
  if (options.completedAt) {
    stores.chatStore.setChatCompleted(chat.id, options.completedAt);
  }
  return chat;
}

function setTiming(
  chatId: string,
  records: Array<{ problemCallId: string; activeMs: number; submitted: boolean }>,
): void {
  for (const record of records) updatePracticeTimingStore(chatId, record);
}

function submittedMinutes(chatId: string, minutes: number, problemCallId = "call_p1"): void {
  setTiming(chatId, [
    { problemCallId, activeMs: Math.round(minutes * 60_000), submitted: true },
  ]);
}

afterEach(() => {
  for (const id of createdChats.splice(0)) stores.chatStore.deleteChat(id);
  fs.rmSync(path.join(PATHS.data, "practice-timing"), {
    recursive: true,
    force: true,
  });
});

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("learning summary manual timing calibration", () => {
  it("calibrates completed queue activities from submitted active timing without changing activity durations", async () => {
    seedCourses([{ courseId: "course_timing", title: "Timing" }]);
    for (let index = 1; index <= 5; index += 1) {
      const chat = makeActivity({
        idPrefix: `timed-${index}`,
        courseId: "course_timing",
        itemId: `q:new_encode:n${index}`,
        budgetMinutes: 20,
        completedAt: `2030-03-05T0${index}:00:00.000Z`,
        kind: "teach",
      });
      if (index === 1) {
        // Multiple measured questions accumulate into one activity sample.
        setTiming(chat.id, [
          { problemCallId: "call_p1", activeMs: 12 * 60_000, submitted: true },
          { problemCallId: "call_p2", activeMs: 18 * 60_000, submitted: true },
        ]);
      } else {
        submittedMinutes(chat.id, 30, `call_p${index}`);
      }
    }

    const summary = await computeLearningSummary(NOW_MS);
    assert.equal(summary.completedActivities?.length, 5);
    for (const activity of summary.completedActivities ?? []) {
      assert.equal(activity.durationMinutes, null);
      assert.equal(activity.durationSource, null);
    }
    const calibration = summary.durationCalibration!;
    assert.equal(calibration.status, "calibrated");
    assert.equal(calibration.sampleCount, 5);
    assert.equal(calibration.missingCount, 0);
    assert.equal(calibration.groups.length, 1);
    const group = calibration.groups[0]!;
    assert.equal(group.courseId, "course_timing");
    assert.equal(group.activityType, "new_encode");
    assert.equal(group.status, "calibrated");
    assert.equal(group.sampleCount, 5);
    assert.equal(group.missingCount, 0);
    assert.equal(group.meanEstimatedMinutes, 20);
    assert.equal(group.meanActualMinutes, 30);
    assert.equal(group.biasMinutes, 10);

    await refreshLearningSummary(NOW_MS);
    const read = readLearningSummary(NOW_MS);
    assert.equal(read.status, "current");
    assert.equal(read.summary?.durationCalibration?.status, "calibrated");
    assert.equal(read.summary?.durationCalibration?.groups[0]?.biasMinutes, 10);
  });

  it("requires positive budget and all submitted timing, and excludes paused, incomplete, synthetic and duplicate topics", async () => {
    seedCourses([
      { courseId: "course_filters", title: "Filters" },
      { courseId: "course_paused", title: "Paused", lifecycle: "paused" },
    ]);

    // Newest duplicate topic wins and counts once.
    const newer = makeActivity({
      idPrefix: "duplicate-new",
      courseId: "course_filters",
      itemId: "q:review_recall:dup",
      budgetMinutes: 10,
      completedAt: "2030-03-05T05:00:00.000Z",
    });
    submittedMinutes(newer.id, 16);
    const older = makeActivity({
      idPrefix: "duplicate-old",
      courseId: "course_filters",
      itemId: "q:review_recall:dup",
      budgetMinutes: 10,
      completedAt: "2030-03-05T04:00:00.000Z",
    });
    submittedMinutes(older.id, 4);

    // Unsubmitted timer (paused/unfinished measurement) => missing sample.
    const unsubmitted = makeActivity({
      idPrefix: "unsubmitted",
      courseId: "course_filters",
      itemId: "q:review_recall:unsubmitted",
      budgetMinutes: 10,
      completedAt: "2030-03-05T03:00:00.000Z",
    });
    setTiming(unsubmitted.id, [
      { problemCallId: "call_p1", activeMs: 20 * 60_000, submitted: false },
    ]);

    // One measured question plus one unfinished question => not all measured.
    const partial = makeActivity({
      idPrefix: "partial",
      courseId: "course_filters",
      itemId: "q:review_recall:partial",
      budgetMinutes: 10,
      completedAt: "2030-03-05T03:10:00.000Z",
    });
    setTiming(partial.id, [
      { problemCallId: "call_p1", activeMs: 5 * 60_000, submitted: true },
      { problemCallId: "call_p2", activeMs: 5 * 60_000, submitted: false },
    ]);

    // Non-positive budget is not an estimate.
    const zeroBudget = makeActivity({
      idPrefix: "zero-budget",
      courseId: "course_filters",
      itemId: "q:review_recall:zero",
      budgetMinutes: 0,
      completedAt: "2030-03-05T03:20:00.000Z",
    });
    submittedMinutes(zeroBudget.id, 5);

    // Completed with positive budget but no timer rows => missing sample.
    makeActivity({
      idPrefix: "untimed",
      courseId: "course_filters",
      itemId: "q:review_recall:untimed",
      budgetMinutes: 10,
      completedAt: "2030-03-05T03:30:00.000Z",
    });

    // In-progress activity is excluded (not a completed summary).
    const inProgress = makeActivity({
      idPrefix: "active",
      courseId: "course_filters",
      itemId: "q:review_recall:active",
      budgetMinutes: 10,
    });
    submittedMinutes(inProgress.id, 8);

    // Paused course is excluded even with complete timing.
    const paused = makeActivity({
      idPrefix: "paused-course",
      courseId: "course_paused",
      itemId: "q:review_recall:paused",
      budgetMinutes: 10,
      completedAt: "2030-03-05T03:40:00.000Z",
    });
    submittedMinutes(paused.id, 9);

    // Synthetic sessions are excluded.
    const synthetic = makeActivity({
      idPrefix: "synthetic",
      courseId: "course_filters",
      itemId: "q:review_recall:synthetic_topic",
      budgetMinutes: 10,
      completedAt: "2030-03-05T03:50:00.000Z",
      title: "Synthetic practice fixture",
    });
    submittedMinutes(synthetic.id, 7);

    // Synthetic problem timing is excluded.
    const syntheticTiming = makeActivity({
      idPrefix: "synthetic-timing",
      courseId: "course_filters",
      itemId: "q:review_recall:synthetic_call",
      budgetMinutes: 10,
      completedAt: "2030-03-05T03:55:00.000Z",
    });
    submittedMinutes(syntheticTiming.id, 7, "call_synthetic_1");

    const summary = await computeLearningSummary(NOW_MS);
    const calibration = summary.durationCalibration!;
    assert.equal(calibration.status, "insufficient_data");
    assert.equal(calibration.sampleCount, 1);
    assert.equal(calibration.missingCount, 4);
    assert.equal(calibration.groups.length, 1);
    const group = calibration.groups[0]!;
    assert.equal(group.courseId, "course_filters");
    assert.equal(group.activityType, "review_recall");
    assert.equal(group.sampleCount, 1);
    assert.equal(group.missingCount, 4);
    assert.equal(group.status, "insufficient_data");
    assert.equal(group.meanEstimatedMinutes, null);
    assert.equal(group.meanActualMinutes, null);
    assert.equal(group.biasMinutes, null);
    assert.equal(
      calibration.groups.some((candidate) => candidate.courseId === "course_paused"),
      false,
      "paused courses never produce calibration samples",
    );
  });

  it("skips grouped study-block refs for calibration while preserving their activity summaries", async () => {
    seedCourses([{ courseId: "course_group", title: "Grouped" }]);
    const base = {
      nodeId: "g1",
      courseId: "course_group",
      chapterId: "ch1",
      phase: "interleave_practice" as const,
      expectedReadinessGain: 1,
      priorityScore: 1,
      retrievability: 0.5,
      milestoneIds: [],
      reasons: [],
    };
    const grouped = groupStudyBlocks([
      {
        ...base,
        itemId: "q:review_recall:g1",
        title: "Group member one",
        actionKind: "review_recall",
        estimatedMinutes: 6,
      },
      {
        ...base,
        nodeId: "g2",
        itemId: "q:review_recall:g2",
        title: "Group member two",
        actionKind: "review_recall",
        estimatedMinutes: 6,
      },
    ] as QueueItem[])[0]!;
    assert.match(grouped.itemId, /^sb1_/);
    const completed = makeActivity({
      idPrefix: "grouped-complete",
      courseId: "course_group",
      itemId: grouped.itemId,
      budgetMinutes: 6,
      completedAt: "2030-03-05T04:00:00.000Z",
    });
    setTiming(completed.id, [
      { problemCallId: "call_g1", activeMs: 6 * 60_000, submitted: true },
      { problemCallId: "call_g2", activeMs: 6 * 60_000, submitted: true },
    ]);
    const active = makeActivity({
      idPrefix: "grouped-active",
      courseId: "course_group",
      itemId: grouped.itemId,
      budgetMinutes: 6,
    });

    const summary = await computeLearningSummary(NOW_MS);
    assert.equal(summary.durationCalibration!.sampleCount, 0);
    assert.equal(summary.durationCalibration!.missingCount, 0);
    assert.deepEqual(summary.durationCalibration!.groups, []);
    const completedSummary = summary.completedActivities?.find(
      (activity) => activity.id === completed.id,
    );
    assert.ok(completedSummary);
    assert.equal(completedSummary.activityRef, completed.activityRef);
    assert.equal(completedSummary.durationMinutes, null);
    assert.equal(completedSummary.durationSource, null);
    const activeSummary = summary.inProgressActivities?.find(
      (activity) => activity.id === active.id,
    );
    assert.ok(activeSummary);
    assert.equal(activeSummary.status, "in_progress");
    assert.equal(activeSummary.durationMinutes, null);
  });
});
