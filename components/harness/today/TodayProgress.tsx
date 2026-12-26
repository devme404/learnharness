"use client";

import type { TodayProgress, TodayRow } from "./types";
import { TodayLink } from "./BriefLink";
import { StatusDot } from "@/components/ui/badge";

function minutesOf(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;
}

function safeRows(rows: TodayRow[] | undefined): TodayRow[] {
  return Array.isArray(rows)
    ? rows.filter(
        (row): row is TodayRow =>
          Boolean(row) &&
          typeof row === "object" &&
          typeof row.chatId === "string" &&
          row.chatId.length > 0,
      )
    : [];
}

function rowTitle(row: TodayRow): string {
  return typeof row.title === "string" && row.title.trim()
    ? row.title.trim()
    : "Untitled session";
}

function rowMinutesLabel(row: TodayRow): string {
  const minutes = minutesOf(row.minutes);
  return row.measured ? `${minutes} min measured` : `~${minutes} min estimated`;
}

function chatHref(row: TodayRow): string {
  return `/chat/${encodeURIComponent(row.chatId)}`;
}

export function ActiveSessions({
  active,
  courseName,
}: {
  active: TodayRow[] | undefined;
  courseName: (courseId?: string) => string;
}) {
  const rows = safeRows(active);
  if (rows.length === 0) return null;

  return (
    <section
      data-testid="today-active-sessions"
      aria-labelledby="today-active-sessions-heading"
      className="min-w-0 border-b border-border-subtle pb-5"
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="today-active-sessions-heading"
          className="text-base font-semibold text-ink-primary"
        >
          In progress
        </h2>
        <StatusDot tone="info" label={`${rows.length} active`} />
      </div>
      <ul className="flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
        {rows.map((row) => {
          const course = row.courseId ? courseName(row.courseId) : "Core progression";
          return (
            <li
              key={row.chatId}
              data-testid={`today-progress-active-${row.chatId}`}
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5"
            >
              <div className="min-w-0 flex-1 basis-48">
                <p className="break-words text-base font-medium leading-snug text-ink-primary">
                  {rowTitle(row)}
                </p>
                <p className="break-words text-xs leading-4 text-ink-secondary">
                  {course} ·{" "}
                  <span data-testid={`today-progress-active-minutes-${row.chatId}`}>
                    {rowMinutesLabel(row)}
                  </span>
                </p>
              </div>
              <TodayLink
                href={chatHref(row)}
                data-testid={`today-progress-resume-${row.chatId}`}
                className="inline-flex h-7 shrink-0 items-center rounded-control border border-border-default bg-surface-elevated px-2.5 text-xs font-medium text-ink-primary transition-colors hover:border-border-strong hover:bg-surface-hover"
              >
                Resume
              </TodayLink>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function CompletedSessions({
  completed,
  courseName,
}: {
  completed: TodayRow[] | undefined;
  courseName: (courseId?: string) => string;
}) {
  const rows = safeRows(completed);
  if (rows.length === 0) return null;

  return (
    <details
      data-testid="today-progress-completed"
      className="min-w-0 border-b border-border-subtle pb-4"
    >
      <summary
        data-testid="today-progress-completed-summary"
        className="flex min-h-9 cursor-pointer items-center justify-between gap-2 py-1 text-sm font-medium text-ink-primary"
      >
        <span>Completed today ({rows.length})</span>
        <span className="text-xs font-normal text-ink-tertiary">History</span>
      </summary>
      <ul className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
        {rows.map((row) => {
          const course = row.courseId ? courseName(row.courseId) : "Core progression";
          return (
            <li
              key={row.chatId}
              data-testid={`today-progress-completed-${row.chatId}`}
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2.5"
            >
              <div className="min-w-0 flex-1 basis-48">
                <p className="break-words text-sm font-medium leading-snug text-ink-primary">
                  {rowTitle(row)}
                </p>
                <p className="break-words text-xs leading-4 text-ink-secondary">
                  {course} ·{" "}
                  <span data-testid={`today-progress-completed-minutes-${row.chatId}`}>
                    {rowMinutesLabel(row)}
                  </span>
                </p>
              </div>
              <TodayLink
                href={chatHref(row)}
                data-testid={`today-progress-completed-link-${row.chatId}`}
                className="inline-flex h-7 shrink-0 items-center rounded-control px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
              >
                Open session
              </TodayLink>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

export function ProgressAccounting({
  progress,
  remainingMinutes,
  unallocatedMinutes,
  telemetry = false,
}: {
  progress: TodayProgress;
  remainingMinutes: number;
  unallocatedMinutes?: number;
  telemetry?: boolean;
}) {
  const measured = minutesOf(progress.measuredMinutes);
  const estimated = minutesOf(progress.estimatedMinutes);
  const used = minutesOf(progress.usedMinutes);
  const added = minutesOf(progress.addedMinutes);
  const hasUnallocated = typeof unallocatedMinutes === "number";
  const remaining = hasUnallocated
    ? minutesOf(unallocatedMinutes)
    : minutesOf(remainingMinutes);

  return (
    <section
      data-testid="today-progress-accounting"
      aria-labelledby="today-progress-accounting-heading"
      className="min-w-0"
    >
      <h3
        id="today-progress-accounting-heading"
        className="text-xs font-semibold text-ink-primary"
      >
        Time accounting
      </h3>
      <dl className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <div className="min-w-0">
          <dt className="text-ink-tertiary">Measured</dt>
          <dd
            data-testid="today-progress-measured"
            className="tabular-nums text-ink-secondary"
          >
            {measured} min
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-ink-tertiary">Estimated</dt>
          <dd
            data-testid="today-progress-estimated"
            className="tabular-nums text-ink-secondary"
          >
            {estimated} min
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-ink-tertiary">Used</dt>
          <dd
            data-testid="today-progress-used"
            className="tabular-nums text-ink-secondary"
          >
            {used} min
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-ink-tertiary">Added</dt>
          <dd
            data-testid="today-progress-added"
            className="tabular-nums text-ink-secondary"
          >
            +{added} min
          </dd>
        </div>
        <div className="col-span-2 min-w-0">
          <dt className="text-ink-tertiary">
            {hasUnallocated ? "Unallocated" : "Left after used and ready plans"}
          </dt>
          <dd
            data-testid="today-progress-remaining"
            className="tabular-nums text-ink-secondary"
          >
            {remaining} min
          </dd>
        </div>
      </dl>
      {telemetry && (
        <p
          data-testid="today-progress-note"
          className="mt-1.5 text-xs leading-4 text-ink-tertiary"
        >
          Measured and estimated are disjoint session buckets; used counts each
          session once, so nothing is double-counted. Ready-now plan minutes are
          separate estimates.
          {hasUnallocated
            ? " Locked conditional minutes are separate, not ready now or used."
            : ""}
        </p>
      )}
    </section>
  );
}
