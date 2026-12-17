"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  BookOpenIcon,
  CalendarCheck2Icon,
  CalendarClockIcon,
  CheckIcon,
  Code2Icon,
  NetworkIcon,
  PlayIcon,
  SearchIcon,
  SparklesIcon,
  TargetIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { Kbd, ProgressBar } from "@/components/ui/primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Card } from "@/components/ui/card";
import { ListRow } from "@/components/ui/list-row";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
import type {
  EnergyLevel,
  MilestoneForecast,
  QueueActionKind,
  QueueItem,
  TriageProposal,
} from "@/src/core";
import { learningDateIso } from "@/src/core";
import { useLearningRollover } from "@/components/use-learning-rollover";
import { cn } from "@/lib/utils";

/** A readable course label. The queue carries ids; the page never shows a
 *  raw slug — a missing catalog entry falls back to the humanized id. */
export function humanizeCourseId(courseId: string): string {
  const words = courseId.replace(/[_\-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : courseId;
}

/** Days until a milestone, as the rail states it. Overdue is NEGATIVE by
 *  definition — the old badge could show "2d overdue" beside a green
 *  ON TRACK because feasibility and lateness were conflated. */
export function dueState(
  dueDate: string,
  now = new Date(),
): { label: string; overdue: boolean } {
  const due = new Date(`${dueDate.slice(0, 10)}T12:00:00`);
  if (!Number.isFinite(due.getTime()))
    return { label: "no due date", overdue: false };
  const days = Math.round((due.getTime() - now.getTime()) / 86_400_000);
  if (days < 0) return { label: `${Math.abs(days)}d overdue`, overdue: true };
  if (days === 0) return { label: "due today", overdue: false };
  return { label: `in ${days} day${days === 1 ? "" : "s"}`, overdue: false };
}

/** Action kinds carry one quiet tone; only repair/probe kinds warn. */
function actionTone(
  kind: QueueActionKind,
): "neutral" | "success" | "warning" | "info" {
  if (kind === "new_encode") return "success";
  if (
    kind === "warmup_review" ||
    kind === "l2_probe" ||
    kind === "micro_repair"
  )
    return "warning";
  return "info";
}

export interface ExternalSyncPrompt {
  pendingChapters: Array<{
    chapterId: string;
    courseId: string;
    title: string;
    targetDate: string;
    nodeCount: number;
  }>;
  message: string;
}

export interface CodeDefenseSummary {
  pendingHotspots: number;
  recentSnapshots: number;
  projects: Array<{ projectId: string; name: string; pendingHotspots: number }>;
  message: string | null;
  latestSnapshotId?: string;
}

export interface TodayQueueData {
  items: QueueItem[];
  totalMinutes: number;
  budgetMinutes: number;
  remainingMinutes: number;
  energyLevel: number;
  blockedByConstraints: string[];
  outerFringeCount: number;
  skippedNodeIds: string[];
  triageProposal: TriageProposal | null;
  externalSyncPrompt: ExternalSyncPrompt | null;
  codeDefenseSummary: CodeDefenseSummary;
  horizonFeasible: boolean;
  milestoneForecasts: MilestoneForecast[];
  /** courseId → title from the queue payload (absent on legacy seeds). */
  courseTitles?: Record<string, string>;
}

const ACTION_LABEL: Record<QueueActionKind, string> = {
  warmup_review: "Warmup Review",
  new_encode: "New Concept",
  review_recall: "Recall Review",
  practice_interleave: "Interleaved Practice",
  l2_probe: "Prereq Probe",
  micro_repair: "Micro Repair",
  closed_book_drill: "Closed-Book Drill",
};

const ACTION_COLOR: Record<QueueActionKind, string> = {
  warmup_review: "var(--lh-warning)",
  new_encode: "var(--lh-success)",
  review_recall: "var(--lh-accent)",
  practice_interleave: "var(--lh-accent)",
  l2_probe: "var(--lh-warning)",
  micro_repair: "var(--lh-warning)",
  closed_book_drill: "var(--lh-accent)",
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
  { value: "normal", label: "Steady", title: "Balanced encoding and practice" },
  {
    value: "high",
    label: "Sprint",
    title: "Full cognitive load and deep drills",
  },
];

const REASON_LABELS: Record<string, string> = {
  outer_fringe_ready: "Prerequisites satisfied — ready to learn",
  prerequisite_decay_warmup: "Quick prerequisite refresh before continuing",
  external_coverage_probe: "Quick check on covered course material",
  active_misconception: "Targeted repair for a recent misconception",
  unverified_regime: "Verify conceptual edge cases",
  fsrs_due: "Ideal review window",
  retention_below_band: "Memory strength dipping below target",
  low_energy_suppressed: "Adjusted for Recovery pacing",
};

function formatHumanReason(reason: string): string {
  return REASON_LABELS[reason] ?? reason.replace(/_/g, " ");
}

function formatMemoryStrengthLabel(item: QueueItem): string {
  if (item.actionKind === "new_encode" && item.retrievability === 0) {
    return "New material · Ready to encode";
  }
  const pct = Math.round(item.retrievability * 100);
  if (pct >= 85) return `Strong (${pct}%)`;
  if (pct >= 65) return `Settling (${pct}%)`;
  if (pct > 0) return `Needs reinforcement (${pct}%)`;
  return "Unseen · Ready";
}

function formatBriefDate(): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date());
}

function BriefLink({
  href,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & { href: string }) {
  if (typeof window !== "undefined" && typeof self === "undefined") {
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  }
  return (
    <Link href={href} {...props}>
      {children}
    </Link>
  );
}

export interface TodayQueueHomeProps {
  /** Optional controlled/SSR queue seed; when omitted, fetches `/api/queue`. */
  queue?: TodayQueueData | null;
  canvasLabel?: string;
  onStartItem?: (item: QueueItem) => void;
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
    action: "confirm" | "skip" | "defer",
  ) => void;
  onQueueUpdated?: (next: TodayQueueData) => void;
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
  /** Cross-day Home rollover state owned by the real Home. */
  rolloverState?: "idle" | "refreshing" | "error";
  rolloverError?: string;
  onRetryRollover?: () => void;
}

/**
 * Editorial Focus Brief (`/`): renders the daily focus status strip, the
 * Next Best Action hero card, the scannable upcoming timeline, and the
 * Cognitive Inbox (milestones, schedule overload stop-loss triage, external
 * course check-ins, and daily Code Defense entry).
 */
export function TodayQueueHome({
  queue: controlledQueue,
  onStartItem,
  onOpenNegotiate,
  onFreeQuestion,
  onStartCodeDefense,
  onConfirmTriage,
  onExternalConfirmed,
  onQueueUpdated,
  showScheduleAction = true,
  showQuickAskAction = true,
  hasCourses = false,
  configured = false,
  onOpenSetup,
  rolloverState = "idle",
  rolloverError,
  onRetryRollover,
}: TodayQueueHomeProps) {
  const notifyHub = useNotifyHub();
  const { appearance } = useAppearance();
  const telemetry = appearance.telemetryMode;

  const [fetchedQueue, setFetchedQueue] = useState<TodayQueueData | null>(null);
  const [energyChoice, setEnergyChoice] = useState<EnergyLevel>("normal");
  const [loading, setLoading] = useState(controlledQueue === undefined);
  const [busyChapterId, setBusyChapterId] = useState<string | null>(null);
  const [resolvedChapterIds, setResolvedChapterIds] = useState<Set<string>>(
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

  const activeQueue =
    controlledQueue !== undefined ? controlledQueue : fetchedQueue;

  const refreshQueue = useCallback(
    async (energy: EnergyLevel = energyChoice, expectedDay?: string): Promise<boolean> => {
      try {
        const params = new URLSearchParams();
        params.set("energyLevel", String(energy));
        const res = await fetch(`/api/queue?${params.toString()}`);
        if (!res.ok) return false;
        const data = (await res.json()) as TodayQueueData;
        if (expectedDay && learningDateIso() !== expectedDay) return true;
        setFetchedQueue(data);
        onQueueUpdated?.(data);
        return true;
      } catch {
        /* Keep existing view on transient network failure */
        return false;
      } finally {
        setLoading(false);
      }
    },
    [energyChoice, onQueueUpdated],
  );
  const rolloverFetchQueue = useCallback(
    async (expectedDay: string) => {
      const ok = await refreshQueue(energyChoice, expectedDay);
      if (!ok) throw new Error("Could not load today's learning plan");
    },
    [energyChoice, refreshQueue],
  );
  const localRollover = useLearningRollover({
    enabled: controlledQueue === undefined,
    fetchQueue: rolloverFetchQueue,
  });

  useEffect(() => {
    if (controlledQueue !== undefined) {
      setLoading(false);
      return;
    }
    void refreshQueue(energyChoice);
  }, [controlledQueue, energyChoice, refreshQueue]);
  useEffect(() => {
    if (!notifyHub || controlledQueue !== undefined) return;
    const offs = [
      notifyHub.subscribe("queue-changed", () => void refreshQueue()),
      notifyHub.subscribe("curriculum-changed", () => void refreshQueue()),
      notifyHub.subscribe("epistemic-changed", () => void refreshQueue()),
      notifyHub.subscribe("code-defense-changed", () => void refreshQueue()),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [notifyHub, controlledQueue, refreshQueue]);

  const handleExternalAction = async (
    chapterId: string,
    action: "confirm" | "skip" | "defer",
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
      setResolvedChapterIds((prev) => new Set(prev).add(chapterId));
      onExternalConfirmed?.(chapterId, action);
      if (controlledQueue === undefined) {
        await refreshQueue();
      }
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
      if (controlledQueue === undefined) {
        await refreshQueue();
      }
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to apply triage proposal",
      );
    } finally {
      setTriageBusy(false);
    }
  };

  const effectiveRolloverState =
    controlledQueue !== undefined ? rolloverState : localRollover.stale ? localRollover.status : "idle";
  const effectiveRolloverError =
    controlledQueue !== undefined ? rolloverError : localRollover.error;
  const retryRollover = controlledQueue !== undefined ? onRetryRollover : localRollover.retry;
  const items = activeQueue?.items ?? [];
  const hero = items[0] ?? null;
  const rest = items.slice(1);
  const pendingChapters = (
    activeQueue?.externalSyncPrompt?.pendingChapters ?? []
  ).filter((ch) => !resolvedChapterIds.has(ch.chapterId));
  const triage =
    activeQueue?.triageProposal &&
    activeQueue.triageProposal.proposalId !== dismissedTriageId &&
    activeQueue.triageProposal.suggestedPatch.operations.length > 0
      ? activeQueue.triageProposal
      : null;
  const codeDefense = activeQueue?.codeDefenseSummary;
  const showCodeDefense =
    Boolean(codeDefense) &&
    (codeDefense!.pendingHotspots > 0 || Boolean(codeDefense!.message));
  const milestones = activeQueue?.milestoneForecasts ?? [];

  const budgetMinutes = Math.max(1, activeQueue?.budgetMinutes ?? 60);
  const totalMinutes = activeQueue?.totalMinutes ?? 0;
  const budgetPct = Math.min(
    100,
    Math.round((totalMinutes / budgetMinutes) * 100),
  );
  const budgetTight = activeQueue
    ? totalMinutes > activeQueue.budgetMinutes
    : false;
  const courseNames = activeQueue?.courseTitles ?? {};
  const courseName = (courseId?: string) =>
    courseId ? (courseNames[courseId] ?? humanizeCourseId(courseId)) : "";
  const hasOverdueMilestone = milestones.some(
    (m) => dueState(m.dueDate).overdue,
  );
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
    Object.keys(activeQueue?.courseTitles ?? {}).length > 0 ||
    (activeQueue?.milestoneForecasts ?? []).length > 0,
  );

  if (effectiveRolloverState !== "idle") {
    return (
      <div
        data-testid="today-queue-home"
        className="mx-auto w-full max-w-[1120px] px-8 py-7"
      >
        <div
          data-testid="today-queue-rollover"
          data-state={effectiveRolloverState}
          role={effectiveRolloverState === "error" ? "alert" : "status"}
          className={
            effectiveRolloverState === "error"
              ? "rounded-card border border-danger-border bg-danger-subtle px-4 py-3 text-sm text-danger-fg"
              : "rounded-card border border-border-subtle bg-surface-elevated px-4 py-3 text-sm text-ink-secondary"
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

  return (
    <div
      data-testid="today-queue-home"
      className="mx-auto w-full max-w-[1120px] px-8 py-7"
    >
      {/* The date line. The header owns the actions; this strip only
			    reports state, so nothing here duplicates a header control. */}
      <section className="mb-6 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span
          suppressHydrationWarning
          className="text-sm tabular-nums text-ink-secondary"
        >
          {formatBriefDate()}
        </span>
        {activeQueue && (
          <StatusDot
            tone={
              hasOverdueMilestone
                ? "danger"
                : activeQueue.horizonFeasible
                  ? "success"
                  : forecastIncomplete
                    ? "neutral"
                    : "warning"
            }
            label={
              hasOverdueMilestone
                ? "Milestone overdue"
                : activeQueue.horizonFeasible
                  ? "On track"
                  : forecastIncomplete
                    ? "Forecast incomplete"
                    : "Schedule tight"
            }
          />
        )}
      </section>

      {actionError && (
        <p
          role="alert"
          className="mb-5 rounded-card border border-danger-border bg-danger-subtle px-4 py-2.5 text-sm text-danger-fg"
        >
          {actionError}
        </p>
      )}

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="flex min-w-0 flex-col">
          {loading ? (
            <div className="rounded-card border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
              Preparing today&apos;s focus brief…
            </div>
          ) : hero ? (
            <Card
              tone="elevated"
              padding="lg"
              data-testid="today-queue-hero"
              className="min-w-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-[0.08em] text-ink-tertiary">
                  Up next
                </span>
                <span className="text-sm tabular-nums text-ink-secondary">
                  ~{hero.estimatedMinutes} min
                </span>
              </div>

              <h2 className="mt-2 text-2xl font-semibold leading-snug tracking-tight text-ink-primary">
                {hero.title}
              </h2>
              <p className="mt-1 text-sm text-ink-secondary">
                {hero.courseId ? courseName(hero.courseId) : "Core progression"}
                {telemetry
                  ? ` · ${hero.courseId ?? "no course"} · ${hero.nodeId}`
                  : ""}
              </p>

              <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2">
                <StatusDot
                  tone={actionTone(hero.actionKind)}
                  label={ACTION_LABEL[hero.actionKind]}
                />
                {hero.reasons.length > 0 && (
                  <StatusDot
                    label={
                      telemetry
                        ? `Signals: ${hero.reasons.join(", ")} · priority=${hero.priorityScore.toFixed(3)}`
                        : hero.reasons.map(formatHumanReason).join(" · ")
                    }
                  />
                )}
              </div>

              <div className="mt-5 border-t border-border-subtle pt-4">
                <div className="mb-1.5 flex items-center justify-between gap-3 text-sm">
                  <span className="text-ink-secondary">Memory strength</span>
                  <span className="tabular-nums text-ink-secondary">
                    {telemetry
                      ? `R=${Math.round(hero.retrievability * 100)}% · +${hero.expectedReadinessGain.toFixed(2)} readiness`
                      : formatMemoryStrengthLabel(hero)}
                  </span>
                </div>
                <ProgressBar
                  label="Memory strength"
                  value={
                    hero.retrievability > 0
                      ? Math.max(
                          6,
                          Math.min(100, Math.round(hero.retrievability * 100)),
                        )
                      : 4
                  }
                  tone={
                    hero.retrievability >= 0.85
                      ? "success"
                      : hero.retrievability >= 0.55
                        ? "accent"
                        : "warning"
                  }
                />
              </div>

              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm text-ink-secondary">
                  {hero.milestoneIds.length > 0
                    ? `Supports ${hero.milestoneIds.length} upcoming milestone${hero.milestoneIds.length === 1 ? "" : "s"}${
                        telemetry ? ` (${hero.milestoneIds.join(", ")})` : ""
                      }`
                    : "Core mastery progression"}
                </span>
                <Button
                  type="button"
                  size="sm"
                  data-testid="today-queue-start-hero"
                  onClick={() => onStartItem?.(hero)}
                >
                  <PlayIcon className="size-3.5" />
                  Start session
                </Button>
              </div>
            </Card>
          ) : (
            <Card
              tone="elevated"
              padding="lg"
              data-testid="today-queue-empty"
              className="min-w-0"
            >
              <h2 className="text-xl font-semibold tracking-tight text-ink-primary">
                Set up your workbench
              </h2>
              <p className="mt-1 text-sm text-ink-secondary">
                Three steps before the first session.
              </p>
              <ol className="mt-5 flex flex-col">
                <li className="flex items-center gap-3 border-b border-border-subtle py-3.5">
                  <span
                    className={
                      step1Done
                        ? "flex size-5 items-center justify-center rounded-full border border-success-border bg-success-subtle text-success-fg"
                        : "flex size-5 items-center justify-center rounded-full border border-border-default text-xs tabular-nums text-ink-tertiary"
                    }
                  >
                    {step1Done ? <CheckIcon className="size-3" /> : "1"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className={
                        step1Done
                          ? "text-base font-medium text-ink-secondary line-through"
                          : "text-base font-medium text-ink-primary"
                      }
                    >
                      Connect an AI provider
                    </p>
                    <p className="text-sm text-ink-secondary">
                      Add a key to unlock tutoring, drills and code defense.
                    </p>
                  </div>
                  {step1Done ? (
                    <StatusDot tone="success" label="Done" />
                  ) : onOpenSetup ? (
                    <Button
                      type="button"
                      size="sm"
                      data-testid="setup-cta"
                      onClick={onOpenSetup}
                    >
                      Add provider key
                    </Button>
                  ) : null}
                </li>
                <li className="flex items-center gap-3 border-b border-border-subtle py-3.5">
                  <span
                    className={
                      step2Done
                        ? "flex size-5 items-center justify-center rounded-full border border-success-border bg-success-subtle text-success-fg"
                        : "flex size-5 items-center justify-center rounded-full border border-border-default text-xs tabular-nums text-ink-tertiary"
                    }
                  >
                    {step2Done ? <CheckIcon className="size-3" /> : "2"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className={
                        step2Done
                          ? "text-base font-medium text-ink-secondary line-through"
                          : "text-base font-medium text-ink-primary"
                      }
                    >
                      Import a course syllabus
                    </p>
                    <p className="text-sm text-ink-secondary">
                      PDF, Markdown, or a pasted outline.
                    </p>
                  </div>
                  {step2Done ? (
                    <StatusDot tone="success" label="Done" />
                  ) : (
                    <Button asChild size="sm" variant="outline">
                      <BriefLink href="/courses">
                        <BookOpenIcon className="size-3.5" />
                        Courses
                      </BriefLink>
                    </Button>
                  )}
                </li>
                <li className="flex items-center gap-3 py-3.5">
                  <span className="flex size-5 items-center justify-center rounded-full border border-border-default text-xs tabular-nums text-ink-tertiary">
                    3
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-base font-medium text-ink-primary">
                      Start your first session
                    </p>
                    <p className="text-sm text-ink-secondary">
                      Pick the next concept from the graph or ask a question.
                    </p>
                  </div>
                  <Button asChild size="sm" variant="outline">
                    <BriefLink href="/graph">
                      <NetworkIcon className="size-3.5" />
                      Graph
                    </BriefLink>
                  </Button>
                </li>
              </ol>
            </Card>
          )}

          {rest.length > 0 && (
            <section data-testid="today-queue-list" className="mt-8">
              <div className="mb-1 flex items-baseline justify-between">
                <h2 className="text-sm font-medium text-ink-primary">Then</h2>
                <span className="text-sm tabular-nums text-ink-tertiary">
                  {rest.reduce((acc, item) => acc + item.estimatedMinutes, 0)}{" "}
                  min remaining
                </span>
              </div>
              <ol className="divide-y divide-border-subtle border-y border-border-subtle">
                {rest.map((item, index) => (
                  <li key={item.itemId}>
                    <ListRow
                      as="div"
                      height="md"
                      data-testid={`today-queue-item-${item.nodeId}`}
                      leading={
                        <span className="w-4 shrink-0 text-xs tabular-nums text-ink-tertiary">
                          {index + 2}
                        </span>
                      }
                      trailing={
                        <div className="flex shrink-0 items-center gap-2.5">
                          <span className="text-sm tabular-nums text-ink-secondary">
                            {item.estimatedMinutes} min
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
                        </div>
                      }
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="truncate text-base text-ink-primary">
                          {item.title}
                        </span>
                        <StatusDot
                          tone={actionTone(item.actionKind)}
                          label={ACTION_LABEL[item.actionKind]}
                        />
                        {telemetry && (
                          <span className="text-xs tabular-nums text-ink-tertiary">
                            {item.nodeId} · R=
                            {Math.round(item.retrievability * 100)}% · +
                            {item.expectedReadinessGain.toFixed(2)} readiness
                          </span>
                        )}
                      </div>
                      <p className="truncate text-sm text-ink-secondary">
                        {item.courseId
                          ? courseName(item.courseId)
                          : "Core progression"}
                      </p>
                    </ListRow>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>

        <aside
          className="flex min-w-0 flex-col divide-y divide-border-subtle"
          aria-label="Daily context"
        >
          {activeQueue && (
            <section className="py-5 first:pt-0 last:pb-0">
              <div className="mb-1.5 flex items-baseline justify-between">
                <h2 className="text-sm font-medium text-ink-primary">
                  Daily budget
                </h2>
                <span className="text-sm tabular-nums text-ink-secondary">
                  {activeQueue.totalMinutes} / {activeQueue.budgetMinutes} min
                </span>
              </div>
              <div data-testid="today-queue-budget">
                <ProgressBar
                  label="Daily budget"
                  value={budgetPct}
                  tone={budgetTight ? "warning" : "accent"}
                />
              </div>
              <p className="mt-2 text-sm text-ink-secondary">
                {activeQueue.items.length === 0 &&
                activeQueue.totalMinutes === 0
                  ? "No study items queued yet."
                  : budgetTight
                    ? "Over budget — the queue trims the tail."
                    : `${Math.max(0, activeQueue.budgetMinutes - activeQueue.totalMinutes)} min of slack left.`}
              </p>
            </section>
          )}

          <section className="py-5 first:pt-0 last:pb-0">
            <h2 className="mb-2 text-sm font-medium text-ink-primary">
              Energy
            </h2>
            <div data-testid="today-queue-energy">
              <SegmentedControl
                fullWidth
                label="Daily energy pacing"
                value={
                  energyChoice === "low"
                    ? "low"
                    : energyChoice === "high"
                      ? "high"
                      : "normal"
                }
                onChange={(value) => setEnergyChoice(value as EnergyLevel)}
                options={ENERGY_OPTIONS.map((option) => ({
                  value: option.value,
                  label: option.label,
                  title: option.title,
                  testid: `energy-${option.value}`,
                }))}
              />
            </div>
            <p className="mt-2 text-sm text-ink-secondary">
              {ENERGY_OPTIONS.find((option) => option.value === energyChoice)
                ?.title ?? ""}
            </p>
          </section>

          <section className="py-5 first:pt-0 last:pb-0">
            <div className="mb-2 flex items-baseline justify-between">
              <h2 className="text-sm font-medium text-ink-primary">
                Milestones
              </h2>
              <BriefLink
                href="/courses"
                className="text-sm text-ink-secondary hover:text-ink-primary"
              >
                Courses
              </BriefLink>
            </div>
            {milestones.length === 0 ? (
              <p className="text-sm leading-relaxed text-ink-secondary">
                No upcoming milestones yet. Add an exam or checkpoint in
                Courses.
              </p>
            ) : (
              <ul className="flex flex-col gap-3">
                {milestones.map((m) => {
                  const due = dueState(m.dueDate);
                  const pct =
                    m.projectedReadiness === null
                      ? null
                      : Math.max(
                          0,
                          Math.min(100, Math.round(m.projectedReadiness * 100)),
                        );
                  const targetPct = Math.round(m.targetRetention * 100);
                  return (
                    <li
                      key={m.milestoneId}
                      className="border-b border-border-subtle pb-3 last:border-0 last:pb-0"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-base font-medium text-ink-primary">
                            {m.title}
                          </p>
                          <p className="text-sm text-ink-secondary">
                            {courseName(m.courseId)}
                            {!due.overdue && (
                              <>
                                {" "}
                                ·{" "}
                                <span className="tabular-nums">
                                  {due.label}
                                </span>
                              </>
                            )}
                          </p>
                        </div>
                        {due.overdue ? (
                          <span className="shrink-0 whitespace-nowrap rounded-control bg-danger-subtle px-1.5 py-0.5 text-xs font-medium text-danger-fg">
                            {due.label}
                          </span>
                        ) : (
                          <span className="shrink-0 whitespace-nowrap">
                            <StatusDot
                              tone={
                                m.status === "feasible"
                                  ? "success"
                                  : m.status === "at_risk"
                                    ? "warning"
                                    : "neutral"
                              }
                              label={
                                m.status === "feasible"
                                  ? "On track"
                                  : m.status === "at_risk"
                                    ? "At risk"
                                    : m.status === "overdue"
                                      ? "Overdue"
                                      : m.status === "beyond_horizon"
                                        ? "Beyond horizon"
                                        : "Unknown"
                              }
                            />
                          </span>
                        )}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <ProgressBar
                          label={`${m.title} readiness`}
                          value={pct ?? 0}
                          tone={
                            pct === null
                              ? "accent"
                              : pct >= targetPct
                                ? "success"
                                : due.overdue
                                  ? "danger"
                                  : m.status === "at_risk"
                                    ? "warning"
                                    : "accent"
                          }
                          className="h-1"
                        />
                        <span
                          title="Projected readiness / Target"
                          className="w-20 shrink-0 text-right text-xs tabular-nums text-ink-secondary"
                        >
                          {pct === null ? "未知" : `${pct}%`} / {targetPct}%
                        </span>
                      </div>
                      {telemetry && (
                        <p className="mt-1 text-xs tabular-nums text-ink-tertiary">
                          {m.coveredNodeCount}/{m.totalActiveNodeCount} nodes ·
                          deferred {m.deferredNodeCount}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {(showQuickAskAction || showScheduleAction) && (
            <section className="flex flex-wrap items-center gap-x-3 gap-y-1 py-5 first:pt-0 last:pb-0">
              {showQuickAskAction && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="today-queue-free-ask"
                  onClick={onFreeQuestion}
                >
                  <SearchIcon className="size-3.5" />
                  Quick ask
                  <Kbd>⌘K</Kbd>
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
                  <CalendarClockIcon className="size-3.5" />
                  Adjust schedule
                </Button>
              )}
            </section>
          )}

          {triage && (
            <section
              data-testid="triage-proposal-banner"
              className="rounded-card border border-warning-border bg-warning-subtle p-4 py-5"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning-fg" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-base font-medium text-ink-primary">
                      {triage.deficitMinutes > 0
                        ? telemetry
                          ? `Schedule overload (${triage.proposalId})`
                          : "Schedule overload"
                        : telemetry
                          ? `Milestone at risk (${triage.proposalId})`
                          : "Milestone at risk"}
                    </h3>
                    {triage.deficitMinutes > 0 ? (
                      <span className="rounded-control border border-warning-border px-1.5 py-0.5 text-xs font-medium text-warning-fg">
                        −{triage.deficitMinutes} min
                      </span>
                    ) : triage.atRiskMilestoneIds.length > 0 ? (
                      <span className="rounded-control border border-warning-border px-1.5 py-0.5 text-xs font-medium text-warning-fg">
                        {triage.atRiskMilestoneIds.length} at risk
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-sm text-ink-secondary">
                    {triage.reason}
                  </p>
                  <p className="mt-2 text-sm leading-relaxed text-ink-primary">
                    Defer {triage.recommendedDeferrals.length} lower-priority
                    topic
                    {triage.recommendedDeferrals.length === 1 ? "" : "s"} (~
                    {triage.estimatedMinutesSaved} min saved) to protect{" "}
                    {triage.preservedHubNodeIds.length} core topic
                    {triage.preservedHubNodeIds.length === 1 ? "" : "s"}.
                    {triage.projectedReadinessAfterTriage !== null && (
                      <>
                        {" "}
                        Projected readiness after applying:{" "}
                        <span className="tabular-nums font-medium">
                          {Math.round(
                            triage.projectedReadinessAfterTriage * 100,
                          )}
                          %
                        </span>
                        .
                      </>
                    )}
                  </p>
                </div>
              </div>
              {triage.recommendedDeferrals.length > 0 && (
                <ul className="mt-3 flex flex-col gap-1">
                  {triage.recommendedDeferrals.slice(0, 4).map((cand) => (
                    <li
                      key={cand.nodeId}
                      className="flex items-center justify-between gap-2 text-sm"
                    >
                      <span className="truncate text-ink-primary">
                        {cand.title}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-ink-secondary">
                        {courseName(cand.courseId)} · ~{cand.estimatedMinutes}m
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  data-testid="triage-confirm"
                  disabled={triageBusy}
                  onClick={() => void handleConfirmTriage(triage)}
                >
                  {triageBusy ? "Applying…" : "Apply stop-loss"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="triage-negotiate"
                  onClick={onOpenNegotiate}
                >
                  Negotiate
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="triage-dismiss"
                  onClick={() => setDismissedTriageId(triage.proposalId)}
                >
                  Dismiss
                </Button>
              </div>
            </section>
          )}

          {pendingChapters.length > 0 && (
            <section
              data-testid="external-sync-prompt"
              className="py-5 first:pt-0 last:pb-0"
            >
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h3 className="text-base font-medium text-ink-primary">
                  External course check-in
                </h3>
                <StatusDot
                  tone="info"
                  label={`${pendingChapters.length} pending`}
                />
              </div>
              {activeQueue?.externalSyncPrompt?.message && (
                <p className="mb-2 text-sm text-ink-secondary">
                  {activeQueue.externalSyncPrompt.message}
                </p>
              )}
              <ul className="flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
                {pendingChapters.map((ch) => (
                  <li
                    key={ch.chapterId}
                    data-testid={`external-chapter-${ch.chapterId}`}
                    className="flex flex-col gap-2 py-3"
                  >
                    <div>
                      <p className="text-base text-ink-primary">
                        {ch.title}{" "}
                        <span className="text-sm text-ink-secondary">
                          ({courseName(ch.courseId)})
                        </span>
                      </p>
                      <p className="text-sm text-ink-secondary">
                        Target{" "}
                        <span className="tabular-nums">
                          {ch.targetDate.slice(0, 10)}
                        </span>{" "}
                        · {ch.nodeCount} concept
                        {ch.nodeCount === 1 ? "" : "s"}
                      </p>
                    </div>
                    <input
                      type="text"
                      aria-label={`Exception note for ${ch.title}`}
                      data-testid={`external-note-${ch.chapterId}`}
                      value={exceptionNotes[ch.chapterId] ?? ""}
                      onChange={(e) =>
                        setExceptionNotes((prev) => ({
                          ...prev,
                          [ch.chapterId]: e.target.value,
                        }))
                      }
                      placeholder="Optional note (e.g. skipped proof)…"
                      className="h-7 w-full rounded-control border border-border-subtle bg-surface-canvas px-2 text-sm text-ink-primary outline-none focus:border-accent-border"
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        data-testid={`external-confirm-${ch.chapterId}`}
                        disabled={busyChapterId !== null}
                        onClick={() =>
                          void handleExternalAction(ch.chapterId, "confirm")
                        }
                      >
                        Confirm
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        data-testid={`external-defer-${ch.chapterId}`}
                        disabled={busyChapterId !== null}
                        onClick={() =>
                          void handleExternalAction(ch.chapterId, "defer")
                        }
                      >
                        Defer
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid={`external-skip-${ch.chapterId}`}
                        disabled={busyChapterId !== null}
                        onClick={() =>
                          void handleExternalAction(ch.chapterId, "skip")
                        }
                      >
                        Skip
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {showCodeDefense && codeDefense && (
            <section
              data-testid="code-defense-entry"
              className="py-5 first:pt-0 last:pb-0"
            >
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-base font-medium text-ink-primary">
                  Daily code defense
                </h3>
                <StatusDot
                  tone="info"
                  label={`${codeDefense.pendingHotspots} hotspot${codeDefense.pendingHotspots === 1 ? "" : "s"}`}
                />
              </div>
              <p className="mt-1 text-sm text-ink-secondary">
                {codeDefense.message ??
                  `${codeDefense.recentSnapshots} recent snapshot(s) across ${codeDefense.projects.length} project(s) ready for oral defense.`}
              </p>
              {codeDefense.projects.length > 0 && (
                <p className="mt-1 text-sm text-ink-secondary">
                  {codeDefense.projects.map((p) => p.name).join(" · ")}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="start-code-defense"
                  onClick={() => onStartCodeDefense?.(codeDefense)}
                >
                  <Code2Icon className="size-3.5" />
                  Launch defense
                </Button>
                <BriefLink
                  href="/code"
                  className="inline-flex items-center gap-1 text-sm text-ink-secondary hover:text-ink-primary"
                >
                  Code lab
                  <ArrowRightIcon className="size-3" />
                </BriefLink>
              </div>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
