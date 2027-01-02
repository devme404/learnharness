"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BookOpenIcon,
  ClipboardListIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownRightIcon,
  EllipsisIcon,
  FolderOpenIcon,
  FlaskConicalIcon,
  ListChecksIcon,
  NetworkIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { StatusDot } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { courseDisplayTitle, courseLearningMode, deriveChapterState } from "@/src/core";
import type { CourseScope, NaturalChapter } from "@/src/core";
import {
  canMaterializeChapter,
  chapterStatusBadge,
  chapterTone,
  formatCountdown,
  humanizeId,
  milestoneKindLabel,
  type ChapterFilter,
  type CoursesWorkspaceModel,
} from "@/components/workspace/use-courses-workspace";
import { CoursesOutlineRevise } from "@/components/workspace/courses-outline-revise";
import { CourseAssignments } from "@/components/workspace/course-assignments";
import { CourseMaterials } from "@/components/workspace/course-materials";
import { CourseResearchWorkspace } from "@/components/workspace/dtudy-course-research";
import {
  OPENING_PROMPT_FAILURE,
  stashOpeningPrompt,
} from "@/components/opening-prompt";
import { WholeCourseDiagnostic } from "@/components/whole-course-diagnostic";

const DETAIL_TABS = [
  { id: "outline", label: "Outline", icon: ListChecksIcon },
  { id: "assignments", label: "Assignments", icon: ClipboardListIcon },
  { id: "materials", label: "Materials", icon: FolderOpenIcon },
  { id: "sessions", label: "Sessions", icon: CornerDownRightIcon },
  { id: "knowledge", label: "Knowledge", icon: NetworkIcon },
  { id: "research", label: "Research", icon: FlaskConicalIcon },
] as const;

export function CoursesChapterList({
  model,
}: {
  model: CoursesWorkspaceModel;
}) {
  const {
    telemetryMode,
    configured,
    zeroKeys,
    setNotice,
    setSetupOpen,
    activeTab,
    setActiveTab,
    detailTab,
    setDetailTab,
    courses,
    chapters,
    curriculum,
    selectedCourse,
    selectedTerm,
    notFoundCourseId,
    notFoundChapterId,
    todayIso,
    selectedCourseChapters,
    selectedCourseGroups,
    selectedCourseMilestones,
    selectedCourseNextMilestone,
    selectedCourseProgress,
    chapterProgress,
    selectedCurrentChapter,
    selectedFirstIncomplete,
    locatedChapterId,
    courseSessions,
    resumableSession,
    handleContinueSession,
    handlePracticeChapter,
    selectCourse,
    loading,
    refreshWorkspace,
    busyAction,
    startingChapterId,
    handleStudyChapter,
    handleSprintChapter,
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
    expandedChapterId,
    toggleMaterializePanel,
    materializeFormRef,
    materializeFeedbackRef,
    sourceText,
    setSourceText,
    deterministic,
    setDeterministic,
    materializing,
    materializeFeedback,
    handleMaterialize,
    selectedMaterializeIds,
    toggleMaterializeSelection,
    clearMaterializeSelection,
    batchMaterialize,
    handleMaterializeSelected,
    openReviseOutline,
    updateCourseFields,
  } = model;

  const [deleteArmed, setDeleteArmed] = useState(false);
  const [rowActionsId, setRowActionsId] = useState<string | null>(null);
  const router = useRouter();

  const selectableChapters = selectedCourseChapters.filter(canMaterializeChapter);
  const selectedMaterializeCount = selectableChapters.filter((chapter) =>
    selectedMaterializeIds.has(chapter.chapterId),
  ).length;
  const currentBatchChapter = batchMaterialize.currentChapterId
    ? selectedCourseChapters.find(
        (chapter) => chapter.chapterId === batchMaterialize.currentChapterId,
      ) ?? null
    : null;
  const hasBatchActivity =
    batchMaterialize.total > 0 ||
    Object.keys(batchMaterialize.outcomes).length > 0;

  if (notFoundCourseId) {
    return (
      <div
        data-testid="course-not-found"
        className="mx-auto flex max-w-lg flex-col items-center gap-3 rounded-overlay border border-border-subtle bg-surface-elevated p-10 text-center"
      >
        <BookOpenIcon className="size-7 text-ink-tertiary" />
        <h2 className="font-title text-xl tracking-tight text-foreground">
          Course not found
        </h2>
        <p className="text-xs text-muted-foreground">
          No course has the id{" "}
          <span className="font-mono">{notFoundCourseId}</span>. It may have
          been removed; nothing else was opened in its place.
        </p>
        <Button type="button" size="sm" onClick={() => setActiveTab("courses")}>
          Back to courses
        </Button>
      </div>
    );
  }

  if (loading && !curriculum) {
    return (
      <div className="rounded-overlay border border-border-subtle bg-card p-8 text-center text-xs text-muted-foreground">
        Loading courses and syllabi…
      </div>
    );
  }

  if (courses.length === 0) {
    return (
      <div
        data-testid="courses-empty-state"
        className="mx-auto w-full max-w-2xl rounded-overlay border border-dashed border-border-subtle bg-surface-elevated p-10 text-center"
      >
        <BookOpenIcon className="mx-auto size-7 text-ink-tertiary" />
        <h2 className="mt-3 font-title text-xl tracking-tight text-foreground">
          No courses yet
        </h2>
        <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
          Start with an empty course and add chapters as you go, or import an
          outline from Markdown, a syllabus PDF, or pasted text. No model is
          needed for either.
        </p>
        <Button
          type="button"
          size="sm"
          className="mt-4"
          onClick={() => setActiveTab("new")}
        >
          <PlusIcon className="size-3.5" />
          New Course
        </Button>
      </div>
    );
  }

  if (!selectedCourse) {
    return (
      <div className="rounded-overlay border border-border-subtle bg-surface-elevated p-8 text-center text-xs text-muted-foreground">
        Select a course to see its outline.
      </div>
    );
  }

  const completedChapters = selectedCourseChapters.filter(
    (chapter) => chapter.completedAt,
  );
  const extractedChapterCount = selectedCourseChapters.filter(
    (chapter) =>
      chapter.materializationStatus === "materialized" &&
      chapter.nodeIds.length > 0,
  ).length;
  const pendingOutlineCount = selectedCourseChapters.filter((chapter) => chapter.outlineUnmappedKeyPoints?.length).length;
  const displayChapterState = (
    chapter: NaturalChapter,
  ): ReturnType<typeof deriveChapterState> => {
    const state = deriveChapterState(chapter, todayIso);
    if (
      chapter.materializationStatus === "materialized" &&
      chapter.nodeIds.length === 0
    ) {
      if (!state.completed && !state.lectureCovered) {
        return {
          ...state,
          state: "outline",
          label: "Outline",
          materialized: false,
        };
      }
      return { ...state, materialized: false };
    }
    return state;
  };
  const chapterStates = new Map(
    selectedCourseChapters.map((chapter) => [
      chapter.chapterId,
      displayChapterState(chapter),
    ]),
  );
  const overdueCount = selectedCourseChapters.filter(
    (chapter) => chapterStates.get(chapter.chapterId)?.overdue,
  ).length;
  const coveredCount = selectedCourseChapters.filter(
    (chapter) =>
      chapterStates.get(chapter.chapterId)?.state === "lecture_covered",
  ).length;
  const matchesFilter = (chapter: NaturalChapter): boolean => {
    const state = chapterStates.get(chapter.chapterId);
    if (!state) return false;
    if (chapterFilter === "overdue") return state.overdue && !state.completed;
    if (chapterFilter === "covered") return state.state === "lecture_covered";
    return showCompleted || !state.completed;
  };
  const visibleGroups = selectedCourseGroups
    .map((entry) => {
      const chapters = entry.group.chapters.filter(matchesFilter);
      return {
        ...entry,
        chapters,
        totalCount: entry.group.chapters.length,
        completedCount: entry.group.chapters.filter(
          (chapter) => chapter.completedAt,
        ).length,
      };
    })
    .filter((entry) => entry.chapters.length > 0);

  const currentReferences = selectedCurrentChapter
    ? null
    : selectedFirstIncomplete;
  const allDone =
    selectedCourseChapters.length > 0 &&
    selectedCourseChapters.every((chapter) => Boolean(chapter.completedAt));
  const overviewMilestone =
    selectedCourseNextMilestone ??
    selectedCourseMilestones[selectedCourseMilestones.length - 1] ??
    null;
  const overviewCountdown = overviewMilestone
    ? formatCountdown(overviewMilestone.dueDate, todayIso)
    : null;
  const currentChapterState = selectedCurrentChapter
    ? chapterStates.get(selectedCurrentChapter.chapterId)
    : null;
  const nextReferenceState = currentReferences
    ? chapterStates.get(currentReferences.chapterId)
    : null;
  const coveredPromptChapter =
    currentChapterState?.state === "lecture_covered"
      ? selectedCurrentChapter
      : nextReferenceState?.state === "lecture_covered"
        ? currentReferences
        : null;
  const filterOptions: Array<{
    id: ChapterFilter;
    label: string;
    count?: number;
  }> = [
    { id: "all", label: "All" },
    { id: "overdue", label: "Overdue", count: overdueCount },
    { id: "covered", label: "Lecture covered", count: coveredCount },
  ];
  const tickClassFor = (
    state: ReturnType<typeof deriveChapterState>,
  ): string => {
    if (state.completed) return "bg-success-fg";
    if (state.state === "lecture_covered") return "bg-info-fg";
    if (state.state === "concepts_ready") return "bg-ink-secondary";
    if (state.state === "skipped") return "bg-border-strong";
    return "bg-border-strong";
  };
  const stateToneFor = (
    state: ReturnType<typeof deriveChapterState>,
  ): "success" | "info" | "neutral" => {
    if (state.completed) return "success";
    if (state.state === "lecture_covered") return "info";
    return "neutral";
  };

  const renderRow = (course: CourseScope, chapter: NaturalChapter) => {
    const state =
      chapterStates.get(chapter.chapterId) ?? displayChapterState(chapter);
    const badge = chapterStatusBadge(
      chapter.materializationStatus,
      telemetryMode,
    );
    const isCurrent = selectedCurrentChapter?.chapterId === chapter.chapterId;
    const isCompleted = state.completed;
    const isEditing = editingChapterId === chapter.chapterId;
    const isExpanded = expandedChapterId === chapter.chapterId;
    const isStarting = startingChapterId === chapter.chapterId;
    const isLocated = locatedChapterId === chapter.chapterId;
    const resumable = resumableSession(chapter.chapterId);
    const hasConcepts = chapter.nodeIds.length > 0;
    const progress = chapterProgress[chapter.chapterId];
    const showProgress =
      Boolean(progress) &&
      progress!.totalNodes > 0 &&
      (chapter.materializationStatus === "materialized" || hasConcepts);
    const actionsOpen = rowActionsId === chapter.chapterId;
    const canExpand = canMaterializeChapter(chapter);
    const own = selectedCourseChapters;
    const index = own.findIndex(
      (candidate) => candidate.chapterId === chapter.chapterId,
    );
    const countdown = chapter.targetDate
      ? formatCountdown(chapter.targetDate, todayIso)
      : null;
    const targetLabel = chapter.targetDate
      ? `Target ${state.targetDateIso ?? chapter.targetDate.slice(0, 10)}`
      : "No date";

    return (
      <li
        key={chapter.chapterId}
        data-testid={`workspace-chapter-${chapter.chapterId}`}
        data-current={isCurrent ? "true" : undefined}
        data-state={state.state}
        data-overdue={state.overdue ? "true" : undefined}
        data-located={isLocated ? "true" : undefined}
        className={cn(
          "group scroll-mt-20 border-b border-border-subtle transition-colors hover:bg-surface-hover",
          isCurrent &&
            "border-l-2 border-l-accent-solid bg-surface-elevated",
          isLocated && !isCurrent && "bg-surface-subtle",
        )}
      >
        <div className="flex min-h-11 items-start gap-2 py-2 pr-1">
          <span
            aria-hidden="true"
            className="flex w-9 shrink-0 items-center gap-1.5 self-stretch pl-2"
          >
            <span className="flex h-4 w-2 items-center justify-center">
              <span
                className={cn(
                  "w-0.5 rounded-full",
                  tickClassFor(state),
                  isCompleted ? "h-4" : "h-3",
                )}
              />
            </span>
            <span className="w-5 text-right text-xs tabular-nums text-ink-tertiary">
              {chapter.order}
            </span>
          </span>
          {canExpand ? (
            <input
              type="checkbox"
              readOnly
              checked={selectedMaterializeIds.has(chapter.chapterId)}
              aria-label={`Select ${chapter.title} for materialization`}
              data-testid={`ws-materialize-select-${chapter.chapterId}`}
              disabled={materializing || batchMaterialize.running}
              onClick={(event) => {
                event.stopPropagation();
                toggleMaterializeSelection(chapter, {
                  shiftKey: event.shiftKey,
                });
              }}
              className="mt-1 size-3.5 shrink-0 accent-primary"
            />
          ) : null}
          {canExpand ? (
            <button
              type="button"
              dir="ltr"
              data-testid={`ws-materialize-toggle-${chapter.chapterId}`}
              aria-label={
                isExpanded
                  ? `Collapse ${chapter.title}`
                  : `Expand ${chapter.title}`
              }
              aria-expanded={isExpanded}
              onClick={() => toggleMaterializePanel(chapter)}
              className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-control text-ink-tertiary transition-colors hover:bg-surface-hover hover:text-ink-primary"
            >
              <ChevronRightIcon
                className={cn(
                  "size-3.5 transition-transform",
                  isExpanded && "rotate-90",
                )}
                strokeWidth={1.6}
              />
            </button>
          ) : (
            <span
              className="mt-0.5 flex size-6 shrink-0 items-center justify-center text-success-fg"
              aria-hidden="true"
            >
              <CheckCircle2Icon className="size-3.5" strokeWidth={1.7} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span
                data-testid={`chapter-title-${chapter.chapterId}`}
                className={cn(
                  "min-w-0 break-words text-sm font-medium leading-5 text-ink-primary",
                  isCompleted && "text-ink-secondary line-through decoration-1",
                )}
              >
                {chapter.title}
              </span>
              {isCurrent && (
                <StatusBadge text="Current" color="var(--lh-accent)" />
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <StatusDot tone={stateToneFor(state)} label={state.label} />
              {Boolean(chapter.outlineUnmappedKeyPoints?.length) && (
                <span data-testid={`chapter-outline-gap-${chapter.chapterId}`}>
                  <StatusDot tone="warning" label={`${chapter.outlineUnmappedKeyPoints!.length} new outline point${chapter.outlineUnmappedKeyPoints!.length === 1 ? " needs" : "s need"} concept extraction`} />
                </span>
              )}
              {state.overdue && (
                <StatusDot
                  tone="danger"
                  label={`${state.overdueDays}d overdue`}
                />
              )}
              {telemetryMode && (
                <StatusDot
                  tone={chapterTone(chapter.materializationStatus)}
                  label={badge.text}
                />
              )}
              {state.completed && state.lectureCovered && (
                <StatusDot tone="info" label="Lecture covered" />
              )}
              {state.materialized &&
                hasConcepts &&
                (state.completed || state.lectureCovered) && (
                  <StatusDot tone="neutral" label="Concepts ready" />
                )}
              <span
                className="text-xs tabular-nums text-ink-secondary"
                title={countdown?.label}
              >
                {targetLabel}
              </span>
              <span className="text-xs tabular-nums text-ink-tertiary">
                {chapter.nodeIds.length} concept
                {chapter.nodeIds.length === 1 ? "" : "s"}
              </span>
              {showProgress && progress ? (
                <>
                  <span
                    data-testid={`chapter-progress-${chapter.chapterId}`}
                    className="text-xs tabular-nums text-ink-secondary"
                  >
                    {progress.demonstratedNodes}/{progress.totalNodes}{" "}
                    demonstrated
                    {progress.externallyCoveredOnlyNodes > 0
                      ? ` · ${progress.externallyCoveredOnlyNodes} lecture-only`
                      : ""}
                    {progress.misconceptionNodes > 0
                      ? ` · ${progress.misconceptionNodes} misconception${
                          progress.misconceptionNodes === 1 ? "" : "s"
                        }`
                      : ""}
                  </span>
                  {!isCompleted && progress.readyToMarkDone ? (
                    <span data-testid={`chapter-ready-${chapter.chapterId}`}>
                      <StatusDot tone="success" label="Ready to mark done" />
                    </span>
                  ) : null}
                  {isCompleted && progress.underCoveredCompleted ? (
                    <span data-testid={`chapter-undercovered-${chapter.chapterId}`}>
                      <StatusDot
                        tone="warning"
                        label={`Incomplete coverage · ${progress.demonstratedAllConceptNodes}/${progress.totalAllConceptNodes}`}
                      />
                    </span>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {isCompleted && progress?.underCoveredCompleted ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid={`remediate-chapter-${chapter.chapterId}`}
                disabled={Boolean(startingChapterId)}
                onClick={() =>
                  void handleSprintChapter(
                    course,
                    chapter,
                    progress.uncoveredNodeIds,
                  )
                }
              >
                Review remaining concepts
              </Button>
            ) : !isCompleted &&
              chapter.materializationStatus === "materialized" &&
              (progress?.uncoveredNodeIds?.length ?? 0) >= 2 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid={`sprint-chapter-${chapter.chapterId}`}
                disabled={Boolean(startingChapterId)}
                onClick={() => void handleSprintChapter(course, chapter)}
              >
                Chapter Sprint
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid={`study-chapter-${chapter.chapterId}`}
              disabled={Boolean(startingChapterId)}
              onClick={() => void handleStudyChapter(course, chapter)}
            >
              <PlayIcon className="size-3" />
              {isStarting ? "Starting…" : resumable ? "Continue" : "Study"}
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={
                actionsOpen
                  ? `Hide actions for ${chapter.title}`
                  : `More actions for ${chapter.title}`
              }
              aria-expanded={actionsOpen}
              aria-controls={`chapter-actions-${chapter.chapterId}`}
              data-testid={`chapter-actions-toggle-${chapter.chapterId}`}
              onClick={() =>
                setRowActionsId((current) =>
                  current === chapter.chapterId ? null : chapter.chapterId,
                )
              }
            >
              <EllipsisIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {actionsOpen && (
          <div
            id={`chapter-actions-${chapter.chapterId}`}
            role="group"
            aria-label={`Actions for ${chapter.title}`}
            data-testid={`chapter-actions-${chapter.chapterId}`}
            className="flex flex-wrap items-center gap-1 border-t border-border-subtle bg-surface-subtle py-1.5 pl-11 pr-2"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setRowActionsId(null);
              }
            }}
          >
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`Edit ${chapter.title}`}
              data-testid={`chapter-edit-${chapter.chapterId}`}
              onClick={() =>
                isEditing ? closeChapterEditor() : openChapterEditor(chapter)
              }
            >
              <PencilIcon className="size-3" />
              Edit
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`Move ${chapter.title} up`}
              data-testid={`chapter-move-up-${chapter.chapterId}`}
              disabled={index <= 0 || busyAction !== null}
              onKeyDown={(event) => {
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  void moveChapter(course, chapter, -1);
                }
              }}
              onClick={() => void moveChapter(course, chapter, -1)}
            >
              <ArrowUpIcon className="size-3" />
              Move up
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`Move ${chapter.title} down`}
              data-testid={`chapter-move-down-${chapter.chapterId}`}
              disabled={
                index < 0 || index >= own.length - 1 || busyAction !== null
              }
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  void moveChapter(course, chapter, 1);
                }
              }}
              onClick={() => void moveChapter(course, chapter, 1)}
            >
              <ArrowDownIcon className="size-3" />
              Move down
            </Button>
            {!isCompleted && !isCurrent && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid={`chapter-set-current-${chapter.chapterId}`}
                disabled={busyAction !== null}
                onClick={() =>
                  void setCurrentChapter(course.courseId, chapter.chapterId)
                }
              >
                Set current
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid={`chapter-complete-${chapter.chapterId}`}
              disabled={busyAction !== null}
              onClick={() => void toggleComplete(course, chapter)}
            >
              {isCompleted ? (
                <>
                  <RotateCcwIcon className="size-3" />
                  Undo
                </>
              ) : (
                <>
                  <CheckCircle2Icon className="size-3" />
                  Mark done
                </>
              )}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid={`practice-chapter-${chapter.chapterId}`}
              disabled={Boolean(startingChapterId)}
              onClick={() => void handlePracticeChapter(course, chapter)}
            >
              Practice
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`Delete ${chapter.title}`}
              data-testid={`chapter-delete-${chapter.chapterId}`}
              onClick={() => {
                setDeleteArmed(false);
                setPendingDelete(chapter);
              }}
            >
              <Trash2Icon className="size-3" />
              Delete
            </Button>
          </div>
        )}

        {isEditing && (
          <form
            data-testid={`chapter-edit-form-${chapter.chapterId}`}
            className="mt-2 flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3"
            onSubmit={(event) => {
              event.preventDefault();
              void saveChapterEditor(course.courseId, chapter.chapterId);
            }}
          >
            <label className="text-xs text-muted-foreground">
              Title
              <input
                type="text"
                value={editDraft.title}
                onChange={(event) =>
                  setEditDraft((prev) => ({
                    ...prev,
                    title: event.target.value,
                  }))
                }
                className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
              />
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <label className="flex-1 text-xs text-muted-foreground">
                Group
                <input
                  type="text"
                  value={editDraft.groupTitle}
                  placeholder="No group"
                  onChange={(event) =>
                    setEditDraft((prev) => ({
                      ...prev,
                      groupTitle: event.target.value,
                    }))
                  }
                  className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
                />
              </label>
              <label className="w-full text-xs text-muted-foreground sm:w-48">
                Target date
                <input
                  type="date"
                  value={editDraft.targetDate}
                  onChange={(event) =>
                    setEditDraft((prev) => ({
                      ...prev,
                      targetDate: event.target.value,
                    }))
                  }
                  className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
                />
              </label>
            </div>
            <label className="text-xs text-muted-foreground">
              Key points (one per line)
              <textarea
                rows={3}
                value={editDraft.keyPoints}
                onChange={(event) =>
                  setEditDraft((prev) => ({
                    ...prev,
                    keyPoints: event.target.value,
                  }))
                }
                className="mt-1 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
              />
            </label>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={closeChapterEditor}
              >
                Cancel
              </Button>
              <Button type="submit" size="xs" disabled={busyAction !== null}>
                Save chapter
              </Button>
            </div>
          </form>
        )}

        {isExpanded && (
          <div
            ref={materializeFormRef}
            data-testid={`ws-materialize-form-${chapter.chapterId}`}
            className="mt-3 flex flex-col gap-2.5 border-t border-border-subtle pt-3"
          >
            <label
              htmlFor={`ws-materialize-src-${chapter.chapterId}`}
              className="text-xs font-medium text-muted-foreground"
            >
              Paste lecture notes or a textbook excerpt to extract concepts
            </label>
            {chapter.keyPoints && chapter.keyPoints.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                {chapter.outlineUnmappedKeyPoints?.length ? "Prefilled with new outline points that still need concept extraction." : "Prefilled from the imported syllabus outline."}
              </p>
            ) : null}
            <textarea
              id={`ws-materialize-src-${chapter.chapterId}`}
              data-testid={`ws-materialize-source-${chapter.chapterId}`}
              rows={4}
              value={sourceText}
              onChange={(event) => setSourceText(event.target.value)}
              placeholder="Paste lecture notes, a textbook section, or a bullet outline…"
              className="w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-xs outline-none focus:border-[var(--lh-accent)]"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={deterministic}
                  onChange={(event) => setDeterministic(event.target.checked)}
                />
                Use the deterministic offline parser (no model)
              </label>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={materializing}
                  onClick={() => toggleMaterializePanel(chapter)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="xs"
                  data-testid={`ws-materialize-submit-${chapter.chapterId}`}
                  disabled={!sourceText.trim() || materializing}
                  onClick={() => void handleMaterialize(chapter)}
                >
                  {materializing ? "Extracting…" : "Extract concepts"}
                </Button>
              </div>
            </div>
          </div>
        )}

        {materializeFeedback?.chapterId === chapter.chapterId && (
          <p
            ref={materializeFeedbackRef}
            role={materializeFeedback.kind === "error" ? "alert" : "status"}
            data-testid={`ws-materialize-feedback-${chapter.chapterId}`}
            className={cn(
              "mt-3 rounded-card border px-3 py-2 text-xs",
              materializeFeedback.kind === "error"
                ? "border-danger-border bg-danger-subtle text-danger-fg"
                : "border-success-border bg-success-subtle text-foreground",
            )}
          >
            {materializeFeedback.text}
          </p>
        )}
        {batchMaterialize.outcomes[chapter.chapterId] ? (
          <p
            role={
              batchMaterialize.outcomes[chapter.chapterId]!.status === "failed"
                ? "alert"
                : "status"
            }
            data-testid={`ws-materialize-batch-status-${chapter.chapterId}`}
            data-status={batchMaterialize.outcomes[chapter.chapterId]!.status}
            className={cn(
              "mt-2 rounded-card border px-3 py-1.5 text-xs",
              batchMaterialize.outcomes[chapter.chapterId]!.status === "failed"
                ? "border-danger-border bg-danger-subtle text-danger-fg"
                : batchMaterialize.outcomes[chapter.chapterId]!.status ===
                    "succeeded"
                  ? "border-success-border bg-success-subtle text-foreground"
                  : "border-border-subtle bg-surface-subtle text-ink-secondary",
            )}
          >
            {batchMaterialize.outcomes[chapter.chapterId]!.text}
          </p>
        ) : null}
      </li>
    );
  };
  return (
    <>
      <section
        data-testid={`course-detail-${selectedCourse.courseId}`}
        className="flex flex-col gap-4"
      >
        {notFoundChapterId && (
          <p
            role="alert"
            data-testid="course-chapter-not-found"
            className="rounded-card border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger-fg"
          >
            Chapter <span className="tabular-nums">{notFoundChapterId}</span> is
            not part of this course. Nothing was created.
          </p>
        )}
        <header
          data-testid={`course-overview-band-${selectedCourse.courseId}`}
          className="flex flex-col gap-3 border-b border-border-subtle pb-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2 className="text-xl font-semibold tracking-tight text-ink-primary">
                  {courseDisplayTitle(selectedCourse) ||
                    humanizeId(selectedCourse.courseId)}
                </h2>
                {courseLearningMode(selectedCourse) === "evolving" && (
                  <StatusDot tone="info" label="Evolving course" />
                )}
                <StatusDot
                  tone={
                    selectedCourse.lifecycle === "active"
                      ? "success"
                      : selectedCourse.lifecycle === "paused"
                        ? "warning"
                        : selectedCourse.lifecycle === "planned"
                          ? "info"
                          : "neutral"
                  }
                  label={
                    selectedCourse.lifecycle === "active"
                      ? "Active"
                      : selectedCourse.lifecycle[0]!.toUpperCase() +
                        selectedCourse.lifecycle.slice(1)
                  }
                />
              </div>
              {selectedCourse.goal ? (
                <p
                  data-testid="course-goal"
                  className="mt-0.5 max-w-2xl text-sm text-ink-secondary"
                >
                  {selectedCourse.goal}
                </p>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="shrink-0"
              data-testid="course-negotiate-btn"
              onClick={() => model.setNegotiateOpen(true)}
            >
              <CalendarClockIcon className="size-3.5" />
              Adjust schedule
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ink-secondary">
            <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{selectedTerm?.name ?? "Self-paced"}</span>
              {selectedTerm ? (
                <span className="tabular-nums text-ink-tertiary">
                  {selectedTerm.startDate.slice(0, 10)} →{" "}
                  {selectedTerm.endDate.slice(0, 10)}
                </span>
              ) : null}
            </span>
            {overviewMilestone && overviewCountdown ? (
              <span className="inline-flex items-center gap-1.5">
                <CalendarClockIcon className="size-3.5" strokeWidth={1.6} />
                <StatusDot
                  tone={overviewCountdown.urgent ? "danger" : "info"}
                  label={`${overviewMilestone.title} · ${overviewCountdown.label}`}
                />
              </span>
            ) : null}
            {telemetryMode ? (
              <span className="text-ink-tertiary">
                {selectedCourse.courseId} · {selectedCourse.memoryPoolId}
              </span>
            ) : null}
            <span
              data-testid="course-progress"
              className="font-medium tabular-nums text-ink-primary"
            >
              {selectedCourseProgress.completed} /{" "}
              {selectedCourseProgress.total} {selectedCourseProgress.total === 1 ? "chapter" : "chapters"} done
            </span>
            <ProgressBar
              label="Course completion"
              value={
                selectedCourseProgress.total > 0
                  ? (selectedCourseProgress.completed /
                      selectedCourseProgress.total) *
                    100
                  : 0
              }
              className="h-1 w-28 sm:w-40"
            />
            <span
              data-testid="course-concepts"
              className="tabular-nums text-ink-tertiary"
            >
              {extractedChapterCount} of {selectedCourseChapters.length}{" "}
              chapters have concepts extracted
            </span>
            {pendingOutlineCount > 0 && (
              <StatusDot tone="warning" label={`${pendingOutlineCount} chapter${pendingOutlineCount === 1 ? " has" : "s have"} new outline content`} />
            )}
          </div>
        </header>

        {/* Current chapter band: one action, no second copy of the row. */}
        <section
          data-testid="course-current-chapter"
          className="flex flex-col gap-2 border-b border-border-subtle pb-4"
        >
          {selectedCurrentChapter ? (
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs text-ink-tertiary">Current chapter</p>
                <p className="break-words text-base font-medium text-ink-primary">
                  {selectedCurrentChapter.title}
                </p>
                {coveredPromptChapter?.chapterId ===
                  selectedCurrentChapter.chapterId ? (
                  <p
                    data-testid="lecture-covered-prompt"
                    className="mt-0.5 text-xs text-ink-secondary"
                  >
                    Lecture covered — mark done when you are satisfied.
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={jumpToCurrentChapter}
                >
                  Locate
                </Button>
                {resumableSession(selectedCurrentChapter.chapterId) ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="current-chapter-continue"
                    onClick={() => {
                      const session = resumableSession(
                        selectedCurrentChapter.chapterId,
                      );
                      if (session) handleContinueSession(session.id);
                    }}
                  >
                    <PlayIcon className="size-3.5" />
                    Continue
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="current-chapter-study"
                    disabled={Boolean(startingChapterId)}
                    onClick={() =>
                      void handleStudyChapter(
                        selectedCourse,
                        selectedCurrentChapter,
                      )
                    }
                  >
                    <PlayIcon className="size-3.5" />
                    Study
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="current-chapter-practice"
                  disabled={Boolean(startingChapterId)}
                  onClick={() =>
                    void handlePracticeChapter(
                      selectedCourse,
                      selectedCurrentChapter,
                    )
                  }
                >
                  Practice
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="current-chapter-mark-done"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void toggleComplete(selectedCourse, selectedCurrentChapter)
                  }
                >
                  <CheckCircle2Icon className="size-3.5" />
                  Mark done
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="current-chapter-complete-next"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void completeAndAdvance(
                      selectedCourse,
                      selectedCurrentChapter,
                    )
                  }
                >
                  <CheckCircle2Icon className="size-3.5" />
                  Complete &amp; Next
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs text-ink-tertiary">Current chapter</p>
                <p
                  data-testid="current-chapter-next"
                  className="text-sm text-ink-secondary"
                >
                  {allDone
                    ? "No current chapter set — all chapters are done."
                    : currentReferences
                      ? `No current chapter set — next: ${currentReferences.title}`
                      : "No current chapter set — add a chapter to begin."}
                </p>
                {coveredPromptChapter ? (
                  <p
                    data-testid="lecture-covered-prompt"
                    className="mt-0.5 text-xs text-ink-secondary"
                  >
                    Lecture covered — mark done when you are satisfied.
                  </p>
                ) : null}
              </div>
              {currentReferences ? (
                <Button
                  type="button"
                  size="sm"
                  data-testid="course-start-first-chapter"
                  disabled={busyAction !== null}
                  onClick={() => void startFirstChapter(selectedCourse)}
                >
                  <CornerDownRightIcon className="size-3.5" />
                  Make current
                </Button>
              ) : null}
            </div>
          )}
        </section>

        <nav
          aria-label="Course sections"
          className="flex flex-wrap items-center gap-1 border-b border-border-subtle"
        >
          {DETAIL_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = detailTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`course-tab-${tab.id}`}
                aria-current={active ? "page" : undefined}
                onClick={() => setDetailTab(tab.id)}
                className={cn(
                  "flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors",
                  active
                    ? "border-[var(--lh-accent)] text-ink-primary"
                    : "border-transparent text-ink-secondary hover:text-ink-primary",
                )}
              >
                <Icon className="size-3.5" />
                {tab.label}
              </button>
            );
          })}
        </nav>

        {detailTab === "outline" && (
          <div className="flex flex-col gap-3" data-testid="course-outline-tab">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="course-add-chapter"
                  onClick={() => setAddingChapter((prev) => !prev)}
                >
                  <PlusIcon className="size-3.5" />
                  Add chapter
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="course-revise-append"
                  onClick={() => void openReviseOutline("append")}
                >
                  Append outline
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="course-revise-replace"
                  onClick={() => void openReviseOutline("replace")}
                >
                  Revise outline
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div
                  role="group"
                  aria-label="Filter chapters"
                  className="inline-flex items-center gap-0.5 rounded-control border border-border-subtle bg-surface-subtle p-0.5"
                >
                  {filterOptions.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      data-testid={`course-filter-${option.id}`}
                      aria-pressed={chapterFilter === option.id}
                      onClick={() => setChapterFilter(option.id)}
                      className={cn(
                        "rounded-control px-2 py-1 text-xs transition-colors",
                        chapterFilter === option.id
                          ? "bg-surface-elevated font-medium text-ink-primary"
                          : "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
                      )}
                    >
                      {option.label}
                      {option.count !== undefined ? (
                        <span className="ml-1 tabular-nums text-ink-tertiary">
                          {option.count}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
                {chapterFilter === "all" && completedChapters.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="course-toggle-completed"
                    aria-pressed={showCompleted}
                    onClick={toggleShowCompleted}
                  >
                    {showCompleted ? "Hide" : "Show"} completed (
                    {completedChapters.length})
                  </Button>
                )}
              </div>
            </div>

            {selectableChapters.length > 0 || hasBatchActivity ? (
              <div
                data-testid="batch-materialize-toolbar"
                className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border-subtle bg-surface-subtle px-3 py-2"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-secondary">
                  <span className="font-medium text-ink-primary">
                    Batch materialize
                  </span>
                  {batchMaterialize.total > 0 ? (
                    <span
                      data-testid="batch-materialize-progress"
                      role="status"
                      className="tabular-nums"
                    >
                      {batchMaterialize.running
                        ? `Extracting ${Math.min(
                            batchMaterialize.completed + 1,
                            batchMaterialize.total,
                          )}/${batchMaterialize.total}${
                            currentBatchChapter
                              ? `: ${currentBatchChapter.title}`
                              : ""
                          }`
                        : batchMaterialize.failureMessage
                          ? `Stopped after ${batchMaterialize.completed}/${batchMaterialize.total}`
                          : `Finished ${batchMaterialize.completed}/${batchMaterialize.total}`}
                    </span>
                  ) : (
                    <span className="text-ink-tertiary">
                      Select chapter checkboxes; Shift-click selects a range.
                      Each chapter uses its key points with the LLM parser, in
                      order.
                    </span>
                  )}
                  {batchMaterialize.failureMessage ? (
                    <span
                      role="alert"
                      data-testid="batch-materialize-error"
                      className="break-words text-danger-fg"
                    >
                      {batchMaterialize.failureMessage}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    data-testid="batch-materialize-selected-count"
                    className="text-xs tabular-nums text-ink-tertiary"
                  >
                    {selectedMaterializeCount} selected
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid="batch-materialize-clear"
                    disabled={
                      selectedMaterializeCount === 0 ||
                      materializing ||
                      batchMaterialize.running
                    }
                    onClick={clearMaterializeSelection}
                  >
                    Clear
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    data-testid="batch-materialize-submit"
                    disabled={
                      selectedMaterializeCount === 0 ||
                      materializing ||
                      batchMaterialize.running
                    }
                    onClick={() => void handleMaterializeSelected()}
                  >
                    Materialize selected ({selectedMaterializeCount})
                  </Button>
                </div>
              </div>
            ) : null}

            {addingChapter && (
              <form
                data-testid="course-add-chapter-form"
                className="flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3 sm:flex-row sm:items-end"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addChapter(selectedCourse.courseId);
                }}
              >
                <label className="flex-1 text-xs text-muted-foreground">
                  Chapter title
                  <input
                    type="text"
                    value={newChapterTitle}
                    onChange={(event) => setNewChapterTitle(event.target.value)}
                    placeholder="Mathematical Expectation"
                    className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
                  />
                </label>
                <label className="w-full text-xs text-muted-foreground sm:w-56">
                  Group (optional)
                  <input
                    type="text"
                    value={newChapterGroup}
                    onChange={(event) => setNewChapterGroup(event.target.value)}
                    placeholder="Module 1"
                    className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
                  />
                </label>
                <Button
                  type="submit"
                  size="sm"
                  disabled={!newChapterTitle.trim()}
                >
                  Add
                </Button>
              </form>
            )}

            {selectedCourseChapters.length === 0 ? (
              <div className="rounded-card border border-dashed border-border-subtle bg-surface-elevated p-6 text-center text-xs text-muted-foreground">
                This course has no chapters yet. Add one, or revise the outline
                from a syllabus.
              </div>
            ) : (
              <>
                {selectedCourseChapters.length >= 12 && (
                  <nav
                    aria-label="Chapter index"
                    data-testid="chapter-spine"
                    className="flex flex-col gap-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-tertiary">
                      <span>Chapter index</span>
                      <span className="tabular-nums">
                        {selectedCourseProgress.completed} done ·{" "}
                        {overdueCount} overdue
                      </span>
                    </div>
                    <div className="flex items-center gap-0.5 overflow-x-auto rounded-control border border-border-subtle bg-surface-subtle px-1.5 py-1.5">
                      {selectedCourseChapters.map((chapter) => {
                        const state =
                          chapterStates.get(chapter.chapterId) ??
                          displayChapterState(chapter);
                        const isCurrent =
                          selectedCurrentChapter?.chapterId ===
                          chapter.chapterId;
                        return (
                          <button
                            key={chapter.chapterId}
                            type="button"
                            data-testid={`chapter-spine-${chapter.chapterId}`}
                            data-state={state.state}
                            data-overdue={state.overdue ? "true" : undefined}
                            aria-label={`Jump to chapter ${chapter.order}: ${chapter.title} (${state.label}${state.overdue ? `, ${state.overdueDays}d overdue` : ""})`}
                            title={`${chapter.order}. ${chapter.title} — ${state.label}${state.overdue ? ` (${state.overdueDays}d overdue)` : ""}`}
                            onClick={() => jumpToChapter(chapter.chapterId)}
                            className={cn(
                              "flex h-7 w-2.5 shrink-0 items-center justify-center rounded-control hover:bg-surface-hover",
                              isCurrent &&
                                "bg-surface-elevated ring-1 ring-accent-border",
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className="flex h-4 w-1.5 flex-col items-center gap-0.5"
                            >
                              <span
                                className={cn(
                                  "w-1.5 flex-1 rounded-full",
                                  tickClassFor(state),
                                )}
                              />
                              {state.overdue ? (
                                <span className="h-0.5 w-1.5 rounded-full bg-danger-fg" />
                              ) : null}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </nav>
                )}
                {visibleGroups.length === 0 ? (
                  <div
                    data-testid="course-filter-empty"
                    className="flex flex-wrap items-center justify-between gap-2 border-y border-border-subtle py-4 text-xs text-muted-foreground"
                  >
                    <span>No chapters match this filter.</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setChapterFilter("all")}
                    >
                      Show all chapters
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {visibleGroups.map(
                      ({
                        group,
                        groupIndex,
                        chapters: visibleChapters,
                        totalCount,
                        completedCount,
                      }) => {
                        const collapsed = collapsedChapterGroups.has(group.key);
                        return (
                          <section key={group.key} className="flex flex-col">
                            {group.title ? (
                              <h3
                                data-testid={`workspace-chapter-group-${groupIndex}`}
                                className="sticky top-0 z-10 border-b border-border-subtle bg-surface-canvas py-2 text-xs font-medium text-ink-tertiary"
                              >
                                <button
                                  type="button"
                                  aria-expanded={!collapsed}
                                  data-testid={`workspace-chapter-group-toggle-${groupIndex}`}
                                  onClick={() => toggleChapterGroup(group.key)}
                                  className="flex w-full items-center gap-2 text-left"
                                >
                                  <ChevronDownIcon
                                    className={cn(
                                      "size-3.5 shrink-0 text-muted-foreground transition-transform",
                                      collapsed && "-rotate-90",
                                    )}
                                  />
                                  <span className="min-w-0 flex-1 truncate">
                                    {group.title}
                                  </span>
                                  <span className="shrink-0 tabular-nums normal-case tracking-normal">
                                    {chapterFilter === "all"
                                      ? `${totalCount} ${totalCount === 1 ? "chapter" : "chapters"}${completedCount > 0 ? ` · ${completedCount} done` : ""}`
                                      : `${visibleChapters.length} of ${totalCount} chapters`}
                                  </span>
                                </button>
                              </h3>
                            ) : null}
                            {!collapsed && (
                              <ol
                                className={cn(
                                  "flex flex-col",
                                  !group.title &&
                                    "border-t border-border-subtle",
                                )}
                              >
                                {visibleChapters.map((chapter) =>
                                  renderRow(selectedCourse, chapter),
                                )}
                              </ol>
                            )}
                          </section>
                        );
                      },
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {detailTab === "assignments" && (
          <CourseAssignments
            course={selectedCourse}
            chapters={selectedCourseChapters}
            onChanged={() => refreshWorkspace(true)}
            onOpenMaterials={() => setDetailTab("materials")}
          />
        )}

        {detailTab === "materials" && (
          <CourseMaterials
            course={selectedCourse}
            onSave={(patch) =>
              updateCourseFields(selectedCourse.courseId, patch)
            }
          />
        )}

        {detailTab === "research" && (
          <CourseResearchWorkspace
            key={selectedCourse.courseId}
            courseId={selectedCourse.courseId}
            onChanged={() => void refreshWorkspace(true)}
            onOpenChapter={(chapterId) => {
              void refreshWorkspace(true).then(() => {
                setDetailTab("outline");
                setChapterFilter("all");
                jumpToChapter(chapterId);
              });
            }}
          />
        )}

        {detailTab === "sessions" && (
          <div
            data-testid="course-sessions-tab"
            className="flex flex-col gap-2"
          >
            {courseSessions.length === 0 ? (
              <div className="rounded-card border border-border-subtle bg-surface-elevated p-6 text-center text-xs text-muted-foreground">
                No sessions belong to this course yet. Start one from a chapter
                in the outline.
              </div>
            ) : (
              <ul className="flex flex-col divide-y divide-border-subtle">
                {courseSessions.map((session) => {
                  const chapter = session.learningContext?.chapterId
                    ? selectedCourseChapters.find(
                        (candidate) =>
                          candidate.chapterId ===
                          session.learningContext?.chapterId,
                      )
                    : undefined;
                  const chapterRemoved =
                    Boolean(session.learningContext?.chapterId) && !chapter;
                  return (
                    <li
                      key={session.id}
                      data-testid={`course-session-${session.id}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-ink-primary">
                          {session.title}
                        </p>
                        <p className="truncate text-xs text-ink-tertiary">
                          {session.kind === "practice"
                            ? "Practice"
                            : "Teaching"}
                          {" · "}
                          {chapter
                            ? chapter.title
                            : chapterRemoved
                              ? "Original chapter removed"
                              : "Whole course"}
                          {" · "}
                          <span className="tabular-nums">
                            {session.updatedAt.slice(0, 10)}
                          </span>
                        </p>
                      </div>
                      {session.completedAt ? (
                        <StatusDot tone="success" label="Finished" />
                      ) : (
                        <StatusDot tone="info" label="Open" />
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`course-session-open-${session.id}`}
                        onClick={() => handleContinueSession(session.id)}
                      >
                        {session.completedAt ? "Open" : "Continue"}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {detailTab === "knowledge" && (
          <div
            data-testid="course-knowledge-tab"
            className="flex flex-col gap-3"
          >
            <div className="flex flex-col items-start gap-3 rounded-card border border-border-subtle bg-surface-elevated p-6">
              <p className="text-sm text-ink-primary">
                {selectedCourseChapters.reduce(
                  (total, chapter) => total + chapter.nodeIds.length,
                  0,
                )}{" "}
                concepts are linked to this course&apos;s chapters.
              </p>
              <Button asChild size="sm" variant="outline">
                <Link
                  href={`/graph?course=${encodeURIComponent(selectedCourse.courseId)}`}
                >
                  <NetworkIcon className="size-3.5" />
                  Open the graph
                </Link>
              </Button>
            </div>
            <WholeCourseDiagnostic
              courseId={selectedCourse.courseId}
              embedded
              configured={configured && !zeroKeys}
              onOpenSetup={() => setSetupOpen(true)}
              onOpenSession={(session) => {
                if (
                  session.openingPrompt &&
                  !stashOpeningPrompt(
                    session.chatId,
                    session.openingPrompt,
                    false,
                  )
                ) {
                  setNotice(OPENING_PROMPT_FAILURE);
                  return;
                }
                router.push(`/chat/${session.chatId}`);
              }}
            />
          </div>
        )}
      </section>

      {pendingDelete && (
        <div
          role="dialog"
          aria-modal="true"
          data-testid="chapter-delete-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
        >
          <div className="w-full max-w-md rounded-overlay border border-border-subtle bg-card p-5">
            <h2 className="font-title text-lg tracking-tight text-foreground">
              Delete “{pendingDelete.title}”?
            </h2>
            <p className="mt-1.5 text-xs text-muted-foreground">
              This removes the chapter from the outline. Graph concepts, past
              sessions and events are kept.
            </p>
            {(pendingDeleteReferences.milestones.length > 0 ||
              pendingDeleteReferences.prerequisites.length > 0 ||
              pendingDeleteReferences.isCurrent) && (
              <div className="mt-3 rounded-card border border-warning-border bg-warning-subtle p-3 text-xs text-foreground">
                <p className="font-medium">These references will be removed:</p>
                <ul className="mt-1 list-disc pl-4">
                  {pendingDeleteReferences.isCurrent && (
                    <li>It is the current chapter</li>
                  )}
                  {pendingDeleteReferences.milestones.map((milestone) => (
                    <li key={milestone.milestoneId}>
                      Milestone “{milestone.title}” no longer lists it
                    </li>
                  ))}
                  {pendingDeleteReferences.prerequisites.map((chapter) => (
                    <li key={chapter.chapterId}>
                      “{chapter.title}” no longer requires it
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setDeleteArmed(false);
                  setPendingDelete(null);
                }}
              >
                Cancel
              </Button>
              {!deleteArmed ? (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  data-testid="chapter-delete-armed"
                  onClick={() => setDeleteArmed(true)}
                >
                  Delete chapter
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  data-testid="chapter-delete-confirm"
                  disabled={busyAction !== null}
                  onClick={() => void confirmDeleteChapter()}
                >
                  Confirm delete
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <CoursesOutlineRevise model={model} />
    </>
  );
}
