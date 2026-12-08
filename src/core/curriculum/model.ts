/**
 * Curriculum L0 skeleton model & pure SchedulePatch reducer (Cognitive Harness 2.0, §3.3 & §4.1).
 */

import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
	SchedulePatch,
	Term,
} from "../contracts/curriculum.ts";

export type {
	CourseLifecycle,
	CourseScope,
	MaterializationStatus,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
	SchedulePatch,
	SchedulePatchOp,
	Term,
} from "../contracts/curriculum.ts";

export interface CurriculumState {
	terms: Term[];
	courses: CourseScope[];
	chapters: NaturalChapter[];
	milestones: Milestone[];
	constraints: ScheduleConstraint[];
	deferredNodeIdsByCourse?: Record<string, string[]>;
}

const MS_PER_DAY = 86_400_000;

/**
 * Only `active` courses schedule daily queue items or trigger L1 lazy materialization.
 */
export function isCourseSchedulable(course: Pick<CourseScope, "lifecycle">): boolean {
	return course.lifecycle === "active";
}

/**
 * Returns milestones for a course due within `[nowMs, nowMs + horizonDays]`.
 */
export function upcomingMilestones(
	milestones: ReadonlyArray<Milestone>,
	courseId: string,
	nowMs: number,
	horizonDays: number,
): Milestone[] {
	const cutoffMs = nowMs + Math.max(0, horizonDays) * MS_PER_DAY;
	return milestones
		.filter((m) => {
			if (m.courseId !== courseId) return false;
			const dueMs = Date.parse(m.dueDate);
			return Number.isFinite(dueMs) && dueMs <= cutoffMs;
		})
		.sort((a, b) => Date.parse(a.dueDate) - Date.parse(b.dueDate));
}

/**
 * Purely applies a confirmed `SchedulePatch` to a `CurriculumState` snapshot
 * without mutating inputs.
 */
export function applySchedulePatch(
	state: CurriculumState,
	patch: SchedulePatch,
	appliedAt: string = new Date().toISOString(),
): CurriculumState {
	let courses = state.courses.map((c) => ({
		...c,
		prerequisiteCourseIds: [...c.prerequisiteCourseIds],
		assessmentProfile: { formats: [...c.assessmentProfile.formats] },
		targetRetentionBand: [c.targetRetentionBand[0], c.targetRetentionBand[1]] as [number, number],
	}));
	let chapters = state.chapters.map((ch) => ({
		...ch,
		nodeIds: [...ch.nodeIds],
		...(ch.prerequisiteChapterIds ? { prerequisiteChapterIds: [...ch.prerequisiteChapterIds] } : {}),
		...(ch.prerequisiteNodeIds ? { prerequisiteNodeIds: [...ch.prerequisiteNodeIds] } : {}),
	}));
	let constraints = state.constraints.map((con) => ({ ...con }));
	const deferredNodeIdsByCourse: Record<string, string[]> = {};
	if (state.deferredNodeIdsByCourse) {
		for (const [cid, list] of Object.entries(state.deferredNodeIdsByCourse)) {
			deferredNodeIdsByCourse[cid] = [...list];
		}
	}

	for (const op of patch.operations) {
		switch (op.op) {
			case "set_course_lifecycle":
				courses = courses.map((c) =>
					c.courseId === op.courseId ? { ...c, lifecycle: op.lifecycle } : c,
				);
				break;
			case "pin_chapter":
				chapters = chapters.map((ch) =>
					ch.chapterId === op.chapterId ? { ...ch, pinned: op.pinned } : ch,
				);
				break;
			case "reschedule_chapter":
				chapters = chapters.map((ch) =>
					ch.chapterId === op.chapterId ? { ...ch, targetDate: op.targetDate } : ch,
				);
				break;
			case "add_constraint":
				constraints = [
					...constraints.filter((c) => c.id !== op.constraint.id),
					{ ...op.constraint },
				];
				break;
			case "remove_constraint":
				constraints = constraints.filter((c) => c.id !== op.constraintId);
				break;
			case "triage_defer_nodes": {
				const existing = deferredNodeIdsByCourse[op.courseId] ?? [];
				const merged = new Set([...existing, ...op.nodeIds]);
				deferredNodeIdsByCourse[op.courseId] = [...merged];
				break;
			}
		}
	}

	// Keep unused parameter reference explicit for patch lifecycle metadata.
	void appliedAt;

	return {
		terms: state.terms.map((t) => ({ ...t })),
		courses,
		chapters,
		milestones: state.milestones.map((m) => ({
			...m,
			chapterIds: [...m.chapterIds],
			...(m.nodeIds ? { nodeIds: [...m.nodeIds] } : {}),
		})),
		constraints,
		deferredNodeIdsByCourse,
	};
}
