import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	INTERRUPTED_TEXT,
	pendingPluginQuestionOf,
	toLlmMessages,
} from "../src/core/native-messages.ts";
import { newCompactionMarker } from "../src/core/compaction.ts";
import type { PluginQuestionSnapshot } from "../src/core/plugin-questions.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(
	id: string,
	calls: Array<{ id: string; name?: string }>,
	stopReason: "toolUse" | "error" | "aborted" = "toolUse",
): LhMessage {
	return {
		id,
		role: "assistant",
		content: calls.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name ?? "quiz",
			arguments: {},
		})),
		stopReason,
		timestamp: 1,
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage,
	} as unknown as LhMessage;
}

function toolResult(
	id: string,
	toolCallId: string,
	options: { toolName?: string; isError?: boolean } = {},
): LhMessage {
	return {
		id,
		role: "toolResult",
		toolCallId,
		toolName: options.toolName ?? "quiz",
		content: [{ type: "text", text: id }],
		details: null,
		isError: options.isError ?? false,
		timestamp: 2,
	} as unknown as LhMessage;
}

function pluginSnapshot(
	messageId: string,
	contentIndex: number,
	toolCallId: string,
	toolName: string,
	questionId: string,
): PluginQuestionSnapshot {
	return {
		protocolVersion: 1,
		pluginId: "fixture",
		typeId: "code",
		label: "Code",
		variant: "probe",
		questionId,
		occurrence: { messageId, contentIndex, toolCallId, toolName },
		contractVersion: 1,
		input: { question: "Write a value.\n", payload: { privateReference: "PRIVATE" } },
		questionSchema: {
			type: "object",
			properties: { privateReference: { type: "string" } },
			required: ["privateReference"],
			additionalProperties: false,
		},
		answerSchema: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }] },
		showThinking: true,
		requiresAnswerRefinement: false,
	};
}

function pluginPose(
	id: string,
	calls: Array<{ callId?: string; toolName?: string; questionId?: string }> = [{}],
): LhMessage {
	const snapshots: Record<string, PluginQuestionSnapshot> = {};
	const content = calls.map((call, contentIndex) => {
		const callId = call.callId ?? "call_0";
		const toolName = call.toolName ?? "plugin_code";
		const questionId = call.questionId ?? `question-${id}-${contentIndex}`;
		snapshots[String(contentIndex)] = pluginSnapshot(id, contentIndex, callId, toolName, questionId);
		return { type: "toolCall" as const, id: callId, name: toolName, arguments: {} };
	});
	return {
		id,
		role: "assistant",
		content,
		lhQuestions: snapshots,
		stopReason: "toolUse",
		timestamp: 1,
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage,
	} as unknown as LhMessage;
}

function snapshotOf(pose: LhMessage, contentIndex = 0): PluginQuestionSnapshot {
	return (pose as unknown as { lhQuestions: Record<string, PluginQuestionSnapshot> }).lhQuestions[String(contentIndex)]!;
}

function pluginAnswer(id: string, pose: LhMessage, contentIndex = 0, answer: unknown = "ok"): LhMessage {
	const snapshot = snapshotOf(pose, contentIndex);
	const details = {
		kind: "plugin-question",
		questionId: snapshot.questionId,
		pluginId: snapshot.pluginId,
		typeId: snapshot.typeId,
		contractVersion: snapshot.contractVersion,
		answer,
		thinking: "",
		answeredAt: "2026-11-02T12:00:00Z",
	};
	return {
		id,
		role: "toolResult",
		toolCallId: snapshot.occurrence.toolCallId,
		toolName: snapshot.occurrence.toolName,
		content: [{ type: "text", text: JSON.stringify(details) }],
		details,
		lhQuestionOccurrence: snapshot.occurrence,
		isError: false,
		timestamp: 2,
	} as unknown as LhMessage;
}

function pluginCancellation(id: string, occurrence: PluginQuestionSnapshot["occurrence"]): LhMessage {
	const details = { kind: "plugin-question-cancelled", occurrence, reason: "dismissed" };
	return {
		id,
		role: "toolResult",
		toolCallId: occurrence.toolCallId,
		toolName: occurrence.toolName,
		content: [{ type: "text", text: JSON.stringify(details) }],
		details,
		isError: false,
		timestamp: 2,
	} as unknown as LhMessage;
}

function interruptedCallIds(messages: readonly LhMessage[]): string[] {
	return toLlmMessages(messages)
		.filter((message) => {
			if (message.role !== "toolResult" || !Array.isArray(message.content)) return false;
			return message.content.length === 1 && message.content[0]?.type === "text" && message.content[0].text === INTERRUPTED_TEXT;
		})
		.map((message) => (message as { toolCallId: string }).toolCallId);
}

describe("context history reverse index", () => {
	it("keeps duplicate call ids positional across non-adjacent results", () => {
		const first = assistant("a1", [{ id: "dup" }]);
		const middle = toolResult("r1", "dup");
		const second = assistant("a2", [{ id: "dup" }]);
		const history = [first, middle, second];
		assert.deepEqual(interruptedCallIds(history), ["dup"], "the earlier result answers a1, never a2");

		const later = toolResult("r2", "dup");
		assert.deepEqual(interruptedCallIds([...history, later]), [], "a later result answers a2 while preserving r1");

		const split = assistant("a3", [{ id: "c1" }, { id: "c2" }]);
		assert.deepEqual(
			interruptedCallIds([split, toolResult("r-c1", "c1"), { id: "u", role: "user", content: "between", timestamp: 2 } as LhMessage, toolResult("r-c2", "c2")]),
			[],
			"non-adjacent results answer every call once",
		);
		assert.deepEqual(
			interruptedCallIds([split, toolResult("r-c1", "c1")]),
			["c2"],
			"missing sibling still gets exactly one interrupted synthesis",
		);
		assert.deepEqual(
			interruptedCallIds([assistant("same-batch", [{ id: "dup" }, { id: "dup" }]), toolResult("r-dup", "dup")]),
			[],
			"ordinary duplicate ids within one assistant follow id-based suffix semantics",
		);
	});

	it("matches plugin answers and cancellations to exact occurrences, not reused call ids", () => {
		const oldPose = pluginPose("old", [{ callId: "call_0", questionId: "q-old" }]);
		const newPose = pluginPose("new", [{ callId: "call_0", questionId: "q-new" }]);
		const oldAnswer = pluginAnswer("old-answer", oldPose);
		const newAnswer = pluginAnswer("new-answer", newPose);

		assert.deepEqual(interruptedCallIds([oldPose, oldAnswer, newPose]), ["call_0"]);
		assert.deepEqual(interruptedCallIds([oldPose, newPose, oldAnswer]), ["call_0"]);
		assert.deepEqual(interruptedCallIds([oldPose, newPose, newAnswer]), ["call_0"]);
		assert.deepEqual(interruptedCallIds([oldPose, oldAnswer, newPose, newAnswer]), []);
		assert.equal(pendingPluginQuestionOf([oldPose, newPose, oldAnswer])?.questionId, "q-new");

		const twoCalls = pluginPose("two", [
			{ callId: "shared", questionId: "q0" },
			{ callId: "shared", questionId: "q1" },
		]);
		const secondAnswer = pluginAnswer("two-answer", twoCalls, 1);
		assert.deepEqual(interruptedCallIds([twoCalls, secondAnswer]), ["shared"], "content index disambiguates identical ids in one message");

		const attempt = pluginPose("attempt", [{ callId: "attempt-call" }]);
		(attempt as unknown as { lhQuestions: Record<string, unknown> }).lhQuestions["0"] = {
			protocolVersion: 1,
			pluginId: "fixture",
			typeId: "code",
			label: "Code",
			variant: "probe",
		};
		assert.deepEqual(
			interruptedCallIds([attempt, toolResult("attempt-failed", "attempt-call", { toolName: "plugin_code", isError: true })]),
			[],
			"attempt annotations keep the ordinary id-based answered rule",
		);

		const unreadable = pluginPose("unreadable", [{ callId: "cancel-call" }]);
		const unreadableOccurrence = snapshotOf(unreadable).occurrence;
		(unreadable as unknown as { lhQuestions: unknown }).lhQuestions = null;
		const cancelled = pluginCancellation("cancel-result", unreadableOccurrence);
		assert.deepEqual(interruptedCallIds([unreadable, cancelled]), [], "exact cancellation occurrence settles an unreadable pose");
	});

	it("preserves failed, aborted, and retried call recovery without synthesizing failed generations", () => {
		const failed = assistant("failed", [{ id: "retry" }], "error");
		const aborted = assistant("aborted", [{ id: "aborted-call" }], "aborted");
		const failedResult = toolResult("failed-result", "retry", { isError: true });
		const retried = assistant("retried", [{ id: "retry" }]);
		const history = [failed, failedResult, aborted, retried];

		assert.deepEqual(interruptedCallIds([failed]), [], "failed generations never synthesize results");
		assert.deepEqual(interruptedCallIds([aborted]), [], "aborted generations never synthesize results");
		assert.deepEqual(
			interruptedCallIds(history),
			["retry"],
			"the earlier failed attempt's result cannot answer the later successful call",
		);
		assert.deepEqual(
			interruptedCallIds([...history, toolResult("retry-ok", "retry")]),
			[],
			"the recovered result answers the later successful call",
		);
		assert.deepEqual(
			interruptedCallIds([...history, toolResult("retry-error", "retry", { isError: true })]),
			[],
			"errors after the successful call still count as the call's result",
		);
	});

	it("compaction cuts and corrupt cuts keep the same suffix positions", () => {
		const stale = toolResult("r-stale", "dup");
		const dropped = assistant("dropped", [{ id: "dup" }]);
		const kept = assistant("kept", [{ id: "dup" }]);
		const marker = newCompactionMarker("CUT SUMMARY", {
			firstKeptMessageId: "kept",
			tokensBefore: 10,
			at: "2026-01-01T00:00:00Z",
		});
		const cut = [stale, dropped, kept, marker] as LhMessage[];
		const projected = JSON.stringify(toLlmMessages(cut));
		assert.deepEqual(interruptedCallIds(cut), ["dup"], "a dropped pre-cut result cannot answer a kept call with a reused id");
		assert.ok(projected.includes("CUT SUMMARY"));
		assert.ok(!projected.includes("r-stale"));

		const keptResult = toolResult("r-kept", "kept-call");
		const keptCall = assistant("kept-call-owner", [{ id: "kept-call" }]);
		const markerWithResult = newCompactionMarker("KEPT SUMMARY", {
			firstKeptMessageId: "kept-call-owner",
			tokensBefore: 10,
			at: "2026-01-01T00:00:00Z",
		});
		const keptHistory = [toolResult("r-before-cut", "kept-call"), keptCall, keptResult, markerWithResult] as LhMessage[];
		assert.deepEqual(interruptedCallIds(keptHistory), [], "a result after the cut answers its kept call");
		assert.ok(JSON.stringify(toLlmMessages(keptHistory)).includes("r-kept"));
		assert.ok(!JSON.stringify(toLlmMessages(keptHistory)).includes("r-before-cut"));

		const first = assistant("a1", [{ id: "dup" }]);
		const middle = toolResult("r1", "dup");
		const second = assistant("a2", [{ id: "dup" }]);
		const corrupt = newCompactionMarker("BROKEN CUT", {
			firstKeptMessageId: "missing",
			tokensBefore: 1,
			at: "2026-01-01T00:00:00Z",
		});
		const corruptHistory = [first, middle, second, corrupt] as LhMessage[];
		const before = JSON.stringify(corruptHistory);
		const wire = toLlmMessages(corruptHistory);
		assert.deepEqual(
			wire
				.filter((message) => message.role === "toolResult" && JSON.stringify(message.content).includes(INTERRUPTED_TEXT))
				.map((message) => (message as { toolCallId: string }).toolCallId),
			["dup"],
		);
		assert.ok(JSON.stringify(wire).includes("BROKEN CUT"));
		assert.equal(JSON.stringify(corruptHistory), before, "projection never rewrites history");
	});

	it("leaves ordinary conversations verbatim", () => {
		const history = [
			{ id: "u1", role: "user", content: "hello", timestamp: 1 },
			{ id: "a1", role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop", timestamp: 2 },
		] as unknown as LhMessage[];
		const wire = toLlmMessages(history);
		assert.deepEqual(
			wire.map((message) => ({ role: message.role, content: message.content })),
			[
				{ role: "user", content: "hello" },
				{ role: "assistant", content: [{ type: "text", text: "hi" }] },
			],
		);
		assert.deepEqual(history.map((message) => message.id), ["u1", "a1"]);
	});
});
