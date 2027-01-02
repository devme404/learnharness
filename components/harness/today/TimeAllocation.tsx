"use client";

import type { QueueItem, ResearchRecommendation } from "@/src/core";
import { formatActionLabel } from "./format";

/** Semantic segment inks: new work, review/practice, and repair/probe. */
function segmentColor(actionKind: QueueItem["actionKind"] | "research"): string {
  if (actionKind === "research") return "var(--accent-solid)";
  if (actionKind === "new_encode") return "var(--success-fg)";
  if (actionKind === "micro_repair" || actionKind === "l2_probe") {
    return "var(--warning-fg)";
  }
  if (
    actionKind === "warmup_review" ||
    actionKind === "review_recall" ||
    actionKind === "practice_interleave" ||
    actionKind === "closed_book_drill"
  ) {
    return "var(--info-fg)";
  }
  return "var(--ink-tertiary)";
}

/** Keep the rail legend compact for normal queues; longer queues disclose the rest. */
const MAX_VISIBLE_LEGEND = 5;

export interface TimeAllocationBreakdown {
  usedMinutes: number;
  lockedMinutes: number;
  unallocatedMinutes: number;
}

function allocationMinutes(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/**
 * Miniature allocation of the day's planned minutes. Each planned segment
 * corresponds to a ready agenda item or a reserved research activity. The
 * legend and accessible segment labels use the same title and minutes.
 *
 * With a budget breakdown, the same bar also accounts for already
 * used minutes, locked conditional minutes, and truly unallocated minutes so
 * each allocation remains visually and accessibly distinct.
 */
export function TimeAllocation({
  items,
  researchItems = [],
  totalMinutes,
  availableMinutes,
  breakdown,
}: {
  items: QueueItem[];
  researchItems?: readonly ResearchRecommendation[];
  totalMinutes: number;
  availableMinutes: number;
  breakdown?: TimeAllocationBreakdown;
}) {
  const agendaSegments = items
    .map((item, index) => ({
      key: item.itemId,
      index,
      title: item.title,
      minutes: Number.isFinite(item.estimatedMinutes)
        ? Math.max(0, item.estimatedMinutes)
        : 0,
      actionKind: item.actionKind,
      actionLabel: formatActionLabel(item),
    }))
    .filter((segment) => segment.minutes > 0);
  const researchSegments = researchItems
    .map((item, index) => ({
      key: item.activityRef,
      index: items.length + index,
      title: item.title,
      minutes: allocationMinutes(item.estimatedMinutes),
      actionKind: "research" as const,
      actionLabel: "Research",
    }))
    .filter((segment) => segment.minutes > 0);
  const segments = [...agendaSegments, ...researchSegments];
  const researchTotal = researchSegments.reduce((sum, segment) => sum + segment.minutes, 0);
  const segmentTotal = segments.reduce((sum, segment) => sum + segment.minutes, 0);
  const plannedTotal = Math.max(
    0,
    (Number.isFinite(totalMinutes) ? totalMinutes : 0) + researchTotal,
    segmentTotal,
  );
  const available = Math.max(
    0,
    Number.isFinite(availableMinutes) ? availableMinutes : 0,
  );
  const breakdownActive = breakdown !== undefined;
  const usedMinutes = breakdownActive
    ? allocationMinutes(breakdown.usedMinutes)
    : 0;
  const lockedMinutes = breakdownActive
    ? allocationMinutes(breakdown.lockedMinutes)
    : 0;
  const unallocatedMinutes = breakdownActive
    ? allocationMinutes(breakdown.unallocatedMinutes)
    : 0;
  const scale = Math.max(
    plannedTotal,
    available,
    breakdownActive
      ? usedMinutes + plannedTotal + lockedMinutes + unallocatedMinutes
      : 0,
    1,
  );
  const pctOfScale = (value: number) =>
    Math.max(0, Math.min(100, (value / scale) * 100));
  const activePct = pctOfScale(segmentTotal);
  const usedPct = pctOfScale(usedMinutes);
  const lockedPct = pctOfScale(lockedMinutes);
  const unallocatedPct = pctOfScale(unallocatedMinutes);
  const committedTotal = usedMinutes + plannedTotal;
  const overBudget = breakdownActive
    ? committedTotal > available
    : plannedTotal > available;
  const thresholdPct = pctOfScale(available);
  const visibleSegments = segments.slice(0, MAX_VISIBLE_LEGEND);
  const hiddenSegments = segments.slice(MAX_VISIBLE_LEGEND);
  const legendItem = (segment: (typeof segments)[number]) => (
    <li
      key={segment.key}
      data-testid={`today-budget-legend-${segment.index}`}
      title={`${segment.title} · ${segment.actionLabel} · ~${segment.minutes} min planned`}
      className="flex min-w-0 items-start gap-1.5 text-xs leading-4"
    >
      <span
        aria-hidden="true"
        className="mt-1 size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: segmentColor(segment.actionKind) }}
      />
      <span className="min-w-0 flex-1 break-words text-ink-secondary">
        {segment.actionKind === "research" ? `Research · ${segment.title}` : segment.title}
      </span>
      <span className="shrink-0 tabular-nums text-ink-tertiary">
        {segment.minutes}m
      </span>
    </li>
  );

  return (
    <div data-testid="today-time-allocation" className="mt-2">
      <div className="relative">
        <div
          role="group"
          aria-label={
            breakdownActive
              ? researchTotal > 0
                ? "Daily time allocation: used, ready, research, locked, and unallocated minutes"
                : "Daily time allocation: used, ready, locked, and unallocated minutes"
              : "Planned minutes by agenda item against available time"
          }
          data-testid="today-budget-track"
          data-available-minutes={available}
          data-used-minutes={breakdownActive ? usedMinutes : undefined}
          data-locked-minutes={breakdownActive ? lockedMinutes : undefined}
          data-unallocated-minutes={
            breakdownActive ? unallocatedMinutes : undefined
          }
          className="flex h-2.5 w-full items-stretch overflow-hidden rounded-control bg-surface-hover p-0.5"
        >
          {breakdownActive && usedMinutes > 0 && (
            <span
              role="img"
              aria-label={`Used: ${usedMinutes} minutes already spent`}
              title={`Used: ${usedMinutes} min already spent`}
              data-testid="today-budget-used-segment"
              data-minutes={usedMinutes}
              className="h-full shrink-0 rounded-control bg-ink-secondary"
              style={{ width: `${usedPct.toFixed(4)}%` }}
            />
          )}
          {segments.length > 0 && (
            <div
              data-testid="today-budget-active"
              data-active-minutes={segmentTotal}
              data-scale-minutes={scale}
              className="flex h-full min-w-0 shrink-0 items-stretch gap-0.5"
              style={{ width: `${activePct.toFixed(4)}%` }}
            >
              {segments.map((segment) => {
                const color = segmentColor(segment.actionKind);
                const label = `${segment.title}: ~${segment.minutes} planned minutes (${segment.actionLabel})`;
                return (
                  <span
                    key={segment.key}
                    role="img"
                    aria-label={label}
                    title={label}
                    data-testid={`today-budget-segment-${segment.index}`}
                    data-minutes={segment.minutes}
                    data-action-kind={segment.actionKind}
                    className="h-full rounded-control"
                    style={{
                      flexGrow: segment.minutes,
                      flexBasis: 0,
                      backgroundColor: color,
                    }}
                  />
                );
              })}
            </div>
          )}
          {breakdownActive && lockedMinutes > 0 && (
            <span
              role="img"
              aria-label={`Locked: ${lockedMinutes} conditional minutes, not ready now or spent`}
              title={`Locked: ${lockedMinutes} conditional min (not ready now or spent)`}
              data-testid="today-budget-locked-segment"
              data-minutes={lockedMinutes}
              className="h-full shrink-0 rounded-control border border-dashed border-ink-tertiary bg-surface-elevated"
              style={{ width: `${lockedPct.toFixed(4)}%` }}
            />
          )}
          {breakdownActive && unallocatedMinutes > 0 && (
            <span
              role="img"
              aria-label={`Unallocated: ${unallocatedMinutes} minutes still open`}
              title={`Unallocated: ${unallocatedMinutes} min still open`}
              data-testid="today-budget-unallocated-segment"
              data-minutes={unallocatedMinutes}
              className="h-full shrink-0 rounded-control border border-border-subtle bg-surface-subtle"
              style={{ width: `${unallocatedPct.toFixed(4)}%` }}
            />
          )}
        </div>
        {overBudget &&
          (segments.length > 0 || (breakdownActive && committedTotal > 0)) && (
            <span
              data-testid="today-budget-threshold"
              aria-hidden="true"
              title={`Available time: ${available} min`}
              className="pointer-events-none absolute top-0 h-full w-px bg-ink-primary"
              style={{ left: `${thresholdPct.toFixed(4)}%` }}
            />
          )}
      </div>
      {segments.length > 0 && (
        <>
          <ul
            aria-label="Time allocation legend"
            className="mt-2 flex flex-col gap-y-1"
          >
            {visibleSegments.map(legendItem)}
          </ul>
          {hiddenSegments.length > 0 && (
            <details data-testid="today-budget-disclosure" className="mt-1">
              <summary className="w-fit cursor-pointer text-xs text-ink-secondary hover:text-ink-primary">
                Show {hiddenSegments.length} more item
                {hiddenSegments.length === 1 ? "" : "s"}
              </summary>
              <ul
                aria-label="More time allocation items"
                className="mt-1 flex flex-col gap-y-1"
              >
                {hiddenSegments.map(legendItem)}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
