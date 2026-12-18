/**
 * Editable learning budget service (Today rail + learning API).
 *
 * Two independent controls sit above the daily budget resolution:
 *  - the persistent term default lives on the selected term record and applies
 *    to every day that resolves through that term;
 *  - today's explicit override lives in `data/learning-budget.json`, wins for
 *    the current Shanghai learning day only, and expires at midnight.
 *
 * Either can be set to `0` (a real value) or cleared independently. Clearing
 * today's override returns to the term default; clearing the term default
 * returns to the 180-minute fallback. Saves invalidate the queue/forecasts via
 * events and immediately republish the learning summary.
 */

import {
  DEFAULT_DAILY_BUDGET_MINUTES,
  learningDateIso,
  resolveBudgetTerm,
  resolveTermBudget,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type { CurriculumStore } from "../core/ports.ts";
import {
  MAX_BUDGET_MINUTES,
  MIN_BUDGET_MINUTES,
  clearExplicitBudget,
  readExplicitBudgetRecord,
  writeExplicitBudget,
} from "./daily-budget.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export interface LearningBudgetDeps {
  curriculumStore?: CurriculumStore;
  writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

export interface LearningBudgetState {
  /** Today's Asia/Shanghai learning date. */
  date: string;
  /** Today's explicit override; null when the term/fallback applies. */
  todayBudgetMinutes: number | null;
  /** The selected term's persisted default; null when unset. */
  termDefaultMinutes: number | null;
  termId: string | null;
  termName: string | null;
  /** Fallback when neither a term default nor a today override is set. */
  fallbackBudgetMinutes: number;
}

export interface LearningBudgetUpdate {
  /** Omit to leave unchanged; null clears today's override. */
  todayBudgetMinutes?: number | null;
  /** Omit to leave unchanged; null clears the term record's default. */
  termDefaultMinutes?: number | null;
}

export class LearningBudgetError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "invalid_budget") {
    super(message);
    this.name = "LearningBudgetError";
    this.status = status;
    this.code = code;
  }
}

function resolveDeps(deps: LearningBudgetDeps = {}): {
  curriculumStore: CurriculumStore;
  writeLock: <T>(fn: () => Promise<T> | T) => Promise<T>;
} {
  return {
    curriculumStore: deps.curriculumStore ?? stores.curriculumStore,
    writeLock: deps.writeLock ?? withLedgerWriteLock,
  };
}

function validateBudgetMinutes(
  value: unknown,
  field: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_BUDGET_MINUTES ||
    value > MAX_BUDGET_MINUTES
  ) {
    throw new LearningBudgetError(
      `${field} must be an integer between ${MIN_BUDGET_MINUTES} and ${MAX_BUDGET_MINUTES}`,
      400,
      "invalid_budget",
    );
  }
  return value;
}

/** Current editable budget controls (term default + today-only override). */
export function getLearningBudgetState(
  nowMs: number = Date.now(),
  deps: LearningBudgetDeps = {},
): LearningBudgetState {
  const { curriculumStore } = resolveDeps(deps);
  const date = learningDateIso(nowMs);
  const terms = curriculumStore.readTerms();
  const selectedTerm = resolveBudgetTerm(terms, date);
  const term = resolveTermBudget(terms, date);
  const record = readExplicitBudgetRecord(nowMs);
  return {
    date,
    todayBudgetMinutes: record?.budgetMinutes ?? null,
    termDefaultMinutes: term.minutes ?? null,
    termId: selectedTerm?.termId ?? null,
    termName: selectedTerm?.name ?? null,
    fallbackBudgetMinutes: DEFAULT_DAILY_BUDGET_MINUTES,
  };
}

function writeTermDefaultBudget(
  minutes: number | null,
  nowMs: number,
  curriculumStore: CurriculumStore,
): void {
  const terms = curriculumStore.readTerms();
  const dateIso = learningDateIso(nowMs);
  const selected = resolveBudgetTerm(terms, dateIso);
  if (!selected) {
    if (minutes === null) return;
    throw new LearningBudgetError(
      "Create a term before setting a term default budget",
      409,
      "no_term",
    );
  }
  const nextTerms = terms.map((term) => {
    if (term.termId !== selected.termId) return term;
    if (minutes === null) {
      const { dailyBudgetMinutes: _removed, ...rest } = term;
      return rest;
    }
    return { ...term, dailyBudgetMinutes: minutes };
  });
  curriculumStore.writeTerms(nextTerms);
}

/**
 * Applies one or both independent budget edits inside the ledger write lock.
 * Emits queue/curriculum events and awaits a fresh published learning summary
 * so Personal System sees the recalculated plan immediately on save.
 */
export async function updateLearningBudget(
  input: LearningBudgetUpdate,
  nowMs: number = Date.now(),
  deps: LearningBudgetDeps = {},
): Promise<LearningBudgetState> {
  const { curriculumStore, writeLock } = resolveDeps(deps);
  const hasToday = Object.prototype.hasOwnProperty.call(input, "todayBudgetMinutes");
  const hasTerm = Object.prototype.hasOwnProperty.call(input, "termDefaultMinutes");
  if (!hasToday && !hasTerm) {
    throw new LearningBudgetError(
      "Provide todayBudgetMinutes or termDefaultMinutes to update",
      400,
      "missing_budget_field",
    );
  }
  const todayMinutes =
    hasToday && input.todayBudgetMinutes !== null
      ? validateBudgetMinutes(input.todayBudgetMinutes, "todayBudgetMinutes")
      : input.todayBudgetMinutes === null
        ? null
        : undefined;
  const termMinutes =
    hasTerm && input.termDefaultMinutes !== null
      ? validateBudgetMinutes(input.termDefaultMinutes, "termDefaultMinutes")
      : input.termDefaultMinutes === null
        ? null
        : undefined;

  let changedToday = false;
  let changedTerm = false;
  await writeLock(() => {
    if (termMinutes !== undefined) {
      writeTermDefaultBudget(termMinutes, nowMs, curriculumStore);
      changedTerm = true;
    }
    if (todayMinutes !== undefined) {
      if (todayMinutes === null) clearExplicitBudget();
      else writeExplicitBudget(todayMinutes, nowMs);
      changedToday = true;
    }
  });

  if (changedTerm) emit("curriculum-changed", {});
  if (changedToday || changedTerm) emit("queue-changed", {});

  if (changedToday || changedTerm) {
    const { flushLearningSummary } = await import("./learning-summary.ts");
    await flushLearningSummary();
  }
  return getLearningBudgetState(nowMs, deps);
}
