/**
 * Assignment-to-milestone association (B3.2/B3.3/R6).
 *
 * Personal System owns the official assignment facts; Dtudy owns the learner's
 * milestones. Linkage is always explicit: an exact bound Canvas course +
 * assignment id is stored on the milestone, never inferred from a title. A
 * newer source observation pauses only that target until the learner decides;
 * official due changes, submissions and withdrawals never silently edit the
 * personal milestone date or other goals.
 */

import { resolveSettings } from "../core/settings-resolution.ts";
import type {
  CourseScope,
  Milestone,
  MilestoneSourceChange,
  MilestoneSourceLink,
  NaturalChapter,
} from "../core/contracts/curriculum.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { emit } from "../core/events.ts";
import {
  readCourseAssignmentsSource,
  type SourceAssignment,
  type SourceAssignmentsPage,
} from "./personal-system.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export class LearningAssociationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "invalid_association") {
    super(message);
    this.name = "LearningAssociationError";
    this.status = status;
    this.code = code;
  }
}

type SourceReader = typeof readCourseAssignmentsSource;
type RunSubagentFn = typeof runSubagent;

export interface AssociationDeps {
  sourceReader?: SourceReader;
  engine?: PiEngine;
  runSubagentFn?: RunSubagentFn;
  now?: () => string;
}

export interface LearningSummaryAssociation {
  milestoneId: string;
  courseId: string;
  canvasCourseId: string;
  assignmentId: string;
  title: string;
  goalDate: string;
  sourceVersion: string;
  sourceObservedAt: string | null;
  officialDueAt: string | null;
  submissionState: string | null;
  state: "active" | "paused";
  pendingChange?: MilestoneSourceChange;
}

export interface MilestoneCandidateChoice {
  milestoneId: string;
  title: string;
  kind: Milestone["kind"];
  dueDate: string;
  chapterIds: string[];
  nodeIds: string[];
  linkedAssignmentId?: string;
}

export interface AssignmentCandidate {
  assignment: SourceAssignment;
  linkedMilestoneId?: string;
  linkState?: "active" | "paused";
  sourceLink?: MilestoneSourceLink;
}

export interface DiscoveryResult {
  status: "ready" | "incomplete" | "unbound" | "source_unavailable";
  courseId: string;
  canvasCourseId?: string;
  observedAt?: string | null;
  attemptedAt?: string | null;
  complete?: boolean;
  error?: string | null;
  reason?: string;
  nextOffset?: number | null;
  total?: number;
  candidates: AssignmentCandidate[];
  milestones: MilestoneCandidateChoice[];
}

export interface ConfirmAssociationTarget {
  mode: "existing" | "new";
  milestoneId?: string;
  title?: string;
  kind?: Milestone["kind"];
  dueDate?: string;
  chapterIds?: string[];
  nodeIds?: string[];
}

export interface ConfirmAssociationInput {
  courseId: string;
  assignmentId: string;
  expectedSourceVersion: string;
  target: ConfirmAssociationTarget;
}

export interface RecommendScopeInput {
  courseId: string;
  assignmentId?: string;
  selectedMaterials?: Array<{ id?: string; title?: string; text?: string }>;
}

export interface RecommendedScopeCandidate {
  title: string;
  kind: Milestone["kind"];
  chapterIds: string[];
  nodeIds: string[];
  reason?: string;
}

export interface RecommendScopeResult {
  status: "ready" | "manual_required";
  reason?: string;
  candidates: RecommendedScopeCandidate[];
  rejected: Array<{ index: number; reason: string }>;
}

const MILESTONE_KINDS: ReadonlySet<string> = new Set([
  "exam",
  "quiz",
  "project",
  "assignment",
  "checkpoint",
]);

const MAX_MATERIAL_CHARS = 20_000;
const MAX_MATERIAL_TEXT = 4_000;

const MAX_ASSIGNMENT_SOURCE_PAGES = 20;

async function readAllAssignmentPages(
  reader: SourceReader,
  canvasCourseId: string,
): Promise<SourceAssignmentsPage> {
  const items: SourceAssignment[] = [];
  let first: SourceAssignmentsPage | null = null;
  let offset = 0;
  for (let pageIndex = 0; pageIndex < MAX_ASSIGNMENT_SOURCE_PAGES; pageIndex += 1) {
    const page = await reader(canvasCourseId, offset, 100);
    if (page.status !== "ready") return page;
    first ??= page;
    items.push(...page.items);
    if (!page.complete) {
      return {
        ...first,
        ...page,
        items,
        complete: false,
        nextOffset: page.nextOffset ?? null,
      };
    }
    const next = page.nextOffset;
    if (next === null || next === undefined) {
      return {
        ...first,
        ...page,
        items,
        complete: true,
        nextOffset: null,
        total: page.total ?? items.length,
      };
    }
    if (
      typeof next !== "number" ||
      !Number.isFinite(next) ||
      next <= offset ||
      next >= MAX_ASSIGNMENT_SOURCE_PAGES * 100
    ) {
      return {
        ...first,
        ...page,
        items,
        complete: false,
        nextOffset: null,
        error: "Assignment source pagination is invalid or exceeds the local limit",
      };
    }
    offset = next;
  }
  return {
    ...(first ?? {
      status: "unavailable",
      items: [],
      reason: "Assignment source returned no pages",
    }),
    items,
    complete: false,
    nextOffset: null,
    error: "Assignment source pagination limit reached",
  };
}

function nowIsoOf(deps: AssociationDeps): string {
  return deps.now ? deps.now() : new Date().toISOString();
}

function findCourse(courseId: string): CourseScope | undefined {
  return stores.curriculumStore
    .readCourses()
    .courses.find((course) => course.courseId === courseId);
}

function normalizedSubmission(item: SourceAssignment): string {
  if (item.redoRequested) return "redo_requested";
  if (item.submissionState) return item.submissionState;
  if (item.submitted === true || item.submittedAt) return "submitted";
  return "unsubmitted";
}

function isSubmittedState(state: string | null): boolean {
  return (
    state === "submitted" ||
    state === "pending_review" ||
    state === "graded" ||
    state === "redo_requested"
  );
}

function validDueDate(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? value.trim() : null;
}

function linkExport(courseId: string, milestone: Milestone): LearningSummaryAssociation | null {
  const link = milestone.sourceLink;
  if (!link) return null;
  return {
    milestoneId: milestone.milestoneId,
    courseId,
    canvasCourseId: link.sourceCourseId,
    assignmentId: link.assignmentId,
    title: milestone.title,
    goalDate: milestone.dueDate,
    sourceVersion: link.sourceVersion,
    sourceObservedAt: link.sourceObservedAt,
    officialDueAt: link.officialDueAt,
    submissionState: link.submissionState,
    state: link.state,
    ...(link.pendingChange ? { pendingChange: link.pendingChange } : {}),
  };
}

export function exportAssignmentAssociations(): LearningSummaryAssociation[] {
  const snapshot = stores.curriculumStore.readCourses();
  const courseIds = new Set(snapshot.courses.map((course) => course.courseId));
  return snapshot.milestones
    .filter((milestone) => milestone.sourceLink && courseIds.has(milestone.courseId))
    .map((milestone) => linkExport(milestone.courseId, milestone))
    .filter((value): value is LearningSummaryAssociation => value !== null);
}

function buildLink(
  sourceCourseId: string,
  item: SourceAssignment,
  observedAt: string | null,
  nowIso: string,
): MilestoneSourceLink {
  return {
    authority: "personal-system",
    sourceCourseId,
    assignmentId: item.assignmentId,
    sourceVersion: item.version,
    sourceObservedAt: item.observedAt ?? observedAt,
    officialDueAt: item.dueAt,
    submissionState: normalizedSubmission(item),
    confirmedAt: nowIso,
    state: "active",
  };
}

function milestoneChoices(snapshot: ReturnType<typeof stores.curriculumStore.readCourses>, courseId: string): MilestoneCandidateChoice[] {
  return snapshot.milestones
    .filter((milestone) => milestone.courseId === courseId)
    .map((milestone) => ({
      milestoneId: milestone.milestoneId,
      title: milestone.title,
      kind: milestone.kind,
      dueDate: milestone.dueDate,
      chapterIds: [...milestone.chapterIds],
      nodeIds: [...(milestone.nodeIds ?? [])],
      ...(milestone.sourceLink
        ? { linkedAssignmentId: milestone.sourceLink.assignmentId }
        : {}),
    }));
}

export async function discoverAssignmentAssociations(
  courseId: string,
  offset = 0,
  limit = 50,
  deps: AssociationDeps = {},
): Promise<DiscoveryResult> {
  const snapshot = stores.curriculumStore.readCourses();
  const course = snapshot.courses.find((candidate) => candidate.courseId === courseId);
  if (!course) {
    throw new LearningAssociationError("Course not found", 404, "course_not_found");
  }
  const milestones = milestoneChoices(snapshot, courseId);
  if (!course.canvasCourseId) {
    return {
      status: "unbound",
      courseId,
      reason: "Bind a Personal System Canvas source before linking assignments",
      candidates: [],
      milestones,
    };
  }
  const reader = deps.sourceReader ?? readCourseAssignmentsSource;
  const source = await reader(course.canvasCourseId, offset, limit);
  if (source.status !== "ready") {
    return {
      status: "source_unavailable",
      courseId,
      canvasCourseId: course.canvasCourseId,
      reason: source.reason ?? "Personal System source is unavailable",
      candidates: [],
      milestones,
    };
  }
  const linksByAssignment = new Map<string, MilestoneSourceLink>();
  for (const milestone of snapshot.milestones) {
    const link = milestone.sourceLink;
    if (!link || link.sourceCourseId !== course.canvasCourseId) continue;
    linksByAssignment.set(link.assignmentId, link);
  }
  return {
    status: source.complete ? "ready" : "incomplete",
    courseId,
    canvasCourseId: course.canvasCourseId,
    observedAt: source.observedAt ?? null,
    attemptedAt: source.attemptedAt ?? null,
    complete: source.complete === true,
    error: source.error ?? null,
    nextOffset: source.nextOffset ?? null,
    total: source.total ?? source.items.length,
    candidates: source.items.map((assignment) => {
      const link = linksByAssignment.get(assignment.assignmentId);
      return {
        assignment,
        ...(link
          ? {
              linkedMilestoneId: findLinkedMilestoneId(snapshot.milestones, link),
              linkState: link.state,
              sourceLink: link,
            }
          : {}),
      };
    }),
    milestones,
  };
}

function findLinkedMilestoneId(
  milestones: ReadonlyArray<Milestone>,
  link: MilestoneSourceLink,
): string | undefined {
  return milestones.find(
    (milestone) =>
      milestone.sourceLink?.sourceCourseId === link.sourceCourseId &&
      milestone.sourceLink?.assignmentId === link.assignmentId,
  )?.milestoneId;
}

function validateMilestoneScope(
  snapshot: ReturnType<typeof stores.curriculumStore.readCourses>,
  courseId: string,
  chapterIds: ReadonlyArray<string>,
  nodeIds: ReadonlyArray<string>,
): void {
  for (const chapterId of chapterIds) {
    const chapter = snapshot.chapters.find((candidate) => candidate.chapterId === chapterId);
    if (!chapter || chapter.courseId !== courseId) {
      throw new LearningAssociationError(
        `Chapter is not in course ${courseId}: ${chapterId}`,
        400,
        "cross_course_scope",
      );
    }
  }
  const allowedNodes = new Set<string>();
  for (const chapter of snapshot.chapters) {
    if (chapter.courseId !== courseId) continue;
    for (const nodeId of chapter.nodeIds) allowedNodes.add(nodeId);
  }
  try {
    for (const node of stores.graphStore.readScopedNodes()) {
      if ((node.courseIds ?? []).includes(courseId)) allowedNodes.add(node.id);
    }
  } catch {
    // A missing graph ledger leaves chapter membership as the only scope.
  }
  for (const nodeId of nodeIds) {
    if (!allowedNodes.has(nodeId)) {
      throw new LearningAssociationError(
        `Node is not in course ${courseId}: ${nodeId}`,
        400,
        "cross_course_scope",
      );
    }
  }
}

export async function confirmAssignmentAssociation(
  input: ConfirmAssociationInput,
  deps: AssociationDeps = {},
): Promise<{ milestone: Milestone; link: MilestoneSourceLink; idempotent: boolean }> {
  const courseId = input.courseId?.trim();
  const assignmentId = input.assignmentId?.trim();
  if (!courseId || !assignmentId) {
    throw new LearningAssociationError(
      "courseId and assignmentId are required",
      400,
      "invalid_assignment",
    );
  }
  if (!input.target || (input.target.mode !== "existing" && input.target.mode !== "new")) {
    throw new LearningAssociationError("A target milestone is required", 400, "invalid_target");
  }
  const reader = deps.sourceReader ?? readCourseAssignmentsSource;
  const course = findCourse(courseId);
  if (!course) {
    throw new LearningAssociationError("Course not found", 404, "course_not_found");
  }
  if (!course.canvasCourseId) {
    throw new LearningAssociationError(
      "Course has no bound Personal System source",
      409,
      "course_unbound",
    );
  }
  const source = await readAllAssignmentPages(reader, course.canvasCourseId);
  if (source.status !== "ready") {
    throw new LearningAssociationError(
      source.reason ?? "Personal System source is unavailable",
      503,
      "source_unavailable",
    );
  }
  if (!source.complete) {
    throw new LearningAssociationError(
      "Assignment source observation is incomplete; refresh it first",
      409,
      "source_incomplete",
    );
  }
  const assignment = source.items.find((item) => item.assignmentId === assignmentId);
  if (!assignment) {
    throw new LearningAssociationError("Assignment not found in source", 404, "assignment_not_found");
  }
  if (assignment.version !== input.expectedSourceVersion) {
    throw new LearningAssociationError(
      "Assignment source changed; reload before confirming",
      409,
      "source_changed",
    );
  }
  const sourceCourseId = course.canvasCourseId;
  const nowIso = nowIsoOf(deps);
  return withLedgerWriteLock(() => {
    const snapshot = stores.curriculumStore.readCourses();
    const liveCourse = snapshot.courses.find((candidate) => candidate.courseId === courseId);
    if (!liveCourse || liveCourse.canvasCourseId !== sourceCourseId) {
      throw new LearningAssociationError(
        "Course binding changed; reload before confirming",
        409,
        "course_changed",
      );
    }
    const duplicate = snapshot.milestones.find(
      (milestone) =>
        milestone.sourceLink?.sourceCourseId === sourceCourseId &&
        milestone.sourceLink?.assignmentId === assignmentId,
    );
    const target = input.target;
    if (duplicate) {
      if (
        target.mode === "existing" &&
        target.milestoneId !== duplicate.milestoneId
      ) {
        throw new LearningAssociationError(
          "This assignment is already linked to another milestone",
          409,
          "duplicate_assignment",
        );
      }
      return {
        milestone: duplicate,
        link: duplicate.sourceLink!,
        idempotent: true,
      };
    }
    let nextMilestones = [...snapshot.milestones];
    let milestone: Milestone;
    if (target.mode === "existing") {
      const milestoneId = target.milestoneId?.trim();
      if (!milestoneId) {
        throw new LearningAssociationError("milestoneId is required", 400, "invalid_target");
      }
      const index = nextMilestones.findIndex((candidate) => candidate.milestoneId === milestoneId);
      if (index === -1) {
        throw new LearningAssociationError("Milestone not found", 404, "milestone_not_found");
      }
      const existing = nextMilestones[index]!;
      if (existing.courseId !== courseId) {
        throw new LearningAssociationError(
          "Milestone belongs to another course",
          400,
          "cross_course_scope",
        );
      }
      if (existing.sourceLink) {
        throw new LearningAssociationError(
          "Milestone already has a source association",
          409,
          "milestone_already_linked",
        );
      }
      milestone = {
        ...existing,
        sourceLink: buildLink(
          sourceCourseId,
          assignment,
          source.observedAt ?? null,
          nowIso,
        ),
      };
      nextMilestones[index] = milestone;
    } else {
      const title =
        typeof target.title === "string" && target.title.trim()
          ? target.title.trim()
          : assignment.title;
      const kind =
        target.kind && MILESTONE_KINDS.has(target.kind) ? target.kind : "assignment";
      const dueDate = validDueDate(target.dueDate);
      if (!dueDate) {
        throw new LearningAssociationError(
          "Choose a valid target date for the new milestone",
          400,
          "invalid_due_date",
        );
      }
      const chapterIds = Array.isArray(target.chapterIds)
        ? [...new Set(target.chapterIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
        : [];
      const nodeIds = Array.isArray(target.nodeIds)
        ? [...new Set(target.nodeIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
        : [];
      validateMilestoneScope(snapshot, courseId, chapterIds, nodeIds);
      milestone = {
        milestoneId: `m_${crypto.randomUUID()}`,
        courseId,
        title: title.slice(0, 200),
        kind: kind as Milestone["kind"],
        dueDate,
        chapterIds,
        nodeIds,
        sourceLink: buildLink(
          sourceCourseId,
          assignment,
          source.observedAt ?? null,
          nowIso,
        ),
      };
      nextMilestones = [...nextMilestones, milestone];
    }
    stores.curriculumStore.writeCourses({
      courses: snapshot.courses,
      chapters: snapshot.chapters,
      milestones: nextMilestones,
      deferredNodeIdsByCourse: snapshot.deferredNodeIdsByCourse,
    });
    emit("curriculum-changed", { courseId });
    return { milestone, link: milestone.sourceLink!, idempotent: false };
  });
}

export async function unlinkAssignmentAssociation(
  courseId: string,
  assignmentId: string,
): Promise<{ milestone: Milestone; removed: boolean }> {
  return withLedgerWriteLock(() => {
    const snapshot = stores.curriculumStore.readCourses();
    const index = snapshot.milestones.findIndex(
      (milestone) =>
        milestone.courseId === courseId &&
        milestone.sourceLink?.assignmentId === assignmentId,
    );
    if (index === -1) {
      throw new LearningAssociationError("Linked milestone not found", 404, "association_not_found");
    }
    const existing = snapshot.milestones[index]!;
    const { sourceLink: _removed, ...rest } = existing;
    const milestone: Milestone = rest;
    const milestones = [...snapshot.milestones];
    milestones[index] = milestone;
    stores.curriculumStore.writeCourses({
      courses: snapshot.courses,
      chapters: snapshot.chapters,
      milestones,
      deferredNodeIdsByCourse: snapshot.deferredNodeIdsByCourse,
    });
    emit("curriculum-changed", { courseId });
    return { milestone, removed: true };
  });
}

export async function refreshAssignmentAssociations(
  options: { courseId?: string } = {},
  deps: AssociationDeps = {},
): Promise<{ status: "ready" | "partial"; links: LearningSummaryAssociation[]; errors: string[] }> {
  const reader = deps.sourceReader ?? readCourseAssignmentsSource;
  const snapshot = stores.curriculumStore.readCourses();
  const nowIso = nowIsoOf(deps);
  const errors: string[] = [];
  const updates = new Map<string, MilestoneSourceLink | undefined>();
  const baselineLinks = new Map<string, string>();
  const courses = options.courseId
    ? snapshot.courses.filter((course) => course.courseId === options.courseId)
    : snapshot.courses;
  for (const course of courses) {
    const links = snapshot.milestones.filter(
      (milestone) =>
        milestone.courseId === course.courseId && milestone.sourceLink,
    );
    if (links.length === 0) continue;
    for (const milestone of links) {
      baselineLinks.set(milestone.milestoneId, JSON.stringify(milestone.sourceLink ?? null));
    }
    if (!course.canvasCourseId) {
      errors.push(`${course.courseId}: no bound Canvas source`);
      for (const milestone of links) {
        const next = pausedLink(milestone.sourceLink!, {
          kind: "source_unavailable",
          sourceVersion: null,
          officialDueAt: null,
          submissionState: null,
          observedAt: null,
          detectedAt: nowIso,
        });
        if (next !== milestone.sourceLink) updates.set(milestone.milestoneId, next);
      }
      continue;
    }
    const source = await readAllAssignmentPages(reader, course.canvasCourseId);
    if (source.status !== "ready") {
      errors.push(`${course.courseId}: ${source.reason ?? "source unavailable"}`);
      for (const milestone of links) {
        const next = pausedLink(milestone.sourceLink!, {
          kind: "source_unavailable",
          sourceVersion: null,
          officialDueAt: null,
          submissionState: null,
          observedAt: null,
          detectedAt: nowIso,
        });
        if (next !== milestone.sourceLink) updates.set(milestone.milestoneId, next);
      }
      continue;
    }
    for (const milestone of links) {
      const link = milestone.sourceLink!;
      const observed = source.observedAt ?? null;
      if (!source.complete) {
        const next = pausedLink(link, {
          kind: "source_incomplete",
          sourceVersion: null,
          officialDueAt: null,
          submissionState: null,
          observedAt: observed,
          detectedAt: nowIso,
        });
        if (next !== link) updates.set(milestone.milestoneId, next);
        continue;
      }
      const item = source.items.find((candidate) => candidate.assignmentId === link.assignmentId);
      if (!item) {
        const next = pausedLink(link, {
          kind: "withdrawn",
          sourceVersion: null,
          officialDueAt: null,
          submissionState: null,
          observedAt: observed,
          detectedAt: nowIso,
        });
        if (next !== link) updates.set(milestone.milestoneId, next);
        continue;
      }
      const submission = normalizedSubmission(item);
      const itemObserved = item.observedAt ?? observed;
      const kind = changeKind(link, item, submission);
      let next: MilestoneSourceLink;
      if (kind) {
        next = pausedLink(link, {
          kind,
          sourceVersion: item.version,
          officialDueAt: item.dueAt,
          submissionState: submission,
          observedAt: itemObserved,
          detectedAt: nowIso,
        });
      } else if (link.pendingChange) {
        // Source recovery never auto-confirms a pending change: keep it paused
        // and bind it to the latest authoritative values so stale decisions
        // fail and a fresh decision is required.
        next = {
          ...link,
          state: "paused",
          pendingChange: {
            ...link.pendingChange,
            sourceVersion: item.version,
            officialDueAt: item.dueAt,
            submissionState: submission,
            observedAt: itemObserved,
          },
        };
      } else if (
        item.version !== link.sourceVersion ||
        itemObserved !== link.sourceObservedAt ||
        item.dueAt !== link.officialDueAt ||
        submission !== link.submissionState
      ) {
        // Content-only source revisions update the accepted version baseline
        // without pausing because due/submission/coverage did not change.
        next = {
          ...link,
          sourceVersion: item.version,
          sourceObservedAt: itemObserved,
          officialDueAt: item.dueAt,
          submissionState: submission,
          state: "active",
        };
        delete next.pendingChange;
      } else {
        next = link;
      }
      if (JSON.stringify(next) !== JSON.stringify(link)) {
        updates.set(milestone.milestoneId, next);
      }
    }
  }
  if (updates.size > 0) {
    const applied = await withLedgerWriteLock(() => {
      const live = stores.curriculumStore.readCourses();
      let changed = false;
      const milestones = live.milestones.map((milestone) => {
        if (!updates.has(milestone.milestoneId)) return milestone;
        if (
          baselineLinks.get(milestone.milestoneId) !==
          JSON.stringify(milestone.sourceLink ?? null)
        ) {
          // A concurrent unlink/resolve/confirm changed the live association;
          // never overwrite that later user or confirmation decision.
          return milestone;
        }
        const next = updates.get(milestone.milestoneId);
        changed = true;
        if (!next) {
          const { sourceLink: _removed, ...rest } = milestone;
          return rest;
        }
        return { ...milestone, sourceLink: next };
      });
      if (changed) {
        stores.curriculumStore.writeCourses({
          courses: live.courses,
          chapters: live.chapters,
          milestones,
          deferredNodeIdsByCourse: live.deferredNodeIdsByCourse,
        });
      }
      return changed;
    });
    if (applied) emit("curriculum-changed", {});
  }
  return {
    status: errors.length > 0 ? "partial" : "ready",
    links: exportAssignmentAssociations(),
    errors,
  };
}

function samePending(
  existing: MilestoneSourceChange | undefined,
  change: MilestoneSourceChange,
): boolean {
  return Boolean(
    existing &&
      existing.kind === change.kind &&
      existing.sourceVersion === change.sourceVersion &&
      existing.officialDueAt === change.officialDueAt &&
      existing.submissionState === change.submissionState &&
      existing.observedAt === change.observedAt,
  );
}

function pausedLink(
  link: MilestoneSourceLink,
  change: MilestoneSourceChange,
): MilestoneSourceLink {
  if (link.pendingChange && samePending(link.pendingChange, change) && link.state === "paused") {
    return link;
  }
  return {
    ...link,
    state: "paused",
    pendingChange: {
      ...change,
      detectedAt:
        link.pendingChange && samePending(link.pendingChange, change)
          ? link.pendingChange.detectedAt
          : change.detectedAt,
    },
  };
}

function changeKind(
  link: MilestoneSourceLink,
  item: SourceAssignment,
  submission: string,
): MilestoneSourceChange["kind"] | null {
  if (link.officialDueAt !== item.dueAt) return "due_changed";
  const baseline = link.submissionState ?? "unsubmitted";
  if (baseline === submission) return null;
  if (baseline === "redo_requested" || submission === "redo_requested") {
    return "resubmitted";
  }
  if (isSubmittedState(baseline) && isSubmittedState(submission)) {
    return submission !== baseline && (submission === "redo_requested")
      ? "resubmitted"
      : null;
  }
  if (!isSubmittedState(baseline) && isSubmittedState(submission)) {
    return "submitted";
  }
  if (isSubmittedState(baseline) && !isSubmittedState(submission)) {
    return "resubmitted";
  }
  return null;
}

export async function resolveAssignmentSourceChange(input: {
  courseId: string;
  assignmentId: string;
  expectedSourceVersion?: string | null;
  decision: "keep_plan" | "align_plan" | "unlink";
}): Promise<{ milestone: Milestone; link?: MilestoneSourceLink }> {
  if (!["keep_plan", "align_plan", "unlink"].includes(input.decision)) {
    throw new LearningAssociationError("Unknown decision", 400, "invalid_decision");
  }
  return withLedgerWriteLock(() => {
    const snapshot = stores.curriculumStore.readCourses();
    const index = snapshot.milestones.findIndex(
      (milestone) =>
        milestone.courseId === input.courseId &&
        milestone.sourceLink?.assignmentId === input.assignmentId,
    );
    if (index === -1) {
      throw new LearningAssociationError("Linked milestone not found", 404, "association_not_found");
    }
    const existing = snapshot.milestones[index]!;
    const link = existing.sourceLink!;
    if (!link.pendingChange) {
      throw new LearningAssociationError(
        "No pending source change to resolve",
        409,
        "no_pending_change",
      );
    }
    const expected = input.expectedSourceVersion ?? "";
    const actual = link.pendingChange.sourceVersion ?? "";
    if (expected !== actual) {
      throw new LearningAssociationError(
        "Source change changed; refresh before confirming",
        409,
        "source_changed",
      );
    }
    let milestone: Milestone;
    let nextLink: MilestoneSourceLink | undefined;
    if (input.decision === "unlink") {
      const { sourceLink: _removed, ...rest } = existing;
      milestone = rest;
    } else {
      if (input.decision === "align_plan" && !link.pendingChange.officialDueAt) {
        throw new LearningAssociationError(
          "The source has no official date to align to",
          409,
          "no_official_date",
        );
      }
      nextLink = {
        ...link,
        sourceVersion: link.pendingChange.sourceVersion ?? link.sourceVersion,
        sourceObservedAt: link.pendingChange.observedAt ?? link.sourceObservedAt,
        officialDueAt: link.pendingChange.officialDueAt,
        submissionState: link.pendingChange.submissionState,
        state: "active",
      };
      delete nextLink.pendingChange;
      milestone = {
        ...existing,
        ...(input.decision === "align_plan" && link.pendingChange.officialDueAt
          ? { dueDate: link.pendingChange.officialDueAt }
          : {}),
        sourceLink: nextLink,
      };
    }
    const milestones = [...snapshot.milestones];
    milestones[index] = milestone;
    stores.curriculumStore.writeCourses({
      courses: snapshot.courses,
      chapters: snapshot.chapters,
      milestones,
      deferredNodeIdsByCourse: snapshot.deferredNodeIdsByCourse,
    });
    emit("curriculum-changed", { courseId: input.courseId });
    return { milestone, ...(nextLink ? { link: nextLink } : {}) };
  });
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match && match[1] !== undefined ? match[1].trim() : trimmed;
}

/** R6: user-triggered AI scope recommendation, with manual fallback. */
export async function recommendAssignmentScope(
  input: RecommendScopeInput,
  deps: AssociationDeps = {},
): Promise<RecommendScopeResult> {
  const courseId = input.courseId?.trim();
  if (!courseId) {
    throw new LearningAssociationError("courseId is required", 400, "invalid_course");
  }
  const snapshot = stores.curriculumStore.readCourses();
  const course = snapshot.courses.find((candidate) => candidate.courseId === courseId);
  if (!course) {
    throw new LearningAssociationError("Course not found", 404, "course_not_found");
  }
  const chapters = snapshot.chapters.filter((chapter) => chapter.courseId === courseId);
  const rawMaterials = Array.isArray(input.selectedMaterials)
    ? input.selectedMaterials
    : [];
  if (rawMaterials.length > 10) {
    throw new LearningAssociationError(
      "Select at most 10 materials for analysis",
      400,
      "invalid_materials",
    );
  }
  let totalChars = 0;
  const materials = rawMaterials.map((material, index) => {
    if (typeof material !== "object" || material === null) {
      throw new LearningAssociationError("Invalid material", 400, "invalid_materials");
    }
    const text = typeof material.text === "string" ? material.text : "";
    if (text.length > MAX_MATERIAL_TEXT) {
      throw new LearningAssociationError(
        `Material ${index + 1} is too long for scope recommendation`,
        400,
        "invalid_materials",
      );
    }
    totalChars += text.length;
    if (totalChars > MAX_MATERIAL_CHARS) {
      throw new LearningAssociationError(
        "Selected materials exceed the scope recommendation limit",
        400,
        "invalid_materials",
      );
    }
    return {
      ...(typeof material.id === "string" ? { id: material.id.slice(0, 80) } : {}),
      ...(typeof material.title === "string" ? { title: material.title.slice(0, 160) } : {}),
      text,
    };
  });

  let engine = deps.engine;
  if (!engine && !deps.runSubagentFn) {
    const strong = resolveSettings(stores.settingsStore.readSettings()).models.strong;
    if (!strong) {
      return {
        status: "manual_required",
        reason: "model_unavailable",
        candidates: [],
        rejected: [],
      };
    }
    engine = piEngineForSpec(strong, true);
  }
  const chapterPayload = chapters.map((chapter) => ({
    chapterId: chapter.chapterId,
    title: chapter.title,
    order: chapter.order,
    keyPoints: chapter.keyPoints ?? [],
    nodeIds: chapter.nodeIds,
  }));
  const prompt = [
    "Recommend a study scope for one course assignment using only the selected materials and existing chapters below.",
    "Return JSON only: {\"candidates\":[{\"title\":string,\"kind\":\"assignment\"|\"exam\"|\"quiz\"|\"project\"|\"checkpoint\",\"chapterIds\":string[],\"nodeIds\":string[],\"reason\":string}]}",
    "Every chapterId and nodeId must belong to this course. Do not invent ids or reference other courses. If unsure, return fewer or empty candidates.",
    "",
    `Course: ${course.title ?? course.courseId} (${course.courseId})`,
    "Existing chapters:",
    JSON.stringify(chapterPayload, null, 2),
    "Selected materials:",
    JSON.stringify(materials, null, 2),
  ].join("\n");
  let rawText: string;
  try {
    const result = deps.runSubagentFn
      ? await deps.runSubagentFn([], {
          ...(engine ? { engine } : {}),
          systemPrompt:
            "You recommend a bounded study scope from approved course chapters and selected materials. Respond with raw JSON only.",
          prompt,
          maxTurns: 1,
        })
      : await runSubagent([], {
          engine: engine!,
          systemPrompt:
            "You recommend a bounded study scope from approved course chapters and selected materials. Respond with raw JSON only.",
          prompt,
          maxTurns: 1,
        });
    rawText = result?.text ?? "";
  } catch {
    return {
      status: "manual_required",
      reason: "model_failed",
      candidates: [],
      rejected: [],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonCodeFences(rawText));
  } catch {
    return {
      status: "manual_required",
      reason: "invalid_model_response",
      candidates: [],
      rejected: [],
    };
  }
  const rawCandidates =
    typeof parsed === "object" &&
    parsed !== null &&
    Array.isArray((parsed as { candidates?: unknown }).candidates)
      ? ((parsed as { candidates: unknown[] }).candidates).slice(0, 5)
      : null;
  if (!rawCandidates) {
    return {
      status: "manual_required",
      reason: "invalid_model_response",
      candidates: [],
      rejected: [],
    };
  }
  const allowedNodes = new Set<string>();
  for (const chapter of chapters) {
    for (const nodeId of chapter.nodeIds) allowedNodes.add(nodeId);
  }
  try {
    for (const node of stores.graphStore.readScopedNodes()) {
      if ((node.courseIds ?? []).includes(courseId)) allowedNodes.add(node.id);
    }
  } catch {
    // Chapter membership remains the fallback scope.
  }
  const chapterIds = new Set(chapters.map((chapter) => chapter.chapterId));
  const candidates: RecommendedScopeCandidate[] = [];
  const rejected: Array<{ index: number; reason: string }> = [];
  rawCandidates.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      rejected.push({ index, reason: "invalid_candidate" });
      return;
    }
    const record = raw as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const kind = typeof record.kind === "string" ? record.kind : "";
    const candidateChapters = Array.isArray(record.chapterIds)
      ? record.chapterIds.filter((value): value is string => typeof value === "string")
      : null;
    const candidateNodes = Array.isArray(record.nodeIds)
      ? record.nodeIds.filter((value): value is string => typeof value === "string")
      : [];
    if (!title || title.length > 200 || !MILESTONE_KINDS.has(kind)) {
      rejected.push({ index, reason: "invalid_candidate" });
      return;
    }
    if (!candidateChapters || candidateChapters.length === 0) {
      rejected.push({ index, reason: "missing_scope" });
      return;
    }
    if (candidateChapters.some((id) => !chapterIds.has(id))) {
      rejected.push({ index, reason: "cross_course_scope" });
      return;
    }
    if (candidateNodes.some((id) => !allowedNodes.has(id))) {
      rejected.push({ index, reason: "cross_course_scope" });
      return;
    }
    candidates.push({
      title,
      kind: kind as Milestone["kind"],
      chapterIds: [...new Set(candidateChapters)],
      nodeIds: [...new Set(candidateNodes)],
      ...(typeof record.reason === "string" && record.reason.trim()
        ? { reason: record.reason.trim().slice(0, 500) }
        : {}),
    });
  });
  if (candidates.length === 0) {
    return {
      status: "manual_required",
      reason: rejected.length > 0 ? "no_valid_candidates" : "empty_candidates",
      candidates: [],
      rejected,
    };
  }
  return { status: "ready", candidates, rejected };
}
