import type { CourseScope, NaturalChapter } from "./contracts.ts";

/** Only editable outline content is versioned. Learning state is retained
 * independently and is never rolled back to a historical snapshot. */
export interface OutlineVersionChapter {
	chapterId: string;
	order: number;
	title: string;
	groupTitle?: string;
	keyPoints: string[];
}

export interface CourseOutlineSnapshot {
	courseId: string;
	title?: string;
	goal?: string;
	chapters: OutlineVersionChapter[];
}

export interface CourseOutlineVersion extends CourseOutlineSnapshot {
	versionId: string;
	createdAt: string;
	kind: "initial" | "revision" | "restore";
	restoredFromVersionId?: string;
}

export interface CourseOutlineHistory {
	formatVersion: 1;
	versions: CourseOutlineVersion[];
	/** The latest live record for a removed chapter. Used only when reviving
	 * the same ID. No saved conversations or epistemic events are copied. */
	retiredChapters: NaturalChapter[];
}

export interface OutlineVersionList {
	current: CourseOutlineSnapshot;
	versions: CourseOutlineVersion[];
}

export function snapshotCourseOutline(course: CourseScope, chapters: readonly NaturalChapter[]): CourseOutlineSnapshot {
	return {
		courseId: course.courseId,
		...(course.title !== undefined ? { title: course.title } : {}),
		...(course.goal !== undefined ? { goal: course.goal } : {}),
		chapters: chapters.filter((chapter) => chapter.courseId === course.courseId)
			.sort((a, b) => a.order - b.order || a.chapterId.localeCompare(b.chapterId))
			.map((chapter) => ({ chapterId: chapter.chapterId, order: chapter.order, title: chapter.title, ...(chapter.groupTitle ? { groupTitle: chapter.groupTitle } : {}), keyPoints: [...(chapter.keyPoints ?? [])] })),
	};
}

/** A version record may also carry metadata, but only these fields are compared. */
export function outlineSnapshotKey(snapshot: CourseOutlineSnapshot): string {
	return JSON.stringify([snapshot.courseId, snapshot.title ?? null, snapshot.goal ?? null, snapshot.chapters]);
}

export interface OutlineChapterDifference {
	chapterId: string;
	before: OutlineVersionChapter;
	after: OutlineVersionChapter;
	changes: ("title" | "module" | "order" | "keyPoints")[];
	addedKeyPoints: string[];
	removedKeyPoints: string[];
}

export interface CourseOutlineDifference {
	added: OutlineVersionChapter[];
	removed: OutlineVersionChapter[];
	changed: OutlineChapterDifference[];
	titleChanged: boolean;
	goalChanged: boolean;
}

export function compareCourseOutlines(before: CourseOutlineSnapshot, after: CourseOutlineSnapshot): CourseOutlineDifference {
	const beforeById = new Map(before.chapters.map((chapter) => [chapter.chapterId, chapter]));
	const afterById = new Map(after.chapters.map((chapter) => [chapter.chapterId, chapter]));
	const changed: OutlineChapterDifference[] = [];
	for (const chapter of after.chapters) {
		const original = beforeById.get(chapter.chapterId);
		if (!original) continue;
		const changes: OutlineChapterDifference["changes"] = [];
		if (original.title !== chapter.title) changes.push("title");
		if (original.groupTitle !== chapter.groupTitle) changes.push("module");
		if (original.order !== chapter.order) changes.push("order");
		if (JSON.stringify(original.keyPoints) !== JSON.stringify(chapter.keyPoints)) changes.push("keyPoints");
		if (!changes.length) continue;
		changed.push({ chapterId: chapter.chapterId, before: original, after: chapter, changes, addedKeyPoints: addedOutlinePoints(original.keyPoints, chapter.keyPoints), removedKeyPoints: addedOutlinePoints(chapter.keyPoints, original.keyPoints) });
	}
	return {
		added: after.chapters.filter((chapter) => !beforeById.has(chapter.chapterId)),
		removed: before.chapters.filter((chapter) => !afterById.has(chapter.chapterId)),
		changed,
		titleChanged: before.title !== after.title,
		goalChanged: before.goal !== after.goal,
	};
}

function pointKey(point: string): string { return point.trim().replace(/\s+/g, " "); }

export function addedOutlinePoints(before: readonly string[], after: readonly string[]): string[] {
	const previous = new Set(before.map(pointKey));
	return [...new Map(after.filter((point) => !previous.has(pointKey(point))).map((point) => [pointKey(point), point])).values()];
}

/** A new outline point may have no matching graph concept yet. Preserve the
 * existing learning record, but do not claim its old evidence covers the new
 * content until it has been through the extraction workflow. */
export function withOutlineContentGap(previous: NaturalChapter, next: NaturalChapter): NaturalChapter {
	const added = addedOutlinePoints(previous.keyPoints ?? [], next.keyPoints ?? []);
	const isLearned = previous.nodeIds.length > 0 || previous.materializationStatus === "materialized" || Boolean(previous.completedAt || previous.externallyCoveredAt);
	if (!isLearned && !previous.outlineUnmappedKeyPoints?.length) return next;
	const pending = new Set([...(previous.outlineUnmappedKeyPoints ?? []).map(pointKey), ...added.map(pointKey)]);
	const outstanding = (next.keyPoints ?? []).filter((point) => pending.has(pointKey(point)));
	const result = { ...next };
	if (outstanding.length) result.outlineUnmappedKeyPoints = outstanding;
	else delete result.outlineUnmappedKeyPoints;
	return result;
}

/** A successful extraction can clear only pending outline points explicitly
 * included in its source. This records mapping work, never mastery evidence. */
export function afterOutlinePointExtraction(chapter: NaturalChapter, sourceText: string, mappedConcept: boolean): NaturalChapter {
	if (!mappedConcept || !chapter.outlineUnmappedKeyPoints?.length) return chapter;
	const lines = new Set(sourceText.split(/\r?\n/).map((line) => pointKey(line.replace(/^\s*[-*+·•]\s+/, ""))));
	const remaining = chapter.outlineUnmappedKeyPoints.filter((point) => !lines.has(pointKey(point)));
	const result = { ...chapter };
	if (remaining.length) result.outlineUnmappedKeyPoints = remaining;
	else delete result.outlineUnmappedKeyPoints;
	return result;
}

export interface OutlineRestorePreview {
	versionId: string;
	previewToken: string;
	before: CourseOutlineSnapshot;
	after: CourseOutlineSnapshot;
	difference: CourseOutlineDifference;
	/** Later or linked chapters deliberately retained for learning continuity. */
	protectedChapters: OutlineVersionChapter[];
	revivedChapterIds: string[];
	pendingContent: { chapterId: string; title: string; keyPoints: string[] }[];
}
