/**
 * L0 syllabus outline parsing and module grouping (syllabus hierarchy wave).
 *
 * Covers the pure parser used by the curriculum import route, the grouping
 * helper both chapter lists render from, and the flat back-compat behavior for
 * single-heading documents.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

// Set LH_DATA_DIR before importing server/store/route modules (birth-stamp discipline).
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-syllabus-outline-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { parseSyllabusOutline } = await import("../src/core/curriculum/syllabus-outline.ts");
const { outlineToMarkdown, UNGROUPED_OUTLINE_MARKER } = await import("../src/core/dtudy-outline.ts");
const { groupChapters, buildChapterTimeline } = await import("../src/core/curriculum/model.ts");
const { stores } = await import("../src/server/stores.ts");
const importSyllabusRoute = await import("../app/api/curriculum/import-syllabus/route.ts");
const curriculumRoute = await import("../app/api/curriculum/route.ts");
const { extractTextFromSyllabusBuffer, SyllabusPdfError } = await import(
	"../src/server/syllabus-pdf.ts"
);

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("parseSyllabusOutline — two-level syllabus", () => {
	const syllabus = [
		"## 前置模块 · 数学工具与机械振动、波动",
		"",
		"### 01 · 场论所需的数学工具",
		"- 矢量运算：点积、叉积、右手定则及方向判断（Dot Product, Cross Product）。",
		"- 梯度、散度、旋度的基本概念（Gradient, Divergence, Curl）。",
		"",
		"### 02 · 简谐振动与相位关系",
		"- 简谐振动表达式：振幅、角频率、周期、初相位。",
		"- 位移、速度、加速度之间的相位关系（Phasor Diagram）。",
		"",
		"## 第十一章 · 真空中的静电场",
		"",
		"### 07 · 电荷、库仑定律与电场叠加",
		"- 电荷的基本性质及点电荷模型（Point Charge）。",
		"- 库仑定律的矢量形式、适用条件及力的方向判断。",
	].join("\n");

	it("keeps module labels off the schedulable list and groups chapters under them", () => {
		const outline = parseSyllabusOutline(syllabus);
		assert.equal(outline.grouped, true);
		assert.deepEqual(
			outline.chapters.map((c) => c.title),
			["01 · 场论所需的数学工具", "02 · 简谐振动与相位关系", "07 · 电荷、库仑定律与电场叠加"],
		);
		assert.deepEqual(
			outline.chapters.map((c) => c.groupTitle),
			[
				"前置模块 · 数学工具与机械振动、波动",
				"前置模块 · 数学工具与机械振动、波动",
				"第十一章 · 真空中的静电场",
			],
		);
		assert.equal(
			outline.chapters.some((c) => c.title.startsWith("第十一章")),
			false,
			"module headings must not become chapters",
		);
	});

	it("captures the bullet outline as keyPoints, deduped and whitespace-normalized", () => {
		const outline = parseSyllabusOutline(
			[
				"## Module A",
				"### Topic 1",
				"-   First   point ",
				"* First point",
				"• Second point",
			].join("\n"),
		);
		assert.equal(outline.chapters.length, 1);
		assert.deepEqual(outline.chapters[0]!.keyPoints, ["First point", "Second point"]);
	});

	it("ignores prose but keeps marker chapters under the current module", () => {
		const outline = parseSyllabusOutline(
			[
				"## Module A",
				"Some prose that is not a chapter.",
				"Chapter 2: CPU Scheduling",
				"- Runs queues",
				"### Topic 3",
				"- Already covered",
			].join("\n"),
		);
		assert.deepEqual(
			outline.chapters.map((c) => [c.title, c.groupTitle, c.keyPoints.length]),
			[
				["Chapter 2: CPU Scheduling", "Module A", 1],
				["Topic 3", "Module A", 1],
			],
		);
	});

	it("demotes a module label with no chapters beneath it", () => {
		const outline = parseSyllabusOutline(
			["# Module A", "# Module B", "### Topic 1", "- point"].join("\n"),
		);
		assert.deepEqual(
			outline.chapters.map((c) => [c.title, c.groupTitle]),
			[
				["Module A", undefined],
				["Topic 1", "Module B"],
			],
		);
	});

	it("keeps same-titled chapters in different modules apart and merges duplicates in one module", () => {
		const outline = parseSyllabusOutline(
			[
				"## Module A",
				"### 复习课",
				"- a",
				"### 复习课",
				"- b",
				"## Module B",
				"### 复习课",
				"- c",
			].join("\n"),
		);
		assert.deepEqual(
			outline.chapters.map((c) => [c.groupTitle, c.title, c.keyPoints]),
			[
				["Module A", "复习课", ["a", "b"]],
				["Module B", "复习课", ["c"]],
			],
		);
	});

	it("preserves document order when a module label returns later", () => {
		const outline = parseSyllabusOutline(
			[
				"## Module A",
				"### 01 Alpha",
				"- a1",
				"## Module B",
				"### 02 Beta",
				"- b1",
				"## Module A",
				"### 03 Gamma",
				"- a2",
			].join("\n"),
		);
		assert.deepEqual(
			outline.chapters.map((c) => [c.groupTitle, c.title, c.keyPoints]),
			[
				["Module A", "01 Alpha", ["a1"]],
				["Module B", "02 Beta", ["b1"]],
				["Module A", "03 Gamma", ["a2"]],
			],
		);
	});
});

describe("parseSyllabusOutline — flat documents keep their old shape", () => {
	it("treats a single heading level as chapters", () => {
		const outline = parseSyllabusOutline(
			[
				"# Week 1: Limits and Continuity",
				"# Week 2: Derivatives",
				"Chapter 3: Chain Rule",
			].join("\n"),
		);
		assert.equal(outline.grouped, false);
		assert.deepEqual(
			outline.chapters.map((c) => c.title),
			["Week 1: Limits and Continuity", "Week 2: Derivatives", "Chapter 3: Chain Rule"],
		);
		assert.ok(outline.chapters.every((c) => c.groupTitle === undefined));
	});

	it("falls back to non-empty lines when there is no structural marker", () => {
		const outline = parseSyllabusOutline(["Limits", "", "Limits", "Derivatives"].join("\n"));
		assert.equal(outline.grouped, false);
		assert.deepEqual(
			outline.chapters.map((c) => c.title),
			["Limits", "Derivatives"],
		);
	});
});

it("round-trips chapter groups and ungrouped runs in outline revision Markdown", () => {
	const groups = [undefined, "Module A", "Module A", undefined, "Module B", "Module A", undefined];
	const chapters = groups.map((groupTitle, index) => ({
		chapterId: `ch_${index}`,
		courseId: "course",
		order: index + 1,
		title: `Chapter ${index + 1}`,
		groupTitle,
		keyPoints: [`point ${index + 1}`],
		materializationStatus: "skeleton" as const,
		nodeIds: [],
	}));
	const markdown = outlineToMarkdown(chapters);
	assert.match(markdown, /^## Module A$/m);
	assert.match(markdown, /^### Chapter 1$/m);
	assert.equal(markdown.split("\n").filter((line) => line === UNGROUPED_OUTLINE_MARKER).length, 3);
	const expected = chapters.map(({ title, groupTitle, keyPoints }) => ({ title, ...(groupTitle ? { groupTitle } : {}), keyPoints }));
	assert.deepEqual(parseSyllabusOutline(markdown), { grouped: true, chapters: expected });
	const flat = chapters.filter((chapter) => !chapter.groupTitle);
	const flatMarkdown = outlineToMarkdown(flat);
	assert.ok(!flatMarkdown.includes(UNGROUPED_OUTLINE_MARKER));
	assert.deepEqual(parseSyllabusOutline(flatMarkdown), { grouped: false, chapters: expected.filter((chapter) => !chapter.groupTitle) });
	assert.deepEqual(parseSyllabusOutline(UNGROUPED_OUTLINE_MARKER).chapters, []);
});

describe("groupChapters / buildChapterTimeline", () => {
	const chapter = (id: string, order: number, title: string, groupTitle?: string) => ({
		chapterId: id,
		courseId: "phy",
		order,
		title,
		targetDate: "2026-12-10",
		materializationStatus: "skeleton" as const,
		nodeIds: [],
		...(groupTitle ? { groupTitle } : {}),
	});

	const chapters = [
		chapter("ch_1", 1, "Ungrouped intro"),
		chapter("ch_2", 2, "01 · Topic", "Module A"),
		chapter("ch_3", 3, "02 · Topic", "Module A"),
		chapter("ch_4", 4, "03 · Topic", "Module B"),
		chapter("ch_5", 5, "Ungrouped outro"),
	];

	it("groups by module and keeps ungrouped chapters in place", () => {
		const groups = groupChapters(chapters);
		assert.deepEqual(
			groups.map((g) => [g.title, g.chapters.map((c) => c.chapterId)]),
			[
				[null, ["ch_1"]],
				["Module A", ["ch_2", "ch_3"]],
				["Module B", ["ch_4"]],
				[null, ["ch_5"]],
			],
		);
	});

	it("emits a header per module and hides chapters of collapsed modules", () => {
		const groups = groupChapters(chapters);
		assert.deepEqual(
			buildChapterTimeline(groups).map((e) =>
				e.kind === "group" ? `group:${e.title}` : `chapter:${e.chapter.chapterId}`,
			),
			[
				"chapter:ch_1",
				"group:Module A",
				"chapter:ch_2",
				"chapter:ch_3",
				"group:Module B",
				"chapter:ch_4",
				"chapter:ch_5",
			],
		);

		const collapsed = buildChapterTimeline(groups, (g) => g.title === "Module A");
		assert.deepEqual(
			collapsed.map((e) =>
				e.kind === "group" ? `group:${e.title}:${e.collapsed}` : `chapter:${e.chapter.chapterId}`,
			),
			[
				"chapter:ch_1",
				"group:Module A:true",
				"group:Module B:false",
				"chapter:ch_4",
				"chapter:ch_5",
			],
		);
	});

	it("keeps a returning module label in document order instead of merging its runs", () => {
		const repeated = [
			chapter("ch_a1", 1, "Alpha", "Module A"),
			chapter("ch_b1", 2, "Beta", "Module B"),
			chapter("ch_a2", 3, "Gamma", "Module A"),
		];
		const groups = groupChapters(repeated);
		assert.deepEqual(
			groups.map((g) => [g.title, g.chapters.map((c) => c.chapterId)]),
			[
				["Module A", ["ch_a1"]],
				["Module B", ["ch_b1"]],
				["Module A", ["ch_a2"]],
			],
		);
		assert.notEqual(groups[0]!.key, groups[2]!.key);
		// The documented invariant: the rendered timeline equals the order sequence.
		assert.deepEqual(
			buildChapterTimeline(groups).map((e) =>
				e.kind === "group" ? `group:${e.title}` : e.chapter.chapterId,
			),
			["group:Module A", "ch_a1", "group:Module B", "ch_b1", "group:Module A", "ch_a2"],
		);
	});
});

describe("POST /api/curriculum/import-syllabus — module grouping", () => {
	it("persists groupTitle and keyPoints and keeps module labels out of the chapter list", async () => {
		const res = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseTitle: "Physics II",
					courseId: "phy_grouped",
					termTitle: "Fall 2026",
					startDate: "2026-12-10",
					endDate: "2026-12-20",
					syllabusText: [
						"## 模块 A · 数学工具",
						"",
						"### 01 · 矢量运算",
						"- 点积与叉积",
						"- 右手定则",
						"",
						"### 02 · 简单振动",
						"- 相位关系",
						"",
						"## 模块 B · 静电场",
						"",
						"### 03 · 库仑定律",
						"- 电场叠加",
					].join("\n"),
				}),
			}),
		);
		assert.equal(res.status, 200);
		const body = (await res.json()) as {
			ok: boolean;
			chapters: Array<{
				order: number;
				title: string;
				groupTitle?: string;
				keyPoints?: string[];
				targetDate: string;
				materializationStatus: string;
			}>;
		};
		assert.equal(body.ok, true);
		assert.deepEqual(
			body.chapters.map((c) => [c.order, c.title, c.groupTitle]),
			[
				[1, "01 · 矢量运算", "模块 A · 数学工具"],
				[2, "02 · 简单振动", "模块 A · 数学工具"],
				[3, "03 · 库仑定律", "模块 B · 静电场"],
			],
		);
		assert.deepEqual(body.chapters[0]!.keyPoints, ["点积与叉积", "右手定则"]);
		assert.deepEqual(body.chapters[2]!.keyPoints, ["电场叠加"]);
		assert.equal(body.chapters[0]!.targetDate, "2026-12-10");
		assert.equal(body.chapters[2]!.targetDate, "2026-12-20");
		assert.ok(body.chapters.every((c) => c.materializationStatus === "skeleton"));

		const persisted = stores.curriculumStore
			.readCourses()
			.chapters.filter((chapter) => chapter.courseId === "phy_grouped");
		assert.equal(persisted.length, 3);
		assert.ok(!persisted.some((chapter) => chapter.title.startsWith("模块")));
		assert.deepEqual(
			persisted.map((chapter) => chapter.groupTitle),
			["模块 A · 数学工具", "模块 A · 数学工具", "模块 B · 静电场"],
		);
		assert.deepEqual(persisted[1]!.keyPoints, ["相位关系"]);
	});

	it("keeps an existing term's dates and applies the explicit course window to chapters", async () => {
		const termRes = await curriculumRoute.POST(
			new Request("http://localhost/api/curriculum", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "createTerm",
					name: "Reused Term",
					startDate: "2026-09-01",
					endDate: "2026-12-30",
				}),
			}),
		);
		assert.equal(termRes.status, 200);
		const createdTerm = ((await termRes.json()) as { value: { term: { termId: string } } }).value
			.term;
		const termId = createdTerm.termId;

		const importCourse = (courseId: string, dates: { startDate: string; endDate: string }, syllabusText: string) =>
			importSyllabusRoute.POST(
				new Request("http://localhost/api/curriculum/import-syllabus", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						courseTitle: "Reused Term Course",
						courseId,
						termId,
						...dates,
						syllabusText,
					}),
				}),
			);

		const first = await importCourse(
			"course_reused_term_a",
			{ startDate: "2027-01-01", endDate: "2027-01-11" },
			["# Week 1", "# Week 2"].join("\n"),
		);
		assert.equal(first.status, 200);

		const second = await importCourse(
			"course_reused_term_b",
			{ startDate: "2027-02-01", endDate: "2027-02-03" },
			["# Week 1", "# Week 2", "# Week 3"].join("\n"),
		);
		assert.equal(second.status, 200);
		const body = (await second.json()) as {
			term: { termId: string; startDate: string; endDate: string };
			chapters: Array<{ targetDate: string }>;
		};
		assert.equal(body.term.termId, termId);
		// The explicit course window dates the chapters; the term keeps its own range.
		assert.deepEqual(
			body.chapters.map((c) => c.targetDate),
			["2027-02-01", "2027-02-02", "2027-02-03"],
		);

		const persistedTerms = stores.curriculumStore
			.readTerms()
			.filter((term) => term.termId === termId);
		assert.equal(persistedTerms.length, 1);
		assert.equal(persistedTerms[0]!.startDate, "2026-09-01");
		assert.equal(persistedTerms[0]!.endDate, "2026-12-30");
	});

	it("rejects a termId that does not exist instead of guessing a binding", async () => {
		const res = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseTitle: "Unknown Term Course",
					courseId: "course_unknown_term",
					termId: "term_missing",
					syllabusText: ["# Week 1"].join("\n"),
				}),
			}),
		);
		assert.equal(res.status, 404);
	});

	it("imports a self-paced course with no term and no invented dates", async () => {
		const res = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseTitle: "Self Paced Course",
					courseId: "course_self_paced",
					syllabusText: ["# Week 1", "# Week 2"].join("\n"),
				}),
			}),
		);
		assert.equal(res.status, 200);
		const body = (await res.json()) as {
			term?: unknown;
			course: { courseId: string; termId?: string };
			chapters: Array<{ targetDate?: string }>;
		};
		assert.equal(body.term, undefined);
		assert.equal(body.course.termId, undefined);
		assert.ok(body.chapters.every((c) => c.targetDate === undefined));
	});

	it("rejects a second import of the same courseId with 409", async () => {
		const payload = JSON.stringify({
			courseTitle: "Duplicate Course",
			courseId: "course_duplicate",
			syllabusText: ["# Week 1"].join("\n"),
		});
		const first = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: payload,
			}),
		);
		assert.equal(first.status, 200);
		const second = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: payload,
			}),
		);
		assert.equal(second.status, 409);
		const secondBody = (await second.json()) as { code: string };
		assert.equal(secondBody.code, "course_exists");
	});

	it("rejects unparseable term dates instead of silently using today", async () => {
		const res = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseTitle: "Bad Date Course",
					startDate: "definitely-not-a-date",
					syllabusText: ["# Week 1", "# Week 2"].join("\n"),
				}),
			}),
		);
		assert.equal(res.status, 400);
		const body = (await res.json()) as { error: string };
		assert.match(body.error, /startDate/);
	});

	it("handles multipart/form-data .md upload and rejects corrupt .pdf", async () => {
		const mdText = [
			"# Week 1: Limits and Continuity",
			"# Week 2: Derivatives",
			"Chapter 3: Chain Rule",
		].join("\n");
		const mdForm = new FormData();
		mdForm.append("courseTitle", "Calculus I");
		mdForm.append("termTitle", "Fall 2026");
		mdForm.append("courseId", "calc_101");
		mdForm.append("startDate", "2026-09-01");
		mdForm.append("endDate", "2026-10-01");
		mdForm.append("milestones", JSON.stringify([{ title: "Midterm 1", dueDate: "2026-09-20", kind: "exam" }]));
		mdForm.append("file", new File([mdText], "syllabus.md", { type: "text/markdown" }));

		const okRes = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", { method: "POST", body: mdForm }),
		);
		assert.equal(okRes.status, 200);
		const okBody = (await okRes.json()) as {
			ok: boolean;
			course: { courseId: string; title: string };
			chapters: Array<{ title: string }>;
			milestones: Array<{ title: string; kind: string }>;
		};
		assert.equal(okBody.ok, true);
		assert.equal(okBody.course.courseId, "calc_101");
		assert.equal(okBody.chapters.length, 3);
		assert.equal(okBody.chapters[0]?.title, "Week 1: Limits and Continuity");
		assert.equal(okBody.milestones.length, 1);
		assert.equal(okBody.milestones[0]?.kind, "exam");

		const decoded = await extractTextFromSyllabusBuffer(new TextEncoder().encode("# Chapter 1"), "notes.md");
		assert.equal(decoded, "# Chapter 1");
		await assert.rejects(
			() => extractTextFromSyllabusBuffer(new TextEncoder().encode("%PDF-1.4\nnot-actually-a-valid-pdf-stream"), "broken.pdf"),
			SyllabusPdfError,
		);

		const badForm = new FormData();
		badForm.append("courseTitle", "Broken PDF Course");
		badForm.append("file", new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff])], "corrupt.pdf", { type: "application/pdf" }));
		const badRes = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", { method: "POST", body: badForm }),
		);
		assert.equal(badRes.status, 400);
		const badBody = (await badRes.json()) as { error: string };
		assert.ok(badBody.error.length > 0);
	});
});
