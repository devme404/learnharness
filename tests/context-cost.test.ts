/**
 * Phase 1 offline cost & calibration — synthetic-only coverage for the
 * sanitized local aggregate fold/CLI: request categories, turn/step/run/job
 * identity deduplication, known-vs-unknown/subscription costs, token field
 * separation (cache/reasoning), missing runtime/context fields, calibration
 * thresholds, read-only sources and privacy-safe output.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ChatRecord, JobRecord } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	buildContextCostReport,
	CALIBRATION_MIN_SAMPLE,
	type ContextCostPricer,
} from "../src/core/context-cost.ts";
import { piModels } from "../src/agent/models.ts";
import { callCost, jobCost } from "../src/server/pricing.ts";
import {
	ContextCostCliError,
	parseArgs,
	readJobSource,
} from "../scripts/context-cost.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = path.join(repoRoot, "scripts", "context-cost.ts");
const tsxLoader = fileURLToPath(import.meta.resolve("tsx"));

const baseAssistantUsage: AssistantMessage["usage"] = {
	input: 100,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const PRICER: ContextCostPricer = { callCost, jobCost };

function pricedModelId(): string {
	const models = piModels()
		.getProviders()
		.flatMap((provider) => piModels().getModels(provider.id));
	for (const model of models) {
		if (model.provider === "claude-code" || model.provider === "antigravity") {
			continue;
		}
		const id = `${model.provider}:${model.id}`;
		const cost = callCost(
			{
				inputTokens: 100,
				outputTokens: 20,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				cacheWrite1hTokens: 0,
			},
			id,
		);
		if (cost !== null && cost > 0) return id;
	}
	throw new Error("no priced catalog model available");
}

function usage(overrides: Record<string, unknown> = {}) {
	return {
		inputTokens: 100,
		outputTokens: 20,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
		reasoningTokens: 0,
		...overrides,
	};
}

function userMessage(id: string, timestamp: number, content: string): LhMessage {
	return {
		id,
		role: "user",
		content,
		timestamp,
	} as unknown as LhMessage;
}

function assistantMessage(
	id: string,
	timestamp: number,
	content: AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
): LhMessage {
	return {
		id,
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "provider_secret_value",
		model: "model_secret_value",
		usage: baseAssistantUsage,
		stopReason: content.some((block) => block.type === "toolCall")
			? "toolUse"
			: "stop",
		timestamp,
		...extra,
	} as unknown as LhMessage;
}

function baseChat(overrides: Partial<ChatRecord> = {}): ChatRecord {
	return {
		id: "chat_secret_alpha",
		title: "SECRET_TITLE_TEXT",
		createdAt: iso(T0),
		updatedAt: iso(T0 + 10_000),
		version: 3,
		kind: "teach",
		messages: [],
		...overrides,
	};
}

function snapshotDir(dir: string): string[] {
	const out: string[] = [];
	for (const name of fs.readdirSync(dir).sort()) {
		const full = path.join(dir, name);
		const info = fs.lstatSync(full);
		if (info.isSymbolicLink()) {
			out.push(`link:${name}:${fs.readlinkSync(full)}`);
		} else if (info.isFile()) {
			out.push(
				`file:${name}:${info.size}:${info.mtimeMs}:${fs.readFileSync(full, "utf8")}`,
			);
		} else {
			out.push(`other:${name}:${info.mode}`);
		}
	}
	return out;
}

function runCli(args: string[], cwd: string, isolatedRoot: string) {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		HOME: isolatedRoot,
		USERPROFILE: isolatedRoot,
		LH_DATA_DIR: path.join(isolatedRoot, "data"),
		LH_AUTH_FILE: path.join(isolatedRoot, "auth.json"),
		XDG_DATA_HOME: path.join(isolatedRoot, "xdg-data"),
	};
	return spawnSync(
		process.execPath,
		["--import", tsxLoader, scriptPath, ...args],
		{
			cwd,
			env,
			encoding: "utf8",
			timeout: 30_000,
		},
	);
}

describe("Phase 1 offline cost aggregation", () => {
	it("deduplicates turn/run/job identities and separates categories, tokens and unknown cost", () => {
		const priced = pricedModelId();
		const chat = baseChat({
			messages: [
				userMessage("m_user", T0, "SECRET_USER_TEXT"),
				assistantMessage("m_probe", T0 + 1_000, [
					{
						type: "toolCall",
						id: "call_probe_done",
						name: "probe_done",
						arguments: {},
					},
				]),
				{
					id: "r_probe_done",
					role: "toolResult",
					toolCallId: "call_probe_done",
					toolName: "probe_done",
					content: [],
					details: { ok: true },
					isError: false,
					timestamp: T0 + 2_000,
				} as unknown as LhMessage,
				assistantMessage("m_teacher", T0 + 3_000, [
					{ type: "text", text: "SECRET_ASSISTANT_TEXT" },
				]),
				{
					id: "m_compaction",
					role: "custom",
					customType: "compaction",
					content: "SECRET_SUMMARY_TEXT",
					display: false,
					details: {
						firstKeptMessageId: "m_teacher",
						tokensBefore: 100,
						model: priced,
						at: iso(T0 + 4_000),
					},
					timestamp: T0 + 4_000,
				} as unknown as LhMessage,
			],
			sideChats: [
				{
					id: "side_secret_thread",
					open: false,
					createdAt: iso(T0),
					anchor: {
						messageId: "m_teacher",
						partId: "m_teacher-t1",
						blockIndex: 0,
						blockText: "SECRET_ASSISTANT_TEXT",
					},
					messages: [
						{
							id: "side_secret_user",
							role: "user",
							text: "SECRET_SIDE_QUESTION",
							at: iso(T0 + 5_000),
						},
						{
							id: "m_side",
							role: "assistant",
							text: "SECRET_SIDE_ANSWER",
							model: priced,
							at: iso(T0 + 6_000),
						},
					],
				},
			],
			turns: [
				{
					id: "turn_probe",
					messageId: "m_probe",
					at: iso(T0 + 1_000),
					model: priced,
					steps: [
						usage({
							inputTokens: 100,
							outputTokens: 20,
							cacheReadTokens: 10,
							cacheWriteTokens: 5,
							cacheWrite1hTokens: 2,
							reasoningTokens: 7,
						}),
					],
				},
				// Duplicate turn id must not double-count spend or tokens.
				{
					id: "turn_probe",
					messageId: "m_probe",
					at: iso(T0 + 1_000),
					model: priced,
					steps: [usage({ inputTokens: 999, outputTokens: 999 })],
				},
				{
					id: "turn_teacher",
					messageId: "m_teacher",
					at: iso(T0 + 3_000),
					model: priced,
					steps: [usage({ inputTokens: 80, outputTokens: 10 })],
				},
				{
					id: "turn_summary",
					messageId: "m_compaction",
					at: iso(T0 + 4_000),
					model: priced,
					steps: [usage({ inputTokens: 50, outputTokens: 5 })],
				},
				{
					id: "turn_side",
					messageId: "m_side",
					at: iso(T0 + 6_000),
					model: priced,
					steps: [usage({ inputTokens: 40, outputTokens: 4 })],
				},
				{
					id: "turn_subscription",
					messageId: "m_teacher",
					at: iso(T0 + 7_000),
					model: "chatgpt:secret_plan_model",
					steps: [usage({ inputTokens: 30, outputTokens: 3 })],
				},
			],
			extractions: [
				{
					startedAt: T0,
					at: iso(T0),
					durationMs: 10,
					stages: {
						extractor: {
							model: priced,
							steps: [usage({ inputTokens: 20, outputTokens: 2 })],
						},
						auditor: {
							model: "provider_secret_auditor:model_secret_auditor",
							steps: [usage({ inputTokens: 15, outputTokens: undefined })],
						},
					},
				},
				// Duplicate extraction run idempotency key (startedAt).
				{
					startedAt: T0,
					at: iso(T0),
					durationMs: 10,
					stages: {
						extractor: {
							model: priced,
							steps: [usage({ inputTokens: 777, outputTokens: 777 })],
						},
						auditor: {
							model: priced,
							steps: [usage({ inputTokens: 777, outputTokens: 777 })],
						},
					},
				},
			],
		});
		const jobs: JobRecord[] = [
			{
				id: "job_secret_research",
				kind: "research",
				chatId: "chat_secret_alpha",
				toolCallId: "call_secret_job",
				status: "done",
				activity: "done",
				createdAt: iso(T0),
				updatedAt: iso(T0),
				usage: {
					model: priced,
					inputTokens: 30,
					outputTokens: 6,
					cacheReadTokens: 1,
					cacheWriteTokens: 0,
					cacheWrite1hTokens: 0,
					reasoningTokens: 2,
					steps: 2,
					calls: [
						usage({ inputTokens: 10, outputTokens: 3 }),
						usage({ inputTokens: 20, outputTokens: 3, reasoningTokens: 2 }),
					],
				},
			},
			{
				id: "job_secret_research",
				kind: "research",
				chatId: "chat_secret_alpha",
				toolCallId: "call_secret_job",
				status: "done",
				activity: "done",
				createdAt: iso(T0),
				updatedAt: iso(T0),
				usage: {
					model: priced,
					inputTokens: 999,
					outputTokens: 999,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					cacheWrite1hTokens: 0,
					reasoningTokens: 0,
					steps: 1,
					calls: [usage({ inputTokens: 999, outputTokens: 999 })],
				},
			},
			{
				id: "job_secret_plugin",
				kind: "plugin",
				chatId: "chat_secret_alpha",
				toolCallId: "call_secret_plugin",
				status: "error",
				activity: "failed",
				createdAt: iso(T0),
				updatedAt: iso(T0),
			},
		];

		const report = buildContextCostReport({
			records: [chat],
			jobs,
			price: PRICER,
			jobsProvided: true,
		});

		assert.equal(report.coverage.chats, 1);
		assert.equal(report.coverage.jobs, 2);
		assert.equal(report.coverage.turns, 5);
		assert.equal(report.coverage.extractionRuns, 1);
		assert.equal(report.coverage.sideChatAssistantMessages, 1);
		assert.equal(report.coverage.sideChatUsageTurns, 1);
		assert.equal(report.coverage.duplicatesSkipped, 3);
		assert.ok(report.coverage.calls > 0);

		const byRoleCategory = (role: string, category: string) =>
			report.groups.find(
				(group) => group.role === role && group.requestCategory === category,
			);
		const prober = byRoleCategory("prober", "conversation");
		assert.ok(prober);
		assert.equal(prober!.turns, 1);
		assert.equal(prober!.calls, 1);
		assert.equal(prober!.tokens.inputTokens.sum, 100);
		assert.equal(prober!.tokens.outputTokens.sum, 20);
		assert.equal(prober!.tokens.cacheReadTokens.sum, 10);
		assert.equal(prober!.tokens.cacheWriteTokens.sum, 5);
		assert.equal(prober!.tokens.cacheWrite1hTokens.sum, 2);
		assert.equal(prober!.tokens.reasoningTokens.sum, 7);
		assert.equal(prober!.cost.state, "complete");
		assert.ok(prober!.cost.knownUsd > 0);

		const teacher = byRoleCategory("teacher", "conversation");
		assert.ok(teacher);
		assert.equal(teacher!.turns, 1);
		const summary = byRoleCategory("summarizer", "summary");
		assert.equal(summary?.turns, 1);
		const side = byRoleCategory("side_question", "side_chat");
		assert.equal(side?.turns, 1);
		const extractor = byRoleCategory("extractor", "extraction");
		assert.equal(extractor?.runs, 1);
		const auditor = byRoleCategory("auditor", "extraction");
		assert.ok(auditor);
		assert.equal(auditor!.cost.state, "unknown");
		assert.equal(auditor!.cost.unknownCalls, 1);
		assert.equal(auditor!.cost.knownUsd, 0);
		assert.equal(auditor!.tokens.outputTokens.sum, null);
		assert.equal(auditor!.tokens.outputTokens.missing, 1);

		const background = byRoleCategory("researcher", "background");
		assert.equal(background?.jobs, 1);
		assert.equal(background?.calls, 2);
		const plugin = byRoleCategory("plugin_worker", "background");
		assert.equal(plugin?.jobs, 1);
		assert.equal(plugin?.calls, 0);
		assert.equal(plugin?.cost.state, "no-calls");

		const subscription = report.groups.find(
			(group) => group.channel === "subscription",
		);
		assert.ok(subscription);
		assert.equal(subscription!.cost.state, "subscription");
		assert.equal(subscription!.cost.subscriptionCalls, 1);
		assert.equal(subscription!.cost.unknownCalls, 0);

		assert.equal(report.totals.cost.state, "lower-bound");
		assert.ok(report.totals.cost.knownUsd > 0);
		assert.ok(report.totals.cost.unknownCalls >= 1);
		assert.ok(report.totals.cost.subscriptionCalls >= 1);
		assert.ok((report.totals.unknownCostReasons["missing-input-or-output"] ?? 0) >= 1);
		// Reasoning is a subset of output, never added into output sum.
		assert.equal(report.totals.tokens.reasoningTokens.sum, 7 + 2);
		assert.ok(report.totals.tokens.outputTokens.sum !== null);
		assert.equal(report.runtime.cpu, "missing");
		assert.equal(report.runtime.io, "missing");
		for (const code of [
			"cpu-cost-missing",
			"io-cost-missing",
			"historical-system-prompt-unavailable",
			"historical-tool-schemas-unavailable",
			"some-job-usage-missing",
		]) {
			assert.ok(report.missing.includes(code), code);
		}
		assert.equal(report.calibration.singleCalibrationCoefficientPublished, false);
		assert.ok(report.calibration.sampleCount >= 1);
		assert.ok(
			report.calibration.byRole.every((entry) => entry.lowSample === true),
		);
		assert.ok(
			report.calibration.byRole.every(
				(entry) =>
					entry.p50RelativeError === null && entry.p90RelativeError === null,
			),
		);
		assert.ok(report.groups.every((group) => group.providerGroup >= 1));
		assert.ok(report.groups.every((group) => group.modelGroup >= 1));

		const serialized = JSON.stringify(report);
		for (const secret of [
			"SECRET",
			"chat_secret",
			"provider_secret",
			"model_secret",
			"side_secret",
			"job_secret",
			priced,
			"chatgpt:secret_plan_model",
			repoRoot,
		]) {
			assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		}
	});

	it("publishes calibration percentiles only after enough complete single-step usage samples", () => {
		const priced = pricedModelId();
		const chats: ChatRecord[] = [];
		for (let i = 0; i < CALIBRATION_MIN_SAMPLE; i++) {
			const assistantId = `m_a_${i}`;
			chats.push(
				baseChat({
					id: `chat_cal_${i}`,
					messages: [
						userMessage(`m_u_${i}`, T0, "x".repeat(400)),
						assistantMessage(assistantId, T0 + 1_000, [
							{ type: "text", text: "ok" },
						]),
					],
					turns: [
						{
							id: `turn_${i}`,
							messageId: assistantId,
							at: iso(T0 + 1_000),
							model: priced,
							steps: [
								usage({
									inputTokens: 100,
									outputTokens: 10,
									cacheReadTokens: 0,
									cacheWriteTokens: 0,
								}),
							],
						},
					],
				}),
			);
		}
		// A multi-step turn cannot be mapped to one transcript prefix.
		chats.push(
			baseChat({
				id: "chat_cal_multistep",
				messages: [
					userMessage("m_multi_u", T0, "x".repeat(80)),
					assistantMessage("m_multi_a", T0 + 1_000, [
						{ type: "text", text: "ok" },
					]),
				],
				turns: [
					{
						id: "turn_multi",
						messageId: "m_multi_a",
						at: iso(T0 + 1_000),
						model: priced,
						steps: [
							usage({ inputTokens: 100, outputTokens: 10 }),
							usage({ inputTokens: 120, outputTokens: 10 }),
						],
					},
				],
			}),
		);
		const report = buildContextCostReport({
			records: chats,
			price: PRICER,
			jobsProvided: true,
		});
		assert.equal(report.calibration.sampleCount, CALIBRATION_MIN_SAMPLE);
		const role = report.calibration.byRole.find((entry) => entry.role === "prober");
		assert.ok(role);
		assert.equal(role!.sampleCount, CALIBRATION_MIN_SAMPLE);
		assert.equal(role!.lowSample, false);
		assert.equal(role!.p50RelativeError, 0);
		assert.equal(role!.p90RelativeError, 0);
		assert.equal(report.calibration.missing["multi-step-turn-unmapped"], 1);
		assert.ok(report.missing.includes("calibration-some-turns-unmapped"));
		assert.equal(report.calibration.singleCalibrationCoefficientPublished, false);
	});

	it("keeps ACP cumulative usage out of single-step calibration and resolves opening/last turn roles explicitly", () => {
		const priced = pricedModelId();
		const chat = baseChat({
			id: "chat_roles_alpha",
			messages: [
				userMessage("m_user", T0, "x".repeat(200)),
				assistantMessage("m_open", T0 + 1_000, [
					{ type: "text", text: "opening reply" },
				]),
				assistantMessage("m_probe_call", T0 + 2_000, [
					{
						type: "toolCall",
						id: "call_probe_done",
						name: "probe_done",
						arguments: {},
					},
				]),
				{
					id: "r_probe_done",
					role: "toolResult",
					toolCallId: "call_probe_done",
					toolName: "probe_done",
					content: [],
					details: { ok: true },
					isError: false,
					timestamp: T0 + 3_000,
				} as unknown as LhMessage,
				assistantMessage("m_teacher", T0 + 4_000, [
					{ type: "text", text: "teaching reply" },
				]),
				{
					id: "m_summary",
					role: "custom",
					customType: "compaction",
					content: "summary text",
					display: false,
					details: {
						firstKeptMessageId: "m_teacher",
						tokensBefore: 100,
						model: priced,
						at: iso(T0 + 5_000),
					},
					timestamp: T0 + 5_000,
				} as unknown as LhMessage,
			],
			turns: [
				{
					id: "turn_open",
					messageId: "m_open",
					at: iso(T0 + 1_000),
					model: priced,
					steps: [usage({ inputTokens: 100, outputTokens: 10 })],
				},
				{
					id: "turn_probe",
					messageId: "m_probe_call",
					at: iso(T0 + 2_000),
					model: priced,
					steps: [usage({ inputTokens: 110, outputTokens: 10 })],
				},
				{
					id: "turn_teacher",
					messageId: "m_teacher",
					at: iso(T0 + 4_000),
					model: priced,
					steps: [usage({ inputTokens: 120, outputTokens: 10 })],
				},
				{
					id: "turn_summary",
					messageId: "m_summary",
					at: iso(T0 + 5_000),
					model: priced,
					steps: [usage({ inputTokens: 50, outputTokens: 5 })],
				},
				{
					id: "turn_acp",
					messageId: "m_teacher",
					at: iso(T0 + 6_000),
					model: "antigravity:secret_acp_model",
					steps: [
						usage({
							inputTokens: 900,
							outputTokens: 30,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
						}),
					],
				},
				{
					id: "turn_unmatched",
					messageId: "m_missing_response",
					at: iso(T0 + 7_000),
					model: priced,
					steps: [usage({ inputTokens: 40, outputTokens: 4 })],
				},
			],
		});
		const report = buildContextCostReport({
			records: [chat],
			price: PRICER,
			jobsProvided: false,
		});

		const group = (role: string, channel: string) =>
			report.groups.find((entry) => entry.role === role && entry.channel === channel);
		assert.equal(group("prober", "api")?.turns, 2, "opening and probe_done turns stay prober");
		assert.equal(group("teacher", "api")?.turns, 1, "post-seam turn is teacher");
		assert.equal(group("summarizer", "api")?.turns, 1);
		assert.equal(group("unknown", "api")?.turns, 1, "unmatched turn is explicit unknown");
		const acp = group("teacher", "acp");
		assert.equal(acp?.turns, 1);
		assert.equal(acp?.calls, 1);
		assert.equal(acp?.tokens.inputTokens.sum, 900, "ACP cumulative usage stays in spend totals");
		assert.equal(report.calibration.missing["acp-cumulative-usage-not-window"], 1);
		assert.equal(report.calibration.missing["response-message-not-found"], 1);
		assert.ok(report.missing.includes("some-turn-role-unresolved"));
		assert.equal(report.calibration.sampleCount, 3);
		assert.ok(
			report.calibration.byRole.every((entry) =>
				entry.role === "prober" || entry.role === "teacher",
			),
		);
	});
});

describe("Phase 1 offline cost CLI", () => {
	it("parses explicit source/jobs arguments and rejects invalid input with fixed codes", () => {
		assert.deepEqual(
			parseArgs(["--source", "chats", "--jobs", "jobs"]),
			{
				mode: "cost",
				source: "chats",
				jobs: "jobs",
				maxFiles: 500,
				maxBytes: 32 * 1024 * 1024,
			},
		);
		assert.deepEqual(parseArgs(["--help"]), { mode: "help" });
		assert.throws(
			() => parseArgs([]),
			(error: unknown) =>
				error instanceof ContextCostCliError && error.code === "source-required",
		);
		assert.throws(
			() => parseArgs(["--source", "chats", "--source", "other"]),
			(error: unknown) =>
				error instanceof ContextCostCliError && error.code === "duplicate-argument",
		);
		assert.throws(
			() => parseArgs(["--source", "chats", "--max-files", "0"]),
			(error: unknown) =>
				error instanceof ContextCostCliError && error.code === "invalid-integer",
		);
		assert.throws(
			() => parseArgs(["--source", "chats", "--unknown", "x"]),
			(error: unknown) =>
				error instanceof ContextCostCliError && error.code === "unknown-argument",
		);
	});

	it("counts job source skips and bounds with the shared read-only scanner", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-context-jobs-scan-"));
		try {
			fs.writeFileSync(path.join(root, "job_good.json"), JSON.stringify({ id: "job_good", kind: "demo" }));
			fs.mkdirSync(path.join(root, "subdir.json"));
			fs.writeFileSync(path.join(root, "bad name.json"), "{}");
			fs.writeFileSync(path.join(root, "notes.txt"), "{}");
			fs.writeFileSync(path.join(root, "job_broken.json"), "{");
			fs.writeFileSync(path.join(root, "job_record.json"), "{}");
			fs.symlinkSync(
				path.join(root, "job_good.json"),
				path.join(root, "job_link.json"),
			);

			const scanned = readJobSource(root);
			assert.equal(scanned.jobs.length, 1);
			assert.equal(scanned.stats.entries, 7);
			assert.equal(scanned.stats.jsonCandidates, 4);
			assert.equal(scanned.stats.ignoredNonJson, 1);
			assert.equal(scanned.stats.filesRead, 1);
			assert.equal(scanned.stats.skipped.notRegular, 1);
			assert.equal(scanned.stats.skipped.invalidName, 1);
			assert.equal(scanned.stats.skipped.malformedJson, 1);
			assert.equal(scanned.stats.skipped.malformedRecord, 1);
			assert.equal(scanned.stats.skipped.symlink, 1);

			const truncated = readJobSource(root, { maxFiles: 1 });
			assert.equal(truncated.jobs.length, 1);
			assert.equal(truncated.stats.skipped.truncated, 1);

			const sizeDir = path.join(root, "size");
			fs.mkdirSync(sizeDir);
			fs.writeFileSync(path.join(sizeDir, "job_big.json"), "{\"id\":1}");
			const sized = readJobSource(sizeDir, { maxBytes: 4 });
			assert.equal(sized.jobs.length, 0);
			assert.equal(sized.stats.skipped.tooLarge, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reads explicit chats/jobs read-only, sanitizes output and reports fixed errors", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-context-cost-"));
		try {
			const isolatedRoot = path.join(root, "isolated");
			const chatsDir = path.join(root, "secret_chats_dir");
			const jobsDir = path.join(root, "secret_jobs_dir");
			fs.mkdirSync(isolatedRoot, { recursive: true });
			fs.mkdirSync(chatsDir, { recursive: true });
			fs.mkdirSync(jobsDir, { recursive: true });
			fs.writeFileSync(path.join(isolatedRoot, "auth.json"), "{}");
			const priced = pricedModelId();
			const chat: ChatRecord = baseChat({
				id: "chat_cli_secret",
				title: "CLI_SECRET_TITLE",
				messages: [
					userMessage("m_cli_u", T0, "CLI_SECRET_USER_TEXT"),
					assistantMessage("m_cli_a", T0 + 1_000, [
						{ type: "text", text: "CLI_SECRET_ASSISTANT_TEXT" },
					]),
				],
				turns: [
					{
						id: "turn_cli",
						messageId: "m_cli_a",
						at: iso(T0 + 1_000),
						model: priced,
						steps: [usage({ inputTokens: 100, outputTokens: 20 })],
					},
				],
			});
			fs.writeFileSync(
				path.join(chatsDir, "chat_cli_secret.json"),
				JSON.stringify(chat),
			);
			fs.writeFileSync(
				path.join(chatsDir, "ignored.txt"),
				"not json",
			);
			fs.writeFileSync(
				path.join(chatsDir, "chat_bad.json"),
				"{broken",
			);
			fs.symlinkSync(
				path.join(chatsDir, "chat_cli_secret.json"),
				path.join(chatsDir, "chat_link.json"),
			);
			const job: JobRecord = {
				id: "job_cli_secret",
				kind: "demo",
				chatId: "chat_cli_secret",
				toolCallId: "call_cli_secret",
				status: "done",
				activity: "done",
				createdAt: iso(T0),
				updatedAt: iso(T0),
				usage: {
					model: priced,
					inputTokens: 50,
					outputTokens: 5,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					cacheWrite1hTokens: 0,
					reasoningTokens: 0,
					steps: 1,
					calls: [usage({ inputTokens: 50, outputTokens: 5 })],
				},
			};
			fs.writeFileSync(
				path.join(jobsDir, "job_cli_secret.json"),
				JSON.stringify(job),
			);
			fs.symlinkSync(
				path.join(jobsDir, "job_cli_secret.json"),
				path.join(jobsDir, "job_link.json"),
			);
			const beforeChats = snapshotDir(chatsDir);
			const beforeJobs = snapshotDir(jobsDir);

			const withJobs = runCli(
				["--source", chatsDir, "--jobs", jobsDir],
				repoRoot,
				isolatedRoot,
			);
			assert.equal(withJobs.status, 0, withJobs.stderr);
			const parsed = JSON.parse(withJobs.stdout) as Record<string, unknown>;
			const source = parsed.source as {
				chats: { filesRead: number; skipped: { symlink: number; malformedJson: number } };
				jobs: { provided: boolean; state: string; stats: { filesRead: number; skipped: { symlink: number } } };
			};
			assert.equal(source.chats.filesRead, 1);
			assert.equal(source.chats.skipped.symlink, 1);
			assert.equal(source.chats.skipped.malformedJson, 1);
			assert.equal(source.jobs.provided, true);
			assert.equal(source.jobs.state, "included");
			assert.equal(source.jobs.stats.filesRead, 1);
			assert.equal(source.jobs.stats.skipped.symlink, 1);
			const coverage = parsed.coverage as { chats: number; jobs: number; turns: number };
			assert.equal(coverage.chats, 1);
			assert.equal(coverage.jobs, 1);
			assert.equal(coverage.turns, 1);
			for (const secret of [
				"CLI_SECRET",
				"chat_cli_secret",
				"job_cli_secret",
				priced,
				root,
				chatsDir,
				jobsDir,
				scriptPath,
			]) {
				assert.doesNotMatch(
					withJobs.stdout,
					new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
				);
			}
			assert.deepEqual(snapshotDir(chatsDir), beforeChats);
			assert.deepEqual(snapshotDir(jobsDir), beforeJobs);

			const withoutJobs = runCli(
				["--source", chatsDir],
				repoRoot,
				isolatedRoot,
			);
			assert.equal(withoutJobs.status, 0, withoutJobs.stderr);
			const withoutParsed = JSON.parse(withoutJobs.stdout) as {
				source: { jobs: { provided: boolean; state: string } };
				missing: string[];
			};
			assert.equal(withoutParsed.source.jobs.provided, false);
			assert.equal(withoutParsed.source.jobs.state, "not-provided");
			assert.ok(
				withoutParsed.missing.includes("background-jobs-source-not-provided"),
			);

			const missingSource = runCli(
				["--source", path.join(root, "no_such_chats")],
				repoRoot,
				isolatedRoot,
			);
			assert.equal(missingSource.status, 1);
			assert.equal(missingSource.stderr, "context-cost: source-unavailable\n");
			assert.doesNotMatch(missingSource.stderr, new RegExp(root));

			const missingJobs = runCli(
				[
					"--source",
					chatsDir,
					"--jobs",
					path.join(root, "no_such_jobs"),
				],
				repoRoot,
				isolatedRoot,
			);
			assert.equal(missingJobs.status, 1);
			assert.equal(missingJobs.stderr, "context-cost: jobs-unavailable\n");
			assert.doesNotMatch(missingJobs.stderr, new RegExp(root));

			const symlinkJobs = path.join(root, "jobs_link");
			fs.symlinkSync(jobsDir, symlinkJobs);
			assert.throws(
				() => readJobSource(symlinkJobs),
				(error: unknown) =>
					error instanceof ContextCostCliError && error.code === "jobs-symlink",
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
