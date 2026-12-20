"use client";

import { StatusDot } from "@/components/ui/badge";
import { TodayLink } from "./BriefLink";
import type { LessonGap } from "./types";

function validGaps(gaps: LessonGap[] | undefined): LessonGap[] {
  if (!Array.isArray(gaps)) return [];
  return gaps.flatMap((gap) => {
    if (!gap || typeof gap !== "object") return [];
    const chatId = typeof gap.chatId === "string" ? gap.chatId.trim() : "";
    if (!chatId) return [];
    const title =
      typeof gap.title === "string" && gap.title.trim()
        ? gap.title.trim()
        : "Completed lesson";
    const courseId =
      typeof gap.courseId === "string" ? gap.courseId.trim() : "";
    const nodeId = typeof gap.nodeId === "string" ? gap.nodeId.trim() : "";
    return [{ chatId, title, courseId, nodeId }];
  });
}

/**
 * Compact prompt to revisit a failed same-day lesson in its existing
 * completed chat. It never schedules a new task, budget, repair, or event.
 */
export function LessonGaps({
  lessonGaps,
  courseName,
}: {
  lessonGaps?: LessonGap[];
  courseName: (courseId?: string) => string;
}) {
  const gaps = validGaps(lessonGaps);
  if (gaps.length === 0) return null;

  return (
    <section
      data-testid="today-lesson-gaps"
      aria-labelledby="today-lesson-gaps-heading"
      className="min-w-0 border-t border-border-subtle pt-5"
    >
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="today-lesson-gaps-heading"
          className="text-base font-semibold text-ink-primary"
        >
          Revisit today&apos;s lesson
        </h2>
        <StatusDot tone="warning" label={`${gaps.length} needs another pass`} />
      </div>
      <p className="text-sm leading-relaxed text-ink-secondary">
        A teach check from today did not pass yet. Revisit it in that completed
        session — no new task or repair was scheduled.
      </p>
      <ul
        data-testid="today-lesson-gaps-list"
        className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle"
      >
        {gaps.map((gap) => (
          <li
            key={`${gap.chatId}:${gap.nodeId}`}
            data-testid={`today-lesson-gap-${gap.chatId}`}
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5"
          >
            <div className="min-w-0 flex-1 basis-48">
              <p className="break-words text-sm font-medium leading-snug text-ink-primary">
                {gap.title}
              </p>
              <p className="break-words text-xs leading-4 text-ink-secondary">
                {gap.courseId ? courseName(gap.courseId) : "Core progression"}
                {" · Teach check not passed yet"}
              </p>
            </div>
            <TodayLink
              href={`/chat/${encodeURIComponent(gap.chatId)}`}
              data-testid={`today-lesson-gap-link-${gap.chatId}`}
              className="inline-flex h-7 shrink-0 items-center rounded-control px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
            >
              Revisit session
            </TodayLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
