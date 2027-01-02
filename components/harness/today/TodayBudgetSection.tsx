"use client";

import { useCallback, useMemo } from "react";
import { Button } from "@/components/ui/button";
import type { CurriculumOverviewData, QueueItem } from "@/src/core";
import { TimeAllocation } from "@/components/harness/today/TimeAllocation";
import { ProgressAccounting } from "@/components/harness/today/TodayProgress";
import { ExtendPlan } from "@/components/harness/today/ExtendPlan";
import {
  BudgetEditor,
  type BudgetEditorSaveResult,
} from "@/components/harness/today/BudgetEditor";
import {
  humanizeCourseId,
  resolveCourseName,
} from "@/components/harness/today/format";
import { computeTodayBudgetSummary } from "@/components/harness/today/today-budget-utils";
import type {
  TodayProgress,
  TodayQueueData,
} from "@/components/harness/today/types";

export interface TodayBudgetSectionProps {
  activeQueue: TodayQueueData;
  items: QueueItem[];
  rawQueueItems: QueueItem[];
  progress: TodayProgress | null;
  curriculum: CurriculumOverviewData | null;
  telemetry: boolean;
  budgetEditorOpen: boolean;
  onToggleBudgetEditor: () => void;
  extendPlanOpen: boolean;
  onToggleExtendPlan: () => void;
  onRefreshAfterAction: () => Promise<void>;
  onRefreshAfterExtend: () => Promise<void>;
}

export function TodayBudgetSection({
  activeQueue,
  items,
  rawQueueItems,
  progress,
  curriculum,
  telemetry,
  budgetEditorOpen,
  onToggleBudgetEditor,
  extendPlanOpen,
  onToggleExtendPlan,
  onRefreshAfterAction,
  onRefreshAfterExtend,
}: TodayBudgetSectionProps) {
  const queueCourseTitles = activeQueue.courseTitles;

  const {
    totalMinutes,
    readyMinutes,
    researchMinutes,
    plannedMinutes,
    availableBudget,
    rawBudget,
    fallbackBudgetMinutes,
    termDefaultMinutes,
    todayOverrideMinutes,
    budgetTermId,
    budgetTermName,
    usedMinutes,
    remainingAfterPlans,
    continuationLockedMinutes,
    continuationUnallocatedMinutes,
    hasContinuationBudget,
    continuationBudgetTotal,
    budgetStatus,
    budgetLimitNote,
    continuationBudgetStatus,
    budgetExplanation,
  } = computeTodayBudgetSummary({
    activeQueue,
    items,
    rawQueueItems,
    progress,
  });

  const courseOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const courseId of Object.keys(queueCourseTitles ?? {})) {
      byId.set(
        courseId,
        resolveCourseName(courseId, queueCourseTitles, curriculum),
      );
    }
    for (const course of curriculum?.courses ?? []) {
      if (!course?.courseId || byId.has(course.courseId)) continue;
      const title = course.title?.trim();
      byId.set(course.courseId, title || humanizeCourseId(course.courseId));
    }
    if (progress?.courseId && !byId.has(progress.courseId)) {
      byId.set(
        progress.courseId,
        resolveCourseName(progress.courseId, queueCourseTitles, curriculum),
      );
    }
    return [...byId.entries()]
      .map(([courseId, label]) => ({ courseId, label }))
      .sort(
        (a, b) =>
          a.label.localeCompare(b.label) ||
          a.courseId.localeCompare(b.courseId),
      );
  }, [queueCourseTitles, curriculum, progress?.courseId]);

  const handleBudgetSave = useCallback(
    async (changes: {
      todayBudgetMinutes?: number | null;
      termDefaultMinutes?: number | null;
    }): Promise<BudgetEditorSaveResult> => {
      const res = await fetch("/api/learning/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        todayBudgetMinutes?: number | null;
        budgetMinutes?: number | null;
        termDefaultMinutes?: number | null;
        termId?: string | null;
        termName?: string | null;
      };
      if (!res.ok) {
        throw new Error(payload.error || `Budget save failed (${res.status})`);
      }
      const nextToday =
        payload.todayBudgetMinutes !== undefined
          ? payload.todayBudgetMinutes
          : payload.budgetMinutes !== undefined
            ? payload.budgetMinutes
            : changes.todayBudgetMinutes !== undefined
              ? changes.todayBudgetMinutes
              : todayOverrideMinutes;
      const nextTerm =
        payload.termDefaultMinutes !== undefined
          ? payload.termDefaultMinutes
          : changes.termDefaultMinutes !== undefined
            ? changes.termDefaultMinutes
            : termDefaultMinutes;
      await onRefreshAfterAction();
      return {
        termDefaultMinutes: nextTerm ?? null,
        todayBudgetMinutes: nextToday ?? null,
        termId: payload.termId ?? budgetTermId,
        termName: payload.termName ?? budgetTermName,
      };
    },
    [
      onRefreshAfterAction,
      todayOverrideMinutes,
      termDefaultMinutes,
      budgetTermId,
      budgetTermName,
    ],
  );

  return (
    <section
      data-testid="today-rail-budget"
      data-budget-raw={rawBudget}
      data-budget-available={availableBudget}
      data-budget-planned={plannedMinutes}
      data-budget-used={usedMinutes}
      data-budget-locked={
        hasContinuationBudget ? continuationLockedMinutes : undefined
      }
      data-budget-unallocated={
        hasContinuationBudget ? continuationUnallocatedMinutes : undefined
      }
      data-budget-assumption={activeQueue.budgetAssumption}
      data-time-source={activeQueue.timeSource}
      aria-labelledby="today-budget-heading"
      className="py-4 first:pt-0 last:pb-0"
    >
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <h2
          id="today-budget-heading"
          className="text-sm font-semibold text-ink-primary"
        >
          Daily budget
        </h2>
        {!hasContinuationBudget && (
          <span
            data-testid="today-budget-ratio"
            aria-label={`${plannedMinutes} minutes planned as ready work of ${availableBudget} minutes available`}
            className="text-sm tabular-nums text-ink-secondary"
          >
            {plannedMinutes} / {availableBudget} min
          </span>
        )}
      </div>
      {hasContinuationBudget && (
        <p
          data-testid="today-budget-breakdown"
          aria-label={`Budget breakdown: ${usedMinutes} used plus ${readyMinutes} ready${researchMinutes > 0 ? ` plus ${researchMinutes} research` : ""} plus ${continuationLockedMinutes} locked plus ${continuationUnallocatedMinutes} unallocated equals ${continuationBudgetTotal} minutes`}
          className="mb-1.5 break-words text-sm font-medium tabular-nums text-ink-primary"
        >
          {`${usedMinutes} used + ${readyMinutes} ready${researchMinutes > 0 ? ` + ${researchMinutes} research` : ""} + ${continuationLockedMinutes} locked + ${continuationUnallocatedMinutes} unallocated = ${continuationBudgetTotal} min`}
        </p>
      )}
      <p
        data-testid="today-budget-values"
        className="mb-1.5 text-xs tabular-nums text-ink-tertiary"
      >
        Budget {rawBudget} min · Available {availableBudget} min
      </p>
      <div data-testid="today-queue-budget">
        <TimeAllocation
          items={items}
          researchItems={activeQueue.research?.items}
          totalMinutes={totalMinutes}
          availableMinutes={availableBudget}
          breakdown={
            hasContinuationBudget
              ? {
                  usedMinutes,
                  lockedMinutes: continuationLockedMinutes,
                  unallocatedMinutes: continuationUnallocatedMinutes,
                }
              : undefined
          }
        />
      </div>
      {hasContinuationBudget ? (
        continuationBudgetStatus && (
          <p
            data-testid="today-budget-status"
            className="mt-2 text-sm text-ink-secondary"
          >
            {continuationBudgetStatus}
          </p>
        )
      ) : (
        <p
          data-testid="today-budget-status"
          className="mt-2 text-sm text-ink-secondary"
        >
          {budgetStatus}
        </p>
      )}
      {budgetLimitNote && (
        <p
          data-testid="today-budget-limit"
          className="mt-1 text-xs text-ink-tertiary"
        >
          {budgetLimitNote}
        </p>
      )}
      {budgetExplanation && (
        <p
          data-testid="today-budget-explanation"
          className="mt-1 text-xs text-ink-tertiary"
        >
          {budgetExplanation}
        </p>
      )}
      {progress &&
        (telemetry ? (
          <div className="mt-3 border-t border-border-subtle pt-3">
            <ProgressAccounting
              progress={progress}
              remainingMinutes={remainingAfterPlans}
              unallocatedMinutes={
                hasContinuationBudget
                  ? continuationUnallocatedMinutes
                  : undefined
              }
              telemetry
            />
          </div>
        ) : (
          <details
            data-testid="today-progress-details"
            className="mt-3 border-t border-border-subtle pt-3"
          >
            <summary className="w-fit cursor-pointer text-xs font-medium text-ink-secondary">
              Details
            </summary>
            <ProgressAccounting
              progress={progress}
              remainingMinutes={remainingAfterPlans}
              unallocatedMinutes={
                hasContinuationBudget
                  ? continuationUnallocatedMinutes
                  : undefined
              }
            />
          </details>
        ))}
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="today-budget-editor-toggle"
          aria-expanded={budgetEditorOpen}
          onClick={onToggleBudgetEditor}
        >
          Edit budget
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="today-extend-plan-toggle"
          aria-expanded={extendPlanOpen}
          onClick={onToggleExtendPlan}
        >
          + Add time
        </Button>
      </div>
      {budgetEditorOpen && (
        <BudgetEditor
          termDefaultMinutes={termDefaultMinutes}
          termId={budgetTermId}
          termName={budgetTermName}
          todayOverrideMinutes={todayOverrideMinutes}
          fallbackBudgetMinutes={fallbackBudgetMinutes}
          onSave={handleBudgetSave}
        />
      )}
      {telemetry && (
        <p className="mt-2 text-xs text-ink-tertiary">
          Planned estimate — not measured.
        </p>
      )}
      {extendPlanOpen && (
        <ExtendPlan
          courseOptions={courseOptions}
          initialCourseId={progress?.courseId}
          initialPreference={progress?.preference}
          pendingItemCount={items.length}
          onApplied={onRefreshAfterExtend}
        />
      )}
    </section>
  );
}
