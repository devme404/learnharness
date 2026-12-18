/**
 * Learning summary next-action projection: Today's one Continue rule using
 * real transcript-derived pending flags, then the first referenced queue item.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-next-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  computeLearningSummary,
  readLearningSummary,
  refreshLearningSummary,
  learningSummaryPath,
  clearExplicitBudget,
} = await import("../src/server/index.ts");
const { writeExplicitBudget } = await import("../src/server/daily-budget.ts");
import type { LhMessage } from "../src/core/native-messages.ts";

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");

function seed(): void {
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
    milestones: [],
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
}

function danglingQuiz(): LhMessage {
  return {
    id: "m_pose",
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call_summary_q",
        name: "quiz",
        arguments: {
          question: "What is conditioning?",
          options: [{ label: "P(A|B)" }, { label: "P(A)+P(B)" }],
          correctAnswer: "P(A|B)",
          explanation: "Conditioning restricts the sample space.",
          type: "check",
          nodeId: "local-slug",
        },
      },
    ],
    timestamp: 1,
    stopReason: "toolUse",
    api: "faux",
    provider: "synthetic",
    model: "synthetic-test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  } as LhMessage;
}

after(async () => {
  clearExplicitBudget();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("learning summary nextAction", () => {
  it("prefers a real pending Continue session and otherwise the first referenced queue item", async () => {
    seed();
    clearExplicitBudget();
    writeExplicitBudget(60, NOW_MS);

    const closed = stores.chatStore.createChat("Finished check", undefined, {
      courseId: "course_a",
    });
    stores.chatStore.saveMessages(closed.id, [danglingQuiz()]);
    stores.chatStore.setChatCompleted(closed.id, "2030-03-05T02:05:00.000Z");
    const idle = stores.chatStore.createChat("Idle session", undefined, {
      courseId: "course_a",
    });

    const activitySummary = await computeLearningSummary(NOW_MS);
    assert.ok(activitySummary.today.length >= 1);
    const first = activitySummary.today[0]!;
    assert.ok(first.activityRef, "the queue attaches an opaque activity ref");
    assert.deepEqual(activitySummary.nextAction, {
      kind: "activity",
      title: first.title,
      ...(first.courseId ? { courseId: first.courseId } : {}),
      activityRef: first.activityRef,
    });

    const waiting = stores.chatStore.createChat("Waiting check", undefined, {
      courseId: "course_a",
      chapterId: "ch1",
    });
    stores.chatStore.saveMessages(waiting.id, [danglingQuiz()]);
    assert.equal(
      stores.chatStore.listChats().find((chat) => chat.id === waiting.id)
        ?.pendingQuestion,
      true,
    );
    assert.equal(
      stores.chatStore.listChats().find((chat) => chat.id === idle.id)
        ?.pendingQuestion,
      false,
    );

    const continueSummary = await computeLearningSummary(NOW_MS);
    assert.deepEqual(continueSummary.nextAction, {
      kind: "continue",
      title: "Waiting check",
      courseId: "course_a",
    });
    assert.equal(
      "id" in (continueSummary.nextAction ?? {}),
      false,
      "the summary action carries no private session id",
    );

    await refreshLearningSummary(NOW_MS);
    const read = readLearningSummary(NOW_MS);
    assert.equal(read.status, "current");
    assert.deepEqual(read.summary?.nextAction, continueSummary.nextAction);
    const raw = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    assert.deepEqual(raw.nextAction, continueSummary.nextAction);
  });
});
