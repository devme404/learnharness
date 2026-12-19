"use client";

import type { QueueItem } from "@/src/core";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { TodayLink } from "./BriefLink";
import {
  actionTone,
  chapterHref,
  courseHref,
  formatActionLabel,
  formatHumanReason,
  formatStudyBlockCount,
  isReviewItem,
} from "./format";
import { cn } from "@/lib/utils";

export function AgendaList({
  items,
  startIndex,
  courseName,
  chapterName,
  telemetry,
  onStartItem,
}: {
  items: QueueItem[];
  startIndex: number;
  courseName: (courseId?: string) => string;
  chapterName: (chapterId?: string) => string | null;
  telemetry: boolean;
  onStartItem?: (item: QueueItem) => void;
}) {
  if (items.length === 0) return null;
  const remainingMinutes = items.reduce(
    (total, item) => total + item.estimatedMinutes,
    0,
  );

  return (
    <section data-testid="today-queue-list" className="min-w-0">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2 border-b border-border-subtle pb-2">
        <h2 className="text-sm font-semibold text-ink-primary">Then</h2>
        <span className="text-xs tabular-nums text-ink-tertiary">
          {items.length} item{items.length === 1 ? "" : "s"} · ~{remainingMinutes}{" "}
          min
        </span>
      </div>
      <ol className="divide-y divide-border-subtle border-b border-border-subtle">
        {items.map((item, index) => {
          const review = isReviewItem(item);
          const actionLabel = formatActionLabel(item);
          const studyBlockCount = formatStudyBlockCount(item);
          const course = item.courseId ? courseName(item.courseId) : "Core progression";
          const chapter = item.chapterId ? chapterName(item.chapterId) : null;
          const contextLine = [course, chapter].filter(Boolean).join(" · ");
          const href =
            item.courseId && item.chapterId
              ? chapterHref(item.courseId, item.chapterId)
              : item.courseId
                ? courseHref(item.courseId)
                : null;
          const reason = item.reasons[0] ? formatHumanReason(item.reasons[0]) : null;
          const tickTone = review
            ? "bg-accent-solid"
            : item.actionKind === "new_encode"
              ? "bg-success-fg"
              : item.actionKind === "micro_repair" || item.actionKind === "l2_probe"
                ? "bg-warning-fg"
                : "bg-border-strong";
          return (
            <li
              key={item.itemId}
              data-testid={`today-queue-item-${item.nodeId}`}
              data-review={review ? "true" : undefined}
            >
              <div className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 pr-1 transition-colors hover:bg-surface-hover">
                <div className="flex min-h-7 w-7 shrink-0 items-center gap-1 self-stretch" aria-hidden="true">
                  <span className="w-4 text-right text-xs tabular-nums text-ink-tertiary">
                    {index + startIndex}
                  </span>
                  <span
                    className={cn("h-5 w-px shrink-0 self-center", tickTone)}
                  />
                </div>
                <div className="min-w-0 flex-1 basis-48">
                  <div className="flex min-w-0 items-center gap-2">
                    {item.slot?.start && (
                      <span className="shrink-0 text-xs tabular-nums text-ink-tertiary">
                        {item.slot.start}
                      </span>
                    )}
                    <span className="truncate text-base font-medium leading-5 text-ink-primary">
                      {item.title}
                    </span>
                    <StatusDot
                      tone={actionTone(item.actionKind)}
                      label={actionLabel}
                      className="shrink-0"
                    />
                  </div>
                  <p className="min-w-0 truncate text-xs leading-4 text-ink-secondary">
                    {contextLine}
                    {review && reason ? ` · ${reason}` : ""}
                    {telemetry
                      ? ` · ${item.nodeId} · R=${Math.round(item.retrievability * 100)}% · +${item.expectedReadinessGain.toFixed(2)} readiness`
                      : ""}
                  </p>
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  <span className="whitespace-nowrap text-xs tabular-nums text-ink-secondary">
                    ~{item.estimatedMinutes} min
                    {studyBlockCount ? ` · ${studyBlockCount}` : ""}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`today-queue-start-${item.nodeId}`}
                    onClick={() => onStartItem?.(item)}
                  >
                    Start
                  </Button>
                  {href && (
                    <TodayLink
                      href={href}
                      data-testid={`today-queue-chapter-${item.nodeId}`}
                      className="inline-flex h-6 items-center rounded-control px-1.5 text-xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
                    >
                      {item.courseId && item.chapterId ? "Chapter" : "Course"}
                    </TodayLink>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
