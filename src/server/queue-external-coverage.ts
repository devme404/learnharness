/**
 * External chapter lecture-decision and coverage confirmation service.
 */

import {
	buildExternalCoverageEvents,
	resolveTombstoneChain,
	type NaturalChapter,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import {
	dismissExternalCoverageChapter,
	restoreExternalCoverageChapter,
} from "./external-coverage-dismissals.ts";
import {
	QueueServiceError,
	resolveDeps,
	type QueueServiceDeps,
} from "./queue-service-types.ts";

export type LectureCoverageMode = "follow" | "confirm" | "skip";
export type LectureChoiceMode = LectureCoverageMode;
export type ExternalChapterAction = "confirm" | "follow" | "skip" | "defer";

export interface LectureChoice {
	courseId: string;
	chapterId: string;
	title: string;
	mode: LectureChoiceMode;
}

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

export interface ConfirmExternalChapterInput {
	chapterId: string;
	action?: ExternalChapterAction;
	exceptionNote?: string;
	nowIso?: string;
}

export interface ConfirmExternalChapterResult {
	ok: true;
	chapterId: string;
	courseId: string;
	action: ExternalChapterAction;
	updatedNodeIds: string[];
	appendedEvents: number;
	exceptionNote?: string;
}

/**
 * Records a learner's lecture decision for a natural chapter.
 *
 * `confirm` persists the chapter's first coverage moment and appends the
 * missing `external_sync` events for its resolved nodes. `follow` records
 * classroom attendance (`lectureFollowAt`) only: the chapter is still studied
 * normally, with no external grounding and no `external_sync` events. `skip`
 * hides only this chapter's pending prompt for the current Asia/Shanghai
 * learning day and clears an earlier coverage/follow choice; `defer` records
 * nothing while keeping the prompt open. Raw ledger history is never deleted:
 * old `external_sync` events of a reverted chapter are projected out of
 * effective planning instead.
 */
export async function confirmExternalChapter(
	input: ConfirmExternalChapterInput,
	deps: QueueServiceDeps = {},
): Promise<ConfirmExternalChapterResult> {
	if (!input.chapterId || input.chapterId.trim().length === 0) {
		throw new QueueServiceError("chapterId is required", 400, "invalid_chapter_id");
	}
	const action = input.action ?? "confirm";
	const { graphStore, epistemicStore, curriculumStore, writeLock } = resolveDeps(deps);

	const chapter = curriculumStore
		.readCourses()
		.chapters.find((ch) => ch.chapterId === input.chapterId);
	if (!chapter) {
		throw new QueueServiceError(
			`Chapter not found: ${input.chapterId}`,
			404,
			"chapter_not_found",
		);
	}

	const trimmedNote = input.exceptionNote?.trim() || undefined;
	const parsedNow = input.nowIso ? Date.parse(input.nowIso) : Number.NaN;
	const actionNowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
	const actionNowIso =
		input.nowIso && Number.isFinite(parsedNow)
			? input.nowIso
			: new Date(actionNowMs).toISOString();
	const hasTimestamp = (value: string | undefined): boolean =>
		typeof value === "string" && value.trim().length > 0;
	const readTombstones = () =>
		"readTombstones" in graphStore && typeof graphStore.readTombstones === "function"
			? graphStore.readTombstones()
			: [];

	if (action === "defer") {
		// Defer keeps the prompt open and records nothing: it is not coverage.
		return {
			ok: true,
			chapterId: chapter.chapterId,
			courseId: chapter.courseId,
			action,
			updatedNodeIds: [],
			appendedEvents: 0,
			...(trimmedNote ? { exceptionNote: trimmedNote } : {}),
		};
	}

	if (action === "skip") {
		// Legacy POST action name: suppress only today's prompt, never the chapter.
		// Clearing an earlier choice is an explicit revert; its raw external_sync
		// events stay in history and are ignored by the effective projection.
		let curriculumChanged = false;
		let revertedNodeIds: string[] = [];
		await writeLock(() => {
			dismissExternalCoverageChapter(chapter.chapterId, actionNowMs);
			const fresh = curriculumStore.readCourses();
			const freshChapter = fresh.chapters.find(
				(ch) => ch.chapterId === chapter.chapterId,
			);
			if (!freshChapter) return;
			const hadCovered = hasTimestamp(freshChapter.externallyCoveredAt);
			const hadFollow = hasTimestamp(freshChapter.lectureFollowAt);
			if (!hadCovered && !hadFollow) return;
			const nextChapter: NaturalChapter = { ...freshChapter };
			delete nextChapter.externallyCoveredAt;
			delete nextChapter.lectureFollowAt;
			nextChapter.lectureCoverageRevertedAt =
				freshChapter.lectureCoverageRevertedAt ?? actionNowIso;
			curriculumStore.writeCourses({
				...fresh,
				chapters: fresh.chapters.map((ch) =>
					ch.chapterId === freshChapter.chapterId ? nextChapter : ch,
				),
			});
			curriculumChanged = true;
			revertedNodeIds = [...freshChapter.nodeIds];
		});
		if (curriculumChanged) {
			const tombstones = readTombstones();
			const resolvedNodeIds = [
				...new Set(
					revertedNodeIds.map((nid) => resolveTombstoneChain(nid, tombstones)),
				),
			];
			emit("curriculum-changed", { courseId: chapter.courseId });
			emit("epistemic-changed", { nodeIds: resolvedNodeIds });
		}
		emit("queue-changed", { courseId: chapter.courseId });
		return {
			ok: true,
			chapterId: chapter.chapterId,
			courseId: chapter.courseId,
			action,
			updatedNodeIds: [],
			appendedEvents: 0,
			...(trimmedNote ? { exceptionNote: trimmedNote } : {}),
		};
	}

	if (action === "follow") {
		// Lecture taught, but the chapter is studied normally: record classroom
		// progress only, clear any earlier coverage claim, and never write
		// external mastery events or dismiss/skip the chapter.
		let curriculumChanged = false;
		let hadCoverage = false;
		let followNodeIds: string[] = [];
		await writeLock(() => {
			restoreExternalCoverageChapter(chapter.chapterId, actionNowMs);
			const fresh = curriculumStore.readCourses();
			const freshChapter = fresh.chapters.find(
				(ch) => ch.chapterId === chapter.chapterId,
			);
			if (!freshChapter) {
				throw new QueueServiceError(
					`Chapter not found: ${input.chapterId}`,
					404,
					"chapter_not_found",
				);
			}
			const covered = hasTimestamp(freshChapter.externallyCoveredAt);
			const followed = hasTimestamp(freshChapter.lectureFollowAt);
			const reverted = hasTimestamp(freshChapter.lectureCoverageRevertedAt);
			const followAtIso =
				followed && freshChapter.lectureFollowAt
					? freshChapter.lectureFollowAt
					: actionNowIso;
			if (!followed || covered || reverted) {
				const nextChapter: NaturalChapter = {
					...freshChapter,
					lectureFollowAt: followAtIso,
				};
				delete nextChapter.externallyCoveredAt;
				delete nextChapter.lectureCoverageRevertedAt;
				curriculumStore.writeCourses({
					...fresh,
					chapters: fresh.chapters.map((ch) =>
						ch.chapterId === freshChapter.chapterId ? nextChapter : ch,
					),
				});
				curriculumChanged = true;
				hadCoverage = covered;
				followNodeIds = [...freshChapter.nodeIds];
			}
		});
		if (curriculumChanged) {
			emit("curriculum-changed", { courseId: chapter.courseId });
			if (hadCoverage) {
				const tombstones = readTombstones();
				const resolvedNodeIds = [
					...new Set(
						followNodeIds.map((nid) => resolveTombstoneChain(nid, tombstones)),
					),
				];
				emit("epistemic-changed", { nodeIds: resolvedNodeIds });
			}
		}
		emit("queue-changed", { courseId: chapter.courseId });
		return {
			ok: true,
			chapterId: chapter.chapterId,
			courseId: chapter.courseId,
			action,
			updatedNodeIds: [],
			appendedEvents: 0,
			...(trimmedNote ? { exceptionNote: trimmedNote } : {}),
		};
	}

	const tombstones = readTombstones();
	let coveredAtIso = "";
	const appendedEvents = await writeLock(() => {
		restoreExternalCoverageChapter(chapter.chapterId, actionNowMs);
		const fresh = curriculumStore.readCourses();
		const freshChapter = fresh.chapters.find((ch) => ch.chapterId === chapter.chapterId);
		if (!freshChapter) {
			throw new QueueServiceError(
				`Chapter not found: ${input.chapterId}`,
				404,
				"chapter_not_found",
			);
		}
		const hadFollow = hasTimestamp(freshChapter.lectureFollowAt);
		const hadRevert = hasTimestamp(freshChapter.lectureCoverageRevertedAt);
		// The first confirmation owns the chapter's coverage moment; retries and
		// later materialization reuse it so the event identities stay stable.
		coveredAtIso =
			hasTimestamp(freshChapter.externallyCoveredAt) && !hadFollow
				? freshChapter.externallyCoveredAt!
				: actionNowIso;
		if (
			freshChapter.externallyCoveredAt !== coveredAtIso ||
			hadFollow ||
			hadRevert
		) {
			const nextChapter: NaturalChapter = {
				...freshChapter,
				externallyCoveredAt: coveredAtIso,
			};
			delete nextChapter.lectureFollowAt;
			delete nextChapter.lectureCoverageRevertedAt;
			curriculumStore.writeCourses({
				...fresh,
				chapters: fresh.chapters.map((ch) =>
					ch.chapterId === freshChapter.chapterId ? nextChapter : ch,
				),
			});
		}
		const existingEventIds = new Set(epistemicStore.readEvents().map((event) => event.eventId));
		const events = buildExternalCoverageEvents({
			chapter: freshChapter,
			coveredAtIso,
			existingEventIds,
			tombstones,
			...(trimmedNote ? { note: trimmedNote } : {}),
		});
		if (events.length === 0) return 0;
		return epistemicStore.appendEvents(events);
	});

	const resolvedNodeIds = [
		...new Set(chapter.nodeIds.map((nid) => resolveTombstoneChain(nid, tombstones))),
	];
	emit("curriculum-changed", { courseId: chapter.courseId });
	emit("epistemic-changed", { nodeIds: resolvedNodeIds });
	emit("queue-changed", { courseId: chapter.courseId });

	return {
		ok: true,
		chapterId: chapter.chapterId,
		courseId: chapter.courseId,
		action,
		updatedNodeIds: resolvedNodeIds,
		appendedEvents,
		...(trimmedNote ? { exceptionNote: trimmedNote } : {}),
	};
}
