import type { BudgetAssumption, DayBudgetPlan, QueueItem } from "@/src/core";
import { learningDateIso } from "@/src/core";
import type { TodayProgress, TodayQueueData } from "@/components/harness/today/types";

export function displayMinutes(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;
}

export function zeroBudgetReason(
  assumption: BudgetAssumption | undefined,
  blockedByConstraints: readonly string[],
): string {
  if (blockedByConstraints.length > 0) return "Blackout is active today";
  switch (assumption) {
    case "manual_today":
      return "Manual budget is 0 min today";
    case "adopted":
      return "Adopted budget is 0 min today";
    case "term_default":
      return "Term default budget is 0 min today";
    case "fallback_default":
      return "Default budget is 0 min today";
    case "scenario_override":
      return "Scenario budget is 0 min today";
    default:
      return "Budget is 0 min today";
  }
}

export function clippedAvailabilityReason(
  rawBudget: number,
  availableBudget: number,
  todayPlan: DayBudgetPlan | null,
): string | null {
  if (availableBudget >= rawBudget) return null;
  const slotMinutes =
    todayPlan?.slotsConfirmed && typeof todayPlan.slotMinutes === "number"
      ? displayMinutes(todayPlan.slotMinutes)
      : null;
  if (availableBudget <= 0) {
    if (slotMinutes === 0) return "No confirmed study gap today";
    if (todayPlan?.hardBlocked) return "Time limits allow 0 min today";
    return "No available study time today";
  }
  if (
    slotMinutes !== null &&
    slotMinutes < rawBudget &&
    slotMinutes <= availableBudget
  ) {
    return `Limited to ${slotMinutes} min of confirmed study time`;
  }
  return `Availability capped at ${availableBudget} min`;
}

export interface TodayBudgetSummary {
  totalMinutes: number;
  readyMinutes: number;
  researchMinutes: number;
  plannedMinutes: number;
  availableBudget: number;
  rawBudget: number;
  fallbackBudgetMinutes: number;
  termDefaultMinutes: number | null;
  todayOverrideMinutes: number | null;
  budgetTermId: string | null;
  budgetTermName: string | null;
  usedMinutes: number;
  accountedMinutes: number;
  remainingAfterPlans: number;
  continuationLockedMinutes: number;
  continuationUnallocatedMinutes: number;
  hasContinuationBudget: boolean;
  continuationBudgetTotal: number;
  budgetStatus: string;
  budgetLimitNote: string | null;
  continuationBudgetStatus: string | null;
  budgetExplanation: string;
}

export function computeTodayBudgetSummary(params: {
  activeQueue: TodayQueueData;
  items: QueueItem[];
  rawQueueItems: QueueItem[];
  progress: TodayProgress | null;
  todayDate?: string;
}): TodayBudgetSummary {
  const {
    activeQueue,
    items,
    rawQueueItems,
    progress,
    todayDate = learningDateIso(),
  } = params;

  const totalMinutes =
    items.length === rawQueueItems.length
      ? (activeQueue.totalMinutes ?? 0)
      : items.reduce(
          (sum, item) =>
            sum +
            (typeof item.estimatedMinutes === "number" &&
            Number.isFinite(item.estimatedMinutes)
              ? Math.max(0, item.estimatedMinutes)
              : 0),
          0,
        );
  const readyMinutes = displayMinutes(totalMinutes);
  const researchMinutes = displayMinutes(activeQueue.research?.totalMinutes);
  const plannedMinutes = readyMinutes + researchMinutes;
  const availableBudget = displayMinutes(activeQueue.budgetMinutes);
  const rawBudget = displayMinutes(
    activeQueue.rawBudgetMinutes ?? activeQueue.budgetMinutes,
  );
  const fallbackBudgetMinutes =
    typeof activeQueue.fallbackBudgetMinutes === "number"
      ? displayMinutes(activeQueue.fallbackBudgetMinutes)
      : 180;
  const termDefaultMinutes =
    activeQueue.termDefaultMinutes !== undefined
      ? activeQueue.termDefaultMinutes === null
        ? null
        : displayMinutes(activeQueue.termDefaultMinutes)
      : activeQueue.budgetAssumption === "term_default"
        ? rawBudget
        : null;
  const todayOverrideMinutes =
    activeQueue.todayOverrideMinutes !== undefined
      ? activeQueue.todayOverrideMinutes === null
        ? null
        : displayMinutes(activeQueue.todayOverrideMinutes)
      : activeQueue.budgetAssumption === "manual_today"
        ? rawBudget
        : null;
  const budgetTermId = activeQueue.termId ?? null;
  const budgetTermName = activeQueue.termName ?? null;
  const todayBudgetPlan =
    activeQueue.dayBudgets?.find((day) => day.date === todayDate) ?? null;
  const usedMinutes = progress ? displayMinutes(progress.usedMinutes) : 0;
  const accountedMinutes = usedMinutes + plannedMinutes;
  const remainingAfterPlans = progress
    ? typeof activeQueue.remainingMinutes === "number"
      ? displayMinutes(activeQueue.remainingMinutes)
      : Math.max(0, availableBudget - accountedMinutes)
    : displayMinutes(activeQueue.remainingMinutes);
  const continuation = activeQueue.continuation;
  const continuationItemMinutes = Array.isArray(continuation?.items)
    ? continuation.items.reduce((sum, item) => {
        if (!item || typeof item !== "object") return sum;
        const title = typeof item.title === "string" ? item.title.trim() : "";
        if (!title) return sum;
        return sum + displayMinutes(item.estimatedMinutes);
      }, 0)
    : 0;
  const continuationDeclaredMinutes =
    typeof continuation?.totalMinutes === "number" &&
    Number.isFinite(continuation.totalMinutes)
      ? Math.max(0, Math.round(continuation.totalMinutes))
      : 0;
  const continuationLockedMinutes = Math.max(
    continuationItemMinutes,
    continuationDeclaredMinutes,
  );
  const continuationUnallocatedMinutes = displayMinutes(
    continuation?.unallocatedMinutes,
  );
  const hasContinuationBudget = Boolean(
    continuation &&
      (continuationLockedMinutes > 0 ||
        continuationUnallocatedMinutes > 0 ||
        usedMinutes > 0 ||
        researchMinutes > 0),
  );
  const continuationBudgetTotal =
    usedMinutes +
    plannedMinutes +
    continuationLockedMinutes +
    continuationUnallocatedMinutes;

  let budgetStatus: string;
  let budgetLimitNote: string | null = null;
  if (rawBudget <= 0) {
    budgetStatus = zeroBudgetReason(
      activeQueue.budgetAssumption,
      todayBudgetPlan?.blockedByConstraints ?? [],
    );
    if (accountedMinutes > availableBudget) {
      budgetLimitNote = `Over available time by ${accountedMinutes - availableBudget} min`;
    }
  } else if (availableBudget <= 0) {
    budgetStatus =
      clippedAvailabilityReason(rawBudget, availableBudget, todayBudgetPlan) ??
      "No available study time today";
    if (accountedMinutes > 0) {
      budgetLimitNote = `Over available time by ${accountedMinutes} min`;
    }
  } else if (progress) {
    budgetStatus =
      accountedMinutes > availableBudget
        ? `Over available time by ${accountedMinutes - availableBudget} min`
        : accountedMinutes === availableBudget
          ? "All available time is used or planned"
          : `${Math.max(0, availableBudget - accountedMinutes)} min left after used and ready plans`;
    budgetLimitNote = clippedAvailabilityReason(
      rawBudget,
      availableBudget,
      todayBudgetPlan,
    );
  } else {
    budgetStatus =
      plannedMinutes > availableBudget
        ? `Over available time by ${plannedMinutes - availableBudget} min`
        : plannedMinutes === availableBudget
          ? "All available time is planned"
          : `${availableBudget - plannedMinutes} min left after ready plans`;
    budgetLimitNote = clippedAvailabilityReason(
      rawBudget,
      availableBudget,
      todayBudgetPlan,
    );
  }

  let continuationBudgetStatus: string | null = null;
  if (hasContinuationBudget) {
    if (rawBudget <= 0) {
      continuationBudgetStatus = zeroBudgetReason(
        activeQueue.budgetAssumption,
        todayBudgetPlan?.blockedByConstraints ?? [],
      );
    } else if (availableBudget <= 0) {
      continuationBudgetStatus =
        clippedAvailabilityReason(rawBudget, availableBudget, todayBudgetPlan) ??
        "No available study time today";
    } else if (accountedMinutes > availableBudget) {
      continuationBudgetStatus = `Over available time by ${accountedMinutes - availableBudget} min`;
    }
  }

  const hasReadyNewEncode = items.some(
    (item) => item.actionKind === "new_encode",
  );
  const hasGroupedChapterProbes = items.some(
    (item) => item.actionKind === "l2_probe",
  );
  const sparePlanMinutes = progress
    ? remainingAfterPlans
    : Math.max(0, availableBudget - plannedMinutes);
  const budgetExplanationParts: string[] = [];
  if (sparePlanMinutes > 0 && hasReadyNewEncode) {
    budgetExplanationParts.push(
      "Next topics unlock as you demonstrate prerequisites. Return to Today after each session.",
    );
  }
  if (hasGroupedChapterProbes) {
    budgetExplanationParts.push(
      "Grouped chapter probes are single problems and are capped at 20% of available time.",
    );
  }
  const budgetExplanation = budgetExplanationParts.join(" ");

  return {
    totalMinutes,
    readyMinutes,
    researchMinutes,
    plannedMinutes,
    availableBudget,
    rawBudget,
    fallbackBudgetMinutes,
    termDefaultMinutes,
    todayOverrideMinutes,
    budgetTermId,
    budgetTermName,
    usedMinutes,
    accountedMinutes,
    remainingAfterPlans,
    continuationLockedMinutes,
    continuationUnallocatedMinutes,
    hasContinuationBudget,
    continuationBudgetTotal,
    budgetStatus,
    budgetLimitNote,
    continuationBudgetStatus,
    budgetExplanation,
  };
}
