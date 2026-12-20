/**
 * Focused continuation coverage for explicit daily-extension budgeting.
 * Synthetic pure fixtures only; no learner data or persistence.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  solveDailyQueue,
  type CourseScope,
  type DailyQueueInput,
  type NaturalChapter,
  type ScopedGraphNode,
} from "../src/core/index.ts";
import { buildQueueContinuation } from "../src/server/queue-continuation.ts";

const NOW_MS = Date.parse("2031-04-10T04:00:00.000Z");
const DATE_ISO = "2031-04-10";

function makeNode(id: string, courseId: string): ScopedGraphNode {
  return {
    id,
    canonicalKey: id,
    name: id,
    statement: `Statement ${id}`,
    courseIds: [courseId],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "test_entity" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle",
    repTags: ["symbolic"],
    surfaceTerms: [{ term: id, lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2031-04-01T00:00:00.000Z",
  };
}

function makeCourse(courseId: string): CourseScope {
  return {
    courseId,
    termId: "t1",
    title: courseId,
    memoryPoolId: "formal_derivation",
    lifecycle: "active",
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: ["exam"] },
    targetRetentionBand: [0.82, 0.92],
    dailyWeight: 1,
  };
}

function makeChapter(
  courseId: string,
  order: number,
  nodeId: string,
): NaturalChapter {
  return {
    chapterId: `${courseId}_ch${order}`,
    courseId,
    order,
    title: `${courseId} Chapter ${order}`,
    materializationStatus: "materialized",
    nodeIds: [nodeId],
    estimatedMinutes: 15,
  };
}

function makeInput(options: {
  extraCount: number;
  budgetMinutes: number;
  extraPlan: NonNullable<DailyQueueInput["extraPlan"]>;
  constraints?: DailyQueueInput["constraints"];
}): DailyQueueInput {
  const otherIds = ["o1", "o2", "o3", "o4"];
  const extraIds = Array.from(
    { length: options.extraCount },
    (_, index) => `e${index + 1}`,
  );
  return {
    nodes: [
      ...otherIds.map((id) => makeNode(id, "other")),
      ...extraIds.map((id) => makeNode(id, "extra")),
    ],
    chains: [],
    states: new Map(),
    courses: [makeCourse("other"), makeCourse("extra")],
    chapters: [
      ...otherIds.map((id, index) => makeChapter("other", index + 1, id)),
      ...extraIds.map((id, index) => makeChapter("extra", index + 1, id)),
    ],
    constraints: options.constraints ?? [],
    tombstones: [],
    excludedItemIds: [],
    dayBudget: {
      date: DATE_ISO,
      minutes: options.budgetMinutes,
      rawMinutes: options.budgetMinutes,
      assumption: "manual_today",
      blockedByConstraints: [],
      hardBlocked: false,
    },
    budgetMinutes: options.budgetMinutes,
    extraPlan: options.extraPlan,
    nowMs: NOW_MS,
  };
}

describe("continuation explicit extension budgeting", () => {
  it("keeps reserved new-extension minutes in the requested course and iterates its further lessons", () => {
    const input = makeInput({
      extraCount: 3,
      budgetMinutes: 60,
      extraPlan: { minutes: 30, courseId: "extra", preference: "new" },
    });
    const result = solveDailyQueue(input);
    assert.equal(result.totalMinutes, 30);
    assert.equal(result.remainingMinutes, 30);

    const continuation = buildQueueContinuation({ input, result });
    assert.deepEqual(
      continuation.items.map((item) => item.nodeId),
      ["e2", "e3"],
      "reserved extension forecasts only the requested course's next eligible lessons",
    );
    assert.deepEqual(
      continuation.items.map((item) => item.courseId),
      ["extra", "extra"],
    );
    assert.deepEqual(
      continuation.items.map((item) => item.unlockAfter),
      ["extra Chapter 1", "extra Chapter 2"],
      "prior forecast dependencies are preserved across iterations",
    );
    assert.equal(continuation.totalMinutes, 30);
    assert.equal(continuation.unallocatedMinutes, 0);
  });

  it("uses ordinary unused minutes broadly while reserving extension minutes for auto/new in the requested course", () => {
    const input = makeInput({
      extraCount: 2,
      budgetMinutes: 90,
      extraPlan: { minutes: 30, courseId: "extra", preference: "auto" },
    });
    const result = solveDailyQueue(input);
    assert.equal(result.totalMinutes, 30);
    assert.equal(result.remainingMinutes, 60);

    const continuation = buildQueueContinuation({ input, result });
    const nodeIds = continuation.items.map((item) => item.nodeId);
    assert.deepEqual(nodeIds, ["e2", "o2"]);
    assert.equal(continuation.totalMinutes, 30, "only ordinary unused minutes are spent");
    assert.equal(
      continuation.unallocatedMinutes,
      30,
      "the untouched requested-course extension stays unallocated when no further lesson exists",
    );
    assert.ok(
      continuation.blockers.some(
        (blocker) =>
          blocker.includes("Reserved extension minutes") &&
          blocker.includes("extra"),
      ),
      "unallocated reserved extension has an explicit reason",
    );
  });

  it("does not spend mixed, repair, or exam extension minutes on forecast new lessons", () => {
    for (const preference of ["mixed", "repair", "exam"] as const) {
      const input = makeInput({
        extraCount: 4,
        budgetMinutes: 90,
        extraPlan: { minutes: 30, courseId: "extra", preference },
      });
      const result = solveDailyQueue(input);
      assert.equal(result.remainingMinutes, 60);

      const continuation = buildQueueContinuation({ input, result });
      assert.deepEqual(
        continuation.items.map((item) => item.courseId),
        ["extra", "other"],
        `${preference}: ordinary unused time is still forecast`,
      );
      assert.equal(continuation.totalMinutes, 30);
      assert.equal(continuation.unallocatedMinutes, 30);
      assert.ok(
        continuation.blockers.some(
          (blocker) =>
            blocker.includes("Reserved extension minutes") &&
            blocker.includes(preference),
        ),
        `${preference}: reserved extension is explicitly left unallocated`,
      );
    }
  });

  it("preserves course caps when forecasting extension lessons", () => {
    const input = makeInput({
      extraCount: 3,
      budgetMinutes: 60,
      extraPlan: { minutes: 30, courseId: "extra", preference: "new" },
      constraints: [
        {
          id: "cap_extra",
          kind: "course_cap",
          courseId: "extra",
          maxMinutesPerDay: 15,
          active: true,
          createdAt: "2031-03-01T00:00:00.000Z",
        },
      ] as DailyQueueInput["constraints"],
    });
    const result = solveDailyQueue(input);
    const continuation = buildQueueContinuation({ input, result });
    assert.deepEqual(continuation.items, []);
    assert.equal(continuation.totalMinutes, 0);
    assert.equal(continuation.unallocatedMinutes, 30);
    assert.ok(
      continuation.blockers.some(
        (blocker) =>
          blocker.includes("course cap") && blocker.includes("extra"),
      ),
      "course cap blocker is retained",
    );
    assert.ok(
      continuation.blockers.some(
        (blocker) =>
          blocker.includes("Reserved extension minutes") &&
          blocker.includes("extra"),
      ),
      "reserved extension remains explicitly unallocated",
    );
  });
});
