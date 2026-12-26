/**
 * The published summary separates the raw budget from clipped availability
 * and retains the budget source while using Personal System follow slots.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-budget-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");
// Explicit synthetic Personal System endpoint; fetch is mocked in these tests.
process.env.PERSONAL_SYSTEM_PORT ??= "9";

const { stores } = await import("../src/server/stores.ts");
const {
  refreshLearningSummary,
  readLearningSummary,
  learningSummaryPath,
} = await import("../src/server/learning-summary.ts");
const { writeExplicitBudget, clearExplicitBudget } =
  await import("../src/server/daily-budget.ts");
const { CURRICULUM_FILES } = await import("../config.ts");

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");
const TODAY = "2030-03-05";
const originalFetch = globalThis.fetch;

after(async () => {
  globalThis.fetch = originalFetch;
  clearExplicitBudget();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function seed(): void {
  fs.mkdirSync(path.dirname(CURRICULUM_FILES.courses), { recursive: true });
  fs.writeFileSync(
    CURRICULUM_FILES.terms,
    JSON.stringify({
      terms: [
        {
          termId: "t1",
          name: "Term",
          startDate: "2030-01-01",
          endDate: "2030-06-01",
          active: true,
          dailyBudgetMinutes: 90,
        },
      ],
    }),
  );
  fs.writeFileSync(
    CURRICULUM_FILES.courses,
    JSON.stringify({
      courses: [
        {
          courseId: "course_a",
          termId: "t1",
          title: "Probability",
          memoryPoolId: "formal_derivation",
          lifecycle: "active",
          prerequisiteCourseIds: [],
          assessmentProfile: { formats: [] },
          targetRetentionBand: [0.8, 0.9],
          canvasCourseId: "93085",
        },
      ],
      chapters: [],
      milestones: [],
      deferredNodeIdsByCourse: {},
    }),
  );
}

function mockFollowInput(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).includes("/api/learning/planner-input")) {
      throw new Error(`Unexpected network request: ${String(input)}`);
    }
    return Response.json({
      followConfirmed: true,
      timezone: "Asia/Shanghai",
      date: TODAY,
      days: [
        {
          date: TODAY,
          slots: [{ start: "00:00", end: "24:00" }],
          hardMaxMinutes: 20,
        },
      ],
    });
  }) as typeof fetch;
}

describe("learning summary budget contract", () => {
  it("publishes raw budget, clipped availability and the source assumption", async () => {
    seed();
    clearExplicitBudget();
    mockFollowInput();
    await refreshLearningSummary(NOW_MS);
    const raw = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    assert.equal(raw.budgetMinutes, 90, "raw term budget is not clipped by availability");
    assert.equal(raw.availableMinutes, 20, "availability is clipped by the authorization cap");
    assert.equal(raw.budgetAssumption, "term_default");
    assert.equal(raw.timeSource, "ps-follow-slots");
    const parsed = readLearningSummary(NOW_MS);
    assert.equal(parsed.status, "current");
    assert.equal(parsed.summary?.budgetMinutes, 90);
    assert.equal(parsed.summary?.availableMinutes, 20);
    assert.equal(parsed.summary?.budgetAssumption, "term_default");

    writeExplicitBudget(0, NOW_MS);
    await refreshLearningSummary(NOW_MS);
    const zero = readLearningSummary(NOW_MS).summary;
    assert.equal(zero?.budgetMinutes, 0, "an explicit rest day keeps raw zero");
    assert.equal(zero?.availableMinutes, 0);
    assert.equal(zero?.budgetAssumption, "manual_today");
  });
});
