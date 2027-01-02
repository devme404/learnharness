/**
 * F1 — reading-summary write boundary.
 *
 * The reading-summary route must derive ownership from the persisted chat,
 * reject invalid batches before evaluation, and write only the approved,
 * per-node evaluator results. These tests exercise both HTTP and the service
 * boundary against isolated stores.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-reading-scope-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { subscribe } = await import("../src/core/events.ts");
const { stores } = await import("../src/server/stores.ts");
const {
	submitSectionReadingSummary,
	getTodayQueue,
	QueueServiceError,
} = await import("../src/server/queue-service.ts");
const readingRoute = await import("../app/api/reading/summarize/route.ts");
const chatRoute = await import("../app/api/chats/route.ts");
const { evaluateSectionReadingSummary } = await import(
	"../src/agent/consolidation/reading-summary.ts"
);

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function scopedNode(
	id: string,
	name: string,
	courseIds: string[],
	nodeRole: "concept" | "supporting" = "concept",
	aliases: string[] = [],
) {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `SENTINEL statement of ${name}`,
		courseIds,
		nodeRole,
		bearer: { kind: "abstract_formal" as const, entity: "entity" },
		regime: [] as string[],
		corePolarity: "positive",
		kliType: "principle" as const,
		repTags: [] as string[],
		surfaceTerms: [],
		aliases,
		provenance: [] as Array<{ chatId: string; messageId: string }>,
		createdAt: "2026-12-01T00:00:00.000Z",
		enrichmentStatus: "complete" as const,
	};
}

const N = {
	t: "n_t",
	x: "n_x",
	y: "n_y",
	u: "n_u",
	p: "n_p",
	q: "n_q",
} as const;

const CH = {
	a: "ch_a",
	y: "ch_y",
	b: "ch_b",
	empty: "ch_empty_a",
} as const;

let chatA = "";
let chatAChapter = "";
let chatB = "";
let chatY = "";

before(async () => {
	stores.curriculumStore.writeState({
		terms: [
			{
				termId: "term_fixture",
				name: "Fixture term",
				startDate: "2026-01-01",
				endDate: "2026-12-31",
				active: true,
			},
		],
		courses: [
			{
				courseId: "course_a",
				termId: "term_fixture",
				title: "Probability A",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
			{
				courseId: "course_b",
				termId: "term_fixture",
				title: "Circuits B",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [
			{
				chapterId: CH.a,
				courseId: "course_a",
				order: 1,
				title: "Shared Chapter Title",
				materializationStatus: "materialized",
				nodeIds: [N.t, N.x, N.p],
			},
			{
				chapterId: CH.b,
				courseId: "course_b",
				order: 1,
				title: "Shared Chapter Title",
				materializationStatus: "materialized",
				nodeIds: [N.u, N.p],
			},
			{
				chapterId: CH.y,
				courseId: "course_a",
				order: 2,
				title: "Other A Chapter",
				materializationStatus: "materialized",
				nodeIds: [N.y],
			},
			{
				chapterId: CH.empty,
				courseId: "course_a",
				order: 3,
				title: "Empty Chapter",
				materializationStatus: "materialized",
				nodeIds: [],
			},
		],
		milestones: [],
		constraints: [],
	});
	for (const node of [
		scopedNode(N.t, "TARGET_T", ["course_a"], "concept", ["T alias"]),
		scopedNode(N.x, "NON_TARGET_X", ["course_a"]),
		scopedNode(N.y, "OTHER_CHAPTER_Y", ["course_a"]),
		scopedNode(N.u, "EXCLUSIVE_U", ["course_b"]),
		scopedNode(N.p, "SHARED_PREREQUISITE_P", ["course_a", "course_b"]),
		scopedNode(N.q, "TWO_HOP_Q", ["course_a"]),
	]) {
		stores.graphStore.appendScopedNode(node);
	}
	const provenance = [{ chatId: "fixture", messageId: "fixture" }];
	for (const chain of [
		{ id: "arg_p_t", premises: [N.p], conclusion: N.t },
		{ id: "arg_q_p", premises: [N.q], conclusion: N.p },
		{ id: "arg_u_t", premises: [N.u], conclusion: N.t },
	]) {
		stores.graphStore.appendChain({
			...chain,
			provenance,
			createdAt: "2026-12-01T00:00:00.000Z",
		});
	}

	async function create(body: Record<string, unknown>): Promise<string> {
		const res = await chatRoute.POST(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		if (res.status !== 200) assert.fail(await res.text());
		return ((await res.json()) as { id: string }).id;
	}

	chatA = await create({
		title: "A single target",
		learningContext: { courseId: "course_a", goal: "Learn T" },
		graphContext: { propositions: [{ id: N.t }] },
	});
	chatAChapter = await create({
		title: "A chapter target",
		learningContext: { courseId: "course_a", chapterId: CH.a, goal: "Learn T in chapter" },
		graphContext: { propositions: [{ id: N.t }] },
	});
	chatB = await create({
		title: "B single target",
		learningContext: { courseId: "course_b", goal: "Learn U" },
		graphContext: { propositions: [{ id: N.u }] },
	});
	chatY = await create({
		title: "A other chapter",
		learningContext: { courseId: "course_a", chapterId: CH.y, goal: "Learn Y" },
		graphContext: { propositions: [{ id: N.y }] },
	});
});

let isoSeq = 0;
function iso(): string {
	isoSeq += 1;
	return `2026-12-15T01:00:${String(isoSeq).padStart(2, "0")}.000Z`;
}

function readingEvents() {
	return stores.epistemicStore
		.readEvents()
		.filter((event) => event.sourceKind === "section_summary");
}

function readingEventIds(): string[] {
	return readingEvents().map((event) => event.eventId);
}

async function postSummary(body: Record<string, unknown>): Promise<Response> {
	return readingRoute.POST(
		new Request("http://test/api/reading/summarize", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				summaryText: "TARGET_T means SENTINEL statement of TARGET_T.",
				skipLlmEvaluation: true,
				...body,
			}),
		}),
	);
}

async function expectNoWrite(
	body: Record<string, unknown>,
	status: number,
): Promise<string> {
	const before = readingEventIds();
	const queueBefore = JSON.stringify(
		await getTodayQueue({ nowMs: Date.parse("2026-12-15T00:00:00.000Z") }),
	);
	const curriculumBefore = JSON.stringify(stores.curriculumStore.readState());
	const seen: string[] = [];
	const unsub = subscribe((event) => {
		if (event.type === "epistemic-changed" || event.type === "queue-changed") {
			seen.push(event.type);
		}
	});
	try {
		const res = await postSummary(body);
		const payload = (await res.json()) as { code?: string };
		assert.equal(res.status, status, `${JSON.stringify(body)}: ${JSON.stringify(payload)}`);
		assert.deepEqual(readingEventIds(), before, "a rejected summary writes no event");
		assert.equal(
			JSON.stringify(await getTodayQueue({ nowMs: Date.parse("2026-12-15T00:00:00.000Z") })),
			queueBefore,
			"a rejected summary leaves the persisted queue unchanged",
		);
		assert.equal(
			JSON.stringify(stores.curriculumStore.readState()),
			curriculumBefore,
			"a rejected summary leaves course progress unchanged",
		);
		assert.deepEqual(seen, [], "a rejected summary emits no success notification");
		return payload.code ?? "";
	} finally {
		unsub();
	}
}

describe("F1 reading-summary ownership and target validation", () => {
	it("records an A summary without an explicit courseId in A with one success notification", async () => {
		const before = readingEventIds().length;
		const seen: string[] = [];
		const unsub = subscribe((event) => {
			if (event.type === "epistemic-changed" || event.type === "queue-changed") {
				seen.push(event.type);
			}
		});
		try {
			const res = await postSummary({ chatId: chatA, nodeId: N.t });
			if (res.status !== 200) assert.fail(await res.text());
			const body = (await res.json()) as {
				recordedEvents: number;
				nodeIds: string[];
				courseId?: string;
				evaluation: { mode: string };
			};
			assert.equal(body.recordedEvents, 1);
			assert.deepEqual(body.nodeIds, [N.t]);
			assert.equal(body.courseId, "course_a");
			assert.equal(body.evaluation.mode, "deterministic");
		} finally {
			unsub();
		}
		const written = readingEvents().slice(before);
		assert.equal(written.length, 1);
		assert.equal(written[0]!.courseId, "course_a");
		assert.equal(written[0]!.nodeId, N.t);
		assert.equal(written[0]!.status, "demonstrated");
		assert.deepEqual(seen.sort(), ["epistemic-changed", "queue-changed"]);
	});

	it("rejects cross-course, cross-chapter, non-target, shared-prerequisite and mixed batches without writing", async () => {
		const cases: Array<[Record<string, unknown>, number]> = [
			[{ chatId: chatA, courseId: "course_b", nodeId: N.t }, 400],
			[{ chatId: chatA, chapterId: CH.b, nodeId: N.t }, 400],
			[{ chatId: chatA, chapterId: CH.y, nodeId: N.t }, 400],
			[{ chatId: chatA, nodeId: N.x }, 400],
			[{ chatId: chatA, nodeId: N.y }, 400],
			[{ chatId: chatA, nodeId: N.p }, 400],
			[{ chatId: chatA, nodeIds: [N.t, N.u] }, 400],
			[{ chatId: chatA, nodeId: N.t, nodeIds: [N.x] }, 400],
			[{ chatId: "chat_missing", courseId: "course_b", nodeId: "n_ghost" }, 404],
			[{ chatId: "chat_missing", nodeId: N.t }, 404],
			[{ chatId: chatA, nodeId: "n_ghost" }, 404],
		];
		for (const [body, status] of cases) {
			await expectNoWrite(body, status);
		}
	});

	it("rejects blank, mistyped and missing explicit target fields at the route boundary", async () => {
		const cases: Array<[Record<string, unknown>, number]> = [
			[{ chatId: chatA, nodeId: "" }, 400],
			[{ chatId: chatA, nodeId: 12 }, 400],
			[{ chatId: chatA, nodeId: [] }, 400],
			[{ chatId: chatA, nodeIds: [N.t, 4] }, 400],
			[{ chatId: chatA, nodeIds: [N.t, ""] }, 400],
			[{ chatId: chatA, nodeIds: N.t }, 400],
			[{ chatId: chatA }, 400],
		];
		for (const [body, status] of cases) {
			await expectNoWrite(body, status);
		}
	});

	it("keeps standalone reading targets, chapter narrowing, alias dedupe and course-less events correct", async () => {
		const chapter = await postSummary({ chapterId: CH.b });
		if (chapter.status !== 200) assert.fail(await chapter.text());
		const chapterBody = (await chapter.json()) as {
			nodeIds: string[];
			courseId?: string;
			recordedEvents: number;
		};
		assert.deepEqual([...chapterBody.nodeIds].sort(), [N.p, N.u].sort());
		assert.equal(chapterBody.courseId, "course_b");
		assert.equal(chapterBody.recordedEvents, 2);
		const chapterEvents = readingEvents().filter(
			(event) => event.courseId === "course_b" && chapterBody.nodeIds.includes(event.nodeId),
		);
		assert.equal(chapterEvents.length, 2);

		const nodeOnly = await postSummary({ nodeId: N.t, nowIso: iso() });
		if (nodeOnly.status !== 200) assert.fail(await nodeOnly.text());
		const nodeOnlyBody = (await nodeOnly.json()) as { courseId?: string; recordedEvents: number };
		assert.equal(nodeOnlyBody.courseId, undefined);
		assert.equal(nodeOnlyBody.recordedEvents, 1);
		const nodeEvent = readingEvents().at(-1)!;
		assert.equal(nodeEvent.nodeId, N.t);
		assert.equal(nodeEvent.courseId, undefined);

		const courseOnly = await submitSectionReadingSummary({
			courseId: "course_a",
			nodeId: N.t,
			summaryText: "TARGET_T means SENTINEL statement of TARGET_T.",
			nowIso: iso(),
		});
		assert.equal(courseOnly.courseId, "course_a");
		assert.equal(courseOnly.recordedEvents, 1);

		const shared = await postSummary({ nodeId: N.p, nowIso: iso() });
		if (shared.status !== 200) assert.fail(await shared.text());
		const sharedEvent = readingEvents().at(-1)!;
		assert.equal(sharedEvent.nodeId, N.p);
		assert.equal(sharedEvent.courseId, undefined);

		const alias = await submitSectionReadingSummary({
			nodeId: N.t,
			nodeIds: [N.t],
			summaryText: "TARGET_T means SENTINEL statement of TARGET_T.",
			nowIso: iso(),
		});
		assert.equal(alias.recordedEvents, 1);

		const narrowed = await postSummary({ chapterId: CH.a, nodeId: N.t, nowIso: iso() });
		if (narrowed.status !== 200) assert.fail(await narrowed.text());
		assert.deepEqual(((await narrowed.json()) as { nodeIds: string[] }).nodeIds, [N.t]);

		const chatNarrowed = await postSummary({
			chatId: chatA,
			chapterId: CH.a,
			nodeId: N.t,
			nowIso: iso(),
		});
		if (chatNarrowed.status !== 200) assert.fail(await chatNarrowed.text());
		assert.deepEqual(((await chatNarrowed.json()) as { nodeIds: string[] }).nodeIds, [N.t]);

		const emptyChapter = await postSummary({ chapterId: CH.empty, nowIso: iso() });
		if (emptyChapter.status !== 400) assert.fail(await emptyChapter.text());
	});

	it("writes only approved per-node evaluator output and never fabricates mastery", async () => {
		const before = readingEventIds().length;
		const filtered = await submitSectionReadingSummary(
			{
				chatId: chatA,
				nodeId: N.t,
				summaryText: "TARGET_T summary",
				nowIso: iso(),
			},
			{
				evaluateReadingSummaryFn: () => ({
					coveredNodeIds: [N.t],
					suggestedEvents: [
						{
							nodeId: N.t,
							status: "demonstrated",
							courseId: "course_b",
							tierEvaluated: 2,
						},
						{ nodeId: N.u, status: "demonstrated" },
					],
				}),
			},
		);
		assert.equal(filtered.recordedEvents, 1);
		const filteredEvent = readingEvents().at(-1)!;
		assert.equal(filteredEvent.nodeId, N.t);
		assert.equal(filteredEvent.courseId, "course_a");
		assert.equal(filteredEvent.tierEvaluated, 2);
		assert.equal(readingEventIds().length, before + 1);

		const noBasis = readingEventIds().length;
		const seen: string[] = [];
		const unsub = subscribe((event) => {
			if (event.type === "epistemic-changed" || event.type === "queue-changed") {
				seen.push(event.type);
			}
		});
		try {
			const noEvents = await submitSectionReadingSummary(
				{
					chatId: chatA,
					nodeId: N.t,
					summaryText: "TARGET_T summary",
					nowIso: iso(),
				},
				{
					evaluateReadingSummaryFn: () => ({
						coveredNodeIds: [],
						omittedPremises: [],
						uncertainNodes: [],
						suggestedEvents: [],
					}),
				},
			);
			assert.equal(noEvents.recordedEvents, 0);
			assert.equal(noEvents.evaluation.mode, "llm");
		} finally {
			unsub();
		}
		assert.deepEqual(readingEventIds().length, noBasis);
		assert.deepEqual(seen, []);

		const negative = await submitSectionReadingSummary({
			chatId: chatA,
			nodeId: N.t,
			summaryText: "Capacitor plates store charge in an electric field.",
			nowIso: iso(),
		});
		assert.equal(negative.recordedEvents, 1);
		const negativeEvent = readingEvents().at(-1)!;
		assert.notEqual(negativeEvent.status, "demonstrated");
	});

	it("keeps concurrent A/B evaluations in their own chats and releases revoked scope with zero writes", async () => {
		let releaseA!: (value: unknown) => void;
		const gateA = new Promise((resolve) => {
			releaseA = resolve;
		});
		let startA!: () => void;
		const startedA = new Promise<void>((resolve) => {
			startA = resolve;
		});
		const aPromise = submitSectionReadingSummary(
			{
				chatId: chatA,
				nodeId: N.t,
				summaryText: "TARGET_T summary",
				nowIso: iso(),
			},
			{
				evaluateReadingSummaryFn: async () => {
					startA();
					await gateA;
					return { coveredNodeIds: [N.t] };
				},
			},
		);
		await startedA;

		const bResult = await submitSectionReadingSummary(
			{
				chatId: chatB,
				nodeId: N.u,
				summaryText: "EXCLUSIVE_U summary",
				nowIso: iso(),
			},
			{ evaluateReadingSummaryFn: () => ({ coveredNodeIds: [N.u] }) },
		);
		assert.equal(bResult.recordedEvents, 1);
		releaseA(undefined);
		const aResult = await aPromise;
		assert.equal(aResult.recordedEvents, 1);
		assert.equal(aResult.courseId, "course_a");
		assert.ok(
			readingEvents().some(
				(event) => event.nodeId === N.t && event.courseId === "course_a",
			),
		);
		const bEvent = readingEvents().find((event) => event.nodeId === N.u);
		assert.equal(bEvent?.courseId, "course_b");

		let releaseRevoked!: (value: unknown) => void;
		const gateRevoked = new Promise((resolve) => {
			releaseRevoked = resolve;
		});
		let startRevoked!: () => void;
		const startedRevoked = new Promise<void>((resolve) => {
			startRevoked = resolve;
		});
		const beforeRevoked = readingEventIds();
		const seen: string[] = [];
		const unsub = subscribe((event) => {
			if (event.type === "epistemic-changed" || event.type === "queue-changed") {
				seen.push(event.type);
			}
		});
		try {
			const revokedPromise = submitSectionReadingSummary(
				{
					chatId: chatY,
					nodeId: N.y,
					summaryText: "OTHER_CHAPTER_Y summary",
					nowIso: iso(),
				},
				{
					evaluateReadingSummaryFn: async () => {
						startRevoked();
						await gateRevoked;
						return { coveredNodeIds: [N.y] };
					},
				},
			);
			await startedRevoked;
			const snapshot = stores.curriculumStore.readCourses();
			stores.curriculumStore.writeState({
				terms: stores.curriculumStore.readTerms(),
				courses: snapshot.courses,
				chapters: snapshot.chapters.filter((chapter) => chapter.chapterId !== CH.y),
				milestones: snapshot.milestones,
				constraints: stores.curriculumStore.readConstraints().constraints,
			});
			try {
				releaseRevoked(undefined);
				await assert.rejects(
					revokedPromise,
					(error: unknown) =>
						error instanceof QueueServiceError && error.status === 409,
				);
			} finally {
				stores.curriculumStore.writeState({
					terms: stores.curriculumStore.readTerms(),
					courses: snapshot.courses,
					chapters: snapshot.chapters,
					milestones: snapshot.milestones,
					constraints: stores.curriculumStore.readConstraints().constraints,
				});
			}
		} finally {
			unsub();
		}
		assert.deepEqual(readingEventIds(), beforeRevoked);
		assert.deepEqual(seen, []);
	});

	it("supports bilingual CJK deterministic fallback without fabricating English regime_bypassed", async () => {
		const zhResult = await evaluateSectionReadingSummary({
			sectionTitle: "Electrostatics",
			learnerSummary: "高斯定理说明封闭曲面的电通量正比于内部净电荷。",
			chapterPropositions: [
				{
					nodeId: "n_gauss",
					name: "Gauss's Law",
					statement: "The electric flux through a closed surface equals enclosed charge divided by epsilon zero.",
					regime: ["electrostatics in vacuum"],
					surfaceTerms: [{ term: "高斯定理", lang: "zh", courseId: "PHYS101" }],
				},
			],
			nowIso: "2026-12-29T08:00:00.000Z",
		});
		assert.deepEqual(zhResult.coveredNodeIds, ["n_gauss"]);
		assert.equal(zhResult.suggestedEvents[0]?.status, "demonstrated");

		const llmResult = await evaluateSectionReadingSummary({
			sectionTitle: "Electrostatics",
			learnerSummary: "Summary",
			chapterPropositions: [
				{ nodeId: "n_gauss", name: "Gauss's Law", statement: "Flux law", regime: ["vacuum"] },
			],
			evaluateFn: () => ({
				coveredNodeIds: ["n_gauss"],
				omittedPremises: [{ nodeId: "n_gauss", reason: "Minor phrasing note" }],
			}),
			nowIso: "2026-12-29T08:00:00.000Z",
		});
		assert.equal(llmResult.suggestedEvents[0]?.status, "demonstrated");
		assert.equal(llmResult.suggestedEvents[0]?.regimeTag, "vacuum");
	});

	it("POST /api/reading/summarize returns deterministic evaluation, maps missed claims, and supports LLM evaluator", async () => {
		stores.graphStore.appendScopedNode({
			id: "n_kvl_w6",
			canonicalKey: "kirchhoff_voltage_law",
			name: "Kirchhoff Voltage Law",
			statement: "Sum of potential differences around any closed loop equals zero.",
			courseIds: ["course_a"],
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

		const coveredRes = await readingRoute.POST(
			new Request("http://localhost/api/reading/summarize", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					nodeId: "n_kvl_w6",
					courseId: "course_a",
					summaryText: "Kirchhoff Voltage Law says the sum of potential differences around a closed loop equals zero.",
					keyPoints: ["lumped element"],
					skipLlmEvaluation: true,
				}),
			}),
		);
		assert.equal(coveredRes.status, 200);
		const coveredBody = (await coveredRes.json()) as {
			ok: boolean;
			recordedEvents: number;
			evaluation: { mode: "llm" | "deterministic"; coveredPoints: string[]; missedPoints: string[]; followUpPrompt: string | null };
		};
		assert.equal(coveredBody.ok, true);
		assert.equal(coveredBody.recordedEvents, 1);
		assert.equal(coveredBody.evaluation.mode, "deterministic");
		assert.deepEqual(coveredBody.evaluation.coveredPoints, ["Kirchhoff Voltage Law"]);
		assert.deepEqual(coveredBody.evaluation.missedPoints, []);
		assert.equal(coveredBody.evaluation.followUpPrompt, null);

		const missedRes = await readingRoute.POST(
			new Request("http://localhost/api/reading/summarize", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					nodeId: "n_kvl_w6",
					courseId: "course_a",
					summaryText: "We studied resistors and capacitors in series.",
				}),
			}),
		);
		assert.equal(missedRes.status, 200);
		const missedBody = (await missedRes.json()) as {
			ok: boolean;
			recordedEvents: number;
			evaluation: { mode: "llm" | "deterministic"; coveredPoints: string[]; missedPoints: string[]; followUpPrompt: string | null };
		};
		assert.equal(missedBody.evaluation.mode, "deterministic");
		assert.deepEqual(missedBody.evaluation.coveredPoints, []);
		assert.ok(missedBody.evaluation.missedPoints.length >= 1);
		assert.ok(typeof missedBody.evaluation.followUpPrompt === "string");

		const kvlEvents = stores.epistemicStore.readEvents().filter((ev) => ev.nodeId === "n_kvl_w6");
		assert.equal(kvlEvents.length, 2);
		assert.equal(kvlEvents[0]?.status, "demonstrated");
		assert.equal(kvlEvents[1]?.status, "failed");

		const llmResult = await submitSectionReadingSummary(
			{
				nodeId: "n_kvl_w6",
				courseId: "course_a",
				summaryText: "KVL loop sum is zero under lumped element assumption.",
				nowIso: "2026-12-08T01:00:00.000Z",
			},
			{
				evaluateReadingSummaryFn: () => ({
					coveredNodeIds: ["n_kvl_w6"],
					uncertainNodes: [{ nodeId: "n_kvl_w6", reason: "Check high-frequency failure boundary.", suggestedAction: "Explain when lumped element breaks down." }],
				}),
			},
		);
		assert.equal(llmResult.evaluation.mode, "llm");
		assert.equal(llmResult.evaluation.followUpPrompt, "Explain when lumped element breaks down.");
		const latestEvent = stores.epistemicStore.readEvents().filter((ev) => ev.nodeId === "n_kvl_w6").at(-1);
		assert.equal(latestEvent?.status, "slipped");
	});
});
