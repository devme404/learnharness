/**
 * Phase 10 strict offline release gate — deterministic synthetic-only
 * regression. Uses the frozen 62-scenario snapshot to actually run the
 * existing core builders (as-of replay baseline, blind-review packet
 * aggregation, long-term follow-up observation and sanitized cost fold), then
 * feeds the resulting aggregates into the release gate. No real chats, data/,
 * credentials, network or model calls are used.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { CallUsage, ChatRecord, EpistemicEvent } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { buildContextCostReport } from "../src/core/context-cost.ts";
import type { ContextCostPricer } from "../src/core/context-cost.ts";
import {
	buildPhase0BaselineReport,
	CONTEXT_QUALITY_CATEGORY_EXPECTATIONS,
	CONTEXT_QUALITY_DIMENSIONS,
	emptyContextSourceStats,
	replayChatRecord,
	summarizeContextScenarios,
} from "../src/core/context-replay.ts";
import { callCost, jobCost } from "../src/server/pricing.ts";
import { piModels } from "../src/agent/models.ts";
import {
	aggregateJudgements,
	buildBlindPackets,
	type CounterfactualPair,
	type DimensionJudgement,
} from "../scripts/context-blind-review.ts";
import { buildContextFollowupReport } from "../scripts/context-followup.ts";
import {
	CONTEXT_RELEASE_KIND,
	ContextReleaseCliError,
	RELEASE_STAGE_IDS,
	buildContextReleaseReport,
	parseArgs,
	type ContextReleaseReport,
	type ReleaseStageId,
} from "../scripts/context-release.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const SECOND = 1000;
const DAY = 24 * 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixturePath = path.join(
	repoRoot,
	"tests",
	"fixtures",
	"context-quality-scenarios.json",
);
const scriptPath = path.join(repoRoot, "scripts", "context-release.ts");
const tsxLoader = fileURLToPath(import.meta.resolve("tsx"));

interface ScenarioFixture {
	readonly id: string;
	readonly category: string;
	readonly source: string;
	readonly snapshot: readonly [string, string];
	readonly checkpoints: readonly string[];
	readonly dimensions: readonly string[];
}

function loadScenarios(): ScenarioFixture[] {
	const parsed: unknown = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
	assert.ok(Array.isArray(parsed));
	return parsed as ScenarioFixture[];
}

const baseAssistantUsage: AssistantMessage["usage"] = {
	input: 100,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function userMessage(id: string, timestamp: number, content: string): LhMessage {
	return { id, role: "user", content, timestamp } as unknown as LhMessage;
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
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
		...extra,
	} as unknown as LhMessage;
}

function scenarioRecords(scenarios: readonly ScenarioFixture[]): ChatRecord[] {
	return scenarios.map((scenario, index) => ({
		id: `chat_release_fixture_${index}`,
		title: `SECRET_TITLE_${index}`,
		createdAt: iso(T0),
		updatedAt: iso(T0 + SECOND),
		version: 3,
		kind: "teach",
		messages: [
			userMessage(`m_bg_${index}`, T0, scenario.snapshot[0]),
			userMessage(`m_u_${index}`, T0 + SECOND, scenario.snapshot[1]),
		],
	}));
}

function reviewAggregate(runPrefix: string, seed: string, scenarios: readonly ScenarioFixture[]) {
	const pairs: CounterfactualPair[] = scenarios.map((scenario, index) => ({
		runId: `${runPrefix}-${index}`,
		itemId: scenario.id,
		settingId: "synthetic-release-fixture",
		category: scenario.category,
		snapshot: [scenario.snapshot[0], scenario.snapshot[1]] as const,
		answers: {
			A: [scenario.snapshot[0], scenario.snapshot[1]],
			B: [
				scenario.checkpoints[0] ?? scenario.snapshot[0],
				scenario.checkpoints[1] ?? scenario.checkpoints[0] ?? scenario.snapshot[1],
			],
		},
		synthetic: true as const,
		experimentSource: "counterfactual" as const,
	}));
	const bundle = buildBlindPackets(pairs, { seed });
	const judgements: DimensionJudgement[] = [];
	for (const packet of bundle.packets) {
		for (const dimension of CONTEXT_QUALITY_DIMENSIONS) {
			judgements.push({ packetId: packet.packetId, dimension, verdict: "tie" });
		}
	}
	return aggregateJudgements(judgements, bundle.privateAnswerKeys);
}

function followupFixture(): { records: ChatRecord[]; events: EpistemicEvent[] } {
	const records: ChatRecord[] = [];
	const events: EpistemicEvent[] = [];
	for (let index = 0; index < 5; index++) {
		const courseId = `course_release_secret_${index}`;
		const nodeId = `node_release_secret_${index}`;
		const chatId = `chat_release_base_${index}`;
		const callId = `call_release_base_${index}`;
		const at = T0 + index * SECOND;
		const record: ChatRecord = {
			id: chatId,
			title: `SECRET_COURSE_TITLE_${index}`,
			createdAt: iso(T0 - SECOND),
			updatedAt: iso(at + SECOND),
			version: 3,
			kind: "teach",
			learningContext: { courseId, targetNodeIds: [nodeId] },
			messages: [
				userMessage(`m_user_${index}`, T0 - SECOND, "SECRET_USER_TEXT"),
				assistantMessage(`m_assistant_${index}`, at, [
					{
						type: "toolCall",
						id: callId,
						name: "quiz",
						arguments: {
							type: "check",
							nodeId,
							question: "SECRET_QUIZ_QUESTION",
							options: [
								{ label: "Right", value: "right" },
								{ label: "Wrong", value: "wrong" },
							],
							correctAnswer: "right",
							explanation: "SECRET_EXPLANATION",
						},
					},
				]),
				{
					id: `m_answer_${index}`,
					role: "toolResult",
					toolCallId: callId,
					toolName: "quiz",
					content: [],
					details: {
						kind: "quiz",
						tool: "quiz",
						questionType: "check",
						questionText: "SECRET_QUIZ_QUESTION",
						dontKnow: false,
						options: [],
						answers: [{ index: 2, label: "Wrong", value: "wrong" }],
						correct: false,
						confidence: 90,
						answeredAt: iso(at),
					},
					isError: false,
					timestamp: at + SECOND,
				} as unknown as LhMessage,
			],
		};
		records.push(record);
		const common = {
			courseId,
			nodeId,
			sourceKind: "teach_check" as const,
			tierEvaluated: 1 as const,
			directAttempt: true,
			hintRung: 0 as const,
			provider: "fixture-provider",
			model: "fixture-model",
			role: "teacher" as const,
		};
		events.push(
			{
				...common,
				eventId: `${chatId}:${callId}:${nodeId}`,
				timestamp: iso(at),
				status: "failed",
				confidence: 0.9,
			} as unknown as EpistemicEvent,
			{
				...common,
				eventId: `chat_release_retry24_${index}:call_release_retry24_${index}:${nodeId}`,
				timestamp: iso(at + 2 * DAY),
				status: "demonstrated",
				confidence: 0.8,
			} as unknown as EpistemicEvent,
			{
				...common,
				eventId: `chat_release_retry7d_${index}:call_release_retry7d_${index}:${nodeId}`,
				timestamp: iso(at + 8 * DAY),
				status: "demonstrated",
				confidence: 0.8,
			} as unknown as EpistemicEvent,
		);
	}
	return { records, events };
}

function pricedModelId(): string {
	const models = piModels()
		.getProviders()
		.flatMap((provider) => piModels().getModels(provider.id));
	for (const model of models) {
		if (model.provider === "claude-code" || model.provider === "antigravity") continue;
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

const PRICER: ContextCostPricer = { callCost, jobCost };

function costReport(modelId: string) {
	const step: CallUsage = {
		inputTokens: 100,
		outputTokens: 20,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
		reasoningTokens: 0,
	};
	const record: ChatRecord = {
		id: "chat_release_cost_secret",
		title: "SECRET_COST_TITLE",
		createdAt: iso(T0),
		updatedAt: iso(T0 + SECOND),
		version: 3,
		kind: "teach",
		messages: [
			userMessage("m_cost_user", T0, "SECRET_COST_USER"),
			assistantMessage("m_cost_assistant", T0 + SECOND, [
				{ type: "text", text: "SECRET_COST_REPLY" },
			]),
		],
		turns: [
			{
				id: "turn_release_cost",
				messageId: "m_cost_assistant",
				at: iso(T0 + SECOND),
				model: modelId,
				steps: [step],
			},
		],
	};
	return buildContextCostReport({
		records: [record],
		jobs: [],
		jobsProvided: true,
		price: PRICER,
	});
}

interface StageInputFixture {
	stage: ReleaseStageId;
	switchState: "active" | "disabled" | "rolled-back";
	evidence: "provided" | "missing" | "not-applicable" | "invalid";
}

function healthyStages(): StageInputFixture[] {
	return RELEASE_STAGE_IDS.map((stage) => ({
		stage,
		switchState: "active",
		evidence: "provided",
	}));
}

const ALL_TEACHER_TOOLS = [
	"quiz", "explain", "ask_user_question", "read", "ls", "find", "grep", "show_image",
	"research", "demo", "visual", "pdf", "plan_init",
	"query_learner_anchors", "query_misconception_history",
	"list_sessions", "list_propositions",
] as const;
const ALL_PRACTICE_TOOLS = [
	"problem", "conclude", "read", "ls", "find", "grep", "research", "pdf",
	"show_image", "run_lab_probe", "list_sessions", "list_propositions",
	"query_sessions", "grep_sessions",
] as const;

function metricTotals(
	report: ReturnType<typeof buildContextFollowupReport>,
	key: "followUp24h" | "followUp7d" | "highConfidenceErrorRecurrence",
): { numerator: number; denominator: number } {
	let numerator = 0;
	let denominator = 0;
	for (const role of [report.roles.teacher, report.roles.examiner]) {
		numerator += role[key].numerator;
		denominator += role[key].denominator;
	}
	return { numerator, denominator };
}

function pairedLongTerm(
	baseline: ReturnType<typeof buildContextFollowupReport>,
	candidate: ReturnType<typeof buildContextFollowupReport> = baseline,
) {
	const interval = (key: "followUp24h" | "followUp7d" | "highConfidenceErrorRecurrence") => {
		const b = metricTotals(baseline, key);
		const c = metricTotals(candidate, key);
		const diff = c.numerator / c.denominator - b.numerator / b.denominator;
		return { lower: diff, upper: diff };
	};
	return {
		baseline,
		candidate,
		confidence: {
			followUp24h: interval("followUp24h"),
			followUp7d: interval("followUp7d"),
			highConfidenceErrorRecurrence: interval("highConfidenceErrorRecurrence"),
		},
	};
}

function pairedCost(
	baseline: ReturnType<typeof costReport>,
	candidate: ReturnType<typeof costReport> = baseline,
) {
	const diff = candidate.totals.cost.knownUsd - baseline.totals.cost.knownUsd;
	return {
		baseline,
		candidate,
		confidence: { lower: diff, upper: diff },
	};
}

function buildHealthyInput() {
	const scenarios = loadScenarios();
	const records = scenarioRecords(scenarios);
	const replay = buildPhase0BaselineReport({
		scenarios,
		records,
		source: emptyContextSourceStats(),
	});
	const automatic = {
		...reviewAggregate("auto", "release-auto-seed", scenarios),
		baselineVersion: "A" as const,
	};
	const human = {
		...reviewAggregate("human", "release-human-seed", scenarios),
		baselineVersion: "A" as const,
	};
	const followup = followupFixture();
	const longTerm = buildContextFollowupReport({
		records: followup.records,
		events: followup.events,
	});
	const cost = costReport(pricedModelId());
	return {
		scenarios,
		scenarioResults: scenarios.map((scenario) => ({
			id: scenario.id,
			status: "pass",
		})),
		automatic,
		human,
		longTerm: pairedLongTerm(longTerm),
		cost: pairedCost(cost),
		replay,
		stages: healthyStages(),
	};
}

function runCli(args: string[], roots: { cwd: string; isolated: string }) {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		HOME: roots.isolated,
		USERPROFILE: roots.isolated,
		LH_DATA_DIR: path.join(roots.isolated, "data"),
		LH_AUTH_FILE: path.join(roots.isolated, "auth.json"),
		XDG_DATA_HOME: path.join(roots.isolated, "xdg-data"),
	};
	return spawnSync(
		process.execPath,
		["--import", tsxLoader, scriptPath, ...args],
		{
			cwd: roots.cwd,
			env,
			encoding: "utf8",
			timeout: 30_000,
		},
	);
}

describe("Phase 10 release gate — frozen synthetic core builders", () => {
	it("runs existing as-of replay and blind review builders over all 62 frozen scenarios", () => {
		const scenarios = loadScenarios();
		const registry = summarizeContextScenarios(scenarios);
		assert.equal(registry.allScenariosValid, true);
		assert.equal(registry.scenarioCount, 62);
		assert.equal(registry.dimensionsCovered, 12);
		const records = scenarioRecords(scenarios);
		assert.equal(records.length, 62);

		for (const record of records) {
			const first = replayChatRecord(record);
			const second = replayChatRecord(structuredClone(record));
			assert.equal(first.projectionValid, true);
			assert.equal(first.snapshots.length, 2);
			assert.equal(first.snapshots[0]?.messageCount, 1);
			assert.equal(first.snapshots[1]?.messageCount, 2);
			assert.deepEqual(
				first.snapshots.map((snapshot) => snapshot.digest),
				second.snapshots.map((snapshot) => snapshot.digest),
			);
		}

		const baseline = buildPhase0BaselineReport({
			scenarios,
			records,
			source: emptyContextSourceStats(),
		});
		assert.equal(baseline.replay.summary.chats, 62);
		assert.equal(baseline.replay.summary.snapshots, 124);
		assert.equal(baseline.replay.summary.projectionValidChats, 62);
		assert.equal(baseline.replay.summary.projectionInvalidChats, 0);
		assert.equal(baseline.checks.writesPerformed, 0);
		assert.equal(baseline.checks.networkRequests, 0);

		const aggregate = reviewAggregate("auto", "release-auto-seed", scenarios);
		assert.equal(aggregate.expectedCells, 62 * 12);
		assert.equal(aggregate.judgedCells, 62 * 12);
		assert.equal(aggregate.blocking.length, 0);
		assert.equal(aggregate.tallies.length, 12);
		assert.equal(aggregate.tallies.reduce((sum, item) => sum + item.ties, 0), 62 * 12);
		assert.equal(aggregate.equivalence, "not_claimed");
	});

	it("reuses follow-up and cost folds with sufficient synthetic samples", () => {
		const followup = followupFixture();
		const report = buildContextFollowupReport({
			records: followup.records,
			events: followup.events,
		});
		assert.equal(report.roles.teacher.followUp24h.state, "observed");
		assert.equal(report.roles.teacher.followUp24h.denominator >= 5, true);
		assert.equal(report.roles.teacher.followUp7d.denominator >= 5, true);
		assert.equal(report.missing.length, 0);
		const cost = costReport(pricedModelId());
		assert.equal(cost.totals.cost.state, "complete");
		assert.equal(cost.totals.cost.unknownCalls, 0);
	});
});

describe("Phase 10 release gate — strict aggregation and fail-closed behavior", () => {
	it("approves only when every supplied gate passes and emits fixed enums/numbers only", () => {
		const input = buildHealthyInput();
		const first = buildContextReleaseReport(input);
		const second = buildContextReleaseReport(structuredClone(input));
		assert.deepEqual(first, second);
		assert.equal(first.kind, CONTEXT_RELEASE_KIND);
		assert.equal(first.decision, "approved");
		assert.equal(first.action, "proceed");
		assert.equal(first.invalidInputs, 0);
		assert.equal(first.scenarios.expected, 62);
		assert.equal(first.scenarios.registered, 62);
		assert.equal(first.scenarios.evaluated, 62);
		assert.equal(first.scenarios.passed, 62);
		assert.equal(first.scenarios.missing, 0);
		assert.equal(first.scenarios.byCategory["零基础"]?.passed, 5);
		assert.equal(first.quality.dimensions.length, 12);
		assert.equal(first.quality.human.state, "complete");
		assert.equal(first.quality.automatic.state, "complete");
		assert.equal(first.quality.longTerm.state, "complete");
		assert.equal(first.quality.longTerm.noSample24h, false);
		assert.equal(first.quality.longTerm.noSample7d, false);
		assert.equal(first.quality.longTerm.lowSample, false);
		assert.equal(first.quality.human.totals.ties, 62 * 12);
		for (const dimension of first.quality.dimensions) {
			assert.equal(dimension.scenarios.registered > 0, true);
			assert.equal(dimension.human.ties > 0, true);
			assert.equal(dimension.longTerm, "reported-separately");
		}
		assert.equal(first.cost.state, "complete");
		assert.equal(first.replay.projectionValidChats, 62);
		assert.equal(first.stages.active, RELEASE_STAGE_IDS.length);
		assert.equal(first.rollback.required, false);
		assert.deepEqual(first.blockedReasons, []);

		const serialized = JSON.stringify(first);
		assert.doesNotMatch(serialized, /zero-fraction|披萨|通分|SECRET_|course_release_secret|fixture-provider|fixture-model|chat_release/);
		assert.doesNotMatch(serialized, /[a-f0-9]{32,}/i);
	});

	it("does not treat the 62 registered scenarios as evaluated passes by default", () => {
		const scenarios = loadScenarios();
		const report = buildContextReleaseReport({ scenarios });
		assert.equal(report.decision, "blocked");
		assert.equal(report.action, "keep-baseline");
		assert.equal(report.scenarios.registered, 62);
		assert.equal(report.scenarios.evaluated, 0);
		assert.equal(report.scenarios.passed, 0);
		assert.equal(report.scenarios.missing, 62);
		assert.ok(report.missing.includes("scenario-evaluations-missing"));
		assert.ok(report.missing.includes("automatic-review-missing"));
		assert.ok(report.missing.includes("human-review-missing"));
		assert.ok(report.missing.includes("long-term-missing"));
		assert.ok(report.missing.includes("long-term-24h-no-sample"));
		assert.ok(report.missing.includes("long-term-7d-no-sample"));
		assert.ok(report.missing.includes("cost-missing"));
		assert.ok(report.missing.includes("replay-missing"));
		assert.ok(report.missing.includes("stage-records-incomplete"));
		assert.equal(report.checks.registeredScenariosCountedAsPassed, false);
		const serialized = JSON.stringify(report);
		assert.doesNotMatch(serialized, /zero-fraction|披萨|通分/);
		assert.doesNotMatch(serialized, /[a-f0-9]{32,}/i);
	});

	it("blocks severe quality regressions and requires rollback", () => {
		const healthy = buildHealthyInput();
		const scenarios = healthy.scenarios;

		const severeScenario = structuredClone(healthy);
		severeScenario.scenarioResults = scenarios.map((scenario, index) => ({
			id: scenario.id,
			status: index === 0 ? ("severe_regression" as const) : ("pass" as const),
		}));
		const scenarioReport = buildContextReleaseReport(severeScenario);
		assert.equal(scenarioReport.decision, "blocked");
		assert.equal(scenarioReport.action, "rollback");
		assert.equal(scenarioReport.rollback.required, true);
		assert.ok(scenarioReport.missing.includes("scenario-severe-regression"));
		assert.equal(scenarioReport.scenarios.severe, 1);
		assert.equal(scenarioReport.quality.severeRegressions, 1);

		const humanSevere = structuredClone(healthy);
		humanSevere.scenarioResults = scenarios.map((scenario) => ({
			id: scenario.id,
			status: "pass" as const,
		}));
		const pairs: CounterfactualPair[] = [
			{
				runId: "severe-run",
				itemId: scenarios[0]!.id,
				settingId: "synthetic-release-fixture",
				category: scenarios[0]!.category,
				snapshot: [scenarios[0]!.snapshot[0], scenarios[0]!.snapshot[1]],
				answers: {
					A: [scenarios[0]!.snapshot[0], scenarios[0]!.snapshot[1]],
					B: [scenarios[0]!.snapshot[0], scenarios[0]!.snapshot[1]],
				},
				synthetic: true,
				experimentSource: "counterfactual",
			},
		];
		const bundle = buildBlindPackets(pairs, { seed: "severe-seed" });
		const packetId = bundle.packets[0]!.packetId;
		const judgements: DimensionJudgement[] = CONTEXT_QUALITY_DIMENSIONS.map((dimension) => ({
			packetId,
			dimension,
			verdict: "tie",
			severeFailure: dimension === "正确" ? "left" : "none",
		}));
		humanSevere.human = {
			...aggregateJudgements(judgements, bundle.privateAnswerKeys),
			baselineVersion: "A" as const,
		};
		const report = buildContextReleaseReport(humanSevere);
		assert.equal(report.decision, "blocked");
		assert.equal(report.action, "rollback");
		assert.ok(report.missing.includes("quality-severe-regression"));
		assert.equal(report.quality.human.blockingEvents, 1);
	});

	it("retains baseline on unknown cost and on missing/insufficient long-term or stage evidence", () => {
		const healthy = buildHealthyInput();

		const unknownCost = structuredClone(healthy);
		(unknownCost as { cost: unknown }).cost = costReport("fixture-provider:unpriced-release-model");
		const costReportResult = buildContextReleaseReport(unknownCost);
		assert.equal(costReportResult.decision, "blocked");
		assert.equal(costReportResult.action, "keep-baseline");
		assert.equal(costReportResult.cost.state, "unknown");
		assert.ok(costReportResult.missing.includes("cost-unknown"));

		const noLongTerm = structuredClone(healthy);
		const followup = followupFixture();
		(noLongTerm as { longTerm: unknown }).longTerm = buildContextFollowupReport({
			records: followup.records,
			events: [],
		});
		const noLongTermReport = buildContextReleaseReport(noLongTerm);
		assert.equal(noLongTermReport.decision, "blocked");
		assert.equal(noLongTermReport.action, "keep-baseline");
		assert.equal(noLongTermReport.quality.longTerm.noSample24h, true);
		assert.equal(noLongTermReport.quality.longTerm.noSample7d, true);
		assert.ok(noLongTermReport.missing.includes("long-term-24h-no-sample"));
		assert.ok(noLongTermReport.missing.includes("long-term-7d-no-sample"));
		assert.ok(noLongTermReport.missing.includes("long-term-missing-evidence"));

		const lowSample = structuredClone(healthy);
		(lowSample as { longTerm: unknown }).longTerm = buildContextFollowupReport({
			records: [followup.records[0]!],
			events: followup.events.slice(0, 3),
		});
		const lowSampleReport = buildContextReleaseReport(lowSample);
		assert.equal(lowSampleReport.decision, "blocked");
		assert.equal(lowSampleReport.quality.longTerm.lowSample, true);
		assert.ok(lowSampleReport.missing.includes("long-term-low-sample"));

		const incompleteBaseline = structuredClone(healthy);
		const incompleteReport = structuredClone(healthy.longTerm.baseline);
		incompleteReport.missing = ["paired-baseline-incomplete"];
		incompleteBaseline.longTerm = pairedLongTerm(incompleteReport, healthy.longTerm.candidate);
		const incompleteBaselineReport = buildContextReleaseReport(incompleteBaseline);
		assert.equal(incompleteBaselineReport.decision, "blocked");
		assert.equal(incompleteBaselineReport.action, "keep-baseline");
		assert.ok(incompleteBaselineReport.missing.includes("long-term-incomplete"));

		const missingStageEvidence = structuredClone(healthy);
		missingStageEvidence.stages = healthyStages().map((entry) =>
			entry.stage === "phase5"
				? { ...entry, evidence: "missing" as const }
				: entry,
		);
		const stageMissingReport = buildContextReleaseReport(missingStageEvidence);
		assert.equal(stageMissingReport.decision, "blocked");
		assert.equal(stageMissingReport.action, "keep-baseline");
		assert.ok(stageMissingReport.missing.includes("stage-evidence-missing"));

		const omittedStage = structuredClone(healthy);
		omittedStage.stages = healthyStages().slice(0, -1);
		const omittedReport = buildContextReleaseReport(omittedStage);
		assert.equal(omittedReport.decision, "blocked");
		assert.ok(omittedReport.missing.includes("stage-records-incomplete"));
	});

	it("reports disabled stages as baseline fallback and rolled-back stages as rollback", () => {
		const healthy = buildHealthyInput();

		const disabled = structuredClone(healthy);
		disabled.stages = healthyStages().map((entry) =>
			entry.stage === "phase3"
				? { ...entry, switchState: "disabled" as const, evidence: "not-applicable" as const }
				: entry,
		);
		const disabledReport = buildContextReleaseReport(disabled);
		assert.equal(disabledReport.decision, "approved");
		assert.equal(disabledReport.stages.disabled, 1);
		assert.equal(disabledReport.stages.active, RELEASE_STAGE_IDS.length - 1);
		const phase3 = disabledReport.stages.items.find((item) => item.stage === "phase3");
		assert.equal(phase3?.fallback, "baseline");

		const rolledBack = structuredClone(healthy);
		rolledBack.stages = healthyStages().map((entry) =>
			entry.stage === "phase5"
				? { ...entry, switchState: "rolled-back" as const }
				: entry,
		);
		const rolledBackReport = buildContextReleaseReport(rolledBack);
		assert.equal(rolledBackReport.decision, "blocked");
		assert.equal(rolledBackReport.action, "rollback");
		assert.equal(rolledBackReport.stages.rolledBack, 1);
		assert.ok(rolledBackReport.missing.includes("stage-rolled-back"));
		assert.equal(rolledBackReport.rollback.required, true);
		assert.ok(rolledBackReport.rollback.stages.includes("phase5"));
	});

	it("fails closed on malformed inputs and returns safe fixed-code reasons", () => {
		const malformed = buildContextReleaseReport({
			scenarios: [{ id: "SECRET_BAD_ID", category: "未知", snapshot: ["SECRET"], checkpoints: [], dimensions: ["未知"] }],
			scenarioResults: "SECRET_RESULTS",
			automatic: { totalScore: 123, secret: "SECRET_AUTO" },
			human: { tallies: "SECRET_HUMAN" },
			longTerm: { kind: "phase0-context-followup", roles: "SECRET_ROLES" },
			cost: { kind: "phase1-context-cost", secret: "SECRET_COST" },
			replay: { kind: "phase0-context-baseline", secret: "SECRET_REPLAY" },
			stages: [{ stage: "SECRET_STAGE", switchState: "on", evidence: "yes" }],
		});
		assert.equal(malformed.decision, "blocked");
		assert.equal(malformed.action, "keep-baseline");
		assert.equal(malformed.invalidInputs > 0, true);
		assert.ok(malformed.missing.includes("scenarios-invalid"));
		assert.ok(malformed.missing.includes("scenario-evaluations-invalid"));
		assert.ok(malformed.missing.includes("automatic-review-invalid"));
		assert.ok(malformed.missing.includes("human-review-invalid"));
		assert.ok(malformed.missing.includes("long-term-invalid"));
		assert.ok(malformed.missing.includes("cost-invalid"));
		assert.ok(malformed.missing.includes("replay-invalid"));
		assert.ok(malformed.missing.includes("stage-records-invalid"));
		const serialized = JSON.stringify(malformed);
		assert.doesNotMatch(serialized, /SECRET_/);

		const nonObject = buildContextReleaseReport("SECRET_INPUT");
		assert.equal(nonObject.decision, "blocked");
		assert.ok(nonObject.missing.includes("invalid-input"));
		assert.doesNotMatch(JSON.stringify(nonObject), /SECRET_INPUT/);
	});
	it("blocks complete single-version cost and long-term reports without paired evidence", () => {
		const healthy = buildHealthyInput();

		const singleCost = structuredClone(healthy);
		(singleCost as { cost: unknown }).cost = structuredClone(healthy.cost.candidate);
		const costOnly = buildContextReleaseReport(singleCost);
		assert.equal(costOnly.decision, "blocked");
		assert.equal(costOnly.action, "keep-baseline");
		assert.equal(costOnly.cost.state, "complete");
		assert.equal(costOnly.cost.paired, false);
		assert.ok(costOnly.missing.includes("cost-paired-evidence-missing"));

		const singleLongTerm = structuredClone(healthy);
		(singleLongTerm as { longTerm: unknown }).longTerm = structuredClone(healthy.longTerm.candidate);
		const longOnly = buildContextReleaseReport(singleLongTerm);
		assert.equal(longOnly.decision, "blocked");
		assert.equal(longOnly.action, "keep-baseline");
		assert.equal(longOnly.quality.longTerm.state, "complete");
		assert.equal(longOnly.quality.longTerm.paired, false);
		assert.ok(longOnly.missing.includes("long-term-paired-evidence-missing"));
	});

	it("rolls back on long-term retention collapse or high-confidence error recurrence", () => {
		const healthy = buildHealthyInput();
		const dropRetention = structuredClone(healthy);
		const dropped = structuredClone(healthy.longTerm.candidate);
		dropped.roles.teacher.followUp24h = {
			state: "observed",
			numerator: 0,
			denominator: dropped.roles.teacher.followUp24h.denominator,
			missing: 0,
		};
		dropRetention.longTerm = pairedLongTerm(healthy.longTerm.baseline, dropped);
		const dropReport = buildContextReleaseReport(dropRetention);
		assert.equal(dropReport.decision, "blocked");
		assert.equal(dropReport.action, "rollback");
		assert.equal(dropReport.rollback.required, true);
		assert.equal(dropReport.quality.longTerm.confidenceState, "ok");
		assert.equal(dropReport.quality.longTerm.noRegression, false);
		assert.ok(dropReport.missing.includes("long-term-regression"));

		const moreRecurrence = structuredClone(healthy);
		const recurred = structuredClone(healthy.longTerm.candidate);
		recurred.roles.teacher.highConfidenceErrorRecurrence = {
			state: "observed",
			numerator: recurred.roles.teacher.highConfidenceErrorRecurrence.denominator,
			denominator: recurred.roles.teacher.highConfidenceErrorRecurrence.denominator,
			missing: 0,
			initialHighConfidenceMisses:
				recurred.roles.teacher.highConfidenceErrorRecurrence.initialHighConfidenceMisses,
		};
		moreRecurrence.longTerm = pairedLongTerm(healthy.longTerm.baseline, recurred);
		const recurReport = buildContextReleaseReport(moreRecurrence);
		assert.equal(recurReport.decision, "blocked");
		assert.equal(recurReport.action, "rollback");
		assert.equal(recurReport.quality.longTerm.noRegression, false);
		assert.ok(recurReport.missing.includes("long-term-regression"));
	});

	it("requires cost and long-term confidence intervals to cover paired differences", () => {
		const healthy = buildHealthyInput();

		const noCostConfidence = structuredClone(healthy);
		delete (noCostConfidence.cost as { confidence?: unknown }).confidence;
		const noCostReport = buildContextReleaseReport(noCostConfidence);
		assert.equal(noCostReport.decision, "blocked");
		assert.equal(noCostReport.action, "keep-baseline");
		assert.ok(noCostReport.missing.includes("cost-confidence-missing"));

		const badCostConfidence = structuredClone(healthy);
		badCostConfidence.cost.confidence = { lower: 1, upper: 2 };
		const badCostReport = buildContextReleaseReport(badCostConfidence);
		assert.equal(badCostReport.decision, "blocked");
		assert.ok(badCostReport.missing.includes("cost-confidence-invalid"));

		const noLongConfidence = structuredClone(healthy);
		delete (noLongConfidence.longTerm as { confidence?: unknown }).confidence;
		const noLongReport = buildContextReleaseReport(noLongConfidence);
		assert.equal(noLongReport.decision, "blocked");
		assert.equal(noLongReport.action, "keep-baseline");
		assert.ok(noLongReport.missing.includes("long-term-confidence-missing"));

		const badLongConfidence = structuredClone(healthy);
		badLongConfidence.longTerm.confidence.followUp24h = { lower: 1, upper: 2 };
		const badLongReport = buildContextReleaseReport(badLongConfidence);
		assert.equal(badLongReport.decision, "blocked");
		assert.ok(badLongReport.missing.includes("long-term-confidence-invalid"));
	});

	it("rolls back when every quality dimension loses to the baseline", () => {
		const healthy = buildHealthyInput();
		const allLose = structuredClone(healthy);
		for (const tally of allLose.automatic.tallies) assert.ok(tally.ties > 0);
		allLose.automatic = {
			...allLose.automatic,
			tallies: allLose.automatic.tallies.map((tally) => ({
				...tally,
				aWins: 1,
				bWins: 0,
				ties: tally.ties - 1,
			})),
		};
		const report = buildContextReleaseReport(allLose);
		assert.equal(report.decision, "blocked");
		assert.equal(report.action, "rollback");
		assert.equal(report.rollback.required, true);
		assert.equal(report.quality.automatic.regressions, CONTEXT_QUALITY_DIMENSIONS.length);
		assert.ok(report.missing.includes("quality-dimension-regression"));
	});

	it("rolls back on paired per-channel cost regression despite complete samples", () => {
		const healthy = buildHealthyInput();
		const regressed = structuredClone(healthy);
		const candidate = structuredClone(healthy.cost.candidate);
		candidate.totals.cost.knownUsd += 1;
		for (const group of candidate.groups) group.cost.knownUsd += 1;
		const diff = candidate.totals.cost.knownUsd - healthy.cost.baseline.totals.cost.knownUsd;
		regressed.cost = {
			baseline: healthy.cost.baseline,
			candidate,
			confidence: { lower: diff, upper: diff },
		};
		const report = buildContextReleaseReport(regressed);
		assert.equal(report.decision, "blocked");
		assert.equal(report.action, "rollback");
		assert.equal(report.rollback.required, true);
		assert.equal(report.cost.state, "complete");
		assert.equal(report.cost.paired, true);
		assert.equal(report.cost.noRegression, false);
		assert.ok(report.missing.includes("cost-regression"));
	});

	it("blocks a release when every stage switch is disabled", () => {
		const healthy = buildHealthyInput();
		const allDisabled = structuredClone(healthy);
		allDisabled.stages = healthyStages().map((entry) => ({
			...entry,
			switchState: "disabled" as const,
			evidence: "not-applicable" as const,
		}));
		const report = buildContextReleaseReport(allDisabled);
		assert.equal(report.decision, "blocked");
		assert.equal(report.action, "keep-baseline");
		assert.equal(report.stages.active, 0);
		assert.equal(report.stages.disabled, RELEASE_STAGE_IDS.length);
		assert.ok(report.missing.includes("stages-none-active"));
	});

	it("exercises Phase 5 rules against the original prompt for all 62 frozen scenarios (structural only)", async () => {
		const scenarios = loadScenarios();
		const { composeInstructionsWithRules, buildRuleLedger } = await import("../src/agent/prompt-rules.ts");
		const { composeInstructions } = await import("../src/agent/teacher-agent.ts");
		const previousRules = process.env.LH_CONTEXT_RULES;
		const previousFallback = process.env.LH_CONTEXT_RULES_FALLBACK;
		const previousGuidance = process.env.LH_CONTEXT_TOOL_GUIDANCE;
		process.env.LH_CONTEXT_RULES = "1";
		delete process.env.LH_CONTEXT_RULES_FALLBACK;
		delete process.env.LH_CONTEXT_TOOL_GUIDANCE;
		try {
			const ledger = buildRuleLedger();
			assert.equal(ledger.ok, true, `ledger failure: ${ledger.reason}`);
			for (const category of [
				"method_philosophy",
				"teaching_motivation",
				"unconditional_truth_axiom",
				"teaching_pacing",
				"safety",
				"verification",
				"stop_condition",
			] as const) {
				const entries = ledger.entries.filter((entry) => entry.category === category);
				assert.ok(entries.length > 0, `ledger covers ${category}`);
				assert.ok(entries.some((entry) => entry.resident), `${category} has resident rules`);
			}

			const baselines = {
				teacher: composeInstructions("teacher", {}, false, ALL_TEACHER_TOOLS),
				practice: composeInstructions("practice", {}, false, ALL_PRACTICE_TOOLS),
			};
			const seenCategories = new Set<string>();
			const seenDimensions = new Set<string>();
			let calls = 0;
			for (const scenario of scenarios) {
				seenCategories.add(scenario.category);
				for (const dimension of scenario.dimensions) {
					assert.ok((CONTEXT_QUALITY_DIMENSIONS as readonly string[]).includes(dimension));
					seenDimensions.add(dimension);
				}
				const optionSets = [
					{ agent: "teacher" as const, registeredTools: ALL_TEACHER_TOOLS },
					{
						agent: "practice" as const,
						registeredTools: ALL_PRACTICE_TOOLS,
						practice: {
							chapterProbe: true,
							timedBudget: true,
							groupedBlock: true,
							labAvailable: true,
						},
					},
				];
				for (const options of optionSets) {
					const first = composeInstructionsWithRules(options);
					const second = composeInstructionsWithRules(structuredClone(options));
					calls += 2;
					assert.equal(first.manifest.mode, "rules", scenario.id);
					assert.equal(first.manifest.enabled, true, scenario.id);
					assert.equal(first.manifest.fallbackReason, null, scenario.id);
					assert.equal(first.manifest.conflicts.unresolved, 0, scenario.id);
					assert.equal(first.manifest.ruleInjectionOrder.length > 0, true, scenario.id);
					// Original prompt source is preserved verbatim with all capabilities active.
					assert.equal(first.text, baselines[options.agent], scenario.id);
					// Repeated composition is byte- and manifest-stable.
					assert.equal(first.text, second.text, scenario.id);
					assert.deepEqual(first.manifest, second.manifest, scenario.id);
					// Every resident rule of an injected source segment is actually present.
					const injected = new Set(first.manifest.injectionOrder);
					for (const entry of ledger.entries) {
						if (!entry.resident || !injected.has(entry.sourceFile)) continue;
						assert.ok(
							first.text.includes(entry.sourceQuote),
							`${scenario.id} ${options.agent} keeps resident ${entry.ruleId}`,
						);
					}
				}
			}
			// Structural coverage only: this is NOT a teaching-quality score claim.
			assert.equal(scenarios.length, 62);
			assert.equal(seenCategories.size, CONTEXT_QUALITY_CATEGORY_EXPECTATIONS.length);
			assert.equal(seenDimensions.size, CONTEXT_QUALITY_DIMENSIONS.length);
			assert.equal(calls, 62 * 2 * 2);
		} finally {
			if (previousRules === undefined) delete process.env.LH_CONTEXT_RULES;
			else process.env.LH_CONTEXT_RULES = previousRules;
			if (previousFallback === undefined) delete process.env.LH_CONTEXT_RULES_FALLBACK;
			else process.env.LH_CONTEXT_RULES_FALLBACK = previousFallback;
			if (previousGuidance === undefined) delete process.env.LH_CONTEXT_TOOL_GUIDANCE;
			else process.env.LH_CONTEXT_TOOL_GUIDANCE = previousGuidance;
		}
	});
});

describe("Phase 10 release gate — CLI", () => {
	it("defaults to a fail-closed sanitized aggregate report and validates arguments", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-release-cli-"));
		try {
			const cwd = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(cwd);
			fs.mkdirSync(isolated);
			const first = runCli([], { cwd, isolated });
			const second = runCli([], { cwd, isolated });
			assert.equal(first.status, 0, first.stderr);
			assert.equal(first.stderr, "");
			assert.equal(first.stdout, second.stdout);
			assert.deepEqual(fs.readdirSync(cwd), []);
			const report = JSON.parse(first.stdout) as ContextReleaseReport;
			assert.equal(report.kind, CONTEXT_RELEASE_KIND);
			assert.equal(report.decision, "blocked");
			assert.equal(report.scenarios.registered, 62);
			assert.equal(report.scenarios.evaluated, 0);
			assert.doesNotMatch(first.stdout, /zero-fraction|披萨|通分/);
			assert.doesNotMatch(first.stdout, /[a-f0-9]{32,}/i);

			const help = runCli(["--help"], { cwd, isolated });
			assert.equal(help.status, 0);
			assert.match(help.stdout, /context-release\.ts/);
			const badArg = runCli(["--wat"], { cwd, isolated });
			assert.notEqual(badArg.status, 0);
			assert.equal(badArg.stdout, "");
			assert.equal(badArg.stderr.trim(), "context-release: unknown-argument");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reads an explicit sanitized input read-only and rejects symlinked input with fixed codes", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-release-input-"));
		try {
			const cwd = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(cwd);
			fs.mkdirSync(isolated);
			const input = buildHealthyInput();
			const inputPath = path.join(root, "release-input.json");
			const before = JSON.stringify(input);
			fs.writeFileSync(inputPath, before);
			const result = runCli(["--input", inputPath], { cwd, isolated });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			assert.equal(fs.readFileSync(inputPath, "utf8"), before);
			assert.deepEqual(fs.readdirSync(cwd), []);
			const report = JSON.parse(result.stdout) as ContextReleaseReport;
			assert.equal(report.decision, "approved");
			assert.equal(report.action, "proceed");
			assert.doesNotMatch(result.stdout, /SECRET_|course_release_secret|fixture-provider|fixture-model/);
			assert.doesNotMatch(result.stdout, /[a-f0-9]{32,}/i);

			const linkPath = path.join(root, "release-input-link.json");
			fs.symlinkSync(inputPath, linkPath);
			const linked = runCli(["--input", linkPath], { cwd, isolated });
			assert.notEqual(linked.status, 0);
			assert.equal(linked.stdout, "");
			assert.equal(linked.stderr.trim(), "context-release: input-unavailable");
			assert.equal(linked.stderr.includes(inputPath), false);
			assert.equal(linked.stderr.includes(linkPath), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("validates CLI argument errors without echoing paths", () => {
		assert.throws(
			() => parseArgs(["--input"]),
			(error: unknown) =>
				error instanceof ContextReleaseCliError && error.code === "missing-value",
		);
		assert.throws(
			() => parseArgs(["--input", "a", "--input", "b"]),
			(error: unknown) =>
				error instanceof ContextReleaseCliError && error.code === "duplicate-argument",
		);
		assert.throws(
			() => parseArgs(["--scenarios"]),
			(error: unknown) =>
				error instanceof ContextReleaseCliError && error.code === "missing-value",
		);
		assert.throws(
			() => parseArgs(["--wat"]),
			(error: unknown) =>
				error instanceof ContextReleaseCliError && error.code === "unknown-argument",
		);
	});
});
