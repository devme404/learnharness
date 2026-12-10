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
	termId: string;
	title?: string;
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
	targetDate: string;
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
