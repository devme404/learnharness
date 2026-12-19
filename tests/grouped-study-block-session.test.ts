/**
 * Grouped study-block sessions: scope-valid target union, per-member payload
 * constraints, formal attribution and multi-problem practice gate flow.
 * Isolated synthetic data only.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-study-block-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { stores } = await import("../src/server/stores.ts");
const { createChatFromBody } = await import("../src/server/chat-creation.ts");
const {
	prepareQueueItemForActivity,
	resolveQueueActivity,
	startQueueActivity,
} = await import("../src/server/learning-activity.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { syncChatEpistemicEvents } = await import("../src/server/epistemic-sync.ts");
const {
	newGraphContextMessage,
	newThinkingMessage,
} = await import("../src/core/native-messages.ts");
const {
	decodeActivityReference,
	isTargetedTeachingGoal,
	queueItemActivityRef,
	queueItemLaunchPayload,
	queueItemOpeningPrompt,
	studyBlockGoal,
	studyBlockOpeningPrompt,
} = await import("../src/core/learning-activity.ts");
const { groupStudyBlocks, studyBlockItemIds, studyBlockOf } = await import("../src/core/study-blocks.ts");
const { createPracticeGate, concludeTool, problemTool } = await import("../src/agent/tools/practice.ts");
const { composeInstructions } = await import("../src/agent/teacher-agent.ts");
import type { QueueItem } from "../src/core/scheduler/daily-queue.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function scopedNode(id: string, name: string, courseId: string) {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `Canonical statement for ${name}`,
		courseIds: [courseId],
		nodeRole: "concept" as const,
		bearer: { kind: "abstract_formal" as const, entity: "test" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle" as const,
		repTags: ["symbolic"],
		surfaceTerms: [{ term: name, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2030-03-01T00:00:00.000Z",
	};
}

function rawItem(overrides: Partial<QueueItem> & Pick<QueueItem, "itemId" | "actionKind">): QueueItem {
	return {
		nodeId: overrides.nodeId ?? "n1",
		title: overrides.title ?? overrides.nodeId ?? "Node",
		courseId: "course_probe",
		chapterId: "ch_probe_1",
		phase: "interleave_practice",
		estimatedMinutes: 6,
		expectedReadinessGain: 0.1,
		priorityScore: 0.02,
		retrievability: 0.8,
		milestoneIds: [],
		reasons: ["test"],
		...overrides,
	};
}

before(() => {
	stores.curriculumStore.writeState({
		terms: [
			{
				termId: "t1",
				name: "Term",
				startDate: "2030-01-01",
				endDate: "2030-12-31",
				active: true,
				dailyBudgetMinutes: 90,
			},
		],
		courses: [
			{
				courseId: "course_probe",
				termId: "t1",
				title: "Probe Course",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
			{
				courseId: "course_other",
				termId: "t1",
				title: "Other Course",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
			{
				courseId: "course_queue",
				termId: "t1",
				title: "Queue Course",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [
			{
				chapterId: "ch_probe_1",
				courseId: "course_probe",
				order: 1,
				title: "Limits",
				materializationStatus: "materialized",
				nodeIds: ["n1"],
			},
			{
				chapterId: "ch_probe_2",
				courseId: "course_probe",
				order: 2,
				title: "Derivatives",
				materializationStatus: "materialized",
				nodeIds: ["n2"],
			},
			{
				chapterId: "ch_other_1",
				courseId: "course_other",
				order: 1,
				title: "Other",
				materializationStatus: "materialized",
				nodeIds: ["n_bad"],
			},
			{
				chapterId: "qch_1",
				courseId: "course_queue",
				order: 1,
				title: "Queue Chapter 1",
				materializationStatus: "materialized",
				nodeIds: ["nq1"],
			},
			{
				chapterId: "qch_2",
				courseId: "course_queue",
				order: 2,
				title: "Queue Chapter 2",
				materializationStatus: "materialized",
				nodeIds: ["nq2"],
			},
		],
		milestones: [],
		constraints: [],
	});
	stores.graphStore.appendScopedNode(scopedNode("n1", "Limit definition", "course_probe"));
	stores.graphStore.appendScopedNode(scopedNode("n2", "Derivative definition", "course_probe"));
	stores.graphStore.appendScopedNode(scopedNode("n_bad", "Cross-course node", "course_other"));
	stores.graphStore.appendScopedNode(scopedNode("nq1", "Queue Limit", "course_queue"));
	stores.graphStore.appendScopedNode(scopedNode("nq2", "Queue Derivative", "course_queue"));
});

describe("grouped study-block payload", () => {
	it("unions only the group's course-valid bound targets and omits chapter when mixed", async () => {
		const raw = groupStudyBlocks([
			rawItem({
				itemId: "q:l2_probe:chapter:course_probe:ch_probe_1",
				nodeId: "n1",
				title: "Limits",
				actionKind: "l2_probe",
				chapterId: "ch_probe_1",
				probeTargets: [
					{ id: "n1", name: "Stale name", statement: "Stale statement" },
					{ id: "n_bad", name: "Cross-course node", statement: "Should be filtered" },
				],
			}),
			rawItem({
				itemId: "q:l2_probe:chapter:course_probe:ch_probe_2",
				nodeId: "n2",
				title: "Derivatives",
				actionKind: "l2_probe",
				chapterId: "ch_probe_2",
				probeTargets: [{ id: "n2", name: "Derivative definition", statement: "Should be canonical" }],
			}),
		]);
		assert.equal(raw.length, 1);
		const enriched = prepareQueueItemForActivity(raw[0]!);
		assert.deepEqual(
			(enriched as { studyBlock?: { members: Array<{ probeTargets?: Array<{ id: string }> }> } }).studyBlock?.members.map(
				(member) => member.probeTargets?.map((target) => target.id),
			),
			[["n1"], ["n2"]],
			"cross-course target is removed from the group",
		);
		assert.deepEqual(enriched.probeTargets?.map((target) => target.id), ["n1", "n2"]);

		const payload = queueItemLaunchPayload(enriched);
		assert.equal(payload.kind, "practice");
		assert.equal(payload.learningContext?.courseId, "course_probe");
		assert.equal(payload.learningContext?.chapterId, undefined, "mixed chapters omit chapter");
		assert.equal(payload.learningContext?.budgetMinutes, 6, "per-problem budget, not total");
		assert.deepEqual(payload.graphContext.propositions, [
			{ id: "n1", name: "Limit definition", statement: "Canonical statement for Limit definition" },
			{ id: "n2", name: "Derivative definition", statement: "Canonical statement for Derivative definition" },
		]);
		const goal = payload.learningContext?.goal ?? "";
		assert.match(goal, /逐题 one by one/);
		assert.match(goal, /never all-in-one/);
		assert.match(goal, /Limits.*6 分钟/);
		assert.match(goal, /Derivatives.*6 分钟/);
		assert.match(goal, /不追加.*额外问题/);
		assert.match(goal, /no fallback credit to other group targets/);
		assert.ok(goal.length <= 1000);

		const opening = queueItemOpeningPrompt(enriched) ?? "";
		assert.match(opening, /one by one/i);
		assert.match(opening, /never combine them into one all-in-one/i);
		assert.match(opening, /Limits.*6 minutes/);
		assert.match(opening, /Derivatives.*6 minutes/);
		assert.match(opening, /never stop after the first member/i);
		assert.match(opening, /no extra problems/i);
		assert.match(opening, /never fall back credit to any other group target/i);
		assert.equal(
			opening,
			studyBlockOpeningPrompt((enriched as unknown as { studyBlock: { members: import("../src/core/study-blocks.ts").StudyBlockMember[] } }).studyBlock.members),
		);

		const created = await createChatFromBody(payload);
		assert.equal(created.status, 200);
		const record = stores.chatStore.getChat(created.body.id as string)!;
		assert.equal(record.kind, "practice");
		assert.equal(record.learningContext?.courseId, "course_probe");
		assert.equal(record.learningContext?.chapterId, undefined);
		assert.deepEqual(record.learningContext?.targetNodeIds, ["n1", "n2"]);
		const marker = record.messages.find(
			(message) => message.role === "custom" && message.customType === "graph-context",
		) as { details?: { propositions?: Array<{ id: string; name: string; statement: string }> } } | undefined;
		assert.deepEqual(marker?.details?.propositions?.map((p) => p.id), ["n1", "n2"]);
		assert.match(marker?.details?.propositions?.[0]?.statement ?? "", /Canonical statement/);
	});

	it("keeps chapter for a same-chapter review group and enriches member nodes as explicit targets", () => {
		const raw = groupStudyBlocks([
			rawItem({
				itemId: "q:review_recall:n1",
				nodeId: "n1",
				title: "Limit definition",
				actionKind: "review_recall",
				chapterId: "ch_probe_1",
			}),
			rawItem({
				itemId: "q:review_recall:n2",
				nodeId: "n2",
				title: "Derivative definition",
				actionKind: "review_recall",
				chapterId: "ch_probe_1",
			}),
		]);
		assert.equal(raw.length, 1);
		const enriched = prepareQueueItemForActivity(raw[0]!);
		const payload = queueItemLaunchPayload(enriched);
		assert.equal(payload.learningContext?.chapterId, "ch_probe_1");
		assert.equal(payload.learningContext?.budgetMinutes, 6);
		assert.deepEqual(payload.graphContext.propositions.map((p) => p.id), ["n1", "n2"]);
		assert.equal(payload.learningContext?.goal, studyBlockGoal(raw[0]!.studyBlock!.members));
		assert.match(payload.learningContext?.goal ?? "", /1\. 《Limit definition》/);
		assert.match(payload.learningContext?.goal ?? "", /2\. 《Derivative definition》/);
		assert.match(payload.learningContext?.goal ?? "", /不追加/);
	});

	it("preserves mixed review 6/8 member budgets in prompts with a per-problem guard, not the 14-minute total", async () => {
		const raw = groupStudyBlocks([
			rawItem({
				itemId: "q:review_recall:n1",
				nodeId: "n1",
				title: "Limit definition",
				actionKind: "review_recall",
				chapterId: "ch_probe_1",
				estimatedMinutes: 6,
			}),
			rawItem({
				itemId: "q:practice_interleave:n2",
				nodeId: "n2",
				title: "Derivative definition",
				actionKind: "practice_interleave",
				chapterId: "ch_probe_2",
				estimatedMinutes: 8,
			}),
		]);
		assert.equal(raw.length, 1, "recall 6 + interleave 8 form one mixed-review block");
		assert.equal(raw[0]!.estimatedMinutes, 14, "the block total is 14 minutes");
		const enriched = prepareQueueItemForActivity(raw[0]!);
		const payload = queueItemLaunchPayload(enriched);
		assert.equal(payload.kind, "practice");
		assert.equal(payload.learningContext?.courseId, "course_probe");
		assert.equal(payload.learningContext?.chapterId, undefined, "cross-chapter mixed review omits chapter");
		assert.equal(
			payload.learningContext?.budgetMinutes,
			8,
			"conservative per-problem guard, never the 14-minute total",
		);
		assert.deepEqual(
			payload.graphContext.propositions.map((proposition) => proposition.id),
			["n1", "n2"],
		);
		const goal = payload.learningContext?.goal ?? "";
		assert.match(goal, /1\. 《Limit definition》.*6 分钟/);
		assert.match(goal, /2\. 《Derivative definition》.*8 分钟/);
		assert.match(goal, /never all-in-one/);
		assert.match(goal, /no extra questions/);
		assert.ok(goal.length <= 1000);

		const opening = queueItemOpeningPrompt(enriched) ?? "";
		assert.match(opening, /1\. "Limit definition".*6 minutes/);
		assert.match(opening, /2\. "Derivative definition".*8 minutes/);
		assert.match(opening, /never combine them into one all-in-one/i);
		assert.match(opening, /member 1's own 6-minute per-question limit/);

		// Metadata crossing a serialization seam still recovers each atomic
		// kind's own budget instead of reusing the 14-minute group total.
		const fallback = queueItemLaunchPayload({ ...enriched, studyBlock: undefined });
		assert.equal(fallback.learningContext?.budgetMinutes, 8);
		const fallbackGoal = fallback.learningContext?.goal ?? "";
		assert.match(fallbackGoal, /限时 6 分钟/);
		assert.match(fallbackGoal, /限时 8 分钟/);
		assert.deepEqual(
			fallback.graphContext.propositions.map((proposition) => proposition.id),
			["n1", "n2"],
		);
	});

	it("truncates long mixed-review goals without dropping any member or its budget", () => {
		const longId = "n".repeat(180);
		const members = [
			{
				itemId: `q:review_recall:${longId}1`,
				nodeId: `${longId}1`,
				title: `Recall ${"甲".repeat(160)}`,
				courseId: "course_probe",
				chapterId: "ch_probe_1",
				actionKind: "review_recall" as const,
				estimatedMinutes: 6,
			},
			{
				itemId: `q:practice_interleave:${longId}2`,
				nodeId: `${longId}2`,
				title: `Interleave ${"乙".repeat(160)}`,
				courseId: "course_probe",
				chapterId: "ch_probe_2",
				actionKind: "practice_interleave" as const,
				estimatedMinutes: 8,
			},
		];
		const goal = studyBlockGoal(members);
		assert.ok(goal.length <= 1000);
		assert.match(goal, /1\. /);
		assert.match(goal, /2\. /);
		assert.match(goal, /6m/);
		assert.match(goal, /8m/);
		assert.ok(goal.includes("2. "));
	});

	it("encodes a stable bounded activity reference for the grouped item", () => {
		const grouped = groupStudyBlocks([
			rawItem({ itemId: "q:review_recall:n1", nodeId: "n1", actionKind: "review_recall" }),
			rawItem({ itemId: "q:review_recall:n2", nodeId: "n2", actionKind: "review_recall" }),
		]);
		assert.equal(grouped.length, 1);
		const item = grouped[0]!;
		const ref = queueItemActivityRef("2030-03-05", item);
		const decoded = decodeActivityReference(ref);
		assert.ok(decoded);
		assert.equal(decoded?.itemId, item.itemId);
		assert.deepEqual(studyBlockItemIds(decoded!.itemId), ["q:review_recall:n1", "q:review_recall:n2"]);
	});
});

describe("grouped targeted teaching goal", () => {
	it("gives targeted_teaching new_encode an explicit reteach-the-gaps goal and opening prompt", () => {
		const item = rawItem({
			itemId: "q:new_encode:n1",
			nodeId: "n1",
			title: "Limit definition gap",
			actionKind: "new_encode",
			phase: "encode",
			estimatedMinutes: 15,
			reasons: ["targeted_teaching"],
		});
		const payload = queueItemLaunchPayload(item);
		assert.equal(payload.kind, undefined);
		assert.equal(isTargetedTeachingGoal(payload.learningContext?.goal), true);
		assert.match(payload.learningContext?.goal ?? "", /针对性重讲缺口/);
		assert.match(payload.learningContext?.goal ?? "", /reteach the diagnosed gaps/i);
		assert.match(payload.learningContext?.goal ?? "", /不追加额外问题/);
		const opening = queueItemOpeningPrompt(item) ?? "";
		assert.match(opening, /targeted reteaching/i);
		assert.match(opening, /diagnosed gap/i);
		assert.match(opening, /do not add extra questions/i);
		assert.equal(groupStudyBlocks([item, { ...item, itemId: "q:new_encode:n2", nodeId: "n2" }]).length, 2);
	});
});

describe("grouped practice flow gate and attribution", () => {
	it("conclude frees the gate so the next member's problem can be posed (no end after one)", async () => {
		const gate = createPracticeGate({ chatId: "c_group", chatStore: { getChat: () => null } });
		const nodes = () => [
			{ id: "n1", name: "Limit definition" },
			{ id: "n2", name: "Derivative definition" },
		];
		const problem = problemTool(gate, nodes, undefined, 6);
		const conclude = concludeTool(gate);
		const pose1 = await problem.execute("call_p1", {
			statement: "Which definition applies here?",
			mode: "recall",
			target: ["n1"],
			modelSolution: "The limit definition.",
		} as never);
		assert.equal(pose1.isError, undefined);
		assert.equal(pose1.terminate, true);
		assert.equal(gate.problemActive, true);

		const done1 = await conclude.execute("call_c1", {
			outcome: "solved",
			verdict: "Correct on member 1.",
			rung: null,
			missClass: null,
			retest: false,
			nodeAttributions: [{ nodeId: "n1", status: "demonstrated" }],
		} as never);
		assert.equal(done1.isError, undefined);
		assert.equal(done1.terminate, undefined, "conclude does not end the grouped flow");
		assert.equal(gate.problemActive, false, "the gate frees for the next member");

		const pose2 = await problem.execute("call_p2", {
			statement: "Which definition applies to member 2?",
			mode: "recall",
			target: ["n2"],
			modelSolution: "The derivative definition.",
		} as never);
		assert.equal(pose2.isError, undefined, "the next grouped member is admitted");
		assert.equal(pose2.terminate, true);
		assert.equal(gate.problemActive, true);

		const doctrine = composeInstructions("practice");
		assert.match(doctrine, /Grouped study blocks/);
		assert.match(doctrine, /never combine members into one all-in-one problem/i);
	});

	it("never falls back credit to another group member's target", async () => {
		const chat = stores.chatStore.createChat(
			"Grouped attribution",
			"practice",
			{
				courseId: "course_probe",
				source: "nodes",
				targetNodeIds: ["n1", "n2"],
				goal: "grouped practice",
			},
		);
		const stamps = {
			api: "faux",
			provider: "faux",
			model: "faux",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
		} as const;
		function pair(problemTargets: string[], attributions?: Array<{ nodeId: string; status: string }>): LhMessage[] {
			return [
				newGraphContextMessage(
					[
						{ id: "n1", name: "Limit definition", statement: "Canonical statement for Limit definition" },
						{ id: "n2", name: "Derivative definition", statement: "Canonical statement for Derivative definition" },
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
								statement: "One focused problem for member 1.",
								mode: "recall",
								target: problemTargets,
								modelSolution: "Committed.",
							},
						},
					],
					timestamp: 100,
					...stamps,
				} as LhMessage & AssistantMessage,
				{
					id: "m_p_ack",
					role: "toolResult",
					toolCallId: "call_p",
					toolName: "problem",
					content: [{ type: "text", text: "ok" }],
					details: null,
					isError: false,
					timestamp: 101,
				} as LhMessage & ToolResultMessage,
				newThinkingMessage("call_p", "Member 1 answer."),
				{
					id: "m_c",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_c",
							name: "conclude",
							arguments: {
								outcome: "solved",
								verdict: "Clean.",
								rung: null,
								missClass: null,
								retest: false,
								...(attributions !== undefined ? { nodeAttributions: attributions } : {}),
							},
						},
					],
					timestamp: 200,
					...stamps,
				} as LhMessage & AssistantMessage,
				{
					id: "m_c_ack",
					role: "toolResult",
					toolCallId: "call_c",
					toolName: "conclude",
					content: [{ type: "text", text: "ok" }],
					details: null,
					isError: false,
					timestamp: 201,
				} as LhMessage & ToolResultMessage,
			];
		}
		stores.chatStore.saveMessages(chat.id, pair(["n1"]));
		const deps = {
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			epistemicStore: stores.epistemicStore,
		};
		const first = await syncChatEpistemicEvents(deps, chat.id);
		const events = stores.epistemicStore
			.readEvents()
			.filter((event) => event.eventId.startsWith(`${chat.id}:`));
		assert.deepEqual(events.map((event) => event.nodeId), ["n1"], "fallback credits only this member's tested target, never n2");
		assert.equal(first.appendedEvents, 1);

		const chat2 = stores.chatStore.createChat(
			"Grouped attribution outside",
			"practice",
			{
				courseId: "course_probe",
				source: "nodes",
				targetNodeIds: ["n1", "n2"],
				goal: "grouped practice",
			},
		);
		stores.chatStore.saveMessages(chat2.id, [
			newGraphContextMessage(
				[
					{ id: "n1", name: "Limit definition", statement: "Canonical statement for Limit definition" },
					{ id: "n2", name: "Derivative definition", statement: "Canonical statement for Derivative definition" },
				],
				[],
			),
			...pair(["n1"], [{ nodeId: "n2", status: "demonstrated" }]).slice(1),
		]);
		await syncChatEpistemicEvents(deps, chat2.id);
		const chat2Events = stores.epistemicStore
			.readEvents()
			.filter((event) => event.eventId.startsWith(`${chat2.id}:`));
		assert.equal(chat2Events.length, 0, "attribution outside the current problem target is not credited");
	});
});


describe("grouped queue activity start and resume", () => {
	it("starts one grouped session for the encoded block and resumes it idempotently", async () => {
		stores.epistemicStore.appendEvents([
			{
				eventId: "external_sync:course_queue:nq1:2030-03-01T00:00:00.000Z",
				timestamp: "2030-03-01T00:00:00.000Z",
				courseId: "course_queue",
				sourceKind: "external_sync",
				nodeId: "nq1",
				status: "slipped",
				tierEvaluated: 0,
				directAttempt: false,
				hintRung: 0,
			},
			{
				eventId: "external_sync:course_queue:nq2:2030-03-01T00:00:00.000Z",
				timestamp: "2030-03-01T00:00:00.000Z",
				courseId: "course_queue",
				sourceKind: "external_sync",
				nodeId: "nq2",
				status: "slipped",
				tierEvaluated: 0,
				directAttempt: false,
				hintRung: 0,
			},
		]);
		const nowMs = Date.parse("2030-03-05T02:00:00Z");
		const queue = await getTodayQueue({ nowMs, budgetMinutes: 120, horizonDays: 14 });
		const grouped = queue.items.find(
			(item) =>
				item.courseId === "course_queue" &&
				item.actionKind === "l2_probe" &&
				studyBlockItemIds(item.itemId).length >= 2,
		);
		assert.ok(grouped?.activityRef, "queue exposes the grouped probe block");
		assert.deepEqual(
			studyBlockItemIds(grouped!.itemId),
			[
				"q:l2_probe:chapter:course_queue:qch_1",
				"q:l2_probe:chapter:course_queue:qch_2",
			],
		);
		const decoded = decodeActivityReference(grouped!.activityRef);
		assert.ok(decoded);
		assert.equal(decoded?.itemId, grouped!.itemId);

		const resolved = await resolveQueueActivity(grouped!.activityRef, nowMs);
		assert.equal(resolved.status, "ready");
		assert.equal(resolved.openingPrompt, queueItemOpeningPrompt(resolved.item!));
		assert.match(resolved.openingPrompt ?? "", /never combine them into one all-in-one/i);
		assert.match(resolved.openingPrompt ?? "", /no extra problems/i);

		const before = stores.chatStore.listChats().length;
		const [first, second] = await Promise.all([
			startQueueActivity(grouped!.activityRef, nowMs),
			startQueueActivity(grouped!.activityRef, nowMs),
		]);
		assert.equal(first.status, "started");
		assert.equal(second.status, "resumed");
		assert.equal(first.chatId, second.chatId);
		assert.equal(stores.chatStore.listChats().length, before + 1);
		const chat = stores.chatStore.getChat(first.chatId!)!;
		assert.equal(chat.activityRef, grouped!.activityRef);
		assert.equal(chat.kind, "practice");
		assert.equal(chat.learningContext?.courseId, "course_queue");
		assert.equal(chat.learningContext?.chapterId, undefined);
		assert.equal(chat.learningContext?.budgetMinutes, 6);
		assert.deepEqual(chat.learningContext?.targetNodeIds, ["nq1", "nq2"]);
		assert.match(chat.learningContext?.goal ?? "", /逐题 one by one/);
		const resumed = await startQueueActivity(grouped!.activityRef, nowMs);
		assert.equal(resumed.status, "resumed");
		assert.equal(resumed.chatId, first.chatId);
		assert.equal(stores.chatStore.listChats().length, before + 1);
	});

	it("groups the actual same-day recall 6 + interleave 8 queue items into one mixed-review session and resumes across queue regrouping", async () => {
		const courseId = "course_mixed_review";
		const nowMs = Date.parse("2030-03-05T02:00:00Z");
		const date = "2030-03-05";
		const recallNode = "nm_recall";
		const interleaveNode = "nm_interleave";
		const recall2Node = "nm_recall_2";
		const state = stores.curriculumStore.readState();
		state.courses.push({
			courseId,
			termId: "t1",
			title: "Mixed Review Course",
			memoryPoolId: "formal_derivation",
			lifecycle: "active",
			prerequisiteCourseIds: [],
			assessmentProfile: { formats: [] },
			targetRetentionBand: [0.8, 0.9],
		});
		state.chapters.push(
			{
				chapterId: "nm_ch_recall",
				courseId,
				order: 1,
				title: "Recall Chapter",
				materializationStatus: "materialized",
				nodeIds: [recallNode],
			},
			{
				chapterId: "nm_ch_interleave",
				courseId,
				order: 2,
				title: "Interleave Chapter",
				materializationStatus: "materialized",
				nodeIds: [interleaveNode],
			},
			{
				chapterId: "nm_ch_recall_2",
				courseId,
				order: 3,
				title: "Recall Chapter Two",
				materializationStatus: "materialized",
				nodeIds: [recall2Node],
			},
		);
		stores.curriculumStore.writeState(state);
		for (const nodeId of [recallNode, interleaveNode, recall2Node]) {
			stores.graphStore.appendScopedNode(scopedNode(nodeId, `Node ${nodeId}`, courseId));
		}
		const groundingAt = "2030-02-23T02:00:00.000Z";
		stores.epistemicStore.appendEvents([
			...[recallNode, recall2Node].map((nodeId) => ({
				eventId: `ground:${courseId}:${nodeId}`,
				timestamp: groundingAt,
				courseId,
				sourceKind: "practice" as const,
				nodeId,
				status: "demonstrated" as const,
				tierEvaluated: 0 as const,
				directAttempt: true,
				hintRung: 0 as const,
			})),
			{
				eventId: `ground:${courseId}:${interleaveNode}`,
				timestamp: groundingAt,
				courseId,
				sourceKind: "practice" as const,
				nodeId: interleaveNode,
				status: "demonstrated" as const,
				tierEvaluated: 1 as const,
				directAttempt: true,
				hintRung: 0 as const,
			},
		]);

		const queue = await getTodayQueue({
			nowMs,
			budgetMinutes: 120,
			horizonDays: 14,
			onBeforeQueueRead: () => {},
		});
		const courseItems = queue.items.filter((item) => item.courseId === courseId);
		assert.equal(courseItems.length, 1, "recall 6 + interleave 8 no longer split into two sessions");
		const block = courseItems[0]!;
		assert.equal(block.estimatedMinutes, 20, "6 + 8 + 6 member minutes");
		assert.equal(studyBlockItemIds(block.itemId).length, 3);
		const blockMembers = studyBlockOf(block)?.members ?? [];
		assert.equal(
			blockMembers.some(
				(member) =>
					member.actionKind === "review_recall" && member.estimatedMinutes === 6,
			),
			true,
		);
		assert.equal(
			blockMembers.some(
				(member) =>
					member.actionKind === "practice_interleave" &&
					member.estimatedMinutes === 8,
			),
			true,
		);

		// Reference a 2-member subgroup of the 3-member queue block (6 + 8):
		// the day queue groups differently, so resolution must rebuild exactly
		// those pending members without losing either member's own budget.
		const recallMember = blockMembers.find(
			(member) =>
				member.actionKind === "review_recall" &&
				member.nodeId !== recall2Node,
		)!;
		const interleaveMember = blockMembers.find(
			(member) => member.actionKind === "practice_interleave",
		)!;
		const subset = groupStudyBlocks([
			rawItem({
				itemId: recallMember.itemId,
				nodeId: recallMember.nodeId,
				title: recallMember.title,
				actionKind: "review_recall",
				courseId,
				chapterId: recallMember.chapterId,
				estimatedMinutes: 6,
			}),
			rawItem({
				itemId: interleaveMember.itemId,
				nodeId: interleaveMember.nodeId,
				title: interleaveMember.title,
				actionKind: "practice_interleave",
				courseId,
				chapterId: interleaveMember.chapterId,
				estimatedMinutes: 8,
			}),
		]);
		assert.equal(subset.length, 1);
		const ref = queueItemActivityRef(date, subset[0]!);
		const resolved = await resolveQueueActivity(ref, nowMs);
		assert.equal(resolved.status, "ready");
		assert.equal(resolved.item?.estimatedMinutes, 14);
		assert.equal(resolved.item?.courseId, courseId);
		assert.deepEqual(
			studyBlockOf(resolved.item!)?.members.map((member) => ({
				actionKind: member.actionKind,
				estimatedMinutes: member.estimatedMinutes,
			})),
			[
				{ actionKind: "review_recall", estimatedMinutes: 6 },
				{ actionKind: "practice_interleave", estimatedMinutes: 8 },
			],
		);
		assert.match(resolved.openingPrompt ?? "", /6 minutes/);
		assert.match(resolved.openingPrompt ?? "", /8 minutes/);

		const before = stores.chatStore.listChats().length;
		const started = await startQueueActivity(ref, nowMs);
		assert.equal(started.status, "started");
		assert.ok(started.chatId);
		assert.equal(stores.chatStore.listChats().length, before + 1);
		const chat = stores.chatStore.getChat(started.chatId!)!;
		assert.equal(chat.activityRef, ref);
		assert.equal(chat.kind, "practice");
		assert.equal(chat.learningContext?.courseId, courseId);
		assert.equal(chat.learningContext?.chapterId, undefined);
		assert.equal(chat.learningContext?.budgetMinutes, 8);
		const goal = chat.learningContext?.goal ?? "";
		assert.match(goal, /6 分钟/);
		assert.match(goal, /8 分钟/);
		assert.match(goal, /never all-in-one/);
		assert.deepEqual(chat.learningContext?.targetNodeIds, [
			recallMember.nodeId,
			interleaveMember.nodeId,
		]);

		const resumed = await startQueueActivity(ref, nowMs);
		assert.equal(resumed.status, "resumed");
		assert.equal(resumed.chatId, started.chatId);
		assert.equal(stores.chatStore.listChats().length, before + 1);
		assert.match(resumed.openingPrompt ?? "", /6 分钟/);
		assert.match(resumed.openingPrompt ?? "", /8 分钟/);
	});
});
