"use client";

import { BookOpenIcon, NetworkIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GlyphMark } from "@/components/ui/glyph-mark";
import { TodayLink } from "./BriefLink";

function StepMark({ done, index }: { done: boolean; index: number }) {
  return (
    <span
      aria-hidden="true"
      className={
        done
          ? "flex size-5 shrink-0 items-center justify-center rounded-full border border-success-border bg-success-subtle text-success-fg"
          : "flex size-5 shrink-0 items-center justify-center rounded-full border border-border-default text-xs tabular-nums text-ink-tertiary"
      }
    >
      {done ? <GlyphMark kind="check" className="size-2.5" /> : index}
    </span>
  );
}

export function FirstRunChecklist({
  step1Done,
  step2Done,
  onOpenSetup,
}: {
  step1Done: boolean;
  step2Done: boolean;
  onOpenSetup?: () => void;
}) {
  return (
    <section
      data-testid="today-queue-empty"
      className="min-w-0 border-b border-border-subtle pb-6"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-2xl font-semibold tracking-tight text-ink-primary">
            Set up your desk
          </h2>
          <p className="mt-1 text-sm text-ink-secondary">
            Three short steps to your first session.
          </p>
        </div>
        {!step1Done && onOpenSetup && (
          <Button
            type="button"
            size="default"
            data-testid="setup-cta"
            onClick={onOpenSetup}
          >
            Add provider key
          </Button>
        )}
      </div>
      <ol className="mt-5 divide-y divide-border-subtle border-y border-border-subtle">
        <li className="flex min-h-11 items-center gap-3 py-3">
          <StepMark done={step1Done} index={1} />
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
          {step1Done && (
            <span className="text-xs font-medium text-success-fg">Done</span>
          )}
        </li>
        <li className="flex min-h-11 items-center gap-3 py-3">
          <StepMark done={step2Done} index={2} />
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
            <span className="text-xs font-medium text-success-fg">Done</span>
          ) : (
            <Button asChild size="sm" variant="outline">
              <TodayLink href="/courses">
                <BookOpenIcon className="size-3.5" strokeWidth={1.6} />
                Courses
              </TodayLink>
            </Button>
          )}
        </li>
        <li className="flex min-h-11 items-center gap-3 py-3">
          <StepMark done={false} index={3} />
          <div className="min-w-0 flex-1">
            <p className="text-base font-medium text-ink-primary">
              Start your first session
            </p>
            <p className="text-sm text-ink-secondary">
              Pick the next concept from the graph or ask a question.
            </p>
          </div>
          <Button asChild size="sm" variant="outline">
            <TodayLink href="/graph">
              <NetworkIcon className="size-3.5" strokeWidth={1.6} />
              Graph
            </TodayLink>
          </Button>
        </li>
      </ol>
    </section>
  );
}
