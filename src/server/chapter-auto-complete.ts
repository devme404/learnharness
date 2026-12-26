/**
 * Background chapter auto-completion from demonstrated mastery.
 *
 * The epistemic ledger is the source of truth for what the learner has
 * personally demonstrated. Reconciliation re-reads the fresh curriculum, graph
 * and epistemic ledgers under the write lock, completes any active chapter
 * whose blocking nodes are all personally demonstrated with no active
 * misconceptions, and advances the current-chapter pointer when it pointed at
 * that chapter. Explicit personal completion, skipped chapters and chapters the
 * learner explicitly un-completed are never overwritten.
 */

import {
	assertValidCurriculumState,
	type AutoCompletedChapterInfo,
	deriveChapterProgress,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type {
	CurriculumStore,
	EpistemicStore,
	GraphStore,
	HypergraphStore,
} from "../core/ports.ts";
import {
	buildCourseScopedStates,
	readHypergraphData,
} from "./course-scoped-state.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export interface ReconcileAutoChapterCompletionOptions {
	courseId?: string;
	chapterId?: string;
	nowIso?: string;
}

export interface ChapterAutoCompleteDeps {
	curriculumStore?: CurriculumStore;
	graphStore?: HypergraphStore | GraphStore;
	epistemicStore?: EpistemicStore;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

export interface ChapterAutoCompleteResult {
	autoCompleted: AutoCompletedChapterInfo[];
}

function isNonEmpty(value: string | undefined): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

function isChapterCompleted(chapter: { completedAt?: string }): boolean {
	return isNonEmpty(chapter.completedAt);
}

export async function reconcileAutoChapterCompletion(
	options: ReconcileAutoChapterCompletionOptions = {},
	deps: ChapterAutoCompleteDeps = {},
): Promise<ChapterAutoCompleteResult> {
	const curriculumStore = deps.curriculumStore ?? stores.curriculumStore;
	const graphStore = deps.graphStore ?? stores.graphStore;
	const epistemicStore = deps.epistemicStore ?? stores.epistemicStore;
	const writeLock = deps.writeLock ?? withLedgerWriteLock;
	const nowIso = options.nowIso ?? new Date().toISOString();
	const parsedNow = Date.parse(nowIso);
	const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
	const courseIdFilter = options.courseId?.trim() || undefined;
	const chapterIdFilter = options.chapterId?.trim() || undefined;

	const { autoCompleted, changed } = await writeLock(() => {
		const state = curriculumStore.readState();
		const { nodes, crossEdges, tombstones } =
			readHypergraphData(graphStore);
		const events = epistemicStore.readEvents();
		const relevantCourses = courseIdFilter
			? state.courses.filter((course) => course.courseId === courseIdFilter)
			: state.courses.filter((course) => course.lifecycle === "active");
		const relevantCourseIds = new Set(
			relevantCourses.map((course) => course.courseId),
		);
		const statesByCourse = buildCourseScopedStates(
			nodes,
			state.chapters,
			relevantCourses,
			events,
			tombstones,
			crossEdges,
			nowMs,
		);

		const candidates = state.chapters
			.filter((chapter) => {
				if (!relevantCourseIds.has(chapter.courseId)) return false;
				if (chapterIdFilter && chapter.chapterId !== chapterIdFilter) {
					return false;
				}
				return true;
			})
			.sort(
				(a, b) =>
					a.courseId.localeCompare(b.courseId) ||
					a.order - b.order ||
					a.chapterId.localeCompare(b.chapterId),
			);

		const completedNow: AutoCompletedChapterInfo[] = [];

		for (const chapter of candidates) {
			if (isChapterCompleted(chapter)) continue;
			if (isNonEmpty(chapter.autoCompletionDismissedAt)) continue;
			if (chapter.materializationStatus === "skipped") continue;

			const progress = deriveChapterProgress({
				chapter,
				states: statesByCourse[chapter.courseId],
				tombstones,
				nodes,
				deferredNodeIds: state.deferredNodeIdsByCourse?.[chapter.courseId],
			});
			if (!progress.readyToMarkDone) continue;

			chapter.completedAt = nowIso;
			chapter.completionSource = "auto";

			const course = state.courses.find(
				(candidate) => candidate.courseId === chapter.courseId,
			);
			let nextChapterId: string | null = null;
			let nextChapterTitle: string | null = null;
			if (
				course &&
				(!course.currentChapterId ||
					course.currentChapterId === chapter.chapterId)
			) {
				const next = state.chapters
					.filter(
						(candidate) =>
							candidate.courseId === chapter.courseId &&
							candidate.order > chapter.order &&
							!isChapterCompleted(candidate) &&
							candidate.materializationStatus !== "skipped",
					)
					.sort(
						(a, b) =>
							a.order - b.order ||
							a.chapterId.localeCompare(b.chapterId),
					)[0];
				if (next) {
					course.currentChapterId = next.chapterId;
					nextChapterId = next.chapterId;
					nextChapterTitle = next.title;
				} else {
					delete course.currentChapterId;
				}
			}

			completedNow.push({
				courseId: chapter.courseId,
				chapterId: chapter.chapterId,
				chapterTitle: chapter.title,
				nextChapterId,
				nextChapterTitle,
			});
		}

		if (completedNow.length > 0) {
			assertValidCurriculumState(state);
			curriculumStore.writeCourses({
				courses: state.courses,
				chapters: state.chapters,
				milestones: state.milestones,
				deferredNodeIdsByCourse: state.deferredNodeIdsByCourse ?? {},
			});
		}
		return { autoCompleted: completedNow, changed: completedNow.length > 0 };
	});

	if (changed) {
		emit("curriculum-changed", {});
		emit("queue-changed", {});
	}

	return { autoCompleted };
}
