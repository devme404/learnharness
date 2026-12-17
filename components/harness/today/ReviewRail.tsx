"use client";

import type { QueueItem } from "@/src/core";
import { Button } from "@/components/ui/button";
import {
  ACTION_LABEL,
  formatReasonList,
  isReviewItem,
} from "./format";

export function ReviewRail({
  items,
  courseName,
  chapterName,
  telemetry,
  onStartItem,
}: {
  items: QueueItem[];
  courseName: (courseId?: string) => string;
  chapterName: (chapterId?: string) => string | null;
  telemetry: boolean;
  onStartItem?: (item: QueueItem) => void;
}) {
  const reviews = items.filter(isReviewItem);

  return (
    <section data-testid="today-review-rail" className="py-4 first:pt-0 last:pb-0">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink-primary">Due reviews</h2>
        {reviews.length > 0 && (
          <span className="text-xs tabular-nums text-ink-tertiary">
            {reviews.length}
          </span>
        )}
      </div>
      {reviews.length === 0 ? (
        <p
          data-testid="today-review-empty"
          className="text-sm leading-relaxed text-ink-secondary"
        >
          No review items in today&apos;s queue.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border-subtle">
          {reviews.map((item) => {
            const context = [
              item.courseId ? courseName(item.courseId) : "Core progression",
              item.chapterId ? chapterName(item.chapterId) : null,
            ]
              .filter(Boolean)
              .join(" · ");
            const reasonLine = telemetry
              ? item.reasons.join(", ")
              : formatReasonList(item.reasons);
            return (
              <li
                key={item.itemId}
                data-testid={`today-review-item-${item.nodeId}`}
                className="py-2.5 first:pt-0 last:pb-0"
              >
                <div className="flex items-start gap-2">
                  <span
                    aria-hidden="true"
                    className="mt-1.5 h-5 w-px shrink-0 bg-accent-border"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm font-medium leading-snug text-ink-primary">
                      {item.title}
                    </p>
                    <p className="break-words text-xs leading-4 text-ink-secondary">
                      {ACTION_LABEL[item.actionKind]}
                      {reasonLine ? ` · ${reasonLine}` : ""}
                    </p>
                    <p className="break-words text-xs leading-4 text-ink-tertiary">
                      {context} · ~{item.estimatedMinutes} min
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`today-review-start-${item.nodeId}`}
                    onClick={() => onStartItem?.(item)}
                  >
                    Start
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
