/**
 * B4.2 — segmented scheduling: unioned slots, complete-slot fitting, short
 * blocks favoring review, prerequisite ordering and unplaced reasons.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createInitialDerivedNodeState,
  simulateHorizonFeasibility,
  solveDailyQueue,
  type CourseScope,
  type DerivedNodeState,
  type GraphChain,
  type Milestone,
  type NaturalChapter,
  type ScopedGraphNode,
} from "../src/core/index.ts";

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");
const MS_PER_DAY = 86_400_000;

function makeNode(id: string, name = id): ScopedGraphNode {
  return {
    id,
    canonicalKey: id,
    name,
    statement: `Proposition ${name}`,
    courseIds: ["c1"],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "test" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle",
    repTags: ["symbolic"],
    surfaceTerms: [{ term: name, lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  };
}

function makeCourse(): CourseScope {
  return {
    courseId: "c1",
    termId: "t1",
    title: "Course",
    memoryPoolId: "formal_derivation",
    lifecycle: "active",
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: [] },
    targetRetentionBand: [0.8, 0.9],
  };
}

function chapter(nodeIds: string[], estimatedMinutes = 30): NaturalChapter {
  return {
    chapterId: "ch1",
    courseId: "c1",
    order: 1,
    title: "Chapter",
    materializationStatus: "materialized",
    nodeIds,
    estimatedMinutes,
  };
}

function grounded(
  nodeId: string,
  opts: { stability?: number; elapsedDays?: number; dueOffsetDays?: number; reps?: number; tier?: 0 | 1 | 2 | 3 } = {},
): DerivedNodeState {
  const stability = opts.stability ?? 2;
  const elapsedDays = opts.elapsedDays ?? 4;
  return {
    ...createInitialDerivedNodeState(nodeId),
    grounding: "derived_once",
    tier: opts.tier ?? 1,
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

describe("B4.2 segmented scheduling", () => {
  it("unions overlapping slots and caps budget by confirmed slot capacity", () => {
    const nodes = [makeNode("review")];
    const states = new Map([["review", grounded("review")]]);
    const result = solveDailyQueue({
      nodes,
      chains: [],
      states,
      courses: [makeCourse()],
      chapters: [chapter(["review"])],
      constraints: [],
      budgetMinutes: 240,
      slots: [
        { start: "14:00", end: "15:30" },
        { start: "15:00", end: "16:00" },
      ],
      nowMs: NOW_MS,
    });
    assert.equal(result.slotMinutes, 120);
    assert.equal(result.budgetMinutes, 120);
    assert.ok(result.totalMinutes <= 120);
    for (const item of result.items) {
      assert.ok(item.slot);
      assert.ok(item.slot!.start >= "14:00" && item.slot!.end <= "16:00");
    }
  });

  it("fits a continuous activity only into one complete slot and keeps unplaced reasons", () => {
    const nodes = [makeNode("new"), makeNode("review")];
    const states = new Map([["review", grounded("review")]]);
    const slots = Array.from({ length: 6 }, (_, index) => {
      const start = 9 * 60 + index * 30;
      const fmt = (value: number) =>
        `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
      return { start: fmt(start), end: fmt(start + 20) };
    });
    const result = solveDailyQueue({
      nodes,
      chains: [],
      states,
      courses: [makeCourse()],
      chapters: [chapter(["new", "review"], 60)],
      constraints: [],
      budgetMinutes: 240,
      slots,
      nowMs: NOW_MS,
    });
    assert.equal(result.slotMinutes, 120);
    assert.ok(result.items.some((item) => item.nodeId === "review"));
    assert.ok(!result.items.some((item) => item.nodeId === "new"));
    const unplaced = result.unplacedItems.find((item) => item.title === "new");
    assert.ok(unplaced);
    assert.equal(unplaced!.reason, "no_slot_fits_activity");
    for (const item of result.items) {
      const [sh, sm] = item.slot!.start.split(":").map(Number) as [number, number];
      const [eh, em] = item.slot!.end.split(":").map(Number) as [number, number];
      assert.ok(eh * 60 + em > sh * 60 + sm);
      assert.ok(
        [...slots].some(
          (slot) => item.slot!.start >= slot.start && item.slot!.end <= slot.end,
        ),
      );
    }
  });

  it("places prerequisite warmups before encoding inside one slot", () => {
    const nodes = [makeNode("prereq"), makeNode("target")];
    const chains: GraphChain[] = [
      { id: "c1", premises: ["prereq"], conclusion: "target", provenance: [], createdAt: "" },
    ];
    const states = new Map([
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
    const result = solveDailyQueue({
      nodes,
      chains,
      states,
      courses: [makeCourse()],
      chapters: [chapter(["prereq", "target"], 30)],
      constraints: [],
      budgetMinutes: 60,
      slots: [{ start: "09:00", end: "09:20" }, { start: "10:00", end: "10:20" }],
      nowMs: NOW_MS,
    });
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0]!.actionKind, "warmup_review");
    assert.equal(result.items[1]!.actionKind, "new_encode");
    assert.equal(result.items[0]!.slot!.start, "09:00");
    assert.equal(result.items[0]!.slot!.end, "09:05");
    assert.equal(result.items[1]!.slot!.start, "09:05");
    assert.equal(result.items[1]!.slot!.end, "09:20");
  });

  it("marks short slots as favoring review and caps future day budget", () => {
    const nodes = [makeNode("new"), makeNode("review")];
    const states = new Map([["review", grounded("review")]]);
    const result = solveDailyQueue({
      nodes,
      chains: [],
      states,
      courses: [makeCourse()],
      chapters: [chapter(["new", "review"], 60)],
      constraints: [],
      budgetMinutes: 60,
      slots: [{ start: "09:00", end: "09:10" }],
      nowMs: NOW_MS,
    });
    assert.ok(result.items.some((item) => item.nodeId === "review"));
    const blocked = result.unplacedItems.find((item) => item.title === "new");
    assert.equal(blocked?.reason, "short_slot_favors_review");

    const milestone: Milestone = {
      milestoneId: "m1",
      courseId: "c1",
      title: "Exam",
      kind: "exam",
      dueDate: "2030-03-12T04:00:00.000Z",
      chapterIds: ["ch1"],
      targetRetention: 0.8,
    };
    const sim = simulateHorizonFeasibility({
      nodes,
      chains: [],
      states,
      courses: [makeCourse()],
      chapters: [chapter(["new", "review"], 30)],
      milestones: [milestone],
      constraints: [],
      dailyBudgetMinutes: 60,
      horizonDays: 7,
      slotsByDate: { "2030-03-05": [{ start: "09:00", end: "09:20" }] },
      nowMs: NOW_MS,
    });
    assert.equal(sim.dayBudgets[0]!.budgetMinutes, 20);
    assert.equal(sim.dayBudgets[0]!.slotMinutes, 20);
    assert.equal(sim.dayBudgets[0]!.slotsConfirmed, true);
    assert.equal(sim.dayBudgets[0]!.plannedMinutes <= 20, true);
  });
});
