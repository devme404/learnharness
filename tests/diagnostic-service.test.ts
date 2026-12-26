import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

const { stores } = await import("../src/server/stores.ts");
const { getDiagnosticBatchContextForChat } = await import("../src/server/diagnostic.ts");
const diagnosticsRoute = await import("../app/api/diagnostics/route.ts");
const completeRoute = await import("../app/api/chats/[id]/complete/route.ts");

const NOW_MS = Date.now();

after(async () => {
	await stores.derivedIndex.close();
});

function node(id: string, courseIds: string[]) {
	return {
		id,
		canonicalKey: id,
		name: `Node ${id}`,
		statement: `Statement ${id}`,
		courseIds,
		nodeRole: "concept" as const,
		bearer: { kind: "abstract_formal" as const, entity: "entity" },
		regime: [] as string[],
		corePolarity: "positive",
		kliType: "principle" as const,
		repTags: [] as string[],
		surfaceTerms: [],
		aliases: [] as string[],
		provenance: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		enrichmentStatus: "complete" as const,
	};
}

function event(
	courseId: string,
	id: string,
	nodeId: string,
	overrides: Record<string, unknown> = {},
): import("../src/core/contracts.ts").EpistemicEvent {
	return {
		eventId: `${courseId}_${id}`,
		timestamp: "2025-12-01T00:00:00.000Z",
		courseId,
		sourceKind: "practice",
		nodeId,
		status: "demonstrated",
		tierEvaluated: 1,
		directAttempt: true,
		hintRung: 0,
		...overrides,
	} as import("../src/core/contracts.ts").EpistemicEvent;
}

function seedCourse(input: {
	courseId: string;
	chapters: Array<{ chapterId: string; title: string; order: number; nodeIds: string[]; materializationStatus: "materialized" | "skeleton" }>;
	nodeIds: string[];
	events: Array<import("../src/core/contracts.ts").EpistemicEvent>;
}) {
	const state = stores.curriculumStore.readState();
	state.courses.push({
		courseId: input.courseId,
		title: `Course ${input.courseId}`,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: [] },
		targetRetentionBand: [0.8, 0.9],
	});
	for (const ch of input.chapters) {
		state.chapters.push({
			chapterId: ch.chapterId,
			courseId: input.courseId,
			order: ch.order,
			title: ch.title,
			materializationStatus: ch.materializationStatus,
			nodeIds: ch.nodeIds,
		});
	}
	stores.curriculumStore.writeState(state);
	for (const id of input.nodeIds) stores.graphStore.appendScopedNode(node(id, [input.courseId]));
	stores.epistemicStore.appendEvents(input.events);
}

function chatCount(): number {
	return stores.chatStore.listChats().length;
}

async function getOverview(courseId: string) {
	const response = await diagnosticsRoute.GET(
		new Request(`http://localhost/api/diagnostics?courseId=${encodeURIComponent(courseId)}`),
	);
	assert.equal(response.status, 200);
	return (await response.json()) as Record<string, any>;
}

async function postAction(body: Record<string, unknown>) {
	const response = await diagnosticsRoute.POST(
		new Request("http://localhost/api/diagnostics", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
	return { response, body: (await response.json()) as Record<string, any> };
}

describe("whole-course diagnostic service", () => {
	it("runs bounded batches, advances across skeleton chapters, and starts mixed + delayed retest sessions", async () => {
		const courseId = "c_flow";
		const nodes = ["f_known", "f_gap1", "f_gap2", "f_mixed"];
		seedCourse({
			courseId,
			nodeIds: nodes,
			chapters: [
				{ chapterId: "f_ch1", title: "Chapter One", order: 1, nodeIds: ["f_known", "f_gap1", "f_gap2"], materializationStatus: "materialized" },
				{ chapterId: "f_ch2", title: "Skeleton Chapter", order: 2, nodeIds: [], materializationStatus: "skeleton" },
				{ chapterId: "f_ch3", title: "Chapter Three", order: 3, nodeIds: ["f_mixed"], materializationStatus: "materialized" },
			],
			events: [
				// Known material: two grounded demonstrations (multiply_grounded after replay).
				event(courseId, "known1", "f_known", { timestamp: "2025-12-01T00:00:00.000Z" }),
				event(courseId, "known2", "f_known", { timestamp: "2025-12-02T00:00:00.000Z", tierEvaluated: 2 }),
				// Old high-confidence mistake on a different chapter.
				event(courseId, "mixed_miss", "f_mixed", {
					timestamp: "2025-12-20T00:00:00.000Z",
					status: "failed",
					confidence: 0.9,
				}),
				// Forbidden sources must not make f_gap1 known or assessed.
				event(courseId, "gap_summary", "f_gap1", { sourceKind: "section_summary" }),
				event(courseId, "gap_external", "f_gap1", { sourceKind: "external_sync", status: "slipped" }),
				event(courseId, "gap_drill", "f_gap1", { eventId: "drill:legacy:1" }),
			],
		});

		const before = await getOverview(courseId);
		const overviewBefore = before.overview;
		assert.equal(overviewBefore.courseTitle, `Course ${courseId}`);
		assert.deepEqual(
			overviewBefore.chapters.map((ch: any) => [ch.chapterId, ch.skeleton, ch.nodeCount]),
			[
				["f_ch1", false, 3],
				["f_ch2", true, 0],
				["f_ch3", false, 1],
			],
		);
		assert.deepEqual(overviewBefore.stats.skippedPractice, { numerator: 0, denominator: 4, percent: 0 });
		assert.deepEqual(overviewBefore.stats.assessedCourseCoverage, { numerator: 2, denominator: 4, percent: 50 });
		assert.deepEqual(overviewBefore.stats.assessedChapterCoverage, { numerator: 2, denominator: 3, percent: 67 });
		assert.equal(overviewBefore.stats.skeletonChapters, 1);
		assert.deepEqual(overviewBefore.delayedRetestEntries.map((e: any) => e.nodeId), ["f_mixed"]);
		assert.ok(!JSON.stringify(before).includes("hiddenMethods"));

		const chatsBefore = chatCount();
		const started = await postAction({ action: "start", courseId });
		assert.equal(started.response.status, 200);
		const run = started.body.overview.run;
		assert.equal(run.status, "active");
		assert.equal(run.totalBatches, 3);
		assert.deepEqual(run.skippedNodeIds, ["f_known"]);
		assert.deepEqual(run.batches[0].nodeIds, ["f_gap1", "f_gap2"]);
		assert.equal(run.batches[1].outlineOnlyChapterIds[0], "f_ch2");
		assert.deepEqual(run.batches[2].nodeIds, ["f_mixed"]);
		assert.ok(started.body.session.chatId);
		assert.ok(started.body.session.openingPrompt);
		assert.ok(!JSON.stringify(started.body).includes("hiddenMethods"));
		assert.equal(chatCount(), chatsBefore + 1);

		const firstChat = stores.chatStore.getChat(started.body.session.chatId)!;
		assert.equal(firstChat.kind, "practice");
		assert.equal(firstChat.learningContext?.courseId, courseId);
		assert.equal(firstChat.learningContext?.chapterId, "f_ch1");
		assert.deepEqual(firstChat.learningContext?.targetNodeIds, ["f_gap1", "f_gap2"]);
		const firstMarker = firstChat.messages.find((m: any) => m.customType === "graph-context") as any;
		assert.deepEqual(
			firstMarker.details.propositions.map((p: any) => p.id),
			["f_gap1", "f_gap2"],
		);

		// Restarting while active reuses the same batch session (no duplicate chat).
		const resumed = await postAction({ action: "start", courseId });
		assert.equal(resumed.body.session.chatId, firstChat.id);
		assert.equal(chatCount(), chatsBefore + 1);

		// A real response attributed to only one node must not assess the whole batch.
		const chatId = firstChat.id;
		stores.epistemicStore.appendEvents([
			event(courseId, "gap1_real", "f_gap1", {
				eventId: `${chatId}:call_real:f_gap1`,
				timestamp: new Date(NOW_MS).toISOString(),
			}),
		]);
		const afterResponse = await getOverview(courseId);
		const batch0 = afterResponse.overview.run.batches[0];
		assert.deepEqual(batch0.assessedNodeIds, ["f_gap1"]);
		assert.equal(batch0.assessedNodeCount, 1);
		assert.equal(afterResponse.overview.run.assessedPlannedNodeCount, 1);

		const advanced1 = await postAction({ action: "advance", courseId });
		assert.equal(advanced1.response.status, 200);
		assert.equal(advanced1.body.overview.run.currentBatchIndex, 1);
		assert.equal(advanced1.body.overview.run.batches[0].status, "completed");
		assert.equal(advanced1.body.overview.run.batches[1].status, "in_progress");
		const outlineChat = stores.chatStore.getChat(advanced1.body.session.chatId)!;
		assert.equal(outlineChat.kind, "practice");
		assert.equal(outlineChat.learningContext?.chapterId, "f_ch2");
		assert.deepEqual(outlineChat.learningContext?.targetNodeIds, []);
		const outlineMarker = outlineChat.messages.find(
			(m: any) => m.role === "custom" && m.customType === "graph-context",
		);
		assert.match(String(outlineMarker?.content ?? ""), /Skeleton Chapter/);
		assert.ok(advanced1.body.session.openingPrompt);

		const advanced2 = await postAction({ action: "advance", courseId });
		assert.equal(advanced2.response.status, 200);
		assert.equal(advanced2.body.overview.run.currentBatchIndex, 2);
		assert.deepEqual(advanced2.body.overview.run.batches[2].nodeIds, ["f_mixed"]);
		const thirdChat = stores.chatStore.getChat(advanced2.body.session.chatId)!;
		assert.equal(thirdChat.learningContext?.chapterId, "f_ch3");
		assert.deepEqual(thirdChat.learningContext?.targetNodeIds, ["f_mixed"]);

		const completed = await postAction({ action: "advance", courseId });
		assert.equal(completed.response.status, 200);
		assert.equal(completed.body.overview.run.status, "completed");
		assert.equal(completed.body.message, "Diagnostic complete.");
		assert.equal(completed.body.session, undefined);

		// Mixed cross-chapter practice uses the existing practice session system.
		const mixed = await postAction({ action: "start_mixed", courseId });
		assert.equal(mixed.response.status, 200);
		assert.ok(mixed.body.session.chatId);
		assert.match(mixed.body.session.openingPrompt, /do not announce the method or target/i);
		assert.ok(!JSON.stringify(mixed.body).includes("hiddenMethods"));
		const mixedChat = stores.chatStore.getChat(mixed.body.session.chatId)!;
		assert.equal(mixedChat.kind, "practice");
		assert.equal(mixedChat.learningContext?.courseId, courseId);
		assert.equal(mixedChat.learningContext?.chapterId, undefined);
		const mixedMarker = mixedChat.messages.find((m: any) => m.customType === "graph-context") as any;
		const mixedIds = mixedMarker.details.propositions.map((p: any) => p.id);
		assert.ok(mixedIds.includes("f_mixed"));
		assert.ok(mixedIds.some((id: string) => id === "f_gap1" || id === "f_known"));
		assert.equal(mixed.body.overview.mixed.chatId, mixed.body.session.chatId);
		assert.deepEqual(
			[...mixed.body.overview.mixed.chapterIds].sort(),
			["f_ch1", "f_ch3"],
		);

		// Delayed high-confidence retest entry starts its own scoped practice session.
		const delayed = await postAction({ action: "start_delayed_retest", courseId });
		assert.equal(delayed.response.status, 200);
		assert.ok(delayed.body.session.chatId);
		const delayedChat = stores.chatStore.getChat(delayed.body.session.chatId)!;
		assert.equal(delayedChat.kind, "practice");
		assert.deepEqual(delayedChat.learningContext?.targetNodeIds, ["f_mixed"]);
		assert.equal(delayed.body.overview.delayedRetest.chatId, delayed.body.session.chatId);
		assert.ok(!JSON.stringify(delayed.body).includes("hiddenMethods"));
	});

	it("ignores recent or independently repaired high-confidence mistakes for delayed retest", async () => {
		const courseId = "c_delayed";
		seedCourse({
			courseId,
			nodeIds: ["d_recent", "d_fixed"],
			chapters: [
				{ chapterId: "d_ch1", title: "Delayed", order: 1, nodeIds: ["d_recent", "d_fixed"], materializationStatus: "materialized" },
			],
			events: [
				event(courseId, "recent_miss", "d_recent", {
					timestamp: new Date(NOW_MS - 3_600_000).toISOString(),
					status: "failed",
					confidence: 0.95,
				}),
				event(courseId, "fixed_miss", "d_fixed", {
					timestamp: "2025-12-01T00:00:00.000Z",
					status: "failed",
					confidence: 0.9,
				}),
				event(courseId, "fixed_pass", "d_fixed", {
					timestamp: "2025-12-20T00:00:00.000Z",
					status: "demonstrated",
					directAttempt: true,
					hintRung: 0,
				}),
			],
		});
		const overview = await getOverview(courseId);
		assert.deepEqual(overview.overview.delayedRetestEntries, []);
		const result = await postAction({ action: "start_delayed_retest", courseId });
		assert.equal(result.response.status, 200);
		assert.equal(result.body.session, undefined);
		assert.match(result.body.message, /No delayed high-confidence errors/);
	});

	it("surfaces active diagnostic batches and due delayed retests on the Today queue", async () => {
		const { getTodayQueue } = await import("../src/server/queue-service.ts");
		const courseId = "c_queue_diag";
		seedCourse({
			courseId,
			nodeIds: ["qd_gap", "qd_miss"],
			chapters: [
				{
					chapterId: "qd_ch1",
					title: "Queue Diagnostics",
					order: 1,
					nodeIds: ["qd_gap", "qd_miss"],
					materializationStatus: "materialized",
				},
			],
			events: [
				event(courseId, "old_miss", "qd_miss", {
					timestamp: "2025-12-01T00:00:00.000Z",
					status: "failed",
					confidence: 0.9,
				}),
			],
		});

		const before = await getTodayQueue({ nowMs: NOW_MS });
		const beforePrompts = (before.diagnosticPrompts ?? []).filter(
			(prompt) => prompt.courseId === courseId,
		);
		assert.equal(
			beforePrompts.filter((prompt) => prompt.kind === "active_batch").length,
			0,
		);
		const beforeRetest = beforePrompts.find(
			(prompt) => prompt.kind === "delayed_retest",
		);
		assert.ok(beforeRetest);
		assert.equal(beforeRetest.dueCount, 1);
		assert.equal(beforeRetest.detail, "1 high-confidence miss ready");

		const started = await postAction({ action: "start", courseId });
		assert.equal(started.response.status, 200);
		assert.ok(started.body.session.chatId);

		const queue = await getTodayQueue({ nowMs: NOW_MS });
		const prompts = (queue.diagnosticPrompts ?? []).filter(
			(prompt) => prompt.courseId === courseId,
		);
		const batchPrompt = prompts.find(
			(prompt) => prompt.kind === "active_batch",
		);
		assert.ok(batchPrompt);
		assert.equal(batchPrompt.chatId, started.body.session.chatId);
		assert.equal(batchPrompt.batchIndex, 0);
		assert.equal(batchPrompt.totalBatches, 1);
		assert.equal(batchPrompt.label, "Resume diagnostic batch");
		assert.equal(batchPrompt.detail, "Batch 1 of 1");
		const retestPrompt = prompts.find(
			(prompt) => prompt.kind === "delayed_retest",
		);
		assert.ok(retestPrompt);
		assert.equal(retestPrompt.label, "Retest delayed errors");
		assert.equal(retestPrompt.dueCount, 1);
	});

	it("resolves diagnostic batch context only for the active run's current batch chat", async () => {
		const courseId = "c_batch_ctx";
		seedCourse({
			courseId,
			nodeIds: ["bc_a", "bc_b"],
			chapters: [
				{ chapterId: "bc_ch1", title: "First", order: 1, nodeIds: ["bc_a"], materializationStatus: "materialized" },
				{ chapterId: "bc_ch2", title: "Second", order: 2, nodeIds: ["bc_b"], materializationStatus: "materialized" },
			],
			events: [],
		});
		const unrelated = stores.chatStore.createChat("Unrelated session", "practice");
		assert.equal(getDiagnosticBatchContextForChat(unrelated.id), null);

		const started = await postAction({ action: "start", courseId });
		assert.equal(started.response.status, 200);
		const firstChatId = started.body.session.chatId as string;
		const runId = started.body.overview.run.runId as string;
		const firstContext = {
			courseId,
			courseTitle: `Course ${courseId}`,
			runId,
			batchIndex: 0,
			totalBatches: 2,
			isLastBatch: false,
		};
		assert.deepEqual(getDiagnosticBatchContextForChat(firstChatId), firstContext);

		const finishResponse = await completeRoute.POST(
			new Request(`http://localhost/api/chats/${firstChatId}/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
			{ params: Promise.resolve({ id: firstChatId }) },
		);
		assert.equal(finishResponse.status, 200);
		const finishBody = (await finishResponse.json()) as Record<string, unknown>;
		assert.deepEqual(finishBody.diagnosticBatch, firstContext);

		const advanced = await postAction({ action: "advance", courseId });
		assert.equal(advanced.response.status, 200);
		const secondChatId = advanced.body.session.chatId as string;
		assert.equal(getDiagnosticBatchContextForChat(firstChatId), null, "completed/non-current batch chats have no advance context");
		const expectedSecond = {
			courseId,
			courseTitle: `Course ${courseId}`,
			runId,
			batchIndex: 1,
			totalBatches: 2,
			isLastBatch: true,
		};
		assert.deepEqual(getDiagnosticBatchContextForChat(secondChatId), expectedSecond);

		const lookup = await diagnosticsRoute.GET(
			new Request(`http://localhost/api/diagnostics?chatId=${encodeURIComponent(secondChatId)}`),
		);
		assert.equal(lookup.status, 200);
		assert.deepEqual(await lookup.json(), { batch: expectedSecond });

		const completed = await postAction({ action: "advance", courseId });
		assert.equal(completed.response.status, 200);
		assert.equal(completed.body.overview.run.status, "completed");
		assert.equal(getDiagnosticBatchContextForChat(secondChatId), null, "completed runs have no active batch context");
		const afterComplete = await diagnosticsRoute.GET(
			new Request(`http://localhost/api/diagnostics?chatId=${encodeURIComponent(secondChatId)}`),
		);
		assert.deepEqual(await afterComplete.json(), { batch: null });
	});
});
