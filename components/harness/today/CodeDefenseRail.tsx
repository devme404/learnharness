"use client";

import { ArrowRightIcon, Code2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import type { CodeDefenseSummary } from "./types";
import { TodayLink } from "./BriefLink";

export function CodeDefenseRail({
  codeDefense,
  onStartCodeDefense,
}: {
  codeDefense: CodeDefenseSummary;
  onStartCodeDefense?: (summary: CodeDefenseSummary) => void;
}) {
  return (
    <section data-testid="code-defense-entry" className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink-primary">
          Daily code defense
        </h2>
        <StatusDot
          tone="info"
          label={`${codeDefense.pendingHotspots} hotspot${codeDefense.pendingHotspots === 1 ? "" : "s"}`}
        />
      </div>
      <p className="mt-1 text-sm leading-relaxed text-ink-secondary">
        {codeDefense.message ??
          `${codeDefense.recentSnapshots} recent snapshot(s) across ${codeDefense.projects.length} project(s) ready for oral defense.`}
      </p>
      {codeDefense.projects.length > 0 && (
        <p className="mt-1 truncate text-xs text-ink-secondary">
          {codeDefense.projects.map((project) => project.name).join(" · ")}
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
          <Code2Icon className="size-3.5" strokeWidth={1.6} />
          Launch defense
        </Button>
        <TodayLink
          href="/code"
          className="inline-flex items-center gap-1 text-sm text-ink-secondary hover:text-ink-primary"
        >
          Code lab
          <ArrowRightIcon className="size-3" strokeWidth={1.6} />
        </TodayLink>
      </div>
    </section>
  );
}
