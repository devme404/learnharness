/**
 * Synthetic-only coverage for the pure request footprint module: disjoint
 * additive buckets, effective Pi projection, side/scope/evidence separation,
 * image/details exclusion, character-type counts, and usage-only calibration.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, SystemMessage, Tool, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
	calibrateRequestFootprint,
	countCharacterTypes,
	FOOTPRINT_TEXT_CATEGORIES,
	measureRequestFootprint,
	summarizeFootprintCalibration,
	type FootprintUsage,
} from "../src/core/request-footprint.ts";
import { COMPACTED_HISTORY_HEADER } from "../src/core/contracts/chat.ts";
import { INTERRUPTED_TEXT, type LhMessage } from "../src/core/native-messages.ts";

let stamp = 1;

function system(content: string, toolsAdded?: Tool[]): SystemMessage {
	return {
		role: "system",
		content,
		...(toolsAdded?.length ? { toolsAdded } : {}),
		timestamp: stamp++,
	};
}

function user(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: stamp++ };
}

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openai",
		model: "fixture",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: stamp++,
		...extra,
	};
}

function toolResult(content: ToolResultMessage["content"], details?: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "quiz",
		content,
		...(details === undefined ? {} : { details }),
		isError: false,
		timestamp: stamp++,
	} as unknown as ToolResultMessage;
}

function sideMarker(content: string): LhMessage {
	return {
		id: `side_${stamp++}`,
		role: "custom",
		customType: "side-question",
		content,
		display: false,
		details: { secret: "DETAILS_NOT_MODEL_VISIBLE" },
		timestamp: stamp++,
	};
}

const asMessages = (messages: unknown[]): AgentMessage[] => messages as unknown as AgentMessage[];

describe("measureRequestFootprint — disjoint effective request accounting", () => {
	it("partitions system/tools/history/currentInput/toolResults/side/scope/evidence and images without leaking content", () => {
		const basePrompt = "BASE prompt 中文 abc\n```ts\nconst x = 1;\n```";
		const scope = "[Session Scope — fixed for this conversation]\nGoal: 导数 $f'(x)$";
		const evidence = "[Recent Evidence]\n- independent: correct \\(x^2\\)";
		const systemContent = [basePrompt, scope, evidence].join("\n\n---\n\n");
		const declaredTools: Tool[] = [
			{
				name: "quiz",
				description: "Ask a question 中文 $x^2$",
				parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
			},
			{
				name: "plugin_lookup",
				description: "Plugin-provided lookup tool",
				parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
			},
		];
		const oldUser = user("OLD_HISTORY_INPUT 123");
		const historyAssistant = assistant([
			{ type: "text", text: "ASSISTANT_VISIBLE" },
			{ type: "thinking", thinking: "THINKING_TEXT" },
			{ type: "toolCall", id: "call_1", name: "quiz", arguments: { question: "Q? 中文" } },
		], { stopReason: "toolUse" });
		const result = toolResult(
			[
				{ type: "text", text: "RESULT_TEXT" },
				{ type: "image", data: "BASE64_IMAGE_SECRET_SHOULD_NOT_LEAK", mimeType: "image/png" },
			],
			{ secret: "DETAILS_SECRET_SHOULD_NOT_LEAK" },
		);
		const current = user([
			{ type: "text", text: "CURRENT_INPUT 当前" },
			{ type: "image", data: "SECOND_IMAGE_SECRET_SHOULD_NOT_LEAK", mimeType: "image/jpeg" },
		]);
		const side = sideMarker("SIDE_EXCHANGE_SECRET");
		const messages = [
			system(systemContent, declaredTools),
			oldUser,
			historyAssistant,
			result,
			current,
			side,
		] as unknown[];
		const before = structuredClone(messages);
		const footprint = measureRequestFootprint(
			{ messages: asMessages(messages), tools: declaredTools },
			{ role: "teacher" },
		);

		assert.deepEqual(messages, before, "input messages are never mutated");
		assert.equal(footprint.role, "teacher");
		assert.equal(footprint.scope.chars, scope.length);
		assert.equal(footprint.evidence.chars, evidence.length);
		assert.equal(footprint.system.chars + footprint.scope.chars + footprint.evidence.chars, systemContent.length);
		assert.equal(footprint.tools.chars, JSON.stringify(declaredTools).length);
		assert.equal(footprint.currentInput.chars, "CURRENT_INPUT 当前".length);
		assert.equal(footprint.toolResults.chars, "RESULT_TEXT".length);
		assert.equal(footprint.side.chars, "SIDE_EXCHANGE_SECRET".length);
		assert.equal(
			footprint.history.chars,
			"OLD_HISTORY_INPUT 123".length + "ASSISTANT_VISIBLE".length + "THINKING_TEXT".length +
				"quiz".length + JSON.stringify({ question: "Q? 中文" }).length,
		);
		assert.ok(footprint.system.chars > 0 && footprint.tools.chars > 0 && footprint.history.chars > 0);
		assert.ok(footprint.side.chars > 0 && footprint.scope.chars > 0 && footprint.evidence.chars > 0);

		// Images are their own modality and never serialized.
		assert.equal(footprint.images.count, 2);
		assert.equal(footprint.images.estimatedChars, 2 * 4_800);
		assert.equal(footprint.images.estimatedTokens, 2 * 1_200);
		let textChars = 0;
		let textTokens = 0;
		for (const category of FOOTPRINT_TEXT_CATEGORIES) {
			const bucket = footprint[category];
			textChars += bucket.chars;
			textTokens += bucket.estimatedTokens;
			assert.equal(bucket.characters.total, bucket.chars, `${category} characters are additive`);
			assert.equal(bucket.estimatedTokens, Math.ceil(bucket.chars / 4));
		}
		assert.equal(footprint.total.chars, textChars);
		assert.equal(footprint.total.estimatedImageChars, 9_600);
		assert.equal(footprint.total.estimatedChars, textChars + 9_600);
		assert.equal(footprint.total.estimatedTokens, textTokens + 2_400);
		assert.equal(footprint.characters.total, footprint.total.chars);
		const characterSum = footprint.characters.chinese + footprint.characters.english +
			footprint.characters.formula + footprint.characters.code + footprint.characters.whitespace + footprint.characters.other;
		assert.equal(characterSum, footprint.characters.total);
		for (const kind of ["chinese", "english", "formula", "code", "whitespace", "other"] as const) {
			assert.ok(footprint.characters[kind] > 0, `${kind} is observed`);
		}

		assert.deepEqual(footprint.markers, [
			"image-token-fixed-allowance",
			"provider-tool-wrapper-not-included",
			"tool-details-excluded",
		]);
		const serialized = JSON.stringify(footprint);
		for (const secret of [
			"BASE prompt", "OLD_HISTORY_INPUT", "ASSISTANT_VISIBLE", "THINKING_TEXT",
			"RESULT_TEXT", "CURRENT_INPUT", "SIDE_EXCHANGE_SECRET", "BASE64_IMAGE_SECRET",
			"SECOND_IMAGE_SECRET", "DETAILS_SECRET", "DETAILS_NOT_MODEL_VISIBLE",
		]) {
			assert.doesNotMatch(serialized, new RegExp(secret));
		}
	});

	it("uses the effective compacted projection, drops UI-only/failed messages and synthesizes interrupted results once", () => {
		const summary = "SUMMARY_SECRET";
		const marker = {
			id: "compact_1",
			role: "custom",
			customType: "compaction",
			content: `${COMPACTED_HISTORY_HEADER}\n\n${summary}`,
			display: true,
			details: { firstKeptMessageId: "kept_user", tokensBefore: 100, at: "fixture" },
			timestamp: stamp++,
		} as LhMessage;
		const dropped = user("DROPPED_".repeat(5_000));
		const keptUser = { ...user("KEPT_USER"), id: "kept_user" } as LhMessage;
		const failed = {
			...assistant([{ type: "text", text: "FAILED_ASSISTANT_TEXT" }], { stopReason: "error" }),
			id: "failed_1",
		} as LhMessage;
		const planBlock = {
			id: "plan_1",
			role: "custom",
			customType: "plan-block",
			content: "PLAN_UI_ONLY_SECRET",
			display: false,
			details: {},
			timestamp: stamp++,
		} as LhMessage;
		const pendingCall = {
			...assistant([
				{ type: "toolCall", id: "call_pending", name: "read", arguments: { path: "x" } },
			], { stopReason: "toolUse" }),
			id: "assistant_pending",
		} as LhMessage;
		const messages = [system("SYS"), dropped, marker, keptUser, failed, planBlock, pendingCall];
		const footprint = measureRequestFootprint({ messages: asMessages(messages) });

		assert.equal(footprint.currentInput.chars, "KEPT_USER".length);
		assert.equal(footprint.history.chars,
			marker.content.length + "read".length + JSON.stringify({ path: "x" }).length,
			"dropped prefix, failed assistant and UI-only marker are not counted");
		assert.equal(footprint.toolResults.chars, INTERRUPTED_TEXT.length);
		assert.ok(footprint.markers.includes("ui-only-markers-excluded"));
		assert.deepEqual(footprint.unclassified, { unknownRoles: 0, unknownContentBlocks: 0, unknownSystemBlocks: 0 });

		// A larger dropped prefix before the active compaction cut changes nothing.
		const footprintWithBiggerDropped = measureRequestFootprint({
			messages: asMessages([system("SYS"), user("DROPPED_MORE_".repeat(20_000)), ...messages.slice(1)]),
		});
		assert.deepEqual(footprintWithBiggerDropped, footprint);
	});

	it("separates a trailing side marker from the real current input and preserves side identity", () => {
		const messages = [
			system("SYS"),
			user("REAL_CURRENT"),
			sideMarker("side update after input"),
		];
		const footprint = measureRequestFootprint({ messages: asMessages(messages) });
		assert.equal(footprint.currentInput.chars, "REAL_CURRENT".length);
		assert.equal(footprint.side.chars, "side update after input".length);
	});
});

describe("measureRequestFootprint — tools, shorthand, builder checks and unknown markers", () => {
	it("falls back to context.tools only when the transcript declares none, without double counting", () => {
		const pluginTool: Tool = {
			name: "plugin_tool",
			description: "Plugin schema 中文",
			parameters: { type: "object", properties: { k: { type: "number" } }, required: ["k"] },
		};
		const declared = [
			system("SYS", [pluginTool]),
			user("hi"),
		];
		const footprintDeclared = measureRequestFootprint({
			messages: asMessages(declared),
			tools: [pluginTool],
		});
		assert.equal(footprintDeclared.tools.chars, JSON.stringify([pluginTool]).length);
		assert.equal(footprintDeclared.markers.includes("tool-schema-from-context-fallback"), false);

		const undeclared = [system("SYS"), user("hi")];
		const footprintFallback = measureRequestFootprint({
			messages: asMessages(undeclared),
			tools: [pluginTool],
		});
		assert.equal(footprintFallback.tools.chars, JSON.stringify([pluginTool]).length);
		assert.ok(footprintFallback.markers.includes("tool-schema-from-context-fallback"));
	});

	it("accepts the Pi Context shorthand with systemPrompt + tools", () => {
		const tool: Tool = { name: "t", description: "d", parameters: { type: "object", properties: {} } };
		const footprint = measureRequestFootprint({
			systemPrompt: "SHORTHAND_SYSTEM",
			messages: asMessages([user("current")]),
			tools: [tool],
		});
		assert.equal(footprint.system.chars, "SHORTHAND_SYSTEM".length);
		assert.equal(footprint.tools.chars, JSON.stringify([tool]).length);
		assert.equal(footprint.currentInput.chars, "current".length);
	});

	it("checks optional builder segment lengths and reports explicit mismatch markers", () => {
		const scope = "[Session Scope — fixed for this conversation]\nGoal: x";
		const systemText = `BASE\n\n---\n\n${scope}`;
		const footprint = measureRequestFootprint(
			{ messages: asMessages([system(systemText), user("u")]) },
			{ role: "practice", segmentLengths: { scope: scope.length, system: 999 } },
		);
		assert.equal(footprint.builder.role, "practice");
		assert.deepEqual(footprint.builder.mismatches, ["system"]);
		assert.ok(footprint.markers.includes("builder-length-mismatch:system"));
		assert.equal(footprint.markers.includes("builder-length-mismatch:scope"), false);

		const invalid = measureRequestFootprint(
			{ messages: asMessages([system("SYS")]) },
			{ segmentLengths: { scope: -1 } },
		);
		assert.ok(invalid.markers.includes("builder-length-invalid:scope"));
	});
});

describe("countCharacterTypes — exclusive character classes", () => {
	it("classifies Chinese, English, formulas, code and whitespace with an exact total", () => {
		const text = "中文 ab $x^2$ \\(y\\) `code` ```js\nconst n = 1;\n```\n";
		const counts = countCharacterTypes(text);
		assert.equal(counts.total, text.length);
		const sum = counts.chinese + counts.english + counts.formula + counts.code + counts.whitespace + counts.other;
		assert.equal(sum, counts.total);
		assert.ok(counts.chinese >= 2);
		assert.ok(counts.english >= 2);
		assert.ok(counts.formula > 0);
		assert.ok(counts.code > 0);
		assert.ok(counts.whitespace > 0);
	});

	it("does not misclassify currency dollars as inline math", () => {
		const counts = countCharacterTypes("price $5 and $10 today");
		assert.equal(counts.formula, 0);
		assert.equal(counts.total, "price $5 and $10 today".length);
	});
});

describe("usage-only calibration and grouping", () => {
	function tinyFootprint(text = "abcd"): ReturnType<typeof measureRequestFootprint> {
		return measureRequestFootprint(
			{ messages: asMessages([system(text)]) },
			{ role: "teacher" },
		);
	}

	it("compares total estimate with real prompt usage (input+cacheRead+cacheWrite), never output/totalTokens", () => {
		const footprint = tinyFootprint("abcd"); // 4 chars -> 1 estimated token
		const usage: FootprintUsage = {
			input: 10,
			cacheRead: 2,
			cacheWrite: 1,
			output: 100,
			totalTokens: 2,
		};
		const calibration = calibrateRequestFootprint(footprint, usage);
		assert.equal(calibration.estimatedPromptTokens, 1);
		assert.equal(calibration.actualPromptTokens, 13);
		assert.equal(calibration.signedErrorTokens, -12);
		assert.equal(calibration.absoluteErrorTokens, 12);
		assert.equal(calibration.signedRelativeError, -12 / 13);
		assert.equal(calibration.absoluteRelativeError, 12 / 13);
		assert.equal(calibration.perCategoryMeasured, false);
		assert.deepEqual(calibration.missing, []);

		const normalized = calibrateRequestFootprint(footprint, {
			inputTokens: 1,
			cacheReadTokens: 2,
			cacheWriteTokens: 3,
			outputTokens: 500,
		});
		assert.equal(normalized.actualPromptTokens, 6);

		const missingCache = calibrateRequestFootprint(footprint, { input: 10, cacheRead: 0 });
		assert.equal(missingCache.actualPromptTokens, null);
		assert.equal(missingCache.signedErrorTokens, null);
		assert.equal(missingCache.perCategoryMeasured, false);
		assert.deepEqual(missingCache.missing, ["cacheWrite"]);
		assert.deepEqual(calibrateRequestFootprint(footprint, null).missing, ["usage"]);
		assert.equal(calibrateRequestFootprint(footprint, { input: -1, cacheRead: 0, cacheWrite: 0 }).actualPromptTokens, null);
		for (const key of ["system", "tools", "history", "currentInput", "toolResults", "side", "scope", "evidence"] as const) {
			assert.equal(key in calibration, false, "no fabricated per-category actuals");
		}
	});

	it("groups errors by role/group with nearest-rank P50/P90 and missing reasons", () => {
		const small = tinyFootprint("abcd"); // estimate 1 token
		const summary = summarizeFootprintCalibration([
			{ footprint: { ...small, role: "teacher" }, usage: { input: 2, cacheRead: 0, cacheWrite: 0 } },
			{ footprint: { ...small, role: "teacher" }, usage: { input: 10, cacheRead: 0, cacheWrite: 0 } },
			{ footprint: { ...small, role: "prober" }, usage: null },
		]);
		assert.equal(summary.samples, 3);
		assert.equal(summary.measured, 2);
		assert.equal(summary.missing, 1);
		assert.equal(summary.perCategoryMeasured, false);
		const teacher = summary.groups.teacher!;
		assert.equal(teacher.samples, 2);
		assert.equal(teacher.measured, 2);
		assert.equal(teacher.estimatedPromptTokens, 2);
		assert.equal(teacher.actualPromptTokens, 12);
		assert.equal(teacher.signedRelativeError, (2 - 12) / 12);
		assert.equal(teacher.absoluteRelativeError, 10 / 12);
		assert.equal(teacher.p50AbsoluteRelativeError, 0.5);
		assert.equal(teacher.p90AbsoluteRelativeError, 0.9);
		assert.equal(teacher.perCategoryMeasured, false);
		assert.deepEqual(teacher.missingReasons, {});

		const prober = summary.groups.prober!;
		assert.equal(prober.measured, 0);
		assert.equal(prober.missing, 1);
		assert.equal(prober.p50AbsoluteRelativeError, null);
		assert.deepEqual(prober.missingReasons, { usage: 1 });

		const custom = summarizeFootprintCalibration([
			{ footprint: small, usage: { input: 1, cacheRead: 0, cacheWrite: 0 }, group: "modal:image" },
		]);
		assert.ok(custom.groups["modal:image"]);
		const serialized = JSON.stringify(summary);
		assert.doesNotMatch(serialized, /abcd|DROPPED|SECRET/);
	});
});
