/**
 * Phase 0 context-quality baseline — synthetic-only coverage for the frozen
 * 62-scenario registry, deterministic as-of replay, future-information
 * isolation, actual-usage folding, 24h/7d model-effectiveness summaries,
 * read-only source loading and the sanitized CLI contract.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { CURRENT_CHAT_VERSION } from "../src/core/contracts.ts";
import type {
	CallUsage,
	ChatRecord,
	EpistemicEvent,
	SideChatThread,
} from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	buildPhase0BaselineReport,
	CONTEXT_BASELINE_VERSION_MANIFEST,
	CONTEXT_QUALITY_CATEGORY_EXPECTATIONS,
	CONTEXT_QUALITY_DIMENSIONS,
	emptyContextSourceStats,
	projectReplaySnapshot,
	replayChatRecord,
	summarizeActualUsage,
	summarizeContextScenarios,
	summarizeModelEffectivenessBaseline,
} from "../src/core/context-replay.ts";
import {
	ContextReplayCliError,
	parseArgs,
	readChatSource,
	readRegularFileNoFollow,
} from "../scripts/context-replay.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const SECOND = 1000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = path.join(repoRoot, "scripts", "context-replay.ts");
const tsxLoader = fileURLToPath(import.meta.resolve("tsx"));
const fixturePath = path.join(
	repoRoot,
	"tests",
	"fixtures",
	"context-quality-scenarios.json",
);

const baseAssistantUsage: AssistantMessage["usage"] = {
	input: 100,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function usage(overrides: Partial<CallUsage> = {}): CallUsage {
	return {
		inputTokens: 100,
		outputTokens: 20,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		...overrides,
	};
}

function userMessage(
	id: string,
	timestamp: number | undefined,
	content: string,
): LhMessage {
	return {
		id,
		role: "user",
		content,
		...(timestamp === undefined ? {} : { timestamp }),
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
		provider: "fixture-provider",
		model: "fixture-model",
		usage: baseAssistantUsage,
		stopReason: content.some((block) => block.type === "toolCall")
			? "toolUse"
			: "stop",
		timestamp,
		...extra,
	} as unknown as LhMessage;
}

function simpleChat(overrides: Partial<ChatRecord> = {}): ChatRecord {
	return {
		id: "chat_fixture_simple",
		title: "SECRET_TITLE_SHOULD_NOT_BE_REPORTED",
		createdAt: iso(T0),
		updatedAt: iso(T0 + 10 * SECOND),
		kind: "teach",
		messages: [
			userMessage("m_user", T0, "SECRET_RAW_TEXT_SHOULD_NOT_BE_REPORTED"),
			assistantMessage("m_assistant", T0 + SECOND, [
				{ type: "text", text: "SECRET_ASSISTANT_TEXT_SHOULD_NOT_BE_REPORTED" },
			]),
		],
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

describe("Phase 0 scenario registry", () => {
	it("freezes all 62 scenarios, 15 categories and 12 dimensions without echoing content", () => {
		const raw = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as unknown;
		const report = summarizeContextScenarios(raw);
		assert.equal(report.scenarioCount, 62);
		assert.equal(report.expectedScenarioCount, 62);
		assert.equal(report.invalidScenarioCount, 0);
		assert.equal(report.duplicateIdCount, 0);
		assert.equal(report.unknownCategoryCount, 0);
		assert.equal(report.allScenariosValid, true);
		assert.equal(report.expectedCountsMatch, true);
		assert.equal(report.sourceCounts.synthetic, 62);
		assert.equal(report.sourceCounts.real_history, 0);
		assert.equal(report.dimensionsCovered, 12);
		assert.equal(report.allDimensionsCovered, true);
		assert.ok(report.missing.includes("real-history-scenarios"));
		for (const { category, expected } of CONTEXT_QUALITY_CATEGORY_EXPECTATIONS) {
			assert.deepEqual(report.categories[category], {
				expected,
				observed: expected,
				matched: true,
			});
		}
		for (const dimension of CONTEXT_QUALITY_DIMENSIONS) {
			assert.ok(report.dimensions[dimension] > 0, dimension);
		}
		assert.equal(report.blindReviewProtocol.dimensions.length, 12);
		assert.equal(report.blindReviewProtocol.hidden.strategyLabels, true);
		assert.equal(report.blindReviewProtocol.hidden.order, true);
		assert.equal(report.blindReviewProtocol.realModelQualityConclusion, "not-established");

		const serialized = JSON.stringify(report);
		assert.doesNotMatch(serialized, /zero-fraction/);
		assert.doesNotMatch(serialized, /披萨|通分/);
	});

	it("counts malformed scenarios without leaking their ids or text", () => {
		const report = summarizeContextScenarios([
			{
				id: "SECRET_SCENARIO_ID",
				category: "零基础",
				source: "synthetic",
				snapshot: ["SECRET_SNAPSHOT"],
				checkpoints: [],
				dimensions: ["正确", "未知维度"],
			},
		]);
		assert.equal(report.scenarioCount, 1);
		assert.equal(report.invalidScenarioCount, 1);
		assert.equal(report.allScenariosValid, false);
		assert.ok(report.missing.includes("expected-62-scenarios"));
		assert.ok(report.missing.includes("invalid-scenarios"));
		const serialized = JSON.stringify(report);
		assert.doesNotMatch(serialized, /SECRET_SCENARIO_ID|SECRET_SNAPSHOT|未知维度/);
	});
});

describe("as-of-message deterministic replay", () => {
	function sideChatRecord(): ChatRecord {
		return simpleChat({
			id: "chat_SECRET_REPLAY_ID",
			messages: [
				userMessage("m1", T0, "SECRET_PAST"),
				assistantMessage("m2", T0 + SECOND, [
					{ type: "text", text: "SECRET_REPLY" },
				]),
				userMessage("m3", T0 + 2 * SECOND, "SECRET_FUTURE"),
			],
			sideChats: [
				{
					id: "side_secret_thread",
					open: false,
					createdAt: iso(T0),
					anchor: {
						messageId: "m2",
						partId: "m2-t1",
						blockIndex: 0,
						blockText: "SECRET_REPLY",
					},
					messages: [
						{
							id: "sm1",
							role: "user",
							text: "SECRET_SIDE_PAST",
							at: iso(T0 + 500),
						},
						{
							id: "sm2",
							role: "assistant",
							text: "SECRET_SIDE_FUTURE",
							at: iso(T0 + 1500),
						},
					],
				},
			],
		});
	}

	it("never exposes later messages or side-chat entries in earlier snapshots", () => {
		const record = sideChatRecord();
		const before = replayChatRecord(record);
		assert.equal(before.projectionValid, true);
		assert.equal(before.snapshots.length, 3);
		assert.equal(before.snapshots[0]?.messageCount, 1);
		assert.equal(before.snapshots[0]?.sideMessageCount, 0);
		assert.equal(before.snapshots[1]?.messageCount, 2);
		assert.equal(before.snapshots[1]?.sideMessageCount, 1);
		assert.equal(before.snapshots[2]?.sideMessageCount, 2);
		assert.ok(before.futureSideMessagesDropped > 0);

		const mutatedFuture = structuredClone(record);
		(mutatedFuture.messages[2] as unknown as { content: string }).content =
			"MUTATED_FUTURE";
		mutatedFuture.sideChats![0]!.messages[1]!.text =
			"MUTATED_SIDE_FUTURE";
		mutatedFuture.updatedAt = iso(T0 + 999 * SECOND);
		mutatedFuture.title = "MUTATED_FUTURE_TITLE";
		mutatedFuture.settings = { teachingPace: "deep" };
		mutatedFuture.sideChats![0]!.open = true;
		mutatedFuture.sideChats!.push({
			id: "side_future_thread",
			open: true,
			createdAt: iso(T0 + 5 * SECOND),
			anchor: {
				messageId: "m2",
				partId: "m2-t1",
				blockIndex: 0,
				blockText: "SECRET_REPLY",
			},
			messages: [
				{
					id: "sm_future",
					role: "user",
					text: "SECRET_LATE_THREAD",
					at: iso(T0 + 5 * SECOND),
				},
			],
		});
		const afterFutureMutation = replayChatRecord(mutatedFuture);
		assert.equal(
			before.snapshots[0]?.digest,
			afterFutureMutation.snapshots[0]?.digest,
		);
		assert.equal(
			before.snapshots[1]?.digest,
			afterFutureMutation.snapshots[1]?.digest,
		);
		assert.notEqual(
			before.snapshots[2]?.digest,
			afterFutureMutation.snapshots[2]?.digest,
		);

		const mutatedPast = structuredClone(record);
		(mutatedPast.messages[0] as unknown as { content: string }).content =
			"MUTATED_PAST";
		const afterPastMutation = replayChatRecord(mutatedPast);
		assert.notEqual(
			before.snapshots[0]?.digest,
			afterPastMutation.snapshots[0]?.digest,
		);
	});

	it("filters malformed side chats instead of backfilling raw record threads", () => {
		const record = sideChatRecord();
		record.sideChats!.unshift({
			id: "SECRET_MALFORMED_THREAD",
			messages: "SECRET_MALFORMED_MESSAGES",
		} as unknown as SideChatThread);
		record.sideChats!.push({
			id: "SECRET_LATE_THREAD_ID",
			open: true,
			createdAt: iso(T0 + 9 * SECOND),
			anchor: {
				messageId: "m2",
				partId: "m2-t1",
				blockIndex: 0,
				blockText: "SECRET_REPLY",
			},
			messages: [
				{
					id: "late",
					role: "user",
					text: "SECRET_LATE_THREAD_TEXT",
					at: iso(T0 + 9 * SECOND),
				},
			],
		});
		const projection = projectReplaySnapshot(record, 1);
		assert.ok(projection.missing.includes("side-chats-invalid"));
		assert.equal(projection.snapshotRecord.sideChats?.length, 1);
		const serialized = JSON.stringify(projection.snapshotRecord);
		assert.doesNotMatch(
			serialized,
			/SECRET_MALFORMED_THREAD|SECRET_MALFORMED_MESSAGES|SECRET_LATE_THREAD/,
		);

		const nonArray = structuredClone(record) as unknown as Record<string, unknown>;
		nonArray.sideChats = {
			SECRET_RAW_SIDE: "SECRET_RAW_SIDE_TEXT",
		};
		const empty = projectReplaySnapshot(nonArray as unknown as ChatRecord, 1);
		assert.ok(empty.missing.includes("side-chats-invalid"));
		assert.deepEqual(empty.snapshotRecord.sideChats, []);
		assert.doesNotMatch(
			JSON.stringify(empty.snapshotRecord),
			/SECRET_RAW_SIDE/,
		);
	});

	it("omits undated final metadata and rejects missing thread timestamps and out-of-range indices", () => {
		const record = sideChatRecord();
		record.title = "SECRET_FINAL_TITLE";
		record.settings = { teachingPace: "deep" };
		const projection = projectReplaySnapshot(record, 1);
		assert.equal(projection.snapshotRecord.title, "");
		assert.equal("settings" in projection.snapshotRecord, false);
		assert.equal("open" in projection.snapshotRecord.sideChats![0]!, false);
		assert.ok(projection.missing.includes("title-undated"));
		assert.ok(projection.missing.includes("settings-undated"));
		assert.ok(projection.missing.includes("side-thread-open-undated"));
		assert.doesNotMatch(JSON.stringify(projection.snapshotRecord), /SECRET_FINAL_TITLE|deep/);

		const mutated = structuredClone(record);
		mutated.title = "SECRET_MUTATED_TITLE";
		mutated.settings = { thinkingLevel: "high" };
		mutated.sideChats![0]!.open = true;
		mutated.sideChats![0]!.contextSnapshot = [
			{
				id: "legacy",
				role: "user",
				text: "SECRET_LEGACY_SNAPSHOT",
				at: iso(T0),
			},
		];
		assert.equal(
			JSON.stringify(projectReplaySnapshot(record, 1).snapshotRecord),
			JSON.stringify(projectReplaySnapshot(mutated, 1).snapshotRecord),
		);

		const missingThreadTimestamp = sideChatRecord();
		delete (missingThreadTimestamp.sideChats![0] as unknown as { createdAt?: string }).createdAt;
		const noTimestamp = projectReplaySnapshot(missingThreadTimestamp, 1);
		assert.ok(noTimestamp.missing.includes("side-thread-timestamp"));
		assert.equal(noTimestamp.snapshotRecord.sideChats?.length, 0);

		const negative = projectReplaySnapshot(record, -1);
		assert.equal(negative.snapshotRecord.messages.length, 0);
		assert.ok(negative.missing.includes("message-index-out-of-range"));
		const high = projectReplaySnapshot(record, 99);
		assert.equal(high.snapshotRecord.messages.length, 3);
		assert.ok(high.missing.includes("message-index-out-of-range"));
		const notInteger = projectReplaySnapshot(record, Number.NaN);
		assert.equal(notInteger.snapshotRecord.messages.length, 0);
		assert.ok(notInteger.missing.includes("message-index-out-of-range"));
	});

	it("marks missing timestamps, excludes unsafe side entries and rejects malformed projections", () => {
		const missingTimestamps = sideChatRecord();
		delete (missingTimestamps.messages[0] as unknown as { timestamp?: number }).timestamp;
		missingTimestamps.sideChats![0]!.messages[0]!.at = "";
		const result = replayChatRecord(missingTimestamps);
		assert.ok(result.missing.includes("message-timestamp"));
		assert.ok(result.missing.includes("side-message-timestamp"));
		assert.ok(result.sideMessagesMissingTimestamp > 0);

		const duplicateIds = simpleChat({
			messages: [
				userMessage("same", T0, "first"),
				userMessage("same", T0 + SECOND, "second"),
			],
		});
		const invalid = replayChatRecord(duplicateIds);
		assert.equal(invalid.projectionValid, false);
		assert.ok(invalid.missing.includes("projection-invalid"));

		const empty = replayChatRecord(simpleChat({ messages: [] }));
		assert.equal(empty.projectionValid, false);
		assert.ok(empty.missing.includes("empty-messages"));
	});
});

describe("actual usage baseline", () => {
	it("sums reported provider fields and preserves missing fields as unknown", () => {
		const record: ChatRecord = simpleChat({
			turns: [
				{
					id: "turn_1",
					messageId: "m_assistant",
					at: iso(T0),
					model: "fixture-provider:fixture-model",
					steps: [
						usage({
							inputTokens: 100,
							outputTokens: 20,
							cacheReadTokens: undefined,
							cacheWriteTokens: 5,
							cacheWrite1hTokens: 1,
							reasoningTokens: undefined,
						}),
						usage({
							inputTokens: 50,
							outputTokens: 10,
							cacheReadTokens: 3,
							cacheWriteTokens: 0,
							cacheWrite1hTokens: 0,
							reasoningTokens: 7,
						}),
					],
				},
			],
			extractions: [
				{
					startedAt: T0,
					at: iso(T0),
					durationMs: 50,
					stages: {
						extractor: {
							model: "fixture-provider:fixture-model",
							steps: [usage({ inputTokens: 40, outputTokens: undefined })],
						},
						auditor: {
							model: "fixture-provider:fixture-model",
							steps: [usage({ inputTokens: 10, outputTokens: 5 })],
						},
					},
				},
			],
		});
		const summary = summarizeActualUsage([record, simpleChat({ turns: [] })]);
		assert.equal(summary.conversation.turns, 1);
		assert.equal(summary.conversation.calls, 2);
		assert.deepEqual(summary.conversation.fields.inputTokens, {
			state: "observed",
			reported: 2,
			missing: 0,
			sum: 150,
		});
		assert.deepEqual(summary.conversation.fields.outputTokens, {
			state: "observed",
			reported: 2,
			missing: 0,
			sum: 30,
		});
		assert.deepEqual(summary.conversation.fields.cacheReadTokens, {
			state: "observed",
			reported: 1,
			missing: 1,
			sum: 3,
		});
		assert.equal(summary.conversation.fields.cacheWriteTokens.sum, 5);
		assert.deepEqual(summary.conversation.fields.cacheWrite1hTokens, {
			state: "observed",
			reported: 2,
			missing: 0,
			sum: 1,
		});
		assert.equal(summary.conversation.fields.reasoningTokens.sum, 7);
		assert.equal(summary.conversation.fields.reasoningTokens.missing, 1);
		assert.equal(summary.conversation.callsMissingInputOrOutput, 0);
		assert.equal(summary.extraction.runs, 1);
		assert.equal(summary.extraction.calls, 2);
		assert.equal(summary.extraction.fields.inputTokens.sum, 50);
		assert.deepEqual(summary.extraction.fields.outputTokens, {
			state: "observed",
			reported: 1,
			missing: 1,
			sum: 5,
		});
		assert.equal(summary.coverage.chatsWithConversationUsage, 1);
		assert.equal(summary.coverage.chatsWithoutConversationUsage, 1);
		assert.ok(summary.missing.includes("some-chats-without-usage-log"));

		const noTurns = summarizeActualUsage([simpleChat({ turns: [] })]);
		assert.equal(noTurns.conversation.fields.inputTokens.state, "no-denominator");
		assert.equal(noTurns.conversation.fields.inputTokens.sum, null);
		assert.ok(noTurns.missing.includes("conversation-usage-log"));

		const invalidNumbers = summarizeActualUsage([
			simpleChat({
				turns: [
					{
						id: "turn_invalid",
						messageId: "m_assistant",
						at: iso(T0),
						model: "fixture-provider:fixture-model",
						steps: [usage({ inputTokens: -1, outputTokens: Number.NaN })],
					},
				],
			}),
		]);
		assert.equal(invalidNumbers.conversation.fields.inputTokens.state, "missing");
		assert.equal(invalidNumbers.conversation.fields.inputTokens.sum, null);
		assert.equal(invalidNumbers.conversation.fields.outputTokens.state, "missing");
		assert.equal(invalidNumbers.conversation.callsMissingInputOrOutput, 1);
	});
});

describe("model-effectiveness 24h/7d observational baseline", () => {
	function followUpFixture(): {
		record: ChatRecord;
		events: EpistemicEvent[];
	} {
		const record: ChatRecord = simpleChat({
			id: "chat_eff_phase0",
			learningContext: {
				courseId: "course_phase0_secret",
				targetNodeIds: ["node_phase0_secret"],
			},
			messages: [
				userMessage("u0", T0 - SECOND, "learn"),
				assistantMessage("pose", T0, [
					{
						type: "toolCall",
						id: "call_quiz_phase0",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "node_phase0_secret",
							question: "SECRET_QUIZ_QUESTION",
							options: [
								{ label: "Right", value: "right" },
								{ label: "Wrong", value: "wrong" },
							],
							correctAnswer: "right",
							explanation: "SECRET_QUIZ_EXPLANATION",
						},
					},
				]),
				{
					id: "answer",
					role: "toolResult",
					toolCallId: "call_quiz_phase0",
					toolName: "quiz",
					content: [],
					details: {
						kind: "quiz",
						tool: "quiz",
						questionType: "check",
						questionText: "SECRET_QUIZ_QUESTION",
						dontKnow: false,
						options: [],
						answers: [{ index: 1, label: "Right", value: "right" }],
						correct: true,
						confidence: 90,
						answeredAt: iso(T0 + SECOND),
					},
					isError: false,
					timestamp: T0 + SECOND,
				} as unknown as LhMessage,
			],
		});
		const eventBase = {
			tierEvaluated: 1 as const,
			directAttempt: true,
			hintRung: 0 as const,
		};
		const events: EpistemicEvent[] = [
			{
				...eventBase,
				eventId: `${record.id}:call_quiz_phase0:node_phase0_secret`,
				timestamp: iso(T0 + SECOND),
				courseId: "course_phase0_secret",
				sourceKind: "teach_check",
				nodeId: "node_phase0_secret",
				status: "demonstrated",
				confidence: 0.9,
			},
			{
				...eventBase,
				eventId: "chat_eff_follow:follow24:node_phase0_secret",
				timestamp: iso(T0 + 2 * DAY),
				courseId: "course_phase0_secret",
				sourceKind: "teach_check",
				nodeId: "node_phase0_secret",
				status: "demonstrated",
			},
			{
				...eventBase,
				eventId: "chat_eff_follow:follow7d:node_phase0_secret",
				timestamp: iso(T0 + 8 * DAY),
				courseId: "course_phase0_secret",
				sourceKind: "teach_check",
				nodeId: "node_phase0_secret",
				status: "demonstrated",
			},
		];
		return { record, events };
	}

	it("reuses model-effectiveness follow-up windows and strips group identifiers", () => {
		const { record, events } = followUpFixture();
		const summary = summarizeModelEffectivenessBaseline({
			records: [record],
			events,
			missingInputs: [],
		});
		assert.equal(summary.followUpWindowMs.h24, 24 * HOUR);
		assert.equal(summary.followUpWindowMs.d7, 7 * DAY);
		assert.equal(summary.roles.teacher.followUp24h.state, "observed");
		assert.equal(summary.roles.teacher.followUp24h.numerator, 1);
		assert.equal(summary.roles.teacher.followUp24h.denominator, 1);
		assert.equal(summary.roles.teacher.followUp7d.state, "observed");
		assert.equal(summary.roles.teacher.followUp7d.numerator, 1);
		assert.equal(summary.roles.teacher.followUp7d.denominator, 1);
		assert.equal(summary.realModelQualityConclusion, "not-established");
		const serialized = JSON.stringify(summary);
		assert.doesNotMatch(
			serialized,
			/chat_eff_phase0|course_phase0_secret|node_phase0_secret|fixture-provider|fixture-model|SECRET_QUIZ/,
		);
	});

	it("marks absent ledger evidence instead of fabricating follow-up observations", () => {
		const { record } = followUpFixture();
		const summary = summarizeModelEffectivenessBaseline({ records: [record] });
		assert.ok(summary.missing.includes("epistemic-ledger"));
		assert.equal(summary.roles.teacher.followUp24h.state, "no-denominator");
		assert.equal(summary.roles.teacher.followUp7d.state, "no-denominator");
	});
});

describe("Phase 0 baseline assembly and CLI", () => {
	it("combines scenarios, replay, usage, model-effectiveness and protocol without raw data", () => {
		const raw = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as unknown;
		const record = simpleChat({
			id: "chat_SECRET_BASELINE_ID",
			learningContext: { courseId: "course_SECRET_BASELINE" },
			turns: [
				{
					id: "turn_baseline",
					messageId: "m_assistant",
					at: iso(T0 + SECOND),
					model: "secret-provider:secret-model",
					steps: [usage({ inputTokens: 321, outputTokens: 45 })],
				},
			],
		});
		const report = buildPhase0BaselineReport({
			scenarios: raw,
			records: [record],
			source: { ...emptyContextSourceStats(), entries: 1, jsonCandidates: 1, filesRead: 1 },
		});
		assert.equal(report.kind, "phase0-context-baseline");
		assert.equal(report.baselineVersion, "phase0-v1");
		assert.equal(report.versionManifest.baselineLock, "f9b695d9");
		assert.equal(report.versionManifest.chatSchemaVersion, CURRENT_CHAT_VERSION);
		assert.equal(
			report.versionManifest.blindReviewProtocolVersion,
			CONTEXT_BASELINE_VERSION_MANIFEST.blindReviewProtocolVersion,
		);
		assert.equal(report.replay.summary.chats, 1);
		assert.equal(report.replay.summary.snapshots, 2);
		assert.equal(report.actualUsage.conversation.fields.inputTokens.sum, 321);
		assert.equal(report.modelEffectiveness.realModelQualityConclusion, "not-established");
		assert.ok(report.modelEffectiveness.missing.includes("epistemic-ledger"));
		assert.ok(report.modelEffectiveness.missing.includes("practice-timing"));
		assert.ok(report.missing.includes("real-history-scenarios"));
		assert.equal(report.checks.noRealModelQualityConclusion, true);
		const serialized = JSON.stringify(report);
		assert.doesNotMatch(
			serialized,
			/chat_SECRET_BASELINE_ID|course_SECRET_BASELINE|secret-provider|secret-model|SECRET_TITLE|SECRET_RAW_TEXT|SECRET_ASSISTANT_TEXT/,
		);
		assert.doesNotMatch(serialized, /[a-f0-9]{32,}/i);
	});

	it("reads an explicit source read-only, rejects symlinks, skips bad files and emits stable sanitized JSON", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-replay-test-"));
		try {
			const sourceDir = path.join(root, "source");
			const cwdDir = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(sourceDir);
			fs.mkdirSync(cwdDir);
			fs.mkdirSync(isolated);
			const outsideSecretPath = path.join(root, "outside-secret.txt");
			fs.writeFileSync(outsideSecretPath, "SECRET_SYMLINK_TARGET_CONTENT\n");

			const secretChat = simpleChat({
				id: "chat_SECRET_CHAT_ID",
				title: "SECRET_TITLE",
				learningContext: {
					courseId: "course_SECRET_COURSE",
					targetNodeIds: ["node_SECRET_ID"],
				},
				messages: [
					userMessage(
						"m_secret_user",
						T0,
						"SECRET_RAW_TEXT_SHOULD_NOT_BE_REPORTED",
					),
					assistantMessage(
						"m_secret_assistant",
						T0 + SECOND,
						[{ type: "text", text: "SECRET_ASSISTANT_TEXT" }],
						{ provider: "secret-provider", model: "secret-model" },
					),
				],
				turns: [
					{
						id: "turn_secret",
						messageId: "m_secret_assistant",
						at: iso(T0 + SECOND),
						model: "secret-provider:secret-model",
						steps: [usage({ inputTokens: 77, outputTokens: 11 })],
					},
				],
			});
			fs.writeFileSync(
				path.join(sourceDir, "chat_SECRET_CHAT_ID.json"),
				JSON.stringify(secretChat),
			);
			fs.writeFileSync(path.join(sourceDir, "chat_broken.json"), "{");
			fs.writeFileSync(
				path.join(sourceDir, "notes.txt"),
				"SECRET_NON_JSON_CONTENT",
			);
			fs.symlinkSync(
				outsideSecretPath,
				path.join(sourceDir, "chat_link.json"),
			);

			const beforeSource = snapshotDir(sourceDir);
			const beforeOutside = fs.readFileSync(outsideSecretPath, "utf8");
			const beforeOutsideStat = fs.statSync(outsideSecretPath);
			const first = runCli(["replay", "--source", sourceDir], cwdDir, isolated);
			const second = runCli(["replay", "--source", sourceDir], cwdDir, isolated);
			assert.equal(first.status, 0, first.stderr);
			assert.equal(first.stderr, "");
			assert.equal(second.status, 0, second.stderr);
			assert.equal(first.stdout, second.stdout);
			assert.deepEqual(fs.readdirSync(cwdDir), []);
			assert.deepEqual(snapshotDir(sourceDir), beforeSource);
			assert.equal(fs.readFileSync(outsideSecretPath, "utf8"), beforeOutside);
			assert.equal(fs.statSync(outsideSecretPath).mtimeMs, beforeOutsideStat.mtimeMs);

			const report = JSON.parse(first.stdout) as {
				kind: string;
				baselineVersion: string;
				scenarios: { scenarioCount: number; allScenariosValid: boolean };
				replay: {
					source: {
						entries: number;
						jsonCandidates: number;
						filesRead: number;
						ignoredNonJson: number;
						skipped: { symlink: number; malformedJson: number };
					};
				};
				actualUsage: {
					conversation: { fields: { inputTokens: { sum: number } } };
				};
				modelEffectiveness: { realModelQualityConclusion: string };
				checks: { writesPerformed: number; symlinksFollowed: number };
				missing: string[];
			};
			assert.equal(report.kind, "phase0-context-baseline");
			assert.equal(report.baselineVersion, "phase0-v1");
			assert.equal(report.scenarios.scenarioCount, 62);
			assert.equal(report.scenarios.allScenariosValid, true);
			assert.equal(report.replay.source.entries, 4);
			assert.equal(report.replay.source.filesRead, 1);
			assert.equal(report.replay.source.ignoredNonJson, 1);
			assert.equal(report.replay.source.skipped.symlink, 1);
			assert.equal(report.replay.source.skipped.malformedJson, 1);
			assert.equal(report.actualUsage.conversation.fields.inputTokens.sum, 77);
			assert.equal(report.modelEffectiveness.realModelQualityConclusion, "not-established");
			assert.equal(report.checks.writesPerformed, 0);
			assert.equal(report.checks.symlinksFollowed, 0);
			assert.ok(report.missing.includes("symlink-files-rejected"));
			assert.ok(report.missing.includes("malformed-chat-json"));
			assert.ok(report.missing.includes("real-history-scenarios"));

			const forbidden = [
				sourceDir,
				outsideSecretPath,
				"chat_SECRET_CHAT_ID",
				"SECRET_TITLE",
				"SECRET_RAW_TEXT_SHOULD_NOT_BE_REPORTED",
				"SECRET_ASSISTANT_TEXT",
				"secret-provider",
				"secret-model",
				"course_SECRET_COURSE",
				"node_SECRET_ID",
				"SECRET_SYMLINK_TARGET_CONTENT",
				"SECRET_NON_JSON_CONTENT",
				"zero-fraction",
			];
			for (const value of forbidden) {
				assert.equal(first.stdout.includes(value), false, value);
				assert.equal(first.stderr.includes(value), false, value);
			}
			assert.doesNotMatch(first.stdout, /[a-f0-9]{32,}/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("loads CURRENT_CHAT_VERSION and reports source skips plus real usage deterministically", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-replay-version-"));
		try {
			const sourceDir = path.join(root, "source");
			const cwdDir = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(sourceDir);
			fs.mkdirSync(cwdDir);
			fs.mkdirSync(isolated);
			const current = simpleChat({
				id: "chat_current_version",
				version: CURRENT_CHAT_VERSION,
				turns: [
					{
						id: "turn_current",
						messageId: "m_assistant",
						at: iso(T0 + SECOND),
						model: "provider:model",
						steps: [
							usage({
								inputTokens: 88,
								outputTokens: 9,
								cacheReadTokens: undefined,
							}),
						],
					},
				],
			});
			const future = simpleChat({
				id: "chat_future_version",
				version: CURRENT_CHAT_VERSION + 1,
			});
			const badVersion = simpleChat({ id: "chat_bad_version" }) as unknown as Record<
				string,
				unknown
			>;
			badVersion.version = "3";
			fs.writeFileSync(
				path.join(sourceDir, "chat_current_version.json"),
				JSON.stringify(current),
			);
			fs.writeFileSync(
				path.join(sourceDir, "chat_future_version.json"),
				JSON.stringify(future),
			);
			fs.writeFileSync(
				path.join(sourceDir, "chat_bad_version.json"),
				JSON.stringify(badVersion),
			);
			const run = runCli(
				["replay", "--source", sourceDir],
				cwdDir,
				isolated,
			);
			assert.equal(run.status, 0, run.stderr);
			const report = JSON.parse(run.stdout) as {
				versionManifest: {
					baselineLock: string;
					chatSchemaVersion: number;
				};
				replay: {
					source: {
						entries: number;
						jsonCandidates: number;
						filesRead: number;
						skipped: { unsupportedVersion: number; malformedRecord: number };
					};
				};
				actualUsage: {
					conversation: {
						fields: {
							inputTokens: { sum: number };
							cacheReadTokens: { state: string; missing: number };
						};
					};
				};
				missing: string[];
			};
			assert.equal(report.versionManifest.baselineLock, "f9b695d9");
			assert.equal(
				report.versionManifest.chatSchemaVersion,
				CURRENT_CHAT_VERSION,
			);
			assert.equal(report.replay.source.entries, 3);
			assert.equal(report.replay.source.jsonCandidates, 3);
			assert.equal(report.replay.source.filesRead, 1);
			assert.equal(report.replay.source.skipped.unsupportedVersion, 1);
			assert.equal(report.replay.source.skipped.malformedRecord, 1);
			assert.equal(report.actualUsage.conversation.fields.inputTokens.sum, 88);
			assert.deepEqual(
				report.actualUsage.conversation.fields.cacheReadTokens,
				{ state: "missing", reported: 0, missing: 1, sum: null },
			);
			assert.ok(report.missing.includes("unsupported-chat-versions"));
			assert.ok(report.missing.includes("malformed-chat-records"));
			assert.doesNotMatch(
				run.stdout,
				/chat_current_version|chat_future_version|chat_bad_version|provider:model/,
			);
			assert.doesNotMatch(run.stdout, /[a-f0-9]{32,}/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects a symlinked source directory with a fixed path-free code", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-replay-link-"));
		try {
			const realSource = path.join(root, "real-source");
			const cwdDir = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(realSource);
			fs.mkdirSync(cwdDir);
			fs.mkdirSync(isolated);
			const linkSource = path.join(root, "linked-source");
			fs.symlinkSync(realSource, linkSource);
			const run = runCli(
				["replay", "--source", linkSource],
				cwdDir,
				isolated,
			);
			assert.notEqual(run.status, 0);
			assert.equal(run.stdout, "");
			assert.equal(run.stderr.trim(), "context-replay: source-symlink");
			assert.equal(run.stderr.includes(realSource), false);
			assert.equal(run.stderr.includes(linkSource), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("counts every skipped source entry without following symlinks or exceeding bounds", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-replay-scan-"));
		try {
			const sourceDir = path.join(root, "source");
			fs.mkdirSync(sourceDir);
			fs.mkdirSync(path.join(sourceDir, "subdir.json"));
			fs.writeFileSync(
				path.join(sourceDir, "chat_good.json"),
				JSON.stringify(simpleChat({ id: "chat_good" })),
			);
			fs.writeFileSync(path.join(sourceDir, "bad name.json"), "{}");
			fs.writeFileSync(path.join(sourceDir, "notes.txt"), "{}");
			fs.writeFileSync(path.join(sourceDir, "chat_broken.json"), "{");
			fs.writeFileSync(
				path.join(sourceDir, "chat_future.json"),
				JSON.stringify(
					simpleChat({ id: "chat_future", version: CURRENT_CHAT_VERSION + 1 }),
				),
			);
			fs.writeFileSync(path.join(sourceDir, "chat_record.json"), "{}");
			fs.symlinkSync(
				path.join(sourceDir, "chat_good.json"),
				path.join(sourceDir, "chat_link.json"),
			);

			const scanned = readChatSource(sourceDir);
			assert.equal(scanned.records.length, 1);
			assert.equal(scanned.stats.entries, 8);
			assert.equal(scanned.stats.jsonCandidates, 5);
			assert.equal(scanned.stats.ignoredNonJson, 1);
			assert.equal(scanned.stats.filesRead, 1);
			assert.equal(scanned.stats.skipped.notRegular, 1);
			assert.equal(scanned.stats.skipped.invalidName, 1);
			assert.equal(scanned.stats.skipped.malformedJson, 1);
			assert.equal(scanned.stats.skipped.unsupportedVersion, 1);
			assert.equal(scanned.stats.skipped.malformedRecord, 1);
			assert.equal(scanned.stats.skipped.symlink, 1);

			const truncated = readChatSource(sourceDir, { maxFiles: 1 });
			assert.equal(truncated.records.length, 1);
			assert.equal(truncated.stats.skipped.truncated, 1);

			const sizeDir = path.join(root, "size");
			fs.mkdirSync(sizeDir);
			fs.writeFileSync(path.join(sizeDir, "chat_big.json"), "{\"id\":1}");
			const sized = readChatSource(sizeDir, { maxBytes: 4 });
			assert.equal(sized.records.length, 0);
			assert.equal(sized.stats.skipped.tooLarge, 1);

			assert.throws(
				() => readRegularFileNoFollow(
					path.join(sourceDir, "chat_link.json"),
					1024,
				),
				(error: unknown) =>
					error instanceof ContextReplayCliError &&
					error.code === "file-open-failed",
			);
			assert.throws(
				() => readRegularFileNoFollow(
					path.join(sizeDir, "chat_big.json"),
					4,
				),
				(error: unknown) =>
					error instanceof ContextReplayCliError &&
					error.code === "file-too-large",
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("validates explicit arguments and rejects unsafe source shapes", () => {
		assert.throws(
			() => parseArgs(["replay"]),
			(error: unknown) =>
				error instanceof ContextReplayCliError &&
				error.code === "source-required",
		);
		assert.throws(
			() => parseArgs(["scenarios", "--max-files", "2"]),
			(error: unknown) =>
				error instanceof ContextReplayCliError &&
				error.code === "unknown-argument",
		);
		assert.throws(
			() => parseArgs(["replay", "--source", "x", "--max-files", "0"]),
			(error: unknown) =>
				error instanceof ContextReplayCliError &&
				error.code === "invalid-integer",
		);
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-replay-args-"));
		try {
			const file = path.join(root, "not-a-dir.json");
			fs.writeFileSync(file, "{}");
			assert.throws(
				() => readChatSource(file),
				(error: unknown) =>
					error instanceof ContextReplayCliError &&
					error.code === "source-not-directory",
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
