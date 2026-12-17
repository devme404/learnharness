import type {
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

export interface TodayQueueData {
  items: QueueItem[];
  totalMinutes: number;
  budgetMinutes: number;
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
