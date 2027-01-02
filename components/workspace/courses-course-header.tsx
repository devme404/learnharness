"use client";

import {
  CalendarClockIcon,
  CheckCircle2Icon,
  ClipboardListIcon,
  CornerDownRightIcon,
  FlaskConicalIcon,
  FolderOpenIcon,
  ListChecksIcon,
  NetworkIcon,
  PlayIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { courseDisplayTitle, courseLearningMode } from "@/src/core";
import type { CourseScope, NaturalChapter } from "@/src/core";
import {
  formatCountdown,
  humanizeId,
  type CoursesWorkspaceModel,
} from "@/components/workspace/use-courses-workspace";

export const DETAIL_TABS = [
  { id: "outline", label: "Outline", icon: ListChecksIcon },
  { id: "assignments", label: "Assignments", icon: ClipboardListIcon },
  { id: "materials", label: "Materials", icon: FolderOpenIcon },
  { id: "sessions", label: "Sessions", icon: CornerDownRightIcon },
  { id: "knowledge", label: "Knowledge", icon: NetworkIcon },
  { id: "research", label: "Research", icon: FlaskConicalIcon },
] as const;

export interface CoursesCourseHeaderProps {
  model: CoursesWorkspaceModel;
  selectedCourse: CourseScope;
  extractedChapterCount: number;
  pendingOutlineCount: number;
  overviewMilestone: CoursesWorkspaceModel["selectedCourseNextMilestone"];
  overviewCountdown: ReturnType<typeof formatCountdown> | null;
  allDone: boolean;
  currentReferences: NaturalChapter | null;
  coveredPromptChapter: NaturalChapter | null;
}

export function CoursesCourseHeader({
  model,
  selectedCourse,
  extractedChapterCount,
  pendingOutlineCount,
  overviewMilestone,
  overviewCountdown,
  allDone,
  currentReferences,
  coveredPromptChapter,
}: CoursesCourseHeaderProps) {
  const {
    telemetryMode,
    detailTab,
    setDetailTab,
    selectedTerm,
    selectedCourseChapters,
    selectedCourseProgress,
    selectedCurrentChapter,
    resumableSession,
    handleContinueSession,
    handlePracticeChapter,
    busyAction,
    startingChapterId,
    handleStudyChapter,
    startFirstChapter,
    jumpToCurrentChapter,
    toggleComplete,
    completeAndAdvance,
  } = model;

  return (
    <>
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
            {selectedCourseProgress.completed} / {selectedCourseProgress.total}{" "}
            {selectedCourseProgress.total === 1 ? "chapter" : "chapters"} done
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
            {extractedChapterCount} of {selectedCourseChapters.length} chapters
            have concepts extracted
          </span>
          {pendingOutlineCount > 0 && (
            <StatusDot
              tone="warning"
              label={`${pendingOutlineCount} chapter${pendingOutlineCount === 1 ? " has" : "s have"} new outline content`}
            />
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
    </>
  );
}
