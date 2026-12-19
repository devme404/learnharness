"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { QueuePreference } from "./types";

export const EXTEND_PREFERENCE_OPTIONS: ReadonlyArray<{
  value: QueuePreference;
  label: string;
}> = [
  { value: "auto", label: "Auto" },
  { value: "new", label: "New concepts" },
  { value: "repair", label: "Repair" },
  { value: "exam", label: "Exam prep" },
  { value: "mixed", label: "Mixed" },
];

const QUICK_MINUTES = [15, 30, 60] as const;

function normalizePreference(value: unknown): QueuePreference {
  return typeof value === "string" &&
    EXTEND_PREFERENCE_OPTIONS.some((option) => option.value === value)
    ? (value as QueuePreference)
    : "auto";
}

function readSelectValue(target: HTMLSelectElement): string {
  if (typeof target.value === "string") return target.value;
  const options = Array.from(target.options ?? []);
  const selected = options.find(
    (option) => option.selected || option.hasAttribute("selected"),
  );
  return selected?.value ?? "";
}

function parseCustomMinutes(raw: string): number | "invalid" {
  if (typeof raw !== "string") return "invalid";
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const minutes = Number(trimmed);
  if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 1440) {
    return "invalid";
  }
  return minutes;
}

export interface ExtendPlanProps {
  courseOptions: ReadonlyArray<{ courseId: string; label: string }>;
  initialCourseId?: string;
  initialPreference?: string;
  pendingItemCount: number;
  onApplied?: () => Promise<void> | void;
}

export function ExtendPlan({
  courseOptions,
  initialCourseId,
  initialPreference,
  pendingItemCount,
  onApplied,
}: ExtendPlanProps) {
  const [minutesInput, setMinutesInput] = useState("");
  const [courseId, setCourseId] = useState(initialCourseId ?? "");
  const [preference, setPreference] = useState<QueuePreference>(() =>
    normalizePreference(initialPreference),
  );
  const [busy, setBusy] = useState<number | "custom" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastAdded, setLastAdded] = useState<number | null>(null);

  useEffect(() => {
    if (initialPreference !== undefined) {
      setPreference(normalizePreference(initialPreference));
    }
  }, [initialPreference]);

  useEffect(() => {
    if (initialCourseId !== undefined) {
      setCourseId(initialCourseId ?? "");
    }
  }, [initialCourseId]);

  async function extend(minutes: number, source: number | "custom") {
    if (busy !== null) return;
    if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 1440) {
      setError("Enter a whole number of minutes from 1 to 1440.");
      setNotice(null);
      return;
    }
    setBusy(source);
    setError(null);
    setNotice(null);
    try {
      const trimmedCourseId =
        typeof courseId === "string" ? courseId.trim() : "";
      const body = {
        minutes,
        preference,
        ...(trimmedCourseId ? { courseId: trimmedCourseId } : {}),
      };
      const res = await fetch("/api/queue/extend", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = (await res.json().catch(() => null)) as {
        ok?: unknown;
        error?: unknown;
      } | null;
      if (!res.ok || payload?.ok !== true) {
        const message =
          payload && typeof payload.error === "string" && payload.error.trim()
            ? payload.error.trim()
            : `Could not extend today's plan (${res.status})`;
        throw new Error(message);
      }
      setLastAdded(minutes);
      setNotice(`Added ${minutes} min to today's plan.`);
      if (source === "custom") setMinutesInput("");
      try {
        await onApplied?.();
      } catch {
        setError(
          "Extended today's plan, but Today could not refresh. Refresh to see the updated budget.",
        );
      }
    } catch (err) {
      setError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "Could not extend today's plan. Check your connection and try again.",
      );
    } finally {
      setBusy(null);
    }
  }

  function submitCustom(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseCustomMinutes(minutesInput);
    if (parsed === "invalid") {
      setError("Enter a whole number of minutes from 1 to 1440.");
      setNotice(null);
      return;
    }
    void extend(parsed, "custom");
  }

  const emptyAfterExtension =
    lastAdded !== null && busy === null && pendingItemCount === 0 && !error;

  return (
    <section
      data-testid="today-extend-plan"
      aria-labelledby="today-extend-plan-heading"
      className="mt-3 border-t border-border-subtle pt-3"
    >
      <h3
        id="today-extend-plan-heading"
        className="text-xs font-semibold text-ink-primary"
      >
        Extend today&apos;s plan
      </h3>
      <p className="mt-0.5 text-xs leading-4 text-ink-tertiary">
        Authorizes extra minutes for today only. Hard limits and availability
        caps still apply.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {QUICK_MINUTES.map((minutes) => (
          <Button
            key={minutes}
            type="button"
            size="xs"
            variant="outline"
            data-testid={`today-queue-extend-${minutes}`}
            disabled={busy !== null}
            onClick={() => void extend(minutes, minutes)}
          >
            {busy === minutes ? "Adding…" : `+${minutes} min`}
          </Button>
        ))}
      </div>

      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="min-w-0">
          <label
            htmlFor="today-queue-extend-course"
            className="block text-xs font-medium text-ink-secondary"
          >
            Course (optional)
          </label>
          <select
            id="today-queue-extend-course"
            data-testid="today-queue-extend-course"
            value={courseId}
            disabled={busy !== null}
            onChange={(event) =>
              setCourseId(readSelectValue(event.currentTarget))
            }
            className="mt-1 h-8 w-full min-w-0 rounded-control border border-border-default bg-surface-elevated px-2 text-xs text-ink-primary outline-none focus-visible:border-[var(--lh-accent)] focus-visible:ring-2 focus-visible:ring-accent-border disabled:opacity-50"
          >
            <option value="">Any course</option>
            {courseOptions.map((option) => (
              <option key={option.courseId} value={option.courseId}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0">
          <label
            htmlFor="today-queue-extend-preference"
            className="block text-xs font-medium text-ink-secondary"
          >
            Preference
          </label>
          <select
            id="today-queue-extend-preference"
            data-testid="today-queue-extend-preference"
            value={preference}
            disabled={busy !== null}
            onChange={(event) =>
              setPreference(
                normalizePreference(readSelectValue(event.currentTarget)),
              )
            }
            className="mt-1 h-8 w-full min-w-0 rounded-control border border-border-default bg-surface-elevated px-2 text-xs text-ink-primary outline-none focus-visible:border-[var(--lh-accent)] focus-visible:ring-2 focus-visible:ring-accent-border disabled:opacity-50"
          >
            {EXTEND_PREFERENCE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <form onSubmit={submitCustom} className="mt-2 flex items-end gap-1.5">
        <div className="min-w-0 flex-1">
          <label
            htmlFor="today-queue-extend-custom"
            className="block text-xs font-medium text-ink-secondary"
          >
            Custom minutes
          </label>
          <Input
            id="today-queue-extend-custom"
            data-testid="today-queue-extend-custom"
            aria-label="Custom additional minutes"
            type="number"
            inputMode="numeric"
            min={1}
            max={1440}
            step={1}
            value={minutesInput}
            disabled={busy !== null}
            placeholder="e.g. 45"
            onChange={(event) => setMinutesInput(event.target.value ?? "")}
            className="mt-1 h-8 w-full px-2 text-xs"
          />
        </div>
        <Button
          type="submit"
          size="xs"
          variant="outline"
          data-testid="today-queue-extend-custom-submit"
          disabled={busy !== null}
        >
          {busy === "custom" ? "Adding…" : "Add minutes"}
        </Button>
      </form>

      {busy !== null && (
        <p role="status" className="mt-2 text-xs text-ink-secondary">
          Extending today&apos;s plan…
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-testid="today-queue-extend-error"
          className="mt-2 border-l-2 border-danger-fg bg-danger-subtle px-2 py-1.5 text-xs text-danger-fg"
        >
          {error}
        </p>
      )}
      {notice && !error && (
        <p
          role="status"
          data-testid="today-queue-extend-notice"
          className="mt-2 text-xs text-success-fg"
        >
          {notice}
        </p>
      )}
      {emptyAfterExtension && (
        <p
          role="status"
          data-testid="today-extend-empty"
          className="mt-1.5 text-xs leading-4 text-ink-secondary"
        >
          No eligible pending work for the added time yet.
        </p>
      )}
    </section>
  );
}
