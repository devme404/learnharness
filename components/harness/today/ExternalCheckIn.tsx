"use client";

import { useState } from "react";
import type {
  ExternalChapterAction,
  ExternalSyncPrompt,
  LectureChoice,
  LectureCoverageMode,
} from "./types";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { dueState } from "./format";

const PENDING_PREVIEW_LIMIT = 3;
const CHOICES_PREVIEW_LIMIT = 4;

const MODE_LABEL: Record<LectureCoverageMode, string> = {
  follow: "Study with Dtudy",
  confirm: "Test first",
  skip: "Not covered",
};

function modeTone(mode: LectureCoverageMode): "info" | "success" | "neutral" {
  if (mode === "follow") return "info";
  if (mode === "confirm") return "success";
  return "neutral";
}

function validChoices(choices: LectureChoice[] | undefined): LectureChoice[] {
  if (!Array.isArray(choices)) return [];
  return choices.filter(
    (choice): choice is LectureChoice =>
      Boolean(choice) &&
      typeof choice === "object" &&
      typeof choice.chapterId === "string" &&
      choice.chapterId.length > 0 &&
      (choice.mode === "follow" ||
        choice.mode === "confirm" ||
        choice.mode === "skip"),
  );
}

export function ExternalCheckIn({
  pendingChapters,
  lectureChoices,
  message,
  courseName,
  busyChapterId,
  exceptionNotes,
  deferredChapterIds,
  onNoteChange,
  onAction,
  telemetry = false,
}: {
  pendingChapters: ExternalSyncPrompt["pendingChapters"];
  lectureChoices?: LectureChoice[];
  message?: string;
  courseName: (courseId?: string) => string;
  busyChapterId: string | null;
  exceptionNotes: Record<string, string>;
  deferredChapterIds: ReadonlySet<string>;
  onNoteChange: (chapterId: string, value: string) => void;
  onAction: (chapterId: string, action: ExternalChapterAction) => void;
  telemetry?: boolean;
}) {
  const [openNoteIds, setOpenNoteIds] = useState<Set<string>>(
    () => new Set(),
  );
  const pending = Array.isArray(pendingChapters) ? pendingChapters : [];
  const choices = validChoices(lectureChoices);
  if (pending.length === 0 && choices.length === 0) return null;

  const visiblePending = pending.slice(0, PENDING_PREVIEW_LIMIT);
  const hiddenPending = pending.slice(PENDING_PREVIEW_LIMIT);
  const visibleChoices = choices.slice(0, CHOICES_PREVIEW_LIMIT);
  const hiddenChoices = choices.slice(CHOICES_PREVIEW_LIMIT);

  const renderPendingRow = (chapter: ExternalSyncPrompt["pendingChapters"][number]) => {
    const due = dueState(chapter.targetDate ?? "");
    const deferred = deferredChapterIds.has(chapter.chapterId);
    const noteOpen =
      openNoteIds.has(chapter.chapterId) ||
      Boolean(exceptionNotes[chapter.chapterId]?.trim());
    return (
      <li
        key={chapter.chapterId}
        data-testid={`external-chapter-${chapter.chapterId}`}
        data-deferred={deferred ? "true" : undefined}
        className="flex min-w-0 flex-col gap-2 py-3"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <div className="min-w-0">
            <p className="break-words text-base text-ink-primary">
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
        {noteOpen && (
          <input
            type="text"
            aria-label={`Exception note for ${chapter.title}`}
            data-testid={`external-note-${chapter.chapterId}`}
            value={exceptionNotes[chapter.chapterId] ?? ""}
            onChange={(event) =>
              onNoteChange(chapter.chapterId, event.target.value)
            }
            placeholder="Optional note (e.g. skipped proof)…"
            className="h-7 w-full min-w-0 rounded-control border border-border-subtle bg-surface-canvas px-2 text-sm text-ink-primary outline-none focus:border-accent-border"
          />
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            className="h-auto min-h-6 max-w-full whitespace-normal py-1 text-left"
            data-testid={`external-follow-${chapter.chapterId}`}
            title="Class taught it; still teach and practice normally"
            disabled={busyChapterId !== null}
            onClick={() => onAction(chapter.chapterId, "follow")}
          >
            Covered · study with Dtudy
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-auto min-h-6 max-w-full whitespace-normal py-1 text-left"
            data-testid={`external-confirm-${chapter.chapterId}`}
            title="Class taught it; test what I already know first"
            disabled={busyChapterId !== null}
            onClick={() => onAction(chapter.chapterId, "confirm")}
          >
            Covered · test first
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            className="h-auto min-h-6 max-w-full whitespace-normal py-1 text-left"
            data-testid={`external-defer-${chapter.chapterId}`}
            title="Keep this prompt pending for later"
            disabled={busyChapterId !== null}
            onClick={() => onAction(chapter.chapterId, "defer")}
          >
            Keep for later
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-auto min-h-6 max-w-full whitespace-normal py-1 text-left"
            data-testid={`external-skip-${chapter.chapterId}`}
            title="Not covered; hide this prompt for today only"
            disabled={busyChapterId !== null}
            onClick={() => onAction(chapter.chapterId, "skip")}
          >
            Not covered
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-auto min-h-6 max-w-full whitespace-normal py-1 text-left"
            data-testid={`external-note-toggle-${chapter.chapterId}`}
            aria-expanded={noteOpen}
            onClick={() =>
              setOpenNoteIds((prev) => {
                const next = new Set(prev);
                if (next.has(chapter.chapterId)) {
                  next.delete(chapter.chapterId);
                } else {
                  next.add(chapter.chapterId);
                }
                return next;
              })
            }
          >
            {openNoteIds.has(chapter.chapterId) ? "Hide note" : "Add note"}
          </Button>
        </div>
        {deferred && (
          <p role="status" className="text-xs text-ink-secondary">
            Kept for later — still pending. Nothing was recorded.
          </p>
        )}
      </li>
    );
  };

  const renderChoiceRow = (choice: LectureChoice) => (
    <li
      key={choice.chapterId}
      data-testid={`external-choice-${choice.chapterId}`}
      data-mode={choice.mode}
      className="flex min-w-0 flex-col gap-2 py-3"
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <p className="break-words text-base text-ink-primary">
            {choice.title}{" "}
            <span className="text-sm text-ink-secondary">
              · {courseName(choice.courseId)}
            </span>
          </p>
        </div>
        <StatusDot
          tone={modeTone(choice.mode)}
          label={`Current: ${MODE_LABEL[choice.mode]}`}
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ["follow", "Covered · study with Dtudy"],
            ["confirm", "Covered · test first"],
            ["skip", "Not covered"],
          ] as const
        ).map(([mode, label]) => (
          <Button
            key={mode}
            type="button"
            variant={choice.mode === mode ? "secondary" : "outline"}
            size="xs"
            className="h-auto min-h-6 max-w-full whitespace-normal py-1 text-left"
            aria-pressed={choice.mode === mode}
            data-testid={`external-choice-${mode}-${choice.chapterId}`}
            disabled={busyChapterId !== null}
            onClick={() => onAction(choice.chapterId, mode)}
          >
            {label}
          </Button>
        ))}
      </div>
    </li>
  );

  return (
    <section
      data-testid="external-sync-prompt"
      aria-labelledby="external-coverage-heading"
      className="min-w-0 border-t border-border-subtle pt-5"
    >
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="external-coverage-heading"
          className="text-base font-semibold text-ink-primary"
        >
          Lecture coverage
        </h2>
        {pending.length > 0 ? (
          <StatusDot tone="info" label={`${pending.length} pending`} />
        ) : (
          <StatusDot tone="info" label={`${choices.length} saved choices`} />
        )}
      </div>
      <p
        data-testid="external-coverage-guide"
        className="text-sm leading-relaxed text-ink-secondary"
      >
        {telemetry
          ? "Coverage choices never mark the chapter done or demonstrate mastery. Study with Dtudy still teaches and practices it normally. Test first checks what you already know. Not covered hides this prompt for today only and keeps the lesson. Keep for later leaves it pending."
          : "Confirm what class has covered to shape today's plan."}
      </p>
      {pending.length > 0 && message && (
        <p className="mt-1 text-xs text-ink-tertiary">{message}</p>
      )}
      {visiblePending.length > 0 && (
        <ul className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
          {visiblePending.map(renderPendingRow)}
        </ul>
      )}
      {hiddenPending.length > 0 && (
        <details data-testid="external-pending-more" className="mt-1">
          <summary className="w-fit cursor-pointer text-xs text-ink-secondary hover:text-ink-primary">
            Show {hiddenPending.length} more pending chapter
            {hiddenPending.length === 1 ? "" : "s"}
          </summary>
          <ul className="mt-1 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
            {hiddenPending.map(renderPendingRow)}
          </ul>
        </details>
      )}
      {choices.length > 0 && (
        <div
          className={
            pending.length > 0
              ? "mt-4 border-t border-border-subtle pt-3"
              : "mt-3"
          }
        >
          <details
            data-testid="external-choices-panel"
            className="min-w-0"
          >
            <summary className="w-fit cursor-pointer text-sm font-medium text-ink-primary">
              Lecture choices ({choices.length})
            </summary>
            <p className="mt-1 text-xs leading-4 text-ink-tertiary">
              Change an earlier coverage choice with the same three options.
            </p>
            <ul
              data-testid="external-choices-list"
              className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle"
            >
              {visibleChoices.map(renderChoiceRow)}
            </ul>
            {hiddenChoices.length > 0 && (
              <details data-testid="external-choices-more" className="mt-1">
                <summary className="w-fit cursor-pointer text-xs text-ink-secondary hover:text-ink-primary">
                  Show {hiddenChoices.length} more choice
                  {hiddenChoices.length === 1 ? "" : "s"}
                </summary>
                <ul className="mt-1 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
                  {hiddenChoices.map(renderChoiceRow)}
                </ul>
              </details>
            )}
          </details>
        </div>
      )}
    </section>
  );
}
