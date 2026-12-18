/**
 * Per-business-day study budget resolution (A1.1).
 *
 * A budget is never copied from today's temporary override into future days.
 * Each date resolves from its own adopted override, active constraint on that
 * date, or the term default; a protected zero (explicit zero, blackout date or
 * available-window hard ceiling) is applied after minimum floors so constraint
 * ordering can never raise it.
 */

import type { ScheduleConstraint, Term } from "../contracts/curriculum.ts";
import { learningDateIso } from "../learning-date.ts";
export const DEFAULT_DAILY_BUDGET_MINUTES = 180;

export type BudgetAssumption =
  | "manual_today"
  | "adopted"
  | "term_default"
  | "fallback_default"
  | "scenario_override";

export interface DayBudgetResolution {
  date: string;
  /** Effective budget after authorization/availability hard ceilings. */
  minutes: number;
  /** Budget before time-slot or authorization hard ceilings are applied. */
  rawMinutes: number;
  assumption: BudgetAssumption;
  blockedByConstraints: string[];
  hardBlocked: boolean;
}

export interface ResolveDayBudgetInput {
  dateIso: string;
  todayIso: string;
  manualTodayMinutes?: number;
  adoptedMinutes?: number;
  termBudgetMinutes?: number;
  defaultBudgetMinutes?: number;
  hardMaxMinutes?: number;
  constraints: ReadonlyArray<ScheduleConstraint>;
}

export interface TermBudgetResolution {
  minutes?: number;
  assumption: "term_default" | "fallback_default";
  termId?: string;
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function normalizeMinutes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(1440, Math.round(value));
}

function dateParts(dateIso: string): [number, number, number] | null {
  const match = DATE_RE.exec(dateIso.slice(0, 10));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return [year, month, day];
}

/** Epoch milliseconds of 00:00 Asia/Shanghai for a business date. */
export function businessDayStartMs(dateIso: string): number {
  const parts = dateParts(dateIso);
  if (!parts) return Number.NaN;
  const [year, month, day] = parts;
  return Date.UTC(year, month - 1, day) - SHANGHAI_OFFSET_MS;
}

export function addBusinessDays(dateIso: string, days: number): string {
  const parts = dateParts(dateIso);
  if (!parts) return dateIso;
  const [year, month, day] = parts;
  return learningDateIso(Date.UTC(year, month - 1, day) + days * MS_PER_DAY);
}

function isConstraintActiveOnDate(constraint: ScheduleConstraint, dateIso: string): boolean {
  if (!constraint.active) return false;
  if (constraint.startDate && dateIso < constraint.startDate.slice(0, 10)) return false;
  if (constraint.endDate && dateIso > constraint.endDate.slice(0, 10)) return false;
  return true;
}

/** The term whose default budget applies on a given business date. */
export function resolveBudgetTerm(
  terms: ReadonlyArray<Term> | undefined,
  dateIso: string,
): Term | undefined {
  const list = terms ?? [];
  const inWindow = list.filter((term) => {
    const start = term.startDate?.slice(0, 10);
    const end = term.endDate?.slice(0, 10);
    return (!start || dateIso >= start) && (!end || dateIso <= end);
  });
  return (
    inWindow.find((candidate) => candidate.active) ??
    inWindow[0] ??
    list.find((candidate) => candidate.active) ??
    list[0]
  );
}

/** The term default that applies on a given business date, if any. */
export function resolveTermBudget(
  terms: ReadonlyArray<Term> | undefined,
  dateIso: string,
): TermBudgetResolution {
  const term = resolveBudgetTerm(terms, dateIso);
  if (
    term &&
    typeof term.dailyBudgetMinutes === "number" &&
    Number.isFinite(term.dailyBudgetMinutes)
  ) {
    return {
      minutes: normalizeMinutes(term.dailyBudgetMinutes),
      assumption: "term_default",
      termId: term.termId,
    };
  }
  return { assumption: "fallback_default" };
}

export function resolveDayBudget(input: ResolveDayBudgetInput): DayBudgetResolution {
  let base: number;
  let assumption: BudgetAssumption;
  if (input.dateIso === input.todayIso && input.manualTodayMinutes !== undefined) {
    base = normalizeMinutes(input.manualTodayMinutes);
    assumption = "manual_today";
  } else if (input.adoptedMinutes !== undefined) {
    base = normalizeMinutes(input.adoptedMinutes);
    assumption = "adopted";
  } else if (input.termBudgetMinutes !== undefined) {
    base = normalizeMinutes(input.termBudgetMinutes);
    assumption = "term_default";
  } else {
    base = normalizeMinutes(input.defaultBudgetMinutes ?? DEFAULT_DAILY_BUDGET_MINUTES);
    assumption = "fallback_default";
  }

  const active = input.constraints.filter((constraint) =>
    isConstraintActiveOnDate(constraint, input.dateIso),
  );
  const blocked: string[] = [];
  let hardCeiling = base === 0 ? 0 : Number.POSITIVE_INFINITY;
  let maxCap = Number.POSITIVE_INFINITY;
  let minFloor = 0;

  for (const constraint of active) {
    if (constraint.kind === "blackout_dates" && !constraint.courseId) {
      hardCeiling = 0;
      if (!blocked.includes(constraint.id)) blocked.push(constraint.id);
    } else if (constraint.kind === "daily_budget" && !constraint.courseId) {
      if (
        typeof constraint.maxMinutesPerDay === "number" &&
        Number.isFinite(constraint.maxMinutesPerDay)
      ) {
        maxCap = Math.min(maxCap, normalizeMinutes(constraint.maxMinutesPerDay));
      }
      if (
        typeof constraint.minMinutesPerDay === "number" &&
        Number.isFinite(constraint.minMinutesPerDay)
      ) {
        minFloor = Math.max(minFloor, normalizeMinutes(constraint.minMinutesPerDay));
      }
    }
  }
  const needed = Math.max(minFloor, Math.min(base, maxCap));
  // Raw budget keeps manual zero, blackout, daily caps and minimum floors, but
  // is never clipped by time slots or authorization/availability ceilings.
  const rawMinutes = Number.isFinite(hardCeiling)
    ? Math.min(hardCeiling, needed)
    : needed;
  if (
    typeof input.hardMaxMinutes === "number" &&
    Number.isFinite(input.hardMaxMinutes)
  ) {
    hardCeiling = Math.min(hardCeiling, normalizeMinutes(input.hardMaxMinutes));
  }
  const ceiling = Math.min(hardCeiling, maxCap);
  const minutes = Number.isFinite(ceiling) ? Math.min(ceiling, needed) : needed;
  return {
    date: input.dateIso,
    minutes: normalizeMinutes(minutes),
    rawMinutes: normalizeMinutes(rawMinutes),
    assumption,
    blockedByConstraints: blocked,
    hardBlocked: hardCeiling === 0,
  };
}
