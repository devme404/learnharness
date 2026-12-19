/**
 * Chapter probe launch end-to-end + per-target evidence attribution.
 *
 * Synthetic fixtures only; runs against an isolated temp data root.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chapter-probe-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const { createChatFromBody } = await import("../src/server/chat-creation.ts");
const {
	CHAPTER_PROBE_GOAL,
	CHAPTER_PROBE_OPENING_PROMPT,
	chapterProbeGoal,
	chapterProbeOpeningPrompt,
	queueItemLaunchPayload,
	newGraphContextMessage,
	newThinkingMessage,
} = await import("../src/core/index.ts");
const {
	extractEffectiveChatEpistemicRecords,
	syncChatEpistemicEvents,
} = await import("../src/server/epistemic-sync.ts");
const { replayEpistemicState } = await import("../src/core/epistemic/replay.ts");
const diagnosticsRoute = await import("../app/api/diagnostics/route.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { startQueueActivity } = await import("../src/server/learning-activity.ts");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function node(id: string, name: string, statement: string, courseIds: string[]) {
	return {
		id,
		canonicalKey: id,
		name,
		statement,
		courseIds,
		nodeRole: "concept" as const,
		bearer: { kind: "abstract_formal" as const, entity: "test" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle" as const,
		repTags: ["symbolic"],
		surfaceTerms: [{ term: name, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2030-01-01T00:00:00.000Z",
	};
}

function event(
	courseId: string,
	eventId: string,
	nodeId: string,
	overrides: Record<string, unknown> = {},
) {
	return {
		eventId: `${courseId}_${eventId}`,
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

before(() => {
	const state = stores.curriculumStore.readState();
	state.courses.push({
		courseId: "course_probe",
		title: "Probe Course",
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: [] },
		targetRetentionBand: [0.8, 0.9],
	});
	state.chapters.push({
		chapterId: "ch_probe",
		courseId: "course_probe",
		order: 1,
		title: "Limits and Continuity",
		materializationStatus: "materialized",
		nodeIds: ["n_gap1", "n_gap2", "n_known"],
	});
	stores.curriculumStore.writeState(state);
	stores.graphStore.appendScopedNode(
		node("n_gap1", "Limit definition", "The epsilon-delta definition of a limit.", ["course_probe"]),
	);
	stores.graphStore.appendScopedNode(
		node("n_gap2", "Continuity", "A function is continuous at a point when its limit equals its value.", ["course_probe"]),
	);
	stores.graphStore.appendScopedNode(
		node("n_known", "Known theorem", "A strongly demonstrated theorem.", ["course_probe"]),
	);
	stores.epistemicStore.appendEvents([
		event("course_probe", "known1", "n_known", { timestamp: "2025-12-01T00:00:00.000Z" }),
		event("course_probe", "known2", "n_known", { timestamp: "2025-12-02T00:00:00.000Z", tierEvaluated: 2 }),
	]);
});

describe("chapter probe payload", () => {
	it("launches every probe target with its real statement and explicit one-problem probe instructions", () => {
		const payload = queueItemLaunchPayload({
			title: "Limits and Continuity",
			actionKind: "l2_probe",
			nodeId: "n_gap1",
			courseId: "course_probe",
			chapterId: "ch_probe",
			probeTargets: [
				{ id: "n_gap1", name: "Limit definition", statement: "The epsilon-delta definition of a limit." },
				{ id: "n_gap2", name: "Continuity", statement: "A function is continuous at a point when its limit equals its value." },
			],
		});
		assert.equal(payload.kind, "practice");
		assert.match(payload.title, /Limits and Continuity/);
		assert.equal(payload.learningContext?.courseId, "course_probe");
		assert.equal(payload.learningContext?.chapterId, "ch_probe");
		assert.equal(payload.learningContext?.goal, CHAPTER_PROBE_GOAL);
		assert.match(payload.learningContext?.goal ?? "", /一道.*无提示.*结束/);
		assert.match(payload.learningContext?.goal ?? "", /只澄清具体缺口/);
		assert.deepEqual(payload.graphContext.propositions, [
			{ id: "n_gap1", name: "Limit definition", statement: "The epsilon-delta definition of a limit." },
			{ id: "n_gap2", name: "Continuity", statement: "A function is continuous at a point when its limit equals its value." },
		]);
		assert.match(CHAPTER_PROBE_OPENING_PROMPT, /ONE integrated, no-hint problem/i);
		assert.match(CHAPTER_PROBE_OPENING_PROMPT, /only to the propositions it actually exercises/i);
		assert.match(CHAPTER_PROBE_OPENING_PROMPT, /never credit every listed target by fallback/i);
	});

	it("persists all target nodes with real statements in the chat marker for Today and deep links", async () => {
		const payload = queueItemLaunchPayload({
			title: "Limits and Continuity",
			actionKind: "l2_probe",
			nodeId: "n_gap1",
			courseId: "course_probe",
			chapterId: "ch_probe",
			probeTargets: [
				{ id: "n_gap1", name: "Limit definition", statement: "The epsilon-delta definition of a limit." },
				{ id: "n_gap2", name: "Continuity", statement: "A function is continuous at a point when its limit equals its value." },
			],
		});
		const created = await createChatFromBody(payload);
		assert.equal(created.status, 200);
		const id = created.body.id as string;
		const record = stores.chatStore.getChat(id)!;
		assert.equal(record.kind, "practice");
		assert.equal(record.learningContext?.courseId, "course_probe");
		assert.equal(record.learningContext?.chapterId, "ch_probe");
		assert.deepEqual(record.learningContext?.targetNodeIds, ["n_gap1", "n_gap2"]);
		assert.equal(record.learningContext?.goal, CHAPTER_PROBE_GOAL);
		const marker = record.messages.find(
			(message) => message.role === "custom" && message.customType === "graph-context",
		) as { details?: { propositions?: Array<{ id: string; name: string; statement: string }> }; content?: string } | undefined;
		assert.ok(marker);
		assert.deepEqual(marker.details?.propositions, [
			{ id: "n_gap1", name: "Limit definition", statement: "The epsilon-delta definition of a limit." },
			{ id: "n_gap2", name: "Continuity", statement: "A function is continuous at a point when its limit equals its value." },
		]);
		assert.match(marker.content ?? "", /The epsilon-delta definition of a limit\./);
		assert.match(marker.content ?? "", /Session goal: .*只澄清具体缺口/);
	});
});

describe("voluntary extra chapter probe", () => {
	it("starts an independent chapter probe over only the chapter gaps with real statements", async () => {
		const before = stores.chatStore.listChats().length;
		const response = await diagnosticsRoute.POST(
			new Request("http://localhost/api/diagnostics", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "start_chapter_probe",
					courseId: "course_probe",
					chapterId: "ch_probe",
				}),
			}),
		);
		assert.equal(response.status, 200);
		const body = (await response.json()) as {
			ok: boolean;
			session?: { chatId: string; title: string; openingPrompt?: string };
		};
		assert.equal(body.ok, true);
		assert.ok(body.session?.chatId);
		assert.equal(body.session?.openingPrompt, CHAPTER_PROBE_OPENING_PROMPT);
		assert.equal(stores.chatStore.listChats().length, before + 1);
		const chat = stores.chatStore.getChat(body.session!.chatId)!;
		assert.equal(chat.kind, "practice");
		assert.deepEqual(chat.learningContext?.targetNodeIds, ["n_gap1", "n_gap2"]);
		const marker = chat.messages.find(
			(message) => message.role === "custom" && message.customType === "graph-context",
		) as { details?: { propositions?: Array<{ id: string; name: string; statement: string }> } } | undefined;
		assert.deepEqual(marker?.details?.propositions, [
			{ id: "n_gap1", name: "Limit definition", statement: "The epsilon-delta definition of a limit." },
			{ id: "n_gap2", name: "Continuity", statement: "A function is continuous at a point when its limit equals its value." },
		]);
	});
});

describe("chapter probe evidence attribution", () => {
	function probeRecord(input: {
		problemTargets?: string[];
		attributions?: Array<{ nodeId: string; status?: string }>;
		withSubmission?: boolean;
		outcome?: string;
		rung?: string | null;
		missClass?: string | null;
		auditPerEssentialClaim?: Array<{ claim: string; status: string; exactQuote: string }>;
	}): import("../src/core/contracts.ts").ChatRecord {
		const messages: import("../src/core/native-messages.ts").LhMessage[] = [
			newGraphContextMessage(
				[
					{ id: "n_gap1", name: "Limit definition", statement: "The epsilon-delta definition of a limit." },
					{ id: "n_gap2", name: "Continuity", statement: "A function is continuous at a point when its limit equals its value." },
				],
				[],
			),
			{
				id: "m_p",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_p",
						name: "problem",
						arguments: {
							statement: "One integrated problem over both targets.",
							mode: "composition",
							...(input.problemTargets ? { target: input.problemTargets } : {}),
							modelSolution: "Committed solution.",
						},
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 100,
			},
			{
				id: "m_p_ack",
				role: "toolResult",
				toolCallId: "call_p",
				toolName: "problem",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 101,
			},
			...(input.withSubmission === false
				? []
				: [newThinkingMessage("call_p", "The learner's answer.")]),
			{
				id: "m_c",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_c",
						name: "conclude",
						arguments: {
							outcome: input.outcome ?? "solved",
							verdict: "Clean.",
							rung: input.rung ?? null,
							missClass: input.missClass ?? null,
							retest: false,
							...(input.attributions !== undefined
								? { nodeAttributions: input.attributions }
								: {}),
							...(input.auditPerEssentialClaim !== undefined
								? { auditPerEssentialClaim: input.auditPerEssentialClaim }
								: {}),
						},
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 200,
			},
			{
				id: "m_c_ack",
				role: "toolResult",
				toolCallId: "call_c",
				toolName: "conclude",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 201,
			},
		];
		return {
			id: "chat_probe_record",
			title: "Probe record",
			createdAt: new Date(100).toISOString(),
			updatedAt: new Date(201).toISOString(),
			kind: "practice",
			messages,
		};
	}

	it("never credits every target by fallback when nodeAttributions is omitted", () => {
		const extracted = extractEffectiveChatEpistemicRecords(
			probeRecord({ problemTargets: ["n_gap1", "n_gap2"] }),
		);
		assert.equal(extracted.events.length, 0);
	});

	it("credits a single explicitly targeted native problem when nodeAttributions is omitted and a formal submission exists", () => {
		const extracted = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1"],
			}),
		);
		assert.equal(extracted.events.length, 1);
		assert.equal(extracted.events[0]!.nodeId, "n_gap1");
		assert.equal(extracted.events[0]!.status, "demonstrated");
		assert.equal(extracted.events[0]!.hintRung, 0);
		assert.equal(extracted.events[0]!.directAttempt, true);
		assert.equal(extracted.events[0]!.tierEvaluated, 3);
		assert.equal(extracted.events[0]!.errorKind, undefined);

		const hinted = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1"],
				outcome: "solvedWithHints",
				rung: "R2",
			}),
		);
		assert.equal(hinted.events.length, 1);
		assert.equal(hinted.events[0]!.status, "demonstrated");
		assert.equal(hinted.events[0]!.hintRung, 2);
		assert.equal(hinted.events[0]!.directAttempt, false);

		const quoted = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1"],
				auditPerEssentialClaim: [
					{ claim: "Tested claim", status: "met", exactQuote: "NO_EVIDENCE" },
				],
			}),
		);
		assert.equal(quoted.downgradedClaims, 1);
		assert.equal(quoted.events.length, 1);
		assert.equal(quoted.events[0]!.status, "bypassed");
		assert.equal(quoted.events[0]!.errorKind, "structural");
	});

	it("does not manufacture single-target credit without a formal submission or with explicit empty attributions", () => {
		const noSubmission = extractEffectiveChatEpistemicRecords(
			probeRecord({ problemTargets: ["n_gap1"], withSubmission: false }),
		);
		assert.equal(noSubmission.events.length, 0);

		const explicitEmpty = extractEffectiveChatEpistemicRecords(
			probeRecord({ problemTargets: ["n_gap1"], attributions: [] }),
		);
		assert.equal(explicitEmpty.events.length, 0);
	});

	it("skips malformed attribution statuses instead of recording a false failure", () => {
		const malformed = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1"],
				attributions: [{ nodeId: "n_gap1", status: "not-a-status" }],
			}),
		);
		assert.equal(malformed.events.length, 0);

		const missingStatus = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1"],
				attributions: [{ nodeId: "n_gap1" }],
			}),
		);
		assert.equal(missingStatus.events.length, 0);

		const mixed = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1", "n_gap2"],
				attributions: [
					{ nodeId: "n_gap1", status: "demonstrated" },
					{ nodeId: "n_gap2", status: "not-a-status" },
				],
			}),
		);
		assert.deepEqual(mixed.events.map((ev) => ev.nodeId), ["n_gap1"]);
		assert.equal(mixed.events[0]!.status, "demonstrated");
	});

	it("credits only explicitly attributed tested targets and ignores attributions outside the problem targets", () => {
		const partial = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1", "n_gap2"],
				attributions: [{ nodeId: "n_gap1", status: "demonstrated" }],
			}),
		);
		assert.deepEqual(partial.events.map((ev) => ev.nodeId), ["n_gap1"]);
		assert.equal(partial.events[0]!.status, "demonstrated");

		const outside = extractEffectiveChatEpistemicRecords(
			probeRecord({
				problemTargets: ["n_gap1"],
				attributions: [
					{ nodeId: "n_gap1", status: "demonstrated" },
					{ nodeId: "n_gap2", status: "demonstrated" },
				],
			}),
		);
		assert.deepEqual(outside.events.map((ev) => ev.nodeId), ["n_gap1"]);
	});

	it("persists only the actually tested target evidence and leaves untested targets uncredited", async () => {
		const chat = stores.chatStore.createChat(
			"Chapter probe attribution",
			"practice",
			{
				courseId: "course_probe",
				chapterId: "ch_probe",
				source: "chapter",
				targetNodeIds: ["n_gap1", "n_gap2"],
				goal: CHAPTER_PROBE_GOAL,
			},
		);
		stores.chatStore.saveMessages(
			chat.id,
			probeRecord({
				problemTargets: ["n_gap1", "n_gap2"],
				attributions: [{ nodeId: "n_gap1", status: "demonstrated" }],
			}).messages,
		);
		const result = await syncChatEpistemicEvents(
			{
				chatStore: stores.chatStore,
				graphStore: stores.graphStore,
				epistemicStore: stores.epistemicStore,
			},
			chat.id,
		);
		assert.equal(result.appendedEvents, 1);
		const events = stores.epistemicStore
			.readEvents()
			.filter((ev) => ev.eventId.startsWith(`${chat.id}:call_c:`));
		assert.deepEqual(events.map((ev) => ev.nodeId), ["n_gap1"]);
		const states = replayEpistemicState(stores.epistemicStore.readEvents());
		assert.ok(states.get("n_gap1")?.grounding === "derived_once");
		assert.notEqual(states.get("n_gap2")?.grounding, "derived_once");
	});
});

describe("queue chapter probe launch end-to-end", () => {
	it("launches grouped probe targets from the real queue and persists only attributed evidence", async () => {
		const state = stores.curriculumStore.readState();
		state.courses.push({
			courseId: "course_queue_probe",
			title: "Queue Probe Course",
			memoryPoolId: "formal_derivation",
			lifecycle: "active",
			prerequisiteCourseIds: [],
			assessmentProfile: { formats: [] },
			targetRetentionBand: [0.8, 0.9],
		});
		state.chapters.push({
			chapterId: "ch_queue_probe",
			courseId: "course_queue_probe",
			order: 1,
			title: "Series Convergence",
			materializationStatus: "materialized",
			nodeIds: ["n_q1", "n_q2"],
		});
		stores.curriculumStore.writeState(state);
		stores.graphStore.appendScopedNode(
			node("n_q1", "Comparison test", "A series converges if bounded by a convergent series.", ["course_queue_probe"]),
		);
		stores.graphStore.appendScopedNode(
			node("n_q2", "Ratio test", "A series converges absolutely when the ratio limit is below one.", ["course_queue_probe"]),
		);
		stores.epistemicStore.appendEvents([
			event("course_queue_probe", "ext_q1", "n_q1", {
				eventId: "external_sync:ch_queue_probe:n_q1:2026-12-01T00:00:00.000Z",
				sourceKind: "external_sync",
				status: "slipped",
				tierEvaluated: 0,
				directAttempt: false,
				timestamp: "2026-12-01T00:00:00.000Z",
			}),
			event("course_queue_probe", "ext_q2", "n_q2", {
				eventId: "external_sync:ch_queue_probe:n_q2:2026-12-01T00:00:00.000Z",
				sourceKind: "external_sync",
				status: "slipped",
				tierEvaluated: 0,
				directAttempt: false,
				timestamp: "2026-12-01T00:00:00.000Z",
			}),
		]);
		const nowMs = Date.parse("2030-03-05T02:00:00Z");
		const queue = await getTodayQueue({ nowMs, budgetMinutes: 120 });
		const item = queue.items.find(
			(candidate) =>
				candidate.actionKind === "l2_probe" &&
				candidate.chapterId === "ch_queue_probe",
		);
		assert.ok(item?.activityRef);
		assert.equal(item!.title, "Series Convergence");
		assert.equal(item!.nodeId, "n_q1");
		assert.deepEqual(
			item!.probeTargets?.map((target) => target.id),
			["n_q1", "n_q2"],
		);
		const started = await startQueueActivity(item!.activityRef, nowMs);
		assert.equal(started.status, "started");
		assert.equal(item!.estimatedMinutes, 6);
		assert.equal(started.openingPrompt, chapterProbeOpeningPrompt(6));
		assert.match(started.openingPrompt ?? "", /Time budget: 6 minutes/);
		const record = stores.chatStore.getChat(started.chatId!)!;
		assert.equal(record.kind, "practice");
		assert.equal(record.learningContext?.chapterId, "ch_queue_probe");
		assert.equal(record.learningContext?.budgetMinutes, 6);
		assert.deepEqual(record.learningContext?.targetNodeIds, ["n_q1", "n_q2"]);
		assert.equal(record.learningContext?.goal, chapterProbeGoal(6));
		const marker = record.messages.find(
			(message) => message.role === "custom" && message.customType === "graph-context",
		) as { details?: { propositions?: Array<{ id: string; name: string; statement: string }> } } | undefined;
		assert.deepEqual(marker?.details?.propositions, [
			{ id: "n_q1", name: "Comparison test", statement: "A series converges if bounded by a convergent series." },
			{ id: "n_q2", name: "Ratio test", statement: "A series converges absolutely when the ratio limit is below one." },
		]);

		const probeMessages: import("../src/core/native-messages.ts").LhMessage[] = [
			...record.messages,
			{
				id: "m_qp",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_qp",
						name: "problem",
						arguments: {
							statement: "One integrated problem over both tests.",
							mode: "composition",
							target: ["n_q1", "n_q2"],
							modelSolution: "Committed solution.",
						},
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 100,
			},
			{
				id: "m_qp_ack",
				role: "toolResult",
				toolCallId: "call_qp",
				toolName: "problem",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 101,
			},
			newThinkingMessage("call_qp", "I used only the comparison test."),
			{
				id: "m_qc",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_qc",
						name: "conclude",
						arguments: {
							outcome: "solved",
							verdict: "Tested comparison only.",
							rung: null,
							missClass: null,
							retest: false,
							nodeAttributions: [{ nodeId: "n_q1", status: "demonstrated" }],
						},
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 200,
			},
			{
				id: "m_qc_ack",
				role: "toolResult",
				toolCallId: "call_qc",
				toolName: "conclude",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 201,
			},
		];
		stores.chatStore.saveMessages(record.id, probeMessages);
		const sync = await syncChatEpistemicEvents(
			{
				chatStore: stores.chatStore,
				graphStore: stores.graphStore,
				epistemicStore: stores.epistemicStore,
			},
			record.id,
		);
		assert.equal(sync.appendedEvents, 1);
		const persisted = stores.epistemicStore
			.readEvents()
			.filter((ev) => ev.eventId.startsWith(`${record.id}:call_qc:`));
		assert.deepEqual(persisted.map((ev) => ev.nodeId), ["n_q1"]);
		assert.equal(persisted[0]!.courseId, "course_queue_probe");
	});
});
