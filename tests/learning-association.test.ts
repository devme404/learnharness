/**
 * B3.2/B3.3/R6 — explicit assignment association, source change echo and
 * user-triggered AI scope recommendation.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-association-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const {
  confirmAssignmentAssociation,
  discoverAssignmentAssociations,
  exportAssignmentAssociations,
  refreshAssignmentAssociations,
  recommendAssignmentScope,
  resolveAssignmentSourceChange,
  unlinkAssignmentAssociation,
  LearningAssociationError,
} = await import("../src/server/learning-association.ts");
const {
  computeLearningSummary,
  readLearningSummary,
  setLearningSummaryClock,
} = await import("../src/server/learning-summary.ts");
const {
  learningSummaryPath,
  writeExplicitBudget,
  clearExplicitBudget,
} = await import("../src/server/index.ts");
import type { SourceAssignmentsPage, SourceAssignment } from "../src/server/personal-system.ts";

after(async () => {
  clearExplicitBudget();
  setLearningSummaryClock(null);
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function assignment(
  assignmentId: string,
  overrides: Partial<SourceAssignment> = {},
): SourceAssignment {
  return {
    assignmentId,
    courseId: "93085",
    title: `Synthetic Assignment ${assignmentId}`,
    dueAt: "2030-03-10T15:59:00.000Z",
    submitted: false,
    submissionState: "unsubmitted",
    submittedAt: null,
    availability: "available",
    actionState: "action_required",
    version: "v1",
    observedAt: "2030-03-05T00:00:00.000Z",
    missing: false,
    late: false,
    redoRequested: false,
    ...overrides,
  };
}

function sourcePage(
  items: SourceAssignment[],
  overrides: Partial<SourceAssignmentsPage> = {},
): SourceAssignmentsPage {
  return {
    status: "ready",
    courseId: "93085",
    courseName: "Probability Theory",
    observedAt: "2030-03-05T00:00:00.000Z",
    attemptedAt: "2030-03-05T00:00:00.000Z",
    complete: true,
    error: null,
    nextOffset: null,
    total: items.length,
    items,
    ...overrides,
  };
}

function seedCourse(overrides: { canvasCourseId?: string; milestones?: unknown[] } = {}) {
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
        title: "Probability Theory",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        ...(overrides.canvasCourseId === undefined
          ? { canvasCourseId: "93085" }
          : overrides.canvasCourseId
            ? { canvasCourseId: overrides.canvasCourseId }
            : {}),
      },
      {
        courseId: "course_b",
        termId: "t1",
        title: "Signals",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        canvasCourseId: "101",
      },
    ],
    chapters: [
      {
        chapterId: "ch_a1",
        courseId: "course_a",
        order: 1,
        title: "Conditioning",
        materializationStatus: "materialized",
        nodeIds: ["n_a1"],
      },
      {
        chapterId: "ch_a2",
        courseId: "course_a",
        order: 2,
        title: "Expectation",
        materializationStatus: "materialized",
        nodeIds: ["n_a2"],
      },
      {
        chapterId: "ch_b1",
        courseId: "course_b",
        order: 1,
        title: "Convolution",
        materializationStatus: "materialized",
        nodeIds: ["n_b1"],
      },
    ],
    milestones: (overrides.milestones ?? [
      {
        milestoneId: "m_manual",
        courseId: "course_a",
        title: "Synthetic Assignment 1",
        kind: "assignment",
        dueDate: "2030-03-09T16:00:00.000Z",
        chapterIds: ["ch_a1"],
      },
    ]) as never[],
    constraints: [],
  });
  stores.graphStore.appendScopedNode({
    id: "n_a1",
    canonicalKey: "n_a1",
    name: "Conditioning",
    statement: "P(A|B)",
    courseIds: ["course_a"],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "test" },
    regime: [],
    corePolarity: "positive",
    kliType: "principle",
    repTags: [],
    surfaceTerms: [],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  });
  stores.graphStore.appendScopedNode({
    id: "n_b1",
    canonicalKey: "n_b1",
    name: "Convolution",
    statement: "y[n]=x*h",
    courseIds: ["course_b"],
    nodeRole: "concept",
    bearer: { kind: "abstract_formal", entity: "test" },
    regime: [],
    corePolarity: "positive",
    kliType: "principle",
    repTags: [],
    surfaceTerms: [],
    aliases: [],
    provenance: [],
    createdAt: "2030-03-01T00:00:00.000Z",
  });
}

describe("association discovery and confirmation", () => {
  it("reports unbound, unavailable and incomplete sources distinctly without binding by title", async () => {
    seedCourse({ canvasCourseId: "" });
    const unbound = await discoverAssignmentAssociations("course_a", 0, 50, {
      sourceReader: async () => sourcePage([assignment("1")]),
    });
    assert.equal(unbound.status, "unbound");

    seedCourse();
    const unavailable = await discoverAssignmentAssociations("course_a", 0, 50, {
      sourceReader: async () => ({
        status: "unavailable",
        items: [],
        reason: "Personal System is unreachable",
      }),
    });
    assert.equal(unavailable.status, "source_unavailable");
    assert.deepEqual(unavailable.candidates, []);

    let calls = 0;
    const incomplete = await discoverAssignmentAssociations("course_a", 0, 50, {
      sourceReader: async () => {
        calls += 1;
        return sourcePage([assignment("1")], {
          complete: false,
          error: "partial sync",
        });
      },
    });
    assert.equal(calls, 1);
    assert.equal(incomplete.status, "incomplete");
    assert.equal(incomplete.complete, false);
    assert.equal(incomplete.candidates.length, 1);
    assert.equal(incomplete.candidates[0]!.linkedMilestoneId, undefined);
    assert.ok(incomplete.milestones.some((m) => m.milestoneId === "m_manual"));
    assert.equal(stores.curriculumStore.readCourses().milestones.length, 1);
  });

  it("confirms only explicit course/scope/type/date and dedupes repeated import", async () => {
    seedCourse();
    const source = sourcePage([assignment("1"), assignment("2")]);
    const reader = async () => source;
    await assert.rejects(
      () =>
        confirmAssignmentAssociation(
          {
            courseId: "course_a",
            assignmentId: "1",
            expectedSourceVersion: "stale",
            target: {
              mode: "new",
              dueDate: "2030-03-09T16:00:00.000Z",
              chapterIds: ["ch_a1"],
              nodeIds: ["n_a1"],
            },
          },
          { sourceReader: reader },
        ),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "source_changed",
    );
    await assert.rejects(
      () =>
        confirmAssignmentAssociation(
          {
            courseId: "course_a",
            assignmentId: "1",
            expectedSourceVersion: "v1",
            target: {
              mode: "new",
              dueDate: "2030-03-09T16:00:00.000Z",
              chapterIds: ["ch_b1"],
              nodeIds: [],
            },
          },
          { sourceReader: reader },
        ),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "cross_course_scope",
    );
    await assert.rejects(
      () =>
        confirmAssignmentAssociation(
          {
            courseId: "course_a",
            assignmentId: "1",
            expectedSourceVersion: "v1",
            target: { mode: "existing", milestoneId: "missing" },
          },
          { sourceReader: reader },
        ),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "milestone_not_found",
    );
    // Link assignment 1 to the existing manual milestone without changing its
    // personal target date.
    const linked = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: { mode: "existing", milestoneId: "m_manual" },
      },
      { sourceReader: reader, now: () => "2030-03-05T01:00:00.000Z" },
    );
    assert.equal(linked.idempotent, false);
    assert.equal(linked.milestone.dueDate, "2030-03-09T16:00:00.000Z");
    assert.equal(linked.link.assignmentId, "1");
    assert.equal(linked.link.officialDueAt, "2030-03-10T15:59:00.000Z");
    assert.equal(linked.link.state, "active");

    const repeated = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: { mode: "existing", milestoneId: "m_manual" },
      },
      { sourceReader: reader },
    );
    assert.equal(repeated.idempotent, true);
    assert.equal(stores.curriculumStore.readCourses().milestones.length, 1);

    const repeatedNew = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: {
          mode: "new",
          dueDate: "2030-03-09T16:00:00.000Z",
          chapterIds: ["ch_a1"],
          nodeIds: [],
        },
      },
      { sourceReader: reader },
    );
    assert.equal(repeatedNew.idempotent, true);
    assert.equal(repeatedNew.milestone.milestoneId, "m_manual");

    const created = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "2",
        expectedSourceVersion: "v1",
        target: {
          mode: "new",
          title: "Exam preparation",
          kind: "exam",
          dueDate: "2030-03-12T16:00:00.000Z",
          chapterIds: ["ch_a2"],
          nodeIds: [],
        },
      },
      { sourceReader: reader },
    );
    assert.equal(created.milestone.kind, "exam");
    assert.equal(stores.curriculumStore.readCourses().milestones.length, 2);
    // Other manual milestones remain untouched.
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .milestones.find((m) => m.milestoneId === "m_manual")!.sourceLink?.assignmentId,
      "1",
    );
  });

  it("rejects unbound courses, incomplete sources and unknown assignments without writing", async () => {
    seedCourse({ canvasCourseId: "" });
    await assert.rejects(
      () =>
        confirmAssignmentAssociation(
          {
            courseId: "course_a",
            assignmentId: "1",
            expectedSourceVersion: "v1",
            target: { mode: "existing", milestoneId: "m_manual" },
          },
          { sourceReader: async () => sourcePage([assignment("1")]) },
        ),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "course_unbound",
    );
    seedCourse();
    await assert.rejects(
      () =>
        confirmAssignmentAssociation(
          {
            courseId: "course_a",
            assignmentId: "1",
            expectedSourceVersion: "v1",
            target: { mode: "existing", milestoneId: "m_manual" },
          },
          {
            sourceReader: async () =>
              sourcePage([assignment("1")], { complete: false, error: "partial" }),
          },
        ),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "source_incomplete",
    );
    await assert.rejects(
      () =>
        confirmAssignmentAssociation(
          {
            courseId: "course_a",
            assignmentId: "missing",
            expectedSourceVersion: "v1",
            target: { mode: "existing", milestoneId: "m_manual" },
          },
          { sourceReader: async () => sourcePage([assignment("1")]) },
        ),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "assignment_not_found",
    );
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .milestones.find((m) => m.milestoneId === "m_manual")!.sourceLink,
      undefined,
    );
  });
});

describe("source change echo and resolution", () => {
  it("pauses only the affected target on due changes, submissions, resubmissions and withdrawal", async () => {
    seedCourse();
    let current = sourcePage([assignment("1")]);
    const reader = async () => current;
    await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: { mode: "existing", milestoneId: "m_manual" },
      },
      { sourceReader: reader, now: () => "2030-03-05T01:00:00.000Z" },
    );
    const created = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "2",
        expectedSourceVersion: "v1",
        target: {
          mode: "new",
          dueDate: "2030-03-12T16:00:00.000Z",
          chapterIds: ["ch_a2"],
          nodeIds: [],
        },
      },
      { sourceReader: async () => sourcePage([assignment("1"), assignment("2")]) },
    );
    current = sourcePage([
      assignment("1", {
        dueAt: "2030-03-08T15:59:00.000Z",
        version: "v2",
        observedAt: "2030-03-05T02:00:00.000Z",
      }),
      assignment("2"),
    ]);
    const refreshed = await refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: reader, now: () => "2030-03-05T02:30:00.000Z" },
    );
    assert.equal(refreshed.status, "ready");
    const milestones = stores.curriculumStore.readCourses().milestones;
    const linked1 = milestones.find((m) => m.sourceLink?.assignmentId === "1")!;
    const linked2 = milestones.find((m) => m.sourceLink?.assignmentId === "2")!;
    assert.equal(linked1.sourceLink!.state, "paused");
    assert.equal(linked1.sourceLink!.pendingChange?.kind, "due_changed");
    assert.equal(linked1.sourceLink!.pendingChange?.officialDueAt, "2030-03-08T15:59:00.000Z");
    assert.equal(linked2.sourceLink!.state, "active", "other goals stay independent");
    assert.equal(linked1.dueDate, "2030-03-09T16:00:00.000Z", "personal plan is not auto-edited");

    const exported = exportAssignmentAssociations();
    assert.equal(exported.length, 2);
    const exported1 = exported.find((item) => item.assignmentId === "1")!;
    assert.equal(exported1.state, "paused");
    assert.equal(exported1.pendingChange?.kind, "due_changed");

    await assert.rejects(
      () =>
        resolveAssignmentSourceChange({
          courseId: "course_a",
          assignmentId: "1",
          expectedSourceVersion: "stale",
          decision: "keep_plan",
        }),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "source_changed",
    );
    const kept = await resolveAssignmentSourceChange({
      courseId: "course_a",
      assignmentId: "1",
      expectedSourceVersion: "v2",
      decision: "keep_plan",
    });
    assert.equal(kept.milestone.dueDate, "2030-03-09T16:00:00.000Z");
    assert.equal(kept.link!.state, "active");
    assert.equal(kept.link!.sourceVersion, "v2");
    assert.equal(kept.link!.officialDueAt, "2030-03-08T15:59:00.000Z");

    current = sourcePage([
      assignment("1", {
        dueAt: "2030-03-08T15:59:00.000Z",
        version: "v3",
        submitted: true,
        submissionState: "submitted",
        submittedAt: "2030-03-05T03:00:00.000Z",
      }),
      assignment("2"),
    ]);
    await refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: reader, now: () => "2030-03-05T03:30:00.000Z" },
    );
    let link = stores.curriculumStore
      .readCourses()
      .milestones.find((m) => m.sourceLink?.assignmentId === "1")!.sourceLink!;
    assert.equal(link.pendingChange?.kind, "submitted");
    const aligned = await resolveAssignmentSourceChange({
      courseId: "course_a",
      assignmentId: "1",
      expectedSourceVersion: "v3",
      decision: "align_plan",
    });
    assert.equal(aligned.milestone.dueDate, "2030-03-08T15:59:00.000Z");
    assert.equal(aligned.link!.submissionState, "submitted");
    // Completed study remains; a subsequent resubmission request pauses again.
    current = sourcePage([
      assignment("1", {
        dueAt: "2030-03-08T15:59:00.000Z",
        version: "v4",
        submitted: true,
        submissionState: "submitted",
        submittedAt: "2030-03-05T03:00:00.000Z",
        redoRequested: true,
      }),
      assignment("2"),
    ]);
    await refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: reader },
    );
    link = stores.curriculumStore
      .readCourses()
      .milestones.find((m) => m.sourceLink?.assignmentId === "1")!.sourceLink!;
    assert.equal(link.pendingChange?.kind, "resubmitted");

    // Withdrawal from a completed source observation.
    current = sourcePage([assignment("2")]);
    await refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: reader },
    );
    link = stores.curriculumStore
      .readCourses()
      .milestones.find((m) => m.sourceLink?.assignmentId === "1")!.sourceLink!;
    assert.equal(link.pendingChange?.kind, "withdrawn");

    // Sync interruption is distinct and clears when the source returns.
    const interrupted = await refreshAssignmentAssociations(
      { courseId: "course_a" },
      {
        sourceReader: async () => ({
          status: "unavailable",
          items: [],
          reason: "offline",
        }),
      },
    );
    assert.equal(interrupted.status, "partial");
    assert.ok(interrupted.errors.length > 0);
    link = stores.curriculumStore
      .readCourses()
      .milestones.find((m) => m.sourceLink?.assignmentId === "2")!.sourceLink!;
    assert.equal(link.pendingChange?.kind, "source_unavailable");
    assert.equal(link.state, "paused");

    const restored = await refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: async () => sourcePage([assignment("2")]) },
    );
    assert.equal(restored.status, "ready");
    link = stores.curriculumStore
      .readCourses()
      .milestones.find((m) => m.sourceLink?.assignmentId === "2")!.sourceLink!;
    assert.equal(link.state, "paused", "source recovery requires a learner decision");
    assert.equal(link.pendingChange?.kind, "source_unavailable");
    assert.equal(link.pendingChange?.sourceVersion, "v1");
    const recoveredDecision = await resolveAssignmentSourceChange({
      courseId: "course_a",
      assignmentId: "2",
      expectedSourceVersion: "v1",
      decision: "keep_plan",
    });
    assert.equal(recoveredDecision.link?.state, "active");
    assert.equal(recoveredDecision.link?.pendingChange, undefined);
    assert.ok(created.milestone.milestoneId.startsWith("m_"));
  });

  it("advances the accepted source version for content-only changes and keeps pending decisions version-bound", async () => {
    seedCourse();
    let current = sourcePage([assignment("1")]);
    await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: { mode: "existing", milestoneId: "m_manual" },
      },
      { sourceReader: async () => current, now: () => "2030-03-05T01:00:00.000Z" },
    );
    current = sourcePage([
      assignment("1", {
        title: "Renamed assignment",
        version: "v2",
        observedAt: "2030-03-05T02:00:00.000Z",
      }),
    ]);
    const refreshed = await refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: async () => current, now: () => "2030-03-05T02:30:00.000Z" },
    );
    assert.equal(refreshed.status, "ready");
    let link = stores.curriculumStore
      .readCourses()
      .milestones.find((m) => m.sourceLink?.assignmentId === "1")!.sourceLink!;
    assert.equal(link.state, "active");
    assert.equal(link.sourceVersion, "v2");
    assert.equal(link.pendingChange, undefined);

    // A deadline change pauses with the new version; deciding against the old
    // pending version is rejected and the new difference is still shown.
    current = sourcePage([
      assignment("1", {
        title: "Renamed assignment",
        version: "v3",
        dueAt: "2030-03-08T15:59:00.000Z",
        observedAt: "2030-03-05T03:00:00.000Z",
      }),
    ]);
    await refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: async () => current, now: () => "2030-03-05T03:10:00.000Z" },
    );
    link = stores.curriculumStore
      .readCourses()
      .milestones.find((m) => m.sourceLink?.assignmentId === "1")!.sourceLink!;
    assert.equal(link.pendingChange?.sourceVersion, "v3");
    await assert.rejects(
      () =>
        resolveAssignmentSourceChange({
          courseId: "course_a",
          assignmentId: "1",
          expectedSourceVersion: "v2",
          decision: "keep_plan",
        }),
      (error: unknown) =>
        error instanceof LearningAssociationError && error.code === "source_changed",
    );
    assert.equal(
      stores.curriculumStore
        .readCourses()
        .milestones.find((m) => m.sourceLink?.assignmentId === "1")!.sourceLink!
        .pendingChange?.officialDueAt,
      "2030-03-08T15:59:00.000Z",
    );
  });

  it("unlink keeps the milestone and its study history", async () => {
    seedCourse();
    await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: { mode: "existing", milestoneId: "m_manual" },
      },
      { sourceReader: async () => sourcePage([assignment("1")]) },
    );
    const result = await unlinkAssignmentAssociation("course_a", "1");
    assert.equal(result.removed, true);
    assert.equal(result.milestone.milestoneId, "m_manual");
    assert.equal(result.milestone.sourceLink, undefined);
    assert.equal(stores.curriculumStore.readCourses().milestones.length, 1);
  });
});

describe("R6 AI scope recommendation", () => {
  it("calls the model only when triggered, rejects cross-course scopes, and persists only after confirm", async () => {
    seedCourse();
    let modelCalls = 0;
    const fakeRunner = async () => {
      modelCalls += 1;
      return {
        newMessages: [],
        text: JSON.stringify({
          candidates: [
            {
              title: "Conditioning scope",
              kind: "assignment",
              chapterIds: ["ch_a1"],
              nodeIds: ["n_a1"],
              reason: "matches selected material",
            },
            {
              title: "Cross course suggestion",
              kind: "exam",
              chapterIds: ["ch_b1"],
              nodeIds: ["n_b1"],
              reason: "invalid cross-course scope",
            },
          ],
        }),
      };
    };
    await discoverAssignmentAssociations("course_a", 0, 50, {
      sourceReader: async () => sourcePage([assignment("1")]),
    });
    assert.equal(modelCalls, 0, "discovery never calls the model");

    const before = stores.curriculumStore.readCourses().milestones.length;
    const recommended = await recommendAssignmentScope(
      {
        courseId: "course_a",
        selectedMaterials: [{ id: "m1", title: "Notes", text: "Conditioning excerpt" }],
      },
      { runSubagentFn: fakeRunner as never },
    );
    assert.equal(modelCalls, 1);
    assert.equal(recommended.status, "ready");
    assert.equal(recommended.candidates.length, 1);
    assert.deepEqual(recommended.candidates[0]!.chapterIds, ["ch_a1"]);
    assert.deepEqual(recommended.rejected, [{ index: 1, reason: "cross_course_scope" }]);
    assert.equal(
      stores.curriculumStore.readCourses().milestones.length,
      before,
      "recommendation never persists before confirmation",
    );

    const confirmed = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: {
          mode: "new",
          title: recommended.candidates[0]!.title,
          kind: recommended.candidates[0]!.kind,
          dueDate: "2030-03-09T16:00:00.000Z",
          chapterIds: recommended.candidates[0]!.chapterIds,
          nodeIds: recommended.candidates[0]!.nodeIds,
        },
      },
      {
        sourceReader: async () =>
          sourcePage([assignment("1"), assignment("2")]),
      },
    );
    assert.equal(confirmed.idempotent, false);
    assert.equal(stores.curriculumStore.readCourses().milestones.length, before + 1);
    const repeated = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: {
          mode: "new",
          title: recommended.candidates[0]!.title,
          kind: recommended.candidates[0]!.kind,
          dueDate: "2030-03-09T16:00:00.000Z",
        },
      },
      { sourceReader: async () => sourcePage([assignment("1"), assignment("2")]) },
    );
    assert.equal(repeated.idempotent, true);
    assert.equal(stores.curriculumStore.readCourses().milestones.length, before + 1);
  });

  it("falls back to manual selection without a model or when the model returns invalid output", async () => {
    seedCourse();
    let calls = 0;
    const noModel = await recommendAssignmentScope(
      { courseId: "course_a" },
      {
        runSubagentFn: (async () => {
          calls += 1;
          return { newMessages: [], text: "{}" };
        }) as never,
      },
    );
    assert.equal(noModel.status, "manual_required");
    assert.equal(calls, 1);

    const failed = await recommendAssignmentScope(
      { courseId: "course_a" },
      {
        runSubagentFn: (async () => {
          throw new Error("model unavailable");
        }) as never,
      },
    );
    assert.equal(failed.status, "manual_required");
    assert.equal(failed.reason, "model_failed");

    const invalid = await recommendAssignmentScope(
      { courseId: "course_a" },
      {
        runSubagentFn: (async () => ({
          newMessages: [],
          text: "not json",
        })) as never,
      },
    );
    assert.equal(invalid.status, "manual_required");
    assert.equal(invalid.reason, "invalid_model_response");
    // Manual confirmation still works without any recommendation.
    const manual = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: {
          mode: "new",
          kind: "assignment",
          dueDate: "2030-03-09T16:00:00.000Z",
          chapterIds: ["ch_a1"],
          nodeIds: [],
        },
      },
      { sourceReader: async () => sourcePage([assignment("1")]) },
    );
    assert.equal(manual.milestone.kind, "assignment");
  });
});

describe("summary export associations", () => {
  it("exports minimal link and source version, and parses it back", async () => {
    seedCourse();
    await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: { mode: "existing", milestoneId: "m_manual" },
      },
      {
        sourceReader: async () => sourcePage([assignment("1")]),
        now: () => "2030-03-05T01:00:00.000Z",
      },
    );
    const nowMs = Date.parse("2030-03-05T02:00:00.000Z");
    setLearningSummaryClock(() => nowMs);
    await computeLearningSummary(nowMs);
    const { refreshLearningSummary } = await import("../src/server/learning-summary.ts");
    await refreshLearningSummary(nowMs);
    const raw = JSON.parse(fs.readFileSync(learningSummaryPath(), "utf-8"));
    assert.equal(raw.associations.length, 1);
    assert.equal(raw.associations[0].assignmentId, "1");
    assert.equal(raw.associations[0].canvasCourseId, "93085");
    assert.equal(raw.associations[0].goalDate, "2030-03-09T16:00:00.000Z");
    assert.equal(raw.associations[0].officialDueAt, "2030-03-10T15:59:00.000Z");
    const read = readLearningSummary(nowMs);
    assert.equal(read.status, "current");
    assert.deepEqual(read.summary?.associations, raw.associations);
  });
});


describe("association source pagination and refresh concurrency", () => {
  it("follows nextOffset pages for confirmation and refresh", async () => {
    seedCourse();
    const pageOne = Array.from({ length: 100 }, (_, index) =>
      assignment(`bulk-${index + 1}`),
    );
    const pageTwo = [assignment("101", { title: "Second page assignment", version: "v7" })];
    const pagedReader = async (_courseId: string, offset = 0, limit = 100) => {
      assert.equal(limit, 100);
      if (offset === 0) {
        return sourcePage(pageOne, { nextOffset: 100, total: 101 });
      }
      assert.equal(offset, 100);
      return sourcePage(pageTwo, { total: 101 });
    };
    const confirmed = await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "101",
        expectedSourceVersion: "v7",
        target: {
          mode: "new",
          title: "Second page scope",
          dueDate: "2030-03-12T16:00:00.000Z",
          chapterIds: ["ch_a2"],
          nodeIds: [],
        },
      },
      { sourceReader: pagedReader },
    );
    assert.equal(confirmed.idempotent, false);
    assert.equal(confirmed.link.assignmentId, "101");
    const refreshed = await refreshAssignmentAssociations(
      { courseId: "course_a" },
      {
        sourceReader: async (_courseId: string, offset = 0, limit = 100) => {
          assert.equal(limit, 100);
          if (offset === 0) {
            return sourcePage(pageOne, { nextOffset: 100, total: 101 });
          }
          return sourcePage(pageTwo, { total: 101 });
        },
      },
    );
    assert.equal(refreshed.status, "ready");
    const link = stores.curriculumStore
      .readCourses()
      .milestones.find((milestone) => milestone.sourceLink?.assignmentId === "101")
      ?.sourceLink;
    assert.equal(link?.state, "active");
    assert.equal(link?.sourceVersion, "v7");
  });

  it("does not resurrect an association unlinked while refresh is reading the source", async () => {
    seedCourse();
    await confirmAssignmentAssociation(
      {
        courseId: "course_a",
        assignmentId: "1",
        expectedSourceVersion: "v1",
        target: { mode: "existing", milestoneId: "m_manual" },
      },
      { sourceReader: async () => sourcePage([assignment("1")]) },
    );
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const slowReader = async () => {
      calls += 1;
      if (calls === 1) {
        markStarted();
        await gate;
      }
      return sourcePage([
        assignment("1", {
          version: "v2",
          dueAt: "2030-03-08T15:59:00.000Z",
          observedAt: "2030-03-05T02:00:00.000Z",
        }),
      ]);
    };
    const refreshing = refreshAssignmentAssociations(
      { courseId: "course_a" },
      { sourceReader: slowReader, now: () => "2030-03-05T02:30:00.000Z" },
    );
    await started;
    await unlinkAssignmentAssociation("course_a", "1");
    release();
    const result = await refreshing;
    assert.equal(result.status, "ready");
    const milestone = stores.curriculumStore
      .readCourses()
      .milestones.find((item) => item.milestoneId === "m_manual")!;
    assert.equal(milestone.sourceLink, undefined);
  });
});
