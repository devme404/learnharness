"use client";

import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  EllipsisIcon,
  PencilIcon,
  PlayIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { StatusDot } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { deriveChapterState } from "@/src/core";
import type { CourseScope, NaturalChapter } from "@/src/core";
import {
  canMaterializeChapter,
  chapterStatusBadge,
  chapterTone,
  formatCountdown,
  type CoursesWorkspaceModel,
} from "@/components/workspace/use-courses-workspace";

export function displayChapterState(
  chapter: NaturalChapter,
  todayIso: string,
): ReturnType<typeof deriveChapterState> {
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
}

export function tickClassFor(
  state: ReturnType<typeof deriveChapterState>,
): string {
  if (state.completed) return "bg-success-fg";
  if (state.state === "lecture_covered") return "bg-info-fg";
  if (state.state === "concepts_ready") return "bg-ink-secondary";
  if (state.state === "skipped") return "bg-border-strong";
  return "bg-border-strong";
}

function stateToneFor(
  state: ReturnType<typeof deriveChapterState>,
): "success" | "info" | "neutral" {
  if (state.completed) return "success";
  if (state.state === "lecture_covered") return "info";
  return "neutral";
}

export interface CoursesChapterRowProps {
  model: CoursesWorkspaceModel;
  course: CourseScope;
  chapter: NaturalChapter;
  state: ReturnType<typeof deriveChapterState>;
  actionsOpen: boolean;
  onToggleActions: (chapterId: string) => void;
  onCloseActions: () => void;
  onRequestDelete: (chapter: NaturalChapter) => void;
}

export function CoursesChapterRow({
  model,
  course,
  chapter,
  state,
  actionsOpen,
  onToggleActions,
  onCloseActions,
  onRequestDelete,
}: CoursesChapterRowProps) {
  const {
    telemetryMode,
    todayIso,
    selectedCourseChapters,
    chapterProgress,
    selectedCurrentChapter,
    locatedChapterId,
    resumableSession,
    handlePracticeChapter,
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
    moveChapter,
    setCurrentChapter,
    toggleComplete,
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
    batchMaterialize,
  } = model;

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
      data-testid={`workspace-chapter-${chapter.chapterId}`}
      data-current={isCurrent ? "true" : undefined}
      data-state={state.state}
      data-overdue={state.overdue ? "true" : undefined}
      data-located={isLocated ? "true" : undefined}
      className={cn(
        "group scroll-mt-20 border-b border-border-subtle transition-colors hover:bg-surface-hover",
        isCurrent && "border-l-2 border-l-accent-solid bg-surface-elevated",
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
                <StatusDot
                  tone="warning"
                  label={`${chapter.outlineUnmappedKeyPoints!.length} new outline point${chapter.outlineUnmappedKeyPoints!.length === 1 ? " needs" : "s need"} concept extraction`}
                />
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
                  <span
                    data-testid={`chapter-undercovered-${chapter.chapterId}`}
                  >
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
            onClick={() => onToggleActions(chapter.chapterId)}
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
              onCloseActions();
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
            onClick={() => onRequestDelete(chapter)}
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
              {chapter.outlineUnmappedKeyPoints?.length
                ? "Prefilled with new outline points that still need concept extraction."
                : "Prefilled from the imported syllabus outline."}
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
}
