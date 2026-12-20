"use client";

import type { ExternalSyncPrompt } from "./types";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { dueState } from "./format";

export function ExternalCheckIn({
  pendingChapters,
  message,
  courseName,
  busyChapterId,
  exceptionNotes,
  deferredChapterIds,
  onNoteChange,
  onAction,
}: {
  pendingChapters: ExternalSyncPrompt["pendingChapters"];
  message?: string;
  courseName: (courseId?: string) => string;
  busyChapterId: string | null;
  exceptionNotes: Record<string, string>;
  deferredChapterIds: ReadonlySet<string>;
  onNoteChange: (chapterId: string, value: string) => void;
  onAction: (
    chapterId: string,
    action: "confirm" | "skip" | "defer",
  ) => void;
}) {
  if (pendingChapters.length === 0) return null;

  return (
    <section
      data-testid="external-sync-prompt"
      className="min-w-0 border-t border-border-subtle pt-5"
    >
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-ink-primary">
          Lecture coverage
        </h2>
        <StatusDot tone="info" label={`${pendingChapters.length} pending`} />
      </div>
      <p className="text-sm leading-relaxed text-ink-secondary">
        Confirming a lecture records coverage; it does not mark the chapter done
        or demonstrate mastery. Not covered only hides this prompt for today
        and keeps the lesson.
      </p>
      {message && (
        <p className="mt-1 text-xs text-ink-tertiary">{message}</p>
      )}
      <ul className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
        {pendingChapters.map((chapter) => {
          const due = dueState(chapter.targetDate ?? "");
          const deferred = deferredChapterIds.has(chapter.chapterId);
          return (
            <li
              key={chapter.chapterId}
              data-testid={`external-chapter-${chapter.chapterId}`}
              data-deferred={deferred ? "true" : undefined}
              className="flex min-w-0 flex-col gap-2 py-3"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <div className="min-w-0">
                  <p className="text-base text-ink-primary">
                    {chapter.title}{" "}
                    <span className="text-sm text-ink-secondary">
                      · {courseName(chapter.courseId)}
                    </span>
                  </p>
                  <p className="text-xs text-ink-secondary">
                    {chapter.targetDate ? (
                      <>
                        Target{" "}
                        <span className="tabular-nums">
                          {chapter.targetDate.slice(0, 10)}
                        </span>{" "}
                        · {due.label} ·{" "}
                      </>
                    ) : (
                      "No target date · "
                    )}
                    {chapter.nodeCount} concept
                    {chapter.nodeCount === 1 ? "" : "s"}
                  </p>
                </div>
              </div>
              <input
                type="text"
                aria-label={`Exception note for ${chapter.title}`}
                data-testid={`external-note-${chapter.chapterId}`}
                value={exceptionNotes[chapter.chapterId] ?? ""}
                onChange={(event) =>
                  onNoteChange(chapter.chapterId, event.target.value)
                }
                placeholder="Optional note (e.g. skipped proof)…"
                className="h-7 w-full rounded-control border border-border-subtle bg-surface-canvas px-2 text-sm text-ink-primary outline-none focus:border-accent-border"
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  data-testid={`external-confirm-${chapter.chapterId}`}
                  disabled={busyChapterId !== null}
                  onClick={() => onAction(chapter.chapterId, "confirm")}
                >
                  Confirm covered
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid={`external-defer-${chapter.chapterId}`}
                  disabled={busyChapterId !== null}
                  onClick={() => onAction(chapter.chapterId, "defer")}
                >
                  Keep for later
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid={`external-skip-${chapter.chapterId}`}
                  disabled={busyChapterId !== null}
                  onClick={() => onAction(chapter.chapterId, "skip")}
                >
                  Not covered
                </Button>
              </div>
              {deferred && (
                <p role="status" className="text-xs text-ink-secondary">
                  Kept for later — still pending. Nothing was recorded.
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
