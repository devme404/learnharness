"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClockIcon, SearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { Kbd } from "@/components/ui/primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
import type {
  EnergyLevel,
  EnergyPreset,
  QueueItem,
  ResearchRecommendation,
  TriageProposal,
} from "@/src/core";
import {
  bindingForAction,
  energyLevelPreset,
  findTodayContinueSession,
  formatBinding,
  learningDateIso,
} from "@/src/core";
import { useTodayQueue } from "@/components/harness/today/use-today-queue";
import { ContinueCard } from "@/components/harness/today/ContinueCard";
import { TodayHero } from "@/components/harness/today/TodayHero";
import { FirstRunChecklist } from "@/components/harness/today/FirstRunChecklist";
import { AgendaList } from "@/components/harness/today/AgendaList";
import { TodayResearch } from "@/components/harness/today/dtudy-research-plan";
import { TodayDiagnosticPrompts } from "@/components/harness/today/TodayDiagnosticPrompts";
import { ContinuationPreview } from "@/components/harness/today/ContinuationPreview";
import { LessonGaps } from "@/components/harness/today/LessonGaps";
import { ExternalCheckIn } from "@/components/harness/today/ExternalCheckIn";
import { NextChapters } from "@/components/harness/today/NextChapters";
import { TriageBanner } from "@/components/harness/today/TriageBanner";
import { TodayFlashcards } from "@/components/flashcards/today-flashcards";
import { MilestoneRail } from "@/components/harness/today/MilestoneRail";
import { WeekRail, weekHasItems } from "@/components/harness/today/WeekRail";
import { CodeDefenseRail } from "@/components/harness/today/CodeDefenseRail";
import { TodayBudgetSection } from "@/components/harness/today/TodayBudgetSection";
import {
  ActiveSessions,
  CompletedSessions,
} from "@/components/harness/today/TodayProgress";
import { useTodayContext } from "@/components/harness/today/use-today-context";
import {
  chapterHref,
  dueState,
  formatBriefDate,
  humanizeCourseId,
  resolveChapterTitle,
  resolveCourseName,
} from "@/components/harness/today/format";
import type {
  CodeDefenseSummary,
  ExternalChapterAction,
  ExternalSyncPrompt,
  QueuePreference,
  TodayDiagnosticPrompt,
  TodayProgress,
  TodayQueueData,
  TodayRow,
} from "@/components/harness/today/types";

export { humanizeCourseId, dueState };
export type {
  CodeDefenseSummary,
  ExternalChapterAction,
  ExternalSyncPrompt,
  QueuePreference,
  TodayDiagnosticPrompt,
  TodayProgress,
  TodayQueueData,
  TodayRow,
};

const ENERGY_OPTIONS: ReadonlyArray<{
  value: "low" | "normal" | "high";
  label: string;
  title: string;
}> = [
  {
    value: "low",
    label: "Recovery",
    title: "Lighter review and repair pacing",
  },
  { value: "normal", label: "Steady", title: "Balanced review and new work" },
  {
    value: "high",
    label: "Sprint",
    title: "Full load and deep drills",
  },
];

export interface TodayQueueHomeProps {
  /** Optional controlled/SSR queue seed; when omitted, fetches `/api/queue`. */
  queue?: TodayQueueData | null;
  canvasLabel?: string;
  onStartItem?: (item: QueueItem) => void;
  onStartResearch?: (item: ResearchRecommendation) => void;
  onSprintChapter?: (item: QueueItem, chapterTitle: string | null) => void;
  onOpenNegotiate?: () => void;
  onOpenCurriculum?: () => void;
  onOpenDrills?: () => void;
  onOpenMaintenance?: () => void;
  onOpenLocalProjects?: () => void;
  onSwitchToCanvas?: () => void;
  onFreeQuestion?: () => void;
  onStartCodeDefense?: (summary: CodeDefenseSummary) => void;
  onConfirmTriage?: (proposal: TriageProposal) => Promise<void> | void;
  onExternalConfirmed?: (
    chapterId: string,
    action: ExternalChapterAction,
  ) => void;
  onQueueUpdated?: (next: TodayQueueData) => void;
  /** Controlled mode: ask the parent to refresh the queue after an action. */
  onRefreshQueue?: () => Promise<void> | void;
  /** Controlled mode: apply a new energy pacing choice to the queue. */
  onEnergyChange?: (energy: EnergyLevel) => Promise<void> | void;
  /** The page header already owns "Negotiate schedule" (default true keeps
   *  standalone renders — tests, previews — self-sufficient). */
  showScheduleAction?: boolean;
  /** The global command palette already owns Quick Ask. */
  showQuickAskAction?: boolean;
  /** A course exists (drives the onboarding checklist's second step). */
  hasCourses?: boolean;
  /** Model slots / provider keys are ready (the checklist's first step). */
  configured?: boolean;
  /** Opens the setup dialog — the empty-state checklist's one primary CTA. */
  onOpenSetup?: () => void;
  /** Opens or starts a diagnostic batch / delayed retest from Today. */
  onOpenDiagnosticPrompt?: (prompt: TodayDiagnosticPrompt) => void;
  /** Cross-day Home rollover state owned by the real Home. */
  rolloverState?: "idle" | "refreshing" | "error";
  rolloverError?: string;
  onRetryRollover?: () => void;
  /** Controlled mode: Home owns focus/visibility rollover refresh; default
   *  keeps standalone controlled renders self-sufficient. */
  refreshOnFocusVisibility?: boolean;
  /** Controlled mode: Home owns event-signal subscriptions; default keeps
   *  standalone controlled renders self-sufficient. */
  refreshOnSignals?: boolean;
}

/**
 * Today — the day's study desk. Open loop, next action, agenda, lecture
 * coverage and schedule triage live in the main ledger column; the right rail
 * carries planned budget, energy, milestones, due reviews, this week's dated
 * work and code defense. No full chat transcripts are loaded here.
 */
export function TodayQueueHome({
  queue: controlledQueue,
  onStartItem,
  onStartResearch,
  onSprintChapter,
  onOpenNegotiate,
  onFreeQuestion,
  onStartCodeDefense,
  onConfirmTriage,
  onExternalConfirmed,
  onQueueUpdated,
  onRefreshQueue,
  onEnergyChange,
  showScheduleAction = true,
  showQuickAskAction = true,
  hasCourses = false,
  configured = false,
  onOpenSetup,
  onOpenDiagnosticPrompt,
  rolloverState = "idle",
  rolloverError,
  onRetryRollover,
  refreshOnFocusVisibility = true,
  refreshOnSignals = true,
}: TodayQueueHomeProps) {
  const notifyHub = useNotifyHub();
  const { appearance } = useAppearance();
  const telemetry = appearance.telemetryMode;
  const {
    chats,
    curriculum,
    curriculumStatus,
    refreshCurriculum,
  } = useTodayContext();

  const [optimisticEnergy, setOptimisticEnergy] = useState<{
    fromQueue: TodayQueueData | null;
    value: EnergyPreset;
  } | null>(null);
  const [budgetEditorOpen, setBudgetEditorOpen] = useState(false);
  const [extendPlanOpen, setExtendPlanOpen] = useState(false);
  const [busyChapterId, setBusyChapterId] = useState<string | null>(null);
  const [resolvedChapterDays, setResolvedChapterDays] = useState<
    Map<string, string>
  >(() => new Map());
  const [deferredChapterIds, setDeferredChapterIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [exceptionNotes, setExceptionNotes] = useState<Record<string, string>>(
    {},
  );
  const [triageBusy, setTriageBusy] = useState(false);
  const [dismissedTriageId, setDismissedTriageId] = useState<string | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);

  const {
    queue: fetchedQueue,
    loading,
    fetchQueue,
    fetchQueueForEnergy,
    rollover: localRollover,
  } = useTodayQueue({
    enabled: controlledQueue === undefined,
    onQueueData: onQueueUpdated,
  });

  const activeQueue =
    controlledQueue !== undefined ? controlledQueue : fetchedQueue;

  const displayedEnergy: EnergyPreset =
    (optimisticEnergy && optimisticEnergy.fromQueue === activeQueue
      ? optimisticEnergy.value
      : undefined) ?? energyLevelPreset(activeQueue?.energyLevel);

  const refreshQueue = useCallback(
    async (energy?: EnergyLevel, expectedDay?: string): Promise<boolean> => {
      try {
        if (energy !== undefined) {
          return await fetchQueueForEnergy(energy);
        }
        return await fetchQueue(expectedDay);
      } catch {
        return false;
      }
    },
    [fetchQueue, fetchQueueForEnergy],
  );

  const returnRefreshScheduledRef = useRef(false);
  const mountedRef = useRef(true);
  const scheduledRefreshRef = useRef<(() => void) | null>(null);
  const refreshScheduledRef = useRef(false);

  // Controlled-mode signal refreshes coalesce into one microtask; the
  // uncontrolled queue hook owns its own identical scheduler.
  const scheduleRefresh = useCallback((action: () => void) => {
    scheduledRefreshRef.current = action;
    if (refreshScheduledRef.current) return;
    refreshScheduledRef.current = true;
    queueMicrotask(() => {
      refreshScheduledRef.current = false;
      const run = scheduledRefreshRef.current;
      scheduledRefreshRef.current = null;
      if (mountedRef.current) run?.();
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshScheduledRef.current = false;
      scheduledRefreshRef.current = null;
    };
  }, []);

  const pendingQueueChapters = useMemo(
    () => activeQueue?.externalSyncPrompt?.pendingChapters ?? [],
    [activeQueue?.externalSyncPrompt],
  );
  const currentLearningDate = learningDateIso();
  useEffect(() => {
    if (resolvedChapterDays.size === 0) return;
    const stillPending = new Set(pendingQueueChapters.map((ch) => ch.chapterId));
    setResolvedChapterDays((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Map<string, string>();
      for (const [id, day] of prev) {
        if (day === currentLearningDate && stillPending.has(id)) {
          next.set(id, day);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [pendingQueueChapters, resolvedChapterDays, currentLearningDate]);
  const resolvedTodayChapterIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, day] of resolvedChapterDays) {
      if (day === currentLearningDate) ids.add(id);
    }
    return ids;
  }, [resolvedChapterDays, currentLearningDate]);

  const refreshAfterAction = useCallback(async () => {
    try {
      if (controlledQueue === undefined) {
        await refreshQueue();
      } else if (onRefreshQueue) {
        await onRefreshQueue();
      } else {
        await refreshQueue();
      }
    } catch {
      /* Local resolved state keeps the action result visible if refresh fails */
    }
  }, [controlledQueue, refreshQueue, onRefreshQueue]);

  const refreshAfterExtend = useCallback(async () => {
    if (controlledQueue === undefined) {
      const ok = await refreshQueue();
      if (!ok) throw new Error("Could not refresh Today's plan");
      return;
    }
    if (onRefreshQueue) {
      await onRefreshQueue();
      return;
    }
    const ok = await refreshQueue();
    if (!ok) throw new Error("Could not refresh Today's plan");
  }, [controlledQueue, onRefreshQueue, refreshQueue]);

  const refreshOnReturn = useCallback(() => {
    if (returnRefreshScheduledRef.current) return;
    returnRefreshScheduledRef.current = true;
    Promise.resolve().then(() => {
      returnRefreshScheduledRef.current = false;
      void refreshAfterAction();
    });
  }, [refreshAfterAction]);

  useEffect(() => {
    const onPageShow = () => refreshOnReturn();
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [refreshOnReturn]);

  useEffect(() => {
    if (controlledQueue === undefined || !refreshOnFocusVisibility) return;
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") refreshOnReturn();
    };
    const onFocus = () => {
      if (document.visibilityState !== "hidden") refreshOnReturn();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, [controlledQueue, refreshOnFocusVisibility, refreshOnReturn]);

  useEffect(() => {
    if (!notifyHub || controlledQueue === undefined || !refreshOnSignals) return;
    const refresh = () =>
      scheduleRefresh(() => {
        void refreshAfterAction();
      });
    const offs = [
      notifyHub.subscribe("queue-changed", refresh),
      notifyHub.subscribe("curriculum-changed", refresh),
      notifyHub.subscribe("epistemic-changed", refresh),
      notifyHub.subscribe("code-defense-changed", refresh),
      notifyHub.subscribe("turn-settled", refresh),
      notifyHub.subscribe("chats-changed", refresh),
      notifyHub.onResync(refresh),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [
    notifyHub,
    controlledQueue,
    refreshOnSignals,
    refreshAfterAction,
    scheduleRefresh,
  ]);

  const handleExternalAction = async (
    chapterId: string,
    action: ExternalChapterAction,
  ) => {
    if (busyChapterId) return;
    setBusyChapterId(chapterId);
    setActionError(null);
    try {
      const note = exceptionNotes[chapterId]?.trim();
      const res = await fetch("/api/queue/external-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chapterId,
          action,
          ...(note ? { exceptionNote: note } : {}),
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(payload.error || `Confirmation failed (${res.status})`);
      }
      if (action === "defer") {
        // Defer keeps the prompt open and records nothing; only confirm/skip resolve it.
        setDeferredChapterIds((prev) => new Set(prev).add(chapterId));
      } else {
        const resolvedDay = learningDateIso();
        setResolvedChapterDays((prev) => {
          const next = new Map(prev);
          next.set(chapterId, resolvedDay);
          return next;
        });
        setDeferredChapterIds((prev) => {
          if (!prev.has(chapterId)) return prev;
          const next = new Set(prev);
          next.delete(chapterId);
          return next;
        });
      }
      onExternalConfirmed?.(chapterId, action);
      await refreshAfterAction();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : "Failed to confirm external chapter",
      );
    } finally {
      setBusyChapterId(null);
    }
  };

  const handleConfirmTriage = async (proposal: TriageProposal) => {
    if (triageBusy) return;
    setTriageBusy(true);
    setActionError(null);
    try {
      if (onConfirmTriage) {
        await onConfirmTriage(proposal);
      } else {
        const res = await fetch("/api/schedule/negotiate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "apply",
            patch: proposal.suggestedPatch,
          }),
        });
        const payload = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        if (!res.ok) {
          throw new Error(
            payload.error || `Triage apply failed (${res.status})`,
          );
        }
      }
      setDismissedTriageId(proposal.proposalId);
      await refreshAfterAction();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to apply triage proposal",
      );
    } finally {
      setTriageBusy(false);
    }
  };

  const effectiveRolloverState =
    controlledQueue !== undefined
      ? rolloverState
      : localRollover.stale
        ? localRollover.status
        : "idle";
  const effectiveRolloverError =
    controlledQueue !== undefined ? rolloverError : localRollover.error;
  const retryRollover =
    controlledQueue !== undefined ? onRetryRollover : localRollover.retry;

  const progress = activeQueue?.progress ?? null;
  const activeProgressRows =
    progress && Array.isArray(progress.active) ? progress.active : [];
  const completedProgressRows =
    progress && Array.isArray(progress.completed) ? progress.completed : [];
  const finishedActivityRefs = new Set(
    [...activeProgressRows, ...completedProgressRows]
      .map((row) => row?.activityRef)
      .filter((ref): ref is string => typeof ref === "string" && ref.length > 0),
  );
  const rawQueueItems = activeQueue?.items ?? [];
  const items =
    finishedActivityRefs.size > 0
      ? rawQueueItems.filter(
          (item) =>
            !(
              item.activityRef &&
              finishedActivityRefs.has(item.activityRef)
            ),
        )
      : rawQueueItems;
  const hero = items[0] ?? null;
  const rest = items.slice(1);
  const pendingChapters = pendingQueueChapters.filter(
    (ch) => !resolvedTodayChapterIds.has(ch.chapterId),
  );
  const triage =
    activeQueue?.triageProposal &&
    activeQueue.triageProposal.proposalId !== dismissedTriageId &&
    activeQueue.triageProposal.suggestedPatch.operations.length > 0 &&
    (activeQueue.triageProposal.deficitMinutes > 0 ||
      activeQueue.triageProposal.atRiskMilestoneIds.length > 0)
      ? activeQueue.triageProposal
      : null;
  const codeDefense = activeQueue?.codeDefenseSummary;
  const showCodeDefense =
    Boolean(codeDefense) &&
    (codeDefense!.pendingHotspots > 0 || Boolean(codeDefense!.message));
  const milestones = activeQueue?.milestoneForecasts ?? [];
  const queueCourseTitles = activeQueue?.courseTitles;
  const courseName = useCallback(
    (courseId?: string) =>
      resolveCourseName(courseId, queueCourseTitles, curriculum),
    [queueCourseTitles, curriculum],
  );
  const chapterName = useCallback(
    (chapterId?: string) => resolveChapterTitle(chapterId, curriculum),
    [curriculum],
  );

  const continueChat = useMemo(
    () => findTodayContinueSession(chats ?? []),
    [chats],
  );
  const activeSessions = continueChat
    ? activeProgressRows.filter((row) => row.chatId !== continueChat.id)
    : activeProgressRows;
  const continueCourseName = continueChat
    ? resolveCourseName(
        continueChat.learningContext?.courseId,
        queueCourseTitles,
        curriculum,
      )
    : "";
  const continueChapterName = continueChat
    ? resolveChapterTitle(continueChat.learningContext?.chapterId, curriculum)
    : null;

  const hasOverdueMilestone = milestones.some((m) => dueState(m.dueDate).overdue);
  const hasAtRiskMilestone = milestones.some((m) => m.status === "at_risk");
  const forecastIncomplete = Boolean(
    activeQueue &&
      !activeQueue.horizonFeasible &&
      !hasOverdueMilestone &&
      !hasAtRiskMilestone &&
      !triage &&
      milestones.length > 0 &&
      milestones.every(
        (m) => m.status === "unknown" || m.status === "beyond_horizon",
      ),
  );
  const step1Done = Boolean(configured);
  const step2Done = Boolean(
    hasCourses ||
      Object.keys(queueCourseTitles ?? {}).length > 0 ||
      (activeQueue?.milestoneForecasts ?? []).length > 0 ||
      (curriculum?.courses.length ?? 0) > 0,
  );

  if (effectiveRolloverState !== "idle") {
    return (
      <div
        data-testid="today-queue-home"
        className="mx-auto w-full max-w-[1240px] px-6 py-6 sm:px-8"
      >
        <div
          data-testid="today-queue-rollover"
          data-state={effectiveRolloverState}
          role={effectiveRolloverState === "error" ? "alert" : "status"}
          className={
            effectiveRolloverState === "error"
              ? "border-l-2 border-danger-fg bg-danger-subtle px-4 py-3 text-sm text-danger-fg"
              : "border-l-2 border-accent-border bg-surface-subtle px-4 py-3 text-sm text-ink-secondary"
          }
        >
          {effectiveRolloverState === "refreshing" ? (
            "Refreshing today's focus brief…"
          ) : (
            <>
              <p className="m-0">
                Could not refresh today&apos;s learning plan
                {effectiveRolloverError ? `: ${effectiveRolloverError}` : "."}
              </p>
              {retryRollover && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="today-queue-rollover-retry"
                  className="mt-2"
                  onClick={() => retryRollover()}
                >
                  Retry
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  const statusTone = hasOverdueMilestone
    ? "danger"
    : activeQueue?.horizonFeasible
      ? "success"
      : forecastIncomplete
        ? "neutral"
        : "warning";
  const statusLabel = hasOverdueMilestone
    ? "Milestone overdue"
    : activeQueue?.horizonFeasible
      ? "On track"
      : forecastIncomplete
        ? "Forecast incomplete"
        : "Schedule tight";
  const hasItems = items.length > 0;
  const hasProgressActivity =
    activeProgressRows.length > 0 || completedProgressRows.length > 0;
  const hasDeskActivity =
    hasItems || hasProgressActivity || milestones.length > 0 || Boolean(triage);
  const hasWeek =
    curriculumStatus === "error" ||
    (curriculum ? weekHasItems(curriculum) : hasItems);
  const showBudget = Boolean(activeQueue);
  const showEnergy = Boolean(activeQueue && hasItems);
  const showMilestones = milestones.length > 0 || forecastIncomplete;
  const showActions = showQuickAskAction || showScheduleAction;
  const showRail =
    showBudget ||
    showEnergy ||
    showMilestones ||
    hasWeek ||
    showCodeDefense ||
    showActions;

  return (
    <div
      data-testid="today-queue-home"
      className="mx-auto w-full max-w-[1240px] px-6 py-6 sm:px-8"
    >
      <section className="mb-5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border-subtle pb-3">
        <span
          suppressHydrationWarning
          className="text-sm font-medium tabular-nums text-ink-primary"
        >
          {formatBriefDate()}
        </span>
        {activeQueue &&
          hasDeskActivity &&
          (forecastIncomplete ? (
            <button
              type="button"
              data-testid="today-forecast-incomplete"
              onClick={onOpenNegotiate}
              title="Open schedule negotiation"
              className="inline-flex items-center rounded-control text-xs hover:opacity-80"
            >
              <StatusDot tone="neutral" label="Forecast incomplete" />
            </button>
          ) : (
            <StatusDot tone={statusTone} label={statusLabel} />
          ))}
      </section>

      {actionError && (
        <p
          role="alert"
          className="mb-5 border-l-2 border-danger-fg bg-danger-subtle px-4 py-2.5 text-sm text-danger-fg"
        >
          {actionError}
        </p>
      )}

      <div
        className={
          showRail
            ? "grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-0"
            : "min-w-0 max-w-[820px]"
        }
      >
        <div className={showRail ? "flex min-w-0 flex-col gap-5 lg:pr-10" : "flex min-w-0 flex-col gap-5"}>
          {continueChat && (
            <ContinueCard
              chat={continueChat}
              courseName={continueCourseName}
              chapterName={continueChapterName}
            />
          )}

          {!loading && progress && (
            <ActiveSessions
              active={activeSessions}
              courseName={courseName}
            />
          )}

          {loading ? (
            <div className="border-b border-border-subtle pb-5 text-sm text-ink-secondary">
              Preparing today&apos;s desk…
            </div>
          ) : hero ? (
            <TodayHero
              hero={hero}
              courseName={
                hero.courseId ? courseName(hero.courseId) : "Core progression"
              }
              chapterName={hero.chapterId ? chapterName(hero.chapterId) : null}
              chapterHrefValue={
                hero.courseId && hero.chapterId
                  ? chapterHref(hero.courseId, hero.chapterId)
                  : null
              }
              telemetry={telemetry}
              primary={!continueChat}
              onStart={() => onStartItem?.(hero)}
              onSprintChapter={
                onSprintChapter && hero.courseId && hero.chapterId
                  ? () =>
                      onSprintChapter(
                        hero,
                        hero.chapterId ? chapterName(hero.chapterId) : null,
                      )
                  : undefined
              }
            />
          ) : activeQueue?.research?.items.length ? null : progress ? (
            <section
              data-testid="today-queue-pending-empty"
              className="min-w-0 border-b border-border-subtle pb-5"
            >
              <h2 className="text-base font-semibold text-ink-primary">
                No ready work right now
              </h2>
              <p className="mt-1 text-sm leading-relaxed text-ink-secondary">
                {activeProgressRows.length > 0
                  ? "Resume an active session above, or extend today's plan for more eligible work."
                  : completedProgressRows.length > 0
                    ? "Everything planned so far is done. Extend today's plan if you want more eligible work."
                    : "There is no ready work for today's plan. Extend today's plan to authorize more time."}
              </p>
            </section>
          ) : continueChat ? null : (
            <FirstRunChecklist
              step1Done={step1Done}
              step2Done={step2Done}
              onOpenSetup={onOpenSetup}
            />
          )}

          {!loading && (
            <AgendaList
              items={rest}
              startIndex={2}
              courseName={courseName}
              chapterName={chapterName}
              telemetry={telemetry}
              onStartItem={onStartItem}
            />
          )}

          {!loading && <TodayResearch plan={activeQueue?.research} courseName={courseName} onStart={onStartResearch} onEditBudget={() => setBudgetEditorOpen(true)} onReviewSchedule={onOpenNegotiate} />}

          {!loading && (activeQueue?.diagnosticPrompts?.length ?? 0) > 0 && (
            <TodayDiagnosticPrompts
              prompts={activeQueue!.diagnosticPrompts!}
              onOpenDiagnosticPrompt={onOpenDiagnosticPrompt}
            />
          )}

          {!loading && (
            <LessonGaps
              lessonGaps={activeQueue?.lessonGaps}
              courseName={courseName}
            />
          )}

          {!loading && (
            <ContinuationPreview
              continuation={activeQueue?.continuation}
              courseName={courseName}
              telemetry={telemetry}
            />
          )}

          {!loading && progress && (
            <CompletedSessions
              completed={completedProgressRows}
              courseName={courseName}
            />
          )}

          {!loading && (
            <NextChapters
              chapters={activeQueue?.nextChapters ?? []}
              courseName={courseName}
              telemetry={telemetry}
            />
          )}

          {!loading && (
            <ExternalCheckIn
              pendingChapters={pendingChapters}
              lectureChoices={activeQueue?.lectureChoices}
              message={activeQueue?.externalSyncPrompt?.message}
              courseName={courseName}
              busyChapterId={busyChapterId}
              exceptionNotes={exceptionNotes}
              deferredChapterIds={deferredChapterIds}
              onNoteChange={(chapterId, value) =>
                setExceptionNotes((prev) => ({ ...prev, [chapterId]: value }))
              }
              onAction={(chapterId, action) =>
                void handleExternalAction(chapterId, action)
              }
              telemetry={telemetry}
            />
          )}

          {!loading && triage && (
            <TriageBanner
              triage={triage}
              telemetry={telemetry}
              busy={triageBusy}
              courseName={courseName}
              onConfirm={() => void handleConfirmTriage(triage)}
              onNegotiate={onOpenNegotiate}
              onDismiss={() => setDismissedTriageId(triage.proposalId)}
            />
          )}
        </div>

        {showRail && (
          <aside
            className="flex min-w-0 flex-col divide-y divide-border-subtle border-t border-border-subtle pt-2 lg:border-l lg:border-t-0 lg:border-border-subtle lg:pl-10 lg:pt-0"
            aria-label="Daily context"
          >
            {showBudget && activeQueue && (
              <TodayBudgetSection
                activeQueue={activeQueue}
                items={items}
                rawQueueItems={rawQueueItems}
                progress={progress}
                curriculum={curriculum}
                telemetry={telemetry}
                budgetEditorOpen={budgetEditorOpen}
                onToggleBudgetEditor={() =>
                  setBudgetEditorOpen((open) => !open)
                }
                extendPlanOpen={extendPlanOpen}
                onToggleExtendPlan={() => setExtendPlanOpen((open) => !open)}
                onRefreshAfterAction={refreshAfterAction}
                onRefreshAfterExtend={refreshAfterExtend}
              />
            )}

            {showEnergy && (
              <section className="py-4 first:pt-0 last:pb-0">
                <h2 className="mb-2 text-sm font-semibold text-ink-primary">
                  Energy
                </h2>
                <div data-testid="today-queue-energy">
                  <SegmentedControl
                    fullWidth
                    label="Daily energy pacing"
                    value={displayedEnergy}
                    onChange={(value) => {
                      const next = value as EnergyPreset;
                      setOptimisticEnergy({ fromQueue: activeQueue, value: next });
                      if (controlledQueue !== undefined) {
                        void onEnergyChange?.(next);
                      } else {
                        void fetchQueueForEnergy(next);
                      }
                    }}
                    options={ENERGY_OPTIONS.map((option) => ({
                      value: option.value,
                      label: option.label,
                      title: option.title,
                      testid: `energy-${option.value}`,
                    }))}
                  />
                </div>
              </section>
            )}

            {showMilestones && (
              <MilestoneRail
                milestones={milestones}
                courseName={courseName}
                telemetry={telemetry}
                forecastIncomplete={forecastIncomplete}
                onOpenNegotiate={onOpenNegotiate}
              />
            )}

            <TodayFlashcards queue={activeQueue} />

            {hasWeek && (
              <WeekRail
                curriculum={curriculum}
                status={curriculumStatus}
                onRetry={() => void refreshCurriculum()}
              />
            )}

            {showCodeDefense && codeDefense && (
              <CodeDefenseRail
                codeDefense={codeDefense}
                onStartCodeDefense={onStartCodeDefense}
              />
            )}

            {showActions && (
              <section className="flex flex-wrap items-center gap-x-3 gap-y-1 py-4 first:pt-0 last:pb-0">
                {showQuickAskAction && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="today-queue-free-ask"
                    onClick={onFreeQuestion}
                  >
                    <SearchIcon className="size-3.5" strokeWidth={1.6} />
                    Quick ask
                    <Kbd>{formatBinding(bindingForAction("open-command-palette"))}</Kbd>
                  </Button>
                )}
                {showScheduleAction && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="today-queue-adjust-schedule"
                    onClick={onOpenNegotiate}
                  >
                    <CalendarClockIcon className="size-3.5" strokeWidth={1.6} />
                    Adjust schedule
                  </Button>
                )}
              </section>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
