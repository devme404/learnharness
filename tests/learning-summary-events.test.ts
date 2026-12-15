/**
 * Conversation lifecycle changes (lesson or practice Finish) republish the
 * read-only summary so Personal System sees current completed/in-progress
 * activities without asking Dtudy to refresh manually.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-events-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  learningSummaryPath,
  readLearningSummary,
  startLearningSummaryExport,
  stopLearningSummaryExport,
} = await import("../src/server/learning-summary.ts");
const { completeChatSession } =
  await import("../src/server/session-lifecycle.ts");
const { POST: completePost } = await import(
  "../app/api/chats/[id]/complete/route.ts"
);
const { CURRICULUM_FILES } = await import("../config.ts");

function seedCurriculum(): void {
  fs.mkdirSync(path.dirname(CURRICULUM_FILES.courses), { recursive: true });
  fs.writeFileSync(
    CURRICULUM_FILES.terms,
    JSON.stringify({
      terms: [
        {
          termId: "t1",
          name: "Term",
          startDate: "2026-01-01",
          endDate: "2027-06-01",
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
}

after(async () => {
  stopLearningSummaryExport();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("learning summary publishes on session lifecycle events", () => {
  it("republishes after completing a practice session without extraction", async () => {
    seedCurriculum();
    stopLearningSummaryExport();
    await startLearningSummaryExport();
    const chat = stores.chatStore.createChat(
      "Practice session",
      "practice",
      { courseId: "course_a" },
    );
    const completed = await completeChatSession(chat.id, {
      skipExtraction: true,
      nowIso: new Date().toISOString(),
    });
    assert.equal(completed.ok, true);
    const deadline = Date.now() + 3000;
    let found = false;
    while (Date.now() < deadline) {
      const read = readLearningSummary(Date.now());
      if (
        read.status === "current" &&
        (read.summary?.completedActivities ?? []).some((activity) => activity.id === chat.id)
      ) {
        found = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(found, true, `summary exists: ${fs.existsSync(learningSummaryPath())}`);
    const read = readLearningSummary(Date.now());
    const activity = (read.summary?.completedActivities ?? []).find(
      (item) => item.id === chat.id,
    );
    assert.equal(activity?.status, "completed");
    assert.equal(activity?.durationMinutes, null);
    assert.equal(activity?.durationSource, null);
    assert.equal(read.summary?.durationCalibration?.status, "insufficient_data");
    assert.equal(read.summary?.durationCalibration?.sampleCount, 0);
  });

  it("publishes a completed activity before the Finish response returns", async () => {
    seedCurriculum();
    stopLearningSummaryExport();
    await startLearningSummaryExport();
    const chat = stores.chatStore.createChat(
      "First-return finish",
      "practice",
      { courseId: "course_a" },
    );
    const response = await completePost(
      new Request(`http://test/api/chats/${chat.id}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skipExtraction: true }),
      }),
      { params: Promise.resolve({ id: chat.id }) },
    );
    assert.equal(response.status, 200);
    const immediate = readLearningSummary(Date.now());
    assert.equal(immediate.status, "current");
    const activity = (immediate.summary?.completedActivities ?? []).find(
      (item) => item.id === chat.id,
    );
    assert.ok(activity, "summary is already current when Finish returns");
    assert.equal(activity.status, "completed");
    assert.equal(activity.durationMinutes, null);
  });
});
