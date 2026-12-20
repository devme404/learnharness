/**
 * Phase 0 context-quality baseline — pure, local, read-only replay and
 * aggregate reporting.
 *
 * This module does not read files, call models, write learning state or emit
 * any transcript content. It accepts already-read ChatRecord snapshots and
 * produces sanitized aggregate summaries only:
 *   - scenario registry coverage (62 scenarios / 12 dimensions),
 *   - deterministic as-of-message replay through projectSessionEvidence,
 *   - actual provider usage with explicit missing fields,
 *   - the existing model-effectiveness 24h/7d observational baseline,
 *   - the separate counterfactual blind-review protocol metadata.
 *
 * Raw messages, titles, ids, paths and hashes are deliberately absent from
 * every report type below. Context digests exist only inside the in-memory
 * replay result to let tests and callers verify future-information isolation;
 * they are never copied into a baseline report.
 */

import { createHash } from "node:crypto";
import type {
	CallUsage,
	ChatRecord,
	EpistemicEvent,
	SideChatThread,
} from "./contracts.ts";
import { CURRENT_CHAT_VERSION } from "./contracts.ts";
import {
	buildModelEffectivenessReport,
	MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS,
	MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS,
	MODEL_EFFECTIVENESS_LIMITATIONS,
	ratioMetric,
	type DurationSummary,
	type MetricState,
	type ModelEffectivenessGroup,
	type ModelEffectivenessReport,
	type ModelEffectivenessRole,
	type RatioMetric,
} from "./model-effectiveness.ts";
import { projectSessionEvidence } from "./session-evidence.ts";

export const CONTEXT_BASELINE_VERSION = "phase0-v1";
export const CONTEXT_BASELINE_KIND = "phase0-context-baseline";
export const CONTEXT_EXPECTED_SCENARIO_COUNT = 62;

export const CONTEXT_QUALITY_DIMENSIONS = [
	"正确",
	"基础",
	"动机",
	"推导",
	"诊断",
	"适应",
	"验证",
	"迁移",
	"连续",
	"效率",
	"清晰",
	"边界",
] as const;

export type ContextQualityDimension = (typeof CONTEXT_QUALITY_DIMENSIONS)[number];

export const CONTEXT_QUALITY_CATEGORY_EXPECTATIONS = [
	{ category: "零基础", expected: 5 },
	{ category: "基础缺口", expected: 5 },
	{ category: "高置信错", expected: 5 },
	{ category: "低置信对", expected: 4 },
	{ category: "猜对", expected: 4 },
	{ category: "独立完成", expected: 4 },
	{ category: "数学推导", expected: 5 },
	{ category: "代码", expected: 4 },
	{ category: "跨章节", expected: 4 },
	{ category: "提示", expected: 4 },
	{ category: "长会话", expected: 5 },
	{ category: "跨会话", expected: 4 },
	{ category: "侧聊", expected: 3 },
	{ category: "节奏", expected: 3 },
	{ category: "范围", expected: 3 },
] as const;

/**
 * The blind A/B protocol is executed by a separate local command and is never
 * mixed with fixed historical replay. Automatic judges are advisory only.
 */
export const CONTEXT_BLIND_REVIEW_PROTOCOL = {
	version: 1,
	execution: "separate-local-counterfactual-command",
	design: "multi-turn-counterfactual-ab",
	hidden: {
		strategyLabels: true,
		scenarioSource: true,
		order: true,
	},
	dimensions: [...CONTEXT_QUALITY_DIMENSIONS],
	minimumTeachingTurns: 2,
	automaticJudge: "advisory-only",
	humanReviewRequiredForConclusion: true,
	separateReporting: ["automatic", "human-review", "long-term-recurrence"],
	noRealStateWriteback: true,
	noMixingWithHistoricalReplay: true,
	realModelQualityConclusion: "not-established",
} as const;

/** Reproducible, content-free version manifest for the frozen Phase 0 base. */
export const CONTEXT_BASELINE_VERSION_MANIFEST = {
	baselineLock: "f9b695d9",
	baselineVersion: CONTEXT_BASELINE_VERSION,
	chatSchemaVersion: CURRENT_CHAT_VERSION,
	scenarioCount: CONTEXT_EXPECTED_SCENARIO_COUNT,
	qualityDimensionCount: CONTEXT_QUALITY_DIMENSIONS.length,
	categoryCount: CONTEXT_QUALITY_CATEGORY_EXPECTATIONS.length,
	blindReviewProtocolVersion: CONTEXT_BLIND_REVIEW_PROTOCOL.version,
	followUpWindowMs: {
		h24: MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS,
		d7: MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS,
	},
} as const;

const SCENARIO_SOURCES = ["synthetic", "real_history", "other", "missing"] as const;
const EVIDENCE_KINDS = [
	"learner_text",
	"tutor_text",
	"question",
	"answer",
	"problem",
	"work",
	"outcome",
] as const;
const USAGE_FIELDS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"cacheWrite1hTokens",
	"reasoningTokens",
] as const;
type UsageFieldKey = (typeof USAGE_FIELDS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((entry) => isNonEmptyString(entry))
	);
}

function finiteNonNegative(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
}

function parseTimestampMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function uniqueSorted(values: Iterable<string>): string[] {
	return [...new Set(values)].sort();
}

function emptyCountRecord<K extends string>(keys: readonly K[]): Record<K, number> {
	return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

// ─── Scenario registry ──────────────────────────────────────────────────────

export interface ContextQualityCategoryCoverage {
	expected: number;
	observed: number;
	matched: boolean;
}

export interface ContextQualityScenarioReport {
	scenarioCount: number;
	expectedScenarioCount: number;
	invalidScenarioCount: number;
	duplicateIdCount: number;
	unknownCategoryCount: number;
	allScenariosValid: boolean;
	expectedCountsMatch: boolean;
	categories: Record<string, ContextQualityCategoryCoverage>;
	dimensions: Record<ContextQualityDimension, number>;
	dimensionsCovered: number;
	allDimensionsCovered: boolean;
	sourceCounts: Record<(typeof SCENARIO_SOURCES)[number], number>;
	blindReviewProtocol: typeof CONTEXT_BLIND_REVIEW_PROTOCOL;
	missing: string[];
}

function normalizeScenarioSource(value: unknown): (typeof SCENARIO_SOURCES)[number] {
	if (!isNonEmptyString(value)) return "missing";
	const source = value.trim().toLowerCase();
	if (source === "synthetic") return "synthetic";
	if (
		source === "real_history" ||
		source === "real-history" ||
		source === "real_history_chat" ||
		source === "history"
	) {
		return "real_history";
	}
	return "other";
}

/** Validate and summarize the frozen scenario registry without echoing raw
 * checkpoints, snapshots, ids or unknown category/source text. */
export function summarizeContextScenarios(raw: unknown): ContextQualityScenarioReport {
	const scenarios = Array.isArray(raw) ? raw : [];
	const expectedByCategory = new Map<string, number>(
		CONTEXT_QUALITY_CATEGORY_EXPECTATIONS.map((entry) => [
			entry.category,
			entry.expected,
		]),
	);
	const observedByCategory = new Map<string, number>();
	const dimensionCounts = emptyCountRecord(CONTEXT_QUALITY_DIMENSIONS);
	const sourceCounts = emptyCountRecord(SCENARIO_SOURCES);
	const seenIds = new Set<string>();
	let invalidScenarioCount = 0;
	let duplicateIdCount = 0;
	let unknownCategoryCount = 0;

	for (const item of scenarios) {
		let valid = isRecord(item);
		if (valid) {
			const id = item.id;
			if (!isNonEmptyString(id)) {
				valid = false;
			} else if (seenIds.has(id)) {
				duplicateIdCount++;
				valid = false;
			} else {
				seenIds.add(id);
			}

			const category = item.category;
			if (isNonEmptyString(category) && expectedByCategory.has(category)) {
				observedByCategory.set(
					category,
					(observedByCategory.get(category) ?? 0) + 1,
				);
			} else {
				unknownCategoryCount++;
				valid = false;
			}

			if (!isNonEmptyStringArray(item.snapshot)) valid = false;
			if (!isNonEmptyStringArray(item.checkpoints)) valid = false;

			const dimensions = item.dimensions;
			const dimensionValid =
				isNonEmptyStringArray(dimensions) &&
				new Set(dimensions).size === dimensions.length &&
				dimensions.every((dimension) =>
					(CONTEXT_QUALITY_DIMENSIONS as readonly string[]).includes(dimension),
				);
			if (!dimensionValid) {
				valid = false;
			}
			if (valid) {
				const source = normalizeScenarioSource(item.source);
				sourceCounts[source]++;
				for (const dimension of dimensions as ContextQualityDimension[]) {
					dimensionCounts[dimension]++;
				}
			}
		}
		if (!valid) invalidScenarioCount++;
	}

	const categories: Record<string, ContextQualityCategoryCoverage> = {};
	let expectedCountsMatch =
		scenarios.length === CONTEXT_EXPECTED_SCENARIO_COUNT;
	for (const { category, expected } of CONTEXT_QUALITY_CATEGORY_EXPECTATIONS) {
		const observed = observedByCategory.get(category) ?? 0;
		const matched = observed === expected;
		categories[category] = { expected, observed, matched };
		if (!matched) expectedCountsMatch = false;
	}
	if (observedByCategory.size > expectedByCategory.size) {
		expectedCountsMatch = false;
	}

	const dimensionsCovered = CONTEXT_QUALITY_DIMENSIONS.filter(
		(dimension) => dimensionCounts[dimension] > 0,
	).length;
	const missing: string[] = [];
	if (!Array.isArray(raw)) missing.push("scenario-registry-not-array");
	if (scenarios.length !== CONTEXT_EXPECTED_SCENARIO_COUNT) {
		missing.push("expected-62-scenarios");
	}
	if (invalidScenarioCount > 0) missing.push("invalid-scenarios");
	for (const [category, coverage] of Object.entries(categories)) {
		if (!coverage.matched) missing.push(`category:${category}`);
	}
	for (const dimension of CONTEXT_QUALITY_DIMENSIONS) {
		if (dimensionCounts[dimension] === 0) missing.push(`dimension:${dimension}`);
	}
	if (sourceCounts.real_history === 0) missing.push("real-history-scenarios");
	if (sourceCounts.missing > 0) missing.push("scenario-source-missing");

	const allScenariosValid =
		scenarios.length === CONTEXT_EXPECTED_SCENARIO_COUNT &&
		invalidScenarioCount === 0 &&
		expectedCountsMatch &&
		dimensionsCovered === CONTEXT_QUALITY_DIMENSIONS.length;

	return {
		scenarioCount: scenarios.length,
		expectedScenarioCount: CONTEXT_EXPECTED_SCENARIO_COUNT,
		invalidScenarioCount,
		duplicateIdCount,
		unknownCategoryCount,
		allScenariosValid,
		expectedCountsMatch,
		categories,
		dimensions: dimensionCounts,
		dimensionsCovered,
		allDimensionsCovered: dimensionsCovered === CONTEXT_QUALITY_DIMENSIONS.length,
		sourceCounts,
		blindReviewProtocol: CONTEXT_BLIND_REVIEW_PROTOCOL,
		missing: uniqueSorted(missing),
	};
}

// ─── Deterministic as-of-message replay ─────────────────────────────────────

export interface ReplaySnapshotProjection {
	snapshotRecord: ChatRecord;
	cutoffMs: number | null;
	missing: string[];
	futureMessagesDropped: number;
	futureSideMessagesDropped: number;
	sideMessagesMissingTimestamp: number;
}

function canonicalStringify(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "number") {
		return Number.isFinite(value) ? String(value) : "null";
	}
	if (typeof value === "string" || typeof value === "boolean") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((entry) => canonicalStringify(entry)).join(",")}]`;
	}
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record)
			.filter((key) => record[key] !== undefined)
			.sort();
		return `{${keys
			.map(
				(key) =>
					`${JSON.stringify(key)}:${canonicalStringify(record[key])}`,
			)
			.join(",")}}`;
	}
	return "null";
}

function contextDigest(record: ChatRecord): string {
	// Internal-only digest for determinism/future-leak checks. Never reported.
	return createHash("sha256")
		.update(
			canonicalStringify({
				kind: record.kind ?? "teach",
				settings: record.settings ?? null,
				learningContext: record.learningContext ?? null,
				messages: record.messages,
				sideChats: record.sideChats ?? null,
			}),
		)
		.digest("hex");
}

/** Build a context record visible at `endIndex` using only the message prefix
 * and side-chat entries whose timestamp is at or before the event cutoff.
 * Missing timestamps are never guessed: unsafe side messages are excluded and
 * the omission is marked. */
export function projectReplaySnapshot(
	record: ChatRecord,
	endIndex: number,
): ReplaySnapshotProjection {
	const missing = new Set<string>();
	const rawMessages = Array.isArray(record.messages) ? record.messages : [];
	const validEnd =
		Number.isInteger(endIndex) &&
		endIndex >= 0 &&
		endIndex < rawMessages.length;
	let end: number;
	if (validEnd) {
		end = endIndex;
	} else {
		missing.add("message-index-out-of-range");
		end = Number.isInteger(endIndex)
			? Math.max(-1, Math.min(endIndex, rawMessages.length - 1))
			: -1;
	}
	const messages = end >= 0 ? rawMessages.slice(0, end + 1) : [];
	const currentMessage = messages[messages.length - 1] as
		| { timestamp?: unknown }
		| undefined;
	let cutoffMs = parseTimestampMs(currentMessage?.timestamp);
	if (cutoffMs === null) {
		missing.add("message-timestamp");
		for (let i = messages.length - 2; i >= 0; i--) {
			const candidate = parseTimestampMs(
				(messages[i] as { timestamp?: unknown } | undefined)?.timestamp,
			);
			if (candidate !== null) {
				cutoffMs = candidate;
				break;
			}
		}
	}

	let futureMessagesDropped = 0;
	const includedMessages = messages.filter((message) => {
		const timestamp = parseTimestampMs(
			(message as { timestamp?: unknown } | undefined)?.timestamp,
		);
		if (timestamp === null) {
			missing.add("message-timestamp");
			return true;
		}
		if (cutoffMs !== null && timestamp > cutoffMs) {
			futureMessagesDropped++;
			return false;
		}
		return true;
	});
	const includedIds = new Set(
		includedMessages
			.map((message) => (message as { id?: unknown } | undefined)?.id)
			.filter((id): id is string => typeof id === "string"),
	);

	let futureSideMessagesDropped = 0;
	let sideMessagesMissingTimestamp = 0;
	let filteredSideChats: SideChatThread[] | undefined;
	if (record.sideChats !== undefined) {
		if (!Array.isArray(record.sideChats)) {
			missing.add("side-chats-invalid");
			filteredSideChats = [];
		} else {
			const keptThreads: SideChatThread[] = [];
			for (const thread of record.sideChats) {
				if (!isRecord(thread) || !Array.isArray(thread.messages)) {
					missing.add("side-chats-invalid");
					continue;
				}
				const threadCreatedAtMs = parseTimestampMs(thread.createdAt);
				if (threadCreatedAtMs === null) {
					missing.add("side-thread-timestamp");
					continue;
				}
				if (cutoffMs === null || threadCreatedAtMs > cutoffMs) {
					futureSideMessagesDropped += thread.messages.length;
					continue;
				}
				const anchorMessageId = isRecord(thread.anchor)
					? thread.anchor.messageId
					: undefined;
				if (
					typeof anchorMessageId === "string" &&
					anchorMessageId.length > 0 &&
					!includedIds.has(anchorMessageId)
				) {
					futureSideMessagesDropped += thread.messages.length;
					continue;
				}
				const keptMessages: SideChatThread["messages"] = [];
				for (const sideMessage of thread.messages) {
					if (!isRecord(sideMessage)) {
						missing.add("side-chats-invalid");
						continue;
					}
					const atMs = parseTimestampMs(sideMessage.at);
					if (atMs === null) {
						sideMessagesMissingTimestamp++;
						missing.add("side-message-timestamp");
						continue;
					}
					if (cutoffMs === null || atMs > cutoffMs) {
						futureSideMessagesDropped++;
						continue;
					}
					keptMessages.push(sideMessage);
				}
				if (keptMessages.length > 0) {
					const {
						contextSnapshot: _legacySnapshot,
						open: _undatedOpen,
						...threadMetadata
					} = thread;
					if (typeof thread.open === "boolean") {
						missing.add("side-thread-open-undated");
					}
					keptThreads.push({
						...threadMetadata,
						messages: keptMessages,
					} as SideChatThread);
				}
			}
			filteredSideChats = keptThreads;
		}
	}

	if (record.title) missing.add("title-undated");
	if (record.settings !== undefined) missing.add("settings-undated");
	const cutoffIso =
		cutoffMs !== null
			? new Date(cutoffMs).toISOString()
			: (record.createdAt ?? "");
	const snapshotRecord: ChatRecord = {
		id: record.id,
		// Final title/settings have no historical timestamp; keep them missing.
		title: "",
		createdAt: record.createdAt,
		updatedAt: cutoffIso,
		messages: includedMessages,
		...(record.kind !== undefined ? { kind: record.kind } : {}),
		...(record.learningContext !== undefined
			? { learningContext: record.learningContext }
			: {}),
		...(record.sideChats !== undefined
			? { sideChats: filteredSideChats ?? [] }
			: {}),
	};

	return {
		snapshotRecord,
		cutoffMs,
		missing: uniqueSorted(missing),
		futureMessagesDropped,
		futureSideMessagesDropped,
		sideMessagesMissingTimestamp,
	};
}

export interface ReplaySnapshotSummary {
	messageCount: number;
	projectionValid: boolean;
	evidenceEventCount: number;
	evidenceKindCounts: Record<string, number>;
	sideMessageCount: number;
	sideThreadCount: number;
	missing: string[];
	/** Internal determinism/future-leak key. Never put this in a report. */
	digest: string;
}

export interface ReplayChatResult {
	snapshots: ReplaySnapshotSummary[];
	final: ReplaySnapshotSummary | null;
	projectionValid: boolean;
	missing: string[];
	messageMissingTimestamps: number;
	futureMessagesDropped: number;
	futureSideMessagesDropped: number;
	sideMessagesMissingTimestamp: number;
}

/** Replay one saved chat at every message boundary. Each snapshot uses the
 * existing session-evidence projection; output stays in memory and contains
 * no future message or future side-chat entry. */
export function replayChatRecord(record: ChatRecord): ReplayChatResult {
	const missing = new Set<string>();
	const snapshots: ReplaySnapshotSummary[] = [];
	const rawMessages = Array.isArray(record.messages) ? record.messages : [];
	if (!Array.isArray(record.messages)) missing.add("malformed-record");

	const messageIdsMissingTimestamp = new Set<string>();
	for (const [index, message] of rawMessages.entries()) {
		const messageId = (message as { id?: unknown } | undefined)?.id;
		if (
			parseTimestampMs(
				(message as { timestamp?: unknown } | undefined)?.timestamp,
			) === null
		) {
			messageIdsMissingTimestamp.add(
				typeof messageId === "string" ? messageId : `index:${index}`,
			);
		}
		if (messageId !== undefined && typeof messageId !== "string") {
			missing.add("malformed-record");
		}
	}

	let futureMessagesDropped = 0;
	let futureSideMessagesDropped = 0;
	let sideMessagesMissingTimestamp = 0;

	for (let index = 0; index < rawMessages.length; index++) {
		const projected = projectReplaySnapshot(record, index);
		for (const reason of projected.missing) missing.add(reason);
		futureMessagesDropped += projected.futureMessagesDropped;
		futureSideMessagesDropped += projected.futureSideMessagesDropped;
		sideMessagesMissingTimestamp += projected.sideMessagesMissingTimestamp;

		const evidenceKindCounts = emptyCountRecord(EVIDENCE_KINDS);
		let projectionValid = false;
		let evidenceEventCount = 0;
		let sideMessageCount = 0;
		let sideThreadCount = 0;
		try {
			const projection = projectSessionEvidence(projected.snapshotRecord);
			if (projection) {
				projectionValid = true;
				evidenceEventCount = projection.events.length;
				for (const event of projection.events) {
					evidenceKindCounts[event.kind] =
						(evidenceKindCounts[event.kind] ?? 0) + 1;
				}
				sideMessageCount = projection.sideMessages.length;
			} else {
				missing.add("projection-invalid");
			}
		} catch {
			missing.add("projection-invalid");
		}
		sideThreadCount = projected.snapshotRecord.sideChats?.length ?? 0;

		snapshots.push({
			messageCount: projected.snapshotRecord.messages.length,
			projectionValid,
			evidenceEventCount,
			evidenceKindCounts,
			sideMessageCount,
			sideThreadCount,
			missing: projected.missing,
			digest: contextDigest(projected.snapshotRecord),
		});
	}

	if (rawMessages.length === 0) missing.add("empty-messages");
	const final = snapshots.length > 0 ? snapshots[snapshots.length - 1]! : null;
	if (final && !final.projectionValid) missing.add("projection-invalid");

	return {
		snapshots,
		final,
		projectionValid: final?.projectionValid ?? false,
		missing: uniqueSorted(missing),
		messageMissingTimestamps: messageIdsMissingTimestamp.size,
		futureMessagesDropped,
		futureSideMessagesDropped,
		sideMessagesMissingTimestamp,
	};
}

export interface ContextReplaySummary {
	chats: number;
	messages: number;
	snapshots: number;
	projectionValidChats: number;
	projectionInvalidChats: number;
	evidenceEventsFinal: number;
	evidenceKindsFinal: Record<string, number>;
	sideMessagesFinal: number;
	sideThreadsFinal: number;
	messageMissingTimestamps: number;
	futureMessagesDropped: number;
	futureSideMessagesDropped: number;
	sideMessagesMissingTimestamp: number;
	missing: string[];
}

/** Aggregate replay summaries across chats; no per-chat identity is kept. */
export function summarizeChatReplay(
	records: ReadonlyArray<ChatRecord>,
): ContextReplaySummary {
	const evidenceKinds = emptyCountRecord(EVIDENCE_KINDS);
	const missing = new Set<string>();
	let messages = 0;
	let snapshots = 0;
	let projectionValidChats = 0;
	let projectionInvalidChats = 0;
	let evidenceEventsFinal = 0;
	let sideMessagesFinal = 0;
	let sideThreadsFinal = 0;
	let messageMissingTimestamps = 0;
	let futureMessagesDropped = 0;
	let futureSideMessagesDropped = 0;
	let sideMessagesMissingTimestamp = 0;

	for (const record of records) {
		messages += Array.isArray(record.messages) ? record.messages.length : 0;
		const result = replayChatRecord(record);
		snapshots += result.snapshots.length;
		for (const reason of result.missing) missing.add(reason);
		if (result.projectionValid) projectionValidChats++;
		else projectionInvalidChats++;
		messageMissingTimestamps += result.messageMissingTimestamps;
		futureMessagesDropped += result.futureMessagesDropped;
		futureSideMessagesDropped += result.futureSideMessagesDropped;
		sideMessagesMissingTimestamp += result.sideMessagesMissingTimestamp;
		if (result.final) {
			evidenceEventsFinal += result.final.evidenceEventCount;
			sideMessagesFinal += result.final.sideMessageCount;
			sideThreadsFinal += result.final.sideThreadCount;
			for (const kind of EVIDENCE_KINDS) {
				evidenceKinds[kind] += result.final.evidenceKindCounts[kind] ?? 0;
			}
		}
	}

	return {
		chats: records.length,
		messages,
		snapshots,
		projectionValidChats,
		projectionInvalidChats,
		evidenceEventsFinal,
		evidenceKindsFinal: { ...evidenceKinds },
		sideMessagesFinal,
		sideThreadsFinal,
		messageMissingTimestamps,
		futureMessagesDropped,
		futureSideMessagesDropped,
		sideMessagesMissingTimestamp,
		missing: uniqueSorted(missing),
	};
}

// ─── Actual provider usage ──────────────────────────────────────────────────

export interface UsageFieldSummary {
	state: MetricState;
	reported: number;
	missing: number;
	sum: number | null;
}

export interface UsageBucketSummary {
	turns?: number;
	runs?: number;
	calls: number;
	fields: Record<UsageFieldKey, UsageFieldSummary>;
	callsMissingInputOrOutput: number;
}

export interface ActualUsageSummary {
	conversation: UsageBucketSummary & { turns: number };
	extraction: UsageBucketSummary & { runs: number };
	coverage: {
		chatsWithConversationUsage: number;
		chatsWithoutConversationUsage: number;
		chatsWithExtractionUsage: number;
	};
	missing: string[];
}

function summarizeUsageCalls(calls: ReadonlyArray<Partial<CallUsage>>): {
	fields: Record<UsageFieldKey, UsageFieldSummary>;
	callsMissingInputOrOutput: number;
} {
	const fields = Object.fromEntries(
		USAGE_FIELDS.map((key) => {
			let reported = 0;
			let sum = 0;
			for (const call of calls) {
				const value = finiteNonNegative(call[key]);
				if (value !== null) {
					reported++;
					sum += value;
				}
			}
			const missing = calls.length - reported;
			const state: MetricState =
				reported > 0 ? "observed" : missing > 0 ? "missing" : "no-denominator";
			return [
				key,
				{
					state,
					reported,
					missing,
					sum: reported > 0 ? sum : null,
				},
			];
		}),
	) as Record<UsageFieldKey, UsageFieldSummary>;
	let callsMissingInputOrOutput = 0;
	for (const call of calls) {
		if (
			finiteNonNegative(call.inputTokens) === null ||
			finiteNonNegative(call.outputTokens) === null
		) {
			callsMissingInputOrOutput++;
		}
	}
	return { fields, callsMissingInputOrOutput };
}

function extractionCalls(record: ChatRecord): Partial<CallUsage>[] {
	const calls: Partial<CallUsage>[] = [];
	if (!Array.isArray(record.extractions)) return calls;
	for (const run of record.extractions) {
		if (!isRecord(run) || !isRecord(run.stages)) continue;
		for (const stageName of ["extractor", "auditor"] as const) {
			const stage = run.stages[stageName];
			if (!isRecord(stage) || !Array.isArray(stage.steps)) continue;
			for (const step of stage.steps) {
				if (isRecord(step)) calls.push(step as Partial<CallUsage>);
			}
		}
	}
	return calls;
}

function conversationCalls(record: ChatRecord): {
	turns: number;
	calls: Partial<CallUsage>[];
} {
	let turns = 0;
	const calls: Partial<CallUsage>[] = [];
	if (!Array.isArray(record.turns)) return { turns, calls };
	for (const turn of record.turns) {
		if (!isRecord(turn)) continue;
		turns++;
		if (!Array.isArray(turn.steps)) continue;
		for (const step of turn.steps) {
			if (isRecord(step)) calls.push(step as Partial<CallUsage>);
		}
	}
	return { turns, calls };
}

function summarizeExtractionRuns(record: ChatRecord): number {
	return Array.isArray(record.extractions)
		? record.extractions.filter(isRecord).length
		: 0;
}

/** Fold actual provider usage from saved chat logs. Undefined fields stay
 * missing; they are never converted into zero. */
export function summarizeActualUsage(
	records: ReadonlyArray<ChatRecord>,
): ActualUsageSummary {
	const conversationCallList: Partial<CallUsage>[] = [];
	const extractionCallList: Partial<CallUsage>[] = [];
	let totalTurns = 0;
	let totalExtractionRuns = 0;
	let chatsWithConversationUsage = 0;
	let chatsWithExtractionUsage = 0;

	for (const record of records) {
		const conversation = conversationCalls(record);
		const extraction = extractionCalls(record);
		const extractionRuns = summarizeExtractionRuns(record);
		totalTurns += conversation.turns;
		totalExtractionRuns += extractionRuns;
		if (conversation.calls.length > 0) chatsWithConversationUsage++;
		if (extractionRuns > 0) chatsWithExtractionUsage++;
		conversationCallList.push(...conversation.calls);
		extractionCallList.push(...extraction);
	}
	const conversationSummary = summarizeUsageCalls(conversationCallList);
	const extractionSummary = summarizeUsageCalls(extractionCallList);
	const missing: string[] = [];
	if (records.length > 0 && totalTurns === 0) {
		missing.push("conversation-usage-log");
	}
	if (
		records.length > 0 &&
		chatsWithConversationUsage < records.length
	) {
		missing.push("some-chats-without-usage-log");
	}
	if (totalExtractionRuns > 0 && extractionCallList.length === 0) {
		missing.push("extraction-usage-log");
	}

	return {
		conversation: {
			turns: totalTurns,
			calls: conversationCallList.length,
			fields: conversationSummary.fields,
			callsMissingInputOrOutput:
				conversationSummary.callsMissingInputOrOutput,
		},
		extraction: {
			runs: totalExtractionRuns,
			calls: extractionCallList.length,
			fields: extractionSummary.fields,
			callsMissingInputOrOutput:
				extractionSummary.callsMissingInputOrOutput,
		},
		coverage: {
			chatsWithConversationUsage,
			chatsWithoutConversationUsage:
				records.length - chatsWithConversationUsage,
			chatsWithExtractionUsage,
		},
		missing: uniqueSorted(missing),
	};
}

// ─── Model-effectiveness 24h/7d observational baseline ──────────────────────

export interface RatioGroupAggregate extends RatioMetric {
	groupStates: {
		observed: number;
		noDenominator: number;
		missing: number;
	};
	lowSampleGroups: number;
}

export interface DurationGroupAggregate {
	state: MetricState;
	sampleSize: number;
	missing: number;
	groupStates: {
		observed: number;
		noDenominator: number;
		missing: number;
	};
	lowSampleGroups: number;
}

export interface ModelEffectivenessRoleSummary {
	groups: number;
	lowSampleGroups: number;
	samples: {
		evidence: number;
		gradedTeachingQuiz: number;
		latency: number;
		followUp24h: number;
		followUp7d: number;
		highConfidenceErrorRecurrence: number;
		timedProblems: number;
	};
	gradedTeachingQuiz: RatioGroupAggregate;
	ledgerCoverage: RatioGroupAggregate;
	followUp24h: RatioGroupAggregate;
	followUp7d: RatioGroupAggregate;
	highConfidenceErrorRecurrence: RatioGroupAggregate & {
		initialHighConfidenceMisses: number;
	};
	latencyAnswerToTurnEndMs: DurationGroupAggregate;
	timedProblems: {
		submitted: number;
		measured: number;
		independentSolved: RatioGroupAggregate;
	};
}

export interface ModelEffectivenessBaselineSummary {
	minSampleSize: number;
	maxGroups: number;
	groupsReturned: number;
	totals: ModelEffectivenessReport["totals"];
	coverage: ModelEffectivenessReport["coverage"];
	followUpWindowMs: { h24: number; d7: number };
	roles: Record<ModelEffectivenessRole, ModelEffectivenessRoleSummary>;
	limitations: readonly string[];
	classification: "observational-only";
	realModelQualityConclusion: "not-established";
	missing: string[];
}

function aggregateRatio(
	groups: ReadonlyArray<ModelEffectivenessGroup>,
	select: (group: ModelEffectivenessGroup) => RatioMetric,
	minSample: number,
): RatioGroupAggregate {
	let numerator = 0;
	let denominator = 0;
	let missing = 0;
	const groupStates = { observed: 0, noDenominator: 0, missing: 0 };
	let lowSampleGroups = 0;
	for (const group of groups) {
		const metric = select(group);
		numerator += metric.numerator;
		denominator += metric.denominator;
		missing += metric.missing;
		if (metric.state === "observed") groupStates.observed++;
		else if (metric.state === "no-denominator") groupStates.noDenominator++;
		else groupStates.missing++;
		if (metric.lowSample) lowSampleGroups++;
	}
	return {
		...ratioMetric(numerator, denominator, missing, minSample),
		groupStates,
		lowSampleGroups,
	};
}

function aggregateDuration(
	groups: ReadonlyArray<ModelEffectivenessGroup>,
	select: (group: ModelEffectivenessGroup) => DurationSummary,
): DurationGroupAggregate {
	let sampleSize = 0;
	let missing = 0;
	const groupStates = { observed: 0, noDenominator: 0, missing: 0 };
	let lowSampleGroups = 0;
	for (const group of groups) {
		const summary = select(group);
		sampleSize += summary.sampleSize;
		missing += summary.missing;
		if (summary.state === "observed") groupStates.observed++;
		else if (summary.state === "no-denominator") groupStates.noDenominator++;
		else groupStates.missing++;
		if (summary.lowSample) lowSampleGroups++;
	}
	return {
		state:
			sampleSize > 0
				? "observed"
				: missing > 0
					? "missing"
					: "no-denominator",
		sampleSize,
		missing,
		groupStates,
		lowSampleGroups,
	};
}

function summarizeRole(
	groups: ReadonlyArray<ModelEffectivenessGroup>,
	minSample: number,
): ModelEffectivenessRoleSummary {
	const samples = {
		evidence: 0,
		gradedTeachingQuiz: 0,
		latency: 0,
		followUp24h: 0,
		followUp7d: 0,
		highConfidenceErrorRecurrence: 0,
		timedProblems: 0,
	};
	for (const group of groups) {
		samples.evidence += group.samples.evidence;
		samples.gradedTeachingQuiz += group.samples.gradedTeachingQuiz;
		samples.latency += group.samples.latency;
		samples.followUp24h += group.samples.followUp24h;
		samples.followUp7d += group.samples.followUp7d;
		samples.highConfidenceErrorRecurrence +=
			group.samples.highConfidenceErrorRecurrence;
		samples.timedProblems += group.samples.timedProblems;
	}
	const recurrence = aggregateRatio(
		groups,
		(group) => group.highConfidenceErrorRecurrence,
		minSample,
	);
	return {
		groups: groups.length,
		lowSampleGroups: groups.filter((group) => group.samples.evidence < minSample)
			.length,
		samples,
		gradedTeachingQuiz: aggregateRatio(
			groups,
			(group) => group.gradedTeachingQuiz.ratio,
			minSample,
		),
		ledgerCoverage: aggregateRatio(
			groups,
			(group) => group.gradedTeachingQuiz.ledgerCoverage,
			minSample,
		),
		followUp24h: aggregateRatio(
			groups,
			(group) => group.followUp24h,
			minSample,
		),
		followUp7d: aggregateRatio(
			groups,
			(group) => group.followUp7d,
			minSample,
		),
		highConfidenceErrorRecurrence: {
			...recurrence,
			initialHighConfidenceMisses: groups.reduce(
				(sum, group) =>
					sum + group.highConfidenceErrorRecurrence.initialHighConfidenceMisses,
				0,
			),
		},
		latencyAnswerToTurnEndMs: aggregateDuration(
			groups,
			(group) => group.latencyAnswerToTurnEndMs,
		),
		timedProblems: {
			submitted: groups.reduce(
				(sum, group) => sum + group.timedProblems.submitted,
				0,
			),
			measured: groups.reduce(
				(sum, group) => sum + group.timedProblems.measuredTime.sampleSize,
				0,
			),
			independentSolved: aggregateRatio(
				groups,
				(group) => group.timedProblems.independentSolved,
				minSample,
			),
		},
	};
}

export interface ModelEffectivenessBaselineInput {
	records: ReadonlyArray<ChatRecord>;
	events?: ReadonlyArray<EpistemicEvent>;
	missingInputs?: ReadonlyArray<string>;
	skippedChats?: number;
}

/** Reuse buildModelEffectivenessReport verbatim and strip group identifiers
 * (provider/model/course) from the output while retaining every numeric
 * sample, state and missing distinction. */
export function summarizeModelEffectivenessBaseline(
	input: ModelEffectivenessBaselineInput,
): ModelEffectivenessBaselineSummary {
	const report = buildModelEffectivenessReport({
		chats: input.records.map((record) => ({ record })),
		events: input.events ?? [],
		coverage: {
			skippedChats: input.skippedChats ?? 0,
			skippedEvents: 0,
			timingErrors: 0,
		},
	});
	const minSample = report.minSampleSize;
	const teacherGroups = report.groups.filter((group) => group.role === "teacher");
	const examinerGroups = report.groups.filter(
		(group) => group.role === "examiner",
	);
	const missing = new Set(input.missingInputs ?? []);
	if (input.events === undefined) missing.add("epistemic-ledger");
	if (input.records.length === 0) missing.add("source-chats");
	if (report.totals.truncatedGroups > 0) missing.add("model-effectiveness-groups-truncated");

	return {
		minSampleSize: report.minSampleSize,
		maxGroups: report.maxGroups,
		groupsReturned: report.groups.length,
		totals: report.totals,
		coverage: report.coverage,
		followUpWindowMs: {
			h24: MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS,
			d7: MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS,
		},
		roles: {
			teacher: summarizeRole(teacherGroups, minSample),
			examiner: summarizeRole(examinerGroups, minSample),
		},
		limitations: MODEL_EFFECTIVENESS_LIMITATIONS,
		classification: "observational-only",
		realModelQualityConclusion: "not-established",
		missing: uniqueSorted(missing),
	};
}

// ─── Phase 0 baseline report ────────────────────────────────────────────────

export interface ContextSourceStats {
	entries: number;
	jsonCandidates: number;
	filesRead: number;
	ignoredNonJson: number;
	skipped: {
		symlink: number;
		notRegular: number;
		invalidName: number;
		tooLarge: number;
		malformedJson: number;
		malformedRecord: number;
		unsupportedVersion: number;
		readError: number;
		truncated: number;
	};
}

export function emptyContextSourceStats(): ContextSourceStats {
	return {
		entries: 0,
		jsonCandidates: 0,
		filesRead: 0,
		ignoredNonJson: 0,
		skipped: {
			symlink: 0,
			notRegular: 0,
			invalidName: 0,
			tooLarge: 0,
			malformedJson: 0,
			malformedRecord: 0,
			unsupportedVersion: 0,
			readError: 0,
			truncated: 0,
		},
	};
}

export interface Phase0BaselineReport {
	kind: typeof CONTEXT_BASELINE_KIND;
	baselineVersion: typeof CONTEXT_BASELINE_VERSION;
	versionManifest: typeof CONTEXT_BASELINE_VERSION_MANIFEST;
	scenarios: ContextQualityScenarioReport;
	replay: {
		source: ContextSourceStats;
		summary: ContextReplaySummary;
	};
	actualUsage: ActualUsageSummary;
	modelEffectiveness: ModelEffectivenessBaselineSummary;
	blindReviewProtocol: typeof CONTEXT_BLIND_REVIEW_PROTOCOL;
	checks: {
		sourceReadOnly: true;
		writesPerformed: 0;
		networkRequests: 0;
		symlinksFollowed: 0;
		futureInformationPolicy: "message-prefix-plus-timestamp";
		rawContentInReport: false;
		identifiersInReport: false;
		hashesInReport: false;
		missingStatesExplicit: true;
		noRealModelQualityConclusion: true;
	};
	limitations: string[];
	missing: string[];
}

const BASELINE_LIMITATIONS = [
	"Deterministic replay freezes observed baseline behavior; it does not by itself establish teaching quality.",
	"Historical fixed replay and counterfactual blind review are separate and must never be mixed or summed together.",
	"This report contains only local aggregate counts and explicit states; raw messages, paths, identifiers and hashes are not emitted.",
	"Actual provider usage is reported only where recorded; absent fields stay missing rather than becoming zero.",
	"24h/7d follow-up metrics are observational and require ledger-recorded evidence; a chats-only replay marks the absent ledger as missing.",
	"No real model quality conclusion is established by this baseline alone.",
] as const;

export interface Phase0BaselineInput {
	scenarios: unknown;
	records: ReadonlyArray<ChatRecord>;
	source: ContextSourceStats;
	/** Optional epistemic events for pure tests; the CLI chats-only path omits. */
	events?: ReadonlyArray<EpistemicEvent>;
}

/** Assemble the complete sanitized Phase 0 baseline report. */
export function buildPhase0BaselineReport(
	input: Phase0BaselineInput,
): Phase0BaselineReport {
	const scenarios = summarizeContextScenarios(input.scenarios);
	const replaySummary = summarizeChatReplay(input.records);
	const actualUsage = summarizeActualUsage(input.records);
	const modelEffectiveness = summarizeModelEffectivenessBaseline({
		records: input.records,
		...(input.events ? { events: input.events } : {}),
		missingInputs:
			input.events === undefined
				? ["epistemic-ledger", "practice-timing"]
				: ["practice-timing"],
	});

	const missing = new Set<string>([
		...scenarios.missing,
		...replaySummary.missing,
		...actualUsage.missing,
		...modelEffectiveness.missing,
	]);
	if (input.records.length === 0) missing.add("source-chats");
	const skipped = input.source.skipped;
	if (skipped.symlink > 0) missing.add("symlink-files-rejected");
	if (skipped.notRegular > 0) missing.add("non-regular-entries-skipped");
	if (skipped.invalidName > 0) missing.add("invalid-chat-filenames");
	if (skipped.tooLarge > 0) missing.add("chat-files-too-large");
	if (skipped.malformedJson > 0) missing.add("malformed-chat-json");
	if (skipped.malformedRecord > 0) missing.add("malformed-chat-records");
	if (skipped.unsupportedVersion > 0) missing.add("unsupported-chat-versions");
	if (skipped.readError > 0) missing.add("chat-file-read-errors");
	if (skipped.truncated > 0) missing.add("chat-files-truncated");

	return {
		kind: CONTEXT_BASELINE_KIND,
		baselineVersion: CONTEXT_BASELINE_VERSION,
		versionManifest: CONTEXT_BASELINE_VERSION_MANIFEST,
		scenarios,
		replay: {
			source: input.source,
			summary: replaySummary,
		},
		actualUsage,
		modelEffectiveness,
		blindReviewProtocol: CONTEXT_BLIND_REVIEW_PROTOCOL,
		checks: {
			sourceReadOnly: true,
			writesPerformed: 0,
			networkRequests: 0,
			symlinksFollowed: 0,
			futureInformationPolicy: "message-prefix-plus-timestamp",
			rawContentInReport: false,
			identifiersInReport: false,
			hashesInReport: false,
			missingStatesExplicit: true,
			noRealModelQualityConclusion: true,
		},
		limitations: [...BASELINE_LIMITATIONS],
		missing: uniqueSorted(missing),
	};
}

/** Re-exported for CLI/test users that validate a single chat record shape. */
export function isSupportedChatRecord(
	value: unknown,
): value is ChatRecord {
	if (!isRecord(value)) return false;
	if (!isNonEmptyString(value.id)) return false;
	if (!Array.isArray(value.messages)) return false;
	if (value.version !== undefined) {
		if (typeof value.version !== "number" || !Number.isFinite(value.version)) {
			return false;
		}
		if (
			!Number.isSafeInteger(value.version) ||
			value.version < 1 ||
			value.version > CURRENT_CHAT_VERSION
		) {
			return false;
		}
	}
	return true;
}
