"use client";

import { BookOpenIcon, PlayIcon } from "lucide-react";
import type { QueueItem } from "@/src/core";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/primitives";
import { TodayLink } from "./BriefLink";
import {
  actionTone,
  formatActionLabel,
  formatHumanReason,
  formatMemoryStrengthLabel,
  formatStudyBlockCount,
} from "./format";

export function TodayHero({
  hero,
  courseName,
  chapterName,
  chapterHrefValue,
  telemetry,
  primary = true,
  onStart,
  onSprintChapter,
}: {
  hero: QueueItem;
  courseName: string;
  chapterName: string | null;
  chapterHrefValue: string | null;
  telemetry: boolean;
  /** When a Continue session is waiting, Up next steps back to a quiet row. */
  primary?: boolean;
  onStart: () => void;
  onSprintChapter?: () => void;
}) {
  const memoryLabel = formatMemoryStrengthLabel(hero);
  const actionLabel = formatActionLabel(hero);
  const studyBlockCount = formatStudyBlockCount(hero);
  const rawMemory = `R=${Math.round(hero.retrievability * 100)}% · +${hero.expectedReadinessGain.toFixed(2)} readiness`;
  const memoryText = telemetry ? `${memoryLabel} · ${rawMemory}` : memoryLabel;
  const hasMemory = hero.retrievability > 0;
  const pct = Math.round(hero.retrievability * 100);
  const reasonLine = telemetry
    ? `Signals: ${hero.reasons.join(", ")} · priority=${hero.priorityScore.toFixed(3)}`
    : hero.reasons.map(formatHumanReason).join(" · ");
  const contextLine = [courseName || "Core progression", chapterName]
    .filter(Boolean)
    .join(" · ");
  const telemetryContext = telemetry
    ? ` · ${hero.courseId ?? "no course"} · ${hero.nodeId}`
    : "";
  const milestoneSupport =
    hero.milestoneIds.length > 0
      ? `Supports ${hero.milestoneIds.length} upcoming milestone${hero.milestoneIds.length === 1 ? "" : "s"}${
          telemetry ? ` (${hero.milestoneIds.join(", ")})` : ""
        }`
      : "Core mastery progression";

  if (!primary) {
    return (
      <section
        data-testid="today-queue-hero"
        data-variant="row"
        aria-labelledby="today-hero-title"
        className="@container min-w-0 border-b border-border-subtle pb-5"
      >
        <div className="flex flex-col gap-3 @sm:flex-row @sm:items-center @sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="font-medium text-ink-secondary">Up next</span>
              <StatusDot
                tone={actionTone(hero.actionKind)}
                label={actionLabel}
              />
              <span className="whitespace-nowrap tabular-nums text-ink-tertiary">
                ~{hero.estimatedMinutes} min planned
                {studyBlockCount ? ` · ${studyBlockCount}` : ""}
              </span>
            </div>
            <h2
              id="today-hero-title"
              className="mt-1.5 min-w-0 text-base font-semibold leading-snug tracking-tight text-ink-primary"
            >
              {hero.title}
            </h2>
            <p className="mt-0.5 min-w-0 break-words text-sm text-ink-secondary">
              {contextLine}
              {telemetryContext}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-secondary">
              {reasonLine && <span className="min-w-0 break-words">{reasonLine}</span>}
              <span className="min-w-0 tabular-nums">
                Memory · {memoryText}
              </span>
              <span className="min-w-0 break-words text-ink-tertiary">
                {milestoneSupport}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {chapterHrefValue && (
              <TodayLink
                href={chapterHrefValue}
                data-testid="today-queue-chapter-hero"
                className="inline-flex items-center gap-1 text-sm text-ink-secondary hover:text-ink-primary"
              >
                <BookOpenIcon className="size-3.5" strokeWidth={1.6} />
                Open chapter
              </TodayLink>
            )}
            {onSprintChapter && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="today-queue-sprint-hero"
                onClick={onSprintChapter}
              >
                Chapter Sprint
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="today-queue-start-hero"
              onClick={onStart}
            >
              <PlayIcon className="size-3.5" strokeWidth={1.6} />
              Start session
            </Button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      data-testid="today-queue-hero"
      data-variant="primary"
      aria-labelledby="today-hero-title"
      className="min-w-0 rounded-card border border-accent-border bg-accent-subtle p-6 sm:p-7"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-2 text-xs font-semibold text-accent-ink">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-accent-solid"
          />
          Up next
        </span>
        <span className="text-sm tabular-nums text-ink-secondary">
          ~{hero.estimatedMinutes} min planned
          {studyBlockCount ? ` · ${studyBlockCount}` : ""}
        </span>
      </div>
      <h2
        id="today-hero-title"
        className="mt-3 min-w-0 text-2xl font-semibold leading-tight tracking-tight text-ink-primary sm:text-3xl"
      >
        {hero.title}
      </h2>
      <p className="mt-2 min-w-0 text-sm leading-relaxed text-ink-secondary">
        {contextLine}
        {telemetryContext}
      </p>

      <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-accent-border pt-4">
        <StatusDot
          tone={actionTone(hero.actionKind)}
          label={actionLabel}
        />
        {reasonLine && (
          <span className="min-w-0 text-sm text-ink-secondary">{reasonLine}</span>
        )}
        <span className="text-xs tabular-nums text-ink-secondary">
          Memory · {memoryText}
        </span>
        {hasMemory && (
          <ProgressBar
            label="Memory strength"
            value={Math.max(6, Math.min(100, pct))}
            tone={
              hero.retrievability >= 0.85
                ? "success"
                : hero.retrievability >= 0.55
                  ? "accent"
                  : "warning"
            }
            className="w-24"
          />
        )}
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-xs text-ink-secondary">{milestoneSupport}</span>
          {chapterHrefValue && (
            <TodayLink
              href={chapterHrefValue}
              data-testid="today-queue-chapter-hero"
              className="inline-flex items-center gap-1 text-sm text-ink-secondary hover:text-ink-primary"
            >
              <BookOpenIcon className="size-3.5" strokeWidth={1.6} />
              Open chapter
            </TodayLink>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onSprintChapter && (
            <Button
              type="button"
              variant="outline"
              size="default"
              data-testid="today-queue-sprint-hero"
              onClick={onSprintChapter}
            >
              Chapter Sprint
            </Button>
          )}
          <Button
            type="button"
            size="default"
            data-testid="today-queue-start-hero"
            onClick={onStart}
          >
            <PlayIcon className="size-3.5" strokeWidth={1.6} />
            Start session
          </Button>
        </div>
      </div>
    </section>
  );
}
