import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

// Set LH_DATA_DIR before importing server/store/route modules (birth-stamp discipline).
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-queue-routes-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { subscribe } = await import("../src/core/events.ts");
const { replayEpistemicState } =
  await import("../src/core/epistemic/replay.ts");
const { stores } = await import("../src/server/stores.ts");
const { negotiateSchedule, registerQueueReadHook } =
  await import("../src/server/queue-service.ts");
const { negotiateSchedulePatch, ScheduleNegotiationError } =
  await import("../src/agent/schedule-negotiator.ts");
const curriculumRoute = await import("../app/api/curriculum/route.ts");
const queueRoute = await import("../app/api/queue/route.ts");
const externalConfirmRoute =
  await import("../app/api/queue/external-confirm/route.ts");
const negotiateRoute = await import("../app/api/schedule/negotiate/route.ts");
const readingRoute = await import("../app/api/reading/summarize/route.ts");

after(() => {
  registerQueueReadHook(undefined);
  fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function seedGraphAndCurriculum() {
  stores.graphStore.appendScopedNode({
    id: "n_core1",
    canonicalKey: "core_theorem",
    name: "Core Theorem",
    statement: "Core foundation proposition",
    courseIds: ["course_alg"],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "graph" },
    regime: ["finite"],
    corePolarity: "positive",
    kliType: "principle",
    repTags: ["symbolic"],
    surfaceTerms: [{ term: "Core Theorem", lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  stores.graphStore.appendScopedNode({
    id: "n_ext1",
    canonicalKey: "external_lemma",
    name: "External Lemma",
    statement: "Covered in lecture",
    courseIds: ["course_alg"],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "graph" },
    regime: ["finite"],
    corePolarity: "positive",
    kliType: "fact",
    repTags: ["verbal"],
    surfaceTerms: [{ term: "External Lemma", lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2026-12-01T00:00:00.000Z",
  });
}

describe("Schedule Negotiator & Queue HTTP Routes", () => {
  it("negotiateSchedulePatch parses valid JSON from stateless subagent and rejects malformed JSON", async () => {
    const patch = await negotiateSchedulePatch({
      userRequest: "Pause course_alg until next week and pin chapter ch_1",
      curriculum: {
        terms: [
          {
            termId: "term_1",
            name: "Fall 2026",
            startDate: "2026-09-01",
            endDate: "2026-12-30",
            dailyBudgetMinutes: 60,
            active: true,
          },
        ],
        courses: [
          {
            courseId: "course_alg",
            termId: "term_1",
            title: "Algorithms",
            memoryPoolId: "formal_derivation",
            lifecycle: "active",
            prerequisiteCourseIds: [],
            assessmentProfile: { formats: ["exam"] },
            targetRetentionBand: [0.8, 0.9],
          },
        ],
        chapters: [
          {
            chapterId: "ch_1",
            courseId: "course_alg",
            order: 1,
            title: "DP",
            targetDate: "2026-12-10",
            materializationStatus: "materialized",
            nodeIds: ["n_core1"],
          },
        ],
      },
      milestones: [],
      currentConstraints: [],
      runSubagentFn: async (_tools, opts) => {
        assert.equal(opts.maxTurns, 1);
        assert.equal(opts.bypassWorkerRequestAdmission, true);
        return {
          newMessages: [],
          text:
            "```json\n" +
            JSON.stringify({
              summary: "Pin ch_1 and add temporary course cap",
              operations: [
                { op: "pin_chapter", chapterId: "ch_1", pinned: true },
                {
                  op: "add_constraint",
                  constraint: {
                    id: "cap_alg",
                    kind: "course_cap",
                    courseId: "course_alg",
                    maxMinutesPerDay: 30,
                  },
                },
              ],
            }) +
            "\n```",
        };
      },
    });

    assert.equal(patch.summary, "Pin ch_1 and add temporary course cap");
    assert.equal(patch.operations.length, 2);
    assert.equal(
      stores.chatStore.listChats().length,
      0,
      "Negotiator must remain stateless (no ChatRecord)",
    );

    await assert.rejects(
      () =>
        negotiateSchedulePatch({
          userRequest: "Invalid response",
          curriculum: { terms: [], courses: [], chapters: [] },
          milestones: [],
          currentConstraints: [],
          runSubagentFn: async () => ({
            newMessages: [],
            text: "not valid json",
          }),
        }),
      ScheduleNegotiationError,
    );
  });

  it("serves curriculum, queue (with onBeforeQueueRead hook), external-confirm, negotiate, and reading routes", async () => {
    seedGraphAndCurriculum();

    // 1. POST & GET /api/curriculum — one named action per request.
    const postAction = (body: Record<string, unknown>) =>
      curriculumRoute.POST(
        new Request("http://localhost/api/curriculum", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    const termRes = await postAction({
      action: "createTerm",
      name: "Fall 2026",
      startDate: "2026-09-01",
      endDate: "2026-12-30",
    });
    assert.equal(termRes.status, 200);
    const termBody = (await termRes.json()) as {
      value: { term: { termId: string } };
    };
    const termId = termBody.value.term.termId;

    const courseRes = await postAction({
      action: "createCourse",
      courseId: "course_alg",
      title: "Algorithms",
      termId,
    });
    assert.equal(courseRes.status, 200);

    const ch1Res = await postAction({
      action: "addChapter",
      courseId: "course_alg",
      title: "Lecture 1",
      targetDate: "2026-12-08",
    });
    assert.equal(ch1Res.status, 200);
    const ch1Body = (await ch1Res.json()) as {
      value: { chapter: { chapterId: string } };
    };
    const chExt = ch1Body.value.chapter.chapterId;

    const ch2Res = await postAction({
      action: "addChapter",
      courseId: "course_alg",
      title: "Core",
      targetDate: "2026-12-09",
    });
    assert.equal(ch2Res.status, 200);
    const ch2Body = (await ch2Res.json()) as {
      value: { chapter: { chapterId: string } };
    };
    const chCore = ch2Body.value.chapter.chapterId;

    // Materialization is the only writer of nodeIds, so the fixture simulates
    // its effect directly on the ledger.
    const seeded = stores.curriculumStore.readCourses();
    stores.curriculumStore.writeCourses({
      ...seeded,
      chapters: seeded.chapters.map((chapter) =>
        chapter.chapterId === chExt
          ? {
              ...chapter,
              materializationStatus: "materialized",
              nodeIds: ["n_ext1"],
            }
          : chapter.chapterId === chCore
            ? {
                ...chapter,
                materializationStatus: "materialized",
                nodeIds: ["n_core1"],
              }
            : chapter,
      ),
      milestones: [
        {
          milestoneId: "m_final",
          courseId: "course_alg",
          title: "Final Exam",
          kind: "exam",
          dueDate: "2026-12-20T00:00:00.000Z",
          chapterIds: [chCore],
          targetRetention: 0.82,
        },
      ],
    });

    const getCurRes = await curriculumRoute.GET();
    const curBody = (await getCurRes.json()) as {
      courses: unknown[];
      chapters: unknown[];
    };
    assert.equal(curBody.courses.length, 1);
    assert.equal(curBody.chapters.length, 2);

    const unknownActionRes = await postAction({ action: "explode" });
    assert.equal(unknownActionRes.status, 400);

    // 2. GET /api/queue with onBeforeQueueRead hook
    let hookCalls = 0;
    registerQueueReadHook(async () => {
      hookCalls += 1;
      return {
        codeDefenseSummary: {
          pendingHotspots: 2,
          recentSnapshots: 1,
          projects: [
            { projectId: "proj1", name: "my-repo", pendingHotspots: 2 },
          ],
          message: "2 hotspots ready for oral defense",
        },
      };
    });

    const qRes = await queueRoute.GET(
      new Request(
        "http://localhost/api/queue?budgetMinutes=45&energyLevel=normal",
      ),
    );
    assert.equal(qRes.status, 200);
    const qBody = (await qRes.json()) as {
      items: Array<{ nodeId: string }>;
      externalSyncPrompt: {
        pendingChapters: Array<{ chapterId: string }>;
      } | null;
      codeDefenseSummary: { pendingHotspots: number };
    };
    assert.equal(hookCalls, 1);
    assert.ok(qBody.items.length >= 1);
    assert.ok(qBody.externalSyncPrompt !== null);
    assert.equal(qBody.codeDefenseSummary.pendingHotspots, 2);

    // 3. POST /api/queue/external-confirm -> writes EpistemicEvent + emits events
    const eventsSeen: string[] = [];
    const unsub = subscribe((ev) => {
      eventsSeen.push(ev.type);
    });

    const confirmRes = await externalConfirmRoute.POST(
      new Request("http://localhost/api/queue/external-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chapterId: chExt,
          action: "confirm",
          exceptionNote: "Skipped proof sketch",
        }),
      }),
    );
    assert.equal(confirmRes.status, 200);
    const confirmBody = (await confirmRes.json()) as {
      ok: boolean;
      appendedEvents: number;
      updatedNodeIds: string[];
    };
    assert.equal(confirmBody.ok, true);
    assert.equal(confirmBody.appendedEvents, 1);
    assert.deepEqual(confirmBody.updatedNodeIds, ["n_ext1"]);
    assert.ok(eventsSeen.includes("epistemic-changed"));
    assert.ok(eventsSeen.includes("queue-changed"));

    const replayed = replayEpistemicState(stores.epistemicStore.readEvents());
    assert.equal(replayed.get("n_ext1")?.grounding, "externally_covered");

    const missingRes = await externalConfirmRoute.POST(
      new Request("http://localhost/api/queue/external-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chapterId: "missing_ch" }),
      }),
    );
    assert.equal(missingRes.status, 404);

    // 4. POST /api/schedule/negotiate (preview must NOT write; apply MUST write)
    eventsSeen.length = 0;
    const previewRes = await negotiateRoute.POST(
      new Request("http://localhost/api/schedule/negotiate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "preview",
          patch: {
            patchId: "patch_preview_1",
            summary: "Pin Core chapter",
            operations: [
              { op: "pin_chapter", chapterId: chCore, pinned: true },
            ],
            createdAt: "2026-12-07T12:00:00.000Z",
          },
        }),
      }),
    );
    assert.equal(previewRes.status, 200);
    const previewBody = (await previewRes.json()) as {
      action: string;
      preview: { affectedCourseIds: string[] };
    };
    assert.equal(previewBody.action, "preview");
    assert.deepEqual(previewBody.preview.affectedCourseIds, ["course_alg"]);
    assert.equal(stores.curriculumStore.readConstraints().patches.length, 0);

    const applyRes = await negotiateRoute.POST(
      new Request("http://localhost/api/schedule/negotiate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply",
          patch: {
            patchId: "patch_apply_1",
            summary: "Pin Core chapter",
            operations: [
              { op: "pin_chapter", chapterId: chCore, pinned: true },
            ],
            createdAt: "2026-12-07T12:00:00.000Z",
          },
        }),
      }),
    );
    assert.equal(applyRes.status, 200);
    assert.equal(stores.curriculumStore.readConstraints().patches.length, 1);
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .chapters.find((c) => c.chapterId === chCore)?.pinned,
      true,
    );
    assert.ok(eventsSeen.includes("curriculum-changed"));
    assert.ok(eventsSeen.includes("queue-changed"));

    // Verify service-level natural-language negotiation via injected runSubagentFn
    const nlRes = await negotiateSchedule(
      {
        action: "preview",
        userRequest: "Add 30m cap to course_alg",
      },
      {
        runSubagentFn: async () => ({
          newMessages: [],
          text: JSON.stringify({
            summary: "Cap course_alg at 30m/day",
            operations: [
              {
                op: "add_constraint",
                constraint: {
                  id: "nl_cap",
                  kind: "course_cap",
                  courseId: "course_alg",
                  maxMinutesPerDay: 30,
                },
              },
            ],
          }),
        }),
      },
    );
    assert.equal(nlRes.patch.summary, "Cap course_alg at 30m/day");

    // 5. POST & GET /api/reading/summarize
    eventsSeen.length = 0;
    const readPost = await readingRoute.POST(
      new Request("http://localhost/api/reading/summarize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nodeId: "n_core1",
          courseId: "course_alg",
          summaryText: "Core theorem establishes the base invariant for DP.",
          confidence: 0.85,
        }),
      }),
    );
    assert.equal(readPost.status, 200);
    const readBody = (await readPost.json()) as {
      ok: boolean;
      recordedEvents: number;
    };
    assert.equal(readBody.ok, true);
    assert.equal(readBody.recordedEvents, 1);
    assert.ok(eventsSeen.includes("epistemic-changed"));

    const readGet = await readingRoute.GET(
      new Request("http://localhost/api/reading/summarize"),
    );
    assert.equal(readGet.status, 200);
    const readGetBody = (await readGet.json()) as {
      summaries: Array<{ sourceKind: string }>;
    };
    assert.equal(readGetBody.summaries.length, 1);
    assert.equal(readGetBody.summaries[0]!.sourceKind, "section_summary");

    unsub();
  });
});

describe("Queue route budget validation", () => {
  async function run(query: string) {
    return queueRoute.GET(new Request(`http://localhost/api/queue?${query}`));
  }

  it("accepts only integer budgets from 0 through 1440", async () => {
    for (const value of ["0", "120", "1440"]) {
      const response = await run(`budgetMinutes=${value}`);
      assert.equal(response.status, 200, value);
    }
    for (const value of ["-1", "1.5", "1441", "not-a-number"]) {
      const response = await run(`budgetMinutes=${value}`);
      assert.equal(response.status, 400, value);
      assert.match(await response.text(), /between 0 and 1440/);
    }
  });
});
