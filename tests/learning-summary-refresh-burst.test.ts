/**
 * Phase 5 learning-summary refresh scheduling regressions: a burst of
 * scheduled refreshes while a compute is in flight coalesces to one trailing
 * compute; concurrent explicit refresh bursts share one fresh compute, while
 * sequential explicit calls and budget flushes never reuse stale work.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-summary-burst-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");
// Explicit synthetic Personal System endpoint; fetch is mocked in these tests.
process.env.PERSONAL_SYSTEM_PORT ??= "9";

const originalFetch = globalThis.fetch;
const { stores } = await import("../src/server/stores.ts");
const {
	learningSummaryPath,
	readLearningSummary,
	refreshLearningSummary,
	scheduleLearningSummary,
	flushLearningSummary,
	setLearningSummaryClock,
	stopLearningSummaryExport,
} = await import("../src/server/learning-summary.ts");
const { writeExplicitBudget, clearExplicitBudget } =
	await import("../src/server/daily-budget.ts");

const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z");
const TODAY = "2030-03-05";

let fetchCalls = 0;
let blockNextFetch = false;
let blockedGate: Promise<void> | null = null;
let releaseBlockedFetch: (() => void) | null = null;
let markBlockedStarted: (() => void) | null = null;

function armSlowFetch(): { started: Promise<void>; release: () => void } {
	blockNextFetch = true;
	const started = new Promise<void>((resolve) => {
		markBlockedStarted = resolve;
	});
	blockedGate = new Promise<void>((resolve) => {
		releaseBlockedFetch = resolve;
	});
	return {
		started,
		release: () => {
			releaseBlockedFetch?.();
			releaseBlockedFetch = null;
		},
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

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
				canvasCourseId: "93085",
			},
		],
		chapters: [],
		milestones: [],
		constraints: [],
	});
}

beforeEach(() => {
	stopLearningSummaryExport();
	clearExplicitBudget();
	setLearningSummaryClock(() => NOW_MS);
	fs.rmSync(learningSummaryPath(), { force: true });
	seedCurriculum();
	fetchCalls = 0;
	blockNextFetch = false;
	blockedGate = null;
	releaseBlockedFetch = null;
	markBlockedStarted = null;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		if (!String(input).includes("/api/learning/planner-input")) {
			throw new Error(`Unexpected network request: ${String(input)}`);
		}
		fetchCalls += 1;
		if (blockNextFetch && blockedGate) {
			const gate = blockedGate;
			blockNextFetch = false;
			markBlockedStarted?.();
			markBlockedStarted = null;
			await gate;
		}
		return Response.json({
			followConfirmed: true,
			timezone: "Asia/Shanghai",
			date: TODAY,
			days: [
				{
					date: TODAY,
					slots: [
						{ start: "00:00", end: "24:00", courseId: "course_timing" },
					],
					hardMaxMinutes: 20,
				},
			],
		});
	}) as typeof fetch;
});

after(async () => {
	stopLearningSummaryExport();
	clearExplicitBudget();
	setLearningSummaryClock(null);
	globalThis.fetch = originalFetch;
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("learning summary refresh coalescing", () => {
	it("collapses a burst of scheduled refreshes during an in-flight compute to one trailing compute", async () => {
		await refreshLearningSummary();
		assert.equal(fetchCalls, 2, "cold publish plus bounded follow-mapping recheck");
		const baseline = fetchCalls;
		const slow = armSlowFetch();
		scheduleLearningSummary(10);
		await slow.started;
		assert.equal(fetchCalls, baseline + 1, "first scheduled refresh is in flight");

		for (let index = 0; index < 6; index += 1) {
			scheduleLearningSummary(10);
			await sleep(15);
		}
		slow.release();

		const deadline = Date.now() + 2000;
		while (Date.now() < deadline && fetchCalls < baseline + 2) {
			await sleep(5);
		}
		await sleep(60);
		assert.equal(
			fetchCalls - baseline,
			2,
			"one in-flight compute plus one trailing compute covers the whole burst",
		);
		assert.equal(readLearningSummary(NOW_MS).status, "current");
	});

	it("shares one fresh compute across concurrent explicit bursts while sequential and budget flushes stay fresh", async () => {
		await refreshLearningSummary();
		assert.equal(fetchCalls, 2);
		const baseline = fetchCalls;
		await Promise.all([
			refreshLearningSummary(),
			refreshLearningSummary(),
			refreshLearningSummary(),
		]);
		assert.equal(
			fetchCalls - baseline,
			1,
			"concurrent no-arg refresh calls queued before start share one compute",
		);

		const afterBurst = fetchCalls;
		await refreshLearningSummary();
		assert.equal(
			fetchCalls - afterBurst,
			1,
			"a later sequential explicit refresh still computes fresh",
		);

		const beforeBudget = fetchCalls;
		writeExplicitBudget(0, NOW_MS);
		scheduleLearningSummary(60);
		await flushLearningSummary();
		assert.equal(
			fetchCalls - beforeBudget,
			1,
			"flush cancels the pending scheduled timer and computes once",
		);
		const read = readLearningSummary(NOW_MS);
		assert.equal(read.status, "current");
		assert.equal(read.summary?.budgetMinutes, 0);
		assert.equal(read.summary?.availableMinutes, 0);
		await sleep(120);
		assert.equal(
			fetchCalls - beforeBudget,
			1,
			"the cancelled timer does not trigger a duplicate compute",
		);
	});
});
