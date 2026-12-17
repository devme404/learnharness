"use client";

import { AlertTriangleIcon } from "lucide-react";
import type { TriageProposal } from "@/src/core";
import { Button } from "@/components/ui/button";

export function TriageBanner({
  triage,
  telemetry,
  busy,
  courseName,
  onConfirm,
  onNegotiate,
  onDismiss,
}: {
  triage: TriageProposal;
  telemetry: boolean;
  busy: boolean;
  courseName: (courseId?: string) => string;
  onConfirm: () => void;
  onNegotiate?: () => void;
  onDismiss: () => void;
}) {
  return (
    <section
      data-testid="triage-proposal-banner"
      className="min-w-0 border-l-2 border-warning-fg bg-warning-subtle px-4 py-3"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangleIcon
          className="mt-0.5 size-4 shrink-0 text-warning-fg"
          strokeWidth={1.6}
        />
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
              <span className="rounded-control border border-warning-border px-1.5 py-0.5 text-xs font-medium tabular-nums text-warning-fg">
                −{triage.deficitMinutes} min
              </span>
            ) : triage.atRiskMilestoneIds.length > 0 ? (
              <span className="rounded-control border border-warning-border px-1.5 py-0.5 text-xs font-medium text-warning-fg">
                {triage.atRiskMilestoneIds.length} at risk
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-ink-secondary">{triage.reason}</p>
          <p className="mt-2 text-sm leading-relaxed text-ink-primary">
            Defer {triage.recommendedDeferrals.length} lower-priority topic
            {triage.recommendedDeferrals.length === 1 ? "" : "s"} (~
            {triage.estimatedMinutesSaved} min saved) to protect{" "}
            {triage.preservedHubNodeIds.length} core topic
            {triage.preservedHubNodeIds.length === 1 ? "" : "s"}.
            {triage.projectedReadinessAfterTriage !== null && (
              <>
                {" "}
                Projected readiness after applying:{" "}
                <span className="font-medium tabular-nums">
                  {Math.round(triage.projectedReadinessAfterTriage * 100)}%
                </span>
                .
              </>
            )}
          </p>
        </div>
      </div>
      {triage.recommendedDeferrals.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1">
          {triage.recommendedDeferrals.slice(0, 4).map((candidate) => (
            <li
              key={candidate.nodeId}
              className="flex items-center justify-between gap-2 text-sm"
            >
              <span className="truncate text-ink-primary">{candidate.title}</span>
              <span className="shrink-0 text-xs tabular-nums text-ink-secondary">
                {courseName(candidate.courseId)} · ~{candidate.estimatedMinutes}
                m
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
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "Applying…" : "Apply stop-loss"}
        </Button>
        {onNegotiate && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="triage-negotiate"
            onClick={onNegotiate}
          >
            Negotiate
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="triage-dismiss"
          onClick={onDismiss}
        >
          Dismiss
        </Button>
      </div>
    </section>
  );
}
