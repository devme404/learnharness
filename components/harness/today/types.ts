import type {
  BudgetAssumption,
  DayBudgetPlan,
  MilestoneForecast,
  QueueItem,
  TriageProposal,
} from "@/src/core";

export interface ExternalSyncPrompt {
  pendingChapters: Array<{
    chapterId: string;
    courseId: string;
    title: string;
    targetDate?: string;
    nodeCount: number;
  }>;
  message: string;
}

export interface CodeDefenseSummary {
  pendingHotspots: number;
  recentSnapshots: number;
  projects: Array<{ projectId: string; name: string; pendingHotspots: number }>;
  message: string | null;
  latestSnapshotId?: string;
}

export type TodayTimeSource = "ps-follow-slots" | "dtudy-autonomous";

export interface TodayQueueData {
  items: QueueItem[];
  totalMinutes: number;
  /** Effective available minutes after slot and hard-ceiling clipping. */
  budgetMinutes: number;
  /** Raw budget before slot/availability clipping; legacy seeds fall back to budgetMinutes. */
  rawBudgetMinutes?: number;
  budgetAssumption?: BudgetAssumption;
  timeSource?: TodayTimeSource;
  dayBudgets?: DayBudgetPlan[];
  remainingMinutes: number;
  energyLevel: number;
  blockedByConstraints: string[];
  outerFringeCount: number;
  skippedNodeIds: string[];
  triageProposal: TriageProposal | null;
  externalSyncPrompt: ExternalSyncPrompt | null;
  codeDefenseSummary: CodeDefenseSummary;
  horizonFeasible: boolean;
  milestoneForecasts: MilestoneForecast[];
  /** courseId → title from the queue payload (absent on legacy seeds). */
  courseTitles?: Record<string, string>;
}
