import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	applyCurriculumAction,
	assertValidCurriculumState,
} from "../src/core/curriculum/actions.ts";
import type { CurriculumState } from "../src/core/curriculum/model.ts";
import type { CourseScope, NaturalChapter } from "../src/core/contracts/curriculum.ts";

const NOW = "2026-12-20T10:00:00.000Z";

function makeState(
	chapterOverrides: Partial<NaturalChapter> = {},
	courseOverrides: Partial<CourseScope> = {},
): CurriculumState {
	return {
		terms: [],
		courses: [
			{
				courseId: "c_actions",
				title: "Actions Course",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				currentChapterId: "ch_1",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
				...courseOverrides,
			},
		],
		chapters: [
			{
				chapterId: "ch_1",
				courseId: "c_actions",
				order: 1,
				title: "Chapter 1",
				materializationStatus: "materialized",
				nodeIds: [],
				...chapterOverrides,
			},
			{
				chapterId: "ch_2",
				courseId: "c_actions",
				order: 2,
				title: "Chapter 2",
				materializationStatus: "materialized",
				nodeIds: [],
			},
		],
		milestones: [],
		constraints: [],
	};
}

const ctx = { nowIso: NOW, nextId: () => "abcd" };

describe("curriculum completion actions", () => {
	it("completeChapter(true) marks manual, clears dismissal and clears a matching pointer", () => {
		const state = makeState({
			autoCompletionDismissedAt: "2026-12-19T00:00:00.000Z",
		});
		const result = applyCurriculumAction(
			state,
			{
				action: "completeChapter",
				courseId: "c_actions",
				chapterId: "ch_1",
				completed: true,
			},
			ctx,
		);
		const chapter = result.state.chapters.find((ch) => ch.chapterId === "ch_1")!;
		assert.equal(chapter.completedAt, NOW);
		assert.equal(chapter.completionSource, "manual");
		assert.equal(chapter.autoCompletionDismissedAt, undefined);
		assert.equal(result.state.courses[0]!.currentChapterId, undefined);
	});

	it("completeChapter(false) undoes completion and records autoCompletionDismissedAt", () => {
		const state = makeState({
			completedAt: "2026-12-18T00:00:00.000Z",
			completionSource: "manual",
		});
		const result = applyCurriculumAction(
			state,
			{
				action: "completeChapter",
				courseId: "c_actions",
				chapterId: "ch_1",
				completed: false,
			},
			ctx,
		);
		const chapter = result.state.chapters.find((ch) => ch.chapterId === "ch_1")!;
		assert.equal(chapter.completedAt, undefined);
		assert.equal(chapter.completionSource, undefined);
		assert.equal(chapter.autoCompletionDismissedAt, NOW);
	});

	it("completeAndAdvance marks manual and clears any dismissal", () => {
		const state = makeState({
			autoCompletionDismissedAt: "2026-12-19T00:00:00.000Z",
		});
		const result = applyCurriculumAction(
			state,
			{
				action: "completeAndAdvance",
				courseId: "c_actions",
				chapterId: "ch_1",
			},
			ctx,
		);
		const chapter = result.state.chapters.find((ch) => ch.chapterId === "ch_1")!;
		assert.equal(chapter.completedAt, NOW);
		assert.equal(chapter.completionSource, "manual");
		assert.equal(chapter.autoCompletionDismissedAt, undefined);
		assert.equal(result.state.courses[0]!.currentChapterId, "ch_2");
	});

	it("assertValidCurriculumState validates completionSource and autoCompletionDismissedAt", () => {
		const valid = makeState(
			{
				completedAt: NOW,
				completionSource: "auto",
				autoCompletionDismissedAt: NOW,
			},
			{ currentChapterId: undefined },
		);
		assert.doesNotThrow(() => assertValidCurriculumState(valid));

		const badSource = makeState({
			completionSource: "robot" as never,
		});
		assert.throws(
			() => assertValidCurriculumState(badSource),
			/invalid completionSource/,
		);

		const badDismissedAt = makeState({
			autoCompletionDismissedAt: "not-a-date",
		});
		assert.throws(
			() => assertValidCurriculumState(badDismissedAt),
			/invalid autoCompletionDismissedAt/,
		);
	});
});
