"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
import { useModelSetup } from "@/components/setup-cta";
import { useSidebar } from "@/components/sidebar-context";
import {
  findResumableSession as findResumableSessionShared,
  groupChapters,
  learningDateIso,
  normalizeCalendarDate,
} from "@/src/core";
import type {
  ChapterProgress,
  ChatListItem,
  CourseScope,
  CurriculumOverviewData,
  MilestoneForecast,
} from "@/src/core";
import {
  CurriculumActionFailure,
  chaptersOf,
  conceptsExtracted,
  currentChapterOf,
  firstIncompleteChapterOf,
  personalProgress,
  postCurriculumAction,
  resolveInitialCourseId,
  type CourseDetailTab,
  type CourseRailItem,
  type CoursesWorkspaceProps,
} from "@/components/workspace/courses-workspace-helpers";
import { useChapterCrud } from "@/components/workspace/use-chapter-crud";
import { useChapterMaterialize } from "@/components/workspace/use-chapter-materialize";
import { useCourseCreate } from "@/components/workspace/use-course-create";
import { useCourseOutlineRevise } from "@/components/workspace/use-course-outline-revise";

export {
  CurriculumActionFailure,
  buildRevisionDraft,
  canMaterializeChapter,
  chapterReferences,
  chapterStatusBadge,
  chapterTone,
  conceptsExtracted,
  currentChapterOf,
  findResumableSession,
  firstIncompleteChapterOf,
  formatCountdown,
  formatFileSize,
  humanizeId,
  isPdfFile,
  lifecycleColor,
  milestoneKindLabel,
  nextIncompleteAfter,
  outlineToMarkdown,
  personalProgress,
  resolveInitialCourseId,
} from "@/components/workspace/courses-workspace-helpers";
export type {
  BatchMaterializeOutcome,
  BatchMaterializeState,
  BatchMaterializeStatus,
  ChapterEditDraft,
  ChapterFilter,
  ChapterReferences,
  CourseCreateSource,
  CourseDetailTab,
  CourseRailItem,
  CoursesWorkspaceProps,
  RevisionDraft,
  RevisionEntry,
  RevisionPreview,
} from "@/components/workspace/courses-workspace-helpers";

/** The workspace model: every piece of data, state and handler the Courses
 *  surfaces render. Panels receive this object. */
export function useCoursesWorkspace({
  initialCurriculum = null,
  initialTab = "courses",
  initialCourseId = null,
  initialChapterId = null,
  initialDetailTab = "outline",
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
  const [detailTab, setDetailTab] = useState<CourseDetailTab>(initialDetailTab);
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
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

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

  // A warm deep link or route change can re-render this page with new query
  // props without remounting it (e.g. another course from the desktop link).
  useEffect(() => {
    setActiveTabState(initialTab);
    setExplicitCourseId(initialCourseId);
    setExplicitChapterId(initialChapterId);
    if (initialDetailTab === "research" || initialChapterId) {
      setDetailTab(initialDetailTab);
    }
  }, [initialTab, initialCourseId, initialChapterId, initialDetailTab]);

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
      if (params.get("section") === "research" && !chapter) {
        setDetailTab("research");
      } else if (chapter) setDetailTab("outline");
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

  // ─── Feature sub-hooks ────────────────────────────────────────────────────

  const materialize = useChapterMaterialize({
    router,
    catalog,
    configured,
    zeroKeys,
    selectedCourseChapters,
    resumableSession,
    refreshWorkspace,
    setError,
  });

  const chapterCrud = useChapterCrud({
    curriculum,
    chapters,
    selectedCourse,
    selectedCourseChapters,
    selectedCourseGroups,
    selectedCurrentChapter,
    explicitChapterId,
    notFoundChapterId,
    runAction,
    setError,
    setNotice,
    showNoticeAction,
  });

  const revise = useCourseOutlineRevise({
    selectedCourse,
    runAction,
    refreshWorkspace,
    setError,
    setNotice,
  });

  const resetMaterializeForCourseSwitch = materialize.resetForCourseSwitch;
  const resetChapterCrudForCourseSwitch = chapterCrud.resetForCourseSwitch;
  const resetReviseForCourseSwitch = revise.resetForCourseSwitch;

  const selectCourse = useCallback(
    (courseId: string) => {
      setExplicitCourseId(courseId);
      resetMaterializeForCourseSwitch();
      resetChapterCrudForCourseSwitch();
      setExplicitChapterId(null);
      resetReviseForCourseSwitch();
      contentScrollRef.current?.scrollTo?.({ top: 0 });
      syncUrl(courseId, "courses");
    },
    [
      resetChapterCrudForCourseSwitch,
      resetMaterializeForCourseSwitch,
      resetReviseForCourseSwitch,
      syncUrl,
    ],
  );

  const create = useCourseCreate({
    setCurriculum,
    refreshWorkspace,
    selectCourse,
    setActiveTab,
    setError,
    setNotice,
  });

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
    locatedChapterId: chapterCrud.locatedChapterId,
    courseSessions,
    resumableSession,
    handleContinueSession: materialize.handleContinueSession,
    handlePracticeChapter: materialize.handlePracticeChapter,
    selectCourse,
    updateCourseFields,
    // chapter editing
    editingChapterId: chapterCrud.editingChapterId,
    editDraft: chapterCrud.editDraft,
    setEditDraft: chapterCrud.setEditDraft,
    openChapterEditor: chapterCrud.openChapterEditor,
    closeChapterEditor: chapterCrud.closeChapterEditor,
    saveChapterEditor: chapterCrud.saveChapterEditor,
    addingChapter: chapterCrud.addingChapter,
    setAddingChapter: chapterCrud.setAddingChapter,
    newChapterTitle: chapterCrud.newChapterTitle,
    setNewChapterTitle: chapterCrud.setNewChapterTitle,
    newChapterGroup: chapterCrud.newChapterGroup,
    setNewChapterGroup: chapterCrud.setNewChapterGroup,
    addChapter: chapterCrud.addChapter,
    moveChapter: chapterCrud.moveChapter,
    setCurrentChapter: chapterCrud.setCurrentChapter,
    startFirstChapter: chapterCrud.startFirstChapter,
    jumpToChapter: chapterCrud.jumpToChapter,
    jumpToCurrentChapter: chapterCrud.jumpToCurrentChapter,
    toggleComplete: chapterCrud.toggleComplete,
    completeAndAdvance: chapterCrud.completeAndAdvance,
    pendingDelete: chapterCrud.pendingDelete,
    setPendingDelete: chapterCrud.setPendingDelete,
    pendingDeleteReferences: chapterCrud.pendingDeleteReferences,
    confirmDeleteChapter: chapterCrud.confirmDeleteChapter,
    showCompleted: chapterCrud.showCompleted,
    toggleShowCompleted: chapterCrud.toggleShowCompleted,
    chapterFilter: chapterCrud.chapterFilter,
    setChapterFilter: chapterCrud.setChapterFilter,
    collapsedChapterGroups: chapterCrud.collapsedChapterGroups,
    toggleChapterGroup: chapterCrud.toggleChapterGroup,
    // study + materialize
    startingChapterId: materialize.startingChapterId,
    handleStudyChapter: materialize.handleStudyChapter,
    handleSprintChapter: materialize.handleSprintChapter,
    setupOpen: materialize.setupOpen,
    setSetupOpen: materialize.setSetupOpen,
    negotiateOpen: materialize.negotiateOpen,
    setNegotiateOpen: materialize.setNegotiateOpen,
    expandedChapterId: materialize.expandedChapterId,
    setExpandedChapterId: materialize.setExpandedChapterId,
    toggleMaterializePanel: materialize.toggleMaterializePanel,
    materializeFormRef: materialize.materializeFormRef,
    materializeFeedbackRef: materialize.materializeFeedbackRef,
    sourceText: materialize.sourceText,
    setSourceText: materialize.setSourceText,
    deterministic: materialize.deterministic,
    setDeterministic: materialize.setDeterministic,
    materializing: materialize.materializing,
    setMaterializing: materialize.setMaterializing,
    materializeFeedback: materialize.materializeFeedback,
    setMaterializeFeedback: materialize.setMaterializeFeedback,
    handleMaterialize: materialize.handleMaterialize,
    selectedMaterializeIds: materialize.selectedMaterializeIds,
    toggleMaterializeSelection: materialize.toggleMaterializeSelection,
    clearMaterializeSelection: materialize.clearMaterializeSelection,
    batchMaterialize: materialize.batchMaterialize,
    handleMaterializeSelected: materialize.handleMaterializeSelected,
    // create
    createSource: create.createSource,
    setCreateSource: create.setCreateSource,
    courseTitle: create.courseTitle,
    setCourseTitle: create.setCourseTitle,
    courseCode: create.courseCode,
    setCourseCode: create.setCourseCode,
    courseGoal: create.courseGoal,
    setCourseGoal: create.setCourseGoal,
    termChoice: create.termChoice,
    setTermChoice: create.setTermChoice,
    newTermName: create.newTermName,
    setNewTermName: create.setNewTermName,
    startDate: create.startDate,
    setStartDate: create.setStartDate,
    endDate: create.endDate,
    setEndDate: create.setEndDate,
    syllabusText: create.syllabusText,
    setSyllabusText: create.setSyllabusText,
    selectedFile: create.selectedFile,
    setSelectedFile: create.setSelectedFile,
    dragActive: create.dragActive,
    setDragActive: create.setDragActive,
    fileInputRef: create.fileInputRef,
    draftMilestones: create.draftMilestones,
    setDraftMilestones: create.setDraftMilestones,
    msTitle: create.msTitle,
    setMsTitle: create.setMsTitle,
    msDueDate: create.msDueDate,
    setMsDueDate: create.setMsDueDate,
    msKind: create.msKind,
    setMsKind: create.setMsKind,
    creating: create.creating,
    importSummary: create.importSummary,
    handleCreateSubmit: create.handleCreateSubmit,
    handleClearSelectedFile: create.handleClearSelectedFile,
    handleFileSelect: create.handleFileSelect,
    handleAddMilestone: create.handleAddMilestone,
    // revision
    reviseOpen: revise.reviseOpen,
    reviseMode: revise.reviseMode,
    reviseText: revise.reviseText,
    setReviseText: revise.setReviseText,
    reviseRetainsCleared: revise.reviseRetainsCleared,
    reviseBaseline: revise.reviseBaseline,
    reviseChapters: revise.reviseChapters,
    revisionError: revise.revisionError,
    parsedRevision: revise.parsedRevision,
    reviseBusy: revise.reviseBusy,
    openReviseOutline: revise.openReviseOutline,
    closeReviseOutline: revise.closeReviseOutline,
    revisionDraft: revise.revisionDraft,
    setRevisionRetain: revise.setRevisionRetain,
    applyRevision: revise.applyRevision,
  };
}

export type CoursesWorkspaceModel = ReturnType<typeof useCoursesWorkspace>;
