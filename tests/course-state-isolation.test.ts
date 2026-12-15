/**
 * F2 — shared prerequisites and per-course replay.
 *
 * Shared nodes are one graph identity with separate course histories. The
 * helper selection and external-sync prompt must read the course's own
 * ledger slice, never the process-global replay.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-course-state-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");

const { stores } = await import("../src/server/stores.ts");
const {
	resolveChatScope,
	selectDirectPrerequisite,
	buildDynamicScopeNote,
} = await import("../src/server/session-scope.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { replayEpistemicState } = await import("../src/core/epistemic/replay.ts");
const {
	courseNodeIdSet,
	courseScopedCrossEdges,
} = await import("../src/core/epistemic/course-scope.ts");
const chatRoute = await import("../app/api/chats/route.ts");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const N = {
	t: "n_t",
	x: "n_x",
	y: "n_y",
	u: "n_u",
	p: "n_p",
	q: "n_q",
	s: "n_s",
	ps: "n_ps",
	t2: "n_t2",
	p2: "n_p2",
	q2: "n_q2",
} as const;

const CH = {
	a: "ch_a",
	b: "ch_b",
	syncA: "ch_sync_a",
	syncB: "ch_sync_b",
} as const;

let chatA = "";
let chatB = "";
let chatX = "";
let chatA2 = "";

function scopedNode(
	id: string,
	name: string,
	courseIds: string[],
	nodeRole: "concept" | "supporting" = "concept",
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
		aliases: [] as string[],
		provenance: [] as Array<{ chatId: string; messageId: string }>,
		createdAt: "2026-12-01T00:00:00.000Z",
		enrichmentStatus: "complete" as const,
	};
}

before(async () => {
	stores.curriculumStore.writeState({
		terms: [
			{
				termId: "term_fixture",
				name: "Fixture term",
				startDate: "2026-09-01",
				endDate: "2026-12-31",
				active: true,
				dailyBudgetMinutes: 60,
			},
		],
		courses: [
			{
				courseId: "course_a",
				termId: "term_fixture",
				title: "Course A",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
			{
				courseId: "course_b",
				termId: "term_fixture",
				title: "Course B",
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
				title: "A chapter",
				materializationStatus: "materialized",
				nodeIds: [N.t, N.x],
			},
			{
				chapterId: CH.b,
				courseId: "course_b",
				order: 1,
				title: "B chapter",
				materializationStatus: "materialized",
				nodeIds: [N.u],
			},
			{
				chapterId: CH.syncA,
				courseId: "course_a",
				order: 2,
				title: "A sync chapter",
				targetDate: "2026-12-20",
				materializationStatus: "materialized",
				nodeIds: [N.ps],
			},
			{
				chapterId: CH.syncB,
				courseId: "course_b",
				order: 2,
				title: "B sync chapter",
				targetDate: "2026-12-20",
				materializationStatus: "materialized",
				nodeIds: [N.ps],
			},
		],
		milestones: [],
		constraints: [],
	});
	for (const node of [
		scopedNode(N.t, "TARGET_T", ["course_a"]),
		scopedNode(N.x, "CROSS_TARGET_X", ["course_a"]),
		scopedNode(N.y, "UNRELATED_Y", ["course_a"]),
		scopedNode(N.u, "TARGET_U", ["course_b"]),
		scopedNode(N.p, "SHARED_P", ["course_a", "course_b"]),
		scopedNode(N.q, "TWO_HOP_Q", ["course_a"]),
		scopedNode(N.s, "SUPPORTING_S", ["course_a"], "supporting"),
		scopedNode(N.ps, "SYNC_SHARED_PS", ["course_a", "course_b"]),
		scopedNode(N.t2, "TWO_HOP_TARGET_T2", ["course_a"]),
		scopedNode(N.p2, "TWO_HOP_PREREQUISITE_P2", ["course_a"]),
		scopedNode(N.q2, "TWO_HOP_ROOT_Q2", ["course_a"]),
	]) {
		stores.graphStore.appendScopedNode(node);
	}
	const provenance = [{ chatId: "fixture", messageId: "fixture" }];
	for (const chain of [
		{ id: "arg_p_t", premises: [N.p], conclusion: N.t },
		{ id: "arg_q_p", premises: [N.q], conclusion: N.p },
		{ id: "arg_u_x", premises: [N.u], conclusion: N.x },
		{ id: "arg_s_x", premises: [N.s], conclusion: N.x },
		{ id: "arg_p_u", premises: [N.p], conclusion: N.u },
		{ id: "arg_p2_t2", premises: [N.p2], conclusion: N.t2 },
		{ id: "arg_q2_p2", premises: [N.q2], conclusion: N.p2 },
	]) {
		stores.graphStore.appendChain({
			...chain,
			provenance,
			createdAt: "2026-12-01T00:00:00.000Z",
		});
	}

	async function create(
		title: string,
		courseId: string,
		nodeId: string,
	): Promise<string> {
		const res = await chatRoute.POST(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title,
					learningContext: { courseId, goal: `Learn ${nodeId}` },
					graphContext: { propositions: [{ id: nodeId }] },
				}),
			}),
		);
		if (res.status !== 200) assert.fail(await res.text());
		return ((await res.json()) as { id: string }).id;
	}

	chatA = await create("A T", "course_a", N.t);
	chatB = await create("B U", "course_b", N.u);
	chatX = await create("A X", "course_a", N.x);
	chatA2 = await create("A T2", "course_a", N.t2);
});

let eventSeq = 0;
function event(
	nodeId: string,
	courseId: string | undefined,
	timestamp: string,
	tier: 0 | 1 | 2 | 3 = 3,
) {
	eventSeq += 1;
	return {
		eventId: `fixture:${courseId ?? "legacy"}:${nodeId}:${eventSeq}`,
		timestamp,
		...(courseId ? { courseId } : {}),
		sourceKind: "teach_check" as const,
		nodeId,
		status: "demonstrated" as const,
		tierEvaluated: tier,
		directAttempt: true,
		hintRung: 0 as const,
	};
}

function scopeOf(chatId: string) {
	return resolveChatScope(stores.chatStore.getChat(chatId)!);
}

function courseEvents(courseId: string) {
	const { tombstones } = {
		tombstones: stores.graphStore.readTombstones(),
	};
	return stores.epistemicStore
		.readEvents()
		.filter((ev) => ev.courseId === courseId)
		.length >= 0
		? replayEpistemicState(
				stores.epistemicStore.readEvents(),
				tombstones,
				stores.graphStore.readCrossEdges(),
				Date.parse("2026-12-15T00:00:00.000Z"),
				{ courseId },
			)
		: new Map();
}

describe("F2 shared prerequisite and external sync isolation", () => {
	it("keeps an A prerequisite when only B masters the shared node, and clears it only after A evidence", async () => {
		const scopeA = scopeOf(chatA);
		const scopeB = scopeOf(chatB);
		const recordA = stores.chatStore.getChat(chatA)!;
		const recordB = stores.chatStore.getChat(chatB)!;

		assert.equal(selectDirectPrerequisite(scopeA, recordA)?.id, N.p);
		assert.equal(selectDirectPrerequisite(scopeB, recordB)?.id, N.p);
		assert.match(
			buildDynamicScopeNote(recordA, scopeA) ?? "",
			new RegExp(`${N.p}|SHARED_P`),
		);

		const aStateBefore = courseEvents("course_a").get(N.p);
		stores.epistemicStore.appendEvents([
			event(N.p, "course_b", "2026-12-10T00:00:00.000Z"),
			event(N.p, "course_b", "2026-12-11T00:00:00.000Z"),
			event(N.p, "course_b", "2026-12-12T00:00:00.000Z"),
		]);
		const aStateAfter = courseEvents("course_a").get(N.p);
		assert.deepEqual(aStateAfter, aStateBefore, "B evidence does not alter A state");
		assert.equal(selectDirectPrerequisite(scopeB, recordB), undefined);
		assert.equal(selectDirectPrerequisite(scopeA, recordA)?.id, N.p);
		assert.match(
			buildDynamicScopeNote(recordA, scopeA) ?? "",
			new RegExp(`${N.p}|SHARED_P`),
		);

		// Legacy no-course evidence stays in the global view and cannot clear
		// the bound course's prerequisite.
		stores.epistemicStore.appendEvents([
			event(N.p, undefined, "2026-12-13T00:00:00.000Z"),
			event(N.p, undefined, "2026-12-13T01:00:00.000Z"),
			event(N.p, undefined, "2026-12-13T02:00:00.000Z"),
		]);
		assert.equal(selectDirectPrerequisite(scopeA, recordA)?.id, N.p);

		stores.epistemicStore.appendEvents([
			event(N.p, "course_a", "2026-12-14T00:00:00.000Z", 2),
			event(N.p, "course_a", "2026-12-15T00:00:00.000Z", 2),
			event(N.p, "course_a", "2026-12-16T00:00:00.000Z", 3),
		]);
		assert.equal(selectDirectPrerequisite(scopeA, recordA), undefined);
		assert.equal(selectDirectPrerequisite(scopeB, recordB), undefined);
	});

	it("selects only one direct, same-course, non-supporting prerequisite and filters mixed chains", async () => {
		const scopeA = scopeOf(chatA);
		const recordA = stores.chatStore.getChat(chatA)!;
		// A fresh target T still sees P (direct), not Q (two hops).
		const tPrereq = selectDirectPrerequisite(
			{ ...scopeA, targetNodes: scopeA.targetNodes.filter((n) => n.id === N.t) },
			recordA,
		);
		assert.equal(tPrereq, undefined, "A already mastered P in this fixture");

		const scopeX = scopeOf(chatX);
		const recordX = stores.chatStore.getChat(chatX)!;
		assert.equal(
			selectDirectPrerequisite(scopeX, recordX),
			undefined,
			"a mixed-course chain and a supporting premise are not legal helpers",
		);

		const scopeA2 = scopeOf(chatA2);
		const recordA2 = stores.chatStore.getChat(chatA2)!;
		assert.equal(
			selectDirectPrerequisite(scopeA2, recordA2)?.id,
			N.p2,
			"only the direct prerequisite is offered, never the two-hop root",
		);
	});

	it("computes external-sync coverage from the chapter's own course states", async () => {
		const nowMs = Date.parse("2026-12-15T00:00:00.000Z");
		const initial = await getTodayQueue({ nowMs });
		assert.deepEqual(
			initial.externalSyncPrompt?.pendingChapters
				.map((chapter) => `${chapter.courseId}:${chapter.chapterId}`)
				.sort(),
			["course_a:ch_sync_a", "course_b:ch_sync_b"],
		);

		stores.epistemicStore.appendEvents([
			event(N.ps, "course_b", "2026-12-14T00:00:00.000Z"),
		]);
		const bCovered = await getTodayQueue({ nowMs });
		assert.deepEqual(
			bCovered.externalSyncPrompt?.pendingChapters.map((chapter) => ({
				courseId: chapter.courseId,
				chapterId: chapter.chapterId,
			})),
			[{ courseId: "course_a", chapterId: "ch_sync_a" }],
		);

		stores.epistemicStore.appendEvents([
			event(N.ps, "course_a", "2026-12-14T01:00:00.000Z"),
		]);
		const aCovered = await getTodayQueue({ nowMs });
		assert.equal(aCovered.externalSyncPrompt, null);
	});

	it("exposes the shared course-node and edge filter as pure inputs", () => {
		const courses = stores.curriculumStore.readCourses();
		const nodes = stores.graphStore.readScopedNodes();
		const tombstones = stores.graphStore.readTombstones();
		const aSet = courseNodeIdSet(
			"course_a",
			{ nodes, chapters: courses.chapters },
			tombstones,
		);
		for (const id of [N.t, N.x, N.y, N.p, N.q, N.s, N.ps, N.t2, N.p2, N.q2]) {
			assert.equal(aSet.has(id), true, id);
		}
		assert.equal(aSet.has(N.u), false, N.u);

		const edges = [
			{
				id: "ce_aaa",
				kind: "confusable_with" as const,
				fromNodeId: N.t,
				toNodeId: N.p,
				separatingFeature: "fixture",
				createdAt: "2026-12-01T00:00:00.000Z",
			},
			{
				id: "ce_cross",
				kind: "confusable_with" as const,
				fromNodeId: N.t,
				toNodeId: N.u,
				separatingFeature: "fixture",
				createdAt: "2026-12-01T00:00:00.000Z",
			},
		];
		const filtered = courseScopedCrossEdges(edges, aSet, tombstones);
		assert.deepEqual(filtered.map((edge) => edge.id), ["ce_aaa"]);
	});
});
