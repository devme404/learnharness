/**
 * C7.1 — pure scenario simulation over the same snapshot/clock.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-scenarios-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  simulateLearningScenarios,
  LearningChannelError,
} = await import("../src/server/learning-channel-service.ts");
const { CURRICULUM_FILES } = await import("../config.ts");
const { writeExplicitBudget, clearExplicitBudget } = await import(
  "../src/server/daily-budget.ts"
);

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");

function snapshotFiles(): Record<string, string> {
  const root = path.join(TMP_ROOT, "data");
  const result: Record<string, string> = {};
  for (const file of fs.readdirSync(root, { recursive: true }) as string[]) {
    const full = path.join(root, file);
    if (fs.statSync(full).isFile()) result[file] = fs.readFileSync(full, "utf8");
  }
  return result;
}

before(() => {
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
        courseId: "c1",
        termId: "t1",
        title: "Course 1",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        dailyWeight: 1,
      },
      {
        courseId: "c2",
        termId: "t1",
        title: "Course 2",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        dailyWeight: 1,
      },
    ],
    chapters: [
      {
        chapterId: "ch1",
        courseId: "c1",
        order: 1,
        title: "C1 Chapter",
        materializationStatus: "materialized",
        nodeIds: ["n1"],
        estimatedMinutes: 30,
      },
      {
        chapterId: "ch2",
        courseId: "c2",
        order: 1,
        title: "C2 Chapter",
        materializationStatus: "materialized",
        nodeIds: ["n2"],
        estimatedMinutes: 30,
      },
    ],
    milestones: [
      {
        milestoneId: "m1",
        courseId: "c1",
        title: "C1 Exam",
        kind: "exam",
        dueDate: "2030-03-12T04:00:00.000Z",
        chapterIds: ["ch1"],
        targetRetention: 0.8,
      },
      {
        milestoneId: "m2",
        courseId: "c2",
        title: "C2 Exam",
        kind: "exam",
        dueDate: "2030-03-15T04:00:00.000Z",
        chapterIds: ["ch2"],
        targetRetention: 0.8,
      },
    ],
    constraints: [],
  });
  for (const [id, courseId] of [
    ["n1", "c1"],
    ["n2", "c2"],
  ] as const) {
    stores.graphStore.appendScopedNode({
      id,
      canonicalKey: id,
      name: id,
      statement: `Proposition ${id}`,
      courseIds: [courseId],
      nodeRole: "concept",
      bearer: { kind: "abstract_formal", entity: "test" },
      regime: ["standard"],
      corePolarity: "positive",
      kliType: "principle",
      repTags: ["symbolic"],
      surfaceTerms: [],
      aliases: [],
      provenance: [],
      createdAt: "2030-03-01T00:00:00.000Z",
    });
  }
});

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const baseDays = [
  {
    date: "2030-03-05",
    budgetMinutes: 60,
    slots: [{ start: "09:00", end: "09:30" }],
  },
  { date: "2030-03-06", budgetMinutes: 60, slots: [] },
];

describe("C7.1 pure learning scenarios", () => {
  it("runs fixed-clock deterministic scenarios independent of submission order without writes", () => {
    const before = snapshotFiles();
    const params = {
      nowMs: NOW_MS,
      expectedGoalVersion: simulateLearningScenarios(
        { nowMs: NOW_MS, days: baseDays, scenarios: [] },
        { now: () => NOW_MS },
      ).goalVersion,
      timezone: "Asia/Shanghai",
      horizonDays: 14,
      days: baseDays,
      scenarios: [
        {
          id: "blackout",
          changes: { blackoutDates: ["2030-03-05"] },
        },
        {
          id: "reduce",
          changes: { budgetAdjustments: [{ date: "2030-03-05", deltaMinutes: -30 }] },
        },
        {
          id: "add-time",
          changes: {
            addSlots: [{ date: "2030-03-06", start: "10:00", end: "11:00" }],
          },
        },
        {
          id: "move-time",
          changes: {
            removeSlots: [{ date: "2030-03-05", start: "09:00", end: "09:30" }],
            addSlots: [{ date: "2030-03-05", start: "10:00", end: "10:30" }],
          },
        },
        {
          id: "shrink",
          changes: { reduceScope: { excludeMilestoneIds: ["m2"] } },
        },
      ],
    };
    const first = simulateLearningScenarios(params, { now: () => NOW_MS });
    const second = simulateLearningScenarios(
      { ...params, scenarios: [...params.scenarios].reverse() },
      { now: () => NOW_MS },
    );
    const byId = (result: typeof first) =>
      Object.fromEntries(result.scenarios.map((scenario) => [scenario.id, scenario]));
    const firstById = byId(first);
    const secondById = byId(second);
    for (const id of Object.keys(firstById)) {
      assert.deepEqual(firstById[id]!.summary, secondById[id]!.summary, id);
    }
    assert.deepEqual(first.baseline, second.baseline);

    const baselineBudget = first.baseline.dayBudgets[0]!.budgetMinutes;
    const reduced = firstById["reduce"]!.summary.dayBudgets[0]!.budgetMinutes;
    assert.equal(reduced, Math.max(0, baselineBudget - 30));
    const blackout = firstById["blackout"]!.summary.dayBudgets[0]!;
    assert.equal(blackout.budgetMinutes, 0);
    assert.equal(blackout.hardBlocked, true);
    assert.ok(
      firstById["add-time"]!.summary.totalAvailableMinutes >=
        first.baseline.totalAvailableMinutes,
    );
    assert.ok(firstById["move-time"]!.changes.addSlots);
    assert.ok(
      !firstById["shrink"]!.summary.milestoneForecasts.some((m) => m.milestoneId === "m2"),
    );
    assert.ok(first.baseline.milestoneForecasts.some((m) => m.milestoneId === "m2"));
    assert.equal(
      JSON.stringify(snapshotFiles()),
      JSON.stringify(before),
      "simulations never mutate curriculum, graph, epistemic or budget files",
    );
    assert.equal(
      fs.existsSync(path.join(TMP_ROOT, "xdg", "dtudy", "learning-summary.json")),
      false,
      "simulations never publish a summary",
    );
  });

  it("preserves budget sources per day across baseline, unchanged and one-day scenarios", () => {
    writeExplicitBudget(90, NOW_MS);
    try {
      const days = [
        { date: "2030-03-05", budgetAssumption: "term_default" }, // stale summary label vs manual file
        { date: "2030-03-06", budgetMinutes: 60 }, // explicit value equal to term default
        { date: "2030-03-07", budgetMinutes: 0 }, // explicit zero
        { date: "2030-03-08" }, // term default resolved by Dtudy
        { date: "2030-03-09" }, // blackout constraint from curriculum
        { date: "2030-03-10", budgetMinutes: 60, budgetAssumption: "term_default" },
      ];
      const state = stores.curriculumStore.readState();
      stores.curriculumStore.writeState({
        ...state,
        constraints: [
          ...state.constraints,
          {
            id: "blackout-march-nine",
            kind: "blackout_dates",
            startDate: "2030-03-09",
            endDate: "2030-03-09",
            active: true,
            createdAt: "2030-03-01T00:00:00.000Z",
          },
        ],
      });
      const params = {
        nowMs: NOW_MS,
        timezone: "Asia/Shanghai",
        horizonDays: 14,
        days,
        scenarios: [
          { id: "unchanged", changes: {} },
          {
            id: "plus-sixty",
            changes: {
              budgetAdjustments: [{ date: "2030-03-08", deltaMinutes: 60 }],
            },
          },
          {
            id: "out-of-scope",
            changes: {
              budgetAdjustments: [{ date: "2030-04-01", deltaMinutes: 120 }],
            },
          },
          {
            id: "zero-delta",
            changes: {
              budgetAdjustments: [{ date: "2030-03-08", deltaMinutes: 0 }],
            },
          },
        ],
      };
      const first = simulateLearningScenarios(params, { now: () => NOW_MS });
      const reversed = simulateLearningScenarios(
        { ...params, scenarios: [...params.scenarios].reverse() },
        { now: () => NOW_MS },
      );
      const byId = (result: typeof first) =>
        Object.fromEntries(result.scenarios.map((scenario) => [scenario.id, scenario]));
      const firstById = byId(first);
      const reversedById = byId(reversed);
      for (const id of Object.keys(firstById)) {
        assert.deepEqual(firstById[id]!.summary, reversedById[id]!.summary, id);
      }
      const dayMap = (summary: { dayBudgets: Array<{ date: string }> }) => {
        const out: Record<string, Record<string, unknown>> = {};
        for (const day of summary.dayBudgets) {
          out[day.date] = day as unknown as Record<string, unknown>;
        }
        return out;
      };
      const baseline = dayMap(first.baseline);
      const unchanged = dayMap(firstById["unchanged"]!.summary);
      const plusSixty = dayMap(firstById["plus-sixty"]!.summary);
      const outOfScope = dayMap(firstById["out-of-scope"]!.summary);
      const zeroDelta = dayMap(firstById["zero-delta"]!.summary);
      assert.equal(baseline["2030-03-05"]!.assumption, "manual_today");
      assert.equal(baseline["2030-03-05"]!.budgetMinutes, 90);
      // A supplied summary source cannot relabel the real manual budget file.
      assert.equal(plusSixty["2030-03-05"]!.assumption, "manual_today");
      assert.equal(baseline["2030-03-06"]!.assumption, "adopted");
      assert.equal(baseline["2030-03-06"]!.budgetMinutes, 60);
      assert.equal(baseline["2030-03-07"]!.assumption, "adopted");
      assert.equal(baseline["2030-03-07"]!.budgetMinutes, 0);
      assert.equal(baseline["2030-03-08"]!.assumption, "term_default");
      assert.equal(baseline["2030-03-08"]!.budgetMinutes, 60);
      assert.equal(baseline["2030-03-09"]!.assumption, "term_default");
      assert.equal(baseline["2030-03-09"]!.hardBlocked, true);
      assert.equal(baseline["2030-03-09"]!.budgetMinutes, 0);
      assert.equal(baseline["2030-03-10"]!.assumption, "term_default");
      assert.equal(baseline["2030-03-10"]!.budgetMinutes, 60);

      // No-change, out-of-scope and zero-delta scenarios keep every source.
      for (const scenario of [unchanged, outOfScope, zeroDelta]) {
        assert.deepEqual(scenario, baseline);
      }
      // Only the adjusted day changes, and it is labelled as a scenario
      // override rather than user-adopted budget.
      assert.deepEqual(plusSixty["2030-03-05"], baseline["2030-03-05"]);
      assert.deepEqual(plusSixty["2030-03-06"], baseline["2030-03-06"]);
      assert.deepEqual(plusSixty["2030-03-07"], baseline["2030-03-07"]);
      assert.deepEqual(plusSixty["2030-03-09"], baseline["2030-03-09"]);
      assert.deepEqual(plusSixty["2030-03-10"], baseline["2030-03-10"]);
      assert.equal(plusSixty["2030-03-08"]!.budgetMinutes, 120);
      assert.equal(plusSixty["2030-03-08"]!.assumption, "scenario_override");
      assert.equal(plusSixty["2030-03-08"]!.hardBlocked, false);
    } finally {
      clearExplicitBudget();
      const state = stores.curriculumStore.readState();
      stores.curriculumStore.writeState({ ...state, constraints: [] });
    }
  });

  it("rejects version changes, unknown changes and malformed slots without side effects", () => {
    assert.throws(
      () =>
        simulateLearningScenarios(
          {
            nowMs: NOW_MS,
            expectedGoalVersion: "stale",
            days: baseDays,
            scenarios: [],
          },
          { now: () => NOW_MS },
        ),
      (err: unknown) =>
        err instanceof LearningChannelError && err.code === "version_changed",
    );
    assert.throws(
      () =>
        simulateLearningScenarios(
          {
            nowMs: NOW_MS,
            days: baseDays,
            scenarios: [{ id: "x", changes: { runCommand: true } }],
          },
          { now: () => NOW_MS },
        ),
      (err: unknown) =>
        err instanceof LearningChannelError && err.code === "invalid_params",
    );
    assert.throws(
      () =>
        simulateLearningScenarios(
          {
            nowMs: NOW_MS,
            days: baseDays,
            scenarios: [
              {
                id: "x",
                changes: {
                  addSlots: [{ date: "2030-03-05", start: "11:00", end: "10:00" }],
                },
              },
            ],
          },
          { now: () => NOW_MS },
        ),
      (err: unknown) =>
        err instanceof LearningChannelError && err.code === "invalid_params",
    );
  });
});
