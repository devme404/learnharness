/**
 * Session learning context (D3).
 *
 * A session saved at creation knows which course and chapter it belongs to.
 * These tests pin the record round-trip, the server-side validation that
 * refuses an unknown course/chapter before creating an empty chat, the
 * chapter-aware teacher context, and the "which session does Continue open"
 * rule.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-learning-context-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { stores } = await import("../src/server/stores.ts");
const chatsRoute = await import("../app/api/chats/route.ts");
const { findResumableSession } =
  await import("../components/workspace/use-courses-workspace.ts");
const { toLlmMessages } = await import("../src/core/native-messages.ts");
const { CURRICULUM_FILES } = await import("../config.ts");

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function seedCurriculum(): void {
  fs.rmSync(CURRICULUM_FILES.courses, { force: true });
  fs.mkdirSync(path.dirname(CURRICULUM_FILES.courses), { recursive: true });
  fs.writeFileSync(
    CURRICULUM_FILES.courses,
    JSON.stringify(
      {
        courses: [
          {
            courseId: "MATH1207",
            title: "Probability Theory",
            goal: "Reason about conditioning",
            memoryPoolId: "formal_derivation",
            lifecycle: "active",
            prerequisiteCourseIds: [],
            assessmentProfile: { formats: [] },
            targetRetentionBand: [0.8, 0.9],
          },
          {
            courseId: "EE2303",
            title: "Signals",
            memoryPoolId: "formal_derivation",
            lifecycle: "active",
            prerequisiteCourseIds: [],
            assessmentProfile: { formats: [] },
            targetRetentionBand: [0.8, 0.9],
          },
        ],
        chapters: [
          {
            chapterId: "ch_math_1",
            courseId: "MATH1207",
            order: 1,
            title: "Conditional Expectation",
            materializationStatus: "skeleton",
            nodeIds: [],
            keyPoints: ["tower property", "law of total expectation"],
          },
          {
            chapterId: "ch_ee_1",
            courseId: "EE2303",
            order: 1,
            title: "Convolution",
            materializationStatus: "skeleton",
            nodeIds: [],
          },
        ],
        milestones: [],
        deferredNodeIdsByCourse: {},
      },
      null,
      "\t",
    ),
  );
}

function post(body: Record<string, unknown>): Promise<Response> {
  return chatsRoute.POST(
    new Request("http://localhost/api/chats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function chatCount(): number {
  return stores.chatStore.listChats().length;
}

function graphContextText(chatId: string): string {
  const record = stores.chatStore.getChat(chatId)!;
  return toLlmMessages(record.messages)
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join(""),
    )
    .join("\n");
}

describe("learning context", () => {
  it("saves the course and chapter at creation and returns them in the session list", async () => {
    seedCurriculum();
    const res = await post({
      title: "Study Conditional Expectation",
      learningContext: { courseId: "MATH1207", chapterId: "ch_math_1" },
    });
    assert.equal(res.status, 200);
    const { id } = (await res.json()) as { id: string };
    const record = stores.chatStore.getChat(id)!;
    assert.deepEqual(record.learningContext, {
      courseId: "MATH1207",
      chapterId: "ch_math_1",
      source: "chapter",
      targetNodeIds: [],
      goal: "学习章节：Conditional Expectation",
    });
    const summary = stores.chatStore
      .listChats()
      .find((chat) => chat.id === id)!;
    assert.deepEqual(summary.learningContext, {
      courseId: "MATH1207",
      chapterId: "ch_math_1",
      source: "chapter",
      targetNodeIds: [],
      goal: "学习章节：Conditional Expectation",
    });
  });

  it("refuses an unknown course or a chapter from another course without creating a chat", async () => {
    seedCurriculum();
    const before = chatCount();
    const missingCourse = await post({
      title: "Ghost",
      learningContext: { courseId: "course_missing" },
    });
    assert.equal(missingCourse.status, 400);
    const missingChapter = await post({
      title: "Ghost",
      learningContext: { courseId: "MATH1207", chapterId: "ch_missing" },
    });
    assert.equal(missingChapter.status, 400);
    const crossCourse = await post({
      title: "Cross",
      learningContext: { courseId: "MATH1207", chapterId: "ch_ee_1" },
    });
    assert.equal(crossCourse.status, 400);
    assert.equal(chatCount(), before, "no empty chats were created");
  });

  it("gives the teacher the course goal and chapter outline even without concepts", async () => {
    seedCurriculum();
    const res = await post({
      title: "Study Conditional Expectation",
      learningContext: { courseId: "MATH1207", chapterId: "ch_math_1" },
    });
    const { id } = (await res.json()) as { id: string };
    const text = graphContextText(id);
    assert.match(text, /Probability Theory/);
    assert.match(text, /Conditional Expectation/);
    assert.match(text, /Reason about conditioning/);
    assert.match(text, /tower property/);
    // No extracted concepts: nothing pretends to be a proposition.
    assert.doesNotMatch(text, /Propositions \(id/);
  });

  it("keeps a free conversation free and a whole-course session course-only", async () => {
    seedCurriculum();
    const free = await post({ title: "Free talk" });
    const freeId = ((await free.json()) as { id: string }).id;
    assert.equal(stores.chatStore.getChat(freeId)!.learningContext, undefined);
    assert.equal(graphContextText(freeId), "");

    const whole = await post({
      title: "Whole course",
      learningContext: { courseId: "EE2303" },
    });
    const wholeId = ((await whole.json()) as { id: string }).id;
    const record = stores.chatStore.getChat(wholeId)!;
    assert.deepEqual(record.learningContext, {
      courseId: "EE2303",
      source: "course",
      targetNodeIds: [],
      goal: "学习课程：Signals",
    });
    assert.match(graphContextText(wholeId), /Signals/);
  });

  it("opens the newest unfinished teaching session for a chapter", () => {
    const base = {
      title: "t",
      createdAt: "2026-12-01T00:00:00.000Z",
      messageCount: 1,
      phase: "teach" as const,
      pendingQuestion: false,
      pendingProblem: false,
      busy: false,
      compacting: false,
    };
    const chats = [
      {
        ...base,
        id: "chat_b",
        updatedAt: "2026-12-02T00:00:00.000Z",
        kind: "teach" as const,
        learningContext: { courseId: "MATH1207", chapterId: "ch_math_1" },
      },
      {
        ...base,
        id: "chat_a",
        updatedAt: "2026-12-02T00:00:00.000Z",
        kind: "teach" as const,
        learningContext: { courseId: "MATH1207", chapterId: "ch_math_1" },
      },
      {
        ...base,
        id: "chat_newest",
        updatedAt: "2026-12-03T00:00:00.000Z",
        kind: "teach" as const,
        learningContext: { courseId: "MATH1207", chapterId: "ch_math_1" },
      },
      {
        ...base,
        id: "chat_finished",
        updatedAt: "2026-12-04T00:00:00.000Z",
        kind: "teach" as const,
        completedAt: "2026-12-04T00:00:00.000Z",
        learningContext: { courseId: "MATH1207", chapterId: "ch_math_1" },
      },
      {
        ...base,
        id: "chat_practice",
        updatedAt: "2026-12-05T00:00:00.000Z",
        kind: "practice" as const,
        learningContext: { courseId: "MATH1207", chapterId: "ch_math_1" },
      },
      {
        ...base,
        id: "chat_other_chapter",
        updatedAt: "2026-12-06T00:00:00.000Z",
        kind: "teach" as const,
        learningContext: { courseId: "MATH1207", chapterId: "ch_math_2" },
      },
      {
        ...base,
        id: "chat_other_course",
        updatedAt: "2026-12-07T00:00:00.000Z",
        kind: "teach" as const,
        learningContext: { courseId: "EE2303", chapterId: "ch_math_1" },
      },
    ];
    assert.equal(
      findResumableSession(chats, "MATH1207", "ch_math_1")?.id,
      "chat_newest",
    );
    assert.equal(
      findResumableSession(chats.slice(0, 2), "MATH1207", "ch_math_1")?.id,
      "chat_a",
      "a tie on updatedAt falls back to the lowest id",
    );
    assert.equal(findResumableSession(chats, "MATH1207", "ch_missing"), null);
    assert.equal(findResumableSession(chats, "MATH1207", undefined), null);
  });
});
