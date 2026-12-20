/**
 * Phase 10 strict offline release gate and sanitized report aggregator.
 *
 * Pure local module: it never reads chats, epistemic ledgers, credentials,
 * data/ or the network by itself and only summarizes supplied sanitized
 * aggregates plus the frozen synthetic scenario registry. Reports contain
 * fixed enums, fixed missing codes and aggregate numbers only — never raw
 * text, ids, paths, model/provider names or hashes.
 *
 * Fail-closed rules (docs/context-optimization-plan.md §15):
 *   - registered scenarios are coverage, never evaluated passes;
 *   - automatic, human and long-term evidence are reported separately;
 *   - paired baseline/candidate values, confidence intervals and explicit
 *     long-term non-regression evidence are required; complete single-version
 *     samples or arbitrary "provided" flags never substitute for them;
 *   - any candidate decline (quality dimension, retention, recurrence, cost)
 *     blocks/rolls back; missing/unknown evidence retains the baseline;
 *   - all stages disabled is not an approvable release state;
 *   - unknown/unpriced cost blocks; missing stage/evidence fails closed.
 */

import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	CONTEXT_QUALITY_CATEGORY_EXPECTATIONS,
	CONTEXT_QUALITY_DIMENSIONS,
	CONTEXT_EXPECTED_SCENARIO_COUNT,
	summarizeContextScenarios,
	type ContextQualityDimension,
} from "../src/core/context-replay.ts";
import { MODEL_EFFECTIVENESS_MIN_SAMPLE } from "../src/core/model-effectiveness.ts";
import {
	ContextReplayCliError,
	readRegularFileNoFollow,
	readScenarioFixture,
} from "./context-replay.ts";

export const CONTEXT_RELEASE_KIND = "phase10-context-release";
export const CONTEXT_RELEASE_VERSION = "phase10-v2";

export const RELEASE_STAGE_IDS = [
	"phase0", "phase1", "phase2", "phase3", "phase4", "phase5",
	"phase6", "phase7", "phase8", "phase9", "phase10",
] as const;
export type ReleaseStageId = (typeof RELEASE_STAGE_IDS)[number];

const SCENARIO_STATUSES = ["pass", "fail", "missing", "severe_regression"] as const;
type ScenarioStatus = (typeof SCENARIO_STATUSES)[number];
const SCENARIO_OUTCOMES = ["pass", "fail", "missing", "severe_regression", "invalid"] as const;
type ScenarioOutcome = (typeof SCENARIO_OUTCOMES)[number];
const STAGE_SWITCH_STATES = ["active", "disabled", "rolled-back"] as const;
type StageSwitchState = (typeof STAGE_SWITCH_STATES)[number];
const STAGE_EVIDENCE_STATES = ["provided", "missing", "not-applicable", "invalid"] as const;
type StageEvidenceState = (typeof STAGE_EVIDENCE_STATES)[number];
const ACTION_VALUES = ["proceed", "keep-baseline", "stop", "rollback"] as const;
type ReleaseAction = (typeof ACTION_VALUES)[number];
const COST_STATES = ["no-calls", "complete", "lower-bound", "unknown", "subscription"] as const;
type CostState = (typeof COST_STATES)[number];
const METRIC_STATES = ["observed", "no-denominator", "missing"] as const;
type MetricState = (typeof METRIC_STATES)[number];
const CONFIDENCE_STATES = ["ok", "missing", "invalid"] as const;
type ConfidenceState = (typeof CONFIDENCE_STATES)[number];
const COST_CHANNEL_IDS = ["api", "subscription", "claude-code", "acp", "custom", "synthetic", "unknown"] as const;
const EPS = 1e-9;

interface Counts { registered: number; evaluated: number; passed: number; failed: number; missing: number; severe: number; invalid: number; }
interface Tallies { aWins: number; bWins: number; ties: number; missing: number; blocked: number; excluded: number; }
interface ScenarioEntry { id: string; category: string; dimensions: ContextQualityDimension[]; }
interface ScenarioCoverageReport {
	expected: number;
	registered: number;
	registryScenarioCount: number;
	registryInvalid: number;
	duplicateIds: number;
	unknownCategories: number;
	allRegistered: boolean;
	evaluated: number;
	passed: number;
	failed: number;
	missing: number;
	severe: number;
	invalid: number;
	byCategory: Record<string, Counts>;
	byDimension: Record<string, Counts>;
}
interface ReviewLayerSummary {
	state: "complete" | "incomplete" | "missing" | "invalid";
	expectedCells: number;
	judgedCells: number;
	blockingEvents: number;
	severeFailures: number;
	regressions: number;
	totals: Tallies;
	dimensions: Record<string, Tallies>;
}
interface FollowupMetric { state: MetricState; numerator: number; denominator: number; missing: number; }
interface FollowupRole {
	followUp24h: FollowupMetric;
	followUp7d: FollowupMetric;
	highConfidenceErrorRecurrence: FollowupMetric & { initialHighConfidenceMisses: number };
}
interface FollowupReportParsed {
	roles: { teacher: FollowupRole; examiner: FollowupRole };
	totals: {
		followUp24h: FollowupMetric;
		followUp7d: FollowupMetric;
		highConfidenceErrorRecurrence: FollowupMetric & { initialHighConfidenceMisses: number };
	};
	ledgerComplete: boolean;
	reportedMissing: number;
	noSample24h: boolean;
	noSample7d: boolean;
	lowSample: boolean;
	complete: boolean;
}
interface LongTermSummary {
	state: "complete" | "incomplete" | "missing" | "invalid";
	roles: { teacher: FollowupRole; examiner: FollowupRole };
	totals: {
		followUp24h: FollowupMetric;
		followUp7d: FollowupMetric;
		highConfidenceErrorRecurrence: FollowupMetric & { initialHighConfidenceMisses: number };
	};
	noSample24h: boolean;
	noSample7d: boolean;
	lowSample: boolean;
	ledgerComplete: boolean;
	reportedMissing: number;
	paired: boolean;
	pairingOk: boolean;
	noRegression: boolean;
	confidenceState: ConfidenceState;
}
interface CostReportParsed {
	state: "complete" | "unknown" | "no-calls" | "invalid";
	costState: CostState | "missing";
	calls: number;
	knownCalls: number;
	unknownCalls: number;
	subscriptionCalls: number;
	knownUsd: number;
	unknownCostReasonCount: number;
	channels: Record<string, number>;
}
interface CostReleaseSummary {
	state: "complete" | "unknown" | "no-calls" | "missing" | "invalid";
	costState: CostState | "missing";
	calls: number;
	knownCalls: number;
	unknownCalls: number;
	subscriptionCalls: number;
	knownUsd: number | null;
	unknownCostReasonCount: number;
	controlled: boolean;
	checksOk: boolean;
	paired: boolean;
	noRegression: boolean;
	confidenceState: ConfidenceState;
	baselineKnownUsd: number | null;
	deltaKnownUsd: number | null;
}
interface ReplayReleaseSummary {
	state: "observed" | "missing" | "invalid";
	projectionValidChats: number;
	projectionInvalidChats: number;
	futureMessagesDropped: number;
	futureSideMessagesDropped: number;
	scenarioRegistryValid: boolean;
	safetyChecksOk: boolean;
}
interface StageReportItem {
	stage: ReleaseStageId;
	switchState: StageSwitchState | "missing";
	evidence: StageEvidenceState;
	fallback: "new-path" | "baseline" | "invalid" | "unknown";
}
interface StageSummary {
	total: number;
	active: number;
	disabled: number;
	rolledBack: number;
	evidenceMissing: number;
	evidenceInvalid: number;
	recordsMissing: number;
	invalidEntries: number;
	items: StageReportItem[];
}

export interface ContextReleaseReport {
	kind: typeof CONTEXT_RELEASE_KIND;
	version: typeof CONTEXT_RELEASE_VERSION;
	decision: "approved" | "blocked";
	action: ReleaseAction;
	realModelQualityConclusion: "not-established";
	evidenceBasis: "supplied-aggregates-only";
	scenarios: ScenarioCoverageReport;
	quality: {
		automatic: ReviewLayerSummary;
		human: ReviewLayerSummary;
		longTerm: LongTermSummary;
		dimensions: Array<{
			dimension: ContextQualityDimension;
			scenarios: Counts;
			automatic: Tallies;
			human: Tallies;
			longTerm: "reported-separately";
		}>;
		severeRegressions: number;
	};
	cost: CostReleaseSummary;
	replay: ReplayReleaseSummary;
	stages: StageSummary;
	rollback: { required: boolean; stages: ReleaseStageId[] };
	blockedReasons: string[];
	missing: string[];
	invalidInputs: number;
	checks: {
		offlineOnly: true;
		networkRequests: 0;
		writesPerformed: 0;
		rawContentInReport: false;
		identifiersInReport: false;
		hashesInReport: false;
		registeredScenariosCountedAsPassed: false;
		missingStatesExplicit: true;
		failClosed: true;
	};
	limitations: string[];
}

const RELEASE_LIMITATIONS = [
	"Only supplied sanitized aggregates are summarized; this gate never fabricates measurements or quality conclusions.",
	"Registered synthetic scenarios are registry coverage, not evidence that any scenario was evaluated or passed.",
	"Automatic blind judging is advisory; human review and long-term follow-up are reported separately and required.",
	"Paired baseline/candidate values, confidence intervals and non-regression evidence are required; complete single-version samples do not approve.",
	"Confidence intervals are checked structurally against supplied paired values and the zero non-regression boundary; no statistical threshold is invented.",
	"Automatically approved means all supplied gates passed; equivalence is still not claimed.",
	"Unknown cost, missing stage evidence and insufficient 24h/7d samples retain the baseline.",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}
function isNonNegInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isNum(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
function zeroCounts(): Counts {
	return { registered: 0, evaluated: 0, passed: 0, failed: 0, missing: 0, severe: 0, invalid: 0 };
}
function zeroTallies(): Tallies {
	return { aWins: 0, bWins: 0, ties: 0, missing: 0, blocked: 0, excluded: 0 };
}
function addOutcome(counts: Counts, outcome: ScenarioOutcome): void {
	switch (outcome) {
		case "pass": counts.evaluated++; counts.passed++; break;
		case "fail": counts.evaluated++; counts.failed++; break;
		case "severe_regression": counts.evaluated++; counts.severe++; break;
		case "missing": counts.missing++; break;
		case "invalid": counts.invalid++; break;
	}
}

function extractScenarioEntries(raw: unknown): ScenarioEntry[] {
	if (!Array.isArray(raw)) return [];
	const entries: ScenarioEntry[] = [];
	const seen = new Set<string>();
	const knownCategories = new Set<string>(CONTEXT_QUALITY_CATEGORY_EXPECTATIONS.map((e) => e.category));
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const { id, category } = item;
		if (!isNonEmptyString(id) || seen.has(id) || !isNonEmptyString(category) || !knownCategories.has(category)) continue;
		const rawDimensions = item.dimensions;
		if (!Array.isArray(rawDimensions) || rawDimensions.length === 0) continue;
		const dimensions: ContextQualityDimension[] = [];
		let valid = true;
		for (const value of rawDimensions) {
			if (
				typeof value !== "string" ||
				!(CONTEXT_QUALITY_DIMENSIONS as readonly string[]).includes(value) ||
				dimensions.includes(value as ContextQualityDimension)
			) {
				valid = false;
				break;
			}
			dimensions.push(value as ContextQualityDimension);
		}
		if (!valid) continue;
		seen.add(id);
		entries.push({ id, category, dimensions });
	}
	return entries;
}

function summarizeScenarios(raw: unknown, resultsRaw: unknown) {
	const registry = summarizeContextScenarios(raw);
	const entries = extractScenarioEntries(raw);
	const registryIds = new Set(entries.map((entry) => entry.id));
	const outcomes = new Map<string, ScenarioOutcome>();
	let evaluationMissing = false;
	let evaluationInvalid = false;
	let resultsProvided = false;

	if (resultsRaw !== undefined && resultsRaw !== null) {
		resultsProvided = true;
		if (!Array.isArray(resultsRaw)) {
			evaluationInvalid = true;
		} else {
			const seen = new Set<string>();
			for (const item of resultsRaw) {
				if (!isRecord(item) || !isNonEmptyString(item.id) || typeof item.status !== "string") {
					evaluationInvalid = true;
					continue;
				}
				if (!(SCENARIO_STATUSES as readonly string[]).includes(item.status)) {
					evaluationInvalid = true;
					continue;
				}
				const id = item.id;
				if (seen.has(id)) {
					evaluationInvalid = true;
					outcomes.set(id, "invalid");
					continue;
				}
				seen.add(id);
				if (!registryIds.has(id)) {
					evaluationInvalid = true;
					continue;
				}
				outcomes.set(id, item.status as ScenarioStatus);
			}
		}
	} else {
		evaluationMissing = true;
	}

	const byCategory: Record<string, Counts> = {};
	for (const { category } of CONTEXT_QUALITY_CATEGORY_EXPECTATIONS) byCategory[category] = zeroCounts();
	const byDimension: Record<string, Counts> = {};
	for (const dimension of CONTEXT_QUALITY_DIMENSIONS) byDimension[dimension] = zeroCounts();
	const totals = zeroCounts();
	totals.registered = entries.length;
	for (const entry of entries) {
		const outcome = outcomes.get(entry.id) ?? "missing";
		addOutcome(totals, outcome);
		const categoryCounts = byCategory[entry.category];
		if (categoryCounts) {
			categoryCounts.registered++;
			addOutcome(categoryCounts, outcome);
		}
		for (const dimension of entry.dimensions) {
			const dimensionCounts = byDimension[dimension];
			if (dimensionCounts) {
				dimensionCounts.registered++;
				addOutcome(dimensionCounts, outcome);
			}
		}
	}
	const expected = CONTEXT_EXPECTED_SCENARIO_COUNT;
	const allRegistered =
		registry.allScenariosValid &&
		entries.length === expected &&
		registry.scenarioCount === expected &&
		registry.invalidScenarioCount === 0 &&
		registry.duplicateIdCount === 0 &&
		registry.unknownCategoryCount === 0;
	const evaluationIncomplete =
		!resultsProvided ||
		evaluationMissing ||
		totals.missing > 0 ||
		totals.invalid > 0 ||
		totals.evaluated !== totals.registered;
	return {
		report: {
			expected,
			registered: entries.length,
			registryScenarioCount: registry.scenarioCount,
			registryInvalid: registry.invalidScenarioCount,
			duplicateIds: registry.duplicateIdCount,
			unknownCategories: registry.unknownCategoryCount,
			allRegistered,
			evaluated: totals.evaluated,
			passed: totals.passed,
			failed: totals.failed,
			missing: totals.missing,
			severe: totals.severe,
			invalid: totals.invalid,
			byCategory,
			byDimension,
		} satisfies ScenarioCoverageReport,
		evaluationMissing,
		evaluationInvalid,
		evaluationIncomplete,
		evaluationFailed: totals.failed > 0,
		evaluationSevere: totals.severe > 0,
	};
}

function parseTallies(value: unknown): Tallies | null {
	if (!isRecord(value)) return null;
	const out = zeroTallies();
	for (const key of ["aWins", "bWins", "ties", "missing", "blocked", "excluded"] as const) {
		if (!isNonNegInt(value[key])) return null;
		out[key] = value[key];
	}
	return out;
}

function summarizeReviewLayer(raw: unknown): ReviewLayerSummary {
	const emptyDimensions: Record<string, Tallies> = {};
	for (const dimension of CONTEXT_QUALITY_DIMENSIONS) emptyDimensions[dimension] = zeroTallies();
	const base: ReviewLayerSummary = {
		state: "missing",
		expectedCells: 0,
		judgedCells: 0,
		blockingEvents: 0,
		severeFailures: 0,
		regressions: 0,
		totals: zeroTallies(),
		dimensions: emptyDimensions,
	};
	if (raw === undefined || raw === null) return base;
	const invalid: ReviewLayerSummary = { ...base, state: "invalid" };
	if (!isRecord(raw)) return invalid;
	if (
		raw.totalScore !== null ||
		raw.equivalence !== "not_claimed" ||
		(raw.baselineVersion !== "A" && raw.baselineVersion !== "B")
	) return invalid;
	if (
		!isNonNegInt(raw.expectedCells) ||
		!isNonNegInt(raw.judgedCells) ||
		raw.judgedCells > raw.expectedCells ||
		!Array.isArray(raw.tallies) ||
		!Array.isArray(raw.blocking) ||
		!Array.isArray(raw.blockedPacketIds) ||
		!isRecord(raw.orientationBalance) ||
		!isNonNegInt(raw.orientationBalance.aLeft) ||
		!isNonNegInt(raw.orientationBalance.bLeft)
	) return invalid;

	const dimensions: Record<string, Tallies> = {};
	const tallies = zeroTallies();
	let blockingEvents = 0;
	for (const blocking of raw.blocking) {
		if (
			!isRecord(blocking) ||
			typeof blocking.packetId !== "string" ||
			typeof blocking.runId !== "string" ||
			typeof blocking.itemId !== "string" ||
			typeof blocking.reason !== "string" ||
			typeof blocking.dimension !== "string" ||
			!(CONTEXT_QUALITY_DIMENSIONS as readonly string[]).includes(blocking.dimension) ||
			(blocking.severeFailure !== "left" && blocking.severeFailure !== "right" && blocking.severeFailure !== "both")
		) return invalid;
		blockingEvents++;
	}
	for (const packetId of raw.blockedPacketIds) {
		if (typeof packetId !== "string" || packetId.length === 0) return invalid;
	}
	if (raw.tallies.length !== CONTEXT_QUALITY_DIMENSIONS.length) return invalid;
	const seenDimensions = new Set<string>();
	for (const entry of raw.tallies) {
		if (!isRecord(entry) || typeof entry.dimension !== "string") return invalid;
		const dimension = entry.dimension;
		if (
			!(CONTEXT_QUALITY_DIMENSIONS as readonly string[]).includes(dimension) ||
			seenDimensions.has(dimension)
		) return invalid;
		const parsed = parseTallies(entry);
		if (parsed === null) return invalid;
		seenDimensions.add(dimension);
		dimensions[dimension] = parsed;
		for (const key of Object.keys(tallies) as Array<keyof Tallies>) tallies[key] += parsed[key];
	}
	if (seenDimensions.size !== CONTEXT_QUALITY_DIMENSIONS.length) return invalid;

	const baselineIsA = raw.baselineVersion === "A";
	let regressions = 0;
	for (const dimension of CONTEXT_QUALITY_DIMENSIONS) {
		const tally = dimensions[dimension]!;
		const baselineWins = baselineIsA ? tally.aWins : tally.bWins;
		const candidateWins = baselineIsA ? tally.bWins : tally.aWins;
		if (baselineWins > candidateWins) regressions++;
	}
	const complete = raw.expectedCells > 0 && raw.judgedCells === raw.expectedCells && tallies.missing === 0;
	return {
		state: complete ? "complete" : "incomplete",
		expectedCells: raw.expectedCells,
		judgedCells: raw.judgedCells,
		blockingEvents,
		severeFailures: blockingEvents,
		regressions,
		totals: tallies,
		dimensions,
	};
}

function zeroMetric(): FollowupMetric {
	return { state: "no-denominator", numerator: 0, denominator: 0, missing: 0 };
}
function zeroRole(): FollowupRole {
	const metric = zeroMetric();
	return {
		followUp24h: { ...metric },
		followUp7d: { ...metric },
		highConfidenceErrorRecurrence: { ...metric, initialHighConfidenceMisses: 0 },
	};
}
function emptyLongTermSummary(state: "missing" | "invalid"): LongTermSummary {
	const role = zeroRole();
	return {
		state,
		roles: { teacher: structuredClone(role), examiner: structuredClone(role) },
		totals: {
			followUp24h: zeroMetric(),
			followUp7d: zeroMetric(),
			highConfidenceErrorRecurrence: { ...zeroMetric(), initialHighConfidenceMisses: 0 },
		},
		noSample24h: true,
		noSample7d: true,
		lowSample: false,
		ledgerComplete: false,
		reportedMissing: 0,
		paired: false,
		pairingOk: false,
		noRegression: false,
		confidenceState: "missing",
	};
}
function parseMetric(value: unknown): FollowupMetric | null {
	if (
		!isRecord(value) ||
		typeof value.state !== "string" ||
		!(METRIC_STATES as readonly string[]).includes(value.state) ||
		!isNonNegInt(value.numerator) ||
		!isNonNegInt(value.denominator) ||
		!isNonNegInt(value.missing) ||
		value.numerator > value.denominator
	) return null;
	return {
		state: value.state as MetricState,
		numerator: value.numerator,
		denominator: value.denominator,
		missing: value.missing,
	};
}
function sumMetrics(metrics: readonly FollowupMetric[]): FollowupMetric {
	let numerator = 0, denominator = 0, missing = 0;
	for (const metric of metrics) {
		numerator += metric.numerator;
		denominator += metric.denominator;
		missing += metric.missing;
	}
	const state: MetricState =
		denominator > 0 ? (missing > 0 ? "missing" : "observed") : missing > 0 ? "missing" : "no-denominator";
	return { state, numerator, denominator, missing };
}
function parseFollowupReport(raw: unknown): FollowupReportParsed | null {
	if (
		!isRecord(raw) ||
		raw.kind !== "phase0-context-followup" ||
		raw.observationOnly !== true ||
		raw.eventsUsedAsHistoricalInput !== false ||
		raw.realModelQualityConclusion !== "not-established" ||
		!isRecord(raw.roles) ||
		!isRecord(raw.checks) ||
		raw.checks.sourceReadOnly !== true ||
		raw.checks.writesPerformed !== 0 ||
		raw.checks.networkRequests !== 0 ||
		raw.checks.rawContentInReport !== false ||
		raw.checks.identifiersInReport !== false ||
		raw.checks.hashesInReport !== false ||
		!isRecord(raw.eventLedger) ||
		typeof raw.eventLedger.complete !== "boolean" ||
		!Array.isArray(raw.missing) ||
		!raw.missing.every((entry) => typeof entry === "string")
	) return null;
	const parseRole = (role: unknown): FollowupRole | null => {
		if (!isRecord(role)) return null;
		const followUp24h = parseMetric(role.followUp24h);
		const followUp7d = parseMetric(role.followUp7d);
		const recurrenceRaw = role.highConfidenceErrorRecurrence;
		if (!isRecord(recurrenceRaw)) return null;
		const recurrence = parseMetric(recurrenceRaw);
		if (
			followUp24h === null || followUp7d === null || recurrence === null ||
			!isNonNegInt(recurrenceRaw.initialHighConfidenceMisses)
		) return null;
		return {
			followUp24h,
			followUp7d,
			highConfidenceErrorRecurrence: {
				...recurrence,
				initialHighConfidenceMisses: recurrenceRaw.initialHighConfidenceMisses,
			},
		};
	};
	const teacher = parseRole(raw.roles.teacher);
	const examiner = parseRole(raw.roles.examiner);
	if (teacher === null || examiner === null) return null;
	const follow24 = sumMetrics([teacher.followUp24h, examiner.followUp24h]);
	const follow7d = sumMetrics([teacher.followUp7d, examiner.followUp7d]);
	const recurrenceBase = sumMetrics([
		teacher.highConfidenceErrorRecurrence,
		examiner.highConfidenceErrorRecurrence,
	]);
	const recurrence = {
		...recurrenceBase,
		initialHighConfidenceMisses:
			teacher.highConfidenceErrorRecurrence.initialHighConfidenceMisses +
			examiner.highConfidenceErrorRecurrence.initialHighConfidenceMisses,
	};
	const noSample24h = follow24.denominator === 0;
	const noSample7d = follow7d.denominator === 0;
	const lowSample =
		(!noSample24h && follow24.denominator < MODEL_EFFECTIVENESS_MIN_SAMPLE) ||
		(!noSample7d && follow7d.denominator < MODEL_EFFECTIVENESS_MIN_SAMPLE);
	const ledgerComplete = raw.eventLedger.complete === true;
	const complete =
		!noSample24h && !noSample7d && !lowSample &&
		follow24.state === "observed" && follow7d.state === "observed" &&
		recurrence.state === "observed" &&
		follow24.missing === 0 && follow7d.missing === 0 && recurrence.missing === 0 &&
		ledgerComplete && raw.missing.length === 0;
	return {
		roles: { teacher, examiner },
		totals: { followUp24h: follow24, followUp7d: follow7d, highConfidenceErrorRecurrence: recurrence },
		ledgerComplete,
		reportedMissing: raw.missing.length,
		noSample24h,
		noSample7d,
		lowSample,
		complete,
	};
}
function summaryFromFollowup(parsed: FollowupReportParsed, state?: LongTermSummary["state"]): LongTermSummary {
	return {
		state: state ?? (parsed.complete ? "complete" : "incomplete"),
		roles: parsed.roles,
		totals: parsed.totals,
		noSample24h: parsed.noSample24h,
		noSample7d: parsed.noSample7d,
		lowSample: parsed.lowSample,
		ledgerComplete: parsed.ledgerComplete,
		reportedMissing: parsed.reportedMissing,
		paired: false,
		pairingOk: false,
		noRegression: false,
		confidenceState: "missing",
	};
}
interface Interval {
	lower: number;
	upper: number;
}
function parseInterval(raw: unknown): Interval | null {
	if (!isRecord(raw) || !isNum(raw.lower) || !isNum(raw.upper) || raw.lower > raw.upper) return null;
	return { lower: raw.lower, upper: raw.upper };
}
function contains(diff: number, interval: Interval): boolean {
	return interval.lower <= diff + EPS && interval.upper >= diff - EPS;
}
function intervalNoWorse(higherIsBetter: boolean, diff: number, interval: Interval): boolean {
	return higherIsBetter
		? diff >= -EPS && interval.lower >= -EPS
		: diff <= EPS && interval.upper <= EPS;
}
function ratioNoWorse(base: FollowupMetric, candidate: FollowupMetric, higherIsBetter: boolean): boolean {
	if (base.denominator === 0 && candidate.denominator === 0) return true;
	if (base.denominator === 0 || candidate.denominator === 0) return false;
	const left = candidate.numerator * base.denominator;
	const right = base.numerator * candidate.denominator;
	return higherIsBetter ? left >= right : left <= right;
}

function summarizeLongTerm(raw: unknown): LongTermSummary {
	if (raw === undefined || raw === null) return emptyLongTermSummary("missing");
	if (!isRecord(raw)) return emptyLongTermSummary("invalid");
	if (raw.kind === "phase0-context-followup") {
		const parsed = parseFollowupReport(raw);
		return parsed ? summaryFromFollowup(parsed) : emptyLongTermSummary("invalid");
	}
	if (!("baseline" in raw) || !("candidate" in raw)) return emptyLongTermSummary("invalid");
	const baseline = parseFollowupReport(raw.baseline);
	const candidate = parseFollowupReport(raw.candidate);
	if (baseline === null || candidate === null) return emptyLongTermSummary("invalid");

	const result = summaryFromFollowup(
		candidate,
		baseline.complete && candidate.complete ? "complete" : "incomplete",
	);
	result.paired = true;
	result.ledgerComplete = baseline.ledgerComplete && candidate.ledgerComplete;

	// Pairing: same denominators, states observed, sufficient totals.
	let pairingOk = true;
	const checkPair = (base: FollowupMetric, cand: FollowupMetric, total: boolean): boolean => {
		if (base.denominator !== cand.denominator) pairingOk = false;
		if (base.state !== cand.state || base.missing !== 0 || cand.missing !== 0) pairingOk = false;
		if (total && base.denominator < MODEL_EFFECTIVENESS_MIN_SAMPLE) pairingOk = false;
		if (base.denominator > 0 && cand.denominator !== base.denominator) pairingOk = false;
		return pairingOk;
	};
	checkPair(baseline.totals.followUp24h, candidate.totals.followUp24h, true);
	checkPair(baseline.totals.followUp7d, candidate.totals.followUp7d, true);
	checkPair(baseline.totals.highConfidenceErrorRecurrence, candidate.totals.highConfidenceErrorRecurrence, true);
	for (const role of ["teacher", "examiner"] as const) {
		checkPair(baseline.roles[role].followUp24h, candidate.roles[role].followUp24h, false);
		checkPair(baseline.roles[role].followUp7d, candidate.roles[role].followUp7d, false);
		checkPair(
			baseline.roles[role].highConfidenceErrorRecurrence,
			candidate.roles[role].highConfidenceErrorRecurrence,
			false,
		);
	}
	result.pairingOk = pairingOk;

	let noRegression = pairingOk && baseline.complete && candidate.complete;
	for (const metric of ["followUp24h", "followUp7d"] as const) {
		if (!ratioNoWorse(baseline.totals[metric], candidate.totals[metric], true)) noRegression = false;
		for (const role of ["teacher", "examiner"] as const) {
			if (!ratioNoWorse(baseline.roles[role][metric], candidate.roles[role][metric], true)) noRegression = false;
		}
	}
	if (
		!ratioNoWorse(
			baseline.totals.highConfidenceErrorRecurrence,
			candidate.totals.highConfidenceErrorRecurrence,
			false,
		)
	) noRegression = false;
	for (const role of ["teacher", "examiner"] as const) {
		if (
			!ratioNoWorse(
				baseline.roles[role].highConfidenceErrorRecurrence,
				candidate.roles[role].highConfidenceErrorRecurrence,
				false,
			)
		) noRegression = false;
	}

	if (!isRecord(raw.confidence)) {
		result.confidenceState = "missing";
		result.noRegression = false;
		return result;
	}
	const conf = raw.confidence;
	const intervals = {
		followUp24h: parseInterval(conf.followUp24h),
		followUp7d: parseInterval(conf.followUp7d),
		highConfidenceErrorRecurrence: parseInterval(conf.highConfidenceErrorRecurrence),
	};
	if (intervals.followUp24h === null || intervals.followUp7d === null || intervals.highConfidenceErrorRecurrence === null) {
		result.confidenceState = "invalid";
		result.noRegression = false;
		return result;
	}
	const metricChecks = [
		["followUp24h", true] as const,
		["followUp7d", true] as const,
		["highConfidenceErrorRecurrence", false] as const,
	];
	for (const [key, higherIsBetter] of metricChecks) {
		const base = baseline.totals[key];
		const cand = candidate.totals[key];
		if (base.denominator === 0 || cand.denominator === 0) {
			result.confidenceState = "invalid";
			result.noRegression = false;
			return result;
		}
		const diff = cand.numerator / cand.denominator - base.numerator / base.denominator;
		const interval = intervals[key]!;
		if (!contains(diff, interval)) {
			result.confidenceState = "invalid";
			result.noRegression = false;
			return result;
		}
		if (!intervalNoWorse(higherIsBetter, diff, interval)) noRegression = false;
	}
	result.confidenceState = "ok";
	result.noRegression = noRegression;
	return result;
}

function parseCostReport(raw: unknown): CostReportParsed | null {
	if (
		!isRecord(raw) ||
		raw.kind !== "phase1-context-cost" ||
		!isRecord(raw.coverage) ||
		!isRecord(raw.totals) ||
		!isRecord(raw.totals.cost) ||
		!isRecord(raw.totals.unknownCostReasons) ||
		!isRecord(raw.checks)
	) return null;
	const checks = raw.checks;
	const cost = raw.totals.cost;
	if (
		typeof cost.state !== "string" ||
		!(COST_STATES as readonly string[]).includes(cost.state) ||
		!isNonNegInt(raw.coverage.calls) ||
		!isNonNegInt(raw.totals.calls) ||
		!isNonNegInt(cost.knownCalls) ||
		!isNonNegInt(cost.unknownCalls) ||
		!isNonNegInt(cost.subscriptionCalls) ||
		!isNum(cost.knownUsd) || cost.knownUsd < 0 ||
		checks.writesPerformed !== 0 ||
		checks.networkRequests !== 0 ||
		checks.rawContentInReport !== false ||
		checks.identifiersInReport !== false ||
		checks.modelNamesInReport !== false ||
		checks.pathsInReport !== false ||
		checks.hashesInReport !== false
	) return null;
	let unknownCostReasonCount = 0;
	for (const value of Object.values(raw.totals.unknownCostReasons)) {
		if (!isNonNegInt(value)) return null;
		if (value > 0) unknownCostReasonCount++;
	}
	const channels: Record<string, number> = {};
	if (!Array.isArray(raw.groups)) return null;
	for (const group of raw.groups) {
		if (
			!isRecord(group) ||
			typeof group.channel !== "string" ||
			!(COST_CHANNEL_IDS as readonly string[]).includes(group.channel) ||
			!isNonNegInt(group.calls) ||
			!isRecord(group.cost) ||
			!isNonNegInt(group.cost.knownCalls) ||
			!isNonNegInt(group.cost.unknownCalls) ||
			!isNonNegInt(group.cost.subscriptionCalls) ||
			!isNum(group.cost.knownUsd) || group.cost.knownUsd < 0
		) return null;
		channels[group.channel] = (channels[group.channel] ?? 0) + group.cost.knownUsd;
		if (group.cost.state !== "complete" || group.cost.unknownCalls !== 0 || group.cost.subscriptionCalls !== 0) {
			channels.__incomplete = 1;
		}
	}
	const calls = raw.totals.calls;
	const knownCalls = cost.knownCalls;
	const unknownCalls = cost.unknownCalls;
	const subscriptionCalls = cost.subscriptionCalls;
	const costState = cost.state as CostState;
	let state: CostReportParsed["state"];
	if (calls === 0 || costState === "no-calls") state = "no-calls";
	else if (
		costState === "complete" &&
		unknownCalls === 0 &&
		subscriptionCalls === 0 &&
		knownCalls === calls &&
		raw.coverage.calls === calls &&
		unknownCostReasonCount === 0 &&
		channels.__incomplete === undefined
	) state = "complete";
	else state = "unknown";
	delete channels.__incomplete;
	return {
		state,
		costState,
		calls,
		knownCalls,
		unknownCalls,
		subscriptionCalls,
		knownUsd: cost.knownUsd,
		unknownCostReasonCount,
		channels,
	};
}
function costSummaryFrom(parsed: CostReportParsed): CostReleaseSummary {
	return {
		state: parsed.state,
		costState: parsed.costState,
		calls: parsed.calls,
		knownCalls: parsed.knownCalls,
		unknownCalls: parsed.unknownCalls,
		subscriptionCalls: parsed.subscriptionCalls,
		knownUsd: parsed.knownUsd,
		unknownCostReasonCount: parsed.unknownCostReasonCount,
		controlled: parsed.state === "complete",
		checksOk: true,
		paired: false,
		noRegression: false,
		confidenceState: "missing",
		baselineKnownUsd: null,
		deltaKnownUsd: null,
	};
}
function summarizeCost(raw: unknown): CostReleaseSummary {
	const missing: CostReleaseSummary = {
		state: "missing",
		costState: "missing",
		calls: 0,
		knownCalls: 0,
		unknownCalls: 0,
		subscriptionCalls: 0,
		knownUsd: null,
		unknownCostReasonCount: 0,
		controlled: false,
		checksOk: false,
		paired: false,
		noRegression: false,
		confidenceState: "missing",
		baselineKnownUsd: null,
		deltaKnownUsd: null,
	};
	if (raw === undefined || raw === null) return missing;
	if (!isRecord(raw)) return { ...missing, state: "invalid" };
	if (raw.kind === "phase1-context-cost") {
		const parsed = parseCostReport(raw);
		return parsed ? costSummaryFrom(parsed) : { ...missing, state: "invalid" };
	}
	if (!("baseline" in raw) || !("candidate" in raw)) return { ...missing, state: "invalid" };
	const baseline = parseCostReport(raw.baseline);
	const candidate = parseCostReport(raw.candidate);
	if (baseline === null || candidate === null) return { ...missing, state: "invalid" };
	const result = costSummaryFrom(candidate);
	result.paired = true;
	result.baselineKnownUsd = baseline.knownUsd;
	result.deltaKnownUsd = candidate.knownUsd - baseline.knownUsd;
	if (baseline.state !== "complete" || candidate.state !== "complete") {
		result.state =
			baseline.state === "no-calls" && candidate.state === "no-calls" ? "no-calls" : "unknown";
		return result;
	}
	let noRegression =
		candidate.knownUsd <= baseline.knownUsd + EPS &&
		result.deltaKnownUsd <= EPS;
	const baseKeys = Object.keys(baseline.channels).sort();
	const candKeys = Object.keys(candidate.channels).sort();
	if (baseKeys.length !== candKeys.length || baseKeys.some((key, index) => key !== candKeys[index])) {
		noRegression = false;
	} else {
		for (const key of baseKeys) {
			if (candidate.channels[key]! > baseline.channels[key]! + EPS) noRegression = false;
		}
	}
	if (!isRecord(raw.confidence)) {
		result.confidenceState = "missing";
		result.noRegression = false;
		return result;
	}
	const interval = parseInterval(raw.confidence);
	if (interval === null) {
		result.confidenceState = "invalid";
		result.noRegression = false;
		return result;
	}
	if (!contains(result.deltaKnownUsd, interval)) {
		result.confidenceState = "invalid";
		result.noRegression = false;
		return result;
	}
	if (result.deltaKnownUsd > EPS || interval.upper > EPS) noRegression = false;
	result.confidenceState = "ok";
	result.noRegression = noRegression;
	return result;
}

function summarizeReplay(raw: unknown): ReplayReleaseSummary {
	const missing: ReplayReleaseSummary = {
		state: "missing",
		projectionValidChats: 0,
		projectionInvalidChats: 0,
		futureMessagesDropped: 0,
		futureSideMessagesDropped: 0,
		scenarioRegistryValid: false,
		safetyChecksOk: false,
	};
	if (raw === undefined || raw === null) return missing;
	if (!isRecord(raw) || raw.kind !== "phase0-context-baseline") return { ...missing, state: "invalid" };
	if (
		!isRecord(raw.replay) ||
		!isRecord(raw.replay.summary) ||
		!isRecord(raw.checks) ||
		!isRecord(raw.scenarios)
	) return { ...missing, state: "invalid" };
	const summary = raw.replay.summary;
	const checks = raw.checks;
	if (
		!isNonNegInt(summary.projectionValidChats) ||
		!isNonNegInt(summary.projectionInvalidChats) ||
		!isNonNegInt(summary.futureMessagesDropped) ||
		!isNonNegInt(summary.futureSideMessagesDropped) ||
		typeof raw.scenarios.allScenariosValid !== "boolean"
	) return { ...missing, state: "invalid" };
	const safetyChecksOk =
		checks.sourceReadOnly === true &&
		checks.writesPerformed === 0 &&
		checks.networkRequests === 0 &&
		checks.symlinksFollowed === 0 &&
		checks.rawContentInReport === false &&
		checks.identifiersInReport === false &&
		checks.hashesInReport === false &&
		checks.missingStatesExplicit === true &&
		checks.noRealModelQualityConclusion === true;
	return {
		state: "observed",
		projectionValidChats: summary.projectionValidChats,
		projectionInvalidChats: summary.projectionInvalidChats,
		futureMessagesDropped: summary.futureMessagesDropped,
		futureSideMessagesDropped: summary.futureSideMessagesDropped,
		scenarioRegistryValid: raw.scenarios.allScenariosValid === true,
		safetyChecksOk,
	};
}

function summarizeStages(raw: unknown): StageSummary {
	const items: StageReportItem[] = [];
	const byStage = new Map<ReleaseStageId, StageReportItem>();
	let invalidEntries = 0;
	if (raw !== undefined && raw !== null) {
		if (!Array.isArray(raw)) {
			invalidEntries++;
		} else {
			const seen = new Set<string>();
			for (const entry of raw) {
				if (
					!isRecord(entry) ||
					typeof entry.stage !== "string" ||
					!(RELEASE_STAGE_IDS as readonly string[]).includes(entry.stage) ||
					seen.has(entry.stage) ||
					typeof entry.switchState !== "string" ||
					!(STAGE_SWITCH_STATES as readonly string[]).includes(entry.switchState) ||
					typeof entry.evidence !== "string" ||
					!(STAGE_EVIDENCE_STATES as readonly string[]).includes(entry.evidence)
				) {
					invalidEntries++;
					continue;
				}
				seen.add(entry.stage);
				const stage = entry.stage as ReleaseStageId;
				const switchState = entry.switchState as StageSwitchState;
				const evidence =
					switchState === "disabled"
						? "not-applicable"
						: (entry.evidence as StageEvidenceState);
				byStage.set(stage, {
					stage,
					switchState,
					evidence,
					fallback:
						switchState === "active"
							? evidence === "provided"
								? "new-path"
								: "invalid"
							: "baseline",
				});
			}
		}
	}
	let active = 0, disabled = 0, rolledBack = 0, evidenceMissing = 0, evidenceInvalid = 0, recordsMissing = 0;
	for (const stage of RELEASE_STAGE_IDS) {
		let item = byStage.get(stage);
		if (item === undefined) {
			recordsMissing++;
			item = { stage, switchState: "missing", evidence: "missing", fallback: "baseline" };
		} else if (item.switchState === "active") {
			if (item.evidence === "provided") active++;
			else if (item.evidence === "invalid") evidenceInvalid++;
			else evidenceMissing++;
		} else if (item.switchState === "disabled") disabled++;
		else rolledBack++;
		items.push(item);
	}
	return {
		total: RELEASE_STAGE_IDS.length,
		active,
		disabled,
		rolledBack,
		evidenceMissing,
		evidenceInvalid,
		recordsMissing,
		invalidEntries,
		items,
	};
}

export function buildContextReleaseReport(input: unknown): ContextReleaseReport {
	const record = isRecord(input) ? input : {};
	const blockers = new Set<string>();
	let rollbackTrigger = false;
	let stopTrigger = false;
	const block = (code: string, kind: "rollback" | "stop" | "baseline"): void => {
		blockers.add(code);
		if (kind === "rollback") rollbackTrigger = true;
		else if (kind === "stop") stopTrigger = true;
	};
	let invalidInputs = isRecord(input) ? 0 : 1;
	if (!isRecord(input)) block("invalid-input", "baseline");

	const scenarios = summarizeScenarios(record.scenarios, record.scenarioResults);
	if (!scenarios.report.allRegistered) {
		if (scenarios.report.registryScenarioCount !== scenarios.report.expected) {
			block("scenarios-registration-incomplete", "baseline");
		}
		block("scenarios-invalid", "baseline");
	}
	if (scenarios.evaluationMissing) block("scenario-evaluations-missing", "baseline");
	if (scenarios.evaluationInvalid) {
		block("scenario-evaluations-invalid", "baseline");
		invalidInputs++;
	}
	if (!scenarios.evaluationMissing && !scenarios.evaluationInvalid && scenarios.evaluationIncomplete) {
		block("scenario-evaluations-incomplete", "baseline");
	}
	if (scenarios.evaluationFailed) block("scenario-failed", "stop");
	if (scenarios.evaluationSevere) block("scenario-severe-regression", "rollback");

	const summarizeLayer = (raw: unknown, prefix: string): ReviewLayerSummary => {
		const layer = summarizeReviewLayer(raw);
		if (layer.state === "missing") block(`${prefix}-review-missing`, "baseline");
		else if (layer.state === "invalid") {
			invalidInputs++;
			block(`${prefix}-review-invalid`, "baseline");
		} else if (layer.state === "incomplete") block(`${prefix}-review-incomplete`, "baseline");
		if (layer.blockingEvents > 0) block("quality-severe-regression", "rollback");
		if (layer.regressions > 0) block("quality-dimension-regression", "rollback");
		return layer;
	};
	const automatic = summarizeLayer(record.automatic, "automatic");
	const human = summarizeLayer(record.human, "human");

	const longTerm = summarizeLongTerm(record.longTerm);
	if (longTerm.state === "missing") block("long-term-missing", "baseline");
	else if (longTerm.state === "invalid") {
		invalidInputs++;
		block("long-term-invalid", "baseline");
	} else if (!longTerm.paired) {
		block("long-term-paired-evidence-missing", "baseline");
	} else {
		if (longTerm.state === "incomplete") block("long-term-incomplete", "baseline");
		if (!longTerm.pairingOk) block("long-term-pair-mismatch", "baseline");
		if (longTerm.confidenceState === "missing") block("long-term-confidence-missing", "baseline");
		else if (longTerm.confidenceState === "invalid") {
			block("long-term-confidence-invalid", "baseline");
		}
		if (longTerm.state === "complete" && longTerm.confidenceState === "ok" && !longTerm.noRegression) {
			block("long-term-regression", "rollback");
		}
	}
	if (longTerm.noSample24h) block("long-term-24h-no-sample", "baseline");
	if (longTerm.noSample7d) block("long-term-7d-no-sample", "baseline");
	if (longTerm.lowSample) block("long-term-low-sample", "baseline");
	if (
		longTerm.reportedMissing > 0 ||
		!longTerm.ledgerComplete ||
		longTerm.totals.followUp24h.missing > 0 ||
		longTerm.totals.followUp7d.missing > 0
	) block("long-term-missing-evidence", "baseline");

	const cost = summarizeCost(record.cost);
	if (cost.state === "missing") block("cost-missing", "baseline");
	else if (cost.state === "invalid") {
		invalidInputs++;
		block("cost-invalid", "baseline");
	} else if (cost.state === "no-calls") block("cost-no-calls", "baseline");
	else if (cost.state === "unknown" || !cost.controlled) block("cost-unknown", "baseline");
	if (cost.state !== "missing" && cost.state !== "invalid" && !cost.paired) {
		block("cost-paired-evidence-missing", "baseline");
	} else if (cost.paired) {
		if (cost.confidenceState === "missing") block("cost-confidence-missing", "baseline");
		else if (cost.confidenceState === "invalid") block("cost-confidence-invalid", "baseline");
		if (cost.state === "complete" && cost.confidenceState === "ok" && !cost.noRegression) {
			block("cost-regression", "rollback");
		}
	}

	const replay = summarizeReplay(record.replay);
	if (replay.state === "missing") block("replay-missing", "baseline");
	else if (replay.state === "invalid") {
		invalidInputs++;
		block("replay-invalid", "baseline");
	} else {
		if (
			replay.projectionInvalidChats > 0 ||
			replay.projectionValidChats === 0 ||
			!replay.scenarioRegistryValid
		) block("replay-projection-invalid", "baseline");
		if (!replay.safetyChecksOk) block("replay-safety-check-failed", "stop");
	}

	const stages = summarizeStages(record.stages);
	if (stages.recordsMissing > 0) block("stage-records-incomplete", "baseline");
	if (stages.evidenceMissing > 0) block("stage-evidence-missing", "baseline");
	if (stages.evidenceInvalid > 0) {
		invalidInputs++;
		block("stage-evidence-invalid", "baseline");
	}
	if (stages.invalidEntries > 0) {
		invalidInputs += stages.invalidEntries;
		block("stage-records-invalid", "baseline");
	}
	if (stages.rolledBack > 0) block("stage-rolled-back", "rollback");
	if (
		stages.recordsMissing === 0 &&
		stages.invalidEntries === 0 &&
		stages.rolledBack === 0 &&
		stages.active === 0
	) block("stages-none-active", "baseline");

	const decision = blockers.size === 0 ? "approved" : "blocked";
	const action: ReleaseAction =
		decision === "approved" ? "proceed" : rollbackTrigger ? "rollback" : stopTrigger ? "stop" : "keep-baseline";
	const severeRegressions =
		(scenarios.evaluationSevere ? scenarios.report.severe : 0) +
		automatic.blockingEvents +
		human.blockingEvents;
	const dimensions = CONTEXT_QUALITY_DIMENSIONS.map((dimension) => ({
		dimension,
		scenarios: scenarios.report.byDimension[dimension] ?? zeroCounts(),
		automatic: automatic.dimensions[dimension] ?? zeroTallies(),
		human: human.dimensions[dimension] ?? zeroTallies(),
		longTerm: "reported-separately" as const,
	}));
	const rollbackStages = rollbackTrigger
		? stages.items
				.filter((item) => item.switchState === "active" || item.switchState === "rolled-back")
				.map((item) => item.stage)
		: [];

	return {
		kind: CONTEXT_RELEASE_KIND,
		version: CONTEXT_RELEASE_VERSION,
		decision,
		action,
		realModelQualityConclusion: "not-established",
		evidenceBasis: "supplied-aggregates-only",
		scenarios: scenarios.report,
		quality: {
			automatic,
			human,
			longTerm,
			dimensions,
			severeRegressions,
		},
		cost,
		replay,
		stages,
		rollback: { required: rollbackTrigger, stages: rollbackStages },
		blockedReasons: [...blockers].sort(),
		missing: [...blockers].sort(),
		invalidInputs,
		checks: {
			offlineOnly: true,
			networkRequests: 0,
			writesPerformed: 0,
			rawContentInReport: false,
			identifiersInReport: false,
			hashesInReport: false,
			registeredScenariosCountedAsPassed: false,
			missingStatesExplicit: true,
			failClosed: true,
		},
		limitations: [...RELEASE_LIMITATIONS],
	};
}

/* --------------------------------- CLI ---------------------------------- */

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCENARIOS_PATH = path.resolve(SCRIPT_DIR, "..", "tests", "fixtures", "context-quality-scenarios.json");
const DEFAULT_MAX_INPUT_BYTES = 8 * 1024 * 1024;

export const HELP_TEXT = `Usage:
  tsx scripts/context-release.ts [--input <sanitized-release-input.json>] [--scenarios <json>]
`;

export type ContextReleaseCliErrorCode =
	| "unknown-argument" | "duplicate-argument" | "missing-value"
	| "input-unavailable" | "input-symlink" | "input-not-file"
	| "input-too-large" | "input-read-failed" | "input-invalid-json"
	| "scenarios-unavailable" | "scenarios-json-invalid";

export class ContextReleaseCliError extends Error {
	readonly code: ContextReleaseCliErrorCode;
	constructor(code: ContextReleaseCliErrorCode) {
		super(code);
		this.name = "ContextReleaseCliError";
		this.code = code;
	}
}

export interface ParsedReleaseArgs {
	mode: "report";
	scenariosPath: string;
	inputPath?: string;
}

export function parseArgs(argv: readonly string[]): ParsedReleaseArgs | { mode: "help" } {
	const args = [...argv];
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { mode: "help" };
	const values = new Map<string, string>();
	const known = new Set(["--input", "--scenarios"]);
	while (args.length > 0) {
		const token = args.shift()!;
		if (token === "--help" || token === "-h") return { mode: "help" };
		let flag = token;
		let value: string | undefined;
		const equals = token.indexOf("=");
		if (equals > 0) {
			flag = token.slice(0, equals);
			value = token.slice(equals + 1);
		}
		if (!known.has(flag)) throw new ContextReleaseCliError("unknown-argument");
		if (values.has(flag)) throw new ContextReleaseCliError("duplicate-argument");
		if (value === undefined) {
			value = args.shift();
			if (value === undefined) throw new ContextReleaseCliError("missing-value");
		}
		if (value.length === 0) throw new ContextReleaseCliError("missing-value");
		values.set(flag, value);
	}
	const scenariosPath = values.get("--scenarios") ?? DEFAULT_SCENARIOS_PATH;
	const inputPath = values.get("--input");
	return { mode: "report", scenariosPath, ...(inputPath !== undefined ? { inputPath } : {}) };
}

function readReleaseInput(inputPath: string): unknown {
	try {
		return JSON.parse(readRegularFileNoFollow(inputPath, DEFAULT_MAX_INPUT_BYTES)) as unknown;
	} catch (error) {
		if (error instanceof ContextReplayCliError) {
			if (error.code === "file-too-large") throw new ContextReleaseCliError("input-too-large");
			if (error.code === "file-not-regular") throw new ContextReleaseCliError("input-not-file");
			if (error.code === "file-open-failed") throw new ContextReleaseCliError("input-unavailable");
			throw new ContextReleaseCliError("input-read-failed");
		}
		if (error instanceof SyntaxError) throw new ContextReleaseCliError("input-invalid-json");
		throw new ContextReleaseCliError("input-read-failed");
	}
}

export function main(argv: readonly string[]): number {
	try {
		const parsed = parseArgs(argv);
		if (parsed.mode === "help") {
			process.stdout.write(HELP_TEXT);
			return 0;
		}
		let scenarios: unknown;
		try {
			scenarios = readScenarioFixture(parsed.scenariosPath);
		} catch (error) {
			if (error instanceof ContextReplayCliError && error.code === "scenarios-json-invalid") {
				throw new ContextReleaseCliError("scenarios-json-invalid");
			}
			throw new ContextReleaseCliError("scenarios-unavailable");
		}
		let input: unknown = { scenarios };
		if (parsed.inputPath !== undefined) {
			const loaded = readReleaseInput(parsed.inputPath);
			input = isRecord(loaded) ? { ...loaded, scenarios: loaded.scenarios ?? scenarios } : loaded;
		}
		const report = buildContextReleaseReport(input);
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	} catch (error) {
		const code = error instanceof ContextReleaseCliError ? error.code : "unexpected-error";
		process.stderr.write(`context-release: ${code}\n`);
		return 1;
	}
}

const invokedAsCli =
	process.argv[1] != null &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) process.exitCode = main(process.argv.slice(2));
