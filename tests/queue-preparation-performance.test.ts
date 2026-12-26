/**
 * Phase 4 regression coverage: queue read coalescing/freshness and chapter
 * preparation plan reuse. Synthetic isolated fixtures only; no live model or
 * Personal System calls.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-queue-prep-perf-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

import type {
  CourseScope,
  NaturalChapter,
  ScopedGraphNode,
} from "../src/core/index.ts";

const { stores } = await import("../src/server/stores.ts");
const {
  getTodayQueue,
  registerQueueReadHook,
} = await import("../src/server/queue-service.ts");
const {
  clearExplicitBudget,
  writeExplicitBudget,
} = await import("../src/server/daily-budget.ts");
const {
  runChapterPreparation,
} = await import("../src/server/chapter-preparation.ts");
const { emit } = await import("../src/core/events.ts");
const { learningDateIso } = await import("../src/core/index.ts");
const queueRoute = await import("../app/api/queue/route.ts");

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");

after(async () => {
  registerQueueReadHook(undefined);
  clearExplicitBudget();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function scopedNode(id: string, courseId: string): ScopedGraphNode {
  return {
    id,
    canonicalKey: id,
    name: `Node ${id}`,
    statement: `Statement ${id}`,
    courseIds: [courseId],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "thing" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle",
    repTags: ["symbolic"],
    surfaceTerms: [{ term: id, lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  };
}

function seedQueueCourse(
  courseId: string,
  title = `Course ${courseId}`,
  nodeIds: string[] = ["n1"],
): void {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "t1",
        name: "Term",
        startDate: "2030-01-01",
        endDate: "2030-12-31",
        active: true,
        dailyBudgetMinutes: 60,
      },
    ],
    courses: [
      {
        courseId,
        termId: "t1",
        title,
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
      },
    ],
    chapters: nodeIds.map((nodeId, index) => ({
      chapterId: `ch_${courseId}_${index}`,
      courseId,
      order: index + 1,
      title: `Chapter ${index + 1}`,
      materializationStatus: "materialized",
      nodeIds: [nodeId],
    })),
    milestones: [],
    constraints: [],
  });
  for (const nodeId of nodeIds) {
    stores.graphStore.appendScopedNode(scopedNode(nodeId, courseId));
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const inactiveTimeInput = async () => ({
  status: "ready" as const,
  followConfirmed: false,
  days: [],
});

describe("queue read coalescing and freshness", () => {
  it("coalesces concurrent identical queue reads and keeps parity with a fresh read", async () => {
    clearExplicitBudget();
    seedQueueCourse("course_coalesce", "Coalesced", ["n_coalesce_1", "n_coalesce_2"]);
    let loaderCalls = 0;
    const gate = deferred<void>();
    const timeInputLoader = async () => {
      loaderCalls += 1;
      if (loaderCalls === 1) await gate.promise;
      return inactiveTimeInput();
    };
    const options = {
      nowMs: NOW_MS,
      horizonDays: 14,
    } as const;
    const deps = { timeInputLoader };
    const first = getTodayQueue(options, deps);
    const second = getTodayQueue(options, deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(loaderCalls, 1, "the concurrent identical read is still in flight");
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(loaderCalls, 1, "one full computation served both callers");
    assert.deepEqual(a, b, "coalesced callers receive identical plans");
    const fresh = await getTodayQueue(options, deps);
    assert.equal(loaderCalls, 2, "a sequential read is not retained");
    assert.deepEqual(fresh, a, "coalesced result matches a fresh computation");
  });

  it("keeps different options and hooks in separate scopes", async () => {
    clearExplicitBudget();
    seedQueueCourse("course_scopes", "Scopes", ["n_scope_1"]);
    const gate = deferred<void>();
    let loaderCalls = 0;
    const timeInputLoader = async () => {
      loaderCalls += 1;
      await gate.promise;
      return inactiveTimeInput();
    };
    const deps = { timeInputLoader };
    const low = getTodayQueue(
      {
        nowMs: NOW_MS,
        budgetMinutes: 30,
      },
      deps,
    );
    const high = getTodayQueue(
      {
        nowMs: NOW_MS,
        budgetMinutes: 90,
      },
      deps,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(loaderCalls, 2, "different budgets are never shared");
    gate.resolve();
    const [lowResult, highResult] = await Promise.all([low, high]);
    assert.equal(lowResult.budgetMinutes, 30);
    assert.equal(highResult.budgetMinutes, 90);

    let hookCallsA = 0;
    let hookCallsB = 0;
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const hookA = async () => {
      hookCallsA += 1;
      await gateA.promise;
    };
    const hookB = async () => {
      hookCallsB += 1;
      await gateB.promise;
    };
    const withA = getTodayQueue(
      {
        nowMs: NOW_MS,
        onBeforeQueueRead: hookA,
      },
      { timeInputLoader: inactiveTimeInput },
    );
    const withB = getTodayQueue(
      {
        nowMs: NOW_MS,
        onBeforeQueueRead: hookB,
      },
      { timeInputLoader: inactiveTimeInput },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(hookCallsA, 1);
    assert.equal(hookCallsB, 1);
    gateA.resolve();
    gateB.resolve();
    await Promise.all([withA, withB]);
  });

  it("recomputes a dirty follow-up when updates arrive during an in-flight read", async () => {
    clearExplicitBudget();
    seedQueueCourse("course_dirty", "Old title", ["n_dirty_1"]);
    let loaderCalls = 0;
    const gate = deferred<void>();
    const timeInputLoader = async () => {
      loaderCalls += 1;
      if (loaderCalls === 1) await gate.promise;
      return inactiveTimeInput();
    };
    const dirtyOptions = { nowMs: NOW_MS, horizonDays: 14 };
    const dirtyDeps = { timeInputLoader };
    const first = getTodayQueue(dirtyOptions, dirtyDeps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(loaderCalls, 1);
    seedQueueCourse("course_dirty", "New title", ["n_dirty_1"]);
    emit("curriculum-changed", {});
    const joinedAfterUpdate = getTodayQueue(dirtyOptions, dirtyDeps);
    gate.resolve();
    const [a, b] = await Promise.all([first, joinedAfterUpdate]);
    assert.equal(loaderCalls, 2, "one trailing recomputation handles the update");
    assert.equal(a.courseTitles.course_dirty, "New title");
    assert.deepEqual(a, b);
    const fresh = await getTodayQueue(dirtyOptions, dirtyDeps);
    assert.deepEqual(a, fresh, "dirty follow-up matches a fresh read");
  });

  it("reads fresh budget, time and Personal System inputs on every sequential call", async () => {
    clearExplicitBudget();
    seedQueueCourse("course_fresh", "Fresh", ["n_fresh_1"]);
    let loaderCalls = 0;
    let hardMax = 40;
    const timeInputLoader = async (nowMs: number) => {
      loaderCalls += 1;
      return {
        status: "ready" as const,
        followConfirmed: true,
        timezone: "Asia/Shanghai",
        days: [
          {
            date: learningDateIso(nowMs),
            slots: [{ start: "00:00", end: "24:00" }],
            hardMaxMinutes: hardMax,
          },
        ],
      };
    };
    const freshDeps = { timeInputLoader };
    const freshOptions = { nowMs: NOW_MS, horizonDays: 14 };
    const base = await getTodayQueue(freshOptions, freshDeps);
    assert.equal(base.timeSource, "ps-follow-slots");
    assert.equal(base.budgetMinutes, 40);
    hardMax = 20;
    const updatedTime = await getTodayQueue(freshOptions, freshDeps);
    assert.equal(updatedTime.budgetMinutes, 20, "followed Personal System time is fresh");
    assert.equal(loaderCalls, 2);
    writeExplicitBudget(0, NOW_MS);
    const zeroBudget = await getTodayQueue(freshOptions, freshDeps);
    assert.equal(zeroBudget.budgetMinutes, 0);
    assert.equal(zeroBudget.budgetAssumption, "manual_today");
    assert.equal(loaderCalls, 3, "an explicit budget change is observed without events");
    clearExplicitBudget();
    hardMax = 60;
    const nextDay = await getTodayQueue(
      { nowMs: Date.parse("2030-03-06T02:00:00.000Z"), horizonDays: 14 },
      freshDeps,
    );
    assert.equal(nextDay.budgetMinutes, 60);
    assert.equal(loaderCalls, 4, "a new day time is not shared with an older read");
  });

  it("coalesces concurrent identical queue route requests and sets no-store", async () => {
    clearExplicitBudget();
    seedQueueCourse("course_route", "Route", ["n_route_1"]);
    let hookCalls = 0;
    const gate = deferred<void>();
    registerQueueReadHook(async () => {
      hookCalls += 1;
      await gate.promise;
    });
    try {
      const req = () =>
        new Request(
          `http://localhost/api/queue?nowMs=${NOW_MS}&budgetMinutes=60&energyLevel=normal`,
        );
      const first = queueRoute.GET(req());
      const second = queueRoute.GET(req());
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(hookCalls, 1, "identical concurrent route reads share one hook run");
      gate.resolve();
      const [resA, resB] = await Promise.all([first, second]);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);
      assert.equal(resA.headers.get("cache-control"), "no-store");
      assert.deepEqual(await resA.json(), await resB.json());
    } finally {
      registerQueueReadHook(undefined);
    }
  });
});

function makeCourse(courseId: string): CourseScope {
  return {
    courseId,
    termId: "t1",
    title: `Course ${courseId}`,
    memoryPoolId: "formal_derivation",
    lifecycle: "active",
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: [] },
    targetRetentionBand: [0.8, 0.9],
  };
}

function makeChapter(
  courseId: string,
  chapterId: string,
  order: number,
  keyPoints?: string[],
): NaturalChapter {
  return {
    chapterId,
    courseId,
    order,
    title: `Chapter ${chapterId}`,
    materializationStatus: "skeleton",
    nodeIds: [],
    ...(keyPoints ? { keyPoints } : {}),
  };
}

function countingProxy<T extends object>(
  target: T,
  counts: Record<string, number>,
  label: string,
): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const key = `${label}.${String(prop)}`;
        counts[key] = (counts[key] ?? 0) + 1;
        return (value as (...a: unknown[]) => unknown).apply(obj, args);
      };
    },
  });
}

function seedPreparation(
  courses: CourseScope[],
  chapters: NaturalChapter[],
): void {
  fs.rmSync(path.join(process.env.LH_DATA_DIR!, "chapter-preparation.json"), {
    force: true,
  });
  stores.curriculumStore.writeState({
    terms: [],
    courses,
    chapters,
    milestones: [],
    constraints: [],
  });
}

describe("chapter preparation plan reuse", () => {
  it("reuses the run plan for a no-op pass instead of re-reading every ledger", async () => {
    seedPreparation(
      [makeCourse("c_noop")],
      [makeChapter("c_noop", "ch_noop", 1)],
    );
    const counts: Record<string, number> = {};
    const deps = {
      curriculumStore: countingProxy(stores.curriculumStore, counts, "curriculum"),
      graphStore: countingProxy(stores.graphStore, counts, "graph"),
      epistemicStore: countingProxy(stores.epistemicStore, counts, "epistemic"),
      nowMs: NOW_MS,
      materializeChapter: async () => {
        throw new Error("no-op run must not materialize");
      },
    };
    const result = await runChapterPreparation({ nowMs: NOW_MS }, deps);
    assert.equal(result.outcomes[0]!.status, "insufficient_material");
    assert.equal(result.status.chapters[0]!.status, "insufficient_material");
    assert.equal(counts["curriculum.readState"], 1, "plan is read once");
    assert.equal(counts["graph.readScopedNodes"], 1, "graph is read once");
    assert.equal(counts["epistemic.readEvents"], 1, "events are read once");
  });

  it("recomputes the preparation plan after materialization changes state", async () => {
    seedPreparation(
      [makeCourse("c_change")],
      [
        makeChapter("c_change", "ch_change_1", 1, ["Point one"]),
        makeChapter("c_change", "ch_change_2", 2, ["Point two"]),
        makeChapter("c_change", "ch_change_3", 3, ["Point three"]),
      ],
    );
    const counts: Record<string, number> = {};
    const deps = {
      curriculumStore: countingProxy(stores.curriculumStore, counts, "curriculum"),
      graphStore: countingProxy(stores.graphStore, counts, "graph"),
      epistemicStore: countingProxy(stores.epistemicStore, counts, "epistemic"),
      nowMs: NOW_MS,
      materializeChapter: async ({
        chapter,
      }: {
        chapter: NaturalChapter;
        sourceText: string;
      }) => {
        const nodeId = `n_${chapter.chapterId}`;
        stores.graphStore.appendScopedNode(scopedNode(nodeId, chapter.courseId));
        const snapshot = stores.curriculumStore.readCourses();
        stores.curriculumStore.writeCourses({
          ...snapshot,
          chapters: snapshot.chapters.map((candidate) =>
            candidate.chapterId === chapter.chapterId
              ? {
                  ...candidate,
                  materializationStatus: "materialized" as const,
                  nodeIds: [...new Set([...candidate.nodeIds, nodeId])],
                }
              : candidate,
          ),
        });
        return {
          materialized: true,
          chapterId: chapter.chapterId,
          status: "materialized" as const,
          candidateHitCount: 0,
          addedNodeIds: [nodeId],
          linkedNodeIds: [],
          addedChainIds: [],
          addedCrossEdgeIds: [],
          violations: [],
        };
      },
    };
    const result = await runChapterPreparation({ nowMs: NOW_MS }, deps);
    assert.equal(result.preparedCount, 2);
    assert.equal(counts["curriculum.readState"], 2, "initial plan plus post-change plan");
    assert.equal(counts["graph.readScopedNodes"], 2);
    assert.equal(counts["epistemic.readEvents"], 2);
    const statusByChapter = new Map(
      result.status.chapters.map((chapter) => [chapter.chapterId, chapter.status]),
    );
    assert.equal(statusByChapter.get("ch_change_1"), "ready");
    assert.equal(statusByChapter.get("ch_change_2"), "ready");
  });
});
