/**
 * Cold-start summary publication rechecks Personal System follow input once
 * after establishing or changing the course mapping Personal System uses.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-recompute-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");
const runtimeDir = path.join(TMP_ROOT, "runtime");
fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
fs.chmodSync(runtimeDir, 0o700);
process.env.XDG_RUNTIME_DIR = runtimeDir;
// Explicit synthetic Personal System endpoint; fetch is mocked in these tests.
process.env.PERSONAL_SYSTEM_PORT ??= "9";

const originalFetch = globalThis.fetch;
const { CURRICULUM_FILES } = await import("../config.ts");
const { stores } = await import("../src/server/stores.ts");
const {
  startHarnessStartup,
  waitForHarnessStartup,
} = await import("../src/server/startup.ts");
const {
  learningSummaryPath,
  readLearningSummary,
  refreshLearningSummary,
  summaryDate,
  stopLearningSummaryExport,
} = await import("../src/server/learning-summary.ts");
const { stopLearningChannel } = await import("../src/server/learning-channel.ts");

let calls = 0;

before(() => {
  const today = summaryDate(Date.now());
  fs.mkdirSync(path.dirname(CURRICULUM_FILES.courses), { recursive: true });
  fs.writeFileSync(
    CURRICULUM_FILES.terms,
    JSON.stringify({
      terms: [
        {
          termId: "t1",
          name: "Term",
          startDate: "2020-01-01",
          endDate: "2100-06-01",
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
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).includes("/api/learning/planner-input")) {
      throw new Error(`Unexpected network request: ${String(input)}`);
    }
    calls += 1;
    const mappingVisible = fs.existsSync(learningSummaryPath());
    const day = summaryDate(Date.now());
    return Response.json({
      followConfirmed: true,
      timezone: "Asia/Shanghai",
      date: day,
      days: [
        {
          date: day,
          slots: [
            {
              start: "00:00",
              end: "24:00",
              ...(mappingVisible ? { courseId: "course_a" } : {}),
            },
          ],
          hardMaxMinutes: mappingVisible ? 45 : 20,
        },
      ],
    });
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = originalFetch;
  stopLearningSummaryExport();
  await stopLearningChannel();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("learning summary startup recompute", () => {
  it("publishes the follow-corrected summary before startup reports ready, once", async () => {
    const pending = startHarnessStartup();
    assert.equal(startHarnessStartup(), pending);
    await pending;
    const waited = await waitForHarnessStartup();
    assert.equal(waited.skipped, false);
    assert.equal(calls, 2, "one initial publish plus one bounded mapping recheck");
    const read = readLearningSummary(Date.now());
    assert.equal(read.status, "current");
    assert.equal(read.summary?.timeSource, "ps-follow-slots");
    assert.equal(read.summary?.budgetMinutes, 90);
    assert.equal(
      read.summary?.availableMinutes,
      45,
      "startup awaited the corrected follow result",
    );

    const state = stores.curriculumStore.readState();
    stores.curriculumStore.writeState({
      ...state,
      courses: state.courses.map((course) => ({
        ...course,
        canvasCourseId: "93086",
      })),
    });
    await refreshLearningSummary();
    assert.equal(calls, 4, "a mapping change triggers one bounded recheck");
    assert.equal(
      readLearningSummary(Date.now()).summary?.courses[0]?.canvasCourseId,
      "93086",
    );
    await refreshLearningSummary();
    assert.equal(calls, 5, "an unchanged mapping does not recompute again");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(calls, 5, "no self-triggered export loop");
  });
});
