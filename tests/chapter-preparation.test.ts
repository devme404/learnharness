/**
 * Continuous chapter preparation: tests use an injected fake materializer or
 * fake extractor only — no real model calls or network requests.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chapter-prep-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

import type {
  CourseScope,
  NaturalChapter,
  ScopedGraphNode,
  ScheduleConstraint,
} from "../src/core/index.ts";

const { stores } = await import("../src/server/stores.ts");
const {
  CHAPTER_PREPARATION_FAILURE_BACKOFF_BASE_MS,
  buildChapterPreparationSourceText,
  getChapterPreparationStatus,
  retryChapterPreparation,
  runChapterPreparation,
  setChapterPreparationEnabled,
  startChapterPreparationWatcher,
} = await import("../src/server/chapter-preparation.ts");
const { emit, subscribe } = await import("../src/core/events.ts");
const route = await import("../app/api/chapter-preparation/route.ts");

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeCourse(
  courseId: string,
  overrides: Partial<CourseScope> = {},
): CourseScope {
  return {
    courseId,
    termId: "t1",
    title: `Course ${courseId}`,
    memoryPoolId: "formal_derivation",
    lifecycle: "active",
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: [] },
    targetRetentionBand: [0.8, 0.9],
    ...overrides,
  };
}

function makeChapter(
  courseId: string,
  chapterId: string,
  order: number,
  title: string,
  overrides: Partial<NaturalChapter> = {},
): NaturalChapter {
  return {
    chapterId,
    courseId,
    order,
    title,
    materializationStatus: "skeleton",
    nodeIds: [],
    ...overrides,
  };
}

function makeNode(id: string, courseId: string): ScopedGraphNode {
  return {
    id,
    canonicalKey: id,
    name: id,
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

function resetStateFile(): void {
  fs.rmSync(path.join(process.env.LH_DATA_DIR!, "chapter-preparation.json"), {
    force: true,
  });
}

function seed(
  courses: CourseScope[],
  chapters: NaturalChapter[],
  constraints: ScheduleConstraint[] = [],
): void {
  resetStateFile();
  stores.curriculumStore.writeState({
    terms: [],
    courses,
    chapters,
    milestones: [],
    constraints,
  });
}

function markMaterializedInStore(
  chapter: NaturalChapter,
  nodeId: string,
): void {
  stores.graphStore.appendScopedNode(makeNode(nodeId, chapter.courseId));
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
}

function makeFakeMaterializer(
  calls: Array<{ chapterId: string; courseId: string; title: string; sourceText: string }>,
  behavior?: (
    input: { chapter: NaturalChapter; sourceText: string },
    callIndex: number,
  ) => Promise<void> | void,
) {
  return async ({
    chapter,
    sourceText,
  }: {
    chapter: NaturalChapter;
    sourceText: string;
  }) => {
    const callIndex = calls.length;
    calls.push({
      chapterId: chapter.chapterId,
      courseId: chapter.courseId,
      title: chapter.title,
      sourceText,
    });
    await behavior?.({ chapter, sourceText }, callIndex);
    const nodeId = `n_${chapter.chapterId}_${callIndex}`;
    markMaterializedInStore(chapter, nodeId);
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
  };
}

describe("continuous chapter preparation", () => {
  it("prepares the first two uncovered chapters per active course in order, using only real title/keyPoints, with no mastery writes", async () => {
    const courses = [
      makeCourse("c_alpha"),
      makeCourse("c_paused", { lifecycle: "paused" }),
      makeCourse("c_frozen"),
    ];
    const chapters = [
      makeChapter("c_alpha", "ch_done", 1, "Done", {
        materializationStatus: "materialized",
        completedAt: "2030-03-01T00:00:00.000Z",
        keyPoints: ["old point"],
      }),
      makeChapter("c_alpha", "ch_ext", 2, "Lecture", {
        materializationStatus: "materialized",
        externallyCoveredAt: "2030-03-02T00:00:00.000Z",
        keyPoints: ["old point"],
      }),
      makeChapter("c_alpha", "ch_skip", 3, "Skip", {
        materializationStatus: "skipped",
        keyPoints: ["should not use"],
      }),
      makeChapter("c_alpha", "ch_a1", 4, "Alpha One", {
        keyPoints: ["Point A", "Point B"],
      }),
      makeChapter("c_alpha", "ch_a2", 5, "Alpha Two", {
        keyPoints: ["Point C"],
      }),
      makeChapter("c_alpha", "ch_a3", 6, "Alpha Three", {
        keyPoints: ["Point D"],
      }),
      makeChapter("c_paused", "ch_paused", 1, "Paused", {
        keyPoints: ["Paused point"],
      }),
      makeChapter("c_frozen", "ch_frozen", 1, "Frozen", {
        keyPoints: ["Frozen point"],
      }),
    ];
    const constraints: ScheduleConstraint[] = [
      {
        id: "freeze_frozen",
        kind: "freeze_new",
        courseId: "c_frozen",
        active: true,
        createdAt: "2030-03-01T00:00:00.000Z",
      },
    ];
    seed(courses, chapters, constraints);

    const events: string[] = [];
    const off = subscribe((event) => events.push(event.type));
    try {
      const calls: Array<{
        chapterId: string;
        courseId: string;
        title: string;
        sourceText: string;
      }> = [];
      const fake = makeFakeMaterializer(calls);
      const result = await runChapterPreparation(
        { nowMs: NOW_MS },
        { materializeChapter: fake },
      );

      assert.deepEqual(
        calls.map((call) => call.chapterId),
        ["ch_a1", "ch_a2"],
        "only the first two uncovered, unblocked chapters are prepared",
      );
      assert.match(calls[0]!.sourceText, /# Alpha One/);
      assert.match(calls[0]!.sourceText, /- Point A/);
      assert.match(calls[0]!.sourceText, /- Point B/);
      assert.equal(
        calls[0]!.sourceText
          .split("\n")
          .filter((line) => line.trim().length > 0).length,
        3,
        "source text contains only the actual title and key points",
      );
      assert.equal(result.preparedCount, 2);
      assert.equal(result.failedCount, 0);
      assert.equal(result.ran, true);
      assert.equal(result.status.enabled, true);
      assert.equal(result.status.running, false);
      assert.ok(events.includes("curriculum-changed"));
      assert.ok(events.includes("queue-changed"));

      const snapshot = stores.curriculumStore.readCourses();
      const byId = new Map(snapshot.chapters.map((ch) => [ch.chapterId, ch]));
      assert.equal(byId.get("ch_a1")!.materializationStatus, "materialized");
      assert.equal(byId.get("ch_a2")!.materializationStatus, "materialized");
      assert.equal(byId.get("ch_a3")!.materializationStatus, "skeleton");
      assert.equal(byId.get("ch_paused")!.materializationStatus, "skeleton");
      assert.equal(byId.get("ch_frozen")!.materializationStatus, "skeleton");
      assert.equal(byId.get("ch_a1")!.completedAt, undefined);
      assert.equal(byId.get("ch_a2")!.completedAt, undefined);
      assert.equal(byId.get("ch_a1")!.externallyCoveredAt, undefined);
      assert.equal(
        snapshot.courses.find((course) => course.courseId === "c_alpha")!
          .currentChapterId,
        undefined,
        "preparation never sets or advances the current chapter pointer",
      );

      const again = await runChapterPreparation(
        { nowMs: NOW_MS },
        { materializeChapter: fake },
      );
      assert.equal(calls.length, 2, "two ready chapters do not trigger duplicate work");
      assert.equal(again.preparedCount, 0);

      // Completing the frontier chapter replenishes the next ready buffer slot.
      stores.curriculumStore.writeCourses({
        ...stores.curriculumStore.readCourses(),
        chapters: stores.curriculumStore.readCourses().chapters.map((ch) =>
          ch.chapterId === "ch_a1"
            ? { ...ch, completedAt: "2030-03-04T00:00:00.000Z" }
            : ch,
        ),
      });
      const replenished = await runChapterPreparation(
        { nowMs: NOW_MS },
        { materializeChapter: fake },
      );
      assert.deepEqual(
        calls.map((call) => call.chapterId),
        ["ch_a1", "ch_a2", "ch_a3"],
        "after progress the next chapter is prepared automatically",
      );
      assert.equal(replenished.preparedCount, 1);
    } finally {
      off();
    }
  });

  it("skips insufficient material without any call and respects order for the next chapter", async () => {
    seed(
      [makeCourse("c_ins")],
      [
        makeChapter("c_ins", "ch_ins1", 1, "No Points"),
        makeChapter("c_ins", "ch_ins2", 2, "Has Points", {
          keyPoints: ["Real point"],
        }),
      ],
    );
    assert.equal(
      buildChapterPreparationSourceText({
        title: "Only title",
        keyPoints: [],
      }).sufficient,
      false,
    );
    const calls: Array<{
      chapterId: string;
      courseId: string;
      title: string;
      sourceText: string;
    }> = [];
    const fake = makeFakeMaterializer(calls);
    const first = await runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.equal(calls.length, 0);
    assert.equal(first.outcomes[0]!.chapterId, "ch_ins1");
    assert.equal(first.outcomes[0]!.status, "insufficient_material");
    assert.equal(first.outcomes.length, 1, "order stops at the earliest gap");
    assert.equal(first.status.failures.length, 0);
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .chapters.find((ch) => ch.chapterId === "ch_ins1")!
        .materializationStatus,
      "skeleton",
    );

    const snapshot = stores.curriculumStore.readCourses();
    stores.curriculumStore.writeCourses({
      ...snapshot,
      chapters: snapshot.chapters.map((ch) =>
        ch.chapterId === "ch_ins1"
          ? { ...ch, keyPoints: ["Actual point"] }
          : ch,
      ),
    });
    const second = await runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.deepEqual(
      calls.map((call) => call.chapterId),
      ["ch_ins1", "ch_ins2"],
    );
    assert.equal(second.preparedCount, 2);
  });

  it("treats completed, externally covered and grounded nodes as already past the frontier", async () => {
    seed(
      [makeCourse("c_ground")],
      [
        makeChapter("c_ground", "ch_g1", 1, "Grounded", {
          materializationStatus: "materialized",
          nodeIds: ["n_g1"],
        }),
        makeChapter("c_ground", "ch_g2", 2, "Next", {
          keyPoints: ["Next point"],
        }),
        makeChapter("c_ground", "ch_g3", 3, "Later", {
          keyPoints: ["Later point"],
        }),
        makeChapter("c_ground", "ch_g4", 4, "Third", {
          keyPoints: ["Third point"],
        }),
      ],
    );
    stores.graphStore.appendScopedNode(makeNode("n_g1", "c_ground"));
    stores.epistemicStore.appendEvents([
      {
        eventId: "ev_g1_grounded",
        timestamp: "2030-03-02T00:00:00.000Z",
        courseId: "c_ground",
        sourceKind: "practice",
        nodeId: "n_g1",
        status: "demonstrated",
        tierEvaluated: 2,
        directAttempt: true,
        hintRung: 0,
      },
    ]);
    const calls: Array<{
      chapterId: string;
      courseId: string;
      title: string;
      sourceText: string;
    }> = [];
    const fake = makeFakeMaterializer(calls);
    const result = await runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.deepEqual(
      calls.map((call) => call.chapterId),
      ["ch_g2", "ch_g3"],
      "grounded first chapter is past the frontier; next two are prepared",
    );
    assert.equal(result.preparedCount, 2);
  });

  it("persists failure backoff across calls and supports manual retry", async () => {
    seed(
      [makeCourse("c_fail")],
      [
        makeChapter("c_fail", "ch_f1", 1, "Fails", {
          keyPoints: ["Real point"],
        }),
        makeChapter("c_fail", "ch_f2", 2, "Waits", {
          keyPoints: ["Second point"],
        }),
      ],
    );
    const calls: Array<{
      chapterId: string;
      courseId: string;
      title: string;
      sourceText: string;
    }> = [];
    let shouldFail = true;
    const fake = makeFakeMaterializer(calls, () => {
      if (shouldFail) throw new Error("model temporarily unavailable");
    });
    const failed = await runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.equal(calls.length, 1);
    assert.equal(failed.failedCount, 1);
    assert.equal(failed.outcomes[0]!.chapterId, "ch_f1");
    assert.equal(failed.outcomes[0]!.status, "failed");
    const firstFailure = failed.status.failures.find(
      (failure) => failure.chapterId === "ch_f1",
    );
    assert.ok(firstFailure);
    assert.equal(firstFailure!.attempts, 1);
    assert.equal(
      firstFailure!.nextRetryAt,
      NOW_MS + CHAPTER_PREPARATION_FAILURE_BACKOFF_BASE_MS,
    );
    const persistedRaw = JSON.parse(
      fs.readFileSync(
        path.join(process.env.LH_DATA_DIR!, "chapter-preparation.json"),
        "utf8",
      ),
    ) as { enabled: boolean; failures: Record<string, { attempts: number }> };
    assert.equal(persistedRaw.enabled, true);
    assert.equal(persistedRaw.failures.ch_f1!.attempts, 1);

    const backoff = await runChapterPreparation(
      { nowMs: NOW_MS + 1_000 },
      { materializeChapter: fake },
    );
    assert.equal(calls.length, 1, "mounted retries honor persisted backoff");
    assert.equal(backoff.outcomes[0]!.status, "backoff");
    assert.equal(
      getChapterPreparationStatus({ nowMs: NOW_MS + 1_000 }).chapters[0]!
        .status,
      "backoff",
    );

    // Manual retry immediately bypasses backoff, succeeds and clears failure.
    shouldFail = false;
    const retried = await retryChapterPreparation(
      { nowMs: NOW_MS + 2_000, chapterId: "ch_f1" },
      { materializeChapter: fake },
    );
    assert.equal(calls.length, 2);
    assert.equal(retried.preparedCount, 1);
    assert.equal(retried.outcomes[0]!.chapterId, "ch_f1");
    assert.equal(retried.outcomes[0]!.status, "materialized");
    assert.equal(
      retried.status.failures.some((failure) => failure.chapterId === "ch_f1"),
      false,
    );

    // The next automatic pass can now continue to the second chapter.
    const next = await runChapterPreparation(
      { nowMs: NOW_MS + 3_000 },
      { materializeChapter: fake },
    );
    assert.equal(calls.length, 3);
    assert.equal(next.preparedCount, 1);
    assert.equal(next.outcomes[0]!.chapterId, "ch_f2");
  });

  it("defaults automatic preparation on, persists opt-out, and honors it on run", async () => {
    seed(
      [makeCourse("c_opt")],
      [
        makeChapter("c_opt", "ch_opt1", 1, "Opt", {
          keyPoints: ["Opt point"],
        }),
      ],
    );
    assert.equal(getChapterPreparationStatus({ nowMs: NOW_MS }).enabled, true);
    assert.equal(setChapterPreparationEnabled(false), false);
    assert.equal(
      getChapterPreparationStatus({ nowMs: NOW_MS }).enabled,
      false,
    );
    const persisted = JSON.parse(
      fs.readFileSync(
        path.join(process.env.LH_DATA_DIR!, "chapter-preparation.json"),
        "utf8",
      ),
    ) as { enabled: boolean };
    assert.equal(persisted.enabled, false);

    const calls: Array<{
      chapterId: string;
      courseId: string;
      title: string;
      sourceText: string;
    }> = [];
    const fake = makeFakeMaterializer(calls);
    const offRun = await runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.equal(calls.length, 0);
    assert.equal(offRun.ran, false);
    assert.ok(offRun.outcomes.every((outcome) => outcome.status === "skipped"));

    // Explicit manual retry still works while automatic preparation is off.
    const manual = await retryChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.equal(calls.length, 1);
    assert.equal(manual.preparedCount, 1);

    setChapterPreparationEnabled(true);
    assert.equal(
      getChapterPreparationStatus({ nowMs: NOW_MS }).enabled,
      true,
    );
  });

  it("dedups concurrent runs and keeps materialization strictly sequential", async () => {
    seed(
      [makeCourse("c_conc")],
      [
        makeChapter("c_conc", "ch_c1", 1, "One", { keyPoints: ["One point"] }),
        makeChapter("c_conc", "ch_c2", 2, "Two", { keyPoints: ["Two point"] }),
      ],
    );
    const calls: Array<{
      chapterId: string;
      courseId: string;
      title: string;
      sourceText: string;
    }> = [];
    let active = 0;
    let maxActive = 0;
    const fake = makeFakeMaterializer(calls, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    const first = runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    const second = runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.equal(first, second, "concurrent callers share one in-flight promise");
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a, b);
    assert.deepEqual(
      calls.map((call) => call.chapterId),
      ["ch_c1", "ch_c2"],
    );
    assert.equal(maxActive, 1);
    assert.equal(a.preparedCount, 2);
  });

  it("runs the existing maintenance task with an injected extractor (no model call) and updates via existing events", async () => {
    seed(
      [makeCourse("c_ext")],
      [
        makeChapter("c_ext", "ch_extract", 1, "Extract Me", {
          keyPoints: ["First fact", "Second fact"],
        }),
      ],
    );
    const events: string[] = [];
    const off = subscribe((event) => events.push(event.type));
    try {
      const seenInputs: Array<{ sourceText: string; title: string }> = [];
      const result = await runChapterPreparation(
        { nowMs: NOW_MS },
        {
          extractFn: (input) => {
            seenInputs.push({
              sourceText: input.sourceText,
              title: input.chapter.title,
            });
            return {
              nodes: [
                {
                  localId: "p1",
                  canonicalKey: "extract_fact",
                  name: "Extract Fact",
                  statement: "Extract Me states the first fact concretely.",
                  bearer: { kind: "other", entity: "extract" },
                  regime: ["standard"],
                  corePolarity: "positive",
                  kliType: "principle",
                },
              ],
              chains: [],
            };
          },
        },
      );
      assert.equal(seenInputs.length, 1);
      assert.equal(seenInputs[0]!.title, "Extract Me");
      assert.match(seenInputs[0]!.sourceText, /# Extract Me/);
      assert.match(seenInputs[0]!.sourceText, /- First fact/);
      assert.equal(result.preparedCount, 1);
      assert.equal(result.outcomes[0]!.status, "materialized");
      const chapter = stores.curriculumStore
        .readCourses()
        .chapters.find((ch) => ch.chapterId === "ch_extract")!;
      assert.equal(chapter.materializationStatus, "materialized");
      assert.equal(chapter.nodeIds.length, 1);
      assert.equal(chapter.completedAt, undefined);
      assert.ok(events.includes("curriculum-changed"));
      assert.ok(events.includes("queue-changed"));
    } finally {
      off();
    }
  });

  it("serves GET/POST route status, opt-out toggle, and insufficient prefetch without model calls", async () => {
    seed(
      [makeCourse("c_route")],
      [
        makeChapter("c_route", "ch_route1", 1, "No Material", {
          materializationStatus: "skeleton",
        }),
      ],
    );
    const getRes = await route.GET();
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as {
      enabled: boolean;
      chapters: Array<{ chapterId: string; status: string }>;
    };
    assert.equal(getBody.enabled, true);
    assert.equal(getBody.chapters[0]!.chapterId, "ch_route1");
    assert.equal(getBody.chapters[0]!.status, "insufficient_material");

    const insufficientRunRes = await route.POST(
      new Request("http://localhost/api/chapter-preparation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run" }),
      }),
    );
    assert.equal(insufficientRunRes.status, 200);
    const insufficientRunBody = (await insufficientRunRes.json()) as {
      ok: boolean;
      ran: boolean;
      outcomes: Array<{ chapterId: string; status: string }>;
    };
    assert.equal(insufficientRunBody.ok, true);
    assert.equal(insufficientRunBody.ran, true);
    assert.equal(insufficientRunBody.outcomes[0]!.chapterId, "ch_route1");
    assert.equal(insufficientRunBody.outcomes[0]!.status, "insufficient_material");

    const toggleRes = await route.POST(
      new Request("http://localhost/api/chapter-preparation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_enabled", enabled: false }),
      }),
    );
    assert.equal(toggleRes.status, 200);
    const toggleBody = (await toggleRes.json()) as {
      ok: boolean;
      status: { enabled: boolean };
    };
    assert.equal(toggleBody.ok, true);
    assert.equal(toggleBody.status.enabled, false);

    const runRes = await route.POST(
      new Request("http://localhost/api/chapter-preparation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run" }),
      }),
    );
    assert.equal(runRes.status, 200);
    const runBody = (await runRes.json()) as {
      ok: boolean;
      ran: boolean;
      status: { enabled: boolean };
    };
    assert.equal(runBody.ok, true);
    assert.equal(runBody.ran, false, "opt-out prevents automatic execution");
    assert.equal(runBody.status.enabled, false);

    const badRes = await route.POST(
      new Request("http://localhost/api/chapter-preparation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "nope" }),
      }),
    );
    assert.equal(badRes.status, 400);
  });

  it("checks persisted opt-out before each automatic model request and stops after the in-flight chapter", async () => {
    seed(
      [makeCourse("c_stop")],
      [
        makeChapter("c_stop", "ch_stop1", 1, "One", {
          keyPoints: ["One point"],
        }),
        makeChapter("c_stop", "ch_stop2", 2, "Two", {
          keyPoints: ["Two point"],
        }),
        makeChapter("c_stop", "ch_stop3", 3, "Three", {
          keyPoints: ["Three point"],
        }),
      ],
    );
    const calls: Array<{
      chapterId: string;
      courseId: string;
      title: string;
      sourceText: string;
    }> = [];
    const fake = makeFakeMaterializer(calls, ({ chapter }) => {
      if (chapter.chapterId === "ch_stop1") {
        setChapterPreparationEnabled(false);
      }
    });

    const stopped = await runChapterPreparation(
      { nowMs: NOW_MS },
      { materializeChapter: fake },
    );
    assert.deepEqual(
      calls.map((call) => call.chapterId),
      ["ch_stop1"],
      "in-flight chapter finishes but no further automatic model call starts",
    );
    assert.equal(stopped.preparedCount, 1);
    assert.equal(stopped.skippedCount, 1);
    assert.equal(stopped.status.enabled, false);
    assert.equal(stopped.outcomes[1]!.chapterId, "ch_stop2");
    assert.equal(stopped.outcomes[1]!.status, "skipped");

    const retried = await retryChapterPreparation(
      { nowMs: NOW_MS + 1_000, chapterId: "ch_stop2" },
      { materializeChapter: fake },
    );
    assert.deepEqual(
      calls.map((call) => call.chapterId),
      ["ch_stop1", "ch_stop2"],
      "manual retry is still allowed while automatic preparation is off",
    );
    assert.equal(retried.preparedCount, 1);
    assert.equal(retried.status.enabled, false);
  });
});


function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("chapter preparation event watcher", () => {
  it("debounces bursts of curriculum-changed and epistemic-changed into one run", async () => {
    let calls = 0;
    const watcher = startChapterPreparationWatcher({
      debounceMs: 30,
      run: async () => {
        calls += 1;
      },
      isEnabled: () => true,
    });
    try {
      emit("curriculum-changed", {});
      await sleep(15);
      emit("epistemic-changed", {});
      emit("curriculum-changed", {});
      await sleep(10);
      assert.equal(calls, 0, "still inside the debounce window");
      await sleep(60);
      assert.equal(calls, 1);
    } finally {
      watcher.stop();
    }
  });

  it("ignores unrelated events", async () => {
    let calls = 0;
    const watcher = startChapterPreparationWatcher({
      debounceMs: 10,
      run: async () => {
        calls += 1;
      },
      isEnabled: () => true,
    });
    try {
      emit("queue-changed", {});
      emit("record-changed", { chatId: "c1" });
      await sleep(40);
      assert.equal(calls, 0);
      emit("curriculum-changed", {});
      await sleep(40);
      assert.equal(calls, 1);
    } finally {
      watcher.stop();
    }
  });

  it("skips running when isEnabled returns false and rechecks at fire time", async () => {
    let enabled = false;
    let calls = 0;
    const watcher = startChapterPreparationWatcher({
      debounceMs: 10,
      run: async () => {
        calls += 1;
      },
      isEnabled: () => enabled,
    });
    try {
      emit("epistemic-changed", {});
      await sleep(40);
      assert.equal(calls, 0);
      enabled = true;
      emit("epistemic-changed", {});
      await sleep(40);
      assert.equal(calls, 1);
    } finally {
      watcher.stop();
    }
  });

  it("catches rejected run promises without crashing or unsubscribing", async () => {
    const originalError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    let calls = 0;
    const watcher = startChapterPreparationWatcher({
      debounceMs: 10,
      run: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
      },
      isEnabled: () => true,
    });
    try {
      emit("curriculum-changed", {});
      await sleep(40);
      assert.equal(calls, 1);
      assert.ok(logged.length >= 1, "rejection is logged");
      emit("curriculum-changed", {});
      await sleep(40);
      assert.equal(calls, 2, "watcher stays subscribed after a rejection");
    } finally {
      watcher.stop();
      console.error = originalError;
    }
  });

  it("stop cancels pending debounced calls and unsubscribes", async () => {
    let calls = 0;
    const watcher = startChapterPreparationWatcher({
      debounceMs: 20,
      run: async () => {
        calls += 1;
      },
      isEnabled: () => true,
    });
    try {
      emit("curriculum-changed", {});
      watcher.stop();
      await sleep(60);
      assert.equal(calls, 0, "pending debounce is cancelled");
      emit("epistemic-changed", {});
      await sleep(40);
      assert.equal(calls, 0, "listener is unsubscribed");
      watcher.stop();
    } finally {
      watcher.stop();
    }
  });
});
