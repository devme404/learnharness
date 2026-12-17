"use client";

import type { MilestoneForecast } from "@/src/core";
import { StatusDot } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/primitives";
import { TodayLink } from "./BriefLink";
import { dueState } from "./format";

function forecastStatusLabel(status: MilestoneForecast["status"]): string {
  switch (status) {
    case "feasible":
      return "On track";
    case "at_risk":
      return "At risk";
    case "overdue":
      return "Overdue";
    case "beyond_horizon":
      return "Beyond horizon";
    default:
      return "Not yet forecast";
  }
}

function forecastStatusTone(
  status: MilestoneForecast["status"],
): "neutral" | "success" | "warning" | "danger" | "info" {
  if (status === "feasible") return "success";
  if (status === "at_risk") return "warning";
  if (status === "overdue") return "danger";
  return "neutral";
}

export function MilestoneRail({
  milestones,
  courseName,
  telemetry,
  forecastIncomplete,
  onOpenNegotiate,
}: {
  milestones: MilestoneForecast[];
  courseName: (courseId?: string) => string;
  telemetry: boolean;
  forecastIncomplete: boolean;
  onOpenNegotiate?: () => void;
}) {
  if (milestones.length === 0 && !forecastIncomplete) return null;

  return (
    <section data-testid="today-milestone-rail" className="py-4 first:pt-0 last:pb-0">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink-primary">Milestones</h2>
        <TodayLink
          href="/courses"
          className="text-xs text-ink-secondary hover:text-ink-primary"
        >
          Courses
        </TodayLink>
      </div>
      {milestones.length === 0 ? (
        <p className="text-sm text-ink-secondary">
          No milestones yet.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border-subtle">
          {milestones.map((milestone) => {
            const due = dueState(milestone.dueDate);
            const pct =
              milestone.projectedReadiness === null
                ? null
                : Math.max(
                    0,
                    Math.min(100, Math.round(milestone.projectedReadiness * 100)),
                  );
            const targetPct = Math.round(milestone.targetRetention * 100);
            const showStatusDot = !(milestone.status === "unknown" && pct !== null);
            return (
              <li key={milestone.milestoneId} className="py-2.5 first:pt-0 last:pb-0">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-base font-medium text-ink-primary">
                      {milestone.title}
                    </p>
                    <p className="truncate text-xs text-ink-secondary">
                      {courseName(milestone.courseId)}
                      {" · "}
                      <span className="tabular-nums">{due.label}</span>
                    </p>
                  </div>
                  {due.overdue ? (
                    <span className="shrink-0 whitespace-nowrap rounded-control border border-danger-border bg-danger-subtle px-1.5 py-0.5 text-xs font-medium tabular-nums text-danger-fg">
                      {due.label}
                    </span>
                  ) : showStatusDot ? (
                    <span className="shrink-0 whitespace-nowrap">
                      <StatusDot
                        tone={forecastStatusTone(milestone.status)}
                        label={forecastStatusLabel(milestone.status)}
                      />
                    </span>
                  ) : null}
                </div>
                {pct !== null ? (
                  <div className="mt-2 flex items-center gap-2">
                    <ProgressBar
                      label={`${milestone.title} readiness`}
                      value={pct}
                      tone={
                        pct >= targetPct
                          ? "success"
                          : due.overdue
                            ? "danger"
                            : milestone.status === "at_risk"
                              ? "warning"
                              : "accent"
                      }
                      className="h-1"
                    />
                    <span
                      title="Projected readiness / Target"
                      className="w-20 shrink-0 text-right text-xs tabular-nums text-ink-secondary"
                    >
                      {pct}% / {targetPct}%
                    </span>
                  </div>
                ) : (
                  <p className="mt-1 text-xs tabular-nums text-ink-tertiary">
                    Target retention {targetPct}%
                  </p>
                )}
                {telemetry && (
                  <p className="mt-1 text-xs tabular-nums text-ink-tertiary">
                    {milestone.coveredNodeCount}/{milestone.totalActiveNodeCount} nodes
                    {" · "}deferred {milestone.deferredNodeCount}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {forecastIncomplete && (
        <button
          type="button"
          data-testid="milestone-forecast-incomplete"
          onClick={onOpenNegotiate}
          className="mt-3 text-xs font-medium text-accent-ink hover:underline"
        >
          Forecast incomplete — negotiate schedule
        </button>
      )}
    </section>
  );
}
