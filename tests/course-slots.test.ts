/**
 * Course-specific confirmed slots: same-course merge, course override of
 * general windows, cross-course overlap exclusion, strict placement and
 * raw/effective budget separation.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addBusinessDays,
  createInitialDerivedNodeState,
  effectiveSlotMinutes,
  learningDateIso,
  resolveDayBudget,
  resolveEffectiveSlotWindows,
  simulateHorizonFeasibility,
  solveDailyQueue,
  type CourseScope,
  type DerivedNodeState,
  type GraphChain,
  type Milestone,
  type NaturalChapter,
  type ScopedGraphNode,
  type TimeSlot,
} from "../src/core/index.ts";

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z"); // Tue 10:00 Shanghai
const TODAY = learningDateIso(NOW_MS);
const MS_PER_DAY = 86_400_000;

function makeNode(id: string, courseIds: string[]): ScopedGraphNode {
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
    surfaceTerms: [],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  };
}

function makeCourse(courseId: string, dailyWeight = 1): CourseScope {
  return {
    courseId,
    termId: "t1",
    title: courseId,
    memoryPoolId: "formal_derivation",
    lifecycle: "active",
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: ["exam"] },
    targetRetentionBand: [0.8, 0.9],
    dailyWeight,
  };
}

function chapter(
  chapterId: string,
  courseId: string,
  nodeIds: string[],
  estimatedMinutes = 30,
): NaturalChapter {
  return {
    chapterId,
    courseId,
    order: 1,
    title: chapterId,
    materializationStatus: "materialized",
    nodeIds,
    estimatedMinutes,
  };
}

function grounded(
  nodeId: string,
  opts: { stability?: number; elapsedDays?: number; dueOffsetDays?: number; reps?: number } = {},
): DerivedNodeState {
  const stability = opts.stability ?? 2;
  const elapsedDays = opts.elapsedDays ?? 4;
  return {
    ...createInitialDerivedNodeState(nodeId),
    grounding: "derived_once",
    tier: 1,
    regimeVerified: true,
    schedulingPolicy: "active",
    fsrs: {
      due: NOW_MS + (opts.dueOffsetDays ?? -1) * MS_PER_DAY,
      stability,
      difficulty: 5,
      lastAnchorMs: NOW_MS - elapsedDays * MS_PER_DAY,
      implicitStreak: 0,
      reps: opts.reps ?? 2,
      lapses: 0,
      state: 2,
    },
    fluencyEma: 0.85,
  };
}

function milestone(
  milestoneId: string,
  courseId: string,
  chapterId: string,
  dueDate: string,
): Milestone {
  return {
    milestoneId,
    courseId,
    title: milestoneId,
    kind: "exam",
    dueDate,
    chapterIds: [chapterId],
    targetRetention: 0.8,
  };
}

describe("course-specific slot resolution", () => {
  it("merges same-course slots and lets a course slot override general time", () => {
    const windows = resolveEffectiveSlotWindows(
      [
        { start: "09:00", end: "11:00" },
        { start: "09:30", end: "10:30", courseId: "c1" },
        { start: "10:00", end: "11:00", courseId: "c1" },
      ],
      new Set(["c1"]),
    );
    assert.deepEqual(windows, [
      { start: 9 * 60, end: 9 * 60 + 30 },
      { start: 9 * 60 + 30, end: 11 * 60, courseId: "c1" },
    ]);
    assert.equal(effectiveSlotMinutes(
      [
        { start: "09:00", end: "11:00" },
        { start: "09:30", end: "11:00", courseId: "c1" },
      ],
      new Set(["c1"]),
    ), 120);
  });

  it("excludes overlaps between different course-specific slots", () => {
    const slots: TimeSlot[] = [
      { start: "08:00", end: "12:00" },
      { start: "09:00", end: "10:00", courseId: "c1" },
      { start: "09:30", end: "10:30", courseId: "c2" },
    ];
    const windows = resolveEffectiveSlotWindows(slots, new Set(["c1", "c2"]));
    assert.deepEqual(windows, [
      { start: 8 * 60, end: 9 * 60 },
      { start: 9 * 60, end: 9 * 60 + 30, courseId: "c1" },
      { start: 10 * 60, end: 10 * 60 + 30, courseId: "c2" },
      { start: 10 * 60 + 30, end: 12 * 60 },
    ]);
    // 30 minutes of cross-course conflict are excluded from both courses.
    assert.equal(effectiveSlotMinutes(slots, new Set(["c1", "c2"])), 210);
  });

  it("never downgrades invalid or unknown course designations to general slots", () => {
    const slots = [
      { start: "09:00", end: "10:00", courseId: "c1" },
      { start: "10:00", end: "11:00", courseId: "ghost" },
      { start: "11:00", end: "12:00", courseId: "" },
      { start: "12:00", end: "13:00", courseId: 7 as unknown as string },
    ] as TimeSlot[];
    assert.deepEqual(resolveEffectiveSlotWindows(slots, new Set(["c1"])), [
      { start: 9 * 60, end: 10 * 60, courseId: "c1" },
    ]);
  });

  it("shields general and course windows from overlapping invalid or unknown designations", () => {
    const slots = [
      { start: "08:00", end: "12:00" },
      { start: "09:00", end: "10:00", courseId: "ghost" },
      { start: "11:00", end: "11:30", courseId: "" },
      { start: "09:30", end: "10:30", courseId: "c1" },
    ] as TimeSlot[];
    const windows = resolveEffectiveSlotWindows(slots, new Set(["c1"]));
    assert.deepEqual(windows, [
      { start: 8 * 60, end: 9 * 60 },
      { start: 10 * 60, end: 10 * 60 + 30, courseId: "c1" },
      { start: 10 * 60 + 30, end: 11 * 60 },
      { start: 11 * 60 + 30, end: 12 * 60 },
    ]);
    assert.equal(effectiveSlotMinutes(slots, new Set(["c1"])), 150);
  });
});

describe("course-specific daily queue placement", () => {
  it("keeps each activity in a matching course or general window and reports raw budget", () => {
    const courses = [makeCourse("c1", 1), makeCourse("c2", 5)];
    const nodes = [makeNode("n_c1", ["c1"]), makeNode("n_c2", ["c2"])];
    const states = new Map<string, DerivedNodeState>([
      ["n_c1", grounded("n_c1")],
      ["n_c2", grounded("n_c2")],
    ]);
    const result = solveDailyQueue({
      nodes,
      chains: [],
      states,
      courses,
      chapters: [chapter("ch1", "c1", ["n_c1"]), chapter("ch2", "c2", ["n_c2"])],
      constraints: [],
      budgetMinutes: 60,
      slots: [
        { start: "09:00", end: "09:10" },
        { start: "10:00", end: "10:30", courseId: "c1" },
      ],
      nowMs: NOW_MS,
    });
    assert.equal(result.slotMinutes, 40);
    assert.equal(result.budgetMinutes, 40);
    assert.equal(result.rawBudgetMinutes, 60);
    const c2Items = result.items.filter((item) => item.courseId === "c2");
    const c1Items = result.items.filter((item) => item.courseId === "c1");
    assert.ok(c1Items.length > 0 && c2Items.length > 0);
    for (const item of c2Items) {
      assert.ok(item.slot, "course c2 item should have a confirmed slot");
      assert.ok(item.slot!.start >= "09:00" && item.slot!.end <= "09:10");
    }
    for (const item of c1Items) {
      assert.ok(item.slot, "course c1 item should have a confirmed slot");
      const inGeneral = item.slot!.start >= "09:00" && item.slot!.end <= "10:30";
      assert.ok(inGeneral);
      if (item.slot!.start >= "10:00") {
        assert.ok(item.slot!.end <= "10:30");
      }
    }
  });

  it("applies the primary course restriction to attached warmups", () => {
    const courses = [makeCourse("c1"), makeCourse("c2")];
    const nodes = [makeNode("prereq", ["c2"]), makeNode("target", ["c1"])];
    const chains: GraphChain[] = [
      { id: "chain", premises: ["prereq"], conclusion: "target", provenance: [], createdAt: "" },
    ];
    const states = new Map<string, DerivedNodeState>([
      [
        "prereq",
        grounded("prereq", {
          stability: 1,
          elapsedDays: 10,
          dueOffsetDays: 5,
          reps: 1,
        }),
      ],
    ]);
    const base = {
      nodes,
      chains,
      states,
      courses,
      chapters: [chapter("ch1", "c1", ["target"])],
      constraints: [],
      budgetMinutes: 60,
      nowMs: NOW_MS,
    } as const;
    const specificOnly = solveDailyQueue({
      ...base,
      slots: [{ start: "09:00", end: "10:00", courseId: "c1" }],
    });
    assert.equal(specificOnly.items.length, 0);
    assert.ok(
      specificOnly.unplacedItems.some((item) =>
        item.itemId.includes("target"),
      ),
    );

    const general = solveDailyQueue({
      ...base,
      slots: [{ start: "09:00", end: "10:00" }],
    });
    assert.equal(general.items.length, 2);
    assert.deepEqual(
      general.items.map((item) => [item.actionKind, item.courseId]),
      [
        ["warmup_review", "c2"],
        ["new_encode", "c1"],
      ],
    );
    assert.equal(general.items[0]!.slot!.start, "09:00");
    assert.equal(general.items[1]!.slot!.start, "09:05");
  });

  it("does not leak an unknown-course overlap to any scheduled course", () => {
    const courses = [makeCourse("c1", 1), makeCourse("c2", 5)];
    const nodes = [makeNode("n_c1", ["c1"]), makeNode("n_c2", ["c2"])];
    const states = new Map<string, DerivedNodeState>([
      ["n_c1", grounded("n_c1")],
      ["n_c2", grounded("n_c2")],
    ]);
    const result = solveDailyQueue({
      nodes,
      chains: [],
      states,
      courses,
      chapters: [chapter("ch1", "c1", ["n_c1"]), chapter("ch2", "c2", ["n_c2"])],
      constraints: [],
      budgetMinutes: 90,
      slots: [
        { start: "09:00", end: "11:00" },
        { start: "09:00", end: "10:00", courseId: "ghost" },
      ],
      nowMs: NOW_MS,
    });
    assert.equal(result.slotMinutes, 60);
    assert.equal(result.budgetMinutes, 60);
    assert.equal(result.rawBudgetMinutes, 90);
    assert.ok(result.items.length > 0);
    for (const item of result.items) {
      assert.ok(item.slot, "every scheduled item has a confirmed slot");
      assert.ok(item.slot!.start >= "10:00" && item.slot!.end <= "11:00");
    }
  });

  it("treats empty or unknown-only slots as zero availability while keeping raw budget", () => {
    const nodes = [makeNode("n1", ["c1"])];
    const courses = [makeCourse("c1")];
    const base = {
      nodes,
      chains: [],
      courses,
      chapters: [chapter("ch1", "c1", ["n1"])],
      constraints: [],
      budgetMinutes: 60,
      nowMs: NOW_MS,
    } as const;
    const empty = solveDailyQueue({ ...base, slots: [] });
    assert.equal(empty.budgetMinutes, 0);
    assert.equal(empty.rawBudgetMinutes, 60);
    assert.equal(empty.slotMinutes, 0);
    assert.equal(empty.items.length, 0);

    const unknown = solveDailyQueue({
      ...base,
      slots: [{ start: "09:00", end: "10:00", courseId: "ghost" }],
    });
    assert.equal(unknown.budgetMinutes, 0);
    assert.equal(unknown.rawBudgetMinutes, 60);
    assert.equal(unknown.items.length, 0);
  });
});

describe("course-specific MPC forecast and budget separation", () => {
  it("separates raw budgets from hard ceilings before slot caps", () => {
    const capped = resolveDayBudget({
      dateIso: TODAY,
      todayIso: TODAY,
      manualTodayMinutes: 90,
      hardMaxMinutes: 30,
      constraints: [],
    });
    assert.equal(capped.minutes, 30);
    assert.equal(capped.rawMinutes, 90);
    const zero = resolveDayBudget({
      dateIso: TODAY,
      todayIso: TODAY,
      manualTodayMinutes: 0,
      hardMaxMinutes: 240,
      constraints: [],
    });
    assert.equal(zero.minutes, 0);
    assert.equal(zero.rawMinutes, 0);
  });

  it("predicts only the matching course inside a course-specific slot day", () => {
    const courses = [makeCourse("c1"), makeCourse("c2")];
    const nodes = [makeNode("n1", ["c1"]), makeNode("n2", ["c2"])];
    const chapters = [chapter("ch1", "c1", ["n1"]), chapter("ch2", "c2", ["n2"])];
    const milestones = [
      milestone("m1", "c1", "ch1", "2030-03-10T04:00:00.000Z"),
      milestone("m2", "c2", "ch2", "2030-03-10T04:00:00.000Z"),
    ];
    const hardMaxMinutesByDate: Record<string, number> = {};
    for (let day = 1; day < 14; day += 1) {
      hardMaxMinutesByDate[addBusinessDays(TODAY, day)] = 0;
    }
    const sim = simulateHorizonFeasibility({
      nodes,
      chains: [],
      courses,
      chapters,
      milestones,
      constraints: [],
      dailyBudgetMinutes: 60,
      horizonDays: 14,
      hardMaxMinutesByDate,
      slotsByDate: {
        [TODAY]: [{ start: "09:00", end: "09:40", courseId: "c1" }],
      },
      nowMs: NOW_MS,
    });
    const todayPlan = sim.dayBudgets.find((day) => day.date === TODAY)!;
    assert.equal(todayPlan.rawBudgetMinutes, 60);
    assert.equal(todayPlan.budgetMinutes, 40);
    assert.equal(todayPlan.slotMinutes, 40);
    assert.equal(todayPlan.slotsConfirmed, true);
    const nextPlan = sim.dayBudgets.find(
      (day) => day.date === addBusinessDays(TODAY, 1),
    )!;
    assert.equal(nextPlan.rawBudgetMinutes, 60);
    assert.equal(nextPlan.budgetMinutes, 0);

    const f1 = sim.milestoneForecasts.find((f) => f.milestoneId === "m1")!;
    const f2 = sim.milestoneForecasts.find((f) => f.milestoneId === "m2")!;
    assert.equal(f1.coveredNodeCount, 1);
    assert.equal(f2.coveredNodeCount, 0);
    assert.ok((f1.projectedReadiness ?? 0) > (f2.projectedReadiness ?? 0));
    assert.ok(sim.totalAvailableMinutes <= 40);
  });
});
