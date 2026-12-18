"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { TodayQueueData } from "@/components/harness/today/types";
import { learningDateIso } from "@/src/core";
import type {
  FlashcardNextReviewResult,
  FlashcardRevealResult,
  FlashcardTodayReview,
} from "./types";
import {
  useFlashcardPlugin,
  type FlashcardPluginClient,
} from "./use-flashcard-plugin";

export interface TodayFlashcardBudget {
  availableMinutes: number;
  remainingMinutes: number;
  microRepairMinutes: number;
  deadlineRisk: boolean;
  shareRatio: number;
  shareMinutes: number;
  maxCards: number;
  blocked: boolean;
  reason: string | null;
}

const RATINGS: ReadonlyArray<{ rating: 1 | 2 | 3 | 4; label: string }> = [
  { rating: 1, label: "Again" },
  { rating: 2, label: "Hard" },
  { rating: 3, label: "Good" },
  { rating: 4, label: "Easy" },
];

function newRequestId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `today-review-${uuid}`;
  } catch {
    /* fall through to the non-crypto request identity */
  }
  return `today-review-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Bounded Today review allowance from the shared daily plan.
 *
 * Micro repairs already allocated on Today's queue reduce the repair slice.
 * Remaining shared minutes cap the slice; a deadline risk tightens the share
 * from 20% to 10% of available minutes. Each card is estimated at one minute.
 */
export function computeTodayFlashcardBudget(
  queue: TodayQueueData | null | undefined,
): TodayFlashcardBudget {
  if (!queue) {
    return {
      availableMinutes: 0,
      remainingMinutes: 0,
      microRepairMinutes: 0,
      deadlineRisk: false,
      shareRatio: 0.2,
      shareMinutes: 0,
      maxCards: 0,
      blocked: true,
      reason: "No plan available",
    };
  }
  const availableMinutes = Math.max(0, Math.round(queue.budgetMinutes ?? 0));
  const totalMinutes = Math.max(0, Math.round(queue.totalMinutes ?? 0));
  const remainingMinutes = Math.max(
    0,
    Math.round(
      typeof queue.remainingMinutes === "number"
        ? queue.remainingMinutes
        : availableMinutes - totalMinutes,
    ),
  );
  const today = queue.dayBudgets?.find(
    (day) => day.date === learningDateIso(),
  );
  const blockedByConstraints = queue.blockedByConstraints ?? [];
  const blocked =
    availableMinutes <= 0 ||
    blockedByConstraints.length > 0 ||
    today?.hardBlocked === true ||
    (today?.blockedByConstraints?.length ?? 0) > 0;
  const microRepairMinutes = (queue.items ?? [])
    .filter((item) => item.actionKind === "micro_repair")
    .reduce(
      (sum, item) =>
        sum + Math.max(0, Math.round(Number(item.estimatedMinutes) || 0)),
      0,
    );
  const deadlineRisk =
    queue.deadlineRisk === true ||
    (queue.triageProposal?.atRiskMilestoneIds?.length ?? 0) > 0 ||
    (queue.milestoneForecasts ?? []).some(
      (milestone) =>
        milestone.status === "at_risk" ||
        milestone.status === "overdue" ||
        milestone.riskStatus === "at_risk" ||
        milestone.riskStatus === "overdue" ||
        milestone.deadlineStatus === "overdue",
    );
  const shareRatio = deadlineRisk ? 0.1 : 0.2;
  const shareMinutes = Math.floor(availableMinutes * shareRatio);
  const maxCards = blocked
    ? 0
    : Math.max(
        0,
        Math.floor(Math.min(queue.generalMinutesLeft ?? remainingMinutes, remainingMinutes, shareMinutes - microRepairMinutes)),
      );
  return {
    availableMinutes,
    remainingMinutes,
    microRepairMinutes,
    deadlineRisk,
    shareRatio,
    shareMinutes,
    maxCards,
    blocked,
    reason: blocked
      ? "No shared study time available today"
      : maxCards <= 0
        ? "No remaining shared minutes for bounded review"
        : null,
  };
}

interface ActiveReview {
  ids: string[];
  total: number;
  reviewed: number;
  ticket: FlashcardNextReviewResult["ticket"];
  answer: string | null;
  busy: boolean;
  done: boolean;
  error: string | null;
}

export interface TodayFlashcardsProps {
  queue: TodayQueueData | null;
  /** Test/injection seam; the real Today hook uses the host plugin probe. */
  client?: FlashcardPluginClient;
}

function TodayFlashcardsBody({
  queue,
  client,
}: {
  queue: TodayQueueData | null;
  client: FlashcardPluginClient;
}) {
  const budget = useMemo(() => computeTodayFlashcardBudget(queue), [queue]);
  const excludeNodeIds = useMemo(
    () => [
      ...new Set(
        (queue?.items ?? [])
          .filter((item) => item.actionKind === "micro_repair")
          .map((item) => item.nodeId)
          .filter(Boolean),
      ),
    ],
    [queue],
  );
  const excludeKey = excludeNodeIds.join(",");
  const [summary, setSummary] = useState<FlashcardTodayReview | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [review, setReview] = useState<ActiveReview | null>(null);
  const opSeq = useRef(0);
  const requestIds = useRef(new Map<string, string>());
  const call = client.call;
  const enabled = client.enabled;
  const availableMinutes = budget.availableMinutes;
  const remainingMinutes = budget.remainingMinutes;
  const maxCards = budget.maxCards;
  const deadlineRisk = budget.deadlineRisk;

  useEffect(() => {
    if (!enabled || maxCards <= 0) {
      setSummary(null);
      setSummaryError(null);
      return;
    }
    let live = true;
    setSummaryError(null);
    void call<FlashcardTodayReview>("today-review", {
      maxCards,
      excludeNodeIds: excludeKey ? excludeKey.split(",") : [],
    })
      .then((result) => {
        if (!live) return;
        setSummary({
          ...result,
          propositionIds: Array.isArray(result.propositionIds)
            ? result.propositionIds
            : [],
        });
      })
      .catch((cause) => {
        if (!live) return;
        setSummary(null);
        setSummaryError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      live = false;
    };
  }, [
    enabled,
    call,
    maxCards,
    excludeKey,
    refreshNonce,
    availableMinutes,
    remainingMinutes,
    deadlineRisk,
  ]);

  useEffect(() => {
    if (!enabled) {
      opSeq.current += 1;
      setReview(null);
    }
  }, [enabled]);

  if (!enabled || maxCards <= 0 || budget.blocked) return null;
  if (!summary && !summaryError) return null;

  const boundedCount = summary?.propositionIds.length ?? 0;
  const ready = summary?.ready ?? 0;

  const startReview = async () => {
    if (!summary || boundedCount === 0) return;
    const ids = [...summary.propositionIds];
    const token = ++opSeq.current;
    setReview({
      ids,
      total: ids.length,
      reviewed: 0,
      ticket: null,
      answer: null,
      busy: true,
      done: false,
      error: null,
    });
    try {
      const result = await call<FlashcardNextReviewResult>("next-review", {
        propositionIds: ids,
      });
      if (token !== opSeq.current) return;
      setReview((previous) =>
        previous
          ? {
              ...previous,
              ticket: result.ticket,
              busy: false,
              done: !result.ticket,
              error: null,
            }
          : previous,
      );
    } catch (cause) {
      if (token !== opSeq.current) return;
      setReview((previous) =>
        previous
          ? {
              ...previous,
              busy: false,
              error: cause instanceof Error ? cause.message : String(cause),
            }
          : previous,
      );
    }
  };

  const revealAnswer = async () => {
    const current = review;
    if (!current?.ticket || current.busy) return;
    const token = ++opSeq.current;
    setReview((previous) =>
      previous ? { ...previous, busy: true, error: null } : previous,
    );
    try {
      const result = await call<FlashcardRevealResult>("reveal-review", {
        ticketId: current.ticket.id,
      });
      if (token !== opSeq.current) return;
      setReview((previous) =>
        previous
          ? { ...previous, answer: result.answer, busy: false }
          : previous,
      );
    } catch (cause) {
      if (token !== opSeq.current) return;
      setReview((previous) =>
        previous
          ? {
              ...previous,
              busy: false,
              error: cause instanceof Error ? cause.message : String(cause),
            }
          : previous,
      );
    }
  };

  const rate = async (rating: number) => {
    const current = review;
    if (
      !current?.ticket ||
      current.answer === null ||
      current.busy ||
      current.done
    ) {
      return;
    }
    const ticketId = current.ticket.id;
    const key = `${ticketId}:${rating}`;
    let requestId = requestIds.current.get(key);
    if (!requestId) {
      requestId = newRequestId();
      requestIds.current.set(key, requestId);
    }
    const token = ++opSeq.current;
    setReview((previous) =>
      previous ? { ...previous, busy: true, error: null } : previous,
    );
    try {
      await call("rate-review", { ticketId, rating, requestId });
      requestIds.current.delete(key);
      if (token !== opSeq.current) return;
      const nextReviewed = current.reviewed + 1;
      if (nextReviewed >= current.total || nextReviewed >= current.ids.length) {
        setReview((previous) =>
          previous
            ? {
                ...previous,
                reviewed: nextReviewed,
                ticket: null,
                answer: null,
                busy: false,
                done: true,
              }
            : previous,
        );
        setRefreshNonce((value) => value + 1);
        return;
      }
      const result = await call<FlashcardNextReviewResult>("next-review", {
        propositionIds: current.ids,
      });
      if (token !== opSeq.current) return;
      setReview((previous) =>
        previous
          ? {
              ...previous,
              reviewed: nextReviewed,
              ticket: result.ticket,
              answer: null,
              busy: false,
              done: !result.ticket,
            }
          : previous,
      );
      if (!result.ticket) setRefreshNonce((value) => value + 1);
    } catch (cause) {
      if (token !== opSeq.current) return;
      setReview((previous) =>
        previous
          ? {
              ...previous,
              busy: false,
              error: cause instanceof Error ? cause.message : String(cause),
            }
          : previous,
      );
    }
  };

  const closeReview = () => {
    opSeq.current += 1;
    requestIds.current.clear();
    setReview(null);
  };

  return (
    <section
      data-testid="today-flashcards"
      data-max-cards={maxCards}
      data-available-minutes={availableMinutes}
      data-remaining-minutes={remainingMinutes}
      data-micro-repair-minutes={budget.microRepairMinutes}
      data-deadline-risk={deadlineRisk ? "true" : "false"}
      aria-label="Flashcards due review"
      className="py-4 first:pt-0 last:pb-0"
    >
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink-primary">Flashcards</h2>
        <span
          data-testid="today-flashcards-ready"
          className="text-xs tabular-nums text-ink-secondary"
        >
          {ready} ready
        </span>
      </div>
      {summaryError && (
        <p
          role="alert"
          data-testid="today-flashcards-error"
          className="m-0 mb-2 text-xs text-danger-fg"
        >
          {summaryError}
        </p>
      )}
      {!review && summary && (
        <>
          <p className="m-0 mb-2 text-sm leading-relaxed text-ink-secondary">
            {ready === 0
              ? "No cards ready."
              : boundedCount < ready
                ? `${boundedCount} of ${ready} cards fit today’s plan (about ${boundedCount} min).`
                : `About ${boundedCount} min for ${boundedCount} ${boundedCount === 1 ? "card" : "cards"}.`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              data-testid="today-flashcards-start"
              disabled={boundedCount === 0}
              onClick={() => void startReview()}
            >
              Review {boundedCount} {boundedCount === 1 ? "card" : "cards"}
            </Button>
            <Link prefetch={false}
              href="/plugins/flashcards/library"
              data-testid="today-flashcards-open-plugin"
              className="inline-flex h-6 items-center rounded-control px-1.5 text-xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
            >
              Open Flashcards
            </Link>
          </div>
        </>
      )}
      {review && (
        <div
          data-testid="today-flashcards-review"
          className="rounded-card border border-border-subtle bg-surface-elevated p-3"
        >
          <div className="mb-2 flex items-center justify-between gap-2 text-xs text-ink-tertiary">
            <span>
              Bounded review · {review.done ? review.total : review.reviewed + 1}{" "}
              of {review.total}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="today-flashcards-close"
              onClick={closeReview}
            >
              Close
            </Button>
          </div>
          {review.done ? (
            <p
              data-testid="today-flashcards-complete"
              className="m-0 text-sm text-ink-secondary"
            >
              Bounded review complete.
            </p>
          ) : (
            <>
              {review.ticket && (
                <>
                  <div
                    data-testid="today-flashcards-question"
                    className="whitespace-pre-wrap text-sm text-ink-primary"
                  >
                    {review.ticket.question}
                  </div>
                  {review.answer === null ? (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        data-testid="today-flashcards-reveal"
                        disabled={review.busy}
                        onClick={() => void revealAnswer()}
                      >
                        Reveal answer
                      </Button>
                    </div>
                  ) : (
                    <>
                      <p className="mt-2 text-xs font-medium text-ink-secondary">
                        {review.ticket.propositionName}
                      </p>
                      <div
                        data-testid="today-flashcards-answer"
                        className="mt-1 whitespace-pre-wrap text-sm text-ink-primary"
                      >
                        {review.answer}
                      </div>
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {RATINGS.map(({ rating, label }) => (
                          <Button
                            key={rating}
                            type="button"
                            variant="outline"
                            size="xs"
                            data-testid={`today-flashcards-rate-${rating}`}
                            disabled={review.busy}
                            onClick={() => void rate(rating)}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}
              {review.busy && !review.ticket && (
                <p className="m-0 text-sm text-ink-secondary">Loading next card…</p>
              )}
            </>
          )}
          {review.error && (
            <p
              role="alert"
              data-testid="today-flashcards-review-error"
              className="m-0 mt-2 text-xs text-danger-fg"
            >
              {review.error}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function ConnectedTodayFlashcards(props: TodayFlashcardsProps) {
  const client = useFlashcardPlugin();
  return <TodayFlashcardsBody queue={props.queue} client={client} />;
}

/** Today entry: due-card ready count + bounded review using the plugin's own
 * FSRS/store. Disabled plugins, blocked slots and zero remaining shared time
 * never expose a start action. Manual extra review stays in the plugin view. */
export function TodayFlashcards(props: TodayFlashcardsProps) {
  if (props.client) {
    return <TodayFlashcardsBody queue={props.queue} client={props.client} />;
  }
  return <ConnectedTodayFlashcards queue={props.queue} />;
}
