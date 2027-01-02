/**
 * Queue progress, daily extension, exclusions and targeted-teaching gaps.
 * Synthetic isolated fixtures only.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-queue-progress-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  getTodayQueue,
  extendTodayQueue,
  QueueServiceError,
} = await import("../src/server/queue-service.ts");
const {
  readDailyExtension,
  clearDailyExtension,
} = await import("../src/server/daily-extension.ts");
const { clearExplicitBudget, writeExplicitBudget } =
  await import("../src/server/daily-budget.ts");
const { updatePracticeTimingStore } =
  await import("../src/store/practice-timing.ts");
const { createInitialDerivedNodeState: makeBaseDerivedState } =
  await import("../src/core/epistemic/replay.ts");
const { solveDailyQueue: solveQueuePure } =
  await import("../src/core/scheduler/daily-queue.ts");
const { startQueueActivity } =
  await import("../src/server/learning-activity.ts");
const {
  encodeActivityReference,
  learningDateIso,
} = await import("../src/core/index.ts");
const extendRoute = await import("../app/api/queue/extend/route.ts");

const MS_PER_DAY = 86_400_000;

after(async () => {
  clearDailyExtension();
  clearExplicitBudget();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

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

function seedCourse(
  courseId: string,
  nodeIds: string[],
  options: { constraints?: unknown[]; dailyBudget?: number } = {},
) {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "t1",
        name: "Term",
        startDate: "2030-01-01",
        endDate: "2030-12-31",
        active: true,
        ...(options.dailyBudget !== undefined
          ? { dailyBudgetMinutes: options.dailyBudget }
          : {}),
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
      chapterId: `ch_${nodeId}`,
      courseId,
      order: index + 1,
      title: `Chapter ${nodeId}`,
      materializationStatus: "materialized",
      nodeIds: [nodeId],
    })),
    milestones: [],
    constraints: (options.constraints ?? []) as never[],
  });
  for (const nodeId of nodeIds) {
    stores.graphStore.appendScopedNode(scopedNode(nodeId, courseId));
  }
}

function seedCourseChapters(
  courseId: string,
  chapters: Array<{ chapterId: string; nodeIds: string[] }>,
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
    chapters: chapters.map((chapter, index) => ({
      chapterId: chapter.chapterId,
      courseId,
      order: index + 1,
      title: `Chapter ${chapter.chapterId}`,
      materializationStatus: "materialized",
      nodeIds: chapter.nodeIds,
    })),
    milestones: [],
    constraints: [],
  });
  const seen = new Set<string>();
  for (const chapter of chapters) {
    for (const nodeId of chapter.nodeIds) {
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      stores.graphStore.appendScopedNode(scopedNode(nodeId, courseId));
    }
  }
}

function externalSync(courseId: string, nodeId: string, timestamp: string) {
  return {
    eventId: `external_sync:${courseId}:${nodeId}:${timestamp}`,
    timestamp,
    courseId,
    sourceKind: "external_sync" as const,
    nodeId,
    status: "slipped" as const,
    tierEvaluated: 0 as const,
    directAttempt: false,
    hintRung: 0 as const,
  };
}

function postExtend(body: unknown): Promise<Response> {
  return extendRoute.POST(
    new Request("http://localhost/api/queue/extend", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

describe("daily queue extension", () => {
  it("persists today-only additive minutes and preference while preserving hard caps", async () => {
    clearExplicitBudget();
    clearDailyExtension();
    const nowMs = Date.parse("2030-04-10T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    seedCourse("course_ext", ["n_ext1"]);

    await extendTodayQueue(
      { minutes: 30, preference: "repair", courseId: "course_ext" },
      nowMs,
    );
    assert.deepEqual(readDailyExtension(nowMs), {
      date: today,
      addedMinutes: 30,
      preference: "repair",
      courseId: "course_ext",
    });
    let queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queue.budgetMinutes, 210);
    assert.equal(queue.rawBudgetMinutes, 210);
    assert.equal(queue.progress?.addedMinutes, 30);
    assert.equal(queue.progress?.preference, "repair");
    assert.equal(queue.progress?.courseId, "course_ext");
    assert.equal(
      queue.remainingMinutes,
      Math.max(
        0,
        queue.budgetMinutes - (queue.progress?.usedMinutes ?? 0) - queue.totalMinutes,
      ),
    );

    await extendTodayQueue({ minutes: 15, preference: "new" }, nowMs);
    assert.equal(readDailyExtension(nowMs)?.addedMinutes, 45);
    assert.equal(readDailyExtension(nowMs)?.courseId, undefined);
    queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queue.budgetMinutes, 225);

    // Tomorrow is back to the normal fallback; the extension expires.
    const tomorrowMs = nowMs + MS_PER_DAY;
    assert.equal(readDailyExtension(tomorrowMs), undefined);
    const tomorrow = await getTodayQueue({
      nowMs: tomorrowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(tomorrow.budgetMinutes, 180);
    assert.equal(tomorrow.progress?.addedMinutes, 0);

    // The explicit extension relaxes the daily_budget cap only for today by
    // exactly the added minutes over the normal effective capped budget.
    const dailyBudgetConstraint = {
      id: "hard_180",
      kind: "daily_budget",
      maxMinutesPerDay: 180,
      active: true,
      createdAt: "2030-03-01T00:00:00.000Z",
    };
    seedCourse("course_ext", ["n_ext1"], {
      constraints: [dailyBudgetConstraint],
    });
    queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queue.budgetMinutes, 225);
    assert.equal(queue.rawBudgetMinutes, 225);
    assert.equal(queue.progress?.addedMinutes, 45);
    assert.deepEqual(
      stores.curriculumStore.readState().constraints,
      [dailyBudgetConstraint],
      "queue reads never mutate stored constraints",
    );

    // Real QA scenario: default 180 + daily_budget 180 + explicit POST +30 = 210.
    clearDailyExtension();
    await extendTodayQueue({ minutes: 30, preference: "auto" }, nowMs);
    const dailyBudgetQueue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(dailyBudgetQueue.budgetMinutes, 210);
    assert.equal(dailyBudgetQueue.rawBudgetMinutes, 210);
    assert.equal(dailyBudgetQueue.progress?.addedMinutes, 30);
    assert.deepEqual(readDailyExtension(nowMs), {
      date: today,
      addedMinutes: 30,
      preference: "auto",
    });
    assert.deepEqual(
      stores.curriculumStore.readState().constraints,
      [dailyBudgetConstraint],
      "extension never rewrites the daily_budget constraint",
    );

    // A blackout date is not relaxed by the extension.
    const blackoutConstraint = {
      id: "blackout_today",
      kind: "blackout_dates",
      startDate: today,
      endDate: today,
      active: true,
      createdAt: "2030-03-01T00:00:00.000Z",
    };
    seedCourse("course_ext", ["n_ext1"], {
      constraints: [dailyBudgetConstraint, blackoutConstraint],
    });
    queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queue.budgetMinutes, 0);
    assert.equal(queue.rawBudgetMinutes, 0);
    assert.ok(queue.blockedByConstraints.includes("blackout_today"));
    assert.equal(queue.progress?.addedMinutes, 30);

    // Freeze constraints and confirmed-slot/hard-max ceilings still apply.
    seedCourse("course_ext", ["n_ext1"], {
      constraints: [
        {
          id: "freeze_today",
          kind: "freeze_new",
          active: true,
          createdAt: "2030-03-01T00:00:00.000Z",
        },
      ],
    });
    queue = await getTodayQueue(
      { nowMs, horizonDays: 14, onBeforeQueueRead: () => {} },
      {
        timeInputLoader: async () => ({
          status: "ready",
          followConfirmed: true,
          timezone: "Asia/Shanghai",
          days: [
            {
              date: today,
              slots: [{ start: "09:00", end: "11:00" }],
              hardMaxMinutes: 60,
            },
          ],
        }),
      },
    );
    assert.equal(queue.budgetMinutes, 60);
    assert.equal(
      queue.rawBudgetMinutes,
      210,
      "raw budget reflects the extended daily cap while authorization still caps effective minutes",
    );
    assert.ok(queue.blockedByConstraints.includes("freeze_today"));
  });

  it("validates POST /api/queue/extend bodies and returns ok or error", async () => {
    clearDailyExtension();
    const invalidJson = await postExtend("{");
    assert.equal(invalidJson.status, 400);
    assert.equal(typeof ((await invalidJson.json()) as { error: unknown }).error, "string");

    for (const body of [
      {},
      { minutes: 0, preference: "auto" },
      { minutes: 1.5, preference: "auto" },
      { minutes: 15 },
      { minutes: 15, preference: "bogus" },
      { minutes: 15, preference: "auto", courseId: 42 },
      { minutes: 1441, preference: "auto" },
    ]) {
      const res = await postExtend(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof ((await res.json()) as { error: unknown }).error, "string");
    }

    const ok = await postExtend({
      minutes: 15,
      preference: "auto",
      courseId: "course_ext",
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.equal(readDailyExtension(Date.now())?.addedMinutes, 15);
    clearDailyExtension();

    await assert.rejects(
      () =>
        extendTodayQueue(
          { minutes: 0, preference: "auto" },
          Date.parse("2030-04-10T02:00:00.000Z"),
        ),
      QueueServiceError,
    );
  });
});

describe("today activity progress and exclusions", () => {
  it("accounts completed/active sessions once, uses submitted timing, excludes nodes, and keeps active resume", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-11T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    const courseId = "course_progress";
    const nodeIds = [
      "n_done_probe",
      "n_done_recall",
      "n_done_interleave",
      "n_measured_probe",
      "n_active_probe",
      "n_other",
    ];
    seedCourse(courseId, nodeIds);
    const externalAt = "2030-04-05T00:00:00.000Z";
    stores.epistemicStore.appendEvents(
      nodeIds.map((nodeId) => externalSync(courseId, nodeId, externalAt)),
    );

    const makeRef = (itemId: string) =>
      encodeActivityReference({ date: today, courseId, itemId });
    const doneProbeRef = makeRef(
      `q:l2_probe:chapter:${courseId}:ch_n_done_probe`,
    );
    const doneProbe = stores.chatStore.createChat(
      "Finished probe",
      "practice",
      { courseId, chapterId: "ch_n_done_probe" },
      doneProbeRef,
    );
    stores.chatStore.setChatCompleted(
      doneProbe.id,
      "2030-04-11T03:00:00.000Z",
    );

    const recallRef = makeRef("q:review_recall:n_done_recall");
    const recall = stores.chatStore.createChat(
      "Recall review",
      "practice",
      { courseId },
      recallRef,
    );
    stores.chatStore.setChatCompleted(recall.id, "2030-04-11T03:05:00.000Z");

    const interleaveRef = makeRef("q:practice_interleave:n_done_interleave");
    const interleave = stores.chatStore.createChat(
      "Interleaved practice",
      "practice",
      { courseId },
      interleaveRef,
    );
    stores.chatStore.setChatCompleted(
      interleave.id,
      "2030-04-11T03:10:00.000Z",
    );

    const measuredRef = makeRef(
      `q:l2_probe:node:${courseId}:n_measured_probe`,
    );
    const measured = stores.chatStore.createChat(
      "Measured probe",
      "practice",
      { courseId },
      measuredRef,
    );
    updatePracticeTimingStore(measured.id, {
      problemCallId: "call_measured",
      activeMs: 4 * 60_000,
      submitted: true,
    });
    stores.chatStore.setChatCompleted(
      measured.id,
      "2030-04-11T03:20:00.000Z",
    );

    const activeRef = makeRef(`q:l2_probe:node:${courseId}:n_active_probe`);
    const active = stores.chatStore.createChat(
      "Active probe",
      "practice",
      { courseId },
      activeRef,
    );

    // Yesterday's activity chat must not count today.
    const oldDate = learningDateIso(nowMs - MS_PER_DAY);
    const oldRef = encodeActivityReference({
      date: oldDate,
      courseId,
      itemId: "q:l2_probe:chapter:course_progress:ch_n_other",
    });
    const oldChat = stores.chatStore.createChat(
      "Yesterday probe",
      "practice",
      { courseId, chapterId: "ch_n_other" },
      oldRef,
    );
    stores.chatStore.setChatCompleted(
      oldChat.id,
      new Date(nowMs - MS_PER_DAY).toISOString(),
    );

    const queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 120,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queue.progress?.date, today);
    assert.equal(queue.progress?.completed.length, 4);
    assert.equal(queue.progress?.active.length, 1);
    const allRows = [
      ...(queue.progress?.completed ?? []),
      ...(queue.progress?.active ?? []),
    ];
    const finishedRow = allRows.find((row) => row.chatId === doneProbe.id)!;
    assert.equal(finishedRow.minutes, 6);
    assert.equal(finishedRow.measured, false);
    assert.equal(finishedRow.courseId, courseId);
    assert.equal(finishedRow.activityRef, doneProbeRef);
    assert.equal(allRows.find((row) => row.chatId === recall.id)?.minutes, 6);
    assert.equal(
      allRows.find((row) => row.chatId === interleave.id)?.minutes,
      8,
    );
    const measuredRow = allRows.find((row) => row.chatId === measured.id)!;
    assert.equal(measuredRow.minutes, 4);
    assert.equal(measuredRow.measured, true);
    const activeRow = allRows.find((row) => row.chatId === active.id)!;
    assert.equal(activeRow.minutes, 6);
    assert.equal(activeRow.measured, false);
    assert.ok(!allRows.some((row) => row.chatId === oldChat.id));

    assert.equal(queue.progress?.measuredMinutes, 4);
    assert.equal(queue.progress?.estimatedMinutes, 26);
    assert.equal(queue.progress?.usedMinutes, 30);
    assert.equal(
      queue.remainingMinutes,
      Math.max(0, queue.budgetMinutes - 30 - queue.totalMinutes),
    );

    const stillExcludedNodes = new Set([
      "n_done_recall",
      "n_done_interleave",
      "n_active_probe",
    ]);
    assert.ok(
      queue.items.every(
        (item) =>
          !stillExcludedNodes.has(item.nodeId) &&
          item.activityRef !== doneProbeRef &&
          item.activityRef !== activeRef,
      ),
      "completed non-probe items and active sessions stay excluded from pending items",
    );
    const releasedProbeItems = queue.items.filter(
      (item) =>
        item.actionKind === "new_encode" &&
        (item.nodeId === "n_done_probe" ||
          item.nodeId === "n_measured_probe"),
    );
    assert.deepEqual(
      releasedProbeItems.map((item) => item.nodeId).sort(),
      ["n_done_probe", "n_measured_probe"],
      "completed probe targets are released as ordinary new teaching once",
    );
    assert.ok(
      releasedProbeItems.every(
        (item) => !item.reasons.includes("targeted_teaching"),
      ),
    );
    assert.ok(
      queue.items.some((item) => item.nodeId === "n_other"),
      "yesterday's chat does not exclude today's pending item",
    );

    // Active session resumes by its existing chat even while excluded from pending items.
    const resumed = await startQueueActivity(activeRef, nowMs);
    assert.equal(resumed.status, "resumed");
    assert.equal(resumed.chatId, active.id);

    // Completing the active session moves the same row without double charging.
    stores.chatStore.setChatCompleted(
      active.id,
      "2030-04-11T04:00:00.000Z",
    );
    const afterComplete = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 120,
      onBeforeQueueRead: () => {},
    });
    assert.equal(afterComplete.progress?.active.length, 0);
    assert.equal(afterComplete.progress?.completed.length, 5);
    assert.equal(afterComplete.progress?.usedMinutes, 30);
    const completedProbeRelease = afterComplete.items.find(
      (item) => item.nodeId === "n_active_probe",
    );
    assert.ok(
      completedProbeRelease,
      "completed probe target is released as ordinary new teaching",
    );
    assert.equal(completedProbeRelease.actionKind, "new_encode");
    assert.ok(!completedProbeRelease.reasons.includes("targeted_teaching"));
    assert.notEqual(completedProbeRelease.activityRef, activeRef);
  });
});

describe("targeted teaching gaps", () => {
  it("targets substantive external-coverage failures, including hinted and regime-bypassed cues, until a later independent demonstration", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-12T02:00:00.000Z");
    const courseId = "course_gap";
    const includedNodeIds = [
      "n_gap_fail",
      "n_gap_hint1",
      "n_gap_hint2",
      "n_gap_regime",
      "n_gap_grounding",
      "n_gap_hinted_after_fail",
    ];
    const excludedNodeIds = [
      "n_gap_success",
      "n_gap_careless",
      "n_gap_summary",
      "n_gap_skipped",
      "n_gap_execution",
    ];
    const nodeIds = [...includedNodeIds, ...excludedNodeIds];
    seedCourse(courseId, nodeIds);
    const externalAt = new Date(nowMs - 5 * MS_PER_DAY).toISOString();
    const earlierAt = new Date(nowMs - 3 * MS_PER_DAY).toISOString();
    const failedAt = new Date(nowMs - 2 * MS_PER_DAY).toISOString();
    const successAt = new Date(nowMs - MS_PER_DAY).toISOString();
    const baseFailure = {
      courseId,
      sourceKind: "practice" as const,
      status: "failed" as const,
      tierEvaluated: 1 as const,
      directAttempt: true,
      hintRung: 0 as const,
    };
    stores.epistemicStore.appendEvents([
      ...nodeIds.map((nodeId) => externalSync(courseId, nodeId, externalAt)),
      {
        ...baseFailure,
        eventId: "gap_fail",
        timestamp: failedAt,
        nodeId: "n_gap_fail",
        errorKind: "structural",
      },
      {
        ...baseFailure,
        eventId: "gap_hint1",
        timestamp: failedAt,
        nodeId: "n_gap_hint1",
        errorKind: "structural",
        hintRung: 1,
        directAttempt: false,
      },
      {
        ...baseFailure,
        eventId: "gap_hint2",
        timestamp: failedAt,
        nodeId: "n_gap_hint2",
        errorKind: "discrimination_error",
        hintRung: 2,
        directAttempt: false,
      },
      {
        ...baseFailure,
        eventId: "gap_regime",
        timestamp: failedAt,
        nodeId: "n_gap_regime",
        errorKind: "regime_bypassed",
      },
      {
        eventId: "gap_grounding_earlier_success",
        timestamp: earlierAt,
        courseId,
        sourceKind: "practice",
        nodeId: "n_gap_grounding",
        status: "demonstrated",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
      },
      {
        ...baseFailure,
        eventId: "gap_grounding_fail",
        timestamp: failedAt,
        nodeId: "n_gap_grounding",
        errorKind: "structural",
      },
      {
        ...baseFailure,
        eventId: "gap_success_fail",
        timestamp: failedAt,
        nodeId: "n_gap_success",
        errorKind: "structural",
      },
      {
        eventId: "gap_success_pass",
        timestamp: successAt,
        courseId,
        sourceKind: "practice",
        nodeId: "n_gap_success",
        status: "demonstrated",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
      },
      {
        ...baseFailure,
        eventId: "gap_hinted_after_fail",
        timestamp: failedAt,
        nodeId: "n_gap_hinted_after_fail",
        errorKind: "structural",
      },
      {
        eventId: "gap_hinted_demonstrated",
        timestamp: successAt,
        courseId,
        sourceKind: "practice",
        nodeId: "n_gap_hinted_after_fail",
        status: "demonstrated",
        tierEvaluated: 1,
        directAttempt: false,
        hintRung: 1,
      },
      {
        ...baseFailure,
        eventId: "gap_careless",
        timestamp: failedAt,
        nodeId: "n_gap_careless",
        errorKind: "careless",
      },
      {
        ...baseFailure,
        eventId: "gap_execution",
        timestamp: failedAt,
        nodeId: "n_gap_execution",
        errorKind: "execution_slip",
      },
      {
        eventId: "gap_summary_fail",
        timestamp: failedAt,
        courseId,
        sourceKind: "section_summary",
        nodeId: "n_gap_summary",
        status: "failed",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
        errorKind: "structural",
      },
      {
        ...baseFailure,
        eventId: "gap_skipped_fail",
        timestamp: failedAt,
        nodeId: "n_gap_skipped",
        status: "skipped" as never,
        errorKind: "structural",
      },
    ]);

    const queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    const targetedNodeIds = queue.items
      .filter(
        (item) =>
          item.actionKind === "new_encode" &&
          item.reasons.includes("targeted_teaching"),
      )
      .map((item) => item.nodeId)
      .sort();
    assert.deepEqual(
      targetedNodeIds,
      [...includedNodeIds].sort(),
      "substantive failures after external coverage target teaching until cleared by a later independent demonstration",
    );
    assert.ok(
      !queue.items.some(
        (item) =>
          excludedNodeIds.includes(item.nodeId) &&
          item.actionKind === "new_encode" &&
          item.reasons.includes("targeted_teaching"),
      ),
      "resolved, careless, summary, skipped and execution-slip events are not targeted-teaching gaps",
    );
  });

  it("allows completed-probe gap nodes to receive targeted teaching once, never active or already-taught nodes", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-16T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    const courseId = "course_probe_gap";
    const nodeIds = [
      "n_pg_completed",
      "n_pg_active",
      "n_pg_taught",
      "n_pg_plain",
    ];
    seedCourse(courseId, nodeIds);
    const externalAt = new Date(nowMs - 5 * MS_PER_DAY).toISOString();
    const failedAt = new Date(nowMs - 2 * MS_PER_DAY).toISOString();
    stores.epistemicStore.appendEvents([
      ...nodeIds.map((nodeId) => externalSync(courseId, nodeId, externalAt)),
      ...nodeIds.map((nodeId) => ({
        eventId: `pg_fail:${nodeId}`,
        timestamp: failedAt,
        courseId,
        sourceKind: "practice" as const,
        nodeId,
        status: "failed" as const,
        errorKind: "structural" as const,
        tierEvaluated: 1 as const,
        directAttempt: false,
        hintRung: 1 as const,
      })),
    ]);
    const ref = (itemId: string) =>
      encodeActivityReference({ date: today, courseId, itemId });
    const probeRef = (nodeId: string) =>
      ref(`q:l2_probe:chapter:${courseId}:ch_${nodeId}`);

    const completedProbe = stores.chatStore.createChat(
      "Completed probe",
      "practice",
      {
        courseId,
        chapterId: "ch_n_pg_completed",
        targetNodeIds: ["n_pg_completed"],
      },
      probeRef("n_pg_completed"),
    );
    stores.chatStore.setChatCompleted(
      completedProbe.id,
      new Date(nowMs - 60_000).toISOString(),
    );

    stores.chatStore.createChat(
      "Active probe",
      "practice",
      {
        courseId,
        chapterId: "ch_n_pg_active",
        targetNodeIds: ["n_pg_active"],
      },
      probeRef("n_pg_active"),
    );

    const taughtProbe = stores.chatStore.createChat(
      "Completed probe for taught node",
      "practice",
      {
        courseId,
        chapterId: "ch_n_pg_taught",
        targetNodeIds: ["n_pg_taught"],
      },
      probeRef("n_pg_taught"),
    );
    stores.chatStore.setChatCompleted(
      taughtProbe.id,
      new Date(nowMs - 120_000).toISOString(),
    );
    const taught = stores.chatStore.createChat(
      "Completed targeted teaching",
      "practice",
      { courseId, targetNodeIds: ["n_pg_taught"] },
      ref("q:new_encode:n_pg_taught"),
    );
    stores.chatStore.setChatCompleted(
      taught.id,
      new Date(nowMs - 90_000).toISOString(),
    );

    const queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    const targetedNodeIds = queue.items
      .filter(
        (item) =>
          item.actionKind === "new_encode" &&
          item.reasons.includes("targeted_teaching"),
      )
      .map((item) => item.nodeId)
      .sort();
    assert.deepEqual(
      targetedNodeIds,
      ["n_pg_completed", "n_pg_plain"],
      "completed-probe gap node is eligible from targeted teaching; active, already-taught and ordinary rules remain",
    );
    assert.ok(
      !queue.items.some(
        (item) =>
          item.nodeId === "n_pg_active" ||
          item.nodeId === "n_pg_taught",
      ),
      "active probes and already-taught nodes stay excluded from today's pending work",
    );
  });

  it("applies an explicit learner budget override plus extension while respecting hard constraints", async () => {
    clearDailyExtension();
    const nowMs = Date.parse("2030-04-13T02:00:00.000Z");
    writeExplicitBudget(0, nowMs);
    seedCourse("course_zero", ["n_zero"]);
    const zero = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(zero.budgetMinutes, 0, "explicit zero stays zero without an extension");
    assert.equal(zero.rawBudgetMinutes, 0);
    assert.equal(zero.budgetAssumption, "manual_today");
    assert.equal(zero.todayOverrideMinutes, 0);
    assert.equal(readDailyExtension(nowMs), undefined);
    assert.equal(
      (await import("../src/server/daily-budget.ts")).readExplicitBudget(nowMs),
      0,
      "queue reads never mutate the explicit zero budget",
    );

    writeExplicitBudget(30, nowMs);
    await extendTodayQueue({ minutes: 20, preference: "exam" }, nowMs);
    const queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queue.budgetMinutes, 50);
    assert.equal(queue.budgetAssumption, "manual_today");
    assert.equal(queue.todayOverrideMinutes, 30);
    assert.equal(queue.progress?.addedMinutes, 20);
    clearExplicitBudget();
    clearDailyExtension();
  });
});

describe("grouped study-block progress and same-day real scenario", () => {
  it("expands a grouped probe block to atomic members, estimates the session once, and keeps probe caps", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-14T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    const courseId = "course_group_progress";
    const nodeIds = ["n_gp1", "n_gp2"];
    seedCourse(courseId, nodeIds);
    stores.epistemicStore.appendEvents(
      nodeIds.map((nodeId) =>
        externalSync(courseId, nodeId, "2030-04-08T00:00:00.000Z"),
      ),
    );
    const initial = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    const block = initial.items.find(
      (item) => item.actionKind === "l2_probe" && item.courseId === courseId,
    );
    assert.ok(block?.activityRef, "expected a grouped probe block");
    const { studyBlockItemIds } = await import("../src/core/study-blocks.ts");
    assert.equal(studyBlockItemIds(block.itemId).length, 2);
    assert.equal(block.estimatedMinutes, 12);

    const started = await startQueueActivity(block.activityRef, nowMs);
    assert.equal(started.status, "started");
    assert.ok(started.chatId);
    const activeQueue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(activeQueue.progress?.active.length, 1);
    assert.equal(activeQueue.progress?.active[0]?.minutes, 12);
    assert.equal(activeQueue.progress?.usedMinutes, 12);
    assert.ok(
      activeQueue.items.every(
        (item) => item.actionKind !== "l2_probe" || item.courseId !== courseId,
      ),
      "the active group block is no longer pending",
    );
    assert.equal(
      activeQueue.remainingMinutes,
      Math.max(
        0,
        activeQueue.budgetMinutes - 12 - activeQueue.totalMinutes,
      ),
    );

    stores.chatStore.setChatCompleted(
      started.chatId!,
      new Date(nowMs + 60_000).toISOString(),
    );
    const completedQueue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(completedQueue.progress?.active.length, 0);
    assert.equal(completedQueue.progress?.completed.length, 1);
    assert.equal(completedQueue.progress?.completed[0]?.minutes, 12);
    assert.equal(completedQueue.progress?.usedMinutes, 12, "no double charge");
    assert.ok(
      completedQueue.items.every(
        (item) =>
          item.actionKind !== "l2_probe" || item.courseId !== courseId,
      ),
      "completed grouped probe is not repeated today",
    );
    const releasedGroupItems = completedQueue.items.filter(
      (item) => item.actionKind === "new_encode" && nodeIds.includes(item.nodeId),
    );
    assert.deepEqual(
      releasedGroupItems.map((item) => item.nodeId).sort(),
      [...nodeIds].sort(),
      "completed grouped probe targets are released as ordinary teaching once",
    );
    assert.ok(
      releasedGroupItems.every(
        (item) => !item.reasons.includes("targeted_teaching"),
      ),
    );
    void today;
  });

  it("accounts partial submitted timing once and estimates only unmeasured block members", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-17T02:00:00.000Z");
    const courseId = "course_partial_block";
    const nodeIds = ["n_pb1", "n_pb2"];
    seedCourse(courseId, nodeIds);
    stores.epistemicStore.appendEvents(
      nodeIds.map((nodeId) =>
        externalSync(courseId, nodeId, "2030-04-09T00:00:00.000Z"),
      ),
    );
    const initial = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    const block = initial.items.find(
      (item) => item.actionKind === "l2_probe" && item.courseId === courseId,
    );
    assert.ok(block?.activityRef, "expected a grouped probe block");
    const started = await startQueueActivity(block.activityRef, nowMs);
    assert.equal(started.status, "started");
    assert.ok(started.chatId);
    updatePracticeTimingStore(started.chatId!, {
      problemCallId: "call_partial_submitted",
      activeMs: 4 * 60_000,
      submitted: true,
    });
    updatePracticeTimingStore(started.chatId!, {
      problemCallId: "call_partial_unsubmitted",
      activeMs: 7 * 60_000,
      submitted: false,
    });

    const activeQueue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(activeQueue.progress?.active.length, 1);
    assert.equal(activeQueue.progress?.active[0]?.minutes, 10);
    assert.equal(activeQueue.progress?.active[0]?.measured, false);
    assert.equal(activeQueue.progress?.measuredMinutes, 4);
    assert.equal(activeQueue.progress?.estimatedMinutes, 6);
    assert.equal(activeQueue.progress?.usedMinutes, 10);
    assert.equal(
      activeQueue.remainingMinutes,
      Math.max(
        0,
        activeQueue.budgetMinutes - 10 - activeQueue.totalMinutes,
      ),
    );

    stores.chatStore.setChatCompleted(
      started.chatId!,
      new Date(nowMs + 60_000).toISOString(),
    );
    const completedQueue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(completedQueue.progress?.active.length, 0);
    assert.equal(completedQueue.progress?.completed.length, 1);
    assert.equal(completedQueue.progress?.completed[0]?.minutes, 10);
    assert.equal(completedQueue.progress?.measuredMinutes, 4);
    assert.equal(completedQueue.progress?.estimatedMinutes, 6);
    assert.equal(
      completedQueue.progress?.usedMinutes,
      10,
      "partial measured block is counted exactly once after completion",
    );
  });

  it("does not reappear six completed probes, two recall reviews, and one interleave due today", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-15T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    const courseId = "course_real_day";
    const probeNodes = ["n_rp1", "n_rp2", "n_rp3", "n_rp4", "n_rp5", "n_rp6"];
    const recallNodes = ["n_rr1", "n_rr2"];
    const interleaveNodes = ["n_ri1"];
    const allNodes = [...probeNodes, ...recallNodes, ...interleaveNodes];
    seedCourse(courseId, allNodes);
    const externalAt = "2030-04-08T00:00:00.000Z";
    const groundingAt = new Date(nowMs - 10 * MS_PER_DAY).toISOString();
    stores.epistemicStore.appendEvents([
      ...probeNodes.map((nodeId) =>
        externalSync(courseId, nodeId, externalAt),
      ),
      ...[...recallNodes, ...interleaveNodes].map((nodeId) => ({
        eventId: `ground:${nodeId}`,
        timestamp: groundingAt,
        courseId,
        sourceKind: "practice" as const,
        nodeId,
        status: "demonstrated" as const,
        tierEvaluated: recallNodes.includes(nodeId) ? (0 as const) : (1 as const),
        directAttempt: true,
        hintRung: 0 as const,
      })),
    ]);
    const ref = (itemId: string) =>
      encodeActivityReference({ date: today, courseId, itemId });
    const completedChats: Array<{ nodeId: string; itemId: string }> = [
      ...probeNodes.map((nodeId, index) => ({
        nodeId,
        itemId: `q:l2_probe:chapter:${courseId}:ch_${nodeId}`,
      })),
      ...recallNodes.map((nodeId) => ({
        nodeId,
        itemId: `q:review_recall:${nodeId}`,
      })),
      ...interleaveNodes.map((nodeId) => ({
        nodeId,
        itemId: `q:practice_interleave:${nodeId}`,
      })),
    ];
    for (const [index, entry] of completedChats.entries()) {
      const chat = stores.chatStore.createChat(
        `Completed ${entry.nodeId}`,
        "practice",
        { courseId },
        ref(entry.itemId),
      );
      stores.chatStore.setChatCompleted(
        chat.id,
        new Date(nowMs - (index + 1) * 60_000).toISOString(),
      );
    }
    const queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 180,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queue.progress?.completed.length, 9);
    assert.equal(queue.progress?.estimatedMinutes, 56);
    assert.equal(queue.progress?.usedMinutes, 56);
    assert.equal(
      queue.remainingMinutes,
      Math.max(0, queue.budgetMinutes - 56 - queue.totalMinutes),
    );
    assert.ok(
      queue.items.every(
        (item) =>
          ![...recallNodes, ...interleaveNodes].includes(item.nodeId),
      ),
      "completed reviews and interleaved practice do not reappear as pending work",
    );
    const releasedProbeItems = queue.items.filter(
      (item) =>
        item.actionKind === "new_encode" && probeNodes.includes(item.nodeId),
    );
    assert.deepEqual(
      releasedProbeItems.map((item) => item.nodeId).sort(),
      [...probeNodes].sort(),
      "completed probe targets are released as ordinary teaching once",
    );
    assert.ok(
      releasedProbeItems.every(
        (item) => !item.reasons.includes("targeted_teaching"),
      ),
    );
    assert.ok(
      queue.items.every(
        (item) =>
          item.actionKind !== "l2_probe" || item.courseId !== courseId,
      ),
      "completed probes are never repeated",
    );
    assert.ok(allNodes.length > 0);
    void today;
  });
});
describe("completed-probe same-day release for ordinary teaching", () => {
  it("releases no-state, unseen, externally-covered-only and untested probe targets as ordinary new_encode, but not a grounded success", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-18T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    const courseId = "course_probe_release";
    const chapterId = "ch_probe_release";
    const nodes = [
      "n_pr_release",
      "n_pr_unseen",
      "n_pr_external",
      "n_pr_success",
    ];
    seedCourseChapters(courseId, [{ chapterId, nodeIds: nodes }]);
    stores.epistemicStore.appendEvents([
      externalSync(courseId, "n_pr_external", "2030-04-10T00:00:00.000Z"),
      {
        eventId: "pr_unseen_fail",
        timestamp: new Date(nowMs - 120_000).toISOString(),
        courseId,
        sourceKind: "practice" as const,
        nodeId: "n_pr_unseen",
        status: "failed" as const,
        errorKind: "structural" as const,
        tierEvaluated: 1 as const,
        directAttempt: true,
        hintRung: 0 as const,
      },
      {
        eventId: "pr_success",
        timestamp: new Date(nowMs - 60_000).toISOString(),
        courseId,
        sourceKind: "practice" as const,
        nodeId: "n_pr_success",
        status: "demonstrated" as const,
        tierEvaluated: 1 as const,
        directAttempt: true,
        hintRung: 0 as const,
      },
    ]);
    const probe = stores.chatStore.createChat(
      "Completed chapter diagnostic",
      "practice",
      {
        courseId,
        chapterId,
        targetNodeIds: nodes,
      },
      encodeActivityReference({
        date: today,
        courseId,
        itemId: `q:l2_probe:chapter:${courseId}:${chapterId}`,
      }),
    );
    stores.chatStore.setChatCompleted(
      probe.id,
      new Date(nowMs - 30_000).toISOString(),
    );

    const queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    const released = queue.items.filter(
      (item) => item.actionKind === "new_encode",
    );
    assert.deepEqual(
      released.map((item) => item.nodeId).sort(),
      ["n_pr_external", "n_pr_release", "n_pr_unseen"],
      "no-state, still-unseen and externally-covered-only probe targets are released; a grounded success is not",
    );
    assert.ok(
      released.every(
        (item) =>
          !item.reasons.includes("targeted_teaching") &&
          item.reasons.includes("outer_fringe_ready"),
      ),
      "released targets use ordinary fringe new_encode, not targeted-teaching bypass",
    );
    assert.ok(
      !queue.items.some((item) => item.nodeId === "n_pr_success"),
      "grounded success is not re-taught or otherwise rescheduled today",
    );
    assert.ok(
      !queue.items.some(
        (item) =>
          item.actionKind === "l2_probe" && item.courseId === courseId,
      ),
      "completed diagnostic probe is never repeated",
    );
    assert.ok(
      queue.items.every(
        (item) => item.actionKind === "new_encode",
      ),
      "released nodes never leak into probes, reviews, or extra practice",
    );
  });

  it("does not override active sessions or already-taught nodes, and starts/resumes the released lesson", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-19T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    const courseId = "course_probe_blockers";
    const chapterId = "ch_probe_blockers";
    const nodes = [
      "n_pb_release",
      "n_pb_active_probe",
      "n_pb_active_lesson",
      "n_pb_taught",
    ];
    seedCourseChapters(courseId, [{ chapterId, nodeIds: nodes }]);
    const ref = (itemId: string) =>
      encodeActivityReference({ date: today, courseId, itemId });
    const probe = stores.chatStore.createChat(
      "Completed diagnostic",
      "practice",
      { courseId, chapterId, targetNodeIds: nodes },
      ref(`q:l2_probe:chapter:${courseId}:${chapterId}`),
    );
    stores.chatStore.setChatCompleted(
      probe.id,
      new Date(nowMs - 60_000).toISOString(),
    );

    const activeProbe = stores.chatStore.createChat(
      "Active probe",
      "practice",
      { courseId, targetNodeIds: ["n_pb_active_probe"] },
      ref(`q:l2_probe:node:${courseId}:n_pb_active_probe`),
    );
    const activeLessonRef = ref("q:new_encode:n_pb_active_lesson");
    const activeLesson = stores.chatStore.createChat(
      "Active lesson",
      "practice",
      { courseId, targetNodeIds: ["n_pb_active_lesson"] },
      activeLessonRef,
    );
    const taught = stores.chatStore.createChat(
      "Completed lesson",
      "practice",
      { courseId, targetNodeIds: ["n_pb_taught"] },
      ref("q:new_encode:n_pb_taught"),
    );
    stores.chatStore.setChatCompleted(
      taught.id,
      new Date(nowMs - 30_000).toISOString(),
    );

    const queue = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    const released = queue.items.find(
      (item) =>
        item.actionKind === "new_encode" && item.nodeId === "n_pb_release",
    );
    assert.ok(released?.activityRef, "ungrounded target is released");
    assert.ok(!released!.reasons.includes("targeted_teaching"));
    for (const blocked of [
      "n_pb_active_probe",
      "n_pb_active_lesson",
      "n_pb_taught",
    ]) {
      assert.ok(
        !queue.items.some((item) => item.nodeId === blocked),
        `${blocked} must stay excluded`,
      );
    }

    const resolvedActive = await startQueueActivity(activeLessonRef, nowMs);
    assert.equal(resolvedActive.status, "resumed");
    assert.equal(resolvedActive.chatId, activeLesson.id);
    assert.ok(activeProbe.id);

    const started = await startQueueActivity(released!.activityRef!, nowMs);
    assert.equal(started.status, "started");
    assert.ok(started.chatId);
    const resumed = await startQueueActivity(released!.activityRef!, nowMs);
    assert.equal(resumed.status, "resumed");
    assert.equal(resumed.chatId, started.chatId);

    const afterStart = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    assert.ok(
      !afterStart.items.some((item) => item.nodeId === "n_pb_release"),
      "started/active released lesson is no longer pending",
    );
    stores.chatStore.setChatCompleted(
      started.chatId!,
      new Date(nowMs + 60_000).toISOString(),
    );
    const afterComplete = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    assert.ok(
      !afterComplete.items.some(
        (item) =>
          item.nodeId === "n_pb_release" ||
          (item.actionKind === "l2_probe" && item.courseId === courseId),
      ),
      "completed released lesson is not repeated or re-probed today",
    );
  });

  it("preserves earliest chapter order and chapter node order while resolving tombstoned targets", async () => {
    clearDailyExtension();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-04-20T02:00:00.000Z");
    const today = learningDateIso(nowMs);
    const courseId = "course_probe_order";
    seedCourseChapters(courseId, [
      { chapterId: "ch_order_1", nodeIds: ["n_ord_early"] },
      {
        chapterId: "ch_order_2",
        nodeIds: ["n_ord_late_a", "n_ord_late_b"],
      },
    ]);
    stores.graphStore.appendTombstone({
      id: "tb_probe_order",
      kind: "merge_into",
      fromIds: ["n_ord_late_a_old"],
      toId: "n_ord_late_a",
      reason: "merge",
      createdAt: "2030-04-01T00:00:00.000Z",
    });
    const probe = stores.chatStore.createChat(
      "Completed later-chapter diagnostic",
      "practice",
      {
        courseId,
        chapterId: "ch_order_2",
        targetNodeIds: ["n_ord_late_b", "n_ord_late_a_old"],
      },
      encodeActivityReference({
        date: today,
        courseId,
        itemId: `q:l2_probe:chapter:${courseId}:ch_order_2`,
      }),
    );
    stores.chatStore.setChatCompleted(
      probe.id,
      new Date(nowMs - 30_000).toISOString(),
    );

    const blockedByEarlyChapter = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      blockedByEarlyChapter.items
        .filter((item) => item.actionKind === "new_encode")
        .map((item) => item.nodeId),
      ["n_ord_early"],
      "later-chapter released targets wait for the earliest uncovered chapter",
    );

    stores.epistemicStore.appendEvents([
      {
        eventId: "order_early_success",
        timestamp: new Date(nowMs - 10_000).toISOString(),
        courseId,
        sourceKind: "practice",
        nodeId: "n_ord_early",
        status: "demonstrated",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
      },
    ]);
    const ordered = await getTodayQueue({
      nowMs,
      horizonDays: 14,
      budgetMinutes: 600,
      onBeforeQueueRead: () => {},
    });
    const released = ordered.items.filter(
      (item) => item.actionKind === "new_encode",
    );
    assert.deepEqual(
      released.map((item) => item.nodeId),
      ["n_ord_late_a", "n_ord_late_b"],
      "once the earliest chapter is covered, released targets keep chapter node order and tombstone resolution",
    );
    assert.ok(
      released.every(
        (item) =>
          item.courseId === courseId &&
          !item.reasons.includes("targeted_teaching"),
      ),
    );
  });
});

describe("explicit extra new excludes targeted reteaching", () => {
  function solveExtra(preference: "new" | "repair" | "auto", withGenuine: boolean) {
    const mkNode = (id: string) => ({
      id,
      canonicalKey: id,
      name: id,
      statement: `Proposition ${id}`,
      courseIds: ["c1"],
      nodeRole: "concept" as const,
      bearer: { kind: "abstract_formal" as const, entity: "test_entity" },
      regime: ["standard"],
      corePolarity: "positive",
      kliType: "principle" as const,
      repTags: ["symbolic" as const],
      surfaceTerms: [{ term: id, lang: "en" }],
      aliases: [],
      provenance: [],
      createdAt: "2031-04-01T00:00:00.000Z",
    });
    const nodes = [mkNode("a_gap"), ...(withGenuine ? [mkNode("b_genuine")] : [])];
    const base = makeBaseDerivedState("a_gap");
    const states = new Map([
      ["a_gap", { ...base, grounding: "externally_covered" as const, tier: 0 as const, regimeVerified: false, schedulingPolicy: "active" as const, fsrs: { ...base.fsrs, reps: 0 } }],
    ]);
    return solveQueuePure({
      nodes,
      chains: [],
      states,
      courses: [{
        courseId: "c1",
        termId: "t1",
        title: "Signals",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: ["exam"] },
        targetRetentionBand: [0.82, 0.92],
        dailyWeight: 1,
      }],
      chapters: [{
        chapterId: "ch1",
        courseId: "c1",
        order: 1,
        title: "Fourier",
        materializationStatus: "materialized",
        nodeIds: nodes.map((n) => n.id),
        estimatedMinutes: nodes.length * 25,
      }],
      teachingGapNodeIdsByCourse: { c1: ["a_gap"] },
      budgetMinutes: 50,
      extraPlan: { minutes: 30, courseId: "c1", preference },
      nowMs: Date.parse("2031-04-10T04:00:00.000Z"),
    });
  }

  it("selects genuine new teaching for new while repair can still select targeted teaching", () => {
    const fresh = solveExtra("new", true);
    const freshExtra = fresh.items.filter((item) => item.reasons.includes("extra_plan"));
    assert.equal(freshExtra.length, 1);
    assert.equal(freshExtra[0]!.nodeId, "b_genuine");
    assert.ok(freshExtra[0]!.reasons.includes("extra_new_teaching"));
    assert.ok(!freshExtra[0]!.reasons.includes("targeted_teaching"));
    assert.ok(!fresh.items.some((item) => item.nodeId === "a_gap" && item.reasons.includes("extra_plan")));

    const repair = solveExtra("repair", true);
    const repairExtra = repair.items.filter((item) => item.reasons.includes("extra_plan"));
    assert.equal(repairExtra.length, 1);
    assert.equal(repairExtra[0]!.nodeId, "a_gap");
    assert.ok(repairExtra[0]!.reasons.includes("targeted_teaching"));
    assert.ok(repairExtra[0]!.reasons.includes("extra_repair_teaching"));
  });

  it("leaves new with no extra when only targeted reteaching remains, while auto still selects it", () => {
    const freshOnlyTargeted = solveExtra("new", false);
    assert.ok(!freshOnlyTargeted.items.some((item) => item.reasons.includes("extra_plan")));

    const auto = solveExtra("auto", false);
    const autoExtra = auto.items.filter((item) => item.reasons.includes("extra_plan"));
    assert.equal(autoExtra.length, 1);
    assert.equal(autoExtra[0]!.nodeId, "a_gap");
    assert.ok(autoExtra[0]!.reasons.includes("targeted_teaching"));
    assert.ok(autoExtra[0]!.reasons.includes("extra_auto_teaching"));
  });
});
