/**
 * Read-only chapter progress projection for the Courses outline.
 *
 * Replays the epistemic ledger with the same course-scoped rules as the Today
 * queue, then derives per-chapter evidence counts. It never writes curriculum
 * completion or emits change events.
 */

import {
	deriveChapterProgress,
	type ChapterProgress,
} from "../core/index.ts";
import { stores } from "./stores.ts";
import {
	buildCourseScopedStates,
	readHypergraphData,
} from "./course-scoped-state.ts";

export interface ChapterProgressOverview {
	courseId?: string;
	chapters: Record<string, ChapterProgress>;
}

export interface GetChapterProgressOptions {
	courseId?: string;
	nowMs?: number;
}

export function getChapterProgressOverview(
	options: GetChapterProgressOptions = {},
): ChapterProgressOverview {
	const nowMs = options.nowMs ?? Date.now();
	const state = stores.curriculumStore.readState();
	const courseId = options.courseId?.trim() || undefined;
	const { nodes, crossEdges, tombstones } =
		readHypergraphData(stores.graphStore);
	const events = stores.epistemicStore.readEvents();
	const courses = courseId
		? state.courses.filter((course) => course.courseId === courseId)
		: state.courses;
	const statesByCourse = buildCourseScopedStates(
		nodes,
		state.chapters,
		courses,
		events,
		tombstones,
		crossEdges,
		nowMs,
	);

	const chapters: Record<string, ChapterProgress> = {};
	for (const chapter of state.chapters) {
		if (courseId && chapter.courseId !== courseId) continue;
		const states = statesByCourse[chapter.courseId];
		chapters[chapter.chapterId] = deriveChapterProgress({
			chapter,
			states,
			tombstones,
		});
	}
	return {
		...(courseId ? { courseId } : {}),
		chapters,
	};
}
