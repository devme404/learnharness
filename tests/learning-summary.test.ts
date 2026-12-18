/**
 * Learning summary export and the explicit daily budget (B1.2).
 *
 * The summary is the only thing Personal System reads from Dtudy, so its shape,
 * validation, date semantics and write discipline are pinned here. Tests run
 * against an isolated XDG_DATA_HOME (tests/setup/isolated-data.ts) and never
 * touch the machine's real summary file.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  learningSummaryPath,
  readLearningSummary,
  refreshLearningSummary,
  computeLearningSummary,
  summaryDate,
  summaryTimestamp,
  setLearningSummaryClock,
  startLearningSummaryExport,
  stopLearningSummaryExport,
  learningSummaryMidnightScheduled,
  nextLearningMidnightDelay,
  lastLearningSummaryError,
} = await import("../src/server/learning-summary.ts");
const { learningDateIso: sharedLocalDate } =
  await import("../src/server/learning-date.ts");
const { encodeActivityReference } =
  await import("../src/core/learning-activity.ts");
const {
  localDateIso,
  readExplicitBudget,
  readExplicitBudgetRecord,
  writeExplicitBudget,
  clearExplicitBudget,
} = await import("../src/server/daily-budget.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { CURRICULUM_FILES } = await import("../config.ts");
const { subscribe } = await import("../src/core/events.ts");

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function seedCurriculum(
  options: { budget?: number; completed?: number[] } = {},
): void {
  fs.rmSync(CURRICULUM_FILES.courses, { force: true });
  fs.rmSync(CURRICULUM_FILES.terms, { force: true });
  fs.mkdirSync(path.dirname(CURRICULUM_FILES.courses), { recursive: true });
  fs.writeFileSync(
    CURRICULUM_FILES.terms,
    JSON.stringify({
      terms: [
        {
          termId: "term_1",
          name: "Term",
          startDate: "2030-01-01",
          endDate: "2030-06-01",
          active: true,
          ...(options.budget !== undefined
            ? { dailyBudgetMinutes: options.budget }
            : {}),
        },
      ],
    }),
  );
  fs.writeFileSync(
    CURRICULUM_FILES.courses,
    JSON.stringify({
      courses: [
        {
          courseId: "MATH1207",
          termId: "term_1",
          title: "Probability Theory",
          memoryPoolId: "formal_derivation",
          lifecycle: "active",
          prerequisiteCourseIds: [],
          assessmentProfile: { formats: [] },
          targetRetentionBand: [0.8, 0.9],
          currentChapterId: "ch_b",
          canvasCourseId: "93085",
        },
        {
          courseId: "EE2303",
          title: "Signals",
          memoryPoolId: "formal_derivation",
          lifecycle: "paused",
          prerequisiteCourseIds: [],
          assessmentProfile: { formats: [] },
          targetRetentionBand: [0.8, 0.9],
        },
      ],
      chapters: [
        {
          chapterId: "ch_a",
          courseId: "MATH1207",
          order: 1,
          title: "Conditioning",
          materializationStatus: "skeleton",
          nodeIds: [],
          ...(options.completed?.includes(1)
            ? { completedAt: "2026-12-01T00:00:00.000Z" }
            : {}),
        },
        {
          chapterId: "ch_b",
          courseId: "MATH1207",
          order: 2,
          title: "Expectation",
          materializationStatus: "skeleton",
          nodeIds: [],
          ...(options.completed?.includes(2)
            ? { completedAt: "2026-12-02T00:00:00.000Z" }
            : {}),
        },
        {
          chapterId: "ch_c",
          courseId: "EE2303",
          order: 1,
          title: "Convolution",
          materializationStatus: "skeleton",
          nodeIds: [],
        },
      ],
      milestones: [],
      deferredNodeIdsByCourse: {},
    }),
  );
}

describe("explicit daily budget", () => {
  it("wins over the term default, keeps 0, and expires with the local date", async () => {
    seedCurriculum({ budget: 90 });
    clearExplicitBudget();
    const base = await getTodayQueue({
      nowMs: Date.parse("2030-03-05T10:00:00Z"),
    });
    assert.equal(
      base.budgetMinutes,
      90,
      "term default without an explicit budget",
    );

    writeExplicitBudget(0, Date.parse("2030-03-05T10:00:00Z"));
    const zero = await getTodayQueue({
      nowMs: Date.parse("2030-03-05T11:00:00Z"),
    });
    assert.equal(zero.budgetMinutes, 0, "0 is a real budget");

    writeExplicitBudget(30, Date.parse("2030-03-05T10:00:00Z"));
    const overridden = await getTodayQueue({
      nowMs: Date.parse("2030-03-05T11:00:00Z"),
    });
    assert.equal(overridden.budgetMinutes, 30);

    // A read never writes the budget file.
    clearExplicitBudget();
    await getTodayQueue({ nowMs: Date.parse("2030-03-05T12:00:00Z") });
    assert.equal(
      readExplicitBudget(Date.parse("2030-03-05T12:00:00Z")),
      undefined,
    );

    // Next local day the stored budget no longer applies.
    writeExplicitBudget(45, Date.parse("2030-03-05T10:00:00Z"));
    assert.equal(
      readExplicitBudget(Date.parse("2030-03-06T10:00:00Z")),
      undefined,
    );
    const nextDay = await getTodayQueue({
      nowMs: Date.parse("2030-03-06T10:00:00Z"),
    });
    assert.equal(nextDay.budgetMinutes, 90, "the term default returns");
  });

  it("uses the shared Shanghai day regardless of host TZ", () => {
    const beforeMidnight = Date.parse("2030-03-05T15:59:59Z");
    const afterMidnight = Date.parse("2030-03-05T16:00:01Z");
    assert.equal(sharedLocalDate(beforeMidnight), "2030-03-05");
    assert.equal(sharedLocalDate(afterMidnight), "2030-03-06");
    assert.equal(localDateIso(beforeMidnight), summaryDate(beforeMidnight));
    assert.equal(localDateIso(afterMidnight), summaryDate(afterMidnight));
    writeExplicitBudget(0, beforeMidnight);
    assert.equal(readExplicitBudgetRecord(beforeMidnight)?.date, "2030-03-05");
    assert.equal(
      readExplicitBudget(beforeMidnight),
      0,
      "0 is a real rest-day budget",
    );
    assert.equal(
      readExplicitBudget(afterMidnight),
      undefined,
      "the old day expires",
    );
    clearExplicitBudget();
  });

  it("schedules the exact next Shanghai midnight", () => {
    assert.equal(
      nextLearningMidnightDelay(Date.parse("2030-03-05T15:59:59Z")),
      1000,
    );
    assert.equal(
      nextLearningMidnightDelay(Date.parse("2030-03-05T16:00:01Z")),
      86_399_000,
    );
  });

  it("rejects out-of-range values and tolerates corrupt files", () => {
    assert.throws(() => writeExplicitBudget(-1), RangeError);
    assert.throws(() => writeExplicitBudget(1441), RangeError);
    assert.throws(() => writeExplicitBudget(1.5), RangeError);
    seedCurriculum();
    fs.mkdirSync(path.dirname(path.join(TMP_ROOT, "data")), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(TMP_ROOT, "data", "learning-budget.json"),
      "{oops",
    );
    assert.equal(readExplicitBudget(), undefined);
    assert.equal(readExplicitBudgetRecord(), undefined);
    clearExplicitBudget();
    assert.equal(localDateIso(Date.parse("2030-03-05T10:00:00Z")).length, 10);
  });
});

describe("learning summary", () => {
  it("writes the documented shape and reads back as current", async () => {
    seedCurriculum({ completed: [1] });
    clearExplicitBudget();
    const nowMs = Date.parse("2030-03-05T10:00:00Z");
    await refreshLearningSummary(nowMs);

    const raw = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    assert.equal(raw.version, 1);
    assert.match(raw.generatedAt, /^2030-03-05T18:00:00\+08:00$/);
    assert.equal(raw.date, summaryDate(nowMs));
    assert.equal(raw.budgetMinutes, 180);
    assert.equal(raw.availableMinutes, 180);
    assert.equal(raw.budgetAssumption, "fallback_default");
    assert.equal(raw.nextAction, undefined);
    assert.deepEqual(
      raw.courses.map((course: { id: string }) => course.id),
      ["MATH1207", "EE2303"],
    );
    const math = raw.courses[0];
    assert.equal(math.title, "Probability Theory");
    assert.equal(math.term, "Term");
    assert.equal(math.completed, 1);
    assert.equal(math.total, 2);
    assert.equal(math.currentChapter, "Expectation");
    assert.equal(math.canvasCourseId, "93085");
    assert.equal(raw.courses[1].currentChapter, undefined);
    assert.deepEqual(raw.today, []);

    const result = readLearningSummary(nowMs);
    assert.equal(result.status, "current");
    assert.deepEqual(result.summary, raw);
  });

  it("marks an earlier day stale, corrupt JSON invalid and a future version invalid", () => {
    seedCurriculum();
    const file = learningSummaryPath();
    const nowMs = Date.parse("2030-03-05T10:00:00Z");
    const write = (value: unknown) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    const base = {
      version: 1,
      generatedAt: summaryTimestamp(nowMs),
      date: "2030-03-04",
      budgetMinutes: 60,
      availableMinutes: 60,
      budgetAssumption: "term_default",
      courses: [],
      today: [],
    };
    write(base);
    assert.equal(readLearningSummary(nowMs).status, "stale");
    assert.ok(
      readLearningSummary(nowMs).summary,
      "a stale file still carries its courses",
    );

    write({ ...base, date: "2030-03-06" });
    const future = readLearningSummary(nowMs);
    assert.equal(future.status, "invalid");
    assert.equal(
      future.summary?.courses.length,
      0,
      "a future-dated file keeps its readable course list",
    );

    write({ ...base, version: 2, date: "2030-03-05" });
    assert.equal(readLearningSummary(nowMs).status, "invalid");

    write({ ...base, date: "2030-03-05", availableMinutes: 61 });
    assert.equal(readLearningSummary(nowMs).status, "invalid");
    write({ ...base, date: "2030-03-05", budgetAssumption: "scenario_override" });
    assert.equal(readLearningSummary(nowMs).status, "invalid");
    write({ ...base, date: "2030-03-05", availableMinutes: 30 });
    assert.equal(readLearningSummary(nowMs).status, "current");

    write({
      ...base,
      date: "2030-03-05",
      nextAction: { kind: "continue", title: "Waiting", courseId: "C" },
    });
    assert.deepEqual(readLearningSummary(nowMs).summary?.nextAction, {
      kind: "continue",
      title: "Waiting",
      courseId: "C",
    });
    write({
      ...base,
      date: "2030-03-05",
      nextAction: { kind: "continue", title: "Waiting", activityRef: "a1_bad" },
    });
    assert.equal(readLearningSummary(nowMs).status, "invalid");

    const actionRef = encodeActivityReference({
      date: "2030-03-05",
      courseId: "C",
      itemId: "q:new_encode:n1",
    });
    write({
      ...base,
      date: "2030-03-05",
      today: [
        {
          courseId: "C",
          title: "Next",
          action: "new_encode",
          minutes: 20,
          activityRef: actionRef,
        },
      ],
      nextAction: {
        kind: "activity",
        title: "Next",
        courseId: "C",
        activityRef: actionRef,
      },
    });
    assert.deepEqual(readLearningSummary(nowMs).summary?.nextAction, {
      kind: "activity",
      title: "Next",
      courseId: "C",
      activityRef: actionRef,
    });
    write({
      ...base,
      date: "2030-03-05",
      today: [
        {
          courseId: "C",
          title: "Next",
          action: "new_encode",
          minutes: 20,
          activityRef: actionRef,
        },
      ],
      nextAction: {
        kind: "activity",
        title: "Next",
        courseId: "D",
        activityRef: actionRef,
      },
    });
    assert.equal(readLearningSummary(nowMs).status, "invalid");
    write({
      ...base,
      date: "2030-03-05",
      nextAction: {
        kind: "activity",
        title: "Next",
        courseId: "C",
        activityRef: actionRef,
      },
    });
    assert.equal(
      readLearningSummary(nowMs).status,
      "invalid",
      "an activity action must match a current today item",
    );

    const legacy = { ...base, date: "2030-03-05" } as Record<string, unknown>;
    delete legacy.availableMinutes;
    delete legacy.budgetAssumption;
    write(legacy);
    assert.equal(readLearningSummary(nowMs).status, "current");

    write({
      ...base,
      date: "2030-03-05",
      courses: [
        {
          id: "X",
          title: "Course",
          term: 3,
          lifecycle: "active",
          completed: 0,
          total: 1,
        },
      ],
    });
    assert.equal(readLearningSummary(nowMs).status, "invalid");

    write({
      ...base,
      date: "2030-03-05",
      courses: [{ id: "X", completed: 3, total: 2 }],
    });
    assert.equal(readLearningSummary(nowMs).status, "invalid");

    const duplicateRef = encodeActivityReference({
      date: "2030-03-05",
      itemId: "q:new_encode:n1",
    });
    write({
      ...base,
      date: "2030-03-05",
      today: [
        {
          title: "A",
          action: "new_encode",
          minutes: 5,
          activityRef: duplicateRef,
        },
        {
          title: "B",
          action: "new_encode",
          minutes: 5,
          activityRef: duplicateRef,
        },
      ],
    });
    assert.equal(readLearningSummary(nowMs).status, "invalid");

    fs.writeFileSync(file, "{nope");
    assert.equal(readLearningSummary(nowMs).status, "invalid");

    fs.rmSync(file, { force: true });
    assert.equal(readLearningSummary(nowMs).status, "missing");
  });

  it("is derived from the same queue the app shows without consuming it", async () => {
    seedCurriculum();
    const nowMs = Date.parse("2030-03-05T10:00:00Z");
    let hookCalls = 0;
    const { registerQueueReadHook } =
      await import("../src/server/queue-service.ts");
    registerQueueReadHook(() => {
      hookCalls += 1;
    });
    try {
      const summary = await computeLearningSummary(nowMs);
      assert.equal(hookCalls, 0, "the export never consumes the inbox hook");
      assert.equal(summary.today.length, 0);
    } finally {
      registerQueueReadHook(undefined);
    }
  });

  it("publishes 0 at 23:59:59 and the term default after midnight", async () => {
    seedCurriculum();
    clearExplicitBudget();
    const before = Date.parse("2030-03-05T15:59:59Z");
    const after = Date.parse("2030-03-05T16:00:01Z");
    writeExplicitBudget(0, before);
    setLearningSummaryClock(() => before);
    await refreshLearningSummary();
    let stored = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    assert.equal(stored.date, "2030-03-05");
    assert.equal(stored.budgetMinutes, 0, "0 is a real rest-day budget");
    assert.equal(stored.availableMinutes, 0);
    assert.equal(stored.budgetAssumption, "manual_today");
    setLearningSummaryClock(() => after);
    await refreshLearningSummary();
    stored = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    assert.equal(stored.date, "2030-03-06");
    assert.equal(
      stored.budgetMinutes,
      180,
      "the 180-minute fallback applies on the new day",
    );
    assert.equal(stored.availableMinutes, 180);
    assert.equal(stored.budgetAssumption, "fallback_default");
    setLearningSummaryClock(null);
    stopLearningSummaryExport();
  });

  it("never emits a queue event when it refreshes", async () => {
    seedCurriculum();
    const seen: string[] = [];
    const off = subscribe((event) => {
      seen.push(event.type);
    });
    try {
      await refreshLearningSummary(Date.parse("2030-03-05T10:00:00Z"));
    } finally {
      off();
    }
    assert.equal(seen.includes("queue-changed"), false);
    assert.equal(seen.includes("curriculum-changed"), false);
  });

  it("keeps the last complete file when a refresh cannot compute", async () => {
    seedCurriculum();
    clearExplicitBudget();
    const nowMs = Date.parse("2030-03-05T10:00:00Z");
    await refreshLearningSummary(nowMs);
    const before = fs.readFileSync(learningSummaryPath(), "utf-8");
    const courses = fs.readFileSync(CURRICULUM_FILES.courses, "utf-8");
    fs.writeFileSync(CURRICULUM_FILES.courses, "{corrupt");
    try {
      await refreshLearningSummary(nowMs);
      assert.equal(fs.readFileSync(learningSummaryPath(), "utf-8"), before);
      assert.ok(lastLearningSummaryError());
    } finally {
      fs.writeFileSync(CURRICULUM_FILES.courses, courses);
      await refreshLearningSummary(nowMs);
    }
  });
});

describe("midnight export timer", () => {
  it("installs one timer and clears it on stop", () => {
    stopLearningSummaryExport();
    assert.equal(learningSummaryMidnightScheduled(), false);
    startLearningSummaryExport();
    assert.equal(learningSummaryMidnightScheduled(), true);
    stopLearningSummaryExport();
    assert.equal(learningSummaryMidnightScheduled(), false);
    startLearningSummaryExport();
    startLearningSummaryExport();
    assert.equal(
      learningSummaryMidnightScheduled(),
      true,
      "idempotent startup",
    );
    stopLearningSummaryExport();
  });
});
