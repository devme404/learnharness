/**
 * Curriculum write actions (D1).
 *
 * Every browser mutation is one named action applied inside the ledger write
 * lock. These tests cover each action, the persistence guarantees (atomic file
 * writes, strict reads), and the product rules the actions encode: personal
 * completion is `completedAt` only, undated chapters are not scheduled, and
 * retiring an outline member clears every active reference to it.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-curriculum-actions-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { stores } = await import("../src/server/stores.ts");
const { CURRICULUM_FILES } = await import("../config.ts");
const {
	getCurriculumOverview,
	runCurriculumAction,
	curriculumBaselineDigest,
} = await import("../src/server/curriculum-service.ts");
const { parseCurriculumAction, CurriculumActionError } = await import(
	"../src/core/curriculum/actions.ts"
);
const { courseProgress, resolveCurrentChapter } = await import(
	"../src/core/curriculum/model.ts"
);
const { materializeNaturalChapter } = await import(
	"../src/agent/consolidation/chapter-materialize.ts"
);
const { confirmExternalChapter } = await import("../src/server/queue-service.ts");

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
	options: { termId?: string; withDates?: boolean } = {},
): Promise<{ courseId: string; chapterIds: string[] }> {
	const termId = options.termId;
	const course = (await act({
		action: "createCourse",
		courseId: `course_${Math.random().toString(36).slice(2, 8)}`,
		title: "Test Course",
		...(termId ? { termId } : {}),
	})) as { course: { courseId: string } };
	const chapterIds: string[] = [];
	for (const [idx, title] of ["One", "Two", "Three"].entries()) {
		const added = (await act({
			action: "addChapter",
			courseId: course.course.courseId,
			title,
			...(options.withDates ? { targetDate: `2030-01-0${idx + 1}` } : {}),
		})) as { chapter: { chapterId: string } };
		chapterIds.push(added.chapter.chapterId);
	}
	return { courseId: course.course.courseId, chapterIds };
}

describe("createTerm / createCourse", () => {
	it("creates the first term active, reuses an identical term, and validates the window", async () => {
		resetCurriculum();
		const first = (await act({
			action: "createTerm",
			name: "Fall 2026",
			startDate: "2026-09-01",
			endDate: "2026-12-30",
		})) as { term: { termId: string; active: boolean }; reused: boolean };
		assert.equal(first.term.active, true);
		assert.equal(first.reused, false);

		const again = (await act({
			action: "createTerm",
			name: "Fall 2026",
			startDate: "2026-09-01",
			endDate: "2026-12-30",
		})) as { term: { termId: string }; reused: boolean };
		assert.equal(again.reused, true);
		assert.equal(again.term.termId, first.term.termId);
		assert.equal(overview().terms.length, 1);

		const second = (await act({
			action: "createTerm",
			name: "Spring 2027",
			startDate: "2027-01-01",
			endDate: "2027-05-01",
		})) as { term: { active: boolean } };
		assert.equal(second.term.active, false);
		assert.equal(overview().terms.length, 2);

		await assert.rejects(
			act({
				action: "createTerm",
				name: "Backwards",
				startDate: "2027-05-01",
				endDate: "2027-01-01",
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "invalid_term_window",
		);
	});

	it("creates a course with defaults, rejects duplicates and validates references", async () => {
		resetCurriculum();
		const term = (await act({
			action: "createTerm",
			name: "Term A",
			startDate: "2027-01-01",
			endDate: "2027-06-01",
		})) as { term: { termId: string } };

		const created = (await act({
			action: "createCourse",
			courseId: "course_a",
			title: "Algorithms",
			termId: term.term.termId,
			goal: "Pass the exam",
			canvasCourseId: "93085",
		})) as { course: Record<string, unknown> };
		assert.equal(created.course.lifecycle, "active");
		assert.deepEqual(created.course.assessmentProfile, { formats: [] });
		assert.equal(created.course.goal, "Pass the exam");

		await assert.rejects(
			act({ action: "createCourse", courseId: "course_a", title: "Duplicate" }),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.status === 409,
		);
		await assert.rejects(
			act({ action: "createCourse", title: "Ghost term", termId: "term_missing" }),
			(error: unknown) => error instanceof CurriculumActionError && error.status === 404,
		);
		await assert.rejects(
			act({ action: "createCourse", title: "Canvas clash", canvasCourseId: "93085" }),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "canvas_course_conflict",
		);
		await assert.rejects(
			act({ action: "createCourse", title: "Bad canvas", canvasCourseId: "MATH1207" }),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "invalid_canvas_course_id",
		);
		await assert.rejects(act({ action: "createCourse", title: "   " }));
	});

	it("clears optional course fields on explicit null and reuses existing lifecycle rules", async () => {
		resetCurriculum();
		await act({ action: "createCourse", courseId: "course_b", title: "Geometry" });
		await act({
			action: "updateCourse",
			courseId: "course_b",
			goal: "Goal",
			canvasCourseId: "4277",
			materialDirectory: "/tmp/materials",
		});
		let course = overview().courses.find((c) => c.courseId === "course_b")!;
		assert.equal(course.goal, "Goal");
		assert.equal(course.canvasCourseId, "4277");

		await act({
			action: "updateCourse",
			courseId: "course_b",
			goal: null,
			canvasCourseId: null,
			materialDirectory: null,
		});
		course = overview().courses.find((c) => c.courseId === "course_b")!;
		assert.equal(course.goal, undefined);
		assert.equal(course.canvasCourseId, undefined);
		assert.equal(course.materialDirectory, undefined);
		assert.equal(course.title, "Geometry");

		await act({ action: "updateCourse", courseId: "course_b", lifecycle: "archived" });
		assert.equal(
			overview().courses.find((c) => c.courseId === "course_b")!.lifecycle,
			"archived",
		);
	});
});

describe("chapters", () => {
	it("appends undated chapters as skeletons and edits only whitelisted fields", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		const chapters = overview().chapters.filter((chapter) => chapter.courseId === courseId);
		assert.equal(chapters.length, 3);
		assert.deepEqual(
			chapters.map((chapter) => chapter.order),
			[1, 2, 3],
		);
		assert.ok(chapters.every((chapter) => chapter.materializationStatus === "skeleton"));
		assert.ok(chapters.every((chapter) => chapter.nodeIds.length === 0));
		assert.ok(chapters.every((chapter) => chapter.targetDate === undefined));

		await act({
			action: "editChapter",
			courseId,
			chapterId: chapterIds[0]!,
			title: "Renamed",
			groupTitle: "Module 1",
			keyPoints: ["a", "b"],
			targetDate: "2031-02-03",
		});
		const edited = overview().chapters.find((ch) => ch.chapterId === chapterIds[0]!)!;
		assert.equal(edited.title, "Renamed");
		assert.equal(edited.groupTitle, "Module 1");
		assert.deepEqual(edited.keyPoints, ["a", "b"]);
		assert.equal(edited.targetDate, "2031-02-03");

		await act({
			action: "editChapter",
			courseId,
			chapterId: chapterIds[0]!,
			groupTitle: null,
			keyPoints: null,
			targetDate: null,
		});
		const cleared = overview().chapters.find((ch) => ch.chapterId === chapterIds[0]!)!;
		assert.equal(cleared.groupTitle, undefined);
		assert.equal(cleared.keyPoints, undefined);
		assert.equal(cleared.targetDate, undefined);
		assert.equal(cleared.title, "Renamed");
	});

	it("rejects cross-course chapters and unknown ids", async () => {
		resetCurriculum();
		const a = await makeCourse();
		const b = await makeCourse();
		await assert.rejects(
			act({
				action: "editChapter",
				courseId: b.courseId,
				chapterId: a.chapterIds[0]!,
				title: "Cross",
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "chapter_course_mismatch",
		);
		await assert.rejects(
			act({ action: "completeChapter", courseId: a.courseId, chapterId: "ch_missing", completed: true }),
			(error: unknown) => error instanceof CurriculumActionError && error.status === 404,
		);
	});

	it("reorders within a full permutation and moves a chapter across groups", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		const reversed = [...chapterIds].reverse();
		await act({
			action: "reorderChapters",
			courseId,
			chapterIds: reversed,
			movedChapterId: reversed[0],
			groupTitle: "Group X",
		});
		const chapters = overview()
			.chapters.filter((chapter) => chapter.courseId === courseId)
			.sort((x, y) => x.order - y.order);
		assert.deepEqual(
			chapters.map((chapter) => chapter.chapterId),
			reversed,
		);
		assert.deepEqual(
			chapters.map((chapter) => chapter.order),
			[1, 2, 3],
		);
		assert.equal(chapters[0]!.groupTitle, "Group X");

		await assert.rejects(
			act({ action: "reorderChapters", courseId, chapterIds: [chapterIds[0]!] }),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "invalid_chapter_order",
		);
		await assert.rejects(
			act({
				action: "reorderChapters",
				courseId,
				chapterIds: [chapterIds[0]!, chapterIds[0]!, chapterIds[1]!],
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "invalid_chapter_order",
		);
	});
});

describe("progress and the current-chapter pointer", () => {
	it("tracks personal completion only and never infers it", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse({ withDates: true });
		let progress = courseProgress(overview().chapters, courseId);
		assert.deepEqual(progress, { completed: 0, total: 3 });

		await act({
			action: "completeChapter",
			courseId,
			chapterId: chapterIds[0]!,
			completed: true,
		});
		progress = courseProgress(overview().chapters, courseId);
		assert.deepEqual(progress, { completed: 1, total: 3 });

		const firstCompletedAt = overview().chapters.find(
			(ch) => ch.chapterId === chapterIds[0]!,
		)!.completedAt;
		assert.ok(firstCompletedAt);
		await act({
			action: "completeChapter",
			courseId,
			chapterId: chapterIds[0]!,
			completed: true,
		});
		assert.equal(
			overview().chapters.find((ch) => ch.chapterId === chapterIds[0]!)!.completedAt,
			firstCompletedAt,
		);

		await act({
			action: "completeChapter",
			courseId,
			chapterId: chapterIds[0]!,
			completed: false,
		});
		progress = courseProgress(overview().chapters, courseId);
		assert.deepEqual(progress, { completed: 0, total: 3 });
	});

	it("refuses to point at a completed chapter and clears the pointer on completion", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		await act({
			action: "setCurrentChapter",
			courseId,
			chapterId: chapterIds[1]!,
		});
		let course = overview().courses.find((c) => c.courseId === courseId)!;
		assert.equal(course.currentChapterId, chapterIds[1]);

		await act({
			action: "completeChapter",
			courseId,
			chapterId: chapterIds[1]!,
			completed: true,
		});
		course = overview().courses.find((c) => c.courseId === courseId)!;
		assert.equal(course.currentChapterId, undefined);

		await assert.rejects(
			act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[1]! }),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "chapter_completed",
		);

		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[2]! });
		await act({ action: "setCurrentChapter", courseId, chapterId: null });
		course = overview().courses.find((c) => c.courseId === courseId)!;
		assert.equal(course.currentChapterId, undefined);
	});

	it("completes and advances exactly once per current chapter", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[0]! });

		const first = (await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[0]!,
		})) as { currentChapterId: string | null };
		assert.equal(first.currentChapterId, chapterIds[1]);

		await assert.rejects(
			act({ action: "completeAndAdvance", courseId, chapterId: chapterIds[0]! }),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "not_current_chapter",
		);

		const second = (await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[1]!,
		})) as { currentChapterId: string | null };
		assert.equal(second.currentChapterId, chapterIds[2]);

		const last = (await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[2]!,
		})) as { currentChapterId: string | null };
		assert.equal(last.currentChapterId, null);
		assert.deepEqual(courseProgress(overview().chapters, courseId), {
			completed: 3,
			total: 3,
		});
		// Finishing the outline does not archive the course.
		assert.equal(
			overview().courses.find((c) => c.courseId === courseId)!.lifecycle,
			"active",
		);
	});

	it("skips completed chapters when advancing and never wraps around", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		await act({
			action: "completeChapter",
			courseId,
			chapterId: chapterIds[1]!,
			completed: true,
		});
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[0]! });
		const result = (await act({
			action: "completeAndAdvance",
			courseId,
			chapterId: chapterIds[0]!,
		})) as { currentChapterId: string | null };
		assert.equal(result.currentChapterId, chapterIds[2]);
	});

	it("resolves the pointer lazily without rewriting it on read", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[0]! });
		const state = stores.curriculumStore.readState();
		const course = state.courses.find((c) => c.courseId === courseId)!;
		assert.equal(resolveCurrentChapter(course, state.chapters)?.chapterId, chapterIds[0]);
		// A pointer at a completed chapter resolves to null, not to a neighbour.
		const chapters = state.chapters.map((chapter) =>
			chapter.chapterId === chapterIds[0]
				? { ...chapter, completedAt: "2026-12-13T00:00:00.000Z" }
				: chapter,
		);
		assert.equal(resolveCurrentChapter(course, chapters), null);
	});
});

describe("deleteChapter", () => {
	it("removes the outline member and every active reference", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[1]! });
		const state = stores.curriculumStore.readState();
		stores.curriculumStore.writeCourses({
			...state,
			milestones: [
				{
					milestoneId: "ms_keep",
					courseId,
					title: "Final",
					kind: "exam",
					dueDate: "2027-06-01",
					chapterIds: [chapterIds[1]!, chapterIds[2]!],
				},
			],
			chapters: state.chapters.map((chapter) =>
				chapter.chapterId === chapterIds[2]
					? { ...chapter, prerequisiteChapterIds: [chapterIds[1]!] }
					: chapter,
			),
		});

		await act({ action: "deleteChapter", courseId, chapterId: chapterIds[1]! });

		const after = overview();
		assert.equal(after.chapters.filter((c) => c.courseId === courseId).length, 2);
		assert.deepEqual(
			after.milestones.find((m) => m.milestoneId === "ms_keep")!.chapterIds,
			[chapterIds[2]],
		);
		assert.equal(
			after.chapters.find((c) => c.chapterId === chapterIds[2])!.prerequisiteChapterIds,
			undefined,
		);
		assert.equal(
			after.courses.find((c) => c.courseId === courseId)!.currentChapterId,
			undefined,
		);
		assert.deepEqual(
			after.chapters
				.filter((c) => c.courseId === courseId)
				.sort((a, b) => a.order - b.order)
				.map((c) => c.order),
			[1, 2],
		);
	});
});

describe("reviseOutline", () => {
	it("appends new chapters with term-window dates and keeps existing ones untouched", async () => {
		resetCurriculum();
		const term = (await act({
			action: "createTerm",
			name: "Term",
			startDate: "2030-01-01",
			endDate: "2030-12-31",
		})) as { term: { termId: string } };
		const { courseId, chapterIds } = await makeCourse({ termId: term.term.termId });
		await act({ action: "completeChapter", courseId, chapterId: chapterIds[0]!, completed: true });

		await act({
			action: "reviseOutline",
			courseId,
			mode: "append",
			baseline: curriculumBaselineDigest(stores.curriculumStore.readState(), courseId),
			chapters: [{ title: "Four", keyPoints: ["k"] }],
		});
		const chapters = overview()
			.chapters.filter((chapter) => chapter.courseId === courseId)
			.sort((a, b) => a.order - b.order);
		assert.deepEqual(
			chapters.map((chapter) => chapter.title),
			["One", "Two", "Three", "Four"],
		);
		assert.ok(chapters[3]!.targetDate);
		assert.equal(chapters[0]!.completedAt !== undefined, true);
	});

	it("rejects a stale baseline", async () => {
		resetCurriculum();
		const { courseId } = await makeCourse();
		const baseline = curriculumBaselineDigest(stores.curriculumStore.readState(), courseId);
		await act({ action: "updateCourse", courseId, goal: "changed" });
		await assert.rejects(
			act({
				action: "reviseOutline",
				courseId,
				mode: "append",
				baseline,
				chapters: [{ title: "Later", keyPoints: [] }],
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "stale_outline_preview",
		);
	});

	it("auto-retains only unique exact titles and preserves retained progress", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		await act({ action: "completeChapter", courseId, chapterId: chapterIds[0]!, completed: true });
		await act({
			action: "editChapter",
			courseId,
			chapterId: chapterIds[1]!,
			targetDate: "2030-05-05",
			keyPoints: ["old point"],
		});

		const result = (await act({
			action: "reviseOutline",
			courseId,
			mode: "replace",
			baseline: curriculumBaselineDigest(stores.curriculumStore.readState(), courseId),
			chapters: [
				{ title: "Two", keyPoints: ["new point"] },
				{ title: "One", keyPoints: [] },
				{ title: "Fresh", keyPoints: [] },
			],
		})) as { created: Array<{ chapterId: string }>; retained: string[]; removed: string[] };

		assert.deepEqual(result.removed, [chapterIds[2]]);
		assert.deepEqual(new Set(result.retained), new Set([chapterIds[0], chapterIds[1]]));
		assert.equal(result.created.length, 1);

		const chapters = overview()
			.chapters.filter((chapter) => chapter.courseId === courseId)
			.sort((a, b) => a.order - b.order);
		assert.deepEqual(
			chapters.map((chapter) => chapter.title),
			["Two", "One", "Fresh"],
		);
		const two = chapters[0]!;
		assert.equal(two.chapterId, chapterIds[1]);
		// Retained: progress/target date stay, outline fields update.
		assert.equal(two.targetDate, "2030-05-05");
		assert.deepEqual(two.keyPoints, ["new point"]);
		const one = chapters[1]!;
		assert.equal(one.chapterId, chapterIds[0]);
		assert.ok(one.completedAt);
	});

	it("does not auto-retain ambiguous duplicate titles", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		// Two chapters share a title.
		await act({ action: "editChapter", courseId, chapterId: chapterIds[1]!, title: "One" });
		await act({ action: "completeChapter", courseId, chapterId: chapterIds[0]!, completed: true });

		const result = (await act({
			action: "reviseOutline",
			courseId,
			mode: "replace",
			baseline: curriculumBaselineDigest(stores.curriculumStore.readState(), courseId),
			chapters: [
				{ title: "One", keyPoints: [] },
				{ title: "Two renamed", keyPoints: [], retainChapterId: chapterIds[2]! },
			],
		})) as { retained: string[]; created: Array<{ chapterId: string }>; removed: string[] };

		assert.deepEqual(result.retained, [chapterIds[2]]);
		assert.equal(result.created.length, 1);
		assert.deepEqual(new Set(result.removed), new Set([chapterIds[0], chapterIds[1]]));
		// The removed chapter's completion is gone with it; nothing fabricates it back.
		assert.equal(
			overview().chapters.filter((ch) => ch.courseId === courseId).length,
			2,
		);
	});

	it("uses the same ambiguity rule as the preview when three existing titles match", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		for (const chapterId of chapterIds.slice(1)) {
			await act({ action: "editChapter", courseId, chapterId, title: "One" });
		}
		const result = (await act({
			action: "reviseOutline",
			courseId,
			mode: "replace",
			baseline: curriculumBaselineDigest(stores.curriculumStore.readState(), courseId),
			chapters: [{ title: "One", keyPoints: [] }],
		})) as { retained: string[]; created: Array<{ chapterId: string }>; removed: string[] };
		assert.deepEqual(result.retained, []);
		assert.equal(result.created.length, 1);
		assert.deepEqual(result.removed, chapterIds);
	});

	it("rejects an empty replacement and unknown retained ids", async () => {
		resetCurriculum();
		const { courseId } = await makeCourse();
		const baseline = curriculumBaselineDigest(stores.curriculumStore.readState(), courseId);
		await assert.rejects(
			act({
				action: "reviseOutline",
				courseId,
				mode: "replace",
				baseline,
				chapters: [],
			}),
			(error: unknown) => error instanceof CurriculumActionError && error.code === "empty_outline",
		);
		await assert.rejects(
			act({
				action: "reviseOutline",
				courseId,
				mode: "replace",
				baseline,
				chapters: [{ title: "X", keyPoints: [], retainChapterId: "ch_missing" }],
			}),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "unknown_retained_chapter",
		);
	});
});

describe("persistence and damaged files", () => {
	it("persists actions and reloads them from disk", async () => {
		resetCurriculum();
		const { courseId, chapterIds } = await makeCourse();
		await act({ action: "setCurrentChapter", courseId, chapterId: chapterIds[0]! });
		const raw = JSON.parse(fs.readFileSync(CURRICULUM_FILES.courses, "utf-8")) as {
			courses: Array<{ courseId: string; currentChapterId?: string }>;
			chapters: unknown[];
		};
		assert.equal(raw.chapters.length, 3);
		assert.equal(
			raw.courses.find((course) => course.courseId === courseId)!.currentChapterId,
			chapterIds[0],
		);
	});

	it("treats a missing file as an empty curriculum but never overwrites corrupt JSON", async () => {
		resetCurriculum();
		assert.deepEqual(getCurriculumOverview().courses, []);

		fs.mkdirSync(path.dirname(CURRICULUM_FILES.courses), { recursive: true });
		fs.writeFileSync(CURRICULUM_FILES.courses, "{ not json", "utf-8");
		await assert.rejects(
			act({ action: "createCourse", title: "Should not write" }),
			(error: unknown) => error instanceof Error && /not valid JSON/.test(error.message),
		);
		assert.equal(fs.readFileSync(CURRICULUM_FILES.courses, "utf-8"), "{ not json");
	});

	it("refuses to write over structurally inconsistent data", async () => {
		resetCurriculum();
		fs.mkdirSync(path.dirname(CURRICULUM_FILES.courses), { recursive: true });
		fs.writeFileSync(
			CURRICULUM_FILES.courses,
			JSON.stringify({
				courses: [
					{
						courseId: "course_broken",
						title: "Broken",
						memoryPoolId: "formal_derivation",
						lifecycle: "active",
						prerequisiteCourseIds: [],
						assessmentProfile: { formats: [] },
						targetRetentionBand: [0.8, 0.9],
						currentChapterId: "ch_ghost",
					},
				],
				chapters: [],
				milestones: [],
			}),
			"utf-8",
		);
		await assert.rejects(
			act({ action: "addChapter", courseId: "course_broken", title: "Nope" }),
			(error: unknown) =>
				error instanceof CurriculumActionError && error.code === "curriculum_inconsistent",
		);
	});
});

describe("external coverage", () => {
	it("stores the first coverage moment, dedupes retries and covers later extracted nodes", async () => {
		resetCurriculum();
		stores.graphStore.appendScopedNode({
			id: "n_cov1",
			canonicalKey: "coverage_one",
			name: "Coverage One",
			statement: "Statement",
			courseIds: ["course_cov"],
			nodeRole: "concept",
			bearer: { kind: "abstract_formal", entity: "graph" },
			regime: ["finite"],
			corePolarity: "positive",
			kliType: "principle",
			repTags: ["symbolic"],
			surfaceTerms: [{ term: "Coverage One", lang: "en" }],
			aliases: [],
			provenance: [],
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		await act({ action: "createCourse", courseId: "course_cov", title: "Coverage" });
		const added = (await act({
			action: "addChapter",
			courseId: "course_cov",
			title: "Lecture",
		})) as { chapter: { chapterId: string } };
		const chapterId = added.chapter.chapterId;
		const state = stores.curriculumStore.readCourses();
		stores.curriculumStore.writeCourses({
			...state,
			chapters: state.chapters.map((chapter) =>
				chapter.chapterId === chapterId
					? { ...chapter, nodeIds: ["n_cov1"], materializationStatus: "materialized" }
					: chapter,
			),
		});

		const first = await confirmExternalChapter({ chapterId, nowIso: "2030-01-01T10:00:00.000Z" });
		assert.equal(first.appendedEvents, 1);
		assert.equal(
			stores.curriculumStore
				.readCourses()
				.chapters.find((ch) => ch.chapterId === chapterId)!.externallyCoveredAt,
			"2030-01-01T10:00:00.000Z",
		);

		const retry = await confirmExternalChapter({ chapterId, nowIso: "2030-01-02T10:00:00.000Z" });
		assert.equal(retry.appendedEvents, 0);
		// The first moment is preserved across retries.
		assert.equal(
			stores.curriculumStore
				.readCourses()
				.chapters.find((ch) => ch.chapterId === chapterId)!.externallyCoveredAt,
			"2030-01-01T10:00:00.000Z",
		);

		// Materialization of an already-confirmed chapter covers the new node with
		// the original coverage moment.
		const result = await materializeNaturalChapter(
			{
				hypergraphStore: stores.graphStore,
				curriculumStore: stores.curriculumStore,
				derivedIndex: stores.derivedIndex,
				epistemicStore: stores.epistemicStore,
				writeLock: async (fn) => fn(),
				nowIso: () => "2030-02-01T00:00:00.000Z",
				extractFn: () => ({
					nodes: [
						{
							canonicalKey: "coverage_two",
							name: "Coverage Two",
							statement: "Second statement",
							bearer: { kind: "abstract_formal", entity: "graph" },
							regime: ["finite"],
							corePolarity: "positive",
						},
					],
				}),
			},
			stores.curriculumStore.readCourses().chapters.find((ch) => ch.chapterId === chapterId)!,
			"Lecture body",
		);
		assert.equal(result.materialized, true);
		const events = stores.epistemicStore
			.readEvents()
			.filter((event) => event.sourceKind === "external_sync");
		assert.equal(events.length, 2);
		assert.ok(
			events.every((event) => event.timestamp === "2030-01-01T10:00:00.000Z"),
		);

		const defer = await confirmExternalChapter({ chapterId, action: "defer" });
		assert.equal(defer.appendedEvents, 0);
		const skip = await confirmExternalChapter({ chapterId, action: "skip" });
		assert.equal(skip.appendedEvents, 0);
		// Skip clears the stored coverage choice but leaves raw event history intact.
		const skippedChapter = stores.curriculumStore
			.readCourses()
			.chapters.find((ch) => ch.chapterId === chapterId)!;
		assert.equal(skippedChapter.externallyCoveredAt, undefined);
		assert.ok(skippedChapter.lectureCoverageRevertedAt);
	});

	it("writes zero events for a chapter without nodes", async () => {
		resetCurriculum();
		await act({ action: "createCourse", courseId: "course_empty", title: "Empty" });
		const added = (await act({
			action: "addChapter",
			courseId: "course_empty",
			title: "Empty lecture",
		})) as { chapter: { chapterId: string } };
		const result = await confirmExternalChapter({ chapterId: added.chapter.chapterId });
		assert.equal(result.appendedEvents, 0);
		assert.ok(
			stores.curriculumStore
				.readCourses()
				.chapters.find((ch) => ch.chapterId === added.chapter.chapterId)!
				.externallyCoveredAt,
		);
	});
});

describe("materialization staleness", () => {
	it("discards a result whose chapter was edited mid-extraction", async () => {
		resetCurriculum();
		await act({ action: "createCourse", courseId: "course_stale", title: "Stale" });
		const added = (await act({
			action: "addChapter",
			courseId: "course_stale",
			title: "Original",
		})) as { chapter: { chapterId: string } };
		const chapterId = added.chapter.chapterId;
		const chapter = stores.curriculumStore
			.readCourses()
			.chapters.find((ch) => ch.chapterId === chapterId)!;

		const result = await materializeNaturalChapter(
			{
				hypergraphStore: stores.graphStore,
				curriculumStore: stores.curriculumStore,
				derivedIndex: stores.derivedIndex,
				writeLock: async (fn) => fn(),
				extractFn: () => {
					// Simulate a concurrent outline edit between read and write.
					const snapshot = stores.curriculumStore.readCourses();
					stores.curriculumStore.writeCourses({
						...snapshot,
						chapters: snapshot.chapters.map((ch) =>
							ch.chapterId === chapterId ? { ...ch, title: "Renamed mid-run" } : ch,
						),
					});
					return {
						nodes: [
							{
								canonicalKey: "stale_node",
								name: "Stale",
								statement: "Never written",
								bearer: { kind: "abstract_formal" as const, entity: "graph" },
								regime: ["finite"],
								corePolarity: "positive",
							},
						],
					};
				},
			},
			chapter,
			"body",
		);
		assert.equal(result.materialized, false);
		assert.equal(result.stale, true);
		assert.ok(result.staleReason);
		assert.equal(
			stores.graphStore.readScopedNodes().filter((node) => node.canonicalKey === "stale_node")
				.length,
			0,
		);
		assert.equal(
			stores.curriculumStore.readCourses().chapters.find((ch) => ch.chapterId === chapterId)!
				.materializationStatus,
			"skeleton",
		);
	});

	it("does not resurrect a chapter deleted mid-extraction", async () => {
		resetCurriculum();
		await act({ action: "createCourse", courseId: "course_deleted", title: "Deleted" });
		const added = (await act({
			action: "addChapter",
			courseId: "course_deleted",
			title: "Doomed",
		})) as { chapter: { chapterId: string } };
		const chapterId = added.chapter.chapterId;
		const chapter = stores.curriculumStore
			.readCourses()
			.chapters.find((ch) => ch.chapterId === chapterId)!;

		const result = await materializeNaturalChapter(
			{
				hypergraphStore: stores.graphStore,
				curriculumStore: stores.curriculumStore,
				derivedIndex: stores.derivedIndex,
				writeLock: async (fn) => fn(),
				extractFn: () => {
					const snapshot = stores.curriculumStore.readCourses();
					stores.curriculumStore.writeCourses({
						...snapshot,
						chapters: snapshot.chapters.filter((ch) => ch.chapterId !== chapterId),
					});
					return { nodes: [] };
				},
			},
			chapter,
			"body",
		);
		assert.equal(result.stale, true);
		assert.equal(
			stores.curriculumStore.readCourses().chapters.some((ch) => ch.chapterId === chapterId),
			false,
		);
	});
});
