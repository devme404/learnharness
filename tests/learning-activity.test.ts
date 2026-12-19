/**
 * A2 — exact queue activity references, resolution and idempotent starts.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-activity-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  encodeActivityReference,
  decodeActivityReference,
  learningDateIso,
  queueItemActivityRef,
} = await import("../src/core/index.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const {
  resolveQueueActivity,
  startQueueActivity,
} = await import("../src/server/learning-activity.ts");
const startRoute = await import("../app/api/queue/start/route.ts");
const activityRoute = await import("../app/api/queue/activity/route.ts");

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function scopedNode(id: string, name: string, courseId: string) {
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

before(() => {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "t1",
        name: "Term",
        startDate: "2030-01-01",
        endDate: "2030-12-31",
        active: true,
        dailyBudgetMinutes: 90,
      },
    ],
    courses: [
      {
        courseId: "course_a",
        termId: "t1",
        title: "Course A",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        currentChapterId: "ch_a2",
      },
      {
        courseId: "course_b",
        termId: "t1",
        title: "Course B",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        currentChapterId: "ch_b1",
      },
      {
        courseId: "course_arch",
        termId: "t1",
        title: "Archived",
        memoryPoolId: "formal_derivation",
        lifecycle: "archived",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
      },
    ],
    chapters: [
      {
        chapterId: "ch_a1",
        courseId: "course_a",
        order: 1,
        title: "Chapter A1",
        materializationStatus: "materialized",
        nodeIds: ["n_a1"],
      },
      {
        chapterId: "ch_a2",
        courseId: "course_a",
        order: 2,
        title: "Chapter A2",
        materializationStatus: "materialized",
        nodeIds: ["n_a2"],
      },
      {
        chapterId: "ch_b1",
        courseId: "course_b",
        order: 1,
        title: "Chapter B1",
        materializationStatus: "materialized",
        nodeIds: ["n_b1"],
      },
      {
        chapterId: "ch_arch",
        courseId: "course_arch",
        order: 1,
        title: "Archived chapter",
        materializationStatus: "materialized",
        nodeIds: ["n_arch"],
      },
    ],
    milestones: [],
    constraints: [],
  });
  stores.graphStore.appendScopedNode(scopedNode("n_a1", "Same Name Node", "course_a"));
  stores.graphStore.appendScopedNode(scopedNode("n_a2", "Review Chapter Three", "course_a"));
  stores.graphStore.appendScopedNode(scopedNode("n_b1", "Same Name Node", "course_b"));
  stores.graphStore.appendScopedNode(scopedNode("n_arch", "Archived Node", "course_arch"));
});

describe("activity reference encoding", () => {
  it("round-trips date, optional course and item id in one opaque segment", () => {
    const ref = encodeActivityReference({
      date: "2030-03-05",
      courseId: "course_a",
      itemId: "q:new_encode:n_a1",
    });
    assert.match(ref, /^[A-Za-z0-9_-]{4,512}$/);
    assert.deepEqual(decodeActivityReference(ref), {
      date: "2030-03-05",
      courseId: "course_a",
      itemId: "q:new_encode:n_a1",
    });
    const noCourse = encodeActivityReference({
      date: "2030-03-05",
      itemId: "q:new_encode:n_free",
    });
    assert.deepEqual(decodeActivityReference(noCourse), {
      date: "2030-03-05",
      itemId: "q:new_encode:n_free",
    });
  });

  it("rejects malformed, non-canonical and extra-field references", () => {
    assert.equal(decodeActivityReference(""), null);
    assert.equal(decodeActivityReference("a1_abc"), null);
    assert.equal(decodeActivityReference("v1_abc"), null);
    const valid = encodeActivityReference({
      date: "2030-03-05",
      itemId: "q:new_encode:n1",
    });
    assert.equal(decodeActivityReference(`${valid}=`), null);
    const extra = "a1_" + Buffer.from(
      JSON.stringify({
        v: 1,
        d: "2030-03-05",
        c: null,
        i: "q:new_encode:n1",
        path: "/etc/passwd",
      }),
    ).toString("base64url");
    assert.equal(decodeActivityReference(extra), null);
  });
});

describe("queue activity resolution and starts", () => {
  it("attaches valid activity references to current queue items", async () => {
    const nowMs = Date.parse("2030-03-05T02:00:00Z");
    const queue = await getTodayQueue({ nowMs });
    assert.ok(queue.items.length >= 2);
    for (const item of queue.items) {
      const ref = item.activityRef;
      assert.ok(ref);
      const decoded = decodeActivityReference(ref);
      assert.ok(decoded);
      assert.equal(decoded.date, learningDateIso(nowMs));
      assert.equal(decoded.itemId, item.itemId);
      assert.equal(decoded.courseId, item.courseId);
      assert.equal(ref, queueItemActivityRef(learningDateIso(nowMs), item));
    }
  });

  it("starts the exact course/chapter activity once, even on concurrent repeats", async () => {
    const nowMs = Date.parse("2030-03-05T02:00:00Z");
    const queue = await getTodayQueue({ nowMs });
    const itemB = queue.items.find(
      (item) => item.courseId === "course_b" && item.nodeId === "n_b1",
    );
    assert.ok(itemB?.activityRef, "course B item exists with the same node name");
    const ref = itemB!.activityRef!;
    const before = stores.chatStore.listChats().length;
    const [first, second] = await Promise.all([
      startQueueActivity(ref, nowMs),
      startQueueActivity(ref, nowMs),
    ]);
    assert.equal(first.status, "started");
    assert.equal(second.status, "resumed");
    assert.equal(first.chatId, second.chatId);
    assert.equal(stores.chatStore.listChats().length, before + 1);
    const chat = stores.chatStore.getChat(first.chatId!)!;
    assert.equal(chat.activityRef, ref);
    assert.equal(chat.learningContext?.courseId, "course_b");
    assert.equal(chat.learningContext?.chapterId, "ch_b1");
    assert.notEqual(chat.learningContext?.courseId, "course_a");
    const third = await startQueueActivity(ref, nowMs);
    assert.equal(third.status, "resumed");
    assert.equal(third.chatId, first.chatId);
  });

  it("matches course identity even when another course has the same node name", async () => {
    const nowMs = Date.parse("2030-03-05T02:00:00Z");
    const queue = await getTodayQueue({ nowMs });
    const itemA = queue.items.find(
      (item) => item.courseId === "course_a" && item.nodeId === "n_a1",
    );
    assert.ok(itemA?.activityRef);
    const started = await startQueueActivity(itemA!.activityRef, nowMs);
    assert.equal(started.status, "started");
    const chat = stores.chatStore.getChat(started.chatId!)!;
    assert.equal(chat.learningContext?.courseId, "course_a");
    assert.equal(chat.learningContext?.chapterId, "ch_a1");
  });

  it("reports completed, stale-day, archived, expired and invalid states without creating", async () => {
    const nowMs = Date.parse("2030-03-05T02:00:00Z");
    const state = stores.curriculumStore.readState();
    state.courses.push({
      courseId: "course_state",
      termId: "t1",
      title: "State Course",
      memoryPoolId: "formal_derivation",
      lifecycle: "active",
      prerequisiteCourseIds: [],
      assessmentProfile: { formats: [] },
      targetRetentionBand: [0.8, 0.9],
    });
    state.chapters.push({
      chapterId: "ch_state",
      courseId: "course_state",
      order: 1,
      title: "State Chapter",
      materializationStatus: "materialized",
      nodeIds: ["n_state"],
    });
    stores.curriculumStore.writeState(state);
    stores.graphStore.appendScopedNode(scopedNode("n_state", "State Node", "course_state"));
    const queue = await getTodayQueue({ nowMs });
    const item = queue.items.find((candidate) => candidate.courseId === "course_state")!;
    const active = await startQueueActivity(item.activityRef, nowMs);
    assert.ok(active.status === "started" || active.status === "resumed");
    assert.ok(active.chatId);
    stores.chatStore.setChatCompleted(
      active.chatId!,
      "2030-03-05T03:00:00.000Z",
    );
    const countAfterComplete = stores.chatStore.listChats().length;
    const completed = await startQueueActivity(item.activityRef, nowMs);
    assert.equal(completed.status, "completed");
    assert.equal(completed.chatId, active.chatId);
    assert.equal(stores.chatStore.listChats().length, countAfterComplete);

    const nextDay = await resolveQueueActivity(
      item.activityRef,
      Date.parse("2030-03-06T02:00:00Z"),
    );
    assert.equal(nextDay.status, "stale_day");

    const archivedRef = encodeActivityReference({
      date: "2030-03-05",
      courseId: "course_arch",
      itemId: "q:new_encode:n_arch",
    });
    assert.equal(
      (await startQueueActivity(archivedRef, nowMs)).status,
      "archived",
    );

    const missingItemRef = encodeActivityReference({
      date: "2030-03-05",
      courseId: "course_a",
      itemId: "q:new_encode:missing",
    });
    assert.equal(
      (await startQueueActivity(missingItemRef, nowMs)).status,
      "expired",
    );

    assert.equal((await startQueueActivity("not-a-ref", nowMs)).status, "invalid");
    assert.equal(
      stores.chatStore.listChats().length,
      countAfterComplete,
      "refusals create no sessions",
    );
  });

  it("serves the start and read-only resolution routes with explicit states", async () => {
    const nowMs = Date.now();
    const queue = await getTodayQueue({ nowMs });
    const item = queue.items.find((candidate) => candidate.courseId === "course_a")!;
    const ref = encodeActivityReference({
      date: learningDateIso(nowMs),
      courseId: "course_a",
      itemId: item.itemId,
    });
    const read = await activityRoute.GET(
      new Request(
        `http://localhost/api/queue/activity?ref=${encodeURIComponent(ref)}`,
      ),
    );
    assert.equal(read.status, 200);
    const readBody = (await read.json()) as { status: string; item?: { itemId: string } };
    assert.equal(readBody.status, "ready");
    assert.equal(readBody.item?.itemId, item.itemId);

    const started = await startRoute.POST(
      new Request("http://localhost/api/queue/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activityRef: ref }),
      }),
    );
    assert.equal(started.status, 200);
    const startedBody = (await started.json()) as { status: string; chatId: string };
    assert.equal(startedBody.status, "started");

    const stale = await startRoute.POST(
      new Request("http://localhost/api/queue/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          activityRef: encodeActivityReference({
            date: "2000-01-01",
            courseId: "course_a",
            itemId: item.itemId,
          }),
        }),
      }),
    );
    assert.equal(stale.status, 409);
    const staleBody = (await stale.json()) as { status: string };
    assert.equal(staleBody.status, "stale_day");

    const invalid = await startRoute.POST(
      new Request("http://localhost/api/queue/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activityRef: "bad" }),
      }),
    );
    assert.equal(invalid.status, 400);
  });
});

it("launches external coverage and delayed repairs as single diagnostic problems", async () => {
  const { queueItemLaunchPayload } = await import("../src/core/learning-activity.ts");
  for (const actionKind of ["l2_probe", "micro_repair"] as const) {
    const payload = queueItemLaunchPayload({ actionKind, nodeId: "n", courseId: "c", title: "Charge" });
    assert.equal(payload.kind, "practice");
    assert.match(payload.learningContext?.goal ?? "", /一道.*结束/);
    assert.deepEqual(payload.graphContext.propositions.map(node => node.id), ["n"]);
  }
});
