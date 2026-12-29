import test from "node:test";
import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonValue, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	createMissedQuizGuard,
	findUncheckedPlanNodes,
	MISSED_QUIZ_NUDGE_CUSTOM_TYPE,
	shouldNudgeMissedQuiz,
} from "../src/agent/dtudy-missed-quiz-guard.ts";
import { nativeInputCause, toLlmMessages } from "../src/core/native-messages.ts";

function assistantWith(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function toolResult(toolCallId: string, toolName: string, details: JsonValue, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "ok" }],
		details,
		isError,
		timestamp: Date.now(),
	};
}

function basePlanTranscript(): AgentMessage[] {
	return [
		{ role: "user", content: "Teach normal distribution", timestamp: 1 },
		assistantWith(
			[
				{
					type: "toolCall",
					id: "call_plan_1",
					name: "plan_init",
					arguments: {
						nodes: [
							{ id: "n-pdf", title: "Density formula" },
							{ id: "n-sym", title: "Symmetry and standardization" },
						],
						edges: [{ from: "n-pdf", to: "n-sym" }],
					},
				},
			],
			"toolUse",
		),
		toolResult("call_plan_1", "plan_init", { ok: true }),
	];
}

test("findUncheckedPlanNodes reports unchecked nodes until passing quiz toolResult", () => {
	const messages = basePlanTranscript();
	assert.deepEqual(findUncheckedPlanNodes(messages), {
		planNodes: ["n-pdf", "n-sym"],
		checkedNodes: [],
		uncheckedNodes: ["n-pdf", "n-sym"],
	});

	// Wrong quiz answer leaves the node unchecked.
	messages.push(
		assistantWith([{ type: "toolCall", id: "call_q1", name: "quiz", arguments: { nodeId: "n-pdf" } }], "toolUse"),
		toolResult("call_q1", "quiz", { kind: "quiz", correct: false }),
	);
	assert.deepEqual(findUncheckedPlanNodes(messages).uncheckedNodes, ["n-pdf", "n-sym"]);

	// Passing quiz checks n-pdf.
	messages.push(
		assistantWith([{ type: "toolCall", id: "call_q2", name: "quiz", arguments: { nodeId: "n-pdf" } }], "toolUse"),
		toolResult("call_q2", "quiz", { kind: "quiz", correct: true }),
	);
	assert.deepEqual(findUncheckedPlanNodes(messages).uncheckedNodes, ["n-sym"]);

	// Passing quiz on n-sym completes plan.
	messages.push(
		assistantWith([{ type: "toolCall", id: "call_q3", name: "quiz", arguments: { nodeId: "n-sym" } }], "toolUse"),
		toolResult("call_q3", "quiz", { kind: "quiz", correct: true }),
	);
	assert.deepEqual(findUncheckedPlanNodes(messages).uncheckedNodes, []);
});

test("shouldNudgeMissedQuiz triggers once when plan has unchecked node and assistant stops with prose only", () => {
	const messages = basePlanTranscript();
	const proseOnly = assistantWith([{ type: "text", text: "正态分布密度函数由均值和方差决定。下面来检验一下。" }]);

	assert.equal(
		shouldNudgeMissedQuiz({
			kind: "teach",
			messages,
			assistantMessage: proseOnly,
			alreadyNudged: false,
		}),
		true,
	);
	// Never triggers twice.
	assert.equal(
		shouldNudgeMissedQuiz({
			kind: "teach",
			messages,
			assistantMessage: proseOnly,
			alreadyNudged: true,
		}),
		false,
	);
	// Never triggers outside teach mode.
	assert.equal(
		shouldNudgeMissedQuiz({
			kind: "practice",
			messages,
			assistantMessage: proseOnly,
			alreadyNudged: false,
		}),
		false,
	);
});

test("shouldNudgeMissedQuiz does not trigger when quiz was called or all plan nodes passed", () => {
	const messages = basePlanTranscript();
	const withQuiz = assistantWith(
		[
			{ type: "text", text: "Explanation" },
			{ type: "toolCall", id: "call_q", name: "quiz", arguments: { nodeId: "n-pdf" } },
		],
		"toolUse",
	);
	assert.equal(
		shouldNudgeMissedQuiz({
			kind: "teach",
			messages,
			assistantMessage: withQuiz,
			alreadyNudged: false,
		}),
		false,
	);

	// Complete both nodes.
	messages.push(
		assistantWith([{ type: "toolCall", id: "q1", name: "quiz", arguments: { nodeId: "n-pdf" } }], "toolUse"),
		toolResult("q1", "quiz", { kind: "quiz", correct: true }),
		assistantWith([{ type: "toolCall", id: "q2", name: "quiz", arguments: { nodeId: "n-sym" } }], "toolUse"),
		toolResult("q2", "quiz", { kind: "quiz", correct: true }),
	);
	const wrapUp = assistantWith([{ type: "text", text: "两个知识点都已经通过。" }]);
	assert.equal(
		shouldNudgeMissedQuiz({
			kind: "teach",
			messages,
			assistantMessage: wrapUp,
			alreadyNudged: false,
		}),
		false,
	);
});

test("createMissedQuizGuard emits hidden automatic marker converting cleanly to LLM prompt", () => {
	const guard = createMissedQuizGuard("teach");
	const messages = basePlanTranscript();
	const proseOnly = assistantWith([{ type: "text", text: "讲解结束。" }]);

	const nudge = guard.maybeNudge(messages, proseOnly);
	assert.ok(nudge);
	assert.equal(nudge.customType, MISSED_QUIZ_NUDGE_CUSTOM_TYPE);
	assert.equal(nudge.display, false);
	assert.equal(nativeInputCause(nudge, messages), "automatic");

	// Guard enforces max 1 nudge per run.
	assert.equal(guard.maybeNudge(messages, proseOnly), undefined);

	// Converts to a model-facing user message via toLlmMessages.
	const llm = toLlmMessages([...messages, proseOnly, nudge]);
	const last = llm[llm.length - 1];
	assert.equal(last?.role, "user");
	assert.ok(JSON.stringify(last?.content).includes("quiz"));
});

test("shouldNudgeMissedQuiz skips explicit Finish wrap-up text", () => {
	const messages = basePlanTranscript();
	const wrapUp = assistantWith([{ type: "text", text: "你可以点击顶部栏的 Finish 结束本节。" }]);
	assert.equal(
		shouldNudgeMissedQuiz({
			kind: "teach",
			messages,
			assistantMessage: wrapUp,
			alreadyNudged: false,
		}),
		false,
	);
});
