/**
 * Real agent integration for Phase 5 rule-ledger composition and Phase 6
 * request-view tool-output recycling (docs/context-optimization-plan.md §10–11).
 * All fixtures are synthetic; default-off switches preserve original behavior.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "../src/agent/models.ts";

const {
	PROMPT_RULES_ENV,
	PROMPT_RULES_FALLBACK_ENV,
} = await import("../src/agent/prompt-rules.ts");
const { composeInstructions, createCodeDefenseAgent, createPracticeAgent, createTeacherAgent } = await import(
	"../src/agent/teacher-agent.ts"
);
const { TOOL_GUIDANCE_ENV } = await import("../src/agent/tool-guidance.ts");
const { TOOL_OUTPUT_ENV, TOOL_SCHEMA_ENV } = await import("../src/agent/tool-context.ts");
const { promptOverrides } = await import("../src/store/prompt-overrides.ts");
const { providerEventsDir } = await import("../src/agent/provider-events.ts");
const { CHAPTER_PROBE_GOAL, STUDY_BLOCK_GOAL_PREFIX } = await import("../src/core/learning-activity.ts");

const ENV_KEYS = [
	PROMPT_RULES_ENV,
	PROMPT_RULES_FALLBACK_ENV,
	TOOL_GUIDANCE_ENV,
	TOOL_OUTPUT_ENV,
	TOOL_SCHEMA_ENV,
	"LH_PROVIDER_EVENTS",
] as const;
const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];
const REAL_PROVIDER_EVENTS_DIR = providerEventsDir.current;

function setEnv(key: string, value: string | undefined): void {
	if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const key of ENV_KEYS) {
		const value = savedEnv.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	providerEventsDir.current = REAL_PROVIDER_EVENTS_DIR;
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function engine(contextWindow?: number, provider?: string): PiEngine {
	const faux = createFauxCore({ ...(provider ? { provider } : {}) });
	const base = faux.getModel();
	const model = {
		...base,
		...(provider ? { provider } : {}),
		...(contextWindow === undefined ? {} : { contextWindow, maxTokens: 128 }),
	};
	return { model, streamFn: faux.streamSimple };
}

const BIG_PAYLOAD = "stable raw source line with a verifiable value = 42\n".repeat(120);

function toolResult(options: {
	id: string;
	toolCallId: string;
	toolName: string;
	text: string;
	isError?: boolean;
}): AgentMessage {
	return {
		id: options.id,
		role: "toolResult",
		toolCallId: options.toolCallId,
		toolName: options.toolName,
		content: [{ type: "text", text: options.text }],
		details: { version: "v1" },
		isError: options.isError ?? false,
		timestamp: 1,
	} as unknown as AgentMessage;
}

function teacherCtx() {
	const chatStore = { getChat: () => null };
	const jobStore = { findJobByToolCallId: () => undefined, createJob: () => ({ id: "job-fixture" }) };
	return {
		chatId: "chat-teacher-integration",
		chatStore,
		jobStore,
		spawn: (() => {}) as never,
	} as never;
}

function practiceCtx(record: Record<string, unknown> | null, budgetMinutes?: number, labRunner = false) {
	let saved = record;
	return {
		ctx: {
			chatId: "chat-practice-integration",
			chatStore: {
				getChat: () => saved,
			},
			...(budgetMinutes === undefined ? {} : { budgetMinutes }),
			...(labRunner ? { labRunner: { runLab: async () => { throw new Error("not run"); } } } : {}),
		} as never,
		setRecord(next: Record<string, unknown> | null) { saved = next; },
	};
}

describe("Phase 5 real prompt assembly integration", () => {
	it("keeps original prompt and emits no manifest when the rule switch is off", () => {
		setEnv(PROMPT_RULES_ENV, undefined);
		setEnv(PROMPT_RULES_FALLBACK_ENV, undefined);
		setEnv(TOOL_GUIDANCE_ENV, undefined);
		const manifests: unknown[] = [];
		const agent = createTeacherAgent(undefined, {
			engine: engine(),
			onPromptRuleManifest: (manifest) => { manifests.push(manifest); },
		});
		assert.equal(agent.state.systemPrompt, composeInstructions("teacher"));
		assert.equal(manifests.length, 0);
	});

	it("applies real Practice gates from ctx/record/messages and preserves resident safety rules", () => {
		setEnv(PROMPT_RULES_ENV, "1");
		setEnv(PROMPT_RULES_FALLBACK_ENV, undefined);
		setEnv(TOOL_GUIDANCE_ENV, undefined);
		let record: {
			kind: string;
			messages: unknown[];
			learningContext: { goal?: string; budgetMinutes?: number };
		} = {
			kind: "practice",
			messages: [],
			learningContext: { goal: CHAPTER_PROBE_GOAL, budgetMinutes: 6 },
		};
		const { ctx, setRecord } = practiceCtx(record, 6, true);
		const manifests: Array<{
			mode: string;
			practice: { gates: Record<string, string>; phase: string; safetyProtected: boolean };
		}> = [];
		const agent = createPracticeAgent(ctx, {
			engine: engine(),
			onPromptRuleManifest: (manifest) => { manifests.push(manifest as never); },
		});
		const prompt = agent.state.systemPrompt;
		assert.match(prompt, /## XI\. Chapter and diagnostic probes/);
		assert.match(prompt, /When the session carries a time budget/);
		assert.match(prompt, /When `run_lab_probe` is available/);
		assert.doesNotMatch(prompt, /## XIII\. Grouped study blocks/);
		assert.doesNotMatch(prompt, /A grouped session lists/);
		assert.match(prompt, /## Standing prohibitions/);
		assert.match(prompt, /Never soften a verdict or inflate one\./);
		const manifest = manifests.at(-1)!;
		assert.equal(manifest.mode, "rules");
		assert.equal(manifest.practice.gates.chapterProbe, "active");
		assert.equal(manifest.practice.gates.timedBudget, "active");
		assert.equal(manifest.practice.gates.labAvailable, "active");
		assert.equal(manifest.practice.gates.groupedBlock, "inactive");
		assert.equal(manifest.practice.phase, "planning");
		assert.equal(manifest.practice.safetyProtected, true);

		// Grouped block: goal marks group, budget absent from ctx+record is inactive.
		record = {
			kind: "practice",
			messages: [],
			learningContext: { goal: `${STUDY_BLOCK_GOAL_PREFIX} 2 members` },
		};
		setRecord(record);
		const grouped = practiceCtx(record, undefined, false);
		const groupedManifests: typeof manifests = [];
		const groupedAgent = createPracticeAgent(grouped.ctx, {
			engine: engine(),
			onPromptRuleManifest: (manifest) => { groupedManifests.push(manifest as never); },
		});
		assert.match(groupedAgent.state.systemPrompt, /## XIII\. Grouped study blocks/);
		assert.doesNotMatch(groupedAgent.state.systemPrompt, /## XI\. Chapter and diagnostic probes/);
		const groupedManifest = groupedManifests.at(-1)!;
		assert.equal(groupedManifest.practice.gates.groupedBlock, "active");
		assert.equal(groupedManifest.practice.gates.chapterProbe, "inactive");
		assert.equal(groupedManifest.practice.gates.timedBudget, "inactive");
		assert.equal(groupedManifest.practice.gates.labAvailable, "inactive");
	});

	it("uses real messages for practice phase and preserves unknown gates conservatively", () => {
		setEnv(PROMPT_RULES_ENV, "1");
		const { ctx } = practiceCtx(null);
		const manifests: Array<{ practice: { phase: string; gates: Record<string, string> } }> = [];
		const activeMessages = [
			{
				id: "m1",
				role: "assistant",
				content: [{ type: "toolCall", id: "call_p1", name: "problem", arguments: {} }],
			},
			toolResult({ id: "m2", toolCallId: "call_p1", toolName: "problem", text: "posed" }),
		] as unknown as AgentMessage[];
		const agent = createPracticeAgent(ctx, {
			engine: engine(),
			messages: activeMessages,
			onPromptRuleManifest: (manifest) => { manifests.push(manifest as never); },
		});
		const manifest = manifests.at(-1)!;
		assert.equal(manifest.practice.phase, "execution");
		for (const gate of ["chapterProbe", "timedBudget", "groupedBlock"]) {
			assert.equal(manifest.practice.gates[gate], "unknown", `${gate} remains conservative`);
		}
		assert.equal(manifest.practice.gates.labAvailable, "inactive", "registered tools decide lab availability");
		assert.doesNotMatch(agent.state.systemPrompt, /When `run_lab_probe` is available/);
		assert.match(agent.state.systemPrompt, /## XI\. Chapter and diagnostic probes/);
		assert.match(agent.state.systemPrompt, /## XIII\. Grouped study blocks/);
		assert.match(agent.state.systemPrompt, /When the session carries a time budget/);
	});

	it("keeps enabled user overrides verbatim and respects memory/tool guidance/role", () => {
		setEnv(PROMPT_RULES_ENV, "1");
		setEnv(PROMPT_RULES_FALLBACK_ENV, undefined);
		const segment = "teacher/20-teaching.md";
		const overrideText = "MY VERBATIM OVERRIDE: keep every original teaching rule here.";
		promptOverrides.writeOverride(segment, overrideText);
		try {
			const manifests: Array<{ toolGuidance: boolean; segments: Array<{ path: string; source: string }>; injectionOrder: readonly string[] }> = [];
			setEnv(TOOL_GUIDANCE_ENV, "1");
			const withMemory = createTeacherAgent(teacherCtx(), {
				engine: engine(),
				chatId: "chat-memory-integration",
				sessionMemory: {
					query: async () => [],
					grep: async () => ({ matches: [] }),
				} as never,
				promptSwitches: { [segment]: true },
				toolToggles: { research: false },
				onPromptRuleManifest: (manifest) => { manifests.push(manifest as never); },
			});
			const manifest = manifests.at(-1)!;
			assert.ok(withMemory.state.systemPrompt.includes(overrideText));
			assert.equal(manifest.segments.find((entry) => entry.path === segment)?.source, "override");
			assert.ok(manifest.injectionOrder.includes("shared/18-saved-session-evidence.md"));
			assert.equal(manifest.toolGuidance, true);
			assert.doesNotMatch(withMemory.state.systemPrompt, /## Background research/);

			const withoutMemory = createTeacherAgent(teacherCtx(), {
				engine: engine(),
				promptSwitches: {},
				onPromptRuleManifest: () => {},
			});
			assert.ok(!withoutMemory.state.systemPrompt.includes("Saved session evidence"));
		} finally {
			promptOverrides.deleteOverride(segment);
			setEnv(TOOL_GUIDANCE_ENV, undefined);
		}
	});

	it("keeps sidecar role appendices while applying the rule composer", () => {
		setEnv(PROMPT_RULES_ENV, "1");
		setEnv(PROMPT_RULES_FALLBACK_ENV, undefined);
		const manifests: unknown[] = [];
		const agent = createCodeDefenseAgent({}, {
			engine: engine(),
			onPromptRuleManifest: (manifest) => { manifests.push(manifest); },
		});
		assert.match(agent.state.systemPrompt, /# Code Defense/);
		assert.match(agent.state.systemPrompt, /Never accept green tests/);
		assert.equal(manifests.length, 1);
	});
});

describe("Phase 6 real request-view safety integration", () => {
	it("falls back to original messages on native/CLI channels, duplicate ids, and failed results", async () => {
		setEnv(TOOL_OUTPUT_ENV, "1");
		const duplicateMessages = [
			toolResult({ id: "m1", toolCallId: "call_1", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "m2", toolCallId: "call_2", toolName: "read", text: BIG_PAYLOAD }),
		];
		for (const provider of ["claude-code", "antigravity", "chatgpt"]) {
			const manifests: Array<{ output: { status: string; reason: string } }> = [];
			const agent = createTeacherAgent(teacherCtx(), {
				engine: engine(1000, provider),
				messages: duplicateMessages,
				onToolContextManifest: (manifest) => { manifests.push(manifest as never); },
			});
			const result = await agent.transformContext!(duplicateMessages);
			assert.equal(result, duplicateMessages, provider);
			assert.equal(manifests.at(-1)!.output.status, "fallback");
			assert.equal(manifests.at(-1)!.output.reason, "channel_unverified");
		}

		const duplicateIds = [
			toolResult({ id: "same", toolCallId: "call_1", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "same", toolCallId: "call_2", toolName: "read", text: BIG_PAYLOAD }),
		];
		const duplicateManifests: Array<{ output: { status: string; reason: string } }> = [];
		const duplicateAgent = createTeacherAgent(teacherCtx(), {
			engine: engine(1000),
			messages: duplicateIds,
			onToolContextManifest: (manifest) => { duplicateManifests.push(manifest as never); },
		});
		assert.equal(await duplicateAgent.transformContext!(duplicateIds), duplicateIds);
		assert.equal(duplicateManifests.at(-1)!.output.reason, "duplicate_identifier");

		const failed = [
			toolResult({ id: "f1", toolCallId: "call_f1", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "f2", toolCallId: "call_f2", toolName: "read", text: BIG_PAYLOAD, isError: true }),
		];
		const failedAgent = createTeacherAgent(teacherCtx(), {
			engine: engine(1000),
			messages: failed,
		});
		assert.equal(await failedAgent.transformContext!(failed), failed);
	});

	it("does not recycle an extension tool that shadows a raw builtin name", async () => {
		setEnv(TOOL_OUTPUT_ENV, "1");
		const messages = [
			toolResult({ id: "m1", toolCallId: "call_1", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "m2", toolCallId: "call_2", toolName: "read", text: BIG_PAYLOAD }),
		];
		const extensionRead = {
			name: "read",
			label: "extension read",
			description: "extension-provided read",
			parameters: {},
			execute: async () => ({ content: [{ type: "text", text: "extension" }], details: {} }),
		} as unknown as AgentTool<any>;
		const manifests: Array<{ output: { status: string; recycledCount: number } }> = [];
		const agent = createTeacherAgent(teacherCtx(), {
			engine: engine(1000),
			chatId: "chat-extension-shadow",
			messages,
			pluginContributions: () => ({
				instructions: [],
				tools: [extensionRead],
			}),
			onToolContextManifest: (manifest) => { manifests.push(manifest as never); },
		});
		const result = await agent.transformContext!(messages);
		assert.equal(result, messages);
		assert.equal(manifests.at(-1)!.output.recycledCount, 0);
	});

	it("logs only sanitized manifest fields, never raw message/tool-call ids", async () => {
		setEnv(TOOL_OUTPUT_ENV, "1");
		setEnv("LH_PROVIDER_EVENTS", "1");
		const dir = tempDir("lh-provider-events-");
		providerEventsDir.current = dir;
		const messages = [
			toolResult({ id: "private_msg_1", toolCallId: "private_call_1", toolName: "read", text: BIG_PAYLOAD }),
			toolResult({ id: "private_msg_2", toolCallId: "private_call_2", toolName: "read", text: BIG_PAYLOAD }),
		];
		const manifests: Array<{ output: { status: string; recycledCount: number; entries: unknown[] } }> = [];
		const agent = createTeacherAgent(teacherCtx(), {
			engine: engine(1000),
			chatId: "chat-log-sanitize",
			messages,
			onToolContextManifest: (manifest) => { manifests.push(manifest as never); },
		});
		const result = await agent.transformContext!(messages);
		assert.notEqual(result, messages);
		assert.equal(manifests.at(-1)!.output.status, "recycled");
		assert.equal(manifests.at(-1)!.output.recycledCount, 1);
		const logFile = path.join(dir, "chat-log-sanitize.jsonl");
		const log = fs.readFileSync(logFile, "utf-8");
		assert.match(log, /tool-context-manifest/);
		assert.doesNotMatch(log, /private_call_1|private_call_2|private_msg_1|private_msg_2/);
	});
});
