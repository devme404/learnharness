/**
 * B5.1 — summary result/risk/activity fields without inventing duration.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-activities-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  computeLearningSummary,
  readLearningSummary,
  refreshLearningSummary,
  learningSummaryPath,
  writeExplicitBudget,
  clearExplicitBudget,
} = await import("../src/server/index.ts");
const { createInitialDerivedNodeState } = await import("../src/core/index.ts");

after(async () => {
  clearExplicitBudget();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("learning summary results and activities", () => {
  it("reports risks, assumptions, time source and activities with no invented duration", async () => {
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
      courses: [
        {
          courseId: "course_a",
          termId: "t1",
          title: "Probability",
          goal: "Master conditioning",
          memoryPoolId: "formal_derivation",
          lifecycle: "active",
          prerequisiteCourseIds: [],
          assessmentProfile: { formats: [] },
          targetRetentionBand: [0.8, 0.9],
        },
      ],
      chapters: [
        {
          chapterId: "ch1",
          courseId: "course_a",
          order: 1,
          title: "Conditioning",
          materializationStatus: "materialized",
          nodeIds: ["n1"],
          estimatedMinutes: 30,
        },
      ],
      milestones: [
        {
          milestoneId: "m1",
          courseId: "course_a",
          title: "Midterm",
          kind: "exam",
          dueDate: "2030-03-12T04:00:00.000Z",
          chapterIds: ["ch1"],
          targetRetention: 0.8,
        },
      ],
      constraints: [],
    });
    stores.graphStore.appendScopedNode({
      id: "n1",
      canonicalKey: "n1",
      name: "Conditioning",
      statement: "P(A|B)",
      courseIds: ["course_a"],
      nodeRole: "concept",
      bearer: { kind: "abstract_formal", entity: "test" },
      regime: ["standard"],
      corePolarity: "positive",
      kliType: "principle",
      repTags: ["symbolic"],
      surfaceTerms: [{ term: "Conditioning", lang: "en" }],
      aliases: [],
      provenance: [],
      createdAt: "2030-03-01T00:00:00.000Z",
    });
    const nowMs = Date.parse("2030-03-05T02:00:00.000Z");
    writeExplicitBudget(0, nowMs);
    const chat = stores.chatStore.createChat(
      "Conditioning review",
      "practice",
      { courseId: "course_a", chapterId: "ch1" },
      "a1_activityRef123",
    );
    stores.chatStore.setChatCompleted(chat.id, "2030-03-05T02:20:00.000Z");
    const inProgress = stores.chatStore.createChat(
      "Active session",
      "teach",
      { courseId: "course_a", chapterId: "ch1" },
    );
    const summary = await computeLearningSummary(nowMs);
    assert.equal(summary.timeSource, "dtudy-autonomous");
    assert.equal(summary.courses[0]!.goal, "Master conditioning");
    assert.ok(Array.isArray(summary.goalRisks));
    assert.equal(summary.goalRisks![0]!.milestoneId, "m1");
    assert.equal(summary.goalRisks![0]!.riskStatus, "unknown");
    assert.ok(summary.goalRisks![0]!.riskReasons.length > 0);
    assert.ok("projectedReadiness" in summary.goalRisks![0]! === false);
    assert.ok(summary.forecastAssumptions!.length >= 1);
    assert.equal(summary.forecastAssumptions![0]!.date, "2030-03-05");
    assert.equal(summary.forecastAssumptions![0]!.budgetMinutes, 0);
    assert.equal(summary.completedActivities!.length, 1);
    assert.equal(summary.completedActivities![0]!.id, chat.id);
    assert.equal(summary.completedActivities![0]!.activityRef, "a1_activityRef123");
    assert.equal(summary.completedActivities![0]!.durationMinutes, null);
    assert.equal(summary.completedActivities![0]!.durationSource, null);
    assert.equal(summary.inProgressActivities!.length, 1);
    assert.equal(summary.inProgressActivities![0]!.id, inProgress.id);
    assert.equal(summary.inProgressActivities![0]!.durationMinutes, null);
    assert.equal(summary.durationCalibration!.status, "insufficient_data");
    assert.equal(summary.durationCalibration!.sampleCount, 0);
    assert.equal(summary.durationCalibration!.missingCount, 1);

    await refreshLearningSummary(nowMs);
    const raw = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    const read = readLearningSummary(nowMs);
    assert.equal(read.status, "current");
    assert.deepEqual(read.summary, raw);
    assert.equal(raw.completedActivities.length, 1);
    // Replaying the same refresh never double-counts an activity.
    await refreshLearningSummary(nowMs);
    const again = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    assert.equal(again.completedActivities.length, 1);
  });
});
