"use client";

import { StatusDot } from "@/components/ui/badge";
import type { TodayContinuation } from "./types";

function minutesOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;
}

function previewItems(continuation: TodayContinuation | null | undefined) {
  const raw = Array.isArray(continuation?.items) ? continuation.items : [];
  return raw.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title) return [];
    const estimatedMinutes = minutesOf(item.estimatedMinutes);
    if (estimatedMinutes <= 0) return [];
    const courseId =
      typeof item.courseId === "string" && item.courseId.trim()
        ? item.courseId.trim()
        : undefined;
    const nodeId =
      typeof item.nodeId === "string" && item.nodeId.trim()
        ? item.nodeId.trim()
        : undefined;
    const unlockAfter =
      typeof item.unlockAfter === "string" ? item.unlockAfter.trim() : "";
    return [
      {
        key: `${courseId ?? "course"}:${item.chapterId ?? "chapter"}:${nodeId ?? "node"}:${index}`,
        nodeId: nodeId ?? `${index}`,
        courseId,
        title,
        estimatedMinutes,
        unlockAfter,
      },
    ];
  });
}

function blockerList(blockers: unknown): string[] {
  if (!Array.isArray(blockers)) return [];
  return blockers
    .map((blocker) => (typeof blocker === "string" ? blocker.trim() : ""))
    .filter((blocker): blocker is string => blocker.length > 0);
}

/**
 * Locked preview of conditionally planned follow-up work. It is deliberately
 * non-interactive: nothing here can be started until earlier work unlocks.
 */
export function ContinuationPreview({
  continuation,
  courseName,
  telemetry = false,
}: {
  continuation?: TodayContinuation | null;
  courseName: (courseId?: string) => string;
  telemetry?: boolean;
}) {
  if (!continuation || typeof continuation !== "object") return null;
  const items = previewItems(continuation);
  const blockers = blockerList(continuation.blockers);
  const unallocatedMinutes = minutesOf(continuation.unallocatedMinutes);
  if (items.length === 0 && unallocatedMinutes <= 0 && blockers.length === 0) {
    return null;
  }

  const itemMinutes = items.reduce(
    (sum, item) => sum + item.estimatedMinutes,
    0,
  );
  const declaredTotal =
    typeof continuation.totalMinutes === "number" &&
    Number.isFinite(continuation.totalMinutes)
      ? Math.max(0, Math.round(continuation.totalMinutes))
      : null;
  const totalMinutes = Math.max(declaredTotal ?? 0, itemMinutes);

  const summaryLine =
    items.length > 0
      ? `Later today · ${items.length} step${items.length === 1 ? "" : "s"} (~${totalMinutes} min)`
      : `Later today · ${unallocatedMinutes} min unallocated`;

  return (
    <section
      data-testid="today-continuation-preview"
      data-locked="true"
      aria-label="Later today"
      className="min-w-0 border-t border-border-subtle pt-5"
    >
      <details
        data-testid="today-continuation-details"
        className="min-w-0"
      >
        <summary className="flex min-h-9 cursor-pointer flex-wrap items-center justify-between gap-2 py-1 text-sm font-medium text-ink-primary">
          <span>{summaryLine}</span>
          <StatusDot tone="neutral" label="Locked · not ready yet" />
        </summary>
        {telemetry && (
          <p
            data-testid="today-continuation-note"
            className="mt-1 text-sm leading-relaxed text-ink-secondary"
          >
            Conditional continuation for after earlier work unlocks. These steps
            are locked, not ready now, and not counted in ready-now minutes.
          </p>
        )}
        {items.length > 0 && (
          <>
            <ul
              data-testid="today-continuation-list"
              className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle"
            >
              {items.map((item) => (
                <li
                  key={item.key}
                  data-testid={`today-continuation-item-${item.nodeId}`}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5"
                >
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="break-words text-sm font-medium leading-snug text-ink-primary">
                      {item.title}
                    </p>
                    <p className="break-words text-xs leading-4 text-ink-secondary">
                      {item.courseId ? courseName(item.courseId) : "Core progression"}
                      {" · Unlocks after "}
                      {item.unlockAfter || "prerequisite work"}
                    </p>
                  </div>
                  <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-ink-tertiary">
                    ~{item.estimatedMinutes} min conditional
                  </span>
                </li>
              ))}
            </ul>
            <p
              data-testid="today-continuation-total"
              className="mt-2 text-xs tabular-nums text-ink-secondary"
            >
              {`Conditional plan: ${items.length} step${items.length === 1 ? "" : "s"} · ~${totalMinutes} min (locked, not ready now)`}
            </p>
          </>
        )}
        {unallocatedMinutes > 0 && (
          <p
            data-testid="today-continuation-unallocated"
            className="mt-1.5 text-xs leading-4 text-ink-secondary"
          >
            {`Still unallocated: ${unallocatedMinutes} min${blockers.length > 0 ? " — no eligible conditional work fits yet." : " — no eligible work left for that time."}`}
          </p>
        )}
        {blockers.length > 0 && (
          <div
            data-testid="today-continuation-blockers"
            className="mt-1.5 text-xs leading-4 text-ink-tertiary"
          >
            <span className="font-medium text-ink-secondary">Blockers:</span>
            <ul className="mt-0.5 list-disc pl-4">
              {blockers.map((blocker, index) => (
                <li key={`${blocker}:${index}`} className="break-words">
                  {blocker}
                </li>
              ))}
            </ul>
          </div>
        )}
      </details>
    </section>
  );
}
