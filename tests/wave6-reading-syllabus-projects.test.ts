import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

// Set LH_DATA_DIR before importing server/store/route modules (birth-stamp discipline).
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave6-rsp-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;

const { PATHS } = await import("../config.ts");
const { formatCodeDefenseCliCommands } = await import("../src/core/code-defense/index.ts");
const { subscribe } = await import("../src/core/events.ts");
const { stores } = await import("../src/server/stores.ts");
const { submitSectionReadingSummary } = await import("../src/server/queue-service.ts");
const { extractTextFromSyllabusBuffer, SyllabusPdfError } = await import(
	"../src/server/syllabus-pdf.ts"
);
const readingRoute = await import("../app/api/reading/summarize/route.ts");
const importSyllabusRoute = await import("../app/api/curriculum/import-syllabus/route.ts");
const localProjectsRoute = await import("../app/api/local-projects/route.ts");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("Wave 6A: Reading Summary Evaluation, Syllabus PDF Upload & Local Projects API", () => {
	it("POST /api/reading/summarize returns deterministic evaluation and maps missed claims cleanly", async () => {
		stores.curriculumStore.writeState({
			terms: [],
			courses: [
				{
					courseId: "ee_101",
					title: "Circuits",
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
		stores.graphStore.appendScopedNode({
			id: "n_kvl_w6",
			canonicalKey: "kirchhoff_voltage_law",
			name: "Kirchhoff Voltage Law",
			statement: "Sum of potential differences around any closed loop equals zero.",
			courseIds: ["ee_101"],
			nodeRole: "concept",
			bearer: { kind: "physical_device", entity: "circuit" },
			regime: ["lumped_element"],
			corePolarity: "conservation",
			kliType: "principle",
			repTags: ["symbolic"],
			surfaceTerms: [{ term: "Kirchhoff Voltage Law", lang: "en" }],
			aliases: ["KVL"],
			provenance: [],
			createdAt: "2026-12-08T00:00:00.000Z",
		});

		// 1. Covered summary including regime via keyPoints
		const coveredRes = await readingRoute.POST(
			new Request("http://localhost/api/reading/summarize", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					nodeId: "n_kvl_w6",
					courseId: "ee_101",
					summaryText:
						"Kirchhoff Voltage Law says the sum of potential differences around a closed loop equals zero.",
					keyPoints: ["lumped element"],
					skipLlmEvaluation: true,
				}),
			}),
		);
		assert.equal(coveredRes.status, 200);
		const coveredBody = (await coveredRes.json()) as {
			ok: boolean;
			recordedEvents: number;
			evaluation: {
				mode: "llm" | "deterministic";
				coveredPoints: string[];
				missedPoints: string[];
				followUpPrompt: string | null;
			};
		};
		assert.equal(coveredBody.ok, true);
		assert.equal(coveredBody.recordedEvents, 1);
		assert.equal(coveredBody.evaluation.mode, "deterministic");
		assert.deepEqual(coveredBody.evaluation.coveredPoints, ["Kirchhoff Voltage Law"]);
		assert.deepEqual(coveredBody.evaluation.missedPoints, []);
		assert.equal(coveredBody.evaluation.followUpPrompt, null);

		// 2. Missed key claim / regime
		const missedRes = await readingRoute.POST(
			new Request("http://localhost/api/reading/summarize", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					nodeId: "n_kvl_w6",
					courseId: "ee_101",
					summaryText: "We studied resistors and capacitors in series.",
				}),
			}),
		);
		assert.equal(missedRes.status, 200);
		const missedBody = (await missedRes.json()) as {
			ok: boolean;
			recordedEvents: number;
			evaluation: {
				mode: "llm" | "deterministic";
				coveredPoints: string[];
				missedPoints: string[];
				followUpPrompt: string | null;
			};
		};
		assert.equal(missedBody.ok, true);
		assert.equal(missedBody.recordedEvents, 1);
		assert.equal(missedBody.evaluation.mode, "deterministic");
		assert.deepEqual(missedBody.evaluation.coveredPoints, []);
		assert.ok(missedBody.evaluation.missedPoints.length >= 1);
		assert.ok(typeof missedBody.evaluation.followUpPrompt === "string");

		const kvlEvents = stores.epistemicStore
			.readEvents()
			.filter((ev) => ev.nodeId === "n_kvl_w6");
		assert.equal(kvlEvents.length, 2);
		assert.equal(kvlEvents[0]?.status, "demonstrated");
		assert.equal(kvlEvents[1]?.status, "failed");

		// 3. Injectable evaluateReadingSummaryFn reports mode="llm"
		const llmResult = await submitSectionReadingSummary(
			{
				nodeId: "n_kvl_w6",
				courseId: "ee_101",
				summaryText: "KVL loop sum is zero under lumped element assumption.",
				nowIso: "2026-12-08T01:00:00.000Z",
			},
			{
				evaluateReadingSummaryFn: () => ({
					coveredNodeIds: ["n_kvl_w6"],
					uncertainNodes: [
						{
							nodeId: "n_kvl_w6",
							reason: "Check high-frequency failure boundary.",
							suggestedAction: "Explain when lumped element breaks down.",
						},
					],
				}),
			},
		);
		assert.equal(llmResult.evaluation.mode, "llm");
		assert.equal(
			llmResult.evaluation.followUpPrompt,
			"Explain when lumped element breaks down.",
		);
		const latestEvent = stores.epistemicStore
			.readEvents()
			.filter((ev) => ev.nodeId === "n_kvl_w6")
			.at(-1);
		assert.equal(latestEvent?.status, "slipped");
	});

	it("POST /api/curriculum/import-syllabus handles multipart/form-data .md upload and rejects corrupt .pdf", async () => {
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
		mdForm.append(
			"milestones",
			JSON.stringify([{ title: "Midterm 1", dueDate: "2026-09-20", kind: "exam" }]),
		);
		mdForm.append("file", new File([mdText], "syllabus.md", { type: "text/markdown" }));

		const okRes = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				body: mdForm,
			}),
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

		// Direct helper check on non-PDF UTF-8 and corrupt PDF
		const decoded = await extractTextFromSyllabusBuffer(
			new TextEncoder().encode("# Chapter 1"),
			"notes.md",
		);
		assert.equal(decoded, "# Chapter 1");
		await assert.rejects(
			() =>
				extractTextFromSyllabusBuffer(
					new TextEncoder().encode("%PDF-1.4\nnot-actually-a-valid-pdf-stream"),
					"broken.pdf",
				),
			SyllabusPdfError,
		);

		// Route error check on corrupt PDF upload
		const badForm = new FormData();
		badForm.append("courseTitle", "Broken PDF Course");
		badForm.append(
			"file",
			new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff])], "corrupt.pdf", {
				type: "application/pdf",
			}),
		);
		const badRes = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				body: badForm,
			}),
		);
		assert.equal(badRes.status, 400);
		const badBody = (await badRes.json()) as { error: string };
		assert.ok(badBody.error.length > 0);
	});

	it("GET/POST /api/local-projects registers a temp repo dir and rejects missing/invalid paths", async () => {
		const repoDir = path.join(TMP_ROOT, "sample-repo");
		fs.mkdirSync(repoDir, { recursive: true });
		const filePath = path.join(TMP_ROOT, "not-a-dir.txt");
		fs.writeFileSync(filePath, "hello", "utf-8");

		const eventsSeen: Array<{ type: string; projectId?: string }> = [];
		const unsub = subscribe((ev) => {
			if (ev.type === "code-defense-changed") {
				eventsSeen.push({ type: ev.type, projectId: ev.projectId });
			}
		});

		try {
			const missingRes = await localProjectsRoute.POST(
				new Request("http://localhost/api/local-projects", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ repoPath: path.join(TMP_ROOT, "does-not-exist") }),
				}),
			);
			assert.equal(missingRes.status, 404);

			const fileRes = await localProjectsRoute.POST(
				new Request("http://localhost/api/local-projects", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ repoPath: filePath }),
				}),
			);
			assert.equal(fileRes.status, 400);

			const postRes = await localProjectsRoute.POST(
				new Request("http://localhost/api/local-projects", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						repoPath: repoDir,
						name: "Sample Repo",
						courseId: "cs_sys",
					}),
				}),
			);
			assert.equal(postRes.status, 200);
			const postBody = (await postRes.json()) as {
				ok: boolean;
				project: { projectId: string; name: string; repoPath: string; courseId?: string };
			};
			assert.equal(postBody.ok, true);
			assert.ok(postBody.project.projectId.startsWith("proj_"));
			assert.equal(postBody.project.name, "Sample Repo");
			assert.equal(postBody.project.repoPath, path.resolve(repoDir));
			assert.equal(postBody.project.courseId, "cs_sys");
			assert.ok(
				eventsSeen.some((e) => e.projectId === postBody.project.projectId),
				"registering local project should emit code-defense-changed",
			);
			assert.deepEqual(fs.readdirSync(repoDir), [], "must never write files into repoDir");

			const getRes = await localProjectsRoute.GET();
			assert.equal(getRes.status, 200);
			const getBody = (await getRes.json()) as {
				projects: Array<{ projectId: string; name: string }>;
				snapshots: unknown[];
				dailySummary: { date: string; hasRecommendation: boolean };
				cliCommands: { hookInstall: string; capture: string; defend: string };
				dataDir?: string;
			};
			assert.equal(getBody.projects.length, 1);
			assert.equal(getBody.projects[0]?.projectId, postBody.project.projectId);
			assert.ok(Array.isArray(getBody.snapshots));
			assert.equal(typeof getBody.dailySummary.hasRecommendation, "boolean");
			const expectedCommands = formatCodeDefenseCliCommands({ dataDir: PATHS.data });
			assert.equal(getBody.dataDir, PATHS.data);
			assert.deepEqual(getBody.cliCommands, expectedCommands);
		} finally {
			unsub();
		}
	});
});
