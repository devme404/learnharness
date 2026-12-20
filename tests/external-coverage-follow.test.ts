/**
 * Follow / confirm / skip lecture choices: backend coverage behavior.
 * Synthetic isolated fixtures; no real learner data.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-coverage-follow-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  getTodayQueue,
  confirmExternalChapter,
} = await import("../src/server/queue-service.ts");
const { getChapterProgressOverview } =
  await import("../src/server/chapter-progress.ts");
const {
  readDailyExternalCoverageDismissals,
  clearDailyExternalCoverageDismissals,
} = await import("../src/server/external-coverage-dismissals.ts");
const { clearDailyExtension } = await import("../src/server/daily-extension.ts");
const { clearExplicitBudget } = await import("../src/server/daily-budget.ts");
const { learningDateIso } = await import("../src/core/learning-date.ts");
const { deriveChapterState } = await import("../src/core/curriculum/chapter-state.ts");
const { materializeNaturalChapter } =
  await import("../src/agent/consolidation/chapter-materialize.ts");
const externalConfirmRoute =
  await import("../app/api/queue/external-confirm/route.ts");

const DAY1_MS = Date.parse("2030-04-10T15:30:00.000Z"); // Apr 10 23:30 Shanghai
const DAY2_MS = Date.parse("2030-04-10T16:30:00.000Z"); // Apr 11 00:30 Shanghai
let seq = 0;

function scopedNode(id: string, courseIds: string[]) {
  return {
    id,
    canonicalKey: id,
    name: id,
    statement: `Statement ${id}`,
    courseIds,
    nodeRole: "concept" as const,
    bearer: { kind: "abstract_formal" as const, entity: "test" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle" as const,
    repTags: ["symbolic"],
    surfaceTerms: [{ term: id, lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  };
}

function course(courseId: string, title = `Course ${courseId}`) {
  return {
    courseId,
    termId: "t1",
    title,
    memoryPoolId: "formal_derivation" as const,
    lifecycle: "active" as const,
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: [] },
    targetRetentionBand: [0.8, 0.9] as [number, number],
  };
}

function seed(seedCourses: ReturnType<typeof course>[], chapters: Array<Record<string, unknown>>, nodes: Array<ReturnType<typeof scopedNode>>) {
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
    courses: seedCourses,
    chapters: chapters as never,
    milestones: [],
    constraints: [],
  });
  for (const node of nodes) stores.graphStore.appendScopedNode(node);
}

function makeChapter(
  courseId: string,
  chapterId: string,
  order: number,
  nodeIds: string[],
  overrides: Record<string, unknown> = {},
) {
  return {
    chapterId,
    courseId,
    order,
    title: `Lecture ${chapterId}`,
    targetDate: "2030-04-12",
    materializationStatus: "materialized",
    nodeIds,
    ...overrides,
  };
}

function chapterInStore(chapterId: string) {
  return stores.curriculumStore
    .readCourses()
    .chapters.find((chapter) => chapter.chapterId === chapterId);
}

function unique(prefix: string): string {
  seq += 1;
  return `${prefix}_${seq}`;
}

beforeEach(() => {
  clearDailyExternalCoverageDismissals();
  clearDailyExtension();
  clearExplicitBudget();
});

after(async () => {
  clearDailyExternalCoverageDismissals();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("lecture follow choice and reverted coverage", () => {
  it("records follow as classroom progress only, keeps the chapter taught normally, and materializes without external_sync", async () => {
    const courseId = unique("course_follow");
    const chA = unique("ch_a");
    const chB = unique("ch_b");
    const nA = unique("n_a");
    const nB = unique("n_b");
    seed(
      [course(courseId)],
      [
        makeChapter(courseId, chA, 1, [nA]),
        makeChapter(courseId, chB, 2, [nB]),
      ],
      [scopedNode(nA, [courseId]), scopedNode(nB, [courseId])],
    );

    const initialEvents = stores.epistemicStore.readEvents().length;
    const followIso = new Date(DAY1_MS).toISOString();
    const result = await confirmExternalChapter({
      chapterId: chA,
      action: "follow",
      nowIso: followIso,
    });
    assert.equal(result.ok, true);
    assert.equal(result.action, "follow");
    assert.equal(result.appendedEvents, 0);
    assert.deepEqual(result.updatedNodeIds, []);

    const followed = chapterInStore(chA)!;
    assert.equal(followed.lectureFollowAt, followIso);
    assert.equal(followed.externallyCoveredAt, undefined);
    assert.equal(followed.completedAt, undefined);
    assert.equal(stores.epistemicStore.readEvents().length, initialEvents, "follow writes no external_sync");
    assert.equal(
      deriveChapterState({
        chapterId: chA,
        materializationStatus: followed.materializationStatus,
        externallyCoveredAt: followed.externallyCoveredAt,
        lectureFollowAt: followed.lectureFollowAt,
      }, "2030-04-10").state,
      "concepts_ready",
      "followed lecture stays normal chapter state, not lecture_covered",
    );

    const progressA = getChapterProgressOverview({
      courseId,
      nowMs: DAY1_MS,
    }).chapters[chA]!;
    assert.equal(progressA.externallyCoveredOnlyNodes, 0);
    assert.equal(progressA.unseenNodes, 1);

    const queue = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      queue.externalSyncPrompt?.pendingChapters.map((ch) => ch.chapterId),
      [chB],
      "followed chapter is not pending coverage confirmation",
    );
    assert.ok(
      queue.lectureChoices?.some(
        (choice) =>
          choice.chapterId === chA &&
          choice.courseId === courseId &&
          choice.mode === "follow",
      ),
      "follow choice remains editable in lectureChoices",
    );
    assert.ok(
      queue.items.some(
        (item) => item.nodeId === nA && item.actionKind !== "l2_probe",
      ),
      "followed chapter is taught normally, not routed only to an external probe",
    );

    // Materialization of a followed chapter never appends external_sync.
    const chM = unique("ch_m");
    const courseM = unique("course_m");
    seed(
      [course(courseM)],
      [
        makeChapter(courseM, chM, 1, [], {
          title: "Followed Materialization",
          materializationStatus: "skeleton",
          keyPoints: ["Point"],
        }),
      ],
      [],
    );
    await confirmExternalChapter({
      chapterId: chM,
      action: "follow",
      nowIso: followIso,
    });
    const matEventsBefore = stores.epistemicStore
      .readEvents()
      .filter((event) => event.eventId.startsWith(`external_sync:${chM}:`)).length;
    const chapterM = chapterInStore(chM)!;
    const materialized = await materializeNaturalChapter(
      {
        hypergraphStore: stores.graphStore,
        curriculumStore: stores.curriculumStore,
        derivedIndex: stores.derivedIndex,
        epistemicStore: stores.epistemicStore,
        writeLock: async (fn) => fn(),
        nowIso: () => "2030-04-11T00:00:00.000Z",
        extractFn: () => {
          const nodeId = unique("n_mat");
          return {
            nodes: [
              {
                canonicalKey: nodeId,
                name: `Node ${nodeId}`,
                statement: "Materialized followed point",
                courseIds: [courseM],
                bearer: { kind: "abstract_formal" as const, entity: "graph" },
                regime: ["finite"],
                corePolarity: "positive",
              },
            ],
          };
        },
      },
      chapterM,
      "Followed materialization body",
    );
    assert.equal(materialized.materialized, true);
    assert.equal(
      stores.epistemicStore
        .readEvents()
        .filter((event) => event.eventId.startsWith(`external_sync:${chM}:`)).length,
      matEventsBefore,
      "follow materialization writes no external_sync events",
    );
    assert.equal(chapterInStore(chM)!.lectureFollowAt, followIso);
    assert.equal(chapterInStore(chM)!.externallyCoveredAt, undefined);
  });

  it("switches confirm → follow → confirm → skip back and forth, projecting old sync out without deleting history", async () => {
    const courseId = unique("course_switch");
    const chapterId = unique("ch_switch");
    const nodeId = unique("n_switch");
    seed(
      [course(courseId)],
      [makeChapter(courseId, chapterId, 1, [nodeId])],
      [scopedNode(nodeId, [courseId])],
    );
    const T1 = "2030-04-10T10:00:00.000Z";
    const T2 = "2030-04-10T11:00:00.000Z";
    const T3 = "2030-04-10T12:00:00.000Z";
    const T4 = new Date(DAY1_MS).toISOString();

    const confirm1 = await confirmExternalChapter({
      chapterId,
      action: "confirm",
      nowIso: T1,
    });
    assert.equal(confirm1.action, "confirm");
    assert.equal(confirm1.appendedEvents, 1);
    assert.equal(chapterInStore(chapterId)!.externallyCoveredAt, T1);
    const rawAfterConfirm = stores.epistemicStore.readEvents();
    assert.equal(
      rawAfterConfirm.filter((event) =>
        event.eventId.startsWith(`external_sync:${chapterId}:`),
      ).length,
      1,
    );

    const queueConfirm = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queueConfirm.externalSyncPrompt, null);
    assert.ok(
      queueConfirm.lectureChoices?.some(
        (choice) => choice.chapterId === chapterId && choice.mode === "confirm",
      ),
    );
    assert.equal(
      getChapterProgressOverview({ courseId, nowMs: DAY1_MS }).chapters[
        chapterId
      ]!.externallyCoveredOnlyNodes,
      1,
    );

    const follow = await confirmExternalChapter({
      chapterId,
      action: "follow",
      nowIso: T2,
    });
    assert.equal(follow.action, "follow");
    assert.equal(follow.appendedEvents, 0);
    assert.equal(chapterInStore(chapterId)!.externallyCoveredAt, undefined);
    assert.equal(chapterInStore(chapterId)!.lectureFollowAt, T2);
    assert.equal(stores.epistemicStore.readEvents().length, rawAfterConfirm.length, "raw external_sync history stays intact");
    assert.equal(
      getChapterProgressOverview({ courseId, nowMs: DAY1_MS }).chapters[
        chapterId
      ]!.externallyCoveredOnlyNodes,
      0,
      "old external_sync is projected out after switching to follow",
    );
    const queueFollow = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queueFollow.externalSyncPrompt, null);
    assert.ok(
      queueFollow.items.some(
        (item) => item.nodeId === nodeId && item.actionKind !== "l2_probe",
      ),
      "old external_sync does not turn the followed node into an external probe",
    );
    assert.ok(
      queueFollow.lectureChoices?.some(
        (choice) => choice.chapterId === chapterId && choice.mode === "follow",
      ),
    );

    const confirm2 = await confirmExternalChapter({
      chapterId,
      action: "confirm",
      nowIso: T3,
    });
    assert.equal(confirm2.action, "confirm");
    assert.equal(confirm2.appendedEvents, 1);
    assert.equal(chapterInStore(chapterId)!.lectureFollowAt, undefined);
    assert.equal(chapterInStore(chapterId)!.externallyCoveredAt, T3);
    assert.equal(
      getChapterProgressOverview({ courseId, nowMs: DAY1_MS }).chapters[
        chapterId
      ]!.externallyCoveredOnlyNodes,
      1,
    );

    const rawBeforeSkip = stores.epistemicStore.readEvents();
    const skip = await confirmExternalChapter({
      chapterId,
      action: "skip",
      nowIso: T4,
    });
    assert.equal(skip.action, "skip");
    assert.equal(skip.appendedEvents, 0);
    assert.equal(chapterInStore(chapterId)!.externallyCoveredAt, undefined);
    assert.equal(chapterInStore(chapterId)!.lectureFollowAt, undefined);
    assert.equal(
      stores.epistemicStore.readEvents().length,
      rawBeforeSkip.length,
      "skip keeps all raw ledger history",
    );
    assert.equal(
      getChapterProgressOverview({ courseId, nowMs: DAY1_MS }).chapters[
        chapterId
      ]!.externallyCoveredOnlyNodes,
      0,
      "switching confirm → skip neutralizes old external_sync",
    );
    const queueSkip = await getTodayQueue({
      nowMs: DAY1_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(queueSkip.externalSyncPrompt, null);
    assert.deepEqual(
      queueSkip.lectureChoices?.filter((choice) => choice.chapterId === chapterId),
      [
        {
          courseId,
          chapterId,
          title: `Lecture ${chapterId}`,
          mode: "skip",
        },
      ],
    );
    assert.ok(
      queueSkip.items.some(
        (item) => item.nodeId === nodeId && item.actionKind !== "l2_probe",
      ),
      "skip keeps the lesson taught normally",
    );

    const nextDay = await getTodayQueue({
      nowMs: DAY2_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.deepEqual(
      nextDay.externalSyncPrompt?.pendingChapters.map((ch) => ch.chapterId),
      [chapterId],
      "skip only hides today's prompt; it returns the next Shanghai day",
    );
    assert.equal(
      nextDay.lectureChoices?.some((choice) => choice.chapterId === chapterId),
      false,
      "skip is not a persisted lecture choice on the next day",
    );
    assert.equal(
      getChapterProgressOverview({ courseId, nowMs: DAY2_MS }).chapters[
        chapterId
      ]!.externallyCoveredOnlyNodes,
      0,
      "reverted raw external_sync stays neutralized after skip expires",
    );

    // Changing skip → follow on the next day removes the same-day dismissal and
    // the prompt again.
    const followAgain = await confirmExternalChapter({
      chapterId,
      action: "follow",
      nowIso: new Date(DAY2_MS).toISOString(),
    });
    assert.equal(followAgain.action, "follow");
    assert.equal(readDailyExternalCoverageDismissals(DAY2_MS), undefined);
    const afterFollowAgain = await getTodayQueue({
      nowMs: DAY2_MS,
      horizonDays: 14,
      budgetMinutes: 60,
      onBeforeQueueRead: () => {},
    });
    assert.equal(afterFollowAgain.externalSyncPrompt, null);
    assert.ok(
      afterFollowAgain.lectureChoices?.some(
        (choice) => choice.chapterId === chapterId && choice.mode === "follow",
      ),
    );
  });

  it("neutralizes only the reverted chapter's sync, preserving shared-node sync for other chapters/courses and true evidence/completion", async () => {
    const courseA = unique("course_a");
    const courseB = unique("course_b");
    const courseC = unique("course_c");
    const courseD = unique("course_d");
    const chA = unique("ch_a");
    const chB = unique("ch_b");
    const chC = unique("ch_c");
    const chD1 = unique("ch_d1");
    const chD2 = unique("ch_d2");
    const nSharedAB = unique("n_shared_ab");
    const nA = unique("n_a");
    const nB = unique("n_b");
    const nC = unique("n_c");
    const nSharedD = unique("n_shared_d");
    seed(
      [course(courseA), course(courseB), course(courseC), course(courseD)],
      [
        makeChapter(courseA, chA, 1, [nSharedAB, nA], {
          completedAt: "2030-04-09T00:00:00.000Z",
        }),
        makeChapter(courseB, chB, 1, [nSharedAB, nB]),
        makeChapter(courseC, chC, 1, [nC]),
        makeChapter(courseD, chD1, 1, [nSharedD]),
        makeChapter(courseD, chD2, 2, [nSharedD]),
      ],
      [
        scopedNode(nSharedAB, [courseA, courseB]),
        scopedNode(nA, [courseA]),
        scopedNode(nB, [courseB]),
        scopedNode(nC, [courseC]),
        scopedNode(nSharedD, [courseD]),
      ],
    );

    const T1 = "2030-04-10T10:00:00.000Z";
    await confirmExternalChapter({ chapterId: chA, nowIso: T1 });
    await confirmExternalChapter({ chapterId: chB, nowIso: T1 });
    await confirmExternalChapter({ chapterId: chD1, nowIso: T1 });
    await confirmExternalChapter({ chapterId: chD2, nowIso: T1 });
    // Legacy valid sync for an unrelated course/chapter without a stored field.
    stores.epistemicStore.appendEvents([
      {
        eventId: `external_sync:${courseC}:${nC}:2030-04-01T00:00:00.000Z`,
        timestamp: "2030-04-01T00:00:00.000Z",
        courseId: courseC,
        sourceKind: "external_sync",
        nodeId: nC,
        status: "slipped",
        tierEvaluated: 0,
        directAttempt: false,
        hintRung: 0,
      },
      {
        eventId: `answer:${courseA}:${nSharedAB}`,
        timestamp: "2030-04-10T10:30:00.000Z",
        courseId: courseA,
        sourceKind: "practice",
        nodeId: nSharedAB,
        status: "demonstrated",
        tierEvaluated: 2,
        directAttempt: true,
        hintRung: 0,
      },
    ]);

    const rawBeforeFollow = stores.epistemicStore.readEvents().length;
    await confirmExternalChapter({
      chapterId: chA,
      action: "follow",
      nowIso: "2030-04-10T11:00:00.000Z",
    });
    assert.equal(
      stores.epistemicStore.readEvents().length,
      rawBeforeFollow,
      "raw sync records for A/B/D chapters and legacy stay in history",
    );
    const rawExternalSync = stores.epistemicStore
      .readEvents()
      .filter(
        (event) =>
          event.sourceKind === "external_sync" &&
          [chA, chB, chD1, chD2].some((chapterId) =>
            event.eventId.startsWith(`external_sync:${chapterId}:`),
          ),
      );
    assert.equal(rawExternalSync.length, 6);

    const progressA = getChapterProgressOverview({
      courseId: courseA,
      nowMs: DAY1_MS,
    }).chapters;
    assert.equal(progressA[chA]!.externallyCoveredOnlyNodes, 0);
    assert.equal(progressA[chA]!.demonstratedNodes, 1, "true own answer survives");
    assert.equal(progressA[chA]!.unseenNodes, 1);
    assert.equal(progressA[chA]!.readyToMarkDone, false);

    const progressB = getChapterProgressOverview({
      courseId: courseB,
      nowMs: DAY1_MS,
    }).chapters;
    assert.equal(
      progressB[chB]!.externallyCoveredOnlyNodes,
      2,
      "course B's valid sync for the shared node is preserved",
    );

    const progressC = getChapterProgressOverview({
      courseId: courseC,
      nowMs: DAY1_MS,
    }).chapters;
    assert.equal(
      progressC[chC]!.externallyCoveredOnlyNodes,
      1,
      "valid legacy sync for an unrelated course/chapter is not ignored",
    );

    const progressD = getChapterProgressOverview({
      courseId: courseD,
      nowMs: DAY1_MS,
    }).chapters;
    assert.equal(
      progressD[chD1]!.externallyCoveredOnlyNodes,
      1,
      "the other chapter's valid sync for the same shared course node is preserved",
    );
    assert.equal(progressD[chD2]!.externallyCoveredOnlyNodes, 1);

    const chapterA = chapterInStore(chA)!;
    assert.equal(chapterA.completedAt, "2030-04-09T00:00:00.000Z", "own completion stays untouched");
    assert.equal(chapterA.lectureFollowAt, "2030-04-10T11:00:00.000Z");
  });

  it("accepts follow through the POST route and validates the action union", async () => {
    const courseId = unique("course_route");
    const chapterId = unique("ch_route");
    const nodeId = unique("n_route");
    seed(
      [course(courseId)],
      [makeChapter(courseId, chapterId, 1, [nodeId])],
      [scopedNode(nodeId, [courseId])],
    );
    const eventsBefore = stores.epistemicStore.readEvents().length;
    const response = await externalConfirmRoute.POST(
      new Request("http://localhost/api/queue/external-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chapterId, action: "follow" }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      action: string;
      appendedEvents: number;
      updatedNodeIds: string[];
    };
    assert.deepEqual(body, {
      ok: true,
      chapterId,
      courseId,
      action: "follow",
      updatedNodeIds: [],
      appendedEvents: 0,
    });
    assert.equal(stores.epistemicStore.readEvents().length, eventsBefore);
    assert.ok(chapterInStore(chapterId)!.lectureFollowAt);

    const bad = await externalConfirmRoute.POST(
      new Request("http://localhost/api/queue/external-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chapterId, action: "bogus" }),
      }),
    );
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /'confirm', 'follow', 'skip', or 'defer'/);

    // Default action remains legacy confirm.
    const responseDefault = await externalConfirmRoute.POST(
      new Request("http://localhost/api/queue/external-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chapterId }),
      }),
    );
    assert.equal(responseDefault.status, 200);
    const defaultBody = (await responseDefault.json()) as { action: string };
    assert.equal(defaultBody.action, "confirm");
  });
});
