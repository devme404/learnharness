import type {
  BudgetAssumption,
  DayBudgetPlan,
  MilestoneForecast,
  QueueItem,
  TodayDiagnosticPrompt,
  TodayResearchPlan,
  TriageProposal,
} from "@/src/core";

export type { TodayDiagnosticPrompt };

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

export interface NextChapter {
  courseId: string;
  chapterId: string;
  order: number;
  title: string;
}

export type TodayTimeSource = "ps-follow-slots" | "dtudy-autonomous";

export type QueuePreference = "auto" | "new" | "repair" | "exam" | "mixed";

export interface TodayRow {
  chatId: string;
  title: string;
  activityRef: string;
  courseId?: string;
  minutes: number;
  measured: boolean;
}

export interface TodayProgress {
  completed: TodayRow[];
  active: TodayRow[];
  measuredMinutes: number;
  estimatedMinutes: number;
  usedMinutes: number;
  addedMinutes: number;
  date: string;
  preference?: string;
  courseId?: string;
}

export type LectureCoverageMode = "follow" | "confirm" | "skip";

export type ExternalChapterAction =
  | "confirm"
  | "skip"
  | "defer"
  | "follow";

export interface LectureChoice {
  courseId: string;
  chapterId: string;
  title: string;
  mode: LectureCoverageMode;
}

export interface ContinuationItem {
  courseId: string;
  chapterId: string;
  nodeId: string;
  title: string;
  estimatedMinutes: number;
  unlockAfter: string;
}

export interface TodayContinuation {
  items: ContinuationItem[];
  totalMinutes: number;
  unallocatedMinutes: number;
  blockers: string[];
}

export interface LessonGap {
  courseId: string;
  nodeId: string;
  chatId: string;
  title: string;
}

export interface TodayQueueData {
  items: QueueItem[];
  totalMinutes: number;
  /** Effective available minutes after slot and hard-ceiling clipping. */
  budgetMinutes: number;
  /** Raw budget before slot/availability clipping; legacy seeds fall back to budgetMinutes. */
  rawBudgetMinutes?: number;
  budgetAssumption?: BudgetAssumption;
  /** Persisted default on the selected term (null when unset). */
  termDefaultMinutes?: number | null;
  termId?: string | null;
  termName?: string | null;
  /** Today's explicit override (null when none; 0 is real). */
  todayOverrideMinutes?: number | null;
  fallbackBudgetMinutes?: number;
  timeSource?: TodayTimeSource;
  dayBudgets?: DayBudgetPlan[];
  remainingMinutes: number;
  generalMinutesLeft?: number;
  deadlineRisk?: boolean;
  energyLevel: number;
  blockedByConstraints: string[];
  outerFringeCount: number;
  skippedNodeIds: string[];
  triageProposal: TriageProposal | null;
  externalSyncPrompt: ExternalSyncPrompt | null;
  /** Today's lecture-coverage choices, including today's dismissed prompt. */
  lectureChoices?: LectureChoice[];
  /** Locked, conditional follow-up work previewed below the ready agenda. */
  continuation?: TodayContinuation;
  /** Completed same-day lessons whose failed teach check is still ungrounded. */
  lessonGaps?: LessonGap[];
  codeDefenseSummary: CodeDefenseSummary;
  horizonFeasible: boolean;
  milestoneForecasts: MilestoneForecast[];
  /** Outline-only next chapter per active schedulable course, awaiting materialization. */
  nextChapters?: NextChapter[];
  /** courseId → title from the queue payload (absent on legacy seeds). */
  courseTitles?: Record<string, string>;
  /** Today's completed/active sessions and time accounting (absent on legacy seeds). */
  progress?: TodayProgress | null;
  /** Active diagnostic batches and due delayed retests ready from Today. */
  diagnosticPrompts?: TodayDiagnosticPrompt[];
  research?: TodayResearchPlan;
}
