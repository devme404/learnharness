/**
 * Exact current-member minute budgets for native queued mixed-review study
 * blocks: helper resolution from activityRef + native accepted poses, plus
 * the server next-problem prompt note. Isolated synthetic data only.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	type AssistantMessage,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";

process.env.OPENROUTER_API_KEY ??= "isolated-presence-only";

const { stores } = await import("../src/server/stores.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { groupStudyBlocks } = await import("../src/core/study-blocks.ts");
const {
	encodeActivityReference,
	practiceMemberBudgetMinutes,
	queueItemActivityRef,
} = await import("../src/core/learning-activity.ts");
const {
	PRACTICE_PROBLEM_TOOL,
} = await import("../src/core/native-messages.ts");
import type { QueueItem } from "../src/core/scheduler/daily-queue.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

after(async () => {
	await stores.derivedIndex.close();
});

function queueItem(
	overrides: Partial<QueueItem> & Pick<QueueItem, "itemId" | "actionKind">,
): QueueItem {
	return {
		nodeId: overrides.nodeId ?? "n1",
		title: overrides.title ?? overrides.nodeId ?? "Node",
		courseId: "course_group",
		chapterId: "ch_group",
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

function mixedReviewRef(threeMembers = false): string {
	const items = [
		queueItem({
			itemId: "q:review_recall:n1",
			nodeId: "n1",
			title: "Recall One",
			actionKind: "review_recall",
			estimatedMinutes: 6,
		}),
		queueItem({
			itemId: "q:practice_interleave:n2",
			nodeId: "n2",
			title: "Interleave Two",
			actionKind: "practice_interleave",
			estimatedMinutes: 8,
		}),
		...(threeMembers
			? [
					queueItem({
						itemId: "q:review_recall:n3",
						nodeId: "n3",
						title: "Recall Three",
						actionKind: "review_recall",
						estimatedMinutes: 6,
					}),
				]
			: []),
	];
	const grouped = groupStudyBlocks(items);
	assert.equal(grouped.length, 1);
	return queueItemActivityRef("2030-03-05", grouped[0]!);
}

const STAMPS = {
	api: "faux",
	provider: "test",
	model: "test-model",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
} as const;

function assistantToolCall(
	id: string,
	callId: string,
	name: string,
	args: Record<string, unknown>,
): LhMessage {
	return {
		id,
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name, arguments: args }],
		timestamp: 1,
		stopReason: "toolUse",
		...STAMPS,
	} as LhMessage & AssistantMessage;
}

function toolResult(
	id: string,
	callId: string,
	name: string,
	isError = false,
): LhMessage {
	return {
		id,
		role: "toolResult",
		toolCallId: callId,
		toolName: name,
		content: [{ type: "text", text: isError ? "error" : "ok" }],
		details: isError ? { error: "invalid" } : null,
		isError,
		timestamp: 2,
	} as LhMessage & ToolResultMessage;
}

function problemPose(callId: string, target: string): LhMessage[] {
	return [
		assistantToolCall(`m_${callId}`, callId, PRACTICE_PROBLEM_TOOL, {
			statement: "A focused problem?",
			mode: "recall",
			target: [target],
			modelSolution: "Short committed solution.",
		}),
		toolResult(`r_${callId}`, callId, PRACTICE_PROBLEM_TOOL),
	];
}

function erroredProblemPose(callId: string): LhMessage[] {
	return [
		assistantToolCall(`m_${callId}`, callId, PRACTICE_PROBLEM_TOOL, {
			statement: "Too long?",
			mode: "recall",
			target: ["n1"],
			modelSolution: "Solution.",
		}),
		toolResult(`r_${callId}`, callId, PRACTICE_PROBLEM_TOOL, true),
	];
}

function concludePair(callId: string): LhMessage[] {
	return [
		assistantToolCall(`m_${callId}`, callId, "conclude", {
			outcome: "solved",
			verdict: "Clean.",
			rung: null,
			missClass: null,
			retest: false,
		}),
		toolResult(`r_${callId}`, callId, "conclude"),
	];
}

function dismissedMarker(problemCallId: string): LhMessage {
	return {
		id: `dismiss_${problemCallId}`,
		role: "custom",
		customType: "problem-dismissed",
		content: "",
		display: true,
		details: { problemCallId },
		timestamp: 3,
	} as LhMessage;
}

describe("practiceMemberBudgetMinutes helper", () => {
	it("resolves active and next mixed-review budgets from activityRef and accepted poses", () => {
		const activityRef = mixedReviewRef();
		const first = problemPose("call_p1", "n1");
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: first,
				target: "active",
				fallbackMinutes: 8,
			}),
			6,
		);
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: first,
				target: "next",
				fallbackMinutes: 8,
			}),
			8,
			"an active first problem counts as consumed before the next pose",
		);

		const afterFirst = [...first, ...concludePair("call_c1")];
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: afterFirst,
				target: "active",
				fallbackMinutes: 8,
			}),
			8,
			"no active pose falls back to the persisted group max",
		);
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: afterFirst,
				target: "next",
				fallbackMinutes: 8,
			}),
			8,
		);

		const second = [...afterFirst, ...problemPose("call_p2", "n2")];
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: second,
				target: "active",
				fallbackMinutes: 8,
			}),
			8,
		);
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: second,
				target: "next",
				fallbackMinutes: 8,
			}),
			8,
			"past the last member keeps the group max fallback",
		);
	});

	it("excludes errored poses and counts skipped poses as consumed", () => {
		const activityRef = mixedReviewRef();
		const errored = erroredProblemPose("call_err");
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: errored,
				target: "next",
				fallbackMinutes: 8,
			}),
			6,
			"an errored pose never consumes member 1",
		);
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: errored,
				target: "active",
				fallbackMinutes: 8,
			}),
			8,
			"an errored pose is never active",
		);

		const first = [...errored, ...problemPose("call_p1", "n1")];
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: first,
				target: "active",
				fallbackMinutes: 8,
			}),
			6,
			"the first accepted pose is member 1 despite an earlier errored attempt",
		);

		const skipped = [...first, dismissedMarker("call_p1")];
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: skipped,
				target: "next",
				fallbackMinutes: 8,
			}),
			8,
			"the skipped problem counts as consumed",
		);

		const second = [...skipped, ...problemPose("call_p2", "n2")];
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: second,
				target: "active",
				fallbackMinutes: 8,
			}),
			8,
		);
	});

	it("supports a third member and preserves fallbacks for unknown refs and non-groups", () => {
		const activityRef = mixedReviewRef(true);
		const firstTwo = [
			...problemPose("call_p1", "n1"),
			...concludePair("call_c1"),
			...problemPose("call_p2", "n2"),
			...concludePair("call_c2"),
		];
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef,
				messages: firstTwo,
				target: "next",
				fallbackMinutes: 8,
			}),
			6,
			"third member restores its own 6-minute budget",
		);

		const unknown = encodeActivityReference({
			date: "2030-03-05",
			courseId: "course_group",
			itemId: "q:review_recall:n1",
		});
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef: unknown,
				messages: firstTwo,
				target: "next",
				fallbackMinutes: 8,
			}),
			8,
			"non-grouped item ids keep the persisted fallback",
		);
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef: "a1_malformed",
				messages: firstTwo,
				target: "active",
				fallbackMinutes: 8,
			}),
			8,
		);
		assert.equal(
			practiceMemberBudgetMinutes({
				activityRef: undefined,
				messages: [],
				target: "next",
				fallbackMinutes: undefined,
			}),
			undefined,
		);
	});
});

async function captureDynamicNote(input: {
	activityRef: string;
	messages: LhMessage[];
}): Promise<string | undefined> {
	const chat = chatStore.createChat(
		"Grouped budget prompt",
		"practice",
		{ source: "nodes", targetNodeIds: [], goal: "Grouped review", budgetMinutes: 8 },
		input.activityRef,
	);
	chatStore.saveSettings(chat.id, {
		model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
	});
	chatStore.saveMessages(chat.id, input.messages);
	const faux = createFauxCore({});
	faux.setResponses([fauxAssistantMessage("Ready.")]);
	let capturedNote: string | undefined;
	const response = await handleChatRequest(
		new Request("http://test/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "go" } }),
		}),
		(opts) => {
			capturedNote = opts.dynamicContextNote;
			return createPracticeAgent(
				{ chatId: chat.id, chatStore },
				{
					engine: { model: faux.getModel(), streamFn: faux.streamSimple },
					messages: opts.messages,
				},
			);
		},
	);
	assert.equal(response.status, 200, await response.clone().text());
	const turn = runningTurn(chat.id);
	if (turn) await new Response(turn.subscribe()).text();
	return capturedNote;
}

describe("chat-handler next-problem member budget", () => {
	it("uses the first member's 6-minute budget for an empty grouped session", async () => {
		const note = await captureDynamicNote({
			activityRef: mixedReviewRef(),
			messages: [],
		});
		assert.match(note ?? "", /Timed Practice Budget — 6 minutes/);
		assert.match(note ?? "", /learningContext\.budgetMinutes=6/);
		assert.doesNotMatch(note ?? "", /Timed Practice Budget — 8 minutes/);
	});

	it("advances to the second member's 8-minute budget after one accepted pose", async () => {
		const note = await captureDynamicNote({
			activityRef: mixedReviewRef(),
			messages: problemPose("call_p1", "n1"),
		});
		assert.match(note ?? "", /Timed Practice Budget — 8 minutes/);
		assert.match(note ?? "", /learningContext\.budgetMinutes=8/);
	});
});
