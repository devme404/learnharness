/**
 * Normal boot publishes the learning summary and exposes a readiness signal so
 * callers can distinguish startup publication from read-only query effects.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-startup-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");
const runtimeDir = path.join(TMP_ROOT, "runtime");
fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
fs.chmodSync(runtimeDir, 0o700);
process.env.XDG_RUNTIME_DIR = runtimeDir;

const { CURRICULUM_FILES } = await import("../config.ts");
const { startHarnessStartup, waitForHarnessStartup } =
  await import("../src/server/startup.ts");
const { stores } = await import("../src/server/stores.ts");
const { learningSummaryPath, stopLearningSummaryExport } =
  await import("../src/server/learning-summary.ts");
const { learningChannelPath, learningChannelStatus, stopLearningChannel } =
  await import("../src/server/learning-channel.ts");
const { readLearningSummary } = await import("../src/server/learning-summary.ts");

after(async () => {
  stopLearningSummaryExport();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("harness startup readiness", () => {
  it("publishes the initial learning summary before reporting ready", async () => {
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
            dailyBudgetMinutes: 60,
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
          },
        ],
        chapters: [],
        milestones: [],
        deferredNodeIdsByCourse: {},
      }),
    );
    const pending = startHarnessStartup();
    assert.equal(startHarnessStartup(), pending, "startup is once per process");
    await pending;
    const waited = await waitForHarnessStartup();
    assert.equal(waited.skipped, false);
    assert.equal(fs.existsSync(learningSummaryPath()), true);
    const read = readLearningSummary(Date.now());
    assert.equal(read.status, "current");
    assert.equal(read.summary?.courses[0]?.id, "course_a");
    assert.equal(learningChannelStatus().status, "listening");
    assert.equal(learningChannelPath(), path.join(runtimeDir, "dtudy", "learning.sock"));
    assert.equal(fs.existsSync(learningChannelPath()!), true);
    await stopLearningChannel();
  });
});
