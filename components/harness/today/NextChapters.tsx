"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { useNotifyHub } from "@/components/server-events";
import { TodayLink } from "./BriefLink";
import { chapterHref } from "./format";
import type { NextChapter } from "./types";

interface PreparationCandidate {
  courseId: string;
  chapterId: string;
  order: number;
  title: string;
  status: "ready" | "pending" | "preparing" | "backoff" | "insufficient_material";
  reason?: string;
  attempts?: number;
  nextRetryAt?: number;
}

interface PreparationFailure {
  chapterId: string;
  courseId: string;
  title: string;
  attempts: number;
  code: string;
  message: string;
  nextRetryAt: number;
}

interface PreparationStatus {
  enabled: boolean;
  running: boolean;
  lookahead: number;
  activeChapterId?: string | null;
  costNotice?: string;
  chapters: PreparationCandidate[];
  failures: PreparationFailure[];
}

const DEFAULT_COST_NOTICE =
  "Automatic preparation calls your configured Strong model at most once per uncovered chapter, up to 2 chapters ahead per active course. It uses only the chapter title and existing outline key points and never marks a chapter done or demonstrates mastery.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePreparationStatus(raw: unknown): PreparationStatus | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.enabled !== "boolean" || !Array.isArray(raw.chapters)) {
    return null;
  }
  const chapters: PreparationCandidate[] = [];
  for (const item of raw.chapters) {
    if (!isRecord(item)) continue;
    if (
      typeof item.courseId !== "string" ||
      typeof item.chapterId !== "string" ||
      typeof item.title !== "string" ||
      typeof item.status !== "string"
    ) {
      continue;
    }
    const status = item.status;
    if (
      status !== "ready" &&
      status !== "pending" &&
      status !== "preparing" &&
      status !== "backoff" &&
      status !== "insufficient_material"
    ) {
      continue;
    }
    chapters.push({
      courseId: item.courseId,
      chapterId: item.chapterId,
      order: typeof item.order === "number" ? item.order : 0,
      title: item.title,
      status,
      ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
      ...(typeof item.attempts === "number" ? { attempts: item.attempts } : {}),
      ...(typeof item.nextRetryAt === "number"
        ? { nextRetryAt: item.nextRetryAt }
        : {}),
    });
  }
  const failures: PreparationFailure[] = [];
  if (Array.isArray(raw.failures)) {
    for (const item of raw.failures) {
      if (!isRecord(item)) continue;
      if (
        typeof item.chapterId !== "string" ||
        typeof item.courseId !== "string" ||
        typeof item.title !== "string"
      ) {
        continue;
      }
      failures.push({
        chapterId: item.chapterId,
        courseId: item.courseId,
        title: item.title,
        attempts: typeof item.attempts === "number" ? item.attempts : 1,
        code: typeof item.code === "string" ? item.code : "preparation_failed",
        message:
          typeof item.message === "string"
            ? item.message
            : "Chapter preparation failed.",
        nextRetryAt:
          typeof item.nextRetryAt === "number" ? item.nextRetryAt : 0,
      });
    }
  }
  return {
    enabled: raw.enabled,
    running: raw.running === true,
    lookahead: typeof raw.lookahead === "number" ? raw.lookahead : 2,
    ...(typeof raw.activeChapterId === "string" || raw.activeChapterId === null
      ? { activeChapterId: raw.activeChapterId }
      : {}),
    ...(typeof raw.costNotice === "string"
      ? { costNotice: raw.costNotice }
      : {}),
    chapters,
    failures,
  };
}

function statusLabel(candidate: PreparationCandidate | undefined): string | null {
  if (!candidate) return null;
  switch (candidate.status) {
    case "ready":
      return "Concepts ready";
    case "pending":
      return candidate.reason ? "Ready to retry" : "Queued";
    case "preparing":
      return "Preparing…";
    case "backoff":
      return "Retry later";
    case "insufficient_material":
      return candidate.reason ?? "Add outline key points to prepare";
    default:
      return null;
  }
}

export function NextChapters({
  chapters,
  courseName,
  telemetry = false,
}: {
  chapters: NextChapter[];
  courseName: (courseId?: string) => string;
  telemetry?: boolean;
}) {
  const notifyHub = useNotifyHub();
  const [status, setStatus] = useState<PreparationStatus | null>(null);
  const [manualEnabled, setManualEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const rerunRef = useRef(false);
  const requestSeqRef = useRef(0);
  const manualEnabledRef = useRef<boolean | null>(null);
  const toggleSeqRef = useRef(0);
  const latestReadRef = useRef<() => Promise<void>>(async () => {});

  const applyStatus = useCallback((nextStatus: PreparationStatus) => {
    if (!mountedRef.current) return;
    const manual = manualEnabledRef.current;
    setStatus(
      manual === null ? nextStatus : { ...nextStatus, enabled: manual },
    );
  }, []);

  const performToggle = useCallback(
    async (
      nextEnabled: boolean,
      seq: number,
      previousEnabled: boolean,
    ): Promise<void> => {
      // A manual toggle supersedes any older in-flight read/retry status.
      requestSeqRef.current += 1;
      if (mountedRef.current) setError(null);
      try {
        const res = await fetch("/api/chapter-preparation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_enabled",
            enabled: nextEnabled,
          }),
        });
        const payload: unknown = await res.json().catch(() => ({}));
        if (!res.ok) {
          const message =
            isRecord(payload) && typeof payload.error === "string"
              ? payload.error
              : `Chapter preparation failed (${res.status})`;
          throw new Error(message);
        }
        if (seq !== toggleSeqRef.current) return;
        const nextStatus = isRecord(payload)
          ? (parsePreparationStatus(payload.status) ??
            parsePreparationStatus(payload))
          : null;
        if (nextStatus) applyStatus(nextStatus);
      } catch (err) {
        if (seq !== toggleSeqRef.current) return;
        if (mountedRef.current) {
          manualEnabledRef.current = previousEnabled;
          setManualEnabled(previousEnabled);
          setError(
            err instanceof Error
              ? err.message
              : "Could not prepare chapters",
          );
        }
      }
    },
    [applyStatus],
  );

  const runPrepRequest = useCallback(
    (request: () => Promise<Response>, coalesce: boolean): Promise<void> => {
      if (inFlightRef.current) {
        if (coalesce) rerunRef.current = true;
        return inFlightRef.current;
      }
      const seq = ++requestSeqRef.current;
      if (mountedRef.current) {
        setBusy(true);
        setError(null);
      }
      let run!: Promise<void>;
      run = (async () => {
        try {
          const res = await request();
          const payload: unknown = await res.json().catch(() => ({}));
          if (seq !== requestSeqRef.current) return;
          if (!res.ok) {
            const message =
              isRecord(payload) && typeof payload.error === "string"
                ? payload.error
                : `Chapter preparation failed (${res.status})`;
            throw new Error(message);
          }
          const nextStatus = isRecord(payload)
            ? (parsePreparationStatus(payload.status) ??
              parsePreparationStatus(payload))
            : null;
          if (nextStatus) applyStatus(nextStatus);
        } catch (err) {
          if (seq !== requestSeqRef.current) return;
          if (mountedRef.current) {
            setError(
              err instanceof Error
                ? err.message
                : "Could not prepare chapters",
            );
          }
        } finally {
          if (inFlightRef.current === run) inFlightRef.current = null;
          if (mountedRef.current) setBusy(false);
          if (rerunRef.current && mountedRef.current) {
            rerunRef.current = false;
            void latestReadRef.current();
          }
        }
      })();
      inFlightRef.current = run;
      return run;
    },
    [applyStatus],
  );

  // Automatic refreshes are read-only status reads; preparation itself is
  // triggered server-side by the event watcher.
  const performRead = useCallback(
    (coalesce = true): Promise<void> =>
      runPrepRequest(
        () =>
          fetch("/api/chapter-preparation", {
            method: "GET",
            cache: "no-store",
          }),
        coalesce,
      ),
    [runPrepRequest],
  );
  latestReadRef.current = performRead;

  const performRetry = useCallback(
    (chapterId?: string): Promise<void> =>
      runPrepRequest(
        () =>
          fetch("/api/chapter-preparation", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "retry",
              ...(chapterId ? { chapterId } : {}),
            }),
          }),
        false,
      ),
    [runPrepRequest],
  );

  const scheduledRunRef = useRef(false);
  const scheduleRun = useCallback(() => {
    if (scheduledRunRef.current) return;
    scheduledRunRef.current = true;
    queueMicrotask(() => {
      scheduledRunRef.current = false;
      if (!mountedRef.current) return;
      void latestReadRef.current();
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    scheduleRun();
    return () => {
      mountedRef.current = false;
      scheduledRunRef.current = false;
      rerunRef.current = false;
      requestSeqRef.current += 1;
    };
  }, [scheduleRun]);

  useEffect(() => {
    if (!notifyHub) return;
    const triggerRun = () => scheduleRun();
    const offs = [
      notifyHub.subscribe("curriculum-changed", triggerRun),
      notifyHub.subscribe("epistemic-changed", triggerRun),
      notifyHub.subscribe("queue-changed", triggerRun),
      notifyHub.onResync(triggerRun),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [notifyHub, scheduleRun]);

  const chapterSignature = chapters
    .map((chapter) => `${chapter.courseId}:${chapter.chapterId}`)
    .join("|");
  const initialSignatureRef = useRef(chapterSignature);
  useEffect(() => {
    if (initialSignatureRef.current === chapterSignature) return;
    initialSignatureRef.current = chapterSignature;
    scheduleRun();
  }, [chapterSignature, scheduleRun]);

  const statusByChapter = useMemo(() => {
    const map = new Map<string, PreparationCandidate>();
    for (const candidate of status?.chapters ?? []) {
      map.set(candidate.chapterId, candidate);
    }
    return map;
  }, [status]);

  const failures = status?.failures ?? [];
  const chapterIds = new Set(chapters.map((chapter) => chapter.chapterId));
  const extraFailures = failures.filter(
    (failure) => !chapterIds.has(failure.chapterId),
  );
  const hasFailureState = failures.length > 0 || Boolean(error);
  useEffect(() => {
    if (hasFailureState) setExpanded(true);
  }, [hasFailureState]);

  const handleRetry = (chapterId?: string) => {
    if (busy || inFlightRef.current) return;
    void performRetry(chapterId);
  };

  const handleToggle = () => {
    const currentEnabled =
      manualEnabledRef.current ?? status?.enabled ?? true;
    const nextEnabled = !currentEnabled;
    manualEnabledRef.current = nextEnabled;
    setManualEnabled(nextEnabled);
    const seq = ++toggleSeqRef.current;
    void performToggle(nextEnabled, seq, currentEnabled);
  };

  const hasVisibleStatus =
    status !== null &&
    (status.enabled === false ||
      status.running ||
      status.failures.length > 0 ||
      status.chapters.length > 0);

  if (chapters.length === 0 && !hasVisibleStatus) return null;

  const enabled = manualEnabled ?? status?.enabled ?? true;
  const compact = chapters.length === 0 && failures.length === 0;
  const preparing = busy || status?.running === true;
  const statusTone = preparing
    ? "info"
    : failures.length > 0
      ? "warning"
      : "neutral";
  const statusText = preparing
    ? "Preparing concepts…"
    : failures.length > 0
      ? "Preparation needs attention"
      : enabled
        ? "Automatic prep on"
        : "Automatic prep off";
  const costNotice = status?.costNotice ?? DEFAULT_COST_NOTICE;
  const heading =
    chapters.length > 0
      ? `Next chapters (${chapters.length})`
      : "Next chapters";
  const toggleLabel = expanded
    ? chapters.length > 0
      ? "Hide chapters"
      : "Hide"
    : chapters.length > 0
      ? "Show chapters"
      : "Details";

  return (
    <section
      data-testid="today-next-chapters"
      className="min-w-0 border-t border-border-subtle pt-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-ink-primary">
            {heading}
          </h2>
          <StatusDot tone={statusTone} label={statusText} />
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="today-next-chapters-toggle"
          aria-expanded={expanded}
          aria-controls="today-next-chapters-panel"
          onClick={() => setExpanded((open) => !open)}
        >
          {toggleLabel}
        </Button>
      </div>
      {expanded && (
        <div
          id="today-next-chapters-panel"
          className="mt-2 min-w-0"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="chapter-preparation-toggle"
              aria-pressed={enabled}
              onClick={handleToggle}
            >
              {enabled ? "Automatic prep: On" : "Automatic prep: Off"}
            </Button>
          </div>
          {error && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-l-2 border-danger-fg bg-danger-subtle px-3 py-2 text-xs text-danger-fg">
              <p role="alert" data-testid="chapter-preparation-error" className="m-0">
                {error}
              </p>
              {failures.length === 0 && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="chapter-preparation-retry"
                  disabled={busy}
                  onClick={() => handleRetry()}
                >
                  Retry preparation
                </Button>
              )}
            </div>
          )}
          {!compact && (
            <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
              Materialize their concepts before they can be scheduled.
              {telemetry ? ` ${costNotice}` : ""}
            </p>
          )}
          {!compact && failures.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-l-2 border-warning-border bg-warning-subtle px-3 py-2 text-xs text-ink-secondary">
              <span data-testid="chapter-preparation-failures">
                {failures.length} chapter{failures.length === 1 ? "" : "s"} could not
                be prepared yet. Automatic retry backs off; manual retry skips the
                wait.
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="chapter-preparation-retry"
                disabled={busy}
                onClick={() => handleRetry()}
              >
                Retry preparation
              </Button>
            </div>
          )}
          {!compact && (
          <ul className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
        {chapters.map((chapter) => {
          const candidate = statusByChapter.get(chapter.chapterId);
          const label = statusLabel(candidate);
          const canRetry =
            candidate?.status === "backoff" ||
            (candidate?.status === "pending" && Boolean(candidate.reason));
          return (
            <li
              key={`${chapter.courseId}:${chapter.chapterId}`}
              data-testid={`today-next-chapter-${chapter.chapterId}`}
              className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5"
            >
              <div className="min-w-0">
                <p className="truncate text-base text-ink-primary">
                  {chapter.title}
                </p>
                <p className="text-xs text-ink-secondary">
                  {courseName(chapter.courseId)}
                  {label ? (
                    <>
                      {" · "}
                      <span
                        data-testid={`today-next-chapter-status-${chapter.chapterId}`}
                      >
                        {label}
                      </span>
                    </>
                  ) : null}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {canRetry && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid={`chapter-preparation-retry-${chapter.chapterId}`}
                    disabled={busy}
                    onClick={() => handleRetry(chapter.chapterId)}
                  >
                    Retry
                  </Button>
                )}
                <TodayLink
                  href={chapterHref(chapter.courseId, chapter.chapterId)}
                  data-testid={`today-next-chapter-link-${chapter.chapterId}`}
                  className="inline-flex h-6 shrink-0 items-center rounded-control px-1.5 text-xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
                >
                  Prepare concepts
                </TodayLink>
              </div>
            </li>
          );
        })}
        {extraFailures.map((failure) => (
          <li
            key={`failure:${failure.chapterId}`}
            data-testid={`chapter-preparation-failure-${failure.chapterId}`}
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5"
          >
            <div className="min-w-0">
              <p className="truncate text-base text-ink-primary">
                {failure.title}
              </p>
              <p className="text-xs text-ink-secondary">
                {courseName(failure.courseId)} · {failure.message}
              </p>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid={`chapter-preparation-retry-${failure.chapterId}`}
              disabled={busy}
              onClick={() => handleRetry(failure.chapterId)}
            >
              Retry
            </Button>
          </li>
        ))}
      </ul>
          )}
        </div>
      )}
    </section>
  );
}
