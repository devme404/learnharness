"use client";

import { Button } from "@/components/ui/button";
import type { TodayDiagnosticPrompt } from "@/components/harness/today/types";

export interface TodayDiagnosticPromptsProps {
  prompts: TodayDiagnosticPrompt[];
  onOpenDiagnosticPrompt?: (prompt: TodayDiagnosticPrompt) => void;
}

export function TodayDiagnosticPrompts({
  prompts,
  onOpenDiagnosticPrompt,
}: TodayDiagnosticPromptsProps) {
  if (prompts.length === 0) return null;

  return (
    <section
      data-testid="today-diagnostic-prompts"
      aria-labelledby="today-diagnostic-prompts-heading"
      className="min-w-0 border-t border-border-subtle pt-5"
    >
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="today-diagnostic-prompts-heading"
          className="text-base font-semibold text-ink-primary"
        >
          Diagnostics
        </h2>
      </div>
      <ul className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
        {prompts.map((prompt) => (
          <li
            key={`${prompt.kind}:${prompt.courseId}`}
            data-testid={`today-diagnostic-prompt-${prompt.kind}-${prompt.courseId}`}
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5"
          >
            <div className="min-w-0 flex-1 basis-48">
              <p className="break-words text-sm font-medium leading-snug text-ink-primary">
                {prompt.label}
              </p>
              <p className="break-words text-xs leading-4 text-ink-secondary">
                {prompt.courseTitle} · {prompt.detail}
              </p>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid={`today-diagnostic-prompt-action-${prompt.kind}-${prompt.courseId}`}
              onClick={() => onOpenDiagnosticPrompt?.(prompt)}
            >
              {prompt.kind === "delayed_retest" ? "Start retest" : "Open batch"}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
