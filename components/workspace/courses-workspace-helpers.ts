import {
  formatLearningCountdown,
  learningDateIso,
} from "@/src/core";
import type {
  CourseScope,
  CurriculumOverviewData,
  MaterializationStatus,
  Milestone,
  NaturalChapter,
  RevisionEntry,
} from "@/src/core";

export interface CoursesWorkspaceProps {
  initialCurriculum?: CurriculumOverviewData | null;
  initialTab?: "courses" | "new";
  initialCourseId?: string | null;
  /** A deep link may name one chapter to open and locate. */
  initialChapterId?: string | null;
  initialDetailTab?: CourseDetailTab;
  initialConfigured?: boolean;
}

export type CourseDetailTab =
  "outline" | "assignments" | "materials" | "sessions" | "knowledge" | "research";
export type ChapterFilter = "all" | "overdue" | "covered";
export type CourseCreateSource = "blank" | "text" | "file";

export interface DraftMilestone {
  title: string;
  dueDate: string;
  kind: "exam" | "homework" | "project" | "checkpoint" | "quiz" | "assignment";
}

export interface ImportSummary {
  courseId?: string;
  courseTitle: string;
  chapterCount: number;
  milestoneCount: number;
  chapterTitles: string[];
}

export interface CourseRailItem {
  course: CourseScope;
  completed: number;
  total: number;
  currentChapter: NaturalChapter | null;
  nextExam: Milestone | null;
  selfPaced: boolean;
}

export interface ChapterEditDraft {
  title: string;
  groupTitle: string;
  keyPoints: string;
  targetDate: string;
}

export interface ChapterReferences {
  milestones: Milestone[];
  prerequisites: NaturalChapter[];
  isCurrent: boolean;
}

export interface RevisionPreview {
  mode: "append" | "replace";
  entries: RevisionEntry[];
  created: number;
  renamed: number;
  retainedChapterIds: string[];
  removed: NaturalChapter[];
}

export type BatchMaterializeStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed";

export interface BatchMaterializeOutcome {
  status: BatchMaterializeStatus;
  text: string;
}

export interface BatchMaterializeState {
  running: boolean;
  currentChapterId: string | null;
  total: number;
  completed: number;
  failureMessage: string | null;
  outcomes: Record<string, BatchMaterializeOutcome>;
}

/** A chapter can open the materialize editor for an initial extraction, an
 * empty legacy record, or new outline content that still needs mapping. */
export function canMaterializeChapter(
  chapter: Pick<NaturalChapter, "materializationStatus" | "nodeIds" | "outlineUnmappedKeyPoints">,
): boolean {
  return (
    chapter.materializationStatus !== "materialized" ||
    chapter.nodeIds.length === 0 ||
    Boolean(chapter.outlineUnmappedKeyPoints?.length)
  );
}

export function emptyBatchMaterializeState(): BatchMaterializeState {
  return {
    running: false,
    currentChapterId: null,
    total: 0,
    completed: 0,
    failureMessage: null,
    outcomes: {},
  };
}

export function chapterMaterializeSource(chapter: NaturalChapter): string {
  return (chapter.outlineUnmappedKeyPoints?.length ? chapter.outlineUnmappedKeyPoints : chapter.keyPoints ?? []).map((point) => `- ${point}`).join("\n").trim();
}

export class CurriculumActionFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "CurriculumActionFailure";
    this.status = status;
    this.code = code;
  }
}

export function chapterStatusBadge(
  status: MaterializationStatus,
  telemetryMode: boolean,
): { text: string; color?: string } {
  if (telemetryMode) {
    switch (status) {
      case "materialized":
        return { text: "L1 · Materialized", color: "var(--lh-success)" };
      case "queued":
        return { text: "L0 · Queued", color: "var(--lh-warning)" };
      case "skipped":
        return { text: "Skipped" };
      case "skeleton":
      default:
        return { text: "L0 · Skeleton", color: "var(--lh-warning)" };
    }
  }

  switch (status) {
    case "materialized":
      return { text: "Concepts ready" };
    case "skipped":
      return { text: "Skipped" };
    case "queued":
    case "skeleton":
    default:
      return { text: "Outline" };
  }
}

/** Dot tone for a chapter's materialization state. */
export function chapterTone(
  status: NaturalChapter["materializationStatus"],
): "success" | "info" | "neutral" {
  if (status === "materialized") return "success";
  if (status === "skeleton") return "neutral";
  return "info";
}

export function lifecycleColor(
  lifecycle: CourseScope["lifecycle"],
): string | undefined {
  switch (lifecycle) {
    case "active":
      return "var(--lh-success)";
    case "paused":
      return "var(--lh-warning)";
    case "planned":
      return "var(--lh-accent)";
    case "archived":
    default:
      return undefined;
  }
}

export function milestoneKindLabel(kind: string): string {
  switch (kind) {
    case "exam":
      return "Exam";
    case "homework":
    case "assignment":
      return "Homework";
    case "project":
      return "Project";
    case "quiz":
      return "Quiz";
    case "checkpoint":
      return "Checkpoint";
    default:
      return kind;
  }
}

export function humanizeId(id: string): string {
  const words = id.replace(/[_\-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

export function formatCountdown(
  dueDate: string,
  todayIso: string = learningDateIso(),
) {
  return formatLearningCountdown(dueDate, todayIso);
}

export function isPdfFile(file: File): boolean {
  return (
    file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf"
  );
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The selected course for a URL. An explicit `course` id wins even when it
 * does not exist, so the page can say "not found" instead of silently opening
 * a different course. Without an explicit id the first active course wins,
 * then the first course in the file.
 */
export function resolveInitialCourseId(
  curriculum: CurriculumOverviewData | null | undefined,
  preferredId?: string | null,
): string | null {
  const courses = curriculum?.courses ?? [];
  if (courses.length === 0) return null;
  if (preferredId) return preferredId;
  return (
    courses.find((c) => c.lifecycle === "active")?.courseId ??
    courses[0]!.courseId
  );
}

export function chaptersOf(
  chapters: NaturalChapter[],
  courseId: string,
): NaturalChapter[] {
  return chapters
    .filter((chapter) => chapter.courseId === courseId)
    .sort((a, b) => a.order - b.order);
}

/** Personal progress: chapters the learner marked done. */
export function personalProgress(
  chapters: NaturalChapter[],
  courseId: string,
): { completed: number; total: number } {
  const own = chapters.filter((chapter) => chapter.courseId === courseId);
  return {
    completed: own.filter((chapter) => Boolean(chapter.completedAt)).length,
    total: own.length,
  };
}

export function conceptsExtracted(
  chapters: NaturalChapter[],
  courseId: string,
): { extracted: number; total: number } {
  const own = chapters.filter((chapter) => chapter.courseId === courseId);
  return {
    extracted: own.filter(
      (chapter) => chapter.materializationStatus === "materialized",
    ).length,
    total: own.length,
  };
}

export function currentChapterOf(
  course: CourseScope | null | undefined,
  chapters: NaturalChapter[],
): NaturalChapter | null {
  if (!course?.currentChapterId) return null;
  const chapter = chapters.find(
    (ch) => ch.chapterId === course.currentChapterId,
  );
  if (!chapter || chapter.courseId !== course.courseId || chapter.completedAt)
    return null;
  return chapter;
}

export function firstIncompleteChapterOf(
  chapters: NaturalChapter[],
  courseId: string,
): NaturalChapter | null {
  return (
    chaptersOf(chapters, courseId).find((chapter) => !chapter.completedAt) ??
    null
  );
}

export function nextIncompleteAfter(
  chapters: NaturalChapter[],
  courseId: string,
  order: number,
): NaturalChapter | null {
  return (
    chaptersOf(chapters, courseId).find(
      (chapter) => chapter.order > order && !chapter.completedAt,
    ) ?? null
  );
}

/** The shared Continue rule; the hook supplies the selected course. */
export { findResumableSession } from "@/src/core";

export function chapterReferences(
  curriculum: CurriculumOverviewData | null | undefined,
  course: CourseScope | null | undefined,
  chapterId: string,
): ChapterReferences {
  const chapters = curriculum?.chapters ?? [];
  const milestones = (curriculum?.milestones ?? []).filter((milestone) =>
    milestone.chapterIds.includes(chapterId),
  );
  const prerequisites = chapters.filter((chapter) =>
    chapter.prerequisiteChapterIds?.includes(chapterId),
  );
  return {
    milestones,
    prerequisites,
    isCurrent: course?.currentChapterId === chapterId,
  };
}

export { outlineToMarkdown } from "@/src/core";

export { buildRevisionDraft } from "@/src/core";
export type { RevisionDraft, RevisionEntry } from "@/src/core";

export async function postCurriculumAction<T>(
  body: Record<string, unknown>,
): Promise<{ curriculum: CurriculumOverviewData; value: T }> {
  const res = await fetch("/api/curriculum", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
    curriculum?: CurriculumOverviewData;
    value?: T;
  };
  if (!res.ok) {
    throw new CurriculumActionFailure(
      data.error || `Request failed (${res.status})`,
      res.status,
      data.code || "request_failed",
    );
  }
  if (!data.curriculum) {
    throw new CurriculumActionFailure(
      "The server returned no curriculum",
      500,
      "no_curriculum",
    );
  }
  return { curriculum: data.curriculum, value: data.value as T };
}
