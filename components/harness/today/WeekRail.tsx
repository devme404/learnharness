"use client";

import type { CurriculumOverviewData, NaturalChapter, Milestone } from "@/src/core";
import { isChapterCompleted } from "@/src/core";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { TodayLink } from "./BriefLink";
import {
  chapterHref,
  chapterPersonalState,
  courseHref,
  dueState,
  learningDayDiff,
  resolveCourseName,
} from "./format";
import type { TodayResourceStatus } from "./use-today-context";

type WeekItem =
  | {
      kind: "chapter";
      key: string;
      title: string;
      courseId: string;
      courseName: string;
      date: string;
      diff: number;
      chapter: NaturalChapter;
    }
  | {
      kind: "milestone";
      key: string;
      title: string;
      courseId: string;
      courseName: string;
      date: string;
      diff: number;
      milestone: Milestone;
    };

const MAX_VISIBLE = 6;

function buildWeekItems(
  curriculum: CurriculumOverviewData,
  nowMs: number,
): WeekItem[] {
  const items: WeekItem[] = [];
  for (const chapter of curriculum.chapters) {
    if (isChapterCompleted(chapter)) continue;
    const diff = learningDayDiff(chapter.targetDate, nowMs);
    if (diff === null || diff > 7 || !chapter.targetDate) continue;
    items.push({
      kind: "chapter",
      key: `chapter:${chapter.chapterId}`,
      title: chapter.title,
      courseId: chapter.courseId,
      courseName: resolveCourseName(chapter.courseId, undefined, curriculum),
      date: chapter.targetDate,
      diff,
      chapter,
    });
  }
  for (const milestone of curriculum.milestones) {
    const diff = learningDayDiff(milestone.dueDate, nowMs);
    if (diff === null || diff > 7) continue;
    items.push({
      kind: "milestone",
      key: `milestone:${milestone.milestoneId}`,
      title: milestone.title,
      courseId: milestone.courseId,
      courseName: resolveCourseName(milestone.courseId, undefined, curriculum),
      date: milestone.dueDate,
      diff,
      milestone,
    });
  }
  return items.sort((a, b) =>
    a.diff !== b.diff
      ? a.diff - b.diff
      : a.kind !== b.kind
        ? a.kind === "chapter"
          ? -1
          : 1
        : a.title.localeCompare(b.title) || a.key.localeCompare(b.key),
  );
}

export function weekHasItems(
  curriculum: CurriculumOverviewData | null,
  nowMs: number = Date.now(),
): boolean {
  return curriculum ? buildWeekItems(curriculum, nowMs).length > 0 : false;
}

export function WeekRail({
  curriculum,
  status,
  onRetry,
  nowMs = Date.now(),
}: {
  curriculum: CurriculumOverviewData | null;
  status: TodayResourceStatus;
  onRetry?: () => void;
  nowMs?: number;
}) {
  const items = curriculum ? buildWeekItems(curriculum, nowMs) : [];
  if (status === "ready" && curriculum && items.length === 0) return null;
  const visible = items.slice(0, MAX_VISIBLE);
  const hiddenCount = Math.max(0, items.length - visible.length);

  return (
    <section data-testid="today-week-rail" className="py-4 first:pt-0 last:pb-0">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink-primary">This week</h2>
        <TodayLink
          href="/courses"
          className="text-xs text-ink-secondary hover:text-ink-primary"
        >
          Courses
        </TodayLink>
      </div>
      {!curriculum && status === "error" ? (
        <div role="status" className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-ink-secondary">
            Could not load this week&apos;s plan.
          </p>
          {onRetry && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="today-week-retry"
              onClick={onRetry}
            >
              Retry
            </Button>
          )}
        </div>
      ) : !curriculum ? (
        <p className="text-sm text-ink-secondary">Loading this week&apos;s plan…</p>
      ) : items.length === 0 ? (
        <p className="text-sm leading-relaxed text-ink-secondary">
          No dated chapters or milestones in the next 7 days.
        </p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border-subtle">
            {visible.map((item) => {
              const due = dueState(item.date, nowMs);
              const state =
                item.kind === "chapter" ? chapterPersonalState(item.chapter) : null;
              const href =
                item.kind === "chapter"
                  ? chapterHref(item.courseId, item.chapter.chapterId)
                  : courseHref(item.courseId);
              return (
                <li key={item.key}>
                  <TodayLink
                    href={href}
                    data-testid={
                      item.kind === "chapter"
                        ? `today-week-chapter-${item.chapter.chapterId}`
                        : `today-week-milestone-${item.milestone.milestoneId}`
                    }
                    className="block min-h-11 py-2 transition-colors hover:bg-surface-hover"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-ink-primary">
                          {item.title}
                        </p>
                        <p className="truncate text-xs text-ink-secondary">
                          {item.courseName}
                          {item.kind === "milestone" ? " · Milestone" : ""}
                        </p>
                      </div>
                      <span
                        className={
                          due.overdue
                            ? "shrink-0 whitespace-nowrap text-xs font-medium tabular-nums text-danger-fg"
                            : "shrink-0 whitespace-nowrap text-xs tabular-nums text-ink-tertiary"
                        }
                      >
                        {due.label}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                      {state && (
                        <StatusDot tone={state.tone} label={state.label} />
                      )}
                    </div>
                  </TodayLink>
                </li>
              );
            })}
          </ul>
          {hiddenCount > 0 && (
            <TodayLink
              href="/courses"
              className="mt-2 inline-flex text-xs text-ink-secondary hover:text-ink-primary"
            >
              {hiddenCount} more in Courses
            </TodayLink>
          )}
          {status === "error" && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-xs text-ink-secondary">
                Could not refresh this week&apos;s plan.
              </span>
              {onRetry && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="today-week-retry"
                  onClick={onRetry}
                >
                  Retry
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
