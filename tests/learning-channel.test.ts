/**
 * B4.0 — R3 local Unix Domain Socket channel: permissions, bounds, version
 * checks, deterministic read-only compare and lifecycle.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-channel-"));
const RUNTIME_DIR = path.join(TMP_ROOT, "runtime");
fs.mkdirSync(RUNTIME_DIR, { mode: 0o700 });
process.env.XDG_RUNTIME_DIR = RUNTIME_DIR;
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  compareTimeCandidates,
  channelVersions,
  LEARNING_CHANNEL_PROTOCOL,
  LearningChannelError,
} = await import("../src/server/learning-channel-service.ts");
const {
  startLearningChannel,
  stopLearningChannel,
  learningChannelStatus,
  learningChannelPath,
} = await import("../src/server/learning-channel.ts");
const { CURRICULUM_FILES } = await import("../config.ts");
const { waitForHarnessStartup } = await import("../src/server/startup.ts");
const { writeExplicitBudget, clearExplicitBudget } = await import(
  "../src/server/daily-budget.ts"
);

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");

function seed(): void {
  fs.rmSync(CURRICULUM_FILES.courses, { force: true });
  fs.rmSync(CURRICULUM_FILES.terms, { force: true });
  fs.rmSync(CURRICULUM_FILES.constraints, { force: true });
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
        courseId: "course_a",
        termId: "t1",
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
        title: "Conditioning",
        materializationStatus: "materialized",
        nodeIds: ["n1"],
        estimatedMinutes: 30,
      },
    ],
    milestones: [
      {
        milestoneId: "m1",
        courseId: "course_a",
        title: "Synthetic Exam",
        kind: "exam",
        dueDate: "2030-03-12T04:00:00.000Z",
        chapterIds: ["ch1"],
        targetRetention: 0.8,
      },
    ],
    constraints: [],
  });
  stores.graphStore.appendScopedNode({
    id: "n1",
    canonicalKey: "n1",
    name: "Conditioning",
    statement: "P(A|B)",
    courseIds: ["course_a"],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "test" },
    regime: ["standard"],
    corePolarity: "positive",
    kliType: "principle",
    repTags: ["symbolic"],
    surfaceTerms: [{ term: "Conditioning", lang: "en" }],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  });
}

function requestOverSocket(
  socketPath: string,
  payload: string,
  options: { timeoutMs?: number; expectNoReply?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      if (options.expectNoReply) resolve(null);
      else reject(new Error("client timed out"));
    }, options.timeoutMs ?? 3000);
    socket.on("connect", () => {
      socket.write(payload);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      const newline = data.indexOf("\n");
      if (newline !== -1) {
        clearTimeout(timer);
        socket.end();
        try {
          resolve(JSON.parse(data.slice(0, newline)) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      if (options.expectNoReply) resolve(null);
      else reject(err);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (options.expectNoReply) resolve(null);
    });
  });
}

before(async () => {
  seed();
  await waitForHarnessStartup();
  await stopLearningChannel();
});

after(async () => {
  await stopLearningChannel();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("R3 learning channel", () => {
  it("serves hello and compare over a private socket without side effects", async () => {
    const status = startLearningChannel({ now: () => NOW_MS });
    assert.equal(status.status, "listening");
    const socketPath = status.path!;
    assert.equal(socketPath, learningChannelPath());
    assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(socketPath).uid, process.getuid?.() ?? 0);

    const hello = await requestOverSocket(
      socketPath,
      `${JSON.stringify({ v: 1, id: "h1", op: "hello" })}\n`,
    );
    assert.equal(hello?.ok, true);
    assert.equal(hello?.protocol, LEARNING_CHANNEL_PROTOCOL);
    assert.equal(hello?.id, "h1");
    const versions = hello?.result as {
      protocol: number;
      learningDate: string;
      goalVersion: string;
      planVersion: string;
    };
    assert.equal(versions.protocol, 1);
    assert.equal(versions.learningDate, "2030-03-05");
    assert.ok(versions.goalVersion.length > 10);

    const coursesBefore = fs.readFileSync(CURRICULUM_FILES.courses, "utf8");
    const constraintsBefore = fs.readFileSync(CURRICULUM_FILES.constraints, "utf8");
    const summaryPath = path.join(TMP_ROOT, "xdg", "dtudy", "learning-summary.json");
    const summaryBefore = fs.existsSync(summaryPath)
      ? fs.readFileSync(summaryPath, "utf8")
      : null;
    const compare = await requestOverSocket(
      socketPath,
      `${JSON.stringify({
        v: 1,
        id: "c1",
        op: "compare",
        params: {
          expectedGoalVersion: versions.goalVersion,
          expectedPlanVersion: versions.planVersion,
          nowMs: NOW_MS,
          timezone: "Asia/Shanghai",
          horizonDays: 14,
          days: [
            {
              date: "2030-03-05",
              budgetMinutes: 0,
              slots: [],
            },
            {
              date: "2030-03-06",
              budgetMinutes: 60,
              budgetAssumption: "term_default",
              slots: [{ start: "14:00", end: "14:30" }],
            },
          ],
          candidates: [
            {
              id: "add-1",
              addedSlots: [{ date: "2030-03-07", start: "10:00", end: "10:40" }],
            },
          ],
        },
      })}\n`,
    );
    assert.equal(compare?.ok, true);
    const result = compare?.result as {
      goalVersion: string;
      horizonDays: number;
      baseline: {
        dayBudgets: Array<{ date: string; budgetMinutes: number; assumption: string }>;
      };
      candidates: Array<{ id: string; addedMinutes: number; summary: unknown }>;
      demands: unknown[];
    };
    assert.equal(result.goalVersion, versions.goalVersion);
    assert.equal(result.horizonDays, 14);
    assert.equal(result.baseline.dayBudgets[0]!.budgetMinutes, 0);
    assert.equal(result.baseline.dayBudgets[1]!.budgetMinutes, 30);
    assert.equal(result.baseline.dayBudgets[1]!.assumption, "term_default");
    assert.equal(result.candidates[0]!.id, "add-1");
    assert.equal(result.candidates[0]!.addedMinutes, 40);
    assert.ok(Array.isArray(result.demands));
    assert.equal(fs.readFileSync(CURRICULUM_FILES.courses, "utf8"), coursesBefore);
    assert.equal(fs.readFileSync(CURRICULUM_FILES.constraints, "utf8"), constraintsBefore);
    assert.equal(
      fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, "utf8") : null,
      summaryBefore,
      "compare publishes no summary",
    );
  });

  it("rejects version changes, timezone mismatch, unknown ops and malformed frames", async () => {
    const status = startLearningChannel({ now: () => NOW_MS });
    const socketPath = status.path!;
    const unknownOp = await requestOverSocket(
      socketPath,
      `${JSON.stringify({ v: 1, op: "run_command", params: { cmd: "ls" } })}\n`,
    );
    assert.equal(unknownOp?.ok, false);
    assert.equal((unknownOp?.error as { code: string }).code, "unsupported_operation");

    const invalidJson = await requestOverSocket(socketPath, "{not json\n");
    assert.equal(invalidJson?.ok, false);
    assert.equal((invalidJson?.error as { code: string }).code, "invalid_json");

    const badProtocol = await requestOverSocket(
      socketPath,
      `${JSON.stringify({ v: 99, op: "hello" })}\n`,
    );
    assert.equal((badProtocol?.error as { code: string }).code, "unsupported_protocol");

    const versions = channelVersions(NOW_MS);
    const stale = await requestOverSocket(
      socketPath,
      `${JSON.stringify({
        v: 1,
        op: "compare",
        params: { expectedGoalVersion: "old", nowMs: NOW_MS },
      })}\n`,
    );
    assert.equal(stale?.ok, false);
    assert.equal((stale?.error as { code: string }).code, "version_changed");

    const timezone = await requestOverSocket(
      socketPath,
      `${JSON.stringify({
        v: 1,
        op: "compare",
        params: {
          expectedGoalVersion: versions.goalVersion,
          nowMs: NOW_MS,
          timezone: "UTC",
        },
      })}\n`,
    );
    assert.equal(timezone?.ok, false);
    assert.equal((timezone?.error as { code: string }).code, "timezone_mismatch");

    const invalidParams = await requestOverSocket(
      socketPath,
      `${JSON.stringify({
        v: 1,
        op: "compare",
        params: {
          expectedGoalVersion: versions.goalVersion,
          nowMs: NOW_MS,
          days: [{ date: "2030-03-05", slots: [{ start: "15:00", end: "14:00" }] }],
        },
      })}\n`,
    );
    assert.equal((invalidParams?.error as { code: string }).code, "invalid_params");

    const oversized = await requestOverSocket(
      socketPath,
      `${"x".repeat(300 * 1024)}\n`,
    );
    assert.equal(oversized?.ok, false);
    assert.equal((oversized?.error as { code: string }).code, "request_too_large");
  });

  it("bounds request time and enforces a private runtime directory", async () => {
    const status = startLearningChannel({ now: () => NOW_MS });
    const socketPath = status.path!;
    const silent = net.createConnection(socketPath);
    const received = await new Promise<string>((resolve) => {
      let data = "";
      silent.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      silent.on("close", () => resolve(data));
      // Send nothing; server timeout must close the connection.
    });
    const parsed = JSON.parse(received) as { error?: { code?: string } };
    assert.equal(parsed.error?.code, "timeout");
    await stopLearningChannel();

    const publicDir = path.join(TMP_ROOT, "public-runtime");
    fs.mkdirSync(publicDir, { mode: 0o755 });
    fs.chmodSync(publicDir, 0o755);
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = publicDir;
    try {
      const blocked = startLearningChannel();
      assert.equal(blocked.status, "disabled");
      assert.equal(learningChannelPath(), null);
    } finally {
      process.env.XDG_RUNTIME_DIR = previous;
      await stopLearningChannel();
    }

    // Restart returns to listening with a fresh socket.
    const restarted = startLearningChannel({ now: () => NOW_MS });
    assert.equal(restarted.status, "listening");
    assert.ok(fs.existsSync(restarted.path!));
    await stopLearningChannel();
    assert.equal(learningChannelStatus().status, "disabled");
    assert.equal(fs.existsSync(socketPath), false);
    await assert.rejects(() => requestOverSocket(socketPath, "{}\n"));
  });

  it("rejects invalid parameters directly and computes deterministic comparisons", () => {
    assert.throws(
      () => compareTimeCandidates({ timezone: "UTC", nowMs: NOW_MS }),
      (err: unknown) => err instanceof LearningChannelError && err.code === "timezone_mismatch",
    );
    assert.throws(
      () =>
        compareTimeCandidates(
          {
            nowMs: NOW_MS,
            days: [{ date: "2030-03-05", budgetMinutes: 60, budgetAssumption: "scenario_override" }],
          },
          { now: () => NOW_MS },
        ),
      (err: unknown) => err instanceof LearningChannelError && err.code === "invalid_params",
    );
    const params = {
      nowMs: NOW_MS,
      timezone: "Asia/Shanghai",
      horizonDays: 14,
      days: [
        { date: "2030-03-05", budgetMinutes: 0, slots: [] },
        { date: "2030-03-06", budgetMinutes: 0, slots: [] },
      ],
      candidates: [],
    };
    const first = compareTimeCandidates(params, { now: () => NOW_MS });
    const second = compareTimeCandidates(
      {
        ...params,
        days: [...params.days].reverse(),
      },
      { now: () => NOW_MS },
    );
    assert.equal(first.goalVersion, second.goalVersion);
    assert.deepEqual(first.baseline.milestoneForecasts, second.baseline.milestoneForecasts);
  });

  it("covers course goals/weights and evidence in versions and accepts bounded candidate sets", () => {
    seed();
    const before = channelVersions(NOW_MS);
    const state = stores.curriculumStore.readState();
    stores.curriculumStore.writeState({
      ...state,
      courses: state.courses.map((course) => ({
        ...course,
        goal: "Master conditioning",
      })),
    });
    const goalChanged = channelVersions(NOW_MS);
    assert.notEqual(goalChanged.goalVersion, before.goalVersion);

    const weightedState = stores.curriculumStore.readState();
    stores.curriculumStore.writeState({
      ...weightedState,
      courses: weightedState.courses.map((course) => ({ ...course, dailyWeight: 0.5 })),
    });
    assert.notEqual(channelVersions(NOW_MS).goalVersion, goalChanged.goalVersion);

    const beforeEvidence = channelVersions(NOW_MS);
    stores.epistemicStore.appendEvents([
      {
        eventId: "channel-test:event-1:n1",
        timestamp: "2030-03-05T01:00:00.000Z",
        courseId: "course_a",
        sourceKind: "practice",
        nodeId: "n1",
        status: "demonstrated",
        tierEvaluated: 1,
        directAttempt: true,
        hintRung: 0,
      },
    ]);
    const afterEvidence = channelVersions(NOW_MS);
    assert.notEqual(afterEvidence.planVersion, beforeEvidence.planVersion);

    const candidates = Array.from({ length: 12 }, (_, index) => ({
      id: `candidate-${index}`,
      addedSlots: [{ date: "2030-03-06", start: "10:00", end: "10:30" }],
    }));
    const compared = compareTimeCandidates(
      {
        nowMs: NOW_MS,
        timezone: "Asia/Shanghai",
        horizonDays: 14,
        days: [{ date: "2030-03-06", budgetMinutes: 60 }],
        candidates,
      },
      { now: () => NOW_MS },
    );
    assert.equal(compared.candidates.length, 12);
    seed();
  });

  it("preserves course slot labels, recovers raw budget and protects manual zero", () => {
    seed();
    const today = "2030-03-05";
    const compared = compareTimeCandidates(
      {
        nowMs: NOW_MS,
        timezone: "Asia/Shanghai",
        horizonDays: 14,
        days: [
          {
            date: today,
            budgetMinutes: 60,
            slots: [
              { start: "09:00", end: "09:20", courseId: "course_a" },
              { start: "10:00", end: "10:20" },
            ],
          },
        ],
        candidates: [
          {
            id: "add-general",
            addedSlots: [{ date: today, start: "11:00", end: "11:40" }],
          },
          {
            id: "wrong-label-remove",
            removedSlots: [
              { date: today, start: "10:00", end: "10:20", courseId: "course_a" },
            ],
          },
          {
            id: "remove-specific",
            removedSlots: [
              { date: today, start: "09:00", end: "09:20", courseId: "course_a" },
            ],
          },
          {
            id: "remove-general",
            removedSlots: [{ date: today, start: "10:00", end: "10:20" }],
          },
          {
            id: "unknown-course",
            addedSlots: [
              { date: today, start: "11:00", end: "11:40", courseId: "ghost" },
            ],
          },
        ],
      },
      { now: () => NOW_MS },
    );
    const baselineDay = compared.baseline.dayBudgets.find((day) => day.date === today)!;
    assert.equal(baselineDay.rawBudgetMinutes, 60);
    assert.equal(baselineDay.budgetMinutes, 40);
    const dayFor = (id: string) =>
      compared.candidates
        .find((candidate) => candidate.id === id)!
        .summary.dayBudgets.find((day) => day.date === today)!;
    const added = dayFor("add-general");
    assert.equal(added.rawBudgetMinutes, 60);
    assert.equal(added.budgetMinutes, 60);
    assert.equal(dayFor("wrong-label-remove").budgetMinutes, 40);
    assert.equal(dayFor("remove-specific").budgetMinutes, 20);
    assert.equal(dayFor("remove-general").budgetMinutes, 20);
    assert.equal(dayFor("unknown-course").budgetMinutes, 40);

    assert.throws(
      () =>
        compareTimeCandidates(
          {
            nowMs: NOW_MS,
            timezone: "Asia/Shanghai",
            days: [
              {
                date: today,
                slots: [{ start: "09:00", end: "09:20", courseId: "" }],
              },
            ],
          },
          { now: () => NOW_MS },
        ),
      (err: unknown) =>
        err instanceof LearningChannelError && err.code === "invalid_params",
    );

    writeExplicitBudget(0, NOW_MS);
    try {
      const manual = compareTimeCandidates(
        {
          nowMs: NOW_MS,
          timezone: "Asia/Shanghai",
          horizonDays: 14,
          days: [{ date: today, budgetMinutes: 60, slots: [] }],
          candidates: [
            {
              id: "add-despite-manual-zero",
              addedSlots: [{ date: today, start: "09:00", end: "10:00" }],
            },
          ],
        },
        { now: () => NOW_MS },
      );
      const baseline = manual.baseline.dayBudgets.find((day) => day.date === today)!;
      assert.equal(baseline.assumption, "manual_today");
      assert.equal(baseline.rawBudgetMinutes, 0);
      assert.equal(baseline.budgetMinutes, 0);
      const candidate = manual.candidates[0]!.summary.dayBudgets.find(
        (day) => day.date === today,
      )!;
      assert.equal(candidate.assumption, "manual_today");
      assert.equal(candidate.rawBudgetMinutes, 0);
      assert.equal(candidate.budgetMinutes, 0);
      assert.equal(
        manual.candidates[0]!.summary.totalAvailableMinutes,
        manual.baseline.totalAvailableMinutes,
      );
    } finally {
      clearExplicitBudget();
      seed();
    }
  });
});
