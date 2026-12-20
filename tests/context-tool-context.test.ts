/**
 * Phase 6 (docs/context-optimization-plan.md §11): stable tool schema groups
 * and pure request-view tool-output recycling. Default-off switches preserve
 * the original tool registry and request path byte-for-byte. Schema semantics,
 * constraints, examples, proof/version details, and 50KB read outputs are
 * never rewritten or silently truncated.
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "../src/agent/models.ts";

const {
	TOOL_OUTPUT_ENV,
	TOOL_SCHEMA_ENV,
	assessToolOutputPressure,
	buildToolSchemaManifest,
	groupToolsStable,
	recycleToolOutputs,
	toolSchemaGroupingEnabled,
	toolOutputRecyclingEnabled,
} = await import("../src/agent/tool-context.ts");
const { createPracticeAgent, createTeacherAgent } = await import("../src/agent/teacher-agent.ts");

const restoreEnv = new Map<string, string | undefined>();
after(() => {
	for (const [key, value] of restoreEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function setEnv(key: string, value: string | undefined): void {
	if (!restoreEnv.has(key)) restoreEnv.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function engine(contextWindow?: number): PiEngine {
	const faux = createFauxCore({});
	const base = faux.getModel();
	const model = contextWindow === undefined
		? base
		: { ...base, contextWindow, maxTokens: 128 };
	return { model, streamFn: faux.streamSimple };
}

const chatStore = { getChat: () => null } as never;
const jobStore = { findJobByToolCallId: () => undefined, createJob: () => ({ id: "job-fixture" }) } as never;
const spawn = (() => {}) as never;

function teacherCtx() {
	return { chatId: "chat-tool-context", chatStore, jobStore, spawn } as never;
}

function toolResult(options: {
	id: string;
	toolCallId: string;
	toolName: string;
	text: string;
	details?: unknown;
	isError?: boolean;
	content?: unknown;
}): AgentMessage {
	return {
		id: options.id,
		role: "toolResult",
		toolCallId: options.toolCallId,
		toolName: options.toolName,
		content: options.content ?? [{ type: "text", text: options.text }],
		details: options.details ?? {},
		isError: options.isError ?? false,
		timestamp: 1,
	} as unknown as AgentMessage;
}

function toolSnapshot(tools: readonly AgentTool<any>[]) {
	return new Map(tools.map((tool) => [
		tool.name,
		{
			description: tool.description,
			parameters: JSON.stringify(tool.parameters),
			label: tool.label,
		},
	]));
}

const TIGHT = { kind: "tight" as const, reason: "model_window" as const, estimatedTokens: 9000, limitTokens: 4000 };
const BIG_PAYLOAD = `${"source line with a stable value = 42; version v1\n"}`.repeat(200);

describe("Phase 6 schema grouping — stable, default off, contract-preserving", () => {
	it("switches default off and read env only on exact '1'", () => {
		setEnv(TOOL_SCHEMA_ENV, undefined);
		setEnv(TOOL_OUTPUT_ENV, undefined);
		assert.equal(toolSchemaGroupingEnabled(), false);
		assert.equal(toolOutputRecyclingEnabled(), false);
		setEnv(TOOL_SCHEMA_ENV, "true");
		setEnv(TOOL_OUTPUT_ENV, "0");
		assert.equal(toolSchemaGroupingEnabled(), false);
		assert.equal(toolOutputRecyclingEnabled(), false);
		setEnv(TOOL_SCHEMA_ENV, "1");
		setEnv(TOOL_OUTPUT_ENV, "1");
		assert.equal(toolSchemaGroupingEnabled(), true);
		assert.equal(toolOutputRecyclingEnabled(), true);
	});

	it("grouping reorders only by stable group and keeps identical tool references", () => {
		const tools = [
			{ name: "other_plugin", description: "p", parameters: {}, label: "o" },
			{ name: "plan_init", description: "plan", parameters: {}, label: "p" },
			{ name: "quiz", description: "q", parameters: {}, label: "q" },
			{ name: "read", description: "r", parameters: {}, label: "r" },
			{ name: "second_plugin", description: "p2", parameters: {}, label: "p2" },
		] as unknown as AgentTool<any>[];
		const grouped = groupToolsStable(tools);
		assert.deepEqual(grouped.map((tool) => tool.name), [
			"quiz", "plan_init", "read", "other_plugin", "second_plugin",
		]);
		assert.equal(grouped[0], tools[2]);
		assert.equal(grouped[4], tools[4]);
		assert.equal(grouped.length, tools.length);
	});

	it("teacher registry keeps every tool schema/description/constraint/example when grouping is on", () => {
		setEnv(TOOL_SCHEMA_ENV, undefined);
		const baseline = createTeacherAgent(teacherCtx(), { engine: engine() });
		const before = toolSnapshot(baseline.state.tools);

		setEnv(TOOL_SCHEMA_ENV, "1");
		let manifest: unknown;
		const grouped = createTeacherAgent(teacherCtx(), {
			engine: engine(),
			onToolContextManifest: (value) => { manifest = value; },
		});
		const afterSnapshot = toolSnapshot(grouped.state.tools);
		assert.deepEqual(afterSnapshot, before, "descriptions, schemas and labels are byte-identical");
		assert.deepEqual(
			grouped.state.tools.map((tool) => tool.name),
			groupToolsStable(baseline.state.tools).map((tool) => tool.name),
			"only order can change, following the stable group order",
		);
		const schemaManifest = buildToolSchemaManifest(grouped.state.tools);
		assert.equal(schemaManifest.toolCount, grouped.state.tools.length);
		assert.equal(schemaManifest.totalSchemaChars, before.size > 0
			? buildToolSchemaManifest(baseline.state.tools).totalSchemaChars
			: 0);
		const quizGroup = schemaManifest.groups.find((group) => group.name === "questions");
		assert.ok(quizGroup && quizGroup.toolNames.includes("quiz"));
		assert.ok(quizGroup.exampleCount >= 1, "the quiz example is counted, not removed");
		assert.ok(schemaManifest.groups.some((group) => group.name === "files" && group.toolNames.includes("read")));
		assert.ok(manifest, "schema manifest is reported to the sink");
	});

	it("quiz, conclude and read individually retain constraints and examples", () => {
		setEnv(TOOL_SCHEMA_ENV, undefined);
		const teacher = createTeacherAgent(teacherCtx(), { engine: engine() });
		const practice = createPracticeAgent({
			chatId: "chat-practice-tool-context",
			chatStore: { getChat: () => null } as never,
		} as never, { engine: engine() });
		const all = [...teacher.state.tools, ...practice.state.tools];
		const byName = new Map(all.map((tool) => [tool.name, tool]));

		for (const name of ["quiz", "conclude", "read"] as const) {
			const tool = byName.get(name);
			assert.ok(tool, `${name} must be present`);
			const before = {
				description: tool.description,
				parameters: JSON.stringify(tool.parameters),
			};
			const grouped = groupToolsStable([tool]);
			assert.equal(grouped[0], tool);
			assert.equal(grouped[0]!.description, before.description);
			assert.equal(JSON.stringify(grouped[0]!.parameters), before.parameters);
			const manifest = buildToolSchemaManifest(grouped);
			assert.equal(manifest.toolCount, 1);
			const group = manifest.groups.find((entry) => entry.name === toolSchemaGroupOfName(name));
			assert.ok(group && group.constraintCount > 0, `${name} constraints stay inventoried`);
		}
		const quiz = byName.get("quiz")!;
		assert.match(quiz.description, /Example arguments/);
		assert.match(quiz.description, /copy the escaping exactly/);
		assert.match(quiz.description, /correctAnswer/);
		const read = byName.get("read")!;
		assert.match(read.description, /50\.0KB|50KB/);
		const conclude = byName.get("conclude")!;
		assert.match(conclude.description, /END YOUR TURN/);
		const params = JSON.stringify(conclude.parameters);
		assert.match(params, /"outcome"/);
		assert.match(params, /"verdict"/);
		assert.match(params, /"required"/);
	});

	it("practice tool registry is also preserved under grouping", () => {
		setEnv(TOOL_SCHEMA_ENV, undefined);
		const baseline = createPracticeAgent({
			chatId: "chat-practice-group",
			chatStore: { getChat: () => null } as never,
		} as never, { engine: engine() });
		setEnv(TOOL_SCHEMA_ENV, "1");
		const grouped = createPracticeAgent({
			chatId: "chat-practice-group",
			chatStore: { getChat: () => null } as never,
		} as never, { engine: engine() });
		assert.deepEqual(toolSnapshot(grouped.state.tools), toolSnapshot(baseline.state.tools));
	});
});

function toolSchemaGroupOfName(name: string): string {
	const groups: Record<string, string> = { quiz: "questions", conclude: "practice", read: "files" };
	return groups[name]!;
}

describe("Phase 6 pressure assessment", () => {
	it("unknown window or bad estimate never authorizes recycling", () => {
		assert.equal(assessToolOutputPressure(undefined, 10_000).kind, "unknown");
		assert.equal(assessToolOutputPressure({ contextWindow: 0, maxTokens: 100 }, 10_000).kind, "unknown");
		assert.equal(assessToolOutputPressure({ contextWindow: 4000, maxTokens: 100 }, Number.NaN).kind, "unknown");
		assert.equal(assessToolOutputPressure({ contextWindow: 4000, maxTokens: 100 }, 3900).kind, "not_tight");
		assert.equal(assessToolOutputPressure({ contextWindow: 4000, maxTokens: 100 }, 3901).kind, "tight");
	});
});

describe("Phase 6 pure output recycling", () => {
	it("unknown or non-tight pressure returns original messages verbatim", () => {
		const messages = [
			toolResult({ id: "m1", toolCallId: "call_1", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "m2", toolCallId: "call_2", toolName: "read", text: BIG_PAYLOAD }),
		];
		for (const pressure of [
			{ kind: "unknown" as const, reason: "window_unknown" as const },
			{ kind: "not_tight" as const, reason: "model_window" as const },
		]) {
			const result = recycleToolOutputs(messages, { pressure });
			assert.equal(result.messages, messages);
			assert.equal(result.manifest.recycledCount, 0);
			if (pressure.kind === "unknown") assert.equal(result.manifest.status, "fallback");
			else assert.equal(result.manifest.status, "unchanged");
		}
	});

	it("recycles only exact duplicate visible raw payloads under tight pressure, reversibly", () => {
		const firstDetails = { source: "notes.md", version: "v1", proof: "keep me" };
		const secondDetails = { source: "notes.md", version: "v1", nested: { proof: "also keep" } };
		const messages = [
			toolResult({ id: "msg_1", toolCallId: "call_read_1", toolName: "read", text: BIG_PAYLOAD, details: firstDetails }),
			{ id: "user_1", role: "user", content: "continue", timestamp: 2 } as unknown as AgentMessage,
			toolResult({ id: "msg_2", toolCallId: "call_read_2", toolName: "read", text: BIG_PAYLOAD, details: secondDetails }),
		];
		const originalSecond = messages[2] as unknown as { content: Array<{ text: string }> };
		const originalSecondText = originalSecond.content[0]!.text;
		const result = recycleToolOutputs(messages, { pressure: TIGHT });

		assert.equal(result.manifest.status, "recycled");
		assert.equal(result.manifest.recycledCount, 1);
		assert.equal(result.messages.length, messages.length);
		assert.equal(result.messages[0], messages[0], "earlier original is untouched and still visible");
		assert.equal(result.messages[2] !== messages[2], true);
		assert.equal(originalSecond.content[0]!.text, originalSecondText, "input is never mutated");
		const replaced = result.messages[2] as unknown as {
			content: Array<{ text: string }>;
			details: unknown;
			toolCallId: string;
			toolName: string;
		};
		assert.match(replaced.content[0]!.text, /Identical raw tool output omitted/);
		assert.match(replaced.content[0]!.text, /call_read_1/);
		assert.match(replaced.content[0]!.text, /msg_1/);
		assert.match(replaced.content[0]!.text, /persisted transcript\/archive/);
		assert.deepEqual(replaced.details, secondDetails, "proof/source/version details stay attached");
		assert.equal(replaced.toolCallId, "call_read_2");
		assert.equal(replaced.toolName, "read");

		const entry = result.manifest.entries[0]!;
		assert.equal(entry.reason, "exact_duplicate_visible_raw_payload");
		assert.equal(entry.recoveryHandle.sourceIndex, 0);
		assert.equal(entry.recoveryHandle.messageId, "msg_1");
		assert.equal(entry.recoveryHandle.toolCallId, "call_read_1");
		assert.equal(entry.verification.status, "verified");
		assert.equal(entry.verification.originalStillPresent, true);
		assert.equal(entry.verification.identicalPayload, true);
		assert.ok(result.manifest.projectedChars < result.manifest.originalChars);
	});

	it("does not recycle duplicates hidden before an active compaction cut", () => {
		const messages = [
			toolResult({ id: "old", toolCallId: "call_old", toolName: "read", text: BIG_PAYLOAD }),
			{ id: "kept", role: "user", content: "new thread", timestamp: 1 } as unknown as AgentMessage,
			{
				id: "compact",
				role: "custom",
				customType: "compaction",
				content: "summary",
				display: true,
				details: { firstKeptMessageId: "kept", tokensBefore: 1, at: "2026-01-01T00:00:00.000Z" },
				timestamp: 2,
			} as unknown as AgentMessage,
			toolResult({ id: "visible", toolCallId: "call_visible", toolName: "read", text: BIG_PAYLOAD }),
		];
		const result = recycleToolOutputs(messages, { pressure: TIGHT });
		assert.equal(result.messages, messages);
		assert.equal(result.manifest.status, "unchanged");
		assert.equal(result.manifest.recycledCount, 0);
	});

	it("unresolved compaction visibility uncertainty falls back to originals", () => {
		const messages = [
			toolResult({ id: "a", toolCallId: "call_a", toolName: "read", text: BIG_PAYLOAD }),
			{
				id: "compact",
				role: "custom",
				customType: "compaction",
				content: "summary",
				display: true,
				details: { firstKeptMessageId: "missing-id", tokensBefore: 1, at: "2026-01-01T00:00:00.000Z" },
				timestamp: 2,
			} as unknown as AgentMessage,
			toolResult({ id: "b", toolCallId: "call_b", toolName: "read", text: BIG_PAYLOAD }),
		];
		const result = recycleToolOutputs(messages, { pressure: TIGHT });
		assert.equal(result.messages, messages);
		assert.equal(result.manifest.status, "fallback");
		assert.equal(result.manifest.reason, "visibility_uncertain");
	});

	it("keeps errors, images, non-identical text, non-raw tools, and tiny duplicates untouched", () => {
		const messages = [
			toolResult({ id: "e1", toolCallId: "err_1", toolName: "read", text: BIG_PAYLOAD, isError: true }),
			toolResult({ id: "e2", toolCallId: "err_2", toolName: "read", text: BIG_PAYLOAD, isError: true }),
			toolResult({
				id: "img1",
				toolCallId: "img_1",
				toolName: "read",
				text: "",
				content: [{ type: "image", data: "abc", mimeType: "image/png" }],
			}),
			toolResult({
				id: "img2",
				toolCallId: "img_2",
				toolName: "read",
				text: "",
				content: [{ type: "image", data: "abc", mimeType: "image/png" }],
			}),
			toolResult({ id: "c1", toolCallId: "conclude_1", toolName: "conclude", text: BIG_PAYLOAD }),
			toolResult({ id: "c2", toolCallId: "conclude_2", toolName: "conclude", text: BIG_PAYLOAD }),
			toolResult({ id: "d1", toolCallId: "diff_1", toolName: "read", text: `${BIG_PAYLOAD} ` }),
			toolResult({ id: "d2", toolCallId: "diff_2", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "s1", toolCallId: "small_1", toolName: "read", text: "tiny" }),
			toolResult({ id: "s2", toolCallId: "small_2", toolName: "read", text: "tiny" }),
		];
		const result = recycleToolOutputs(messages, { pressure: TIGHT });
		assert.equal(result.messages, messages);
		assert.equal(result.manifest.status, "unchanged");
	});

	it("never truncates a large single read payload (including beyond 50KB)", () => {
		const payload = `${"x".repeat(1000)}\n`.repeat(60); // ~60KB, exceeds read ceiling
		assert.ok(payload.length > 50 * 1024);
		const messages = [
			toolResult({ id: "large", toolCallId: "call_large", toolName: "read", text: payload, details: { version: "v1" } }),
		];
		const result = recycleToolOutputs(messages, { pressure: TIGHT });
		assert.equal(result.messages, messages);
		const content = (result.messages[0] as unknown as { content: Array<{ text: string }> }).content[0]!.text;
		assert.equal(content, payload);
		assert.equal(result.manifest.recycledCount, 0);
	});
});

describe("Phase 6 teacher-agent integration — default off, pure request view", () => {
	it("keeps the original request path when the output switch is off", () => {
		setEnv(TOOL_OUTPUT_ENV, undefined);
		const agent = createTeacherAgent(teacherCtx(), { engine: engine(1000) });
		assert.equal(agent.transformContext, undefined);
	});

	it("recycles in a pure request view with manifest sink, leaving agent state untouched", async () => {
		setEnv(TOOL_OUTPUT_ENV, "1");
		const messages = [
			toolResult({ id: "m1", toolCallId: "call_1", toolName: "read", text: BIG_PAYLOAD, details: { version: "v1" } }),
			toolResult({ id: "m2", toolCallId: "call_2", toolName: "read", text: BIG_PAYLOAD, details: { version: "v2" } }),
		];
		const manifests: unknown[] = [];
		const agent = createTeacherAgent(teacherCtx(), {
			engine: engine(4000),
			messages,
			onToolContextManifest: (manifest) => { manifests.push(manifest); },
		});
		assert.equal(typeof agent.transformContext, "function");
		const beforeStateMessage = agent.state.messages.at(-1);
		const transformed = await agent.transformContext!(messages);
		assert.notEqual(transformed[1], messages[1], "only the request view changes");
		assert.equal(agent.state.messages.at(-1), beforeStateMessage, "runtime transcript is untouched");
		const [second] = [transformed[1] as unknown as { content: Array<{ text: string }> }];
		assert.match(second.content[0]!.text, /Identical raw tool output omitted/);
		const output = manifests.at(-1) as { version: number; output: { status: string; recycledCount: number } };
		assert.equal(output.version, 1);
		assert.equal(output.output.status, "recycled");
		assert.equal(output.output.recycledCount, 1);
	});

	it("falls back to original request view when model window is unknown", async () => {
		setEnv(TOOL_OUTPUT_ENV, "1");
		const messages = [
			toolResult({ id: "m1", toolCallId: "call_1", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "m2", toolCallId: "call_2", toolName: "read", text: BIG_PAYLOAD }),
		];
		const manifests: unknown[] = [];
		const agent = createTeacherAgent(teacherCtx(), {
			engine: engine(0),
			onToolContextManifest: (manifest) => { manifests.push(manifest); },
		});
		const transformed = await agent.transformContext!(messages);
		assert.equal(transformed, messages);
		const manifest = manifests.at(-1) as { output: { status: string; reason: string } };
		assert.equal(manifest.output.status, "fallback");
		assert.equal(manifest.output.reason, "window_unknown");
	});
});
