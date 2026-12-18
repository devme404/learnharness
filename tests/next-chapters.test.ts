/**
 * Outline-only next-chapter frontier: exposes the earliest uncovered outline
 * chapter per active, unblocked/unfrozen course without scheduling or
 * materializing anything, and passes it through the Today queue service.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-next-chapters-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

import {
	solveDailyQueue,
	type CourseScope,
	type NaturalChapter,
	type ScheduleConstraint,
} from "../src/core/index.ts";

const { stores } = await import("../src/server/stores.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeCourse(
	courseId: string,
	lifecycle: CourseScope["lifecycle"] = "active",
): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle,
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: [] },
		targetRetentionBand: [0.8, 0.9],
	};
}

function makeChapter(
	courseId: string,
	chapterId: string,
	order: number,
	title: string,
	overrides: Partial<NaturalChapter> = {},
): NaturalChapter {
	return {
		chapterId,
		courseId,
		order,
		title,
		materializationStatus: "skeleton",
		nodeIds: [],
		...overrides,
	};
}

describe("outline-only next chapter frontier", () => {
	it("keeps only the earliest outline chapter of active unblocked/unfrozen courses and never later chapters", () => {
		const constraints: ScheduleConstraint[] = [
			{
				id: "blackout_blocked",
				kind: "blackout_dates",
				courseId: "c_blocked",
				active: true,
				createdAt: "2030-03-01T00:00:00.000Z",
			},
			{
				id: "freeze_frozen",
				kind: "freeze_new",
				courseId: "c_frozen",
				active: true,
				createdAt: "2030-03-01T00:00:00.000Z",
			},
		];
		const base = {
			nodes: [],
			chains: [],
			courses: [
				makeCourse("c_active"),
				makeCourse("c_inactive", "paused"),
				makeCourse("c_blocked"),
				makeCourse("c_frozen"),
				makeCourse("c_materialized"),
			],
			chapters: [
				makeChapter("c_active", "ch_done", 1, "Done chapter", {
					materializationStatus: "materialized",
					completedAt: "2030-03-01T00:00:00.000Z",
				}),
				makeChapter("c_active", "ch_next", 2, "Next outline"),
				makeChapter("c_active", "ch_later", 3, "Later outline"),
				makeChapter("c_inactive", "ch_paused", 1, "Paused outline"),
				makeChapter("c_blocked", "ch_blackout", 1, "Blocked outline"),
				makeChapter("c_frozen", "ch_frozen", 1, "Frozen outline"),
				makeChapter("c_materialized", "ch_materialized", 1, "Materialized frontier", {
					materializationStatus: "materialized",
				}),
			],
			constraints,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		};

		const result = solveDailyQueue(base);
		assert.deepEqual(result.nextChapters, [
			{
				courseId: "c_active",
				chapterId: "ch_next",
				order: 2,
				title: "Next outline",
			},
		]);

		const globallyFrozen = solveDailyQueue({
			...base,
			constraints: [
				...constraints,
				{
					id: "freeze_all",
					kind: "freeze_new",
					active: true,
					createdAt: "2030-03-01T00:00:00.000Z",
				},
			],
		});
		assert.deepEqual(globallyFrozen.nextChapters, []);
	});

	it("passes the frontier through getTodayQueue for covered materialized chapters and outline-only next chapters", async () => {
		stores.curriculumStore.writeState({
			terms: [],
			courses: [makeCourse("c_live"), makeCourse("c_paused", "paused")],
			chapters: [
				makeChapter("c_live", "ch_covered", 1, "Covered chapter", {
					materializationStatus: "materialized",
					completedAt: "2030-03-01T00:00:00.000Z",
				}),
				makeChapter("c_live", "ch_live_next", 2, "Live next outline"),
				makeChapter("c_paused", "ch_paused_next", 1, "Paused next outline"),
			],
			milestones: [],
			constraints: [],
		});

		const queue = await getTodayQueue({ nowMs: NOW_MS, budgetMinutes: 60 });
		assert.deepEqual(queue.nextChapters, [
			{
				courseId: "c_live",
				chapterId: "ch_live_next",
				order: 2,
				title: "Live next outline",
			},
		]);
	});
});
