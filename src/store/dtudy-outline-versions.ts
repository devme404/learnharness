import { randomUUID } from "node:crypto";
import {
	outlineSnapshotKey,
	snapshotCourseOutline,
	withOutlineContentGap,
	type CourseOutlineHistory,
	type CourseOutlineSnapshot,
	type CourseOutlineVersion,
} from "../core/dtudy-outline-versions.ts";
import type { CurriculumCoursesSnapshot } from "../core/ports.ts";

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function optionalString(value: unknown): boolean { return value === undefined || typeof value === "string"; }

function optionalDate(value: unknown): boolean {
	return value === undefined || (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

/** Reject unreadable or future-format history before any curriculum rewrite. */
export function readOutlineHistory(value: unknown): CourseOutlineHistory | undefined {
	if (value === undefined) return undefined;
	if (!record(value) || value.formatVersion !== 1 || !Array.isArray(value.versions) || !Array.isArray(value.retiredChapters)) throw new Error("Invalid or unsupported outline history");
	const versionIds = new Set<string>();
	for (const version of value.versions) {
		if (
			!record(version) || typeof version.versionId !== "string" || !version.versionId || versionIds.has(version.versionId) ||
			typeof version.courseId !== "string" || !version.courseId ||
			typeof version.createdAt !== "string" || !Number.isFinite(Date.parse(version.createdAt)) ||
			!["initial", "revision", "restore"].includes(String(version.kind)) ||
			!optionalString(version.title) || !optionalString(version.goal) || !optionalString(version.restoredFromVersionId) ||
			!Array.isArray(version.chapters)
		) throw new Error("Invalid outline version");
		versionIds.add(version.versionId);
		const chapterIds = new Set<string>();
		const orders = new Set<number>();
		for (const chapter of version.chapters) {
			if (
				!record(chapter) || typeof chapter.chapterId !== "string" || !chapter.chapterId || chapterIds.has(chapter.chapterId) ||
				typeof chapter.title !== "string" || !optionalString(chapter.groupTitle) ||
				typeof chapter.order !== "number" || !Number.isFinite(chapter.order) || orders.has(chapter.order) ||
				!strings(chapter.keyPoints)
			) throw new Error("Invalid outline version chapter");
			chapterIds.add(chapter.chapterId);
			orders.add(chapter.order);
		}
	}
	const retiredIds = new Set<string>();
	for (const chapter of value.retiredChapters) {
		if (
			!record(chapter) || typeof chapter.chapterId !== "string" || !chapter.chapterId || retiredIds.has(chapter.chapterId) ||
			typeof chapter.courseId !== "string" || !chapter.courseId || typeof chapter.title !== "string" ||
			typeof chapter.order !== "number" || !Number.isFinite(chapter.order) || !strings(chapter.nodeIds) ||
			!["skeleton", "queued", "materialized", "skipped"].includes(String(chapter.materializationStatus)) ||
			!optionalString(chapter.groupTitle) ||
			[chapter.keyPoints, chapter.outlineUnmappedKeyPoints, chapter.prerequisiteChapterIds, chapter.prerequisiteNodeIds].some((field) => field !== undefined && !strings(field)) ||
			[chapter.targetDate, chapter.completedAt, chapter.autoCompletionDismissedAt, chapter.externallyCoveredAt, chapter.lectureFollowAt, chapter.lectureCoverageRevertedAt].some((field) => !optionalDate(field)) ||
			(chapter.completionSource !== undefined && chapter.completionSource !== "manual" && chapter.completionSource !== "auto") ||
			(chapter.pinned !== undefined && typeof chapter.pinned !== "boolean") ||
			(chapter.estimatedMinutes !== undefined && (typeof chapter.estimatedMinutes !== "number" || !Number.isFinite(chapter.estimatedMinutes))) ||
			(chapter.sourceRange !== undefined && (!record(chapter.sourceRange) || typeof chapter.sourceRange.sourceId !== "string"))
		) throw new Error("Invalid retired outline chapter");
		retiredIds.add(chapter.chapterId);
	}
	return value as unknown as CourseOutlineHistory;
}

/** Compute outline revisions and retired records alongside the actual write.
 * The store publishes both in the same atomic courses.json replacement. */
export function extendOutlineHistory(previous: CurriculumCoursesSnapshot, next: CurriculumCoursesSnapshot, restoredFromVersionId?: string): CurriculumCoursesSnapshot {
	const history: CourseOutlineHistory = {
		formatVersion: 1,
		versions: [...(previous.outlineHistory?.versions ?? [])],
		retiredChapters: [...(previous.outlineHistory?.retiredChapters ?? [])],
	};
	const previousChapterById = new Map(previous.chapters.map((chapter) => [chapter.chapterId, chapter]));
	const chapters = next.chapters.map((chapter) => {
		const old = previousChapterById.get(chapter.chapterId);
		if (!old || JSON.stringify(old.keyPoints ?? []) === JSON.stringify(chapter.keyPoints ?? [])) return chapter;
		return withOutlineContentGap(old, chapter);
	});
	const currentIds = new Set(chapters.map((chapter) => chapter.chapterId));
	const archivedById = new Map(history.retiredChapters.map((chapter) => [chapter.chapterId, chapter]));
	for (const chapter of previous.chapters) {
		if (!currentIds.has(chapter.chapterId)) archivedById.set(chapter.chapterId, structuredClone(chapter));
	}
	history.retiredChapters = [...archivedById.values()];
	const lastVersionByCourse = new Map(history.versions.map((version) => [version.courseId, version]));
	const formerCourses = new Map(previous.courses.map((course) => [course.courseId, course]));
	const now = new Date().toISOString();
	function append(snapshot: CourseOutlineSnapshot, kind: CourseOutlineVersion["kind"]) {
		const version: CourseOutlineVersion = { ...snapshot, versionId: randomUUID(), createdAt: now, kind, ...(kind === "restore" && restoredFromVersionId ? { restoredFromVersionId } : {}) };
		history.versions.push(version);
		lastVersionByCourse.set(snapshot.courseId, version);
	}
	for (const course of next.courses) {
		const current = snapshotCourseOutline(course, chapters);
		const oldCourse = formerCourses.get(course.courseId);
		const before = oldCourse ? snapshotCourseOutline(oldCourse, previous.chapters) : undefined;
		if (before && outlineSnapshotKey(before) === outlineSnapshotKey(current)) continue;
		const latest = lastVersionByCourse.get(course.courseId);
		if (before && (!latest || outlineSnapshotKey(latest) !== outlineSnapshotKey(before))) append(before, latest ? "revision" : "initial");
		append(current, restoredFromVersionId ? "restore" : before || latest ? "revision" : "initial");
	}
	// Validate generated records too, before replacing the current file. This
	// prevents an inconsistent legacy snapshot from becoming unreadable history.
	readOutlineHistory(history);
	return {
		...next,
		chapters,
		...(history.versions.length || history.retiredChapters.length ? { outlineHistory: history } : {}),
	};
}
