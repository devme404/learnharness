import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	CONTEXT_PREFIX_ENV,
	buildContextPrefix,
	contextPrefixEnabled,
	contextPrefixManifest,
	contextPrefixPartKindForSegment,
	contextPrefixProfile,
	summarizeContextPrefixUsage,
} from "../src/agent/context-prefix.ts";
import { composeInstructions, createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { SEND_TO_USER_DELIVERY_RULE } from "../src/agent/narration-guard.ts";
import { providerEventsDir } from "../src/agent/provider-events.ts";
import { promptOverrides } from "../src/store/prompt-overrides.ts";
import type { PiEngine } from "../src/agent/models.ts";

const originalSwitch = process.env[CONTEXT_PREFIX_ENV];
const savedEnv = new Map<string, string | undefined>();
const originalProviderEventsDir = providerEventsDir.current;
const tempDirs: string[] = [];
function setEnv(key: string, value: string | undefined): void {
	if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}
afterEach(() => {
	if (originalSwitch === undefined) delete process.env[CONTEXT_PREFIX_ENV];
	else process.env[CONTEXT_PREFIX_ENV] = originalSwitch;
});
after(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	providerEventsDir.current = originalProviderEventsDir;
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function engine(provider = "openai", modelId?: string): PiEngine {
	const faux = createFauxCore({ provider });
	const model = { ...faux.getModel(), ...(modelId ? { id: modelId } : {}) };
	return { model, streamFn: faux.streamSimple };
}

describe("phase 8 context-prefix switch and channel profiles", () => {
	it("is default off and requires the exact value 1", () => {
		delete process.env[CONTEXT_PREFIX_ENV];
		assert.equal(contextPrefixEnabled(), false);
		process.env[CONTEXT_PREFIX_ENV] = "0";
		assert.equal(contextPrefixEnabled(), false);
		process.env[CONTEXT_PREFIX_ENV] = "true";
		assert.equal(contextPrefixEnabled(), false);
		process.env[CONTEXT_PREFIX_ENV] = "1";
		assert.equal(contextPrefixEnabled(), true);
	});

	it("classifies real providers into distinct channels and breakpoint policies", () => {
		assert.deepEqual(contextPrefixProfile("openai"), { channel: "api", breakpoint: "app-prefix", optimizeOrder: true });
		assert.deepEqual(contextPrefixProfile("chatgpt"), { channel: "subscription", breakpoint: "provider-managed", optimizeOrder: true });
		assert.deepEqual(contextPrefixProfile("github-copilot"), { channel: "subscription", breakpoint: "provider-managed", optimizeOrder: true });
		assert.deepEqual(contextPrefixProfile("claude-code"), { channel: "claude_code", breakpoint: "cli-owned", optimizeOrder: false });
		assert.deepEqual(contextPrefixProfile("antigravity"), { channel: "acp", breakpoint: "session-owned", optimizeOrder: false });
		assert.deepEqual(contextPrefixProfile("custom"), { channel: "custom", breakpoint: "endpoint-unknown", optimizeOrder: true });
		assert.deepEqual(contextPrefixProfile("   "), { channel: "api", breakpoint: "endpoint-unknown", optimizeOrder: false });
	});
});

describe("phase 8 stable prefix layout", () => {
	const parts = [
		{ kind: "evidence" as const, text: "dynamic evidence" },
		{ kind: "rules" as const, text: "resident rules" },
		{ kind: "identity" as const, text: "identity" },
		{ kind: "override" as const, text: "temporary stop override" },
	];

	it("moves stable identity/tools/rules ahead of dynamic evidence and overrides per channel", () => {
		for (const provider of ["openai", "chatgpt", "custom"]) {
			const result = buildContextPrefix({ provider, parts });
			assert.equal(result.layout, "stable-prefix", provider);
			assert.equal(result.reason, "stable-prefix");
			assert.equal(result.reordered, true);
			assert.equal(result.text, "resident rules\n\n---\n\nidentity\n\n---\n\ndynamic evidence\n\n---\n\ntemporary stop override");
			assert.equal(result.stablePrefix, "resident rules\n\n---\n\nidentity");
			assert.equal(result.suffix, "dynamic evidence\n\n---\n\ntemporary stop override");
			assert.equal(result.prefixContiguous, true);
			assert.ok(result.stablePrefixHash);
		}
		for (const provider of ["claude-code", "antigravity"]) {
			const result = buildContextPrefix({ provider, parts });
			assert.equal(result.layout, "original", provider);
			assert.equal(result.reason, "channel-preserves-original");
			assert.equal(result.reordered, false);
			assert.equal(result.text, parts.map((part) => part.text).join("\n\n---\n\n"));
			assert.equal(result.prefixContiguous, false);
		}
	});

	it("keeps the stable prefix hash stable across dynamic changes but changes with rules", () => {
		const base = buildContextPrefix({ provider: "openai", parts });
		const dynamicChanged = buildContextPrefix({
			provider: "openai",
			parts: [
				{ kind: "evidence", text: "new evidence" },
				{ kind: "rules", text: "resident rules" },
				{ kind: "identity", text: "identity" },
				{ kind: "override", text: "temporary stop override" },
			],
		});
		assert.equal(dynamicChanged.stablePrefixHash, base.stablePrefixHash);
		assert.equal(dynamicChanged.stablePrefix, base.stablePrefix);

		const ruleChanged = buildContextPrefix({
			provider: "openai",
			parts: parts.map((part) => part.kind === "rules" ? { ...part, text: "updated resident rules" } : part),
		});
		assert.notEqual(ruleChanged.stablePrefixHash, base.stablePrefixHash);
		assert.ok(ruleChanged.text.includes("updated resident rules"));
	});

	it("applies temporary overrides immediately and keeps them after evidence", () => {
		const first = buildContextPrefix({ provider: "openai", parts });
		const nextParts = parts.map((part) =>
			part.kind === "override" ? { ...part, text: "stop now: permission denied" } : part,
		);
		const second = buildContextPrefix({ provider: "openai", parts: nextParts });
		assert.equal(second.stablePrefixHash, first.stablePrefixHash);
		assert.ok(second.text.endsWith("stop now: permission denied"));
		assert.ok(!second.text.includes("temporary stop override"));
		assert.ok(second.text.indexOf("dynamic evidence") < second.text.indexOf("stop now: permission denied"));
	});

	it("preserves plugin original text and falls back on plugin/unknown layout", () => {
		const withPlugin = buildContextPrefix({
			provider: "openai",
			parts: [
				{ kind: "evidence", text: "dynamic" },
				{ kind: "rules", text: "rules" },
				{ kind: "plugin", text: "plugin original **text**\n\n---\n\nverbatim" },
			],
		});
		assert.equal(withPlugin.layout, "original");
		assert.equal(withPlugin.reason, "plugin-original-order");
		assert.equal(withPlugin.text, "dynamic\n\n---\n\nrules\n\n---\n\nplugin original **text**\n\n---\n\nverbatim");
		assert.ok(withPlugin.text.includes("plugin original **text**\n\n---\n\nverbatim"));

		const unknown = buildContextPrefix({
			provider: "openai",
			parts: [{ kind: "rules", text: "rules" }, { kind: "mystery" as never, text: "keep me" }],
		});
		assert.equal(unknown.layout, "original");
		assert.equal(unknown.reason, "unknown-part-kind");
		assert.equal(unknown.text, "rules\n\n---\n\nkeep me");

		const unknownProvider = buildContextPrefix({
			provider: "",
			parts: [{ kind: "evidence", text: "dynamic" }, { kind: "rules", text: "rules" }],
		});
		assert.equal(unknownProvider.layout, "original");
		assert.equal(unknownProvider.reason, "unknown-provider");
		assert.equal(unknownProvider.text, "dynamic\n\n---\n\nrules");
	});

	it("classifies prompt segment paths for teacher-agent integration", () => {
		assert.equal(contextPrefixPartKindForSegment("system-prompt.md"), "identity");
		assert.equal(contextPrefixPartKindForSegment("teacher/20-teaching.md"), "rules");
		assert.equal(contextPrefixPartKindForSegment("shared/40-formatting.md"), "rules");
	});

	it("keeps runtime suffix order and emits text-free sanitized manifests", () => {
		const result = buildContextPrefix({
			provider: "openai",
			parts: [
				{ kind: "rules", text: "SECRET_RULE_TEXT" },
				{ kind: "evidence", text: "SECRET_DYNAMIC_TEXT" },
				{ kind: "runtime", text: "SECRET_RUNTIME_TEXT" },
			],
		});
		assert.equal(result.text, "SECRET_RULE_TEXT\n\n---\n\nSECRET_DYNAMIC_TEXT\n\n---\n\nSECRET_RUNTIME_TEXT");
		assert.equal(result.reordered, false);
		assert.equal(result.partCounts.rules, 1);
		assert.equal(result.partCounts.evidence, 1);
		assert.equal(result.partCounts.runtime, 1);
		const manifest = contextPrefixManifest(result, { stage: "assembly" });
		const serialized = JSON.stringify(manifest);
		assert.match(serialized, /"stablePrefixHash":"[a-f0-9]{64}"/);
		for (const secret of ["SECRET_RULE_TEXT", "SECRET_DYNAMIC_TEXT", "SECRET_RUNTIME_TEXT"]) {
			assert.equal(serialized.includes(secret), false);
		}
		assert.equal(manifest.cacheUsage.cacheReadTokens, null);
		assert.equal(manifest.cacheUsage.missing.includes("cacheRead"), true);
	});
});

describe("phase 8 cache accounting", () => {
	it("keeps absent cache fields unknown instead of zero", () => {
		const absent = summarizeContextPrefixUsage(undefined);
		assert.equal(absent.uncachedInputTokens, null);
		assert.equal(absent.cacheReadTokens, null);
		assert.equal(absent.cacheWriteTokens, null);
		assert.equal(absent.cacheWrite1hTokens, null);
		assert.equal(absent.outputTokens, null);
		assert.equal(absent.totalPromptTokens, null);
		assert.deepEqual(absent.missing, ["uncachedInput", "cacheRead", "cacheWrite", "output"]);

		const partial = summarizeContextPrefixUsage({ input: 1_000, output: 50 });
		assert.equal(partial.uncachedInputTokens, 1_000);
		assert.equal(partial.cacheReadTokens, null);
		assert.equal(partial.cacheWriteTokens, null);
		assert.equal(partial.totalPromptTokens, null);
		assert.deepEqual(partial.missing, ["cacheRead", "cacheWrite"]);
	});

	it("separates read, write, 1h subset and uncached input, including the 40k/35k counterexample", () => {
		const highTotalLowUncached = summarizeContextPrefixUsage({
			input: 5_000,
			cacheRead: 35_000,
			cacheWrite: 0,
			cacheWrite1h: 0,
			output: 1_000,
		});
		const lowTotalHighUncached = summarizeContextPrefixUsage({
			inputTokens: 20_000,
			cacheReadTokens: 10_000,
			cacheWriteTokens: 0,
			outputTokens: 1_000,
		});
		assert.equal(highTotalLowUncached.totalPromptTokens, 40_000);
		assert.equal(highTotalLowUncached.uncachedInputTokens, 5_000);
		assert.equal(highTotalLowUncached.cacheReadTokens, 35_000);
		assert.equal(lowTotalHighUncached.totalPromptTokens, 30_000);
		assert.equal(lowTotalHighUncached.uncachedInputTokens, 20_000);
		assert.equal(lowTotalHighUncached.cacheReadTokens, 10_000);
		assert.ok(highTotalLowUncached.totalPromptTokens! > lowTotalHighUncached.totalPromptTokens!);
		assert.ok(highTotalLowUncached.uncachedInputTokens! < lowTotalHighUncached.uncachedInputTokens!);

		const written = summarizeContextPrefixUsage({ input: 10, cacheRead: 20, cacheWrite: 30, cacheWrite1h: 5, output: 40 });
		assert.equal(written.cacheReadTokens, 20);
		assert.equal(written.cacheWriteTokens, 30);
		assert.equal(written.cacheWrite1hTokens, 5);
		assert.equal(written.totalPromptTokens, 60);

		const result = buildContextPrefix({ provider: "openai", parts: [{ kind: "rules", text: "x" }], usage: { input: 5_000, cacheRead: 35_000, cacheWrite: 0 } });
		assert.equal(result.cacheUsage.uncachedInputTokens, 5_000);
		assert.equal(result.cacheUsage.totalPromptTokens, 40_000);
	});
});


async function promptOnce(provider: string, opts: Parameters<typeof createTeacherAgent>[1] = {}) {
	const faux = createFauxCore({ provider });
	const usage = {
		input: 1_000,
		output: 50,
		cacheRead: 400,
		cacheWrite: 100,
		totalTokens: 1_550,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	faux.setResponses([{ ...fauxAssistantMessage("ok"), usage }]);
	const agent = createTeacherAgent(undefined, {
		engine: { model: faux.getModel(), streamFn: faux.streamSimple },
		...opts,
	});
	await agent.prompt("hello");
	await agent.waitForIdle();
	return { agent, usage };
}

describe("phase 8 real teacher-agent integration", () => {
	it("default off keeps the exact existing prompt and emits no manifest", () => {
		setEnv(CONTEXT_PREFIX_ENV, undefined);
		const manifests: unknown[] = [];
		const agent = createTeacherAgent(undefined, {
			engine: engine(),
			dynamicContextNote: "dynamic state",
			onContextPrefixManifest: (manifest) => { manifests.push(manifest); },
		});
		assert.equal(agent.state.systemPrompt, `${composeInstructions("teacher")}\n\n---\n\ndynamic state`);
		assert.equal(manifests.length, 0);
	});

	it("switch on preserves identity/rules/dynamic/runtime text and reuses prefix across dynamic changes", () => {
		setEnv(CONTEXT_PREFIX_ENV, "1");
		const baseline = composeInstructions("teacher");
		const first = createTeacherAgent(undefined, {
			engine: engine("openai", "claude-test"),
			dynamicContextNote: "dynamic state one",
			onContextPrefixManifest: () => {},
		});
		const second = createTeacherAgent(undefined, {
			engine: engine("openai", "claude-test"),
			dynamicContextNote: "dynamic state two",
			onContextPrefixManifest: () => {},
		});
		const expectedFirst = [baseline, "dynamic state one", SEND_TO_USER_DELIVERY_RULE].join("\n\n---\n\n");
		const expectedSecond = [baseline, "dynamic state two", SEND_TO_USER_DELIVERY_RULE].join("\n\n---\n\n");
		assert.equal(first.state.systemPrompt, expectedFirst);
		assert.equal(second.state.systemPrompt, expectedSecond);

		const manifests: Array<{
			stage: string;
			layout: string;
			reordered: boolean;
			stablePrefixHash: string | null;
			prefixContiguous: boolean;
			partCounts: Record<string, number>;
		}> = [];
		createTeacherAgent(undefined, {
			engine: engine("openai", "claude-test"),
			dynamicContextNote: "dynamic state one",
			onContextPrefixManifest: (manifest) => { manifests.push(manifest as never); },
		});
		const firstHash = manifests.at(-1)!.stablePrefixHash;
		assert.equal(manifests.at(-1)!.layout, "stable-prefix");
		assert.equal(manifests.at(-1)!.reordered, false);
		assert.equal(manifests.at(-1)!.prefixContiguous, true);
		assert.equal(manifests.at(-1)!.partCounts.rules, 1);
		assert.equal(manifests.at(-1)!.partCounts.evidence, 1);
		assert.equal(manifests.at(-1)!.partCounts.runtime, 1);
		assert.ok(firstHash);
		createTeacherAgent(undefined, {
			engine: engine("openai", "claude-test"),
			dynamicContextNote: "dynamic state two",
			onContextPrefixManifest: (manifest) => { manifests.push(manifest as never); },
		});
		assert.equal(manifests.at(-1)!.stablePrefixHash, firstHash, "same stable prefix despite dynamic change");
	});

	it("invalidates the stable prefix when a user override changes and keeps overrides verbatim", () => {
		setEnv(CONTEXT_PREFIX_ENV, "1");
		const segment = "teacher/20-teaching.md";
		const overrideText = "VERBATIM_USER_OVERRIDE stable prefix invalidation fixture";
		promptOverrides.writeOverride(segment, overrideText);
		try {
			const switches = { [segment]: true };
			const disabled = createTeacherAgent(undefined, {
				engine: engine(),
				promptSwitches: switches,
				dynamicContextNote: "dynamic",
			});
			const hashes: Array<string | null> = [];
			const enabled = createTeacherAgent(undefined, {
				engine: engine(),
				promptSwitches: switches,
				dynamicContextNote: "dynamic",
				onContextPrefixManifest: (manifest) => { hashes.push(manifest.stablePrefixHash); },
			});
			assert.equal(enabled.state.systemPrompt, disabled.state.systemPrompt);
			assert.ok(enabled.state.systemPrompt.includes(overrideText));
			const firstHash = hashes.at(-1);
			promptOverrides.writeOverride(segment, `${overrideText} v2`);
			const changed = createTeacherAgent(undefined, {
				engine: engine(),
				promptSwitches: switches,
				dynamicContextNote: "dynamic",
				onContextPrefixManifest: (manifest) => { hashes.push(manifest.stablePrefixHash); },
			});
			assert.ok(changed.state.systemPrompt.includes(`${overrideText} v2`));
			assert.notEqual(hashes.at(-1), firstHash);
		} finally {
			promptOverrides.deleteOverride(segment);
		}
	});

	it("keeps Claude Code, ACP, plugin and unknown channels on original layout", () => {
		setEnv(CONTEXT_PREFIX_ENV, "1");
		for (const [provider, reason] of [
			["claude-code", "channel-preserves-original"],
			["antigravity", "channel-preserves-original"],
			["", "unknown-provider"],
		] as const) {
			setEnv(CONTEXT_PREFIX_ENV, undefined);
			const baseline = createTeacherAgent(undefined, {
				engine: engine(provider),
				dynamicContextNote: "dynamic",
			}).state.systemPrompt;
			setEnv(CONTEXT_PREFIX_ENV, "1");
			const manifests: Array<{ layout: string; reason: string; channel: string }> = [];
			const agent = createTeacherAgent(undefined, {
				engine: engine(provider),
				dynamicContextNote: "dynamic",
				onContextPrefixManifest: (manifest) => { manifests.push(manifest as never); },
			});
			assert.equal(agent.state.systemPrompt, baseline, provider);
			assert.equal(manifests.at(-1)!.layout, "original");
			assert.equal(manifests.at(-1)!.reason, reason);
		}
		const pluginOptions = {
			engine: engine(),
			chatId: "chat-prefix-plugin",
			pluginContributions: () => ({
				instructions: ["PLUGIN ORIGINAL\n\n---\n\nverbatim"],
				tools: [],
			}),
			dynamicContextNote: "dynamic",
		};
		setEnv(CONTEXT_PREFIX_ENV, undefined);
		const pluginBaseline = createTeacherAgent(undefined, pluginOptions).state.systemPrompt;
		assert.ok(pluginBaseline.includes("PLUGIN ORIGINAL\n\n---\n\nverbatim"));
		setEnv(CONTEXT_PREFIX_ENV, "1");
		const pluginManifests: Array<{ layout: string; reason: string }> = [];
		const pluginAgent = createTeacherAgent(undefined, {
			...pluginOptions,
			onContextPrefixManifest: (manifest) => { pluginManifests.push(manifest as never); },
		});
		assert.equal(pluginAgent.state.systemPrompt, pluginBaseline);
		assert.equal(pluginManifests.at(-1)!.layout, "original");
		assert.equal(pluginManifests.at(-1)!.reason, "plugin-original-order");
	});

	it("combines with Phase 5 rules and Phase 6 stable schema grouping without prompt changes", () => {
		setEnv(CONTEXT_PREFIX_ENV, "1");
		setEnv("LH_CONTEXT_RULES", "1");
		setEnv("LH_CONTEXT_TOOL_SCHEMA", "1");
		const ruleManifests: Array<{ mode: string }> = [];
		const toolManifests: Array<{ schema: unknown }> = [];
		const prefixManifests: Array<{ layout: string; stablePrefixHash: string | null }> = [];
		const agent = createTeacherAgent(undefined, {
			engine: engine(),
			dynamicContextNote: "dynamic state",
			onPromptRuleManifest: (manifest) => { ruleManifests.push(manifest as never); },
			onToolContextManifest: (manifest) => { toolManifests.push(manifest as never); },
			onContextPrefixManifest: (manifest) => { prefixManifests.push(manifest as never); },
		});
		assert.equal(ruleManifests.at(-1)!.mode, "rules");
		assert.ok(toolManifests.at(-1)!.schema);
		assert.equal(prefixManifests.at(-1)!.layout, "stable-prefix");
		assert.ok(agent.state.systemPrompt.startsWith(composeInstructions("teacher")));
		assert.ok(agent.state.systemPrompt.endsWith("\n\n---\n\ndynamic state"));
		setEnv("LH_CONTEXT_RULES", undefined);
		setEnv("LH_CONTEXT_TOOL_SCHEMA", undefined);
	});

	it("reports actual request usage with unknown cache fields kept null", async () => {
		setEnv(CONTEXT_PREFIX_ENV, "1");
		const manifests: Array<{
			stage: string;
			cacheUsage: {
				uncachedInputTokens: number | null;
				cacheReadTokens: number | null;
				cacheWriteTokens: number | null;
				outputTokens: number | null;
				totalPromptTokens: number | null;
				missing: string[];
			};
		}> = [];
		const { agent } = await promptOnce("openai", {
			onContextPrefixManifest: (manifest) => { manifests.push(manifest as never); },
		});
		assert.ok(agent.state.systemPrompt.length > 0);
		const assembly = manifests.find((manifest) => manifest.stage === "assembly");
		assert.ok(assembly);
		assert.equal(assembly.cacheUsage.cacheReadTokens, null);
		assert.equal(assembly.cacheUsage.totalPromptTokens, null);
		const usageManifest = manifests.find((manifest) => manifest.stage === "usage");
		assert.ok(usageManifest);
		const cache = usageManifest.cacheUsage;
		assert.equal(typeof cache.uncachedInputTokens, "number");
		assert.equal(typeof cache.cacheReadTokens, "number");
		assert.equal(typeof cache.cacheWriteTokens, "number");
		assert.equal(typeof cache.outputTokens, "number");
		assert.equal(cache.totalPromptTokens, cache.uncachedInputTokens! + cache.cacheReadTokens! + cache.cacheWriteTokens!);
		assert.equal(cache.uncachedInputTokens! + cache.cacheReadTokens! + cache.cacheWriteTokens! > 0, true);
	});

	it("logs only enum counts and stable-prefix hash to the existing debug entry", async () => {
		setEnv(CONTEXT_PREFIX_ENV, "1");
		setEnv("LH_PROVIDER_EVENTS", "1");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-prefix-events-"));
		tempDirs.push(dir);
		providerEventsDir.current = dir;
		const secretDynamic = "SECRET_DYNAMIC_NOTE_XYZ";
		await promptOnce("openai", {
			chatId: "chat-prefix-log-secret",
			dynamicContextNote: secretDynamic,
		});
		const raw = fs.readFileSync(path.join(dir, "chat-prefix-log-secret.jsonl"), "utf-8");
		assert.match(raw, /context-prefix-assembly/);
		assert.match(raw, /context-prefix-usage/);
		assert.match(raw, /stablePrefixHash\\":\\"[a-f0-9]{64}/);
		assert.doesNotMatch(raw, new RegExp(secretDynamic));
		assert.doesNotMatch(raw, /chat-prefix-log-secret/);
		assert.doesNotMatch(raw, /hello/);
	});
});
