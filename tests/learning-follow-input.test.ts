/**
 * B4.2 — Personal System follow authorization drives confirmed study slots.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-follow-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { writeExplicitBudget, clearExplicitBudget } =
  await import("../src/server/daily-budget.ts");
const { readPsPlannerInput } =
  await import("../src/server/personal-system.ts");

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");
const TODAY = "2030-03-05";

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
        title: "Course",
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
        courseId: "c1",
        order: 1,
        title: "Chapter",
        materializationStatus: "materialized",
        nodeIds: ["n1"],
        estimatedMinutes: 15,
      },
    ],
    milestones: [],
    constraints: [],
  });
  stores.graphStore.appendScopedNode({
    id: "n1",
    canonicalKey: "n1",
    name: "Node",
    statement: "Proposition",
    courseIds: ["c1"],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "test" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle",
    repTags: ["symbolic"],
    surfaceTerms: [{ term: "Node", lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  });
});

after(async () => {
  clearExplicitBudget();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function followInput(overrides: Record<string, unknown> = {}) {
  return {
    status: "ready" as const,
    followConfirmed: true,
    timezone: "Asia/Shanghai",
    days: [
      { date: TODAY, slots: [{ start: "09:00", end: "09:20" }], hardMaxMinutes: 20 },
    ],
    ...overrides,
  };
}

describe("follow confirmed slots", () => {
  it("caps budget by the authorized slot and places the activity inside it", async () => {
    clearExplicitBudget();
    const result = await getTodayQueue(
      { nowMs: NOW_MS, onBeforeQueueRead: () => {} },
      { timeInputLoader: async () => followInput() },
    );
    assert.equal(result.timeSource, "ps-follow-slots");
    assert.equal(result.budgetMinutes, 20);
    assert.equal(result.dayBudgets.length, 14);
    assert.ok(result.items.length >= 1);
    assert.ok(result.items.every((item) => item.slot));
    for (const item of result.items) {
      assert.ok(item.slot!.start >= "09:00" && item.slot!.end <= "09:20");
    }
    assert.ok(result.totalMinutes <= 20);
  });

  it("keeps a same-day manual zero budget even with confirmed slots", async () => {
    writeExplicitBudget(0, NOW_MS);
    try {
      const result = await getTodayQueue(
        { nowMs: NOW_MS, onBeforeQueueRead: () => {} },
        { timeInputLoader: async () => followInput() },
      );
      assert.equal(result.budgetMinutes, 0);
      assert.equal(result.timeSource, "ps-follow-slots");
      assert.deepEqual(result.items, []);
    } finally {
      clearExplicitBudget();
    }
  });

  it("keeps autonomous scheduling when follow is off, unavailable or timezone differs", async () => {
    const loaders = [
      async () => followInput({ followConfirmed: false, days: [] }),
      async () => ({
        status: "unavailable" as const,
        followConfirmed: false,
        days: [],
      }),
      async () => followInput({ timezone: "UTC" }),
      async () => {
        throw new Error("offline");
      },
    ];
    for (const timeInputLoader of loaders) {
      const result = await getTodayQueue(
        { nowMs: NOW_MS, onBeforeQueueRead: () => {} },
        { timeInputLoader },
      );
      assert.equal(result.timeSource, "dtudy-autonomous");
      assert.equal(result.budgetMinutes, 60);
      assert.ok(result.items.length >= 1);
      assert.ok(result.items.every((item) => item.slot === undefined));
    }
  });

  it("parses the Personal System planner input and treats failures as unavailable", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        Response.json({
          followConfirmed: true,
          timezone: "Asia/Shanghai",
          date: TODAY,
          calendarStatus: "ready",
          days: [
            {
              date: TODAY,
              slots: [{ start: "09:00", end: "09:20" }],
              hardMaxMinutes: 20,
              budgetMinutes: 0,
            },
          ],
        })) as typeof fetch;
      const parsed = await readPsPlannerInput(NOW_MS);
      assert.equal(parsed.status, "ready");
      assert.equal(parsed.followConfirmed, true);
      assert.deepEqual(parsed.days[0]!.slots, [{ start: "09:00", end: "09:20" }]);
      assert.equal(parsed.days[0]!.hardMaxMinutes, 20);

      globalThis.fetch = (async () => {
        throw new Error("connect ECONNREFUSED");
      }) as typeof fetch;
      const offline = await readPsPlannerInput(NOW_MS);
      assert.equal(offline.status, "unavailable");
      assert.equal(offline.followConfirmed, false);
      assert.deepEqual(offline.days, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
