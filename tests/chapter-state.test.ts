/**
 * Chapter learning-state derivation and learning-day countdowns.
 *
 * Personal completion, lecture coverage and concept readiness stay separate;
 * overdue is a schedule flag on the Asia/Shanghai learning day and never
 * inferred for undated or completed chapters. Malformed dates stay neutral.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calendarDayDiff,
  deriveChapterState,
  formatLearningCountdown,
  normalizeCalendarDate,
} from "../src/core/curriculum/chapter-state.ts";

const TODAY = "2026-12-18";

function chapter(
  overrides: Partial<Parameters<typeof deriveChapterState>[0]> = {},
) {
  return {
    chapterId: "ch_1",
    materializationStatus: "skeleton" as const,
    nodeIds: [],
    ...overrides,
  };
}

describe("chapter state taxonomy", () => {
  it("separates personal completion, lecture coverage and concept readiness", () => {
    const done = deriveChapterState(
      chapter({
        completedAt: "2026-12-01T00:00:00.000Z",
        externallyCoveredAt: "2026-12-02T00:00:00.000Z",
        materializationStatus: "materialized",
        targetDate: "2026-12-10",
      }),
      TODAY,
    );
    assert.equal(done.state, "done");
    assert.equal(done.label, "Done");
    assert.equal(done.completed, true);
    assert.equal(done.lectureCovered, true);
    assert.equal(done.overdue, false, "completed chapters are never overdue");

    const covered = deriveChapterState(
      chapter({
        externallyCoveredAt: "2026-12-02T00:00:00.000Z",
        materializationStatus: "materialized",
      }),
      TODAY,
    );
    assert.equal(covered.state, "lecture_covered");
    assert.equal(covered.label, "Lecture covered");
    assert.equal(covered.completed, false);
    assert.equal(covered.materialized, true);

    const ready = deriveChapterState(
      chapter({ materializationStatus: "materialized" }),
      TODAY,
    );
    assert.equal(ready.state, "concepts_ready");
    assert.equal(ready.label, "Concepts ready");
    assert.equal(ready.completed, false);
    assert.equal(ready.lectureCovered, false);

    const outline = deriveChapterState(chapter(), TODAY);
    assert.equal(outline.state, "outline");
    assert.equal(outline.label, "Outline");

    const queued = deriveChapterState(
      chapter({ materializationStatus: "queued" }),
      TODAY,
    );
    assert.equal(queued.state, "outline");

    const skipped = deriveChapterState(
      chapter({ materializationStatus: "skipped" }),
      TODAY,
    );
    assert.equal(skipped.state, "skipped");
    assert.equal(skipped.label, "Skipped");
  });

  it("flags overdue only for dated, incomplete chapters before the learning day", () => {
    const overdue = deriveChapterState(
      chapter({ targetDate: "2026-12-16" }),
      TODAY,
    );
    assert.equal(overdue.overdue, true);
    assert.equal(overdue.overdueDays, 2);
    assert.equal(overdue.daysUntilTarget, -2);

    const dueToday = deriveChapterState(
      chapter({ targetDate: "2026-12-18" }),
      TODAY,
    );
    assert.equal(dueToday.overdue, false);
    assert.equal(dueToday.daysUntilTarget, 0);

    const future = deriveChapterState(
      chapter({ targetDate: "2026-12-25" }),
      TODAY,
    );
    assert.equal(future.overdue, false);
    assert.equal(future.daysUntilTarget, 7);

    const undated = deriveChapterState(chapter(), TODAY);
    assert.equal(undated.overdue, false);
    assert.equal(undated.targetDateIso, null);
    assert.equal(undated.daysUntilTarget, null);

    const malformed = deriveChapterState(
      chapter({ targetDate: "not-a-date" }),
      TODAY,
    );
    assert.equal(malformed.overdue, false);
    assert.equal(malformed.targetDateIso, null);
    assert.equal(malformed.daysUntilTarget, null);
  });

  it("accepts ISO timestamps as calendar dates and rejects impossible dates", () => {
    assert.equal(normalizeCalendarDate("2026-12-18T23:59:00+08:00"), "2026-12-18");
    assert.equal(normalizeCalendarDate("2026-02-30"), null);
    assert.equal(normalizeCalendarDate(""), null);
    assert.equal(calendarDayDiff("2026-12-18", "2026-12-18"), 0);
    assert.equal(calendarDayDiff("bad", "2026-12-18"), null);
  });
});

describe("learning-day countdown labels", () => {
  it("uses one shared day for due, urgent and overdue labels", () => {
    assert.equal(formatLearningCountdown("2026-12-18", TODAY).label, "Due today");
    assert.equal(
      formatLearningCountdown("2026-12-19", TODAY).label,
      "Due tomorrow",
    );
    assert.equal(formatLearningCountdown("2026-12-22", TODAY).label, "In 4d");
    assert.equal(formatLearningCountdown("2026-12-22", TODAY).urgent, true);
    assert.equal(formatLearningCountdown("2027-01-10", TODAY).urgent, false);
    const late = formatLearningCountdown("2026-12-15", TODAY);
    assert.equal(late.label, "3d overdue");
    assert.equal(late.overdue, true);
    assert.equal(late.urgent, true);
  });

  it("keeps malformed dates neutral and never claims overdue", () => {
    const malformed = formatLearningCountdown("sometime", TODAY);
    assert.equal(malformed.label, "sometime");
    assert.equal(malformed.urgent, false);
    assert.equal(malformed.overdue, false);
    assert.equal(malformed.days, null);
    const empty = formatLearningCountdown(undefined, TODAY);
    assert.equal(empty.label, "");
    assert.equal(empty.overdue, false);
  });
});
