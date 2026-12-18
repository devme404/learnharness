"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface BudgetEditorSaveResult {
  termDefaultMinutes: number | null;
  todayBudgetMinutes: number | null;
  termId?: string | null;
  termName?: string | null;
}

export interface BudgetEditorProps {
  termDefaultMinutes: number | null;
  termName?: string | null;
  termId?: string | null;
  todayOverrideMinutes: number | null;
  fallbackBudgetMinutes: number;
  onSave: (changes: {
    todayBudgetMinutes?: number | null;
    termDefaultMinutes?: number | null;
  }) => Promise<BudgetEditorSaveResult | void>;
}

function toInput(minutes: number | null): string {
  return minutes === null ? "" : String(minutes);
}

function parseBudgetInput(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const minutes = Number(trimmed);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    return "invalid";
  }
  return minutes;
}

/**
 * Independent editors for the persistent term default and today's
 * override. Empty input or Clear removes that scope without touching the other.
 */
export function BudgetEditor({
  termDefaultMinutes,
  termName,
  termId,
  todayOverrideMinutes,
  fallbackBudgetMinutes,
  onSave,
}: BudgetEditorProps) {
  const [savedTerm, setSavedTerm] = useState<number | null>(termDefaultMinutes);
  const [savedToday, setSavedToday] = useState<number | null>(
    todayOverrideMinutes,
  );
  const [termInput, setTermInput] = useState(toInput(termDefaultMinutes));
  const [todayInput, setTodayInput] = useState(toInput(todayOverrideMinutes));
  const [busy, setBusy] = useState<"term" | "today" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSavedTerm(termDefaultMinutes);
    setTermInput(toInput(termDefaultMinutes));
  }, [termDefaultMinutes, termId]);

  useEffect(() => {
    setSavedToday(todayOverrideMinutes);
    setTodayInput(toInput(todayOverrideMinutes));
  }, [todayOverrideMinutes]);

  async function save(scope: "term" | "today", clear: boolean) {
    setError(null);
    const parsed = clear
      ? null
      : parseBudgetInput(scope === "term" ? termInput : todayInput);
    if (parsed === "invalid") {
      setError("Enter a whole number from 0 to 1440.");
      return;
    }
    setBusy(scope);
    try {
      const changes =
        scope === "term"
          ? { termDefaultMinutes: parsed }
          : { todayBudgetMinutes: parsed };
      const result = await onSave(changes);
      if (scope === "term") {
        const next =
          result && result.termDefaultMinutes !== undefined
            ? result.termDefaultMinutes
            : parsed;
        setSavedTerm(next);
        setTermInput(toInput(next));
      } else {
        const next =
          result && result.todayBudgetMinutes !== undefined
            ? result.todayBudgetMinutes
            : parsed;
        setSavedToday(next);
        setTodayInput(toInput(next));
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save daily budget",
      );
    } finally {
      setBusy(null);
    }
  }

  const defaultMinutes = savedTerm ?? fallbackBudgetMinutes;

  return (
    <div
      data-testid="today-budget-editor"
      className="mt-3 border-t border-border-subtle pt-3"
    >
      <div>
        <label
          htmlFor="today-budget-term-input"
          className="block text-xs font-medium text-ink-primary"
        >
          Term default
        </label>
        <p className="mt-0.5 text-xs text-ink-tertiary">
          Persists across days{termName ? ` for ${termName}` : ""}. Clear to use
          the {fallbackBudgetMinutes} min fallback.
        </p>
        <div className="mt-1.5 flex items-center gap-1.5">
          <Input
            id="today-budget-term-input"
            data-testid="today-budget-term-input"
            aria-label="Term default daily budget in minutes"
            type="number"
            inputMode="numeric"
            min={0}
            max={1440}
            step={1}
            value={termInput}
            placeholder={String(fallbackBudgetMinutes)}
            onChange={(event) => setTermInput(event.target.value)}
            className="h-8 w-20 px-2 text-xs"
          />
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="today-budget-term-save"
            disabled={busy !== null}
            onClick={() => void save("term", false)}
          >
            {busy === "term" ? "Saving…" : "Save"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="today-budget-term-clear"
            disabled={busy !== null || savedTerm === null}
            onClick={() => void save("term", true)}
          >
            Clear
          </Button>
        </div>
      </div>

      <div className="mt-3">
        <label
          htmlFor="today-budget-today-input"
          className="block text-xs font-medium text-ink-primary"
        >
          Today only
        </label>
        <p className="mt-0.5 text-xs text-ink-tertiary">
          Applies today only and expires at midnight. Clear to use the{" "}
          {defaultMinutes} min default.
        </p>
        <div className="mt-1.5 flex items-center gap-1.5">
          <Input
            id="today-budget-today-input"
            data-testid="today-budget-today-input"
            aria-label="Today only daily budget in minutes"
            type="number"
            inputMode="numeric"
            min={0}
            max={1440}
            step={1}
            value={todayInput}
            placeholder={String(defaultMinutes)}
            onChange={(event) => setTodayInput(event.target.value)}
            className="h-8 w-20 px-2 text-xs"
          />
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="today-budget-today-save"
            disabled={busy !== null}
            onClick={() => void save("today", false)}
          >
            {busy === "today" ? "Saving…" : "Save"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="today-budget-today-clear"
            disabled={busy !== null || savedToday === null}
            onClick={() => void save("today", true)}
          >
            Clear
          </Button>
        </div>
      </div>

      {error && (
        <p
          role="alert"
          data-testid="today-budget-error"
          className="mt-2 border-l-2 border-danger-fg bg-danger-subtle px-2 py-1 text-xs text-danger-fg"
        >
          {error}
        </p>
      )}
    </div>
  );
}
