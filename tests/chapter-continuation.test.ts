/**
 * Chapter continuation contracts (post-session manual completion).
 *
 * New, existing and imported courses may have no `currentChapterId` pointer.
 * Finishing a session never writes chapter completion or a pointer by itself:
 * manual completion works on the exact chapter without inventing a pointer,
 * advancing stays guarded by the live current pointer, a moved pointer is
 * never overwritten, and the last chapter clears the pointer without
 * archiving the course.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chapter-continuation-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { stores } = await import("../src/server/stores.ts");
const { CURRICULUM_FILES } = await import("../config.ts");
const {
	getCurriculumOverview,
	importCourseOutline,
	runCurriculumAction,
} = await import("../src/server/curriculum-service.ts");
const { parseCurriculumAction, CurriculumActionError } = await import(
	"../src/core/curriculum/actions.ts"
);
const { courseProgress } = await import("../src/core/curriculum/model.ts");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function resetCurriculum(): void {
	fs.rmSync(CURRICULUM_FILES.courses, { force: true });
	fs.rmSync(CURRICULUM_FILES.terms, { force: true });
	fs.rmSync(CURRICULUM_FILES.constraints, { force: true });
}

function overview() {
	return getCurriculumOverview();
}

async function act(body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const result = await runCurriculumAction(parseCurriculumAction(body));
	return result.value as Record<string, unknown>;
}

async function makeCourse(
	courseId: string,
	titles: string[] = ["One", "Two", "Three"],
): Promise<{ courseId: string; chapterIds: string[] }> {
	await act({ action: "createCourse", courseId, title: "Test Course" });
	const chapterIds: string[] = [];
	for (const title of titles) {
		const added = (await act({
			action: "addChapter",
			courseId,
			title,
		})) as { chapter: { chapterId: string } };
		chapterIds.push(added.chapter.chapterId);
	}
	return { courseId, chapterIds };
}

describe("manual chapter continuation", () => {
	it("new and imported courses start without a pointer and manual completion never invents one", async () => {
		resetCurriculum();
		const created = await makeCourse("course_created");
		const createdCourse = overview().courses.find((c) => c.courseId === created.courseId)!;
		assert.equal(createdCourse.currentChapterId, undefined);

		const imported = await importCourseOutline({
			courseTitle: "Imported Course",
			courseId: "course_imported",
			chapters: [
				{ title: "Alpha", keyPoints: [] },
				{ title: "Beta", keyPoints: [] },
				{ title: "Gamma", keyPoints: [] },
			],
			milestones: [],
		});
		assert.equal(imported.course.currentChapterId, undefined);
		const importedChapterIds = imported.chapters.map((chapter) => chapter.chapterId);
		assert.equal(importedChapterIds.length, 3);

		// Exact chapter completion works even though no pointer exists.
		await act({
			action: "completeChapter",
			courseId: imported.course.courseId,
			chapterId: importedChapterIds[1]!,
			completed: true,
		});
		const afterComplete = overview();
		const chapters = afterComplete.chapters.filter(
			(chapter) => chapter.courseId === imported.course.courseId,
		);
		assert.ok(chapters.find((chapter) => chapter.chapterId === importedChapterIds[1])!.completedAt);
		assert.equal(
			chapters.find((chapter) => chapter.chapterId === importedChapterIds[0])!.completedAt,
			undefined,
		);
		assert.equal(
			chapters.find((chapter) => chapter.chapterId === importedChapterIds[2])!.completedAt,
			undefined,
		);
		assert.equal(
			afterComplete.courses.find((course) => course.courseId === imported.course.courseId)!
				.currentChapterId,
			undefined,
			"manual completion leaves an absent pointer absent",
		);
		assert.deepEqual(courseProgress(afterComplete.chapters, imported.course.courseId), {
			completed: 1,
			total: 3,
		});

		// Advancing is guarded: without a matching pointer it rejects and changes nothing.
		await assert.rejects(
			act({
				action: "completeAndAdvance",
				courseId: imported.course.courseId,
				chapterId: importedChapterIds[1]!,
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError &&
				error.status === 409 &&
				error.code === "not_current_chapter",
		);
		const afterReject = overview();
		assert.equal(
			afterReject.courses.find((course) => course.courseId === imported.course.courseId)!
				.currentChapterId,
			undefined,
		);
		assert.deepEqual(courseProgress(afterReject.chapters, imported.course.courseId), {
			completed: 1,
			total: 3,
		});
	});

	it("does not override a moved pointer and only advances the chapter it still names", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse("course_stale_pointer");
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[0]! });
		// Another writer moves the pointer before this stale request lands.
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[1]! });

		await assert.rejects(
			act({
				action: "completeAndAdvance",
				courseId,
				chapterId: chapterIds[0]!,
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "not_current_chapter",
		);
		let course = overview().courses.find((c) => c.courseId === courseId)!;
		let chapters = overview().chapters.filter((chapter) => chapter.courseId === courseId);
		assert.equal(course.currentChapterId, chapterIds[1]);
		assert.equal(
			chapters.find((chapter) => chapter.chapterId === chapterIds[0])!.completedAt,
			undefined,
			"a rejected stale advance does not complete the old chapter",
		);

		// Manual completion of a non-current chapter is allowed and leaves the pointer alone.
		await act({
			action: "completeChapter",
			courseId,
			chapterId: chapterIds[0]!,
			completed: true,
		});
		course = overview().courses.find((c) => c.courseId === courseId)!;
		chapters = overview().chapters.filter((chapter) => chapter.chapterId === chapterIds[0]);
		assert.equal(course.currentChapterId, chapterIds[1]);
		assert.ok(chapters[0]!.completedAt);

		// The chapter still named by the pointer can advance exactly once.
		const advanced = (await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[1]!,
		})) as { currentChapterId: string | null };
		assert.equal(advanced.currentChapterId, chapterIds[2]);
		assert.equal(
			overview().chapters.find((chapter) => chapter.chapterId === chapterIds[1])!.completedAt !==
				undefined,
			true,
		);
	});

	it("conditional setCurrentChapter fills an absent pointer without overriding a moved one", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse("course_pointer_guard");

		// Expected-null guard succeeds while the pointer is absent.
		await act({
			action: "setCurrentChapter",
			courseId,
			chapterId: chapterIds[0]!,
			expectedCurrentChapterId: null,
		});
		let course = overview().courses.find((c) => c.courseId === courseId)!;
		assert.equal(course.currentChapterId, chapterIds[0]);

		// A stale absent-pointer write cannot overwrite the moved pointer.
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[1]! });
		await assert.rejects(
			act({
				action: "setCurrentChapter",
				courseId,
				chapterId: chapterIds[0]!,
				expectedCurrentChapterId: null,
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError &&
				error.status === 409 &&
				error.code === "stale_current_chapter",
		);
		course = overview().courses.find((c) => c.courseId === courseId)!;
		assert.equal(course.currentChapterId, chapterIds[1]);

		// Without the guard the existing explicit Courses override still works.
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[0]! });
		course = overview().courses.find((c) => c.courseId === courseId)!;
		assert.equal(course.currentChapterId, chapterIds[0]);
	});

	it("completing the last chapter clears the pointer without archiving the course", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse("course_last_chapter");
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[0]! });
		await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[0]!,
		});
		await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[1]!,
		});
		const last = (await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[2]!,
		})) as { currentChapterId: string | null };
		assert.equal(last.currentChapterId, null);
		const course = overview().courses.find((c) => c.courseId === courseId)!;
		assert.equal(course.currentChapterId, undefined);
		assert.equal(course.lifecycle, "active");
		assert.deepEqual(courseProgress(overview().chapters, courseId), {
			completed: 3,
			total: 3,
		});

		// A final chapter without any pointer can still be marked done manually.
		resetCurriculum();
		const second = await makeCourse("course_last_absent", ["Only one"]);
		await act({
			action: "completeChapter",
			courseId: second.courseId,
			chapterId: second.chapterIds[0]!,
			completed: true,
		});
		const absentState = overview();
		assert.equal(
			absentState.courses.find((c) => c.courseId === second.courseId)!.currentChapterId,
			undefined,
		);
		assert.deepEqual(courseProgress(absentState.chapters, second.courseId), {
			completed: 1,
			total: 1,
		});
	});
});
