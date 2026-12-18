/**
 * Editable daily budget: persistent term default + today-only override,
 * independent clear/set, fallback 180, validation, and queue/summary
 * recalculation on save.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-editable-budget-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");
process.env.XDG_RUNTIME_DIR = path.join(TMP_ROOT, "runtime");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });

const { subscribe } = await import("../src/core/events.ts");
const { simulateHorizonFeasibility } = await import("../src/core/index.ts");
const { stores } = await import("../src/server/stores.ts");
const { learningDateIso } = await import("../src/core/learning-date.ts");
const {
  clearExplicitBudget,
  readExplicitBudget,
} = await import("../src/server/daily-budget.ts");
const {
  readLearningSummary,
  stopLearningSummaryExport,
} = await import("../src/server/learning-summary.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const budgetRoute = await import("../app/api/learning/budget/route.ts");

const NOW_MS = Date.now();
const TODAY = learningDateIso(NOW_MS);
const todayPlanDate = () => TODAY;

function term(overrides: Record<string, unknown> = {}) {
  return {
    termId: "term_1",
    name: "Term One",
    startDate: "2020-01-01",
    endDate: "2100-06-01",
    active: true,
    ...overrides,
  };
}

function seed(options: { budget?: number; constraints?: unknown[] } = {}) {
  clearExplicitBudget();
  stores.curriculumStore.writeState({
    terms: [term(options.budget !== undefined ? { dailyBudgetMinutes: options.budget } : {})],
    courses: [
      {
        courseId: "course_a",
        termId: "term_1",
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
        title: "Chapter One",
        materializationStatus: "materialized",
        nodeIds: ["n1"],
        estimatedMinutes: 30,
      },
    ],
    milestones: [
      {
        milestoneId: "m1",
        courseId: "course_a",
        title: "Exam",
        kind: "exam",
        dueDate: new Date(NOW_MS + 7 * 86_400_000).toISOString(),
        chapterIds: ["ch1"],
        targetRetention: 0.8,
      },
    ],
    constraints: (options.constraints ?? []) as never[],
  });
  try {
    const nodes = stores.graphStore.readScopedNodes();
    if (!nodes.some((node) => node.id === "n1")) {
      stores.graphStore.appendScopedNode({
        id: "n1",
        canonicalKey: "n1",
        name: "Node One",
        statement: "Proposition one",
        courseIds: ["course_a"],
        nodeRole: "concept",
        bearer: { kind: "abstract_formal", entity: "test" },
        regime: ["standard"],
        corePolarity: "positive",
        kliType: "principle",
        repTags: ["symbolic"],
        surfaceTerms: [{ term: "Node One", lang: "en" }],
        aliases: [],
        provenance: [],
        createdAt: "2030-03-01T00:00:00.000Z",
      });
    }
  } catch {
    /* graph fixture is best-effort for queue item assertions */
  }
}

function post(body: unknown): Promise<Response> {
  return budgetRoute.POST(
    new Request("http://localhost/api/learning/budget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

after(async () => {
  clearExplicitBudget();
  stopLearningSummaryExport();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("editable learning budget API and resolution", () => {
  it("falls back to 180 minutes when neither term default nor today override is set", async () => {
    seed();
    const queue = await getTodayQueue({ nowMs: NOW_MS, horizonDays: 14 });
    assert.equal(queue.rawBudgetMinutes, 180);
    assert.equal(queue.budgetMinutes, 180);
    assert.equal(queue.budgetAssumption, "fallback_default");
    assert.equal(queue.termDefaultMinutes, null);
    assert.equal(queue.todayOverrideMinutes, null);
    assert.equal(queue.fallbackBudgetMinutes, 180);
    assert.equal(queue.termId, "term_1");
    assert.equal(queue.termName, "Term One");
  });

  it("persists/clears the term default and today override independently, including 0", async () => {
    seed({ budget: 90 });
    const events: string[] = [];
    const off = subscribe((event) => events.push(event.type));
    try {
      // Set persistent term default; today's override is untouched.
      let res = await post({ termDefaultMinutes: 120 });
      assert.equal(res.status, 200);
      let body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.termDefaultMinutes, 120);
      assert.equal(body.todayBudgetMinutes, null);
      assert.equal(
        stores.curriculumStore.readTerms()[0]?.dailyBudgetMinutes,
        120,
      );
      let queue = await getTodayQueue({ nowMs: NOW_MS, horizonDays: 14 });
      assert.equal(queue.rawBudgetMinutes, 120);
      assert.equal(queue.budgetAssumption, "term_default");
      assert.equal(queue.termDefaultMinutes, 120);
      assert.equal(queue.dayBudgets[1]?.budgetMinutes, 120);
      assert.equal(queue.dayBudgets[1]?.assumption, "term_default");
      let summary = readLearningSummary(Date.now()).summary;
      assert.equal(summary?.budgetMinutes, 120);
      assert.equal(summary?.budgetAssumption, "term_default");
      assert.ok(events.includes("curriculum-changed"));
      assert.ok(events.includes("queue-changed"));

      // Set today-only override to 0; it wins today, expires tomorrow.
      events.length = 0;
      res = await post({ todayBudgetMinutes: 0 });
      assert.equal(res.status, 200);
      body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.termDefaultMinutes, 120);
      assert.equal(body.todayBudgetMinutes, 0);
      assert.equal(readExplicitBudget(Date.now()), 0);
      queue = await getTodayQueue({ nowMs: NOW_MS, horizonDays: 14 });
      assert.equal(queue.rawBudgetMinutes, 0);
      assert.equal(queue.budgetMinutes, 0);
      assert.equal(queue.budgetAssumption, "manual_today");
      assert.equal(queue.todayOverrideMinutes, 0);
      assert.equal(queue.termDefaultMinutes, 120);
      assert.equal(
        queue.dayBudgets[1]?.budgetMinutes,
        120,
        "today's 0 never copies to future days",
      );
      assert.equal(queue.dayBudgets[1]?.assumption, "term_default");
      summary = readLearningSummary(Date.now()).summary;
      assert.equal(summary?.budgetMinutes, 0);
      assert.equal(summary?.availableMinutes, 0);
      assert.equal(summary?.budgetAssumption, "manual_today");
      assert.ok(events.includes("queue-changed"));
      assert.ok(!events.includes("curriculum-changed"));

      // Clear today only: term default remains.
      res = await post({ todayBudgetMinutes: null });
      assert.equal(res.status, 200);
      body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.termDefaultMinutes, 120);
      assert.equal(body.todayBudgetMinutes, null);
      assert.equal(readExplicitBudget(Date.now()), undefined);
      queue = await getTodayQueue({ nowMs: NOW_MS, horizonDays: 14 });
      assert.equal(queue.rawBudgetMinutes, 120);
      assert.equal(queue.budgetAssumption, "term_default");

      // Clear term only: fallback 180 returns.
      res = await post({ termDefaultMinutes: null });
      assert.equal(res.status, 200);
      body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.termDefaultMinutes, null);
      assert.equal(body.fallbackBudgetMinutes, 180);
      assert.equal(
        Object.prototype.hasOwnProperty.call(
          stores.curriculumStore.readTerms()[0],
          "dailyBudgetMinutes",
        ),
        false,
      );
      queue = await getTodayQueue({ nowMs: NOW_MS, horizonDays: 14 });
      assert.equal(queue.rawBudgetMinutes, 180);
      assert.equal(queue.budgetAssumption, "fallback_default");
      summary = readLearningSummary(Date.now()).summary;
      assert.equal(summary?.budgetMinutes, 180);
      assert.equal(summary?.budgetAssumption, "fallback_default");

      // Both fields can be edited together without coupling their values.
      res = await post({ termDefaultMinutes: 0, todayBudgetMinutes: null });
      assert.equal(res.status, 200);
      body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.termDefaultMinutes, 0);
      assert.equal(body.todayBudgetMinutes, null);
      queue = await getTodayQueue({ nowMs: NOW_MS, horizonDays: 14 });
      assert.equal(queue.rawBudgetMinutes, 0);
      assert.equal(queue.budgetAssumption, "term_default");
      assert.equal(queue.dayBudgets[1]?.budgetMinutes, 0);
      assert.equal(queue.dayBudgets[1]?.assumption, "term_default");
    } finally {
      off();
    }
  });

  it("honors blackouts, slot ceilings and adopted day overrides after edits", async () => {
    seed({ budget: 240 });
    const blocked = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(blocked.rawBudgetMinutes, 240);

    stores.curriculumStore.writeState({
      ...stores.curriculumStore.readState(),
      constraints: [
        {
          id: "blackout_today",
          kind: "blackout_dates",
          startDate: TODAY,
          endDate: TODAY,
          active: true,
          createdAt: "2030-03-01T00:00:00.000Z",
        },
      ],
    });
    const blackout = await getTodayQueue({
      nowMs: NOW_MS,
      horizonDays: 14,
      onBeforeQueueRead: () => {},
    });
    assert.equal(blackout.rawBudgetMinutes, 0);
    assert.equal(blackout.budgetMinutes, 0);
    assert.ok(blackout.blockedByConstraints.includes("blackout_today"));

    // A confirmed slot ceiling clips available minutes but keeps raw 240.
    seed({ budget: 240 });
    const slotted = await getTodayQueue(
      { nowMs: NOW_MS, horizonDays: 14, onBeforeQueueRead: () => {} },
      {
        timeInputLoader: async () => ({
          status: "ready",
          followConfirmed: true,
          timezone: "Asia/Shanghai",
          days: [
            {
              date: TODAY,
              slots: [{ start: "09:00", end: "09:45" }],
              hardMaxMinutes: 30,
            },
          ],
        }),
      },
    );
    assert.equal(slotted.rawBudgetMinutes, 240);
    assert.equal(slotted.budgetMinutes, 30);
    assert.equal(slotted.dayBudgets[0]?.slotMinutes, 45);
    assert.equal(slotted.dayBudgets[0]?.slotsConfirmed, true);

    // Set today override 0 after the slot ceiling; zero still wins.
    await post({ todayBudgetMinutes: 0 });
    const zero = await getTodayQueue(
      { nowMs: NOW_MS, horizonDays: 14, onBeforeQueueRead: () => {} },
      {
        timeInputLoader: async () => ({
          status: "ready",
          followConfirmed: true,
          timezone: "Asia/Shanghai",
          days: [
            {
              date: TODAY,
              slots: [{ start: "09:00", end: "09:45" }],
              hardMaxMinutes: 30,
            },
          ],
        }),
      },
    );
    assert.equal(zero.rawBudgetMinutes, 0);
    assert.equal(zero.budgetMinutes, 0);
    assert.equal(zero.budgetAssumption, "manual_today");

    // Future adopted per-day overrides still outrank the edited term default.
    await post({ todayBudgetMinutes: null, termDefaultMinutes: 200 });
    const tomorrow = learningDateIso(NOW_MS + 86_400_000);
    const state = stores.curriculumStore.readState();
    const sim = simulateHorizonFeasibility({
      nodes: [{ id: "n1", name: "Node One" }],
      chains: [],
      terms: state.terms,
      courses: state.courses,
      chapters: state.chapters,
      milestones: state.milestones,
      constraints: [],
      dayBudgetMinutes: { [tomorrow]: 45 },
      horizonDays: 14,
      nowMs: NOW_MS,
    });
    const tomorrowPlan = sim.dayBudgets.find((day) => day.date === tomorrow);
    assert.equal(tomorrowPlan?.budgetMinutes, 45);
    assert.equal(tomorrowPlan?.assumption, "adopted");
    const termOnlyDay = sim.dayBudgets.find(
      (day) => day.date !== todayPlanDate() && !day.hardBlocked,
    );
    assert.ok(termOnlyDay, "simulation has a term-default day");
    if (termOnlyDay && termOnlyDay.date !== tomorrow) {
      assert.equal(termOnlyDay.budgetMinutes, 200);
      assert.equal(termOnlyDay.assumption, "term_default");
    }
  });

  it("returns existing state in GET and validates both fields", async () => {
    seed({ budget: 75 });
    await post({ todayBudgetMinutes: 30 });
    const getRes = await budgetRoute.GET();
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as Record<string, unknown>;
    assert.equal(getBody.ok, true);
    assert.equal(getBody.termDefaultMinutes, 75);
    assert.equal(getBody.todayBudgetMinutes, 30);
    assert.equal(getBody.budgetMinutes, 30);
    assert.equal(getBody.termId, "term_1");
    assert.equal(getBody.termName, "Term One");
    assert.equal(getBody.fallbackBudgetMinutes, 180);
    assert.equal(typeof getBody.date, "string");

    for (const bad of [
      { termDefaultMinutes: -1 },
      { termDefaultMinutes: 1441 },
      { termDefaultMinutes: 1.5 },
      { termDefaultMinutes: "60" },
      { todayBudgetMinutes: -1 },
      { todayBudgetMinutes: 1441 },
      { todayBudgetMinutes: 1.5 },
      { todayBudgetMinutes: null, termDefaultMinutes: 1441 },
    ]) {
      const res = await post(bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      const body = (await res.json()) as { error: string };
      assert.match(body.error, /between 0 and 1440|integer/i);
    }
    assert.equal((await post({})).status, 400);
    assert.equal(
      (await post({ budgetMinutes: 1440 })).status,
      200,
      "legacy today field still works",
    );
    assert.equal(readExplicitBudget(Date.now()), 1440);
  });
});
