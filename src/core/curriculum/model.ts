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

/** One rendered L0 block: a syllabus module label, or a single ungrouped chapter. */
export interface ChapterGroup {
	/** Stable identity for collapse state: `group:<title>#<occurrence>` or
	 *  `chapter:<id>`. The occurrence suffix keeps two separate runs of the same
	 *  module label distinct. */
	key: string;
	/** Module label; `null` for chapters the syllabus did not group. */
	title: string | null;
	chapters: NaturalChapter[];
}

/**
 * Groups a course's chapters by their syllabus module label, preserving chapter
 * order. Only ADJACENT chapters sharing a label merge: a module label that
 * returns after another module opens a new group at its own document position,
 * so the rendered timeline always matches `order`. Ungrouped chapters stay in
 * their own position as a single-chapter group.
 */
export function groupChapters(chapters: ReadonlyArray<NaturalChapter>): ChapterGroup[] {
	const groups: ChapterGroup[] = [];
	const occurrences = new Map<string, number>();
	let previousTitle: string | null = null;
	let previousGroup: ChapterGroup | null = null;
	for (const chapter of [...chapters].sort((a, b) => a.order - b.order)) {
		const title = chapter.groupTitle?.trim();
		if (!title) {
			groups.push({ key: `chapter:${chapter.chapterId}`, title: null, chapters: [chapter] });
			previousTitle = null;
			previousGroup = null;
			continue;
		}
		if (previousGroup && previousTitle === title) {
			previousGroup.chapters.push(chapter);
			continue;
		}
		const occurrence = (occurrences.get(title) ?? 0) + 1;
		occurrences.set(title, occurrence);
		const group: ChapterGroup = {
			key: `group:${title}#${occurrence}`,
			title,
			chapters: [chapter],
		};
		groups.push(group);
		previousTitle = title;
		previousGroup = group;
	}
	return groups;
}

/** A render entry for a grouped chapter list (module header or chapter). */
export type ChapterTimelineEntry =
	| {
			kind: "group";
			key: string;
			/** 1-based position among titled modules (stable test ids/labels). */
			groupIndex: number;
			title: string;
			chapterCount: number;
			collapsed: boolean;
	  }
	| { kind: "chapter"; chapter: NaturalChapter };

/**
 * Flattens `groupChapters()` output for rendering: each titled module emits one
 * header entry, and its chapters follow unless `isCollapsed` hides them.
 * Ungrouped chapters pass through without a header.
 */
export function buildChapterTimeline(
	groups: ReadonlyArray<ChapterGroup>,
	isCollapsed: (group: ChapterGroup) => boolean = () => false,
): ChapterTimelineEntry[] {
	const entries: ChapterTimelineEntry[] = [];
	let groupIndex = 0;
	for (const group of groups) {
		if (group.title) {
			groupIndex += 1;
			const collapsed = isCollapsed(group);
			entries.push({
				kind: "group",
				key: group.key,
				groupIndex,
				title: group.title,
				chapterCount: group.chapters.length,
				collapsed,
			});
			if (collapsed) continue;
		}
		for (const chapter of group.chapters) {
			entries.push({ kind: "chapter", chapter });
		}
	}
	return entries;
}
