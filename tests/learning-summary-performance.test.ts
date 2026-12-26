/**
 * Phase 5 learning-summary performance regressions: revision-aware timing
 * reuse, bounded calibration cache invalidation/parity, and bounded growth.
 * Synthetic fixtures under an isolated data directory only.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-perf-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { PATHS } = await import("../config.ts");
const { stores } = await import("../src/server/stores.ts");
const { computeLearningSummary } = await import("../src/server/learning-summary.ts");
const {
	learningSummaryCacheStats,
	resetLearningSummaryCaches,
	readPracticeTimingCached,
	cachedCalibrationResult,
} = await import("../src/server/learning-summary-cache.ts");
const { updatePracticeTimingStore } = await import("../src/store/practice-timing.ts");
const { encodeActivityReference } = await import("../src/core/learning-activity.ts");

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");
const DATE = "2030-03-04";

function seedCurriculum(): void {
	stores.curriculumStore.writeState({
		terms: [
			{
				termId: "t1",
				name: "Term",
				startDate: "2030-01-01",
				endDate: "2030-06-01",
				active: true,
				dailyBudgetMinutes: 60,
			},
		],
		courses: [
			{
				courseId: "course_timing",
				termId: "t1",
				title: "Timing",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [],
		milestones: [],
		constraints: [],
	});
}

function timingFile(chatId: string): string {
	return path.join(PATHS.data, "practice-timing", `${chatId}.json`);
}

function setSubmittedMinutes(chatId: string, minutes: number): void {
	updatePracticeTimingStore(chatId, {
		problemCallId: "call_p1",
		activeMs: Math.round(minutes * 60_000),
		submitted: true,
	});
}

function makeCompletedChat(options: {
	itemId: string;
	completedAt: string;
	title?: string;
	budgetMinutes?: number;
}): ReturnType<typeof stores.chatStore.createChat> {
	const activityRef = encodeActivityReference({
		date: DATE,
		courseId: "course_timing",
		itemId: options.itemId,
	});
	const chat = stores.chatStore.createChat(
		options.title ?? `Timing ${options.itemId}`,
		"practice",
		{
			courseId: "course_timing",
			...(options.budgetMinutes !== undefined
				? { budgetMinutes: options.budgetMinutes }
				: {}),
		},
		activityRef,
	);
	stores.chatStore.setChatCompleted(chat.id, options.completedAt);
	return chat;
}

function seedTimedChats(): {
	timed: ReturnType<typeof stores.chatStore.createChat>[];
	missing: ReturnType<typeof stores.chatStore.createChat>;
	synthetic: ReturnType<typeof stores.chatStore.createChat>;
} {
	seedCurriculum();
	const timed: ReturnType<typeof stores.chatStore.createChat>[] = [];
	for (let index = 0; index < 5; index += 1) {
		const chat = makeCompletedChat({
			itemId: `q:new_encode:n${index + 1}`,
			completedAt: `2030-03-04T0${index + 1}:00:00.000Z`,
			budgetMinutes: 20,
		});
		setSubmittedMinutes(chat.id, 30);
		timed.push(chat);
	}
	const missing = makeCompletedChat({
		itemId: "q:new_encode:n_missing",
		completedAt: "2030-03-04T06:00:00.000Z",
		budgetMinutes: 20,
	});
	const synthetic = makeCompletedChat({
		itemId: "q:new_encode:n_synthetic",
		completedAt: "2030-03-04T07:00:00.000Z",
		title: "Synthetic timing fixture",
		budgetMinutes: 20,
	});
	setSubmittedMinutes(synthetic.id, 30);
	return { timed, missing, synthetic };
}

beforeEach(() => {
	for (const chat of stores.chatStore.listChats()) {
		stores.chatStore.deleteChat(chat.id);
	}
	stores.chatStore.listChats();
	fs.rmSync(path.join(PATHS.data, "practice-timing"), {
		recursive: true,
		force: true,
	});
	resetLearningSummaryCaches();
});

after(async () => {
	resetLearningSummaryCaches();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("learning summary timing/calibration cache", () => {
	it("matches cold results, counts reads explicitly, reuses warm reads and clones cached state", async () => {
		seedTimedChats();
		resetLearningSummaryCaches();

		const cold = await computeLearningSummary(NOW_MS);
		let stats = learningSummaryCacheStats();
		assert.equal(stats.practiceTiming.reads, 6, "five files plus one missing candidate read on cold");
		assert.equal(stats.practiceTiming.misses, 6);
		assert.equal(stats.practiceTiming.hits, 0);
		assert.equal(stats.calibration.misses, 1);
		assert.equal(stats.calibration.hits, 0);
		assert.equal(cold.durationCalibration?.status, "calibrated");
		assert.equal(cold.durationCalibration?.sampleCount, 5);
		assert.equal(cold.durationCalibration?.missingCount, 1);
		const coldGroup = cold.durationCalibration!.groups[0]!;
		assert.equal(coldGroup.courseId, "course_timing");
		assert.equal(coldGroup.activityType, "new_encode");
		assert.equal(coldGroup.sampleCount, 5);
		assert.equal(coldGroup.missingCount, 1);
		assert.equal(coldGroup.meanEstimatedMinutes, 20);
		assert.equal(coldGroup.meanActualMinutes, 30);
		assert.equal(coldGroup.biasMinutes, 10);

		const warm = await computeLearningSummary(NOW_MS);
		stats = learningSummaryCacheStats();
		assert.equal(stats.practiceTiming.reads, 6, "warm refresh re-reads no unchanged timing file");
		assert.equal(stats.practiceTiming.entries, 6);
		assert.equal(stats.practiceTiming.hits, 0, "calibration reuse avoids even per-file cache lookups");
		assert.equal(stats.calibration.hits, 1);
		assert.deepEqual(warm, cold, "warm result matches cold result exactly");

		// Caller mutation must not leak through either cache.
		warm.durationCalibration!.groups[0]!.biasMinutes = 999;
		warm.completedActivities?.pop();
		const afterMutation = await computeLearningSummary(NOW_MS);
		assert.equal(afterMutation.durationCalibration?.groups[0]?.biasMinutes, 10);
		assert.equal(afterMutation.completedActivities?.length, 7);

		// Cold parity after a cache reset.
		resetLearningSummaryCaches();
		const recold = await computeLearningSummary(NOW_MS);
		assert.deepEqual(recold, cold);
		stats = learningSummaryCacheStats();
		assert.equal(stats.practiceTiming.reads, 6);
		assert.equal(stats.practiceTiming.misses, 6);
		assert.equal(stats.calibration.misses, 1);
	});

	it("invalidates on timing update, deletion, corruption and chat summary changes without caching errors", async () => {
		const { timed } = seedTimedChats();
		resetLearningSummaryCaches();
		const first = await computeLearningSummary(NOW_MS);
		assert.equal(first.durationCalibration?.groups[0]?.biasMinutes, 10);
		await computeLearningSummary(NOW_MS);

		let before = learningSummaryCacheStats();
		setSubmittedMinutes(timed[0]!.id, 42);
		const updated = await computeLearningSummary(NOW_MS);
		let afterUpdate = learningSummaryCacheStats();
		assert.equal(afterUpdate.practiceTiming.reads - before.practiceTiming.reads, 1, "only the changed timing file re-reads");
		assert.equal(afterUpdate.practiceTiming.hits - before.practiceTiming.hits, 5, "unchanged timing entries hit");
		assert.equal(afterUpdate.calibration.misses - before.calibration.misses, 1);
		assert.equal(afterUpdate.calibration.hits - before.calibration.hits, 0);
		assert.equal(updated.durationCalibration?.status, "calibrated");
		assert.equal(updated.durationCalibration?.groups[0]?.meanActualMinutes, 32.4);
		assert.equal(updated.durationCalibration?.groups[0]?.biasMinutes, 12.4);

		before = learningSummaryCacheStats();
		fs.rmSync(timingFile(timed[1]!.id));
		const deleted = await computeLearningSummary(NOW_MS);
		const afterDelete = learningSummaryCacheStats();
		assert.equal(afterDelete.practiceTiming.reads - before.practiceTiming.reads, 1);
		assert.equal(deleted.durationCalibration?.status, "insufficient_data");
		assert.equal(deleted.durationCalibration?.sampleCount, 4);
		assert.equal(deleted.durationCalibration?.missingCount, 2);

		// Recreating the deleted timing file is visible immediately.
		before = learningSummaryCacheStats();
		setSubmittedMinutes(timed[1]!.id, 30);
		const restored = await computeLearningSummary(NOW_MS);
		assert.equal(learningSummaryCacheStats().practiceTiming.reads - before.practiceTiming.reads, 1);
		assert.equal(restored.durationCalibration?.status, "calibrated");
		assert.equal(restored.durationCalibration?.sampleCount, 5);

		// Corrupt timing is not cached as an error; each attempt retries.
		fs.writeFileSync(timingFile(timed[2]!.id), "{not valid timing");
		before = learningSummaryCacheStats();
		const corruptOne = await computeLearningSummary(NOW_MS);
		const corruptTwo = await computeLearningSummary(NOW_MS);
		const afterCorrupt = learningSummaryCacheStats();
		assert.equal(afterCorrupt.practiceTiming.errors - before.practiceTiming.errors, 2);
		assert.equal(afterCorrupt.calibration.misses - before.calibration.misses, 2);
		assert.equal(afterCorrupt.calibration.hits - before.calibration.hits, 0);
		assert.equal(corruptOne.durationCalibration?.sampleCount, 4);
		assert.equal(corruptTwo.durationCalibration?.sampleCount, 4);
		assert.equal(corruptOne.durationCalibration?.missingCount, 2);
		assert.equal(corruptTwo.durationCalibration?.missingCount, 2);

		// Repairing the corrupted file restores the sample.
		fs.rmSync(timingFile(timed[2]!.id));
		setSubmittedMinutes(timed[2]!.id, 30);
		const repaired = await computeLearningSummary(NOW_MS);
		assert.equal(repaired.durationCalibration?.status, "calibrated");

		// A chat summary change (synthetic title) invalidates calibration.
		before = learningSummaryCacheStats();
		stores.chatStore.renameChat(timed[3]!.id, "Synthetic renamed fixture");
		const excluded = await computeLearningSummary(NOW_MS);
		const afterRename = learningSummaryCacheStats();
		assert.equal(afterRename.calibration.misses - before.calibration.misses, 1);
		assert.equal(afterRename.calibration.hits - before.calibration.hits, 0);
		assert.equal(excluded.durationCalibration?.status, "insufficient_data");
		assert.equal(excluded.durationCalibration?.sampleCount, 4);
	});

	it("keeps timing and calibration caches bounded", () => {
		resetLearningSummaryCaches();
		for (let index = 0; index < 540; index += 1) {
			readPracticeTimingCached(`cache_bound_${index}`, () => []);
		}
		let stats = learningSummaryCacheStats();
		assert.equal(stats.practiceTiming.entries, stats.practiceTiming.maxEntries);
		assert.ok(stats.practiceTiming.bytes <= stats.practiceTiming.maxBytes);

		for (let index = 0; index < 40; index += 1) {
			cachedCalibrationResult(`calibration_key_${index}`, () => ({
				result: {
					status: "insufficient_data",
					minSamples: 5,
					sampleCount: 0,
					missingCount: 0,
					groups: [],
				},
				cacheable: true,
			}));
		}
		stats = learningSummaryCacheStats();
		assert.equal(stats.calibration.entries, stats.calibration.maxEntries);
		assert.ok(stats.calibration.bytes <= stats.calibration.maxBytes);
	});
});
