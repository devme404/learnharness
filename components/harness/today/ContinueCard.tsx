"use client";

import type { TodayContinueCandidate } from "@/src/core";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { TodayLink } from "./BriefLink";
import { chapterHref, courseHref, formatLastActive } from "./format";

export function ContinueCard({
  chat,
  courseName,
  chapterName,
  nowMs,
}: {
  chat: TodayContinueCandidate & { title?: string; updatedAt: string };
  courseName: string;
  chapterName: string | null;
  nowMs?: number;
}) {
  const pendingQuestion = chat.pendingQuestion === true;
  const statusLabel = pendingQuestion
    ? "Unanswered check waiting"
    : "Problem in progress";
  const lastActive = formatLastActive(chat.updatedAt, nowMs);
  const courseId = chat.learningContext?.courseId;
  const chapterId = chat.learningContext?.chapterId;
  const contextLine = [courseName, chapterName].filter(Boolean).join(" · ");
  const openHref =
    courseId && chapterId
      ? chapterHref(courseId, chapterId)
      : courseId
        ? courseHref(courseId)
        : null;

  return (
    <section
      data-testid="today-continue-card"
      data-variant="primary"
      aria-labelledby="today-continue-title"
      className="min-w-0 rounded-card border border-accent-border bg-accent-subtle p-6 sm:p-7"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-2 text-xs font-semibold text-accent-ink">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-accent-solid"
          />
          Continue
        </span>
        <StatusDot
          tone={pendingQuestion ? "warning" : "info"}
          label={statusLabel}
        />
      </div>
      <h2
        id="today-continue-title"
        className="mt-3 min-w-0 text-2xl font-semibold leading-tight tracking-tight text-ink-primary sm:text-3xl"
      >
        {chat.title?.trim() || "Untitled session"}
      </h2>
      {contextLine && (
        <p className="mt-2 min-w-0 text-sm leading-relaxed text-ink-secondary">
          {contextLine}
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-accent-border pt-4">
        {lastActive ? (
          <p className="text-xs tabular-nums text-ink-secondary">{lastActive}</p>
        ) : (
          <span />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild size="default">
            <TodayLink
              href={`/chat/${encodeURIComponent(chat.id)}`}
              data-testid="today-continue-return"
            >
              Return to question
            </TodayLink>
          </Button>
          {openHref && (
            <Button asChild size="sm" variant="ghost">
              <TodayLink
                href={openHref}
                data-testid="today-continue-chapter"
                className="text-ink-secondary hover:text-ink-primary"
              >
                {courseId && chapterId ? "Open chapter" : "Open course"}
              </TodayLink>
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
