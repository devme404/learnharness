import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  createInitialDerivedNodeState,
  previewSchedulePatch,
  resolveDayBudget,
  simulateHorizonFeasibility,
  solveDailyQueue,
  type CourseScope,
  type DerivedNodeState,
  type Milestone,
  type NaturalChapter,
  type ScopedGraphNode,
} from "../src/core/index.ts";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2030-03-04T02:00:00.000Z"); // Monday 10:00 Shanghai
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-budget-forecast-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const { writeExplicitBudget, clearExplicitBudget } =
  await import("../src/server/daily-budget.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");

after(async () => {
  clearExplicitBudget();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeNode(
  id: string,
  courseIds: string[] = ["c1"],
): ScopedGraphNode {
  return {
    id,
    canonicalKey: id,
    name: id,
    statement: `Proposition ${id}`,
    courseIds,
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "test" },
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

function makeCourse(courseId = "c1"): CourseScope {
  return {
    courseId,
    termId: "t1",
    title: courseId,
    memoryPoolId: "formal_derivation",
    lifecycle: "active",
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: ["exam"] },
    targetRetentionBand: [0.8, 0.9],
  };
}

function grounded(
  nodeId: string,
  opts: { stability?: number; elapsedDays?: number; dueOffsetDays?: number } = {},
): DerivedNodeState {
  const stability = opts.stability ?? 20;
  const elapsedDays = opts.elapsedDays ?? 0;
  return {
    ...createInitialDerivedNodeState(nodeId),
    grounding: "derived_once",
    tier: 1,
    regimeVerified: true,
    schedulingPolicy: "active",
    fsrs: {
      due: NOW_MS + (opts.dueOffsetDays ?? 5) * MS_PER_DAY,
      stability,
      difficulty: 5,
      lastAnchorMs: NOW_MS - elapsedDays * MS_PER_DAY,
      implicitStreak: 0,
      reps: 1,
      lapses: 0,
      state: 2,
    },
    fluencyEma: 0.9,
  };
}

function chapter(nodeIds: string[], overrides: Partial<NaturalChapter> = {}): NaturalChapter {
  return {
    chapterId: "ch1",
    courseId: "c1",
    order: 1,
    title: "Chapter",
    materializationStatus: "materialized",
    nodeIds,
    ...overrides,
  };
}

function milestone(overrides: Partial<Milestone> = {}): Milestone {
  return {
    milestoneId: "m1",
    courseId: "c1",
    title: "Exam",
    kind: "exam",
    dueDate: new Date(NOW_MS + 3 * MS_PER_DAY).toISOString(),
    chapterIds: ["ch1"],
    targetRetention: 0.8,
    ...overrides,
  };
}

describe("A1.1 per-day budgets", () => {
  it("resolves future days from each date's constraints and term default, never today's override", async () => {
    stores.curriculumStore.writeState({
      terms: [
        {
          termId: "t1",
          name: "Term",
          startDate: "2030-01-01",
          endDate: "2030-06-01",
          active: true,
          dailyBudgetMinutes: 120,
        },
      ],
      courses: [makeCourse()],
      chapters: [chapter(["n1"])],
      milestones: [],
      constraints: [],
    });
    stores.graphStore.appendScopedNode(makeNode("n1"));
    const nowMs = Date.parse("2030-03-05T02:00:00.000Z"); // Tuesday 10:00 Shanghai
    writeExplicitBudget(0, nowMs);
    const zero = await getTodayQueue({ nowMs, horizonDays: 14 });
    assert.equal(zero.budgetMinutes, 0, "explicit zero remains a real value");
    assert.equal(zero.budgetAssumption, "manual_today");
    assert.equal(zero.dayBudgets[0]!.budgetMinutes, 0);
    assert.equal(zero.dayBudgets[0]!.assumption, "manual_today");
    assert.equal(zero.dayBudgets[1]!.budgetMinutes, 120);
    assert.equal(zero.dayBudgets[1]!.assumption, "term_default");

    writeExplicitBudget(240, nowMs);
    const high = await getTodayQueue({ nowMs, horizonDays: 14 });
    assert.equal(high.dayBudgets[0]!.budgetMinutes, 240);
    assert.equal(high.dayBudgets[0]!.assumption, "manual_today");
    assert.equal(
      high.dayBudgets[1]!.budgetMinutes,
      120,
      "tomorrow keeps the term default instead of copying today's 240",
    );
  });

  it("applies blackout, explicit zero and hard ceilings after minimum floors regardless of order", () => {
    const blackout = {
      id: "b1",
      kind: "blackout_dates" as const,
      startDate: "2030-03-05",
      endDate: "2030-03-05",
      active: true,
      createdAt: "2030-03-01T00:00:00.000Z",
    };
    const floor = {
      id: "min1",
      kind: "daily_budget" as const,
      minMinutesPerDay: 180,
      active: true,
      createdAt: "2030-03-01T00:00:00.000Z",
    };
    for (const constraints of [
      [blackout, floor],
      [floor, blackout],
    ]) {
      const blocked = resolveDayBudget({
        dateIso: "2030-03-05",
        todayIso: "2030-03-05",
        manualTodayMinutes: 60,
        constraints,
      });
      assert.equal(blocked.minutes, 0);
      assert.equal(blocked.hardBlocked, true);
      assert.deepEqual(blocked.blockedByConstraints, ["b1"]);
    }
    const zero = resolveDayBudget({
      dateIso: "2030-03-05",
      todayIso: "2030-03-05",
      manualTodayMinutes: 0,
      constraints: [floor],
    });
    assert.equal(zero.minutes, 0, "minimum cannot raise an explicit zero");
    const hardCapped = resolveDayBudget({
      dateIso: "2030-03-05",
      todayIso: "2030-03-05",
      manualTodayMinutes: 240,
      hardMaxMinutes: 45,
      constraints: [floor],
    });
    assert.equal(hardCapped.minutes, 45, "minimum cannot cross the available-window cap");
  });

  it("keeps budget minutes separate from planned minutes", () => {
    const result = solveDailyQueue({
      nodes: [makeNode("n1")],
      chains: [],
      courses: [makeCourse()],
      chapters: [chapter(["n1"])],
      milestones: [],
      constraints: [],
      budgetMinutes: 120,
      nowMs: NOW_MS,
    });
    assert.equal(result.budgetMinutes, 120);
    assert.ok(result.totalMinutes > 0 && result.totalMinutes < result.budgetMinutes);
    assert.equal(result.remainingMinutes, result.budgetMinutes - result.totalMinutes);
  });
});

describe("A1.2 deadline-before state", () => {
  it("does not let activities after a deadline improve the forecast", () => {
    const nodes = [makeNode("n1"), makeNode("n2")];
    const chapters = [chapter(["n1", "n2"])];
    const m = milestone({
      dueDate: "2030-03-06T04:00:00.000Z", // Wednesday 12:00 Shanghai
    });
    const base = {
      nodes,
      chains: [],
      terms: [],
      courses: [makeCourse()],
      chapters,
      milestones: [m],
      constraints: [],
      dailyBudgetMinutes: 30,
      horizonDays: 7,
      nowMs: NOW_MS,
    };
    const short = simulateHorizonFeasibility(base);
    const long = simulateHorizonFeasibility({ ...base, horizonDays: 14 });
    assert.equal(short.milestoneForecasts.length, 1);
    assert.equal(long.milestoneForecasts.length, 1);
    assert.equal(
      short.milestoneForecasts[0]!.projectedReadiness,
      long.milestoneForecasts[0]!.projectedReadiness,
      "later days after Wednesday cannot change Wednesday's forecast",
    );
    assert.equal(short.milestoneForecasts[0]!.status, long.milestoneForecasts[0]!.status);

    const extraAfterDeadline = simulateHorizonFeasibility({
      ...base,
      horizonDays: 14,
      dayBudgetMinutes: {
        "2030-03-08": 600,
        "2030-03-09": 600,
      },
    });
    assert.equal(
      extraAfterDeadline.milestoneForecasts[0]!.projectedReadiness,
      short.milestoneForecasts[0]!.projectedReadiness,
    );
    assert.equal(
      extraAfterDeadline.milestoneForecasts[0]!.status,
      short.milestoneForecasts[0]!.status,
    );
  });

  it("marks same-day deadline timing uncertain and never counts the whole day as available", () => {
    const nodes = [makeNode("n1")];
    const sim = simulateHorizonFeasibility({
      nodes,
      chains: [],
      terms: [],
      courses: [makeCourse()],
      chapters: [chapter(["n1"])],
      milestones: [
        milestone({
          dueDate: "2030-03-04T04:00:00.000Z", // today 12:00 Shanghai, after now 10:00
        }),
      ],
      constraints: [
        {
          id: "blackout-mon-tue",
          kind: "blackout_dates",
          startDate: "2030-03-04",
          endDate: "2030-03-04",
          active: true,
          createdAt: "2030-03-01T00:00:00.000Z",
        },
      ],
      dailyBudgetMinutes: 60,
      horizonDays: 7,
      nowMs: NOW_MS,
    });
    // Blackout on the due day means there are no due-day activities, so the
    // forecast is not uncertain about timing; with zero before-deadline study
    // it cannot claim coverage.
    assert.equal(sim.milestoneForecasts[0]!.coveredNodeCount, 0);
    assert.notEqual(sim.milestoneForecasts[0]!.status, "feasible");
    assert.equal(sim.milestoneForecasts[0]!.projectedReadiness, 0);

    const withSameDayStudy = simulateHorizonFeasibility({
      nodes,
      chains: [],
      terms: [],
      courses: [makeCourse()],
      chapters: [chapter(["n1"])],
      milestones: [
        milestone({
          dueDate: "2030-03-04T04:00:00.000Z",
        }),
      ],
      constraints: [],
      dailyBudgetMinutes: 60,
      horizonDays: 7,
      nowMs: NOW_MS,
    });
    assert.equal(withSameDayStudy.milestoneForecasts[0]!.coveredNodeCount, 0);
    assert.equal(withSameDayStudy.milestoneForecasts[0]!.timeAssumption, "unconfirmed");
    assert.ok(
      withSameDayStudy.milestoneForecasts[0]!.riskReasons.includes(
        "deadline_day_time_unconfirmed",
      ),
    );
  });

  it("keeps shared-node milestone evaluation isolated by course", () => {
    const nodes = [makeNode("shared", ["cA", "cB"])];
    const courses = [makeCourse("cA"), makeCourse("cB")];
    const chapters: NaturalChapter[] = [
      chapter(["shared"], { chapterId: "chA", courseId: "cA" }),
      chapter(["shared"], { chapterId: "chB", courseId: "cB" }),
    ];
    const stateA = new Map([["shared", grounded("shared")]]);
    const stateB = new Map([["shared", createInitialDerivedNodeState("shared")]]);
    const sim = simulateHorizonFeasibility({
      nodes,
      chains: [],
      courseStates: { cA: stateA, cB: stateB },
      courses,
      chapters,
      milestones: [
        milestone({
          milestoneId: "mA",
          courseId: "cA",
          chapterIds: ["chA"],
          dueDate: "2030-03-08T04:00:00.000Z",
        }),
        milestone({
          milestoneId: "mB",
          courseId: "cB",
          chapterIds: ["chB"],
          dueDate: "2030-03-08T04:00:00.000Z",
        }),
      ],
      constraints: [
        {
          id: "all-blackout",
          kind: "blackout_dates",
          startDate: "2030-03-04",
          endDate: "2030-03-20",
          active: true,
          createdAt: "2030-03-01T00:00:00.000Z",
        },
      ],
      dailyBudgetMinutes: 60,
      horizonDays: 7,
      nowMs: NOW_MS,
    });
    const a = sim.milestoneForecasts.find((f) => f.milestoneId === "mA")!;
    const b = sim.milestoneForecasts.find((f) => f.milestoneId === "mB")!;
    assert.ok((a.projectedReadiness ?? 0) > 0.5);
    assert.equal(a.evidenceStatus, "sufficient");
    assert.equal(b.evidenceStatus, "insufficient");
    assert.notEqual(b.status, "feasible");
  });

  it("does not mutate the real epistemic state", () => {
    const states = new Map([["n1", grounded("n1")]]);
    const before = JSON.stringify([...states.entries()]);
    simulateHorizonFeasibility({
      nodes: [makeNode("n1")],
      chains: [],
      states,
      courses: [makeCourse()],
      chapters: [chapter(["n1"])],
      milestones: [milestone()],
      constraints: [],
      dailyBudgetMinutes: 30,
      horizonDays: 7,
      nowMs: NOW_MS,
    });
    assert.equal(JSON.stringify([...states.entries()]), before);
  });
});

describe("A1.3 forecast states and risk grading", () => {
  const base = {
    nodes: [makeNode("n1")],
    chains: [],
    courses: [makeCourse()],
    chapters: [chapter(["n1"])],
    constraints: [],
    dailyBudgetMinutes: 60,
    horizonDays: 14,
    nowMs: NOW_MS,
  };

  it("keeps a milestone with no effective target unknown, never 100% ready", () => {
    const sim = simulateHorizonFeasibility({
      ...base,
      chapters: [],
      milestones: [milestone({ chapterIds: [] })],
    });
    const forecast = sim.milestoneForecasts[0]!;
    assert.equal(forecast.projectedReadiness, null);
    assert.equal(forecast.scopeStatus, "unspecified");
    assert.equal(forecast.status, "unknown");
    assert.equal(forecast.feasible, false);
    assert.ok(forecast.riskReasons.includes("scope_unspecified"));
  });

  it("does not emit a triage proposal for unknown or beyond-horizon forecasts without a real shortfall", () => {
    const unknown = simulateHorizonFeasibility({
      ...base,
      chapters: [],
      milestones: [milestone({ chapterIds: [] })],
    });
    assert.equal(unknown.feasible, false);
    assert.equal(unknown.milestoneForecasts[0]!.status, "unknown");
    assert.equal(unknown.triageProposal, null);

    const beyond = simulateHorizonFeasibility({
      ...base,
      states: new Map([["n1", grounded("n1")]]),
      milestones: [
        milestone({
          dueDate: new Date(NOW_MS + 30 * MS_PER_DAY).toISOString(),
        }),
      ],
    });
    assert.equal(beyond.feasible, false);
    assert.equal(beyond.milestoneForecasts[0]!.status, "beyond_horizon");
    assert.equal(beyond.deficitMinutes, 0);
    assert.equal(beyond.triageProposal, null);
  });

  it("separates all skipped and all deferred targets", () => {
    const skipped = simulateHorizonFeasibility({
      ...base,
      chapters: [chapter(["n1"], { materializationStatus: "skipped" })],
      milestones: [milestone()],
    });
    assert.equal(skipped.milestoneForecasts[0]!.scopeStatus, "all_skipped");
    assert.equal(skipped.milestoneForecasts[0]!.status, "unknown");
    assert.equal(skipped.milestoneForecasts[0]!.projectedReadiness, null);

    const deferred = simulateHorizonFeasibility({
      ...base,
      deferredNodeIdsByCourse: { c1: ["n1"] },
      milestones: [milestone()],
    });
    assert.equal(deferred.milestoneForecasts[0]!.scopeStatus, "all_deferred");
    assert.equal(deferred.milestoneForecasts[0]!.status, "unknown");
    assert.equal(deferred.milestoneForecasts[0]!.projectedReadiness, null);
  });

  it("lists overdue milestones separately from upcoming risks", () => {
    const sim = simulateHorizonFeasibility({
      ...base,
      milestones: [
        milestone({
          dueDate: new Date(NOW_MS - MS_PER_DAY).toISOString(),
        }),
      ],
    });
    const forecast = sim.milestoneForecasts[0]!;
    assert.equal(forecast.deadlineStatus, "overdue");
    assert.equal(forecast.status, "overdue");
    assert.equal(forecast.riskStatus, "overdue");
    assert.equal(forecast.feasible, false);
  });

  it("distinguishes feasible and at-risk only with sufficient confirmed conditions", () => {
    const states = new Map([["n1", grounded("n1")]]);
    const feasible = simulateHorizonFeasibility({
      ...base,
      states,
      milestones: [milestone()],
    });
    assert.equal(feasible.milestoneForecasts[0]!.status, "feasible");
    assert.equal(feasible.milestoneForecasts[0]!.riskStatus, "feasible");

    const atRisk = simulateHorizonFeasibility({
      ...base,
      states: new Map([
        [
          "n1",
          grounded("n1", { stability: 2, elapsedDays: 4, dueOffsetDays: -1 }),
        ],
      ]),
      chapters: [chapter(["n1"], { estimatedMinutes: 30 })],
      milestones: [milestone({ targetRetention: 0.95 })],
      constraints: [
        {
          id: "no-time",
          kind: "daily_budget",
          maxMinutesPerDay: 0,
          active: true,
          createdAt: "2030-03-01T00:00:00Z",
        },
      ],
    });
    assert.equal(atRisk.milestoneForecasts[0]!.status, "at_risk");
    assert.ok(atRisk.milestoneForecasts[0]!.riskReasons.includes("below_target_retention"));
  });

  it("marks term-default time assumptions unconfirmed and beyond-horizon forecasts unknown", () => {
    const termDefault = simulateHorizonFeasibility({
      ...base,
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
      dailyBudgetMinutes: undefined,
      states: new Map([["n1", grounded("n1")]]),
      milestones: [milestone()],
    });
    assert.equal(termDefault.milestoneForecasts[0]!.timeAssumption, "unconfirmed");
    assert.equal(termDefault.milestoneForecasts[0]!.status, "unknown");
    assert.ok(
      termDefault.milestoneForecasts[0]!.riskReasons.includes(
        "budget_assumption_unconfirmed",
      ),
    );

    const beyond = simulateHorizonFeasibility({
      ...base,
      states: new Map([["n1", grounded("n1")]]),
      milestones: [
        milestone({
          dueDate: new Date(NOW_MS + 30 * MS_PER_DAY).toISOString(),
        }),
      ],
    });
    assert.equal(beyond.milestoneForecasts[0]!.status, "beyond_horizon");
    assert.equal(beyond.feasible, false);
  });

  it("keeps unknown forecasts out of achieved readiness in patch previews", () => {
    const preview = previewSchedulePatch(
      {
        nodes: [makeNode("n1")],
        chains: [],
        courses: [makeCourse()],
        chapters: [],
        milestones: [milestone({ chapterIds: [] })],
        constraints: [],
        dailyBudgetMinutes: 60,
        horizonDays: 14,
        nowMs: NOW_MS,
      },
      {
        patchId: "p1",
        summary: "No-op",
        operations: [],
        createdAt: new Date(NOW_MS).toISOString(),
      },
    );
    assert.equal(preview.beforeFeasible, false);
    assert.equal(preview.afterFeasible, false);
    assert.equal(preview.milestoneDiffs[0]!.beforeStatus, "unknown");
    assert.equal(preview.milestoneDiffs[0]!.deltaReadiness, null);
  });
});
