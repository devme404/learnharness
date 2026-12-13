/**
 * Fall 2026 term consolidation tool (D2.1).
 *
 * Synthetic fixtures only: the tool is exercised against temp directories, so
 * the real dataset is never touched. Covers the dry run, the two-step apply,
 * a rerun after the first half, baseline mismatches, budget conflicts and a
 * failure between the two writes.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const {
	ACTIVE_TERM_ID,
	BASELINE_WINDOW,
	COURSE_IDS,
	REDUNDANT_TERM_IDS,
	applyConsolidation,
	assertOnlyIntendedChanges,
	main,
	planConsolidation,
	readCurriculum,
} = await import("../scripts/consolidate-fall-2026.ts");

const roots: string[] = [];

after(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

interface FixtureOptions {
	activeBudget?: number;
	redundantBudget?: number;
	extraCourseTermId?: string;
	strayTerm?: boolean;
	skipRedundant?: string[];
}

function writeFixture(options: FixtureOptions = {}): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-consolidate-"));
	roots.push(root);
	const dir = path.join(root, "curriculum");
	fs.mkdirSync(dir, { recursive: true });

	const terms = [
		{
			termId: ACTIVE_TERM_ID,
			name: "Fall 2026",
			startDate: "2026-12-10",
			endDate: "2027-01-13",
			active: true,
			...(options.activeBudget !== undefined
				? { dailyBudgetMinutes: options.activeBudget }
				: {}),
		},
		{
			termId: "term_3c0ef19a",
			name: "Fall 2026",
			startDate: "2026-12-12",
			endDate: "2027-01-10",
			active: false,
			...(options.redundantBudget !== undefined
				? { dailyBudgetMinutes: options.redundantBudget }
				: {}),
		},
		{
			termId: "term_1fcd8883",
			name: "Fall 2026",
			startDate: "2026-12-11",
			endDate: "2027-01-13",
			active: false,
		},
		{
			termId: "term_92b0caa0",
			name: "Fall 2026",
			startDate: "2026-12-10",
			endDate: "2027-01-09",
			active: false,
		},
	].filter(
		(term) =>
			term.termId === ACTIVE_TERM_ID ||
			!options.skipRedundant?.includes(term.termId),
	);
	if (options.strayTerm) {
		terms.push({
			termId: "term_stray",
			name: "Fall 2026 resit",
			startDate: "2027-02-01",
			endDate: "2027-03-01",
			active: false,
		});
	}

	const courseTerm = (index: number) =>
		[REDUNDANT_TERM_IDS[0], REDUNDANT_TERM_IDS[1], REDUNDANT_TERM_IDS[2]][index]!;
	const courses = [
		{ courseId: "PHY1262", title: "Physics II", termId: courseTerm(0) },
		{ courseId: "MATH1207", title: "Probability", termId: courseTerm(1) },
		{ courseId: "EE2303", title: "Signals", termId: courseTerm(2) },
		{ courseId: "OTHER1", title: "Other", termId: "term_other" },
	];
	if (options.extraCourseTermId) {
		courses.push({
			courseId: "EXTRA1",
			title: "Extra",
			termId: options.extraCourseTermId,
		});
	}
	terms.push({
		termId: "term_other",
		name: "Spring 2027",
		startDate: "2027-02-01",
		endDate: "2027-06-01",
		active: false,
	});

	const chapters = [
		...Array.from({ length: 45 }, (_, index) => ({
			chapterId: `ch_phy_${index + 1}`,
			courseId: "PHY1262",
			order: index + 1,
			title: `Physics ${index + 1}`,
			targetDate: "2026-12-20",
			materializationStatus: "materialized",
			nodeIds: [`n_phy_${index + 1}`],
			...(index === 0 ? { completedAt: "2026-12-12T00:00:00.000Z" } : {}),
		})),
		...Array.from({ length: 28 }, (_, index) => ({
			chapterId: `ch_math_${index + 1}`,
			courseId: "MATH1207",
			order: index + 1,
			title: `Math ${index + 1}`,
			targetDate: "2026-12-22",
			materializationStatus: "skeleton",
			nodeIds: [],
		})),
		...Array.from({ length: 29 }, (_, index) => ({
			chapterId: `ch_ee_${index + 1}`,
			courseId: "EE2303",
			order: index + 1,
			title: `EE ${index + 1}`,
			targetDate: "2026-12-24",
			materializationStatus: "queued",
			nodeIds: [],
		})),
	];
	const milestones = [
		{ milestoneId: "ms_phy", courseId: "PHY1262", title: "Physics Final", kind: "exam", dueDate: "2027-01-05", chapterIds: [] },
		{ milestoneId: "ms_math", courseId: "MATH1207", title: "Math Final", kind: "exam", dueDate: "2027-01-08", chapterIds: [] },
		{ milestoneId: "ms_ee", courseId: "EE2303", title: "EE Final", kind: "exam", dueDate: "2027-01-12", chapterIds: [] },
	];

	fs.writeFileSync(path.join(dir, "terms.json"), JSON.stringify({ terms }, null, "\t"));
	fs.writeFileSync(
		path.join(dir, "courses.json"),
		JSON.stringify({ courses, chapters, milestones, deferredNodeIdsByCourse: {} }, null, "\t"),
	);
	return root;
}

function snapshot(root: string): { courses: string; terms: string } {
	return {
		courses: fs.readFileSync(path.join(root, "curriculum", "courses.json"), "utf8"),
		terms: fs.readFileSync(path.join(root, "curriculum", "terms.json"), "utf8"),
	};
}

describe("consolidate-fall-2026", () => {
	it("merges the four records into the active one and re-points the three courses", () => {
		const root = writeFixture();
		const before = readCurriculum(root);
		const plan = planConsolidation(before);
		assert.equal(plan.status, "apply");
		assert.deepEqual(plan.repointedCourses, [...COURSE_IDS]);
		assert.deepEqual(new Set(plan.removedTermIds), new Set(REDUNDANT_TERM_IDS));
		assert.equal(plan.merged.startDate, BASELINE_WINDOW.startDate);
		assert.equal(plan.merged.endDate, BASELINE_WINDOW.endDate);
		assert.equal(plan.merged.active, true);

		applyConsolidation(root, before, plan);
		const after = readCurriculum(root);
		assert.equal(after.terms.terms.length, 2);
		assert.equal(after.terms.terms.filter((term) => term.active).length, 1);
		assert.equal(
			after.terms.terms.find((term) => term.termId === ACTIVE_TERM_ID)!.startDate,
			"2026-12-10",
		);
		for (const courseId of COURSE_IDS) {
			assert.equal(
				after.courses.courses.find((course) => course.courseId === courseId)!.termId,
				ACTIVE_TERM_ID,
			);
		}
		// Chapters, progress, milestones and nodes are untouched.
		assert.deepEqual(after.courses.chapters, before.courses.chapters);
		assert.deepEqual(after.courses.milestones, before.courses.milestones);
		assert.equal(after.courses.chapters.length, 45 + 28 + 29);
		assert.equal(after.courses.milestones.length, 3);
		assert.equal(
			after.courses.chapters.find((chapter) => chapter.chapterId === "ch_phy_1")!.completedAt,
			"2026-12-12T00:00:00.000Z",
		);
		// Other courses and terms are untouched.
		assert.equal(
			after.courses.courses.find((course) => course.courseId === "OTHER1")!.termId,
			"term_other",
		);
	});

	it("writes nothing on a dry run", () => {
		const root = writeFixture();
		const before = snapshot(root);
		const code = main(["--data-dir", root]);
		assert.equal(code, 0);
		assert.deepEqual(snapshot(root), before);
		assert.equal(
			fs
				.readdirSync(path.join(root, "curriculum"))
				.filter((name) => name.endsWith(".bak")).length,
			0,
		);
	});

	it("is a no-op when the terms are already merged", () => {
		const root = writeFixture();
		const before = readCurriculum(root);
		applyConsolidation(root, before, planConsolidation(before));
		const merged = snapshot(root);
		const replanned = planConsolidation(readCurriculum(root));
		assert.equal(replanned.status, "no-op");
		const code = main(["--data-dir", root, "--apply"]);
		assert.equal(code, 0);
		assert.deepEqual(snapshot(root), merged);
	});

	it("completes only the term half when the courses were already re-pointed", () => {
		const root = writeFixture();
		const files = readCurriculum(root);
		// Simulate the first step having run: courses point at the active term,
		// but the redundant term records are still there.
		fs.writeFileSync(
			path.join(root, "curriculum", "courses.json"),
			JSON.stringify(
				{
					...files.courses,
					courses: files.courses.courses.map((course) =>
						COURSE_IDS.includes(course.courseId as (typeof COURSE_IDS)[number])
							? { ...course, termId: ACTIVE_TERM_ID }
							: course,
					),
				},
				null,
				"\t",
			),
		);
		const plan = planConsolidation(readCurriculum(root));
		assert.equal(plan.status, "apply");
		assert.deepEqual(plan.repointedCourses, []);
		assert.deepEqual(new Set(plan.removedTermIds), new Set(REDUNDANT_TERM_IDS));
		applyConsolidation(root, readCurriculum(root), plan);
		assert.equal(readCurriculum(root).terms.terms.length, 2);
	});

	it("refuses on a baseline mismatch, budget conflict or unknown reference", () => {
		assert.throws(
			() => planConsolidation(readCurriculum(writeFixture({ strayTerm: true }))),
			/Unknown same-name term/,
		);
		assert.throws(
			() =>
				planConsolidation(
					readCurriculum(writeFixture({ activeBudget: 60, redundantBudget: 90 })),
				),
			/Budget conflict/,
		);
		assert.throws(
			() =>
				planConsolidation(
					readCurriculum(writeFixture({ extraCourseTermId: REDUNDANT_TERM_IDS[0] })),
				),
			/Unexpected course EXTRA1/,
		);
		assert.throws(
			() =>
				planConsolidation(
					readCurriculum(writeFixture({ skipRedundant: [REDUNDANT_TERM_IDS[1]] })),
				),
			/missing|references missing term/,
		);
	});

	it("refuses without --data-dir and for unknown arguments", () => {
		assert.equal(main([]), 1);
		assert.equal(main(["--data-dir"]), 1);
		assert.equal(main(["--apply"]), 1);
		const root = writeFixture();
		assert.equal(main(["--data-dir", root, "--force"]), 1);
	});

	it("restores both originals when the second write fails", () => {
		const root = writeFixture();
		const before = snapshot(root);
		const files = readCurriculum(root);
		const plan = planConsolidation(files);
		// Make terms.json unwritable by replacing it with a non-empty directory:
		// the atomic rename onto a directory fails after courses.json was written.
		fs.rmSync(path.join(root, "curriculum", "terms.json"));
		fs.mkdirSync(path.join(root, "curriculum", "terms.json", "blocker"), { recursive: true });
		assert.throws(() => applyConsolidation(root, files, plan));
		assert.equal(
			fs.readFileSync(path.join(root, "curriculum", "courses.json"), "utf8"),
			before.courses,
		);
		fs.rmSync(path.join(root, "curriculum", "terms.json"), { recursive: true, force: true });
	});

	it("verifies that only the term fields changed", () => {
		const before = readCurriculum(writeFixture());
		const plan = planConsolidation(before);
		const after = {
			courses: plan.courses!,
			terms: plan.terms!,
		};
		assertOnlyIntendedChanges(before, after);

		const tampered = {
			courses: {
				...plan.courses!,
				chapters: plan.courses!.chapters.map((chapter, index) =>
					index === 0 ? { ...chapter, completedAt: "2030-01-01T00:00:00.000Z" } : chapter,
				),
			},
			terms: plan.terms!,
		};
		assert.throws(() => assertOnlyIntendedChanges(before, tampered), /chapters changed/);
	});
});
