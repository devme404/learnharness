import { createHash } from "node:crypto";
import {
	assertValidCurriculumState,
	compareCourseOutlines,
	outlineSnapshotKey,
	researchLinkedChapterIds,
	resolveTombstoneChain,
	snapshotCourseOutline,
	withOutlineContentGap,
	type NaturalChapter,
	type OutlineRestorePreview,
	type OutlineVersionChapter,
	type OutlineVersionList,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import { curriculumBaselineDigest } from "./curriculum-service.ts";
import { OutlineImprovementError } from "./dtudy-outline-improvement.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export function getOutlineVersions(courseId: string): OutlineVersionList {
	const snapshot = stores.curriculumStore.readCourses();
	const course = snapshot.courses.find((entry) => entry.courseId === courseId);
	if (!course) throw new OutlineImprovementError("Course not found.", 404);
	return {
		current: snapshotCourseOutline(course, snapshot.chapters),
		versions: (snapshot.outlineHistory?.versions ?? []).filter((entry) => entry.courseId === courseId).reverse(),
	};
}

/** Learning state, linked milestones, prerequisites, current pointer and
 * conversations make a later chapter unsafe to remove during a rollback. */
function hasProtectedLearning(chapter: NaturalChapter, referenced: Set<string>): boolean {
	return referenced.has(chapter.chapterId) ||
		chapter.nodeIds.length > 0 ||
		Boolean(chapter.completedAt || chapter.externallyCoveredAt || chapter.lectureFollowAt || chapter.sourceRange || chapter.pinned || chapter.autoCompletionDismissedAt || chapter.lectureCoverageRevertedAt) ||
		Boolean(chapter.prerequisiteChapterIds?.length || chapter.prerequisiteNodeIds?.length || chapter.outlineUnmappedKeyPoints?.length) ||
		chapter.materializationStatus !== "skeleton";
}

function applyOutlineFields(base: NaturalChapter, entry: OutlineVersionChapter, order: number): NaturalChapter {
	const next = { ...base, order, title: entry.title };
	if (entry.groupTitle) next.groupTitle = entry.groupTitle;
	else delete next.groupTitle;
	if (entry.keyPoints.length) next.keyPoints = [...entry.keyPoints];
	else delete next.keyPoints;
	return withOutlineContentGap(base, next);
}

/** Called only inside the ledger lock, including when recomputing on apply. */
function planRestore(courseId: string, versionId: string) {
	const state = stores.curriculumStore.readState();
	const snapshot = stores.curriculumStore.readCourses();
	const course = state.courses.find((entry) => entry.courseId === courseId);
	if (!course) throw new OutlineImprovementError("Course not found.", 404);
	const version = snapshot.outlineHistory?.versions.find((entry) => entry.courseId === courseId && entry.versionId === versionId);
	if (!version) throw new OutlineImprovementError("Outline version not found.", 404);
	const current = state.chapters.filter((chapter) => chapter.courseId === courseId).sort((a, b) => a.order - b.order);
	const currentById = new Map(current.map((chapter) => [chapter.chapterId, chapter]));
	const versionIds = new Set(version.chapters.map((chapter) => chapter.chapterId));
	const retired = new Map((snapshot.outlineHistory?.retiredChapters ?? []).filter((chapter) => chapter.courseId === courseId).map((chapter) => [chapter.chapterId, chapter]));
	const referenced = new Set<string>([
		...researchLinkedChapterIds(snapshot.researchProfiles?.find((profile) => profile.courseId === courseId)),
		...state.courses.flatMap((entry) => entry.currentChapterId ? [entry.currentChapterId] : []),
		...state.milestones.flatMap((milestone) => milestone.chapterIds),
		...state.chapters.flatMap((chapter) => chapter.prerequisiteChapterIds ?? []),
		...version.chapters.flatMap((chapter) => currentById.has(chapter.chapterId) ? [] : retired.get(chapter.chapterId)?.prerequisiteChapterIds ?? []),
		...stores.chatStore.listChats().flatMap((chat) => chat.learningContext?.courseId === courseId && chat.learningContext.chapterId ? [chat.learningContext.chapterId] : []),
	]);
	const protectedChapters = current.filter((chapter) => !versionIds.has(chapter.chapterId) && hasProtectedLearning(chapter, referenced));
	const orderedVersion = [...version.chapters].sort((a, b) => a.order - b.order);
	const lastVersionOrder = orderedVersion.at(-1)?.order ?? ((current[0]?.order ?? 1) - 1);
	const revivedChapterIds: string[] = [];
	const tombstones = stores.graphStore.readTombstones();
	const graphIds = new Set(stores.graphStore.readNodes().map((node) => node.id));
	const planned = orderedVersion.map((entry) => {
		const existing = currentById.get(entry.chapterId);
		if (existing) return applyOutlineFields(existing, entry, entry.order);
		if (state.chapters.some((chapter) => chapter.chapterId === entry.chapterId)) throw new OutlineImprovementError("A historical chapter identity is now owned by another course.", 409);
		revivedChapterIds.push(entry.chapterId);
		const archived = retired.get(entry.chapterId);
		const base: NaturalChapter = archived ? { ...archived } : { chapterId: entry.chapterId, courseId, title: entry.title, order: entry.order, materializationStatus: "skeleton", nodeIds: [] };
		const historicalNodeIds = [...new Set(base.nodeIds.map((id) => resolveTombstoneChain(id, tombstones)))];
		const nodeIds = historicalNodeIds.filter((id) => graphIds.has(id));
		const restored = applyOutlineFields({ ...base, nodeIds }, entry, entry.order);
		const emptyMaterialization = !nodeIds.length && restored.materializationStatus === "materialized";
		if (emptyMaterialization) {
			restored.materializationStatus = "skeleton";
		}
		if ((emptyMaterialization || nodeIds.length < historicalNodeIds.length) && restored.keyPoints?.length) restored.outlineUnmappedKeyPoints = [...restored.keyPoints];
		return restored;
	});
	for (const [index, chapter] of protectedChapters.entries()) planned.push({ ...chapter, order: lastVersionOrder + index + 1 });
	const survivingIds = new Set([...state.chapters.filter((chapter) => chapter.courseId !== courseId), ...planned].map((chapter) => chapter.chapterId));
	// A revived chapter can have references to other chapters deleted after it.
	// Never recreate those unrelated records or rewind later course links.
	for (const chapter of planned) {
		if (!revivedChapterIds.includes(chapter.chapterId) || !chapter.prerequisiteChapterIds) continue;
		const valid = chapter.prerequisiteChapterIds.filter((id) => survivingIds.has(id));
		if (valid.length) chapter.prerequisiteChapterIds = valid;
		else delete chapter.prerequisiteChapterIds;
	}
	const restoredCourse = { ...course };
	if (version.title !== undefined) restoredCourse.title = version.title;
	else delete restoredCourse.title;
	if (version.goal !== undefined) restoredCourse.goal = version.goal;
	else delete restoredCourse.goal;
	const before = snapshotCourseOutline(course, current);
	const after = snapshotCourseOutline(restoredCourse, planned);
	const difference = compareCourseOutlines(before, after);
	const previewToken = createHash("sha256").update(JSON.stringify([
		curriculumBaselineDigest(state, courseId), versionId, planned, restoredCourse, protectedChapters.map((chapter) => chapter.chapterId),
	])).digest("hex");
	const pendingContent = planned.flatMap((chapter) => chapter.outlineUnmappedKeyPoints?.length ? [{ chapterId: chapter.chapterId, title: chapter.title, keyPoints: chapter.outlineUnmappedKeyPoints }] : []);
	const preview: OutlineRestorePreview = { versionId, previewToken, before, after, difference, protectedChapters: before.chapters.filter((chapter) => protectedChapters.some((entry) => entry.chapterId === chapter.chapterId)), revivedChapterIds, pendingContent };
	const next = { ...state, courses: state.courses.map((entry) => entry.courseId === courseId ? restoredCourse : entry), chapters: [...state.chapters.filter((chapter) => chapter.courseId !== courseId), ...planned] };
	assertValidCurriculumState(next);
	return { preview, next };
}

export async function previewOutlineRestore(courseId: string, versionId: string): Promise<OutlineRestorePreview> {
	return withLedgerWriteLock(() => planRestore(courseId, versionId).preview);
}

export async function restoreOutlineVersion(courseId: string, versionId: string, previewToken: string): Promise<OutlineRestorePreview> {
	const { preview, changed } = await withLedgerWriteLock(() => {
		const { preview, next } = planRestore(courseId, versionId);
		if (preview.previewToken !== previewToken) throw new OutlineImprovementError("The outline or learning state changed. Review a fresh restore preview.", 409);
		const changed = outlineSnapshotKey(preview.before) !== outlineSnapshotKey(preview.after);
		if (changed) stores.curriculumStore.writeCourses({ courses: next.courses, chapters: next.chapters, milestones: next.milestones, deferredNodeIdsByCourse: next.deferredNodeIdsByCourse }, { restoredFromVersionId: versionId });
		return { preview, changed };
	});
	if (changed) {
		emit("curriculum-changed", {});
		emit("queue-changed", {});
	}
	return preview;
}
