"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { CurriculumOverviewData } from "@/src/core";
import { ScheduleNegotiateDrawer } from "@/components/harness/schedule-negotiate-drawer";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
import {
  creationModelIdentity,
  creationModelUnavailable,
  openModelPicker,
  useModelSetup,
} from "@/components/setup-cta";
import { SessionStarter } from "@/components/start-session";
import { useSidebar } from "@/components/sidebar-context";
import {
  findResumableSession as findResumableSessionShared,
  formatLearningCountdown,
  groupChapters,
  learningDateIso,
  normalizeCalendarDate,
  outlineToMarkdown,
  parseSyllabusOutline,
} from "@/src/core";
import type {
  ChapterProgress,
  ChatListItem,
  CourseScope,
  MaterializationStatus,
  Milestone,
  MilestoneForecast,
  NaturalChapter,
} from "@/src/core";

export interface CoursesWorkspaceProps {
  initialCurriculum?: CurriculumOverviewData | null;
  initialTab?: "courses" | "new";
  initialCourseId?: string | null;
  /** A deep link may name one chapter to open and locate. */
  initialChapterId?: string | null;
  initialConfigured?: boolean;
}

export type CourseDetailTab =
  "outline" | "assignments" | "materials" | "sessions" | "knowledge";
export type ChapterFilter = "all" | "overdue" | "covered";
export type CourseCreateSource = "blank" | "text" | "file";

interface DraftMilestone {
  title: string;
  dueDate: string;
  kind: "exam" | "homework" | "project" | "checkpoint" | "quiz" | "assignment";
}

interface ImportSummary {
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

export interface RevisionEntry {
  title: string;
  groupTitle?: string;
  keyPoints: string[];
  /** Existing chapter this entry keeps, when the learner chose one. */
  retainChapterId?: string;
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

/** A chapter can open the materialize editor when it has no concepts yet or
 * still carries the legacy "materialized but empty" state. */
export function canMaterializeChapter(
  chapter: Pick<NaturalChapter, "materializationStatus" | "nodeIds">,
): boolean {
  return (
    chapter.materializationStatus !== "materialized" ||
    chapter.nodeIds.length === 0
  );
}

function emptyBatchMaterializeState(): BatchMaterializeState {
  return {
    running: false,
    currentChapterId: null,
    total: 0,
    completed: 0,
    failureMessage: null,
    outcomes: {},
  };
}

function chapterMaterializeSource(chapter: NaturalChapter): string {
  return (chapter.keyPoints ?? []).map((point) => `- ${point}`).join("\n").trim();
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

function chaptersOf(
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

export interface RevisionDraft {
  entries: RevisionEntry[];
  removed: NaturalChapter[];
  created: number;
  renamed: number;
  retainedChapterIds: string[];
}

/**
 * Builds the revision preview. A chapter is auto-retained only when exactly one
 * existing chapter and exactly one new entry share the same trimmed title;
 * every other pairing is an explicit learner choice.
 */
export function buildRevisionDraft(
  existing: NaturalChapter[],
  entries: RevisionEntry[],
  mode: "append" | "replace",
): RevisionDraft {
  if (mode === "append") {
    return {
      entries,
      removed: [],
      created: entries.length,
      renamed: 0,
      retainedChapterIds: [],
    };
  }
  const own = [...existing].sort((a, b) => a.order - b.order);
  const explicit = new Set(
    entries.flatMap((entry) =>
      entry.retainChapterId ? [entry.retainChapterId] : [],
    ),
  );

  const titleCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.retainChapterId) continue;
    titleCounts.set(entry.title, (titleCounts.get(entry.title) ?? 0) + 1);
  }
  const byTitle = new Map<string, NaturalChapter | "ambiguous">();
  for (const chapter of own) {
    if (explicit.has(chapter.chapterId)) continue;
    const key = chapter.title.trim();
    byTitle.set(key, byTitle.has(key) ? "ambiguous" : chapter);
  }

  const used = new Set(explicit);
  const resolved = entries.map((entry) => {
    if (entry.retainChapterId) return entry;
    if (titleCounts.get(entry.title) !== 1) return entry;
    const candidate = byTitle.get(entry.title.trim());
    if (
      !candidate ||
      candidate === "ambiguous" ||
      used.has(candidate.chapterId)
    )
      return entry;
    used.add(candidate.chapterId);
    return { ...entry, retainChapterId: candidate.chapterId };
  });

  const renamed = resolved.filter((entry) => {
    if (!entry.retainChapterId) return false;
    const original = own.find(
      (chapter) => chapter.chapterId === entry.retainChapterId,
    );
    return original ? original.title !== entry.title : false;
  }).length;
  const removed = own.filter((chapter) => !used.has(chapter.chapterId));
  return {
    entries: resolved,
    removed,
    created: resolved.filter((entry) => !entry.retainChapterId).length,
    renamed,
    retainedChapterIds: [...used],
  };
}

async function postCurriculumAction<T>(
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

/** The workspace model: every piece of data, state and handler the Courses
 *  surfaces render. Panels receive this object. */
export function useCoursesWorkspace({
  initialCurriculum = null,
  initialTab = "courses",
  initialCourseId = null,
  initialChapterId = null,
  initialConfigured = true,
}: CoursesWorkspaceProps) {
  const router = useRouter();
  const notifyHub = useNotifyHub();
  const { appearance } = useAppearance();
  const telemetryMode = appearance.telemetryMode;
  const { open: sidebarOpen } = useSidebar();
  const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured);

  const [curriculum, setCurriculum] = useState<CurriculumOverviewData | null>(
    initialCurriculum,
  );
  const [forecasts, setForecasts] = useState<MilestoneForecast[]>([]);
  const [chapterProgress, setChapterProgress] = useState<
    Record<string, ChapterProgress>
  >({});
  const [chats, setChats] = useState<ChatListItem[]>([]);
  const [activeTab, setActiveTabState] = useState<"courses" | "new">(
    initialTab,
  );
  const [explicitCourseId, setExplicitCourseId] = useState<string | null>(
    initialCourseId,
  );
  // A deep link may name one chapter to open and locate; it never starts a
  // session by itself.
  const [explicitChapterId, setExplicitChapterId] = useState<string | null>(
    initialChapterId,
  );
  const [detailTab, setDetailTab] = useState<CourseDetailTab>("outline");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [loading, setLoading] = useState(initialCurriculum === null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNoticeState] = useState<string | null>(null);
  const [noticeAction, setNoticeAction] = useState<{
    label: string;
    run: () => void;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const refreshSeqRef = useRef(0);
  const pendingRefreshRef = useRef<{ preserveError: boolean } | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLocatedKeyRef = useRef<string | null>(null);

  const setNotice = useCallback((text: string | null) => {
    setNoticeState(text);
    setNoticeAction(null);
  }, []);

  const showNoticeAction = useCallback(
    (text: string, label: string, run: () => void) => {
      setNoticeState(text);
      setNoticeAction({ label, run });
    },
    [],
  );

  // Study / materialize
  const starterRef = useRef(new SessionStarter());
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const materializeFormRef = useRef<HTMLDivElement | null>(null);
  const materializeFeedbackRef = useRef<HTMLParagraphElement | null>(null);
  const [startingChapterId, setStartingChapterId] = useState<string | null>(
    null,
  );
  const [setupOpen, setSetupOpen] = useState(false);
  const [negotiateOpen, setNegotiateOpen] = useState(false);
  const [expandedChapterId, setExpandedChapterId] = useState<string | null>(
    null,
  );
  const [collapsedChapterGroups, setCollapsedChapterGroups] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [showCompleted, setShowCompleted] = useState(false);
  const [chapterFilter, setChapterFilter] = useState<ChapterFilter>("all");
  const [pendingScrollChapterId, setPendingScrollChapterId] = useState<
    string | null
  >(null);
  const [locatedChapterId, setLocatedChapterId] = useState<string | null>(null);
  const [sourceText, setSourceText] = useState("");
  const [deterministic, setDeterministic] = useState(true);
  const [materializing, setMaterializing] = useState(false);
  const [materializeFeedback, setMaterializeFeedback] = useState<{
    chapterId: string;
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const [selectedMaterializeIds, setSelectedMaterializeIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [materializeAnchorId, setMaterializeAnchorId] = useState<string | null>(
    null,
  );
  const [batchMaterialize, setBatchMaterialize] =
    useState<BatchMaterializeState>(emptyBatchMaterializeState);

  // Outline editing
  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ChapterEditDraft>({
    title: "",
    groupTitle: "",
    keyPoints: "",
    targetDate: "",
  });
  const [addingChapter, setAddingChapter] = useState(false);
  const [newChapterTitle, setNewChapterTitle] = useState("");
  const [newChapterGroup, setNewChapterGroup] = useState("");
  const [pendingDelete, setPendingDelete] = useState<NaturalChapter | null>(
    null,
  );

  // Create form
  const [createSource, setCreateSource] = useState<CourseCreateSource>("blank");
  const [courseTitle, setCourseTitle] = useState("");
  const [courseCode, setCourseCode] = useState("");
  const [courseGoal, setCourseGoal] = useState("");
  const [termChoice, setTermChoice] = useState("");
  const [newTermName, setNewTermName] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [syllabusText, setSyllabusText] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [draftMilestones, setDraftMilestones] = useState<DraftMilestone[]>([]);
  const [msTitle, setMsTitle] = useState("");
  const [msDueDate, setMsDueDate] = useState("");
  const [msKind, setMsKind] = useState<DraftMilestone["kind"]>("exam");
  const [creating, setCreating] = useState(false);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(
    null,
  );

  // Outline revision
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseMode, setReviseMode] = useState<"append" | "replace">("append");
  const [reviseText, setReviseText] = useState("");
  const [reviseBaseline, setReviseBaseline] = useState<string | null>(null);
  const [reviseRetains, setReviseRetains] = useState<Record<number, string>>(
    {},
  );
  const [reviseRetainsCleared, setReviseRetainsCleared] = useState(false);
  const [reviseBusy, setReviseBusy] = useState(false);

  // ─── Data ─────────────────────────────────────────────────────────────────

  const terms = useMemo(() => curriculum?.terms ?? [], [curriculum]);
  const courses = useMemo(() => curriculum?.courses ?? [], [curriculum]);
  const chapters = useMemo(() => curriculum?.chapters ?? [], [curriculum]);
  const allMilestones = useMemo(
    () => curriculum?.milestones ?? [],
    [curriculum],
  );

  const termsById = useMemo(
    () => new Map(terms.map((t) => [t.termId, t])),
    [terms],
  );
  const coursesById = useMemo(
    () => new Map(courses.map((c) => [c.courseId, c])),
    [courses],
  );
  const forecastsByMilestoneId = useMemo(
    () => new Map(forecasts.map((f) => [f.milestoneId, f])),
    [forecasts],
  );
  const sortedMilestones = useMemo(
    () => [...allMilestones].sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
    [allMilestones],
  );
  const todayIso = learningDateIso();

  const selectedCourseId = resolveInitialCourseId(curriculum, explicitCourseId);
  const selectedCourse = useMemo(
    () =>
      selectedCourseId ? (coursesById.get(selectedCourseId) ?? null) : null,
    [coursesById, selectedCourseId],
  );
  const notFoundCourseId =
    explicitCourseId && curriculum && !coursesById.has(explicitCourseId)
      ? explicitCourseId
      : null;
  const notFoundChapterId =
    !notFoundCourseId &&
    explicitChapterId &&
    selectedCourse &&
    curriculum &&
    !chapters.some(
      (chapter) =>
        chapter.chapterId === explicitChapterId &&
        chapter.courseId === selectedCourse.courseId,
    )
      ? explicitChapterId
      : null;

  const selectedCourseChapters = useMemo(
    () => (selectedCourse ? chaptersOf(chapters, selectedCourse.courseId) : []),
    [chapters, selectedCourse],
  );

  useEffect(() => {
    setSelectedMaterializeIds((prev) => {
      const next = new Set(
        [...prev].filter((chapterId) => {
          const chapter = selectedCourseChapters.find(
            (candidate) => candidate.chapterId === chapterId,
          );
          return chapter ? canMaterializeChapter(chapter) : false;
        }),
      );
      return next.size === prev.size ? prev : next;
    });
    setMaterializeAnchorId((prev) =>
      prev &&
      selectedCourseChapters.some(
        (candidate) =>
          candidate.chapterId === prev && canMaterializeChapter(candidate),
      )
        ? prev
        : null,
    );
  }, [selectedCourseChapters]);
  const selectedCourseGroups = useMemo(() => {
    let titled = 0;
    return groupChapters(selectedCourseChapters).map((group) => ({
      group,
      groupIndex: group.title ? ++titled : 0,
    }));
  }, [selectedCourseChapters]);
  const selectedCourseMilestones = useMemo(
    () =>
      selectedCourse
        ? sortedMilestones.filter(
            (ms) => ms.courseId === selectedCourse.courseId,
          )
        : [],
    [sortedMilestones, selectedCourse],
  );
  const selectedCourseProgress = useMemo(
    () =>
      selectedCourse
        ? personalProgress(chapters, selectedCourse.courseId)
        : { completed: 0, total: 0 },
    [chapters, selectedCourse],
  );
  const selectedCourseExtracted = useMemo(
    () =>
      selectedCourse
        ? conceptsExtracted(chapters, selectedCourse.courseId)
        : { extracted: 0, total: 0 },
    [chapters, selectedCourse],
  );
  const selectedCurrentChapter = useMemo(
    () => currentChapterOf(selectedCourse, chapters),
    [chapters, selectedCourse],
  );
  const selectedFirstIncomplete = useMemo(
    () =>
      selectedCourse
        ? firstIncompleteChapterOf(chapters, selectedCourse.courseId)
        : null,
    [chapters, selectedCourse],
  );
  const selectedCourseNextMilestone = useMemo(() => {
    if (!selectedCourse) return null;
    return (
      selectedCourseMilestones.find((milestone) => {
        const iso = normalizeCalendarDate(milestone.dueDate);
        return iso !== null && iso >= todayIso;
      }) ?? null
    );
  }, [selectedCourse, selectedCourseMilestones, todayIso]);

  // Deep links and the chapter spine reveal the exact row, even when it is a
  // completed chapter hidden behind “Show completed” or inside a collapsed
  // module. Once per link/page target; manual filters are preserved afterwards.
  useEffect(() => {
    if (!explicitChapterId || notFoundChapterId || !selectedCourse) {
      if (!explicitChapterId) lastLocatedKeyRef.current = null;
      return;
    }
    const key = `${selectedCourse.courseId}:${explicitChapterId}`;
    if (lastLocatedKeyRef.current === key) return;
    const chapter = selectedCourseChapters.find(
      (candidate) => candidate.chapterId === explicitChapterId,
    );
    if (!chapter) return;
    const groupEntry = selectedCourseGroups.find((entry) =>
      entry.group.chapters.some(
        (candidate) => candidate.chapterId === explicitChapterId,
      ),
    );
    if (chapter.completedAt && !showCompleted) {
      setShowCompleted(true);
      return;
    }
    if (groupEntry && collapsedChapterGroups.has(groupEntry.group.key)) {
      setCollapsedChapterGroups((prev) => {
        const next = new Set(prev);
        next.delete(groupEntry.group.key);
        return next;
      });
      return;
    }
    if (chapterFilter !== "all") {
      setChapterFilter("all");
      return;
    }
    lastLocatedKeyRef.current = key;
    setPendingScrollChapterId(explicitChapterId);
  }, [
    chapterFilter,
    collapsedChapterGroups,
    explicitChapterId,
    notFoundChapterId,
    selectedCourse,
    selectedCourseChapters,
    selectedCourseGroups,
    showCompleted,
  ]);

  useEffect(() => {
    if (!pendingScrollChapterId) return;
    const chapter = selectedCourseChapters.find(
      (candidate) => candidate.chapterId === pendingScrollChapterId,
    );
    if (!chapter) {
      setPendingScrollChapterId(null);
      return;
    }
    const groupEntry = selectedCourseGroups.find((entry) =>
      entry.group.chapters.some(
        (candidate) => candidate.chapterId === pendingScrollChapterId,
      ),
    );
    if (chapter.completedAt && !showCompleted) {
      setShowCompleted(true);
      return;
    }
    if (groupEntry && collapsedChapterGroups.has(groupEntry.group.key)) {
      setCollapsedChapterGroups((prev) => {
        const next = new Set(prev);
        next.delete(groupEntry.group.key);
        return next;
      });
      return;
    }
    const scroll = () => {
      setLocatedChapterId(pendingScrollChapterId);
      document
        .querySelector(
          `[data-testid="workspace-chapter-${pendingScrollChapterId}"]`,
        )
        ?.scrollIntoView?.({ block: "center" });
      setPendingScrollChapterId(null);
    };
    if (typeof requestAnimationFrame === "function") {
      const handle = requestAnimationFrame(scroll);
      return () => cancelAnimationFrame(handle);
    }
    const handle = setTimeout(scroll, 0);
    return () => clearTimeout(handle);
  }, [
    collapsedChapterGroups,
    pendingScrollChapterId,
    selectedCourseChapters,
    selectedCourseGroups,
    showCompleted,
  ]);

  const courseSessions = useMemo(() => {
    if (!selectedCourse) return [];
    return chats
      .filter(
        (chat) => chat.learningContext?.courseId === selectedCourse.courseId,
      )
      .sort((a, b) =>
        b.updatedAt !== a.updatedAt
          ? b.updatedAt.localeCompare(a.updatedAt)
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
      );
  }, [chats, selectedCourse]);

  /** The one session "Continue" resumes: same course and chapter, unfinished,
   *  teaching kind; newest activity, then lowest id for a stable choice. */
  const resumableSession = useCallback(
    (chapterId: string | undefined) =>
      selectedCourse
        ? findResumableSessionShared(
            courseSessions,
            selectedCourse.courseId,
            chapterId,
          )
        : null,
    [courseSessions, selectedCourse],
  );

  const railItems = useMemo<CourseRailItem[]>(
    () =>
      courses.map((course) => {
        const progress = personalProgress(chapters, course.courseId);
        const nextExam = sortedMilestones.find((ms) => {
          if (ms.courseId !== course.courseId || ms.kind !== "exam") {
            return false;
          }
          const dueIso = normalizeCalendarDate(ms.dueDate);
          return dueIso !== null && dueIso >= todayIso;
        });
        return {
          course,
          completed: progress.completed,
          total: progress.total,
          currentChapter: currentChapterOf(course, chapters),
          nextExam: nextExam ?? null,
          selfPaced: !course.termId,
        };
      }),
    [chapters, courses, sortedMilestones, todayIso],
  );

  const railGroups = useMemo(() => {
    const lifecycleOrder: CourseScope["lifecycle"][] = [
      "active",
      "planned",
      "paused",
      "archived",
    ];
    return lifecycleOrder.map((lifecycle) => ({
      lifecycle,
      items: railItems.filter((item) => item.course.lifecycle === lifecycle),
    }));
  }, [railItems]);

  // ─── URL + refresh ────────────────────────────────────────────────────────

  const syncUrl = useCallback(
    (nextCourseId: string | null, nextTab: "courses" | "new") => {
      const params = new URLSearchParams();
      if (nextTab === "new") params.set("tab", "new");
      else if (nextCourseId) params.set("course", nextCourseId);
      const query = params.toString();
      router.replace(query ? `/courses?${query}` : "/courses");
    },
    [router],
  );

  const setActiveTab = useCallback(
    (next: "courses" | "new") => {
      setActiveTabState(next);
      syncUrl(explicitCourseId, next);
    },
    [explicitCourseId, syncUrl],
  );

  const selectCourse = useCallback(
    (courseId: string) => {
      setExplicitCourseId(courseId);
      setMaterializeFeedback(null);
      setSelectedMaterializeIds(new Set());
      setMaterializeAnchorId(null);
      setBatchMaterialize(emptyBatchMaterializeState());
      setEditingChapterId(null);
      setPendingDelete(null);
      setExplicitChapterId(null);
      setChapterFilter("all");
      setPendingScrollChapterId(null);
      setLocatedChapterId(null);
      lastLocatedKeyRef.current = null;
      setReviseOpen(false);
      contentScrollRef.current?.scrollTo?.({ top: 0 });
      syncUrl(courseId, "courses");
    },
    [syncUrl],
  );

  // A warm deep link or route change can re-render this page with new query
  // props without remounting it (e.g. another course from the desktop link).
  useEffect(() => {
    setActiveTabState(initialTab);
    setExplicitCourseId(initialCourseId);
    setExplicitChapterId(initialChapterId);
  }, [initialTab, initialCourseId, initialChapterId]);

  // Back/forward keeps the visible course in step with the address bar.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const read = () => {
      if (!window.location) return;
      const params = new URLSearchParams(window.location.search);
      const course = params.get("course");
      const tab = params.get("tab");
      const chapter = params.get("chapter");
      setActiveTabState(tab === "new" ? "new" : "courses");
      setExplicitCourseId(course && course.trim() ? course : null);
      setExplicitChapterId(chapter && chapter.trim() ? chapter : null);
    };
    const onPopState = () => read();
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const refreshWorkspace = useCallback(async (preserveError = false) => {
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    if (!preserveError) setError(null);
    try {
      const [currRes, queueRes, chatsRes, progressRes] = await Promise.all([
        fetch("/api/curriculum", { cache: "no-store" }),
        fetch("/api/queue", { cache: "no-store" }).catch(() => null),
        fetch("/api/chats", { cache: "no-store" }).catch(() => null),
        fetch("/api/curriculum/progress", { cache: "no-store" }).catch(
          () => null,
        ),
      ]);
      const [currData, chatsData, queueData, progressData] = await Promise.all([
        currRes.json().catch(() => ({})) as Promise<
          CurriculumOverviewData & { error?: string }
        >,
        chatsRes?.ok
          ? (chatsRes.json().catch(() => null) as Promise<{
              chats?: ChatListItem[];
            } | null>)
          : Promise.resolve(null),
        queueRes?.ok
          ? (queueRes.json().catch(() => null) as Promise<{
              milestoneForecasts?: MilestoneForecast[];
            } | null>)
          : Promise.resolve(null),
        progressRes?.ok
          ? (progressRes.json().catch(() => null) as Promise<{
              chapters?: Record<string, ChapterProgress>;
            } | null>)
          : Promise.resolve(null),
      ]);
      // A newer refresh (or an unmount) wins; stale failures never overwrite
      // the fresher response already on screen.
      if (seq !== refreshSeqRef.current) return;
      if (!currRes.ok) {
        throw new Error(
          currData.error || `Failed to load courses (${currRes.status})`,
        );
      }
      setCurriculum(currData);
      if (Array.isArray(chatsData?.chats)) setChats(chatsData.chats);
      if (Array.isArray(queueData?.milestoneForecasts)) {
        setForecasts(queueData.milestoneForecasts);
      }
      if (progressData?.chapters) setChapterProgress(progressData.chapters);
    } catch (err) {
      if (seq !== refreshSeqRef.current) return;
      setError(
        err instanceof Error ? err.message : "Failed to load curriculum",
      );
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, []);

  const scheduleWorkspaceRefresh = useCallback(
    (preserveError: boolean) => {
      const pending = pendingRefreshRef.current;
      pendingRefreshRef.current = {
        // Only chat-only invalidations keep an existing error; any curriculum
        // or queue event clears it like a manual refresh.
        preserveError: (pending ? pending.preserveError : true) && preserveError,
      };
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        const next = pendingRefreshRef.current;
        pendingRefreshRef.current = null;
        if (next) void refreshWorkspace(next.preserveError);
      }, 0);
    },
    [refreshWorkspace],
  );

  useEffect(() => {
    if (initialCurriculum === null) {
      void refreshWorkspace();
    } else {
      void fetch("/api/queue", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { milestoneForecasts?: MilestoneForecast[] } | null) => {
          if (Array.isArray(data?.milestoneForecasts)) {
            setForecasts(data.milestoneForecasts);
          }
        })
        .catch(() => {});
      void fetch("/api/chats", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { chats?: ChatListItem[] } | null) => {
          if (Array.isArray(data?.chats)) setChats(data.chats);
        })
        .catch(() => {});
      void fetch("/api/curriculum/progress", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then(
          (data: { chapters?: Record<string, ChapterProgress> } | null) => {
            if (data?.chapters) setChapterProgress(data.chapters);
          },
        )
        .catch(() => {});
    }
  }, [initialCurriculum, refreshWorkspace]);

  useEffect(() => {
    if (!notifyHub) return;
    const offs = [
      notifyHub.subscribe("curriculum-changed", () =>
        scheduleWorkspaceRefresh(false),
      ),
      notifyHub.subscribe("queue-changed", () =>
        scheduleWorkspaceRefresh(false),
      ),
      notifyHub.subscribe("chats-changed", () =>
        scheduleWorkspaceRefresh(true),
      ),
      notifyHub.subscribe("epistemic-changed", () =>
        scheduleWorkspaceRefresh(false),
      ),
    ];
    return () => {
      for (const off of offs) off();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [notifyHub, scheduleWorkspaceRefresh]);

  useEffect(
    () => () => {
      // Invalidate any in-flight refresh when the workspace unmounts.
      refreshSeqRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.location) return;
    const chapter = new URLSearchParams(window.location.search).get("chapter");
    if (chapter && chapter.trim()) setExplicitChapterId(chapter);
  }, []);

  useEffect(() => {
    if (!expandedChapterId) return;
    const form = materializeFormRef.current;
    if (!form) return;
    form.scrollIntoView?.({ block: "nearest" });
    form
      .querySelector<HTMLTextAreaElement>("textarea")
      ?.focus?.({ preventScroll: true });
  }, [expandedChapterId]);

  useEffect(() => {
    if (!materializeFeedback) return;
    materializeFeedbackRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [materializeFeedback]);

  // ─── Actions ──────────────────────────────────────────────────────────────

  const runAction = useCallback(
    async <T>(
      key: string,
      body: Record<string, unknown>,
    ): Promise<T | null> => {
      setBusyAction(key);
      setError(null);
      setNotice(null);
      try {
        const result = await postCurriculumAction<T>(body);
        setCurriculum(result.curriculum);
        return result.value;
      } catch (err) {
        if (
          err instanceof CurriculumActionFailure &&
          err.code === "stale_outline_preview"
        ) {
          setError("That preview is out of date. Review it again and reapply.");
        } else {
          setError(
            err instanceof Error ? err.message : "The change was not saved",
          );
        }
        return null;
      } finally {
        setBusyAction(null);
      }
    },
    [setNotice],
  );

  /** Course fields the detail page edits in place (sources, directory). */
  const updateCourseFields = useCallback(
    async (courseId: string, patch: Record<string, unknown>) => {
      const value = await runAction("course-update:" + courseId, {
        action: "updateCourse",
        courseId,
        ...patch,
      });
      return value !== null;
    },
    [runAction],
  );

  const toggleChapterGroup = useCallback((key: string) => {
    setCollapsedChapterGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleShowCompleted = useCallback(
    () => setShowCompleted((prev) => !prev),
    [],
  );

  // ─── Chapter actions ──────────────────────────────────────────────────────

  const openChapterEditor = useCallback((chapter: NaturalChapter) => {
    setEditingChapterId(chapter.chapterId);
    setEditDraft({
      title: chapter.title,
      groupTitle: chapter.groupTitle ?? "",
      keyPoints: (chapter.keyPoints ?? []).join("\n"),
      targetDate: chapter.targetDate?.slice(0, 10) ?? "",
    });
  }, []);

  const closeChapterEditor = useCallback(() => setEditingChapterId(null), []);

  const saveChapterEditor = useCallback(
    async (courseId: string, chapterId: string) => {
      if (!editDraft.title.trim()) {
        setError("A chapter needs a title");
        return;
      }
      const value = await runAction("edit:" + chapterId, {
        action: "editChapter",
        courseId,
        chapterId,
        title: editDraft.title.trim(),
        groupTitle: editDraft.groupTitle.trim()
          ? editDraft.groupTitle.trim()
          : null,
        keyPoints: editDraft.keyPoints
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
        targetDate: editDraft.targetDate.trim()
          ? editDraft.targetDate.trim()
          : null,
      });
      if (value !== null) setEditingChapterId(null);
    },
    [editDraft, runAction],
  );

  const addChapter = useCallback(
    async (courseId: string) => {
      const title = newChapterTitle.trim();
      if (!title) return;
      const value = await runAction("add-chapter", {
        action: "addChapter",
        courseId,
        title,
        ...(newChapterGroup.trim()
          ? { groupTitle: newChapterGroup.trim() }
          : {}),
      });
      if (value !== null) {
        setNewChapterTitle("");
        setAddingChapter(false);
        setNotice(`Added "${title}".`);
      }
    },
    [newChapterGroup, newChapterTitle, runAction],
  );

  const moveChapter = useCallback(
    async (course: CourseScope, chapter: NaturalChapter, direction: -1 | 1) => {
      const own = chaptersOf(chapters, course.courseId);
      const index = own.findIndex((ch) => ch.chapterId === chapter.chapterId);
      const target = own[index + direction];
      if (index < 0 || !target) return;
      const reordered = [...own];
      reordered.splice(index, 1);
      reordered.splice(index + direction, 0, chapter);
      const groupTitle = target.groupTitle ?? null;
      await runAction("move:" + chapter.chapterId, {
        action: "reorderChapters",
        courseId: course.courseId,
        chapterIds: reordered.map((ch) => ch.chapterId),
        movedChapterId: chapter.chapterId,
        groupTitle,
      });
    },
    [chapters, runAction],
  );

  const setCurrentChapter = useCallback(
    async (courseId: string, chapterId: string | null) => {
      return runAction("current:" + (chapterId ?? "clear"), {
        action: "setCurrentChapter",
        courseId,
        chapterId,
      });
    },
    [runAction],
  );

  const startFirstChapter = useCallback(
    async (course: CourseScope) => {
      const next = firstIncompleteChapterOf(chapters, course.courseId);
      if (!next) return;
      const value = await setCurrentChapter(course.courseId, next.chapterId);
      if (value !== null) setPendingScrollChapterId(next.chapterId);
    },
    [chapters, setCurrentChapter],
  );

  const jumpToChapter = useCallback((chapterId: string) => {
    setPendingScrollChapterId(chapterId);
  }, []);

  const jumpToCurrentChapter = useCallback(() => {
    if (!selectedCurrentChapter) return;
    setPendingScrollChapterId(selectedCurrentChapter.chapterId);
  }, [selectedCurrentChapter]);

  const setChapterCompleted = useCallback(
    async (course: CourseScope, chapter: NaturalChapter, completed: boolean) =>
      runAction<{ chapter: NaturalChapter; courseId: string }>(
        "complete:" + chapter.chapterId,
        {
          action: "completeChapter",
          courseId: course.courseId,
          chapterId: chapter.chapterId,
          completed,
        },
      ),
    [runAction],
  );

  const toggleComplete = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      const completed = !chapter.completedAt;
      const value = await setChapterCompleted(course, chapter, completed);
      if (value === null) return;
      if (completed) {
        const message = showCompleted
          ? `Marked "${chapter.title}" done.`
          : `Marked "${chapter.title}" done. Hidden under Show completed.`;
        showNoticeAction(message, "Undo", () => {
          void setChapterCompleted(course, chapter, false).then((restored) => {
            if (restored !== null) {
              setNotice(`Restored "${chapter.title}" to the outline.`);
            }
          });
        });
      } else {
        setNotice(`Restored "${chapter.title}" to the outline.`);
      }
    },
    [setChapterCompleted, setNotice, showCompleted, showNoticeAction],
  );

  const completeAndAdvance = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      const value = await runAction<{ currentChapterId: string | null }>(
        "advance:" + chapter.chapterId,
        {
          action: "completeAndAdvance",
          courseId: course.courseId,
          chapterId: chapter.chapterId,
        },
      );
      if (value === null) return;
      const remaining = chaptersOf(chapters, course.courseId).filter(
        (ch) => ch.chapterId !== chapter.chapterId && !ch.completedAt,
      );
      if (!value.currentChapterId && remaining.length === 0) {
        setNotice(
          "Outline complete. Mark another chapter current whenever you come back.",
        );
      } else {
        const message = showCompleted
          ? `Marked "${chapter.title}" done.`
          : `Marked "${chapter.title}" done. Hidden under Show completed.`;
        showNoticeAction(message, "Undo", () => {
          void setChapterCompleted(course, chapter, false).then((restored) => {
            if (restored !== null) {
              setNotice(`Restored "${chapter.title}" to the outline.`);
            }
          });
        });
      }
    },
    [
      chapters,
      runAction,
      setChapterCompleted,
      setNotice,
      showCompleted,
      showNoticeAction,
    ],
  );

  const confirmDeleteChapter = useCallback(async () => {
    if (!pendingDelete || !selectedCourse) return;
    const value = await runAction("delete:" + pendingDelete.chapterId, {
      action: "deleteChapter",
      courseId: selectedCourse.courseId,
      chapterId: pendingDelete.chapterId,
    });
    if (value !== null) {
      setPendingDelete(null);
      setNotice("Chapter removed from the outline.");
    }
  }, [pendingDelete, runAction, selectedCourse]);

  // ─── Study + materialize ──────────────────────────────────────────────────

  const handleContinueSession = useCallback(
    (chatId: string) => {
      router.push(`/chat/${chatId}`);
    },
    [router],
  );

  const handleStudyChapter = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      if (startingChapterId) return;
      const existing = resumableSession(chapter.chapterId);
      if (existing) {
        // Continue reads the saved session; it never posts a new message.
        router.push(`/chat/${existing.id}`);
        return;
      }
      if (catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      if (creationModelUnavailable(catalog, "teach")) {
        openModelPicker();
        return;
      }

      setStartingChapterId(chapter.chapterId);
      setError(null);
      const courseLabel = course.title ?? course.courseId;
      const promptTitle = `Study ${courseLabel}: ${chapter.title}`;
      try {
        const target = await starterRef.current.start(
          {
            title: promptTitle,
            learningContext: {
              courseId: course.courseId,
              chapterId: chapter.chapterId,
            },
          },
          fetch,
          creationModelIdentity(catalog, "teach"),
        );
        router.push(target);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Could not start a session",
        );
      } finally {
        setStartingChapterId(null);
      }
    },
    [
      catalog,
      configured,
      resumableSession,
      router,
      startingChapterId,
      zeroKeys,
    ],
  );

  const handleSprintChapter = useCallback(
    async (
      course: CourseScope,
      chapter: NaturalChapter,
      targetNodeIds?: ReadonlyArray<string>,
    ) => {
      if (startingChapterId) return;
      if (catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      if (creationModelUnavailable(catalog, "teach")) {
        openModelPicker();
        return;
      }

      setStartingChapterId(chapter.chapterId);
      setError(null);
      const sprintGoal = `整章冲刺：${chapter.title}`;
      try {
        const cleanedTargets = targetNodeIds?.filter(
          (id) => typeof id === "string" && id.trim().length > 0,
        );
        const target = await starterRef.current.start(
          {
            title: sprintGoal,
            learningContext: {
              courseId: course.courseId,
              chapterId: chapter.chapterId,
              source: "chapter",
              goal: sprintGoal,
              budgetMinutes: 25,
              ...(cleanedTargets && cleanedTargets.length > 0
                ? { targetNodeIds: [...cleanedTargets] }
                : {}),
            },
          },
          fetch,
          creationModelIdentity(catalog, "teach"),
        );
        router.push(target);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Could not start a sprint session",
        );
      } finally {
        setStartingChapterId(null);
      }
    },
    [catalog, configured, router, startingChapterId, zeroKeys],
  );

  const handlePracticeChapter = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      if (startingChapterId) return;
      if (catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      if (creationModelUnavailable(catalog, "practice")) {
        openModelPicker();
        return;
      }
      setStartingChapterId(chapter.chapterId);
      setError(null);
      const promptTitle = `Practice: ${chapter.title}`;
      try {
        const target = await starterRef.current.start(
          {
            title: promptTitle,
            kind: "practice",
            learningContext: {
              courseId: course.courseId,
              chapterId: chapter.chapterId,
            },
          },
          fetch,
          creationModelIdentity(catalog, "practice"),
        );
        router.push(target);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not start a practice session",
        );
      } finally {
        setStartingChapterId(null);
      }
    },
    [catalog, configured, router, startingChapterId, zeroKeys],
  );

  const toggleMaterializePanel = useCallback(
    (chapter: NaturalChapter) => {
      if (expandedChapterId === chapter.chapterId) {
        setExpandedChapterId(null);
        return;
      }
      setExpandedChapterId(chapter.chapterId);
      setMaterializeFeedback(null);
      setSourceText(
        (chapter.keyPoints ?? []).map((point) => `- ${point}`).join("\n"),
      );
    },
    [expandedChapterId],
  );

  const toggleMaterializeSelection = useCallback(
    (
      chapter: NaturalChapter,
      options: { shiftKey?: boolean } = {},
    ) => {
      if (materializing || batchMaterialize.running) return;
      if (!canMaterializeChapter(chapter)) return;
      const anchorIndex = materializeAnchorId
        ? selectedCourseChapters.findIndex(
            (candidate) => candidate.chapterId === materializeAnchorId,
          )
        : -1;
      const chapterIndex = selectedCourseChapters.findIndex(
        (candidate) => candidate.chapterId === chapter.chapterId,
      );
      if (
        options.shiftKey &&
        anchorIndex >= 0 &&
        chapterIndex >= 0
      ) {
        const [start, end] =
          anchorIndex < chapterIndex
            ? [anchorIndex, chapterIndex]
            : [chapterIndex, anchorIndex];
        setSelectedMaterializeIds((prev) => {
          const next = new Set(prev);
          for (const candidate of selectedCourseChapters.slice(
            start,
            end + 1,
          )) {
            if (canMaterializeChapter(candidate)) {
              next.add(candidate.chapterId);
            }
          }
          return next;
        });
        return;
      }
      setSelectedMaterializeIds((prev) => {
        const next = new Set(prev);
        if (next.has(chapter.chapterId)) next.delete(chapter.chapterId);
        else next.add(chapter.chapterId);
        return next;
      });
      setMaterializeAnchorId(chapter.chapterId);
    },
    [
      batchMaterialize.running,
      materializeAnchorId,
      materializing,
      selectedCourseChapters,
    ],
  );

  const clearMaterializeSelection = useCallback(() => {
    if (materializing || batchMaterialize.running) return;
    setSelectedMaterializeIds(new Set());
    setMaterializeAnchorId(null);
    setBatchMaterialize(emptyBatchMaterializeState());
  }, [batchMaterialize.running, materializing]);

  const requestChapterMaterialize = useCallback(
    async (
      chapter: NaturalChapter,
      sourceTextInput: string,
      useDeterministic: boolean,
    ): Promise<
      | {
          stale: true;
          staleReason?: string;
          createdCount: 0;
          linkedCount: 0;
        }
      | {
          stale: false;
          createdCount: number;
          linkedCount: number;
        }
    > => {
      const trimmed = sourceTextInput.trim();
      const res = await fetch("/api/maintenance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "run",
          kind: "chapter_materialize",
          chapterId: chapter.chapterId,
          sourceText: trimmed,
          ...(useDeterministic ? { deterministic: true } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        result?: {
          addedNodeIds?: string[];
          linkedNodeIds?: string[];
          stale?: boolean;
          staleReason?: string;
        };
      };
      if (!res.ok) {
        throw new Error(
          data.error || `Materialization failed (${res.status})`,
        );
      }
      if (data.result?.stale) {
        return {
          stale: true,
          ...(data.result.staleReason
            ? { staleReason: data.result.staleReason }
            : {}),
          createdCount: 0,
          linkedCount: 0,
        };
      }
      return {
        stale: false,
        createdCount: data.result?.addedNodeIds?.length ?? 0,
        linkedCount: data.result?.linkedNodeIds?.length ?? 0,
      };
    },
    [],
  );

  const handleMaterialize = useCallback(
    async (chapter: NaturalChapter) => {
      const trimmed = sourceText.trim();
      if (!trimmed || materializing) return;
      // The deterministic parser is offline; only a model-backed extraction
      // needs the model setup.
      if (!deterministic && catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      setMaterializing(true);
      setError(null);
      setMaterializeFeedback(null);
      try {
        const result = await requestChapterMaterialize(
          chapter,
          trimmed,
          deterministic,
        );
        if (result.stale) {
          setMaterializeFeedback({
            chapterId: chapter.chapterId,
            kind: "error",
            text:
              result.staleReason ??
              "The chapter changed while concepts were extracted. Review the outline and run it again.",
          });
          await refreshWorkspace();
          return;
        }
        setMaterializeFeedback({
          chapterId: chapter.chapterId,
          kind: "ok",
          text: `Extracted concepts for "${chapter.title}" (${result.createdCount} created, ${result.linkedCount} linked).`,
        });
        setExpandedChapterId(null);
        setSourceText("");
        await refreshWorkspace();
      } catch (err) {
        setMaterializeFeedback({
          chapterId: chapter.chapterId,
          kind: "error",
          text:
            err instanceof Error
              ? err.message
              : "Failed to materialize chapter",
        });
      } finally {
        setMaterializing(false);
      }
    },
    [
      catalog,
      configured,
      deterministic,
      materializing,
      refreshWorkspace,
      requestChapterMaterialize,
      sourceText,
      zeroKeys,
    ],
  );

  const handleMaterializeSelected = useCallback(async () => {
    if (materializing || batchMaterialize.running) return;
    const selected = selectedCourseChapters.filter(
      (chapter) =>
        selectedMaterializeIds.has(chapter.chapterId) &&
        canMaterializeChapter(chapter),
    );
    if (selected.length === 0) return;
    if (catalog && (!configured || zeroKeys)) {
      setSetupOpen(true);
      return;
    }

    const initialOutcomes: Record<string, BatchMaterializeOutcome> = {};
    for (const chapter of selected) {
      initialOutcomes[chapter.chapterId] = {
        status: "queued",
        text: "Waiting for serial extraction.",
      };
    }
    const missingSource = selected.find(
      (chapter) => chapterMaterializeSource(chapter).length === 0,
    );
    if (missingSource) {
      setBatchMaterialize({
        running: false,
        currentChapterId: null,
        total: selected.length,
        completed: 0,
        failureMessage: `Stopped before extraction: "${missingSource.title}" has no key points to parse.`,
        outcomes: {
          ...initialOutcomes,
          [missingSource.chapterId]: {
            status: "failed",
            text: "No learning source: add key points to this chapter before running the batch.",
          },
        },
      });
      return;
    }

    setMaterializing(true);
    setError(null);
    setMaterializeFeedback(null);
    setBatchMaterialize({
      running: true,
      currentChapterId: null,
      total: selected.length,
      completed: 0,
      failureMessage: null,
      outcomes: initialOutcomes,
    });

    let completed = 0;
    try {
      for (const chapter of selected) {
        setBatchMaterialize((prev) => ({
          ...prev,
          currentChapterId: chapter.chapterId,
          outcomes: {
            ...prev.outcomes,
            [chapter.chapterId]: {
              status: "running",
              text: `Extracting "${chapter.title}"…`,
            },
          },
        }));
        try {
          const result = await requestChapterMaterialize(
            chapter,
            chapterMaterializeSource(chapter),
            false,
          );
          if (result.stale) {
            throw new Error(
              result.staleReason ??
                "The chapter changed while concepts were extracted. Review the outline and run it again.",
            );
          }
          completed += 1;
          setBatchMaterialize((prev) => ({
            ...prev,
            completed,
            currentChapterId: null,
            outcomes: {
              ...prev.outcomes,
              [chapter.chapterId]: {
                status: "succeeded",
                text: `Extracted "${chapter.title}" (${result.createdCount} created, ${result.linkedCount} linked).`,
              },
            },
          }));
          await refreshWorkspace(true);
        } catch (err) {
          const message =
            err instanceof Error
              ? err.message
              : "Failed to materialize chapter";
          setBatchMaterialize((prev) => ({
            ...prev,
            running: false,
            currentChapterId: null,
            failureMessage: `Stopped at "${chapter.title}": ${message}`,
            outcomes: {
              ...prev.outcomes,
              [chapter.chapterId]: { status: "failed", text: message },
            },
          }));
          return;
        }
      }
      setBatchMaterialize((prev) => ({
        ...prev,
        running: false,
        currentChapterId: null,
      }));
    } finally {
      setMaterializing(false);
    }
  }, [
    batchMaterialize.running,
    catalog,
    configured,
    materializing,
    refreshWorkspace,
    requestChapterMaterialize,
    selectedCourseChapters,
    selectedMaterializeIds,
    zeroKeys,
  ]);

  // ─── Create form ──────────────────────────────────────────────────────────

  const clearCreateForm = useCallback(() => {
    setCourseTitle("");
    setCourseCode("");
    setCourseGoal("");
    setTermChoice("");
    setNewTermName("");
    setStartDate("");
    setEndDate("");
    setSyllabusText("");
    setSelectedFile(null);
    setDraftMilestones([]);
    setMsTitle("");
    setMsDueDate("");
    setImportSummary(null);
  }, []);

  const handleClearSelectedFile = useCallback(() => {
    setSelectedFile(null);
    if (fileInputRef.current) {
      try {
        fileInputRef.current.value = "";
      } catch {
        // Ignore synthetic DOM restrictions
      }
    }
  }, []);

  const handleFileSelect = useCallback((file: File | undefined) => {
    if (!file) return;
    if (isPdfFile(file)) {
      setSelectedFile(file);
      return;
    }
    setSelectedFile(null);
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      if (content) setSyllabusText(content);
    };
    reader.onerror = () => setError("Failed to read the selected file");
    reader.readAsText(file);
  }, []);

  const handleAddMilestone = useCallback(() => {
    const title = msTitle.trim();
    const dueDate = msDueDate.trim();
    if (!title || !dueDate) return;
    setDraftMilestones((prev) => [...prev, { title, dueDate, kind: msKind }]);
    setMsTitle("");
    setMsDueDate("");
  }, [msDueDate, msKind, msTitle]);

  const handleCreateSubmit = useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault();
      const title = courseTitle.trim();
      if (!title) {
        setError("A course needs a title");
        return;
      }
      if (creating) return;

      const pendingMilestones: DraftMilestone[] =
        msTitle.trim() && msDueDate.trim()
          ? [
              ...draftMilestones,
              {
                title: msTitle.trim(),
                dueDate: msDueDate.trim(),
                kind: msKind,
              },
            ]
          : draftMilestones;

      setCreating(true);
      setError(null);
      setNotice(null);
      setImportSummary(null);
      try {
        if (createSource === "blank") {
          let termId: string | undefined;
          if (termChoice === "__new") {
            if (!newTermName.trim() || !startDate.trim() || !endDate.trim()) {
              throw new Error(
                "A new term needs a name, a start date and an end date",
              );
            }
            const termValue = await postCurriculumAction<{
              term: { termId: string };
            }>({
              action: "createTerm",
              name: newTermName.trim(),
              startDate: startDate.trim(),
              endDate: endDate.trim(),
            });
            setCurriculum(termValue.curriculum);
            termId = termValue.value.term.termId;
          } else if (termChoice) {
            termId = termChoice;
          }
          const created = await postCurriculumAction<{ course: CourseScope }>({
            action: "createCourse",
            title,
            ...(courseCode.trim() ? { courseId: courseCode.trim() } : {}),
            ...(termId ? { termId } : {}),
            ...(courseGoal.trim() ? { goal: courseGoal.trim() } : {}),
          });
          setCurriculum(created.curriculum);
          selectCourse(created.value.course.courseId);
          setActiveTab("courses");
          setNotice(`Created "${title}". Add chapters whenever you are ready.`);
          clearCreateForm();
          return;
        }

        if (!syllabusText.trim() && !selectedFile) {
          throw new Error("Provide a syllabus file or paste the outline");
        }

        let res: Response;
        if (selectedFile) {
          const formData = new FormData();
          formData.append("file", selectedFile);
          formData.append("courseTitle", title);
          if (courseCode.trim()) formData.append("courseId", courseCode.trim());
          if (courseGoal.trim()) formData.append("goal", courseGoal.trim());
          if (termChoice && termChoice !== "__new")
            formData.append("termId", termChoice);
          if (termChoice === "__new" && newTermName.trim()) {
            formData.append("termTitle", newTermName.trim());
          }
          if (startDate.trim()) formData.append("startDate", startDate.trim());
          if (endDate.trim()) formData.append("endDate", endDate.trim());
          if (pendingMilestones.length > 0) {
            formData.append("milestones", JSON.stringify(pendingMilestones));
          }
          if (syllabusText.trim())
            formData.append("syllabusText", syllabusText.trim());
          res = await fetch("/api/curriculum/import-syllabus", {
            method: "POST",
            body: formData,
          });
        } else {
          res = await fetch("/api/curriculum/import-syllabus", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              courseTitle: title,
              ...(courseCode.trim() ? { courseId: courseCode.trim() } : {}),
              ...(courseGoal.trim() ? { goal: courseGoal.trim() } : {}),
              ...(termChoice === "__new"
                ? newTermName.trim()
                  ? { termTitle: newTermName.trim() }
                  : {}
                : termChoice
                  ? { termId: termChoice }
                  : {}),
              ...(startDate.trim() ? { startDate: startDate.trim() } : {}),
              ...(endDate.trim() ? { endDate: endDate.trim() } : {}),
              ...(pendingMilestones.length > 0
                ? { milestones: pendingMilestones }
                : {}),
              syllabusText: syllabusText.trim(),
            }),
          });
        }

        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          course?: CourseScope;
          chapters?: NaturalChapter[];
          milestones?: Milestone[];
        };
        if (!res.ok) {
          if (res.status === 409 && data.code === "course_exists") {
            throw new Error(
              `A course with that id already exists. Open it and revise its outline instead.`,
            );
          }
          throw new Error(data.error || `Import failed (${res.status})`);
        }

        const importedChapters = data.chapters ?? [];
        setImportSummary({
          courseId: data.course?.courseId,
          courseTitle: data.course?.title ?? title,
          chapterCount: importedChapters.length,
          milestoneCount: (data.milestones ?? []).length,
          chapterTitles: importedChapters.map((chapter) => chapter.title),
        });
        if (data.course?.courseId) selectCourse(data.course.courseId);
        setActiveTab("courses");
        clearCreateForm();
        await refreshWorkspace();
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Could not create the course",
        );
      } finally {
        setCreating(false);
      }
    },
    [
      clearCreateForm,
      courseCode,
      courseGoal,
      courseTitle,
      createSource,
      creating,
      draftMilestones,
      endDate,
      msDueDate,
      msKind,
      msTitle,
      newTermName,
      refreshWorkspace,
      selectCourse,
      selectedFile,
      setActiveTab,
      startDate,
      syllabusText,
      termChoice,
    ],
  );

  // ─── Outline revision ─────────────────────────────────────────────────────

  const openReviseOutline = useCallback(
    async (mode: "append" | "replace") => {
      if (!selectedCourse) return;
      setReviseMode(mode);
      setReviseOpen(true);
      setReviseBusy(true);
      setReviseRetains({});
      setReviseRetainsCleared(false);
      setError(null);
      try {
        const res = await fetch(
          `/api/curriculum/baseline?courseId=${encodeURIComponent(selectedCourse.courseId)}`,
          { cache: "no-store" },
        );
        const data = (await res.json().catch(() => ({}))) as {
          baseline?: string;
          error?: string;
        };
        if (!res.ok || !data.baseline) {
          throw new Error(
            data.error || "Could not prepare the outline preview",
          );
        }
        setReviseBaseline(data.baseline);
        setReviseText(
          mode === "replace"
            ? outlineToMarkdown(chaptersOf(chapters, selectedCourse.courseId))
            : "",
        );
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not prepare the outline preview",
        );
        setReviseOpen(false);
      } finally {
        setReviseBusy(false);
      }
    },
    [chapters, selectedCourse],
  );

  const closeReviseOutline = useCallback(() => {
    setReviseOpen(false);
    setReviseText("");
    setReviseRetains({});
    setReviseRetainsCleared(false);
    setReviseBaseline(null);
  }, []);

  const editRevisionText = useCallback((text: string) => {
    if (text === reviseText) return;
    setReviseText(text);
    if (Object.keys(reviseRetains).length > 0) {
      setReviseRetains({});
      setReviseRetainsCleared(true);
    }
  }, [reviseRetains, reviseText]);

  const parsedRevisionEntries = useMemo<RevisionEntry[]>(() => {
    const parsed = parseSyllabusOutline(reviseText);
    return parsed.chapters.map((chapter, index) => {
      const override = reviseRetains[index];
      return {
        title: chapter.title,
        ...(chapter.groupTitle ? { groupTitle: chapter.groupTitle } : {}),
        keyPoints: chapter.keyPoints,
        ...(override ? { retainChapterId: override } : {}),
      };
    });
  }, [reviseRetains, reviseText]);

  const revisionDraft = useMemo(
    () =>
      buildRevisionDraft(
        selectedCourse ? chaptersOf(chapters, selectedCourse.courseId) : [],
        parsedRevisionEntries,
        reviseMode,
      ),
    [chapters, parsedRevisionEntries, reviseMode, selectedCourse],
  );

  const setRevisionRetain = useCallback((index: number, chapterId: string) => {
    setReviseRetains((prev) => {
      const next = { ...prev };
      // One old chapter can back only one new entry.
      for (const [key, value] of Object.entries(next)) {
        if (value === chapterId) delete next[Number(key)];
      }
      if (chapterId) next[index] = chapterId;
      else delete next[index];
      return next;
    });
  }, []);

  const applyRevision = useCallback(async () => {
    if (!selectedCourse || !reviseBaseline) return;
    if (parsedRevisionEntries.length === 0) {
      setError("The revision has no chapters to apply");
      return;
    }
    setReviseBusy(true);
    const value = await runAction("revise-outline", {
      action: "reviseOutline",
      courseId: selectedCourse.courseId,
      mode: reviseMode,
      baseline: reviseBaseline,
      chapters: revisionDraft.entries,
    });
    if (value === null) {
      // Keep the learner's text and refresh the baseline so the next apply
      // runs against the outline as it is now.
      try {
        const res = await fetch(
          `/api/curriculum/baseline?courseId=${encodeURIComponent(selectedCourse.courseId)}`,
          { cache: "no-store" },
        );
        const data = (await res.json().catch(() => ({}))) as {
          baseline?: string;
        };
        if (res.ok && data.baseline) setReviseBaseline(data.baseline);
      } catch {
        // The visible error already explains the failed apply.
      }
      await refreshWorkspace(true);
    }
    setReviseBusy(false);
    if (value !== null) {
      setNotice(
        reviseMode === "append"
          ? `Added ${revisionDraft.created} chapter${revisionDraft.created === 1 ? "" : "s"}.`
          : `Outline updated: ${revisionDraft.created} new, ${revisionDraft.retainedChapterIds.length} kept, ${revisionDraft.removed.length} removed.`,
      );
      closeReviseOutline();
    }
  }, [
    closeReviseOutline,
    parsedRevisionEntries.length,
    revisionDraft,
    reviseBaseline,
    reviseBusy,
    refreshWorkspace,
    reviseMode,
    runAction,
    selectedCourse,
  ]);

  // ─── Derived UI bits ──────────────────────────────────────────────────────

  const pendingDeleteReferences = useMemo(
    () =>
      pendingDelete
        ? chapterReferences(curriculum, selectedCourse, pendingDelete.chapterId)
        : { milestones: [], prerequisites: [], isCurrent: false },
    [curriculum, pendingDelete, selectedCourse],
  );

  return {
    // shell
    telemetryMode,
    sidebarOpen,
    railCollapsed,
    setRailCollapsed,
    catalog,
    configured,
    zeroKeys,
    activeTab,
    setActiveTab,
    detailTab,
    setDetailTab,
    loading,
    error,
    setError,
    notice,
    noticeAction,
    setNotice,
    busyAction,
    refreshWorkspace,
    contentScrollRef,
    // data
    curriculum,
    todayIso,
    terms,
    courses,
    chapters,
    allMilestones,
    termsById,
    coursesById,
    forecastsByMilestoneId,
    chapterProgress,
    sortedMilestones,
    railItems,
    railGroups,
    selectedCourseId,
    selectedCourse,
    selectedTerm: selectedCourse?.termId
      ? termsById.get(selectedCourse.termId)
      : undefined,
    notFoundCourseId,
    notFoundChapterId,
    selectedCourseChapters,
    selectedCourseGroups,
    selectedCourseMilestones,
    selectedCourseNextMilestone,
    selectedCourseProgress,
    selectedCourseExtracted,
    selectedCurrentChapter,
    selectedFirstIncomplete,
    locatedChapterId,
    courseSessions,
    resumableSession,
    handleContinueSession,
    handlePracticeChapter,
    selectCourse,
    updateCourseFields,
    // chapter editing
    editingChapterId,
    editDraft,
    setEditDraft,
    openChapterEditor,
    closeChapterEditor,
    saveChapterEditor,
    addingChapter,
    setAddingChapter,
    newChapterTitle,
    setNewChapterTitle,
    newChapterGroup,
    setNewChapterGroup,
    addChapter,
    moveChapter,
    setCurrentChapter,
    startFirstChapter,
    jumpToChapter,
    jumpToCurrentChapter,
    toggleComplete,
    completeAndAdvance,
    pendingDelete,
    setPendingDelete,
    pendingDeleteReferences,
    confirmDeleteChapter,
    showCompleted,
    toggleShowCompleted,
    chapterFilter,
    setChapterFilter,
    collapsedChapterGroups,
    toggleChapterGroup,
    // study + materialize
    startingChapterId,
    handleStudyChapter,
    handleSprintChapter,
    setupOpen,
    setSetupOpen,
    negotiateOpen,
    setNegotiateOpen,
    expandedChapterId,
    setExpandedChapterId,
    toggleMaterializePanel,
    materializeFormRef,
    materializeFeedbackRef,
    sourceText,
    setSourceText,
    deterministic,
    setDeterministic,
    materializing,
    setMaterializing,
    materializeFeedback,
    setMaterializeFeedback,
    handleMaterialize,
    selectedMaterializeIds,
    toggleMaterializeSelection,
    clearMaterializeSelection,
    batchMaterialize,
    handleMaterializeSelected,
    // create
    createSource,
    setCreateSource,
    courseTitle,
    setCourseTitle,
    courseCode,
    setCourseCode,
    courseGoal,
    setCourseGoal,
    termChoice,
    setTermChoice,
    newTermName,
    setNewTermName,
    startDate,
    setStartDate,
    endDate,
    setEndDate,
    syllabusText,
    setSyllabusText,
    selectedFile,
    setSelectedFile,
    dragActive,
    setDragActive,
    fileInputRef,
    draftMilestones,
    setDraftMilestones,
    msTitle,
    setMsTitle,
    msDueDate,
    setMsDueDate,
    msKind,
    setMsKind,
    creating,
    importSummary,
    handleCreateSubmit,
    handleClearSelectedFile,
    handleFileSelect,
    handleAddMilestone,
    // revision
    reviseOpen,
    reviseMode,
    reviseText,
    setReviseText: editRevisionText,
    reviseRetainsCleared,
    reviseBusy,
    openReviseOutline,
    closeReviseOutline,
    revisionDraft,
    setRevisionRetain,
    applyRevision,
  };
}

export type CoursesWorkspaceModel = ReturnType<typeof useCoursesWorkspace>;
