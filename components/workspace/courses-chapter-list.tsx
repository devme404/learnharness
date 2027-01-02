"use client";

import { useState } from "react";
import { BookOpenIcon, ChevronDownIcon, PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { NaturalChapter } from "@/src/core";
import {
  canMaterializeChapter,
  formatCountdown,
  type ChapterFilter,
  type CoursesWorkspaceModel,
} from "@/components/workspace/use-courses-workspace";
import { CoursesOutlineRevise } from "@/components/workspace/courses-outline-revise";
import { CoursesCourseHeader } from "@/components/workspace/courses-course-header";
import {
  CoursesChapterRow,
  displayChapterState,
  tickClassFor,
} from "@/components/workspace/courses-chapter-row";
import { CoursesDetailTabs } from "@/components/workspace/courses-detail-tabs";

export function CoursesChapterList({
  model,
}: {
  model: CoursesWorkspaceModel;
}) {
  const {
    setActiveTab,
    detailTab,
    courses,
    curriculum,
    selectedCourse,
    notFoundCourseId,
    notFoundChapterId,
    todayIso,
    selectedCourseChapters,
    selectedCourseGroups,
    selectedCourseMilestones,
    selectedCourseNextMilestone,
    selectedCourseProgress,
    selectedCurrentChapter,
    selectedFirstIncomplete,
    loading,
    busyAction,
    addingChapter,
    setAddingChapter,
    newChapterTitle,
    setNewChapterTitle,
    newChapterGroup,
    setNewChapterGroup,
    addChapter,
    jumpToChapter,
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
    materializing,
    selectedMaterializeIds,
    clearMaterializeSelection,
    batchMaterialize,
    handleMaterializeSelected,
    openReviseOutline,
  } = model;

  const [deleteArmed, setDeleteArmed] = useState(false);
  const [rowActionsId, setRowActionsId] = useState<string | null>(null);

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
  const pendingOutlineCount = selectedCourseChapters.filter(
    (chapter) => chapter.outlineUnmappedKeyPoints?.length,
  ).length;
  const chapterStates = new Map(
    selectedCourseChapters.map((chapter) => [
      chapter.chapterId,
      displayChapterState(chapter, todayIso),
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

        <CoursesCourseHeader
          model={model}
          selectedCourse={selectedCourse}
          extractedChapterCount={extractedChapterCount}
          pendingOutlineCount={pendingOutlineCount}
          overviewMilestone={overviewMilestone}
          overviewCountdown={overviewCountdown}
          allDone={allDone}
          currentReferences={currentReferences}
          coveredPromptChapter={coveredPromptChapter}
        />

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
                        {selectedCourseProgress.completed} done · {overdueCount}{" "}
                        overdue
                      </span>
                    </div>
                    <div className="flex items-center gap-0.5 overflow-x-auto rounded-control border border-border-subtle bg-surface-subtle px-1.5 py-1.5">
                      {selectedCourseChapters.map((chapter) => {
                        const state =
                          chapterStates.get(chapter.chapterId) ??
                          displayChapterState(chapter, todayIso);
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
                                {visibleChapters.map((chapter) => (
                                  <CoursesChapterRow
                                    key={chapter.chapterId}
                                    model={model}
                                    course={selectedCourse}
                                    chapter={chapter}
                                    state={
                                      chapterStates.get(chapter.chapterId) ??
                                      displayChapterState(chapter, todayIso)
                                    }
                                    actionsOpen={
                                      rowActionsId === chapter.chapterId
                                    }
                                    onToggleActions={(chapterId) =>
                                      setRowActionsId((current) =>
                                        current === chapterId
                                          ? null
                                          : chapterId,
                                      )
                                    }
                                    onCloseActions={() => setRowActionsId(null)}
                                    onRequestDelete={(target) => {
                                      setDeleteArmed(false);
                                      setPendingDelete(target);
                                    }}
                                  />
                                ))}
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

        <CoursesDetailTabs model={model} selectedCourse={selectedCourse} />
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
