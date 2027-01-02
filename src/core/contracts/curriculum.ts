/**
 * Curriculum & scheduling contracts (Cognitive Harness 2.0, §3.3 & §4.1).
 *
 * Pure types for L0 Term/CourseScope/NaturalChapter/Milestone skeleton,
 * schedule constraints, and structured SchedulePatch proposals.
 */

import type { MemoryPoolId } from "./hypergraph.ts";

export type CourseLifecycle = "planned" | "active" | "paused" | "archived";

export interface Term {
	termId: string;
	name: string;
	startDate: string;
	endDate: string;
	dailyBudgetMinutes?: number;
	active: boolean;
}

export interface CourseScope {
	courseId: string;
	/** Legacy records and new ordinary courses are fixed by default. */
	learningMode?: "fixed" | "evolving";
	/** Owning term. Absent for a self-paced course with no term window. */
	termId?: string;
	/** Legacy records may predate titles; surfaces then show `courseId`. */
	title?: string;
	/** Freeform learning goal shown on the course header. */
	goal?: string;
	/**
	 * The one current-chapter pointer. Always names an uncompleted chapter of
	 * this same course; there is no second copy of "where am I now".
	 */
	currentChapterId?: string;
	/** Canvas numeric course id as a string, paired 1:1 with a PS course. */
	canvasCourseId?: string;
	/** A local directory the learner picked; may coexist with a Canvas source. */
	materialDirectory?: string;
	/** Used for FSRS parameter fitting pooling only; never blocks graph merges. */
	memoryPoolId: MemoryPoolId;
	lifecycle: CourseLifecycle;
	prerequisiteCourseIds: string[];
	assessmentProfile: { formats: string[] };
	targetRetentionBand: [number, number];
	dailyWeight?: number;
}

export type MaterializationStatus = "skeleton" | "queued" | "materialized" | "skipped";

export interface NaturalChapter {
	chapterId: string;
	courseId: string;
	order: number;
	title: string;
	/**
	 * Planned study date. Absent means this chapter has no date: it is never
	 * overdue, never auto-materialized, and never prompts as imminent.
	 */
	targetDate?: string;
	/** Personal completion (UTC ISO). Never inferred from sessions or nodes. */
	completedAt?: string;
	/** How completion was recorded: background mastery reconciliation or an explicit learner action. */
	completionSource?: "auto" | "manual";
	/** Set when the learner explicitly undoes completion so background sync never silently re-completes the chapter (UTC ISO). */
	autoCompletionDismissedAt?: string;
	/** The lecture covered it (UTC ISO). Distinct from personal completion. */
	externallyCoveredAt?: string;
	/** Lecture attended/followed while the chapter is still studied normally (UTC ISO). */
	lectureFollowAt?: string;
	/** Explicit revert of a prior lecture-coverage choice, used to project old external_sync events out of planning (UTC ISO). */
	lectureCoverageRevertedAt?: string;
	estimatedMinutes?: number;
	pinned?: boolean;
	materializationStatus: MaterializationStatus;
	nodeIds: string[];
	/**
	 * Syllabus module label this chapter belongs to (L0 grouping only — a module
	 * is never scheduled, estimated, or materialized on its own).
	 */
	groupTitle?: string;
	/**
	 * Ordered syllabus bullet outline captured at import; seeds L1
	 * materialization text so the learner does not paste the same outline again.
	 */
	keyPoints?: string[];
	/** New outline content on a previously studied/materialized chapter whose
	 * concept mapping still needs extraction. Existing evidence stays intact. */
	outlineUnmappedKeyPoints?: string[];
	prerequisiteChapterIds?: string[];
	/** Cross-course or upstream interface node IDs probed via L2 prior to expansion. */
	prerequisiteNodeIds?: string[];
	sourceRange?: {
		sourceId: string;
		startPage?: number;
		endPage?: number;
		sectionPath?: string;
	};
}

export type MilestoneSourceChangeKind =
	| "due_changed"
	| "submitted"
	| "resubmitted"
	| "withdrawn"
	| "source_unavailable"
	| "source_incomplete";

export interface MilestoneSourceChange {
	kind: MilestoneSourceChangeKind;
	sourceVersion: string | null;
	officialDueAt: string | null;
	submissionState: string | null;
	observedAt: string | null;
	detectedAt: string;
}

/** Explicit association to one Personal System course assignment. Never
 * inferred from a title; sourceVersion is the accepted observation baseline and
 * pendingChange preserves a newer observation until the learner decides. */
export interface MilestoneSourceLink {
	authority: "personal-system";
	/** Canvas course id owned by Personal System. */
	sourceCourseId: string;
	assignmentId: string;
	sourceVersion: string;
	sourceObservedAt: string | null;
	officialDueAt: string | null;
	submissionState: string | null;
	confirmedAt: string;
	state: "active" | "paused";
	pendingChange?: MilestoneSourceChange;
}

export interface Milestone {
	milestoneId: string;
	courseId: string;
	title: string;
	kind: "exam" | "quiz" | "project" | "assignment" | "checkpoint";
	dueDate: string;
	chapterIds: string[];
	nodeIds?: string[];
	targetRetention?: number;
	closedBookRecommended?: boolean;
	sourceLink?: MilestoneSourceLink;
}

export interface ScheduleConstraint {
	id: string;
	kind:
		| "daily_budget"
		| "blackout_dates"
		| "course_cap"
		| "priority_boost"
		| "freeze_new"
		| "custom";
	courseId?: string;
	startDate?: string;
	endDate?: string;
	maxMinutesPerDay?: number;
	minMinutesPerDay?: number;
	weightMultiplier?: number;
	note?: string;
	active: boolean;
	createdAt: string;
}

export type SchedulePatchOp =
	| { op: "set_course_lifecycle"; courseId: string; lifecycle: CourseLifecycle }
	| { op: "pin_chapter"; chapterId: string; pinned: boolean }
	| { op: "reschedule_chapter"; chapterId: string; targetDate: string }
	| { op: "add_constraint"; constraint: ScheduleConstraint }
	| { op: "remove_constraint"; constraintId: string }
	| { op: "triage_defer_nodes"; courseId: string; nodeIds: string[]; reason: string };

export interface SchedulePatch {
	patchId: string;
	summary: string;
	reason?: string;
	operations: SchedulePatchOp[];
	estimatedDeltaMinutes?: number;
	estimatedReadinessDelta?: number;
	createdAt: string;
	appliedAt?: string;
}

/** The complete L0/L1 curriculum projection the browser reads and renders. */
export interface CurriculumOverviewData {
	terms: Term[];
	courses: CourseScope[];
	chapters: NaturalChapter[];
	milestones: Milestone[];
	constraints: ScheduleConstraint[];
	patches: SchedulePatch[];
	deferredNodeIdsByCourse?: Record<string, string[]>;
}
