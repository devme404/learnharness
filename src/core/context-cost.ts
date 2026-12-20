/**
 * Phase 1 offline cost accounting — pure, local, read-only aggregate fold.
 *
 * The fold accepts already-read chat/job records plus an injected existing
 * pricer (server/pricing's callCost/jobCost). It never reads files, uses the
 * network or emits raw content, paths, identifiers or model/provider names.
 * Provider/model identities are grouped in memory and reported only as
 * anonymous ordinals; channels, roles and request categories are fixed
 * predefined enums.
 *
 * Missing usage fields stay missing (never zero); unpriced calls are counted
 * separately and the known dollar sum is explicitly a lower bound. Reasoning
 * is reported separately as a subset of output, and cache-write 1h as a
 * subset of cache-write (never double-counted).
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	CallUsage,
	ChatRecord,
	JobRecord,
	SideChatThread,
} from "./contracts.ts";
import { CUSTOM_PROVIDER } from "./auth-keys.ts";
import { ANTIGRAVITY_PROVIDER } from "./contracts/antigravity.ts";
import { CLAUDE_CODE_PROVIDER } from "./contracts/claude-code.ts";
import { isSubscriptionModel } from "./prices.ts";
import {
	probeDoneResultIds,
	toLlmMessages,
	type LhMessage,
} from "./native-messages.ts";
import { estimateTokens } from "./compaction.ts";

export const CONTEXT_COST_KIND = "phase1-context-cost";
export const CONTEXT_COST_VERSION = "phase1-v1";
export const CALIBRATION_MIN_SAMPLE = 5;

export const COST_CATEGORIES = [
	"conversation",
	"summary",
	"side_chat",
	"background",
	"extraction",
] as const;
export type CostCategory = (typeof COST_CATEGORIES)[number];

export const COST_ROLES = [
	"teacher",
	"prober",
	"practice",
	"code_defense",
	"free_explore",
	"summarizer",
	"side_question",
	"extractor",
	"auditor",
	"researcher",
	"demo_builder",
	"visual_maker",
	"pdf_reader",
	"plugin_worker",
	"unknown",
] as const;
export type CostRole = (typeof COST_ROLES)[number];

export const COST_CHANNELS = [
	"api",
	"subscription",
	"claude-code",
	"acp",
	"custom",
	"synthetic",
	"unknown",
] as const;
export type CostChannel = (typeof COST_CHANNELS)[number];

const USAGE_FIELDS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"cacheWrite1hTokens",
	"reasoningTokens",
] as const;
type UsageField = (typeof USAGE_FIELDS)[number];

export interface TokenFieldSummary {
	reported: number;
	missing: number;
	sum: number | null;
}

export type TokenSummary = Record<UsageField, TokenFieldSummary>;

export type CostState =
	| "no-calls"
	| "complete"
	| "lower-bound"
	| "unknown"
	| "subscription";

export interface CostSummary {
	knownUsd: number;
	knownCalls: number;
	unknownCalls: number;
	subscriptionCalls: number;
	state: CostState;
}

export interface ContextCostGroup {
	providerGroup: number;
	modelGroup: number;
	role: CostRole;
	channel: CostChannel;
	requestCategory: CostCategory;
	turns: number;
	runs: number;
	jobs: number;
	calls: number;
	tokens: TokenSummary;
	cost: CostSummary;
}

export interface CalibrationRoleSummary {
	role: CostRole;
	sampleCount: number;
	lowSample: boolean;
	p50RelativeError: number | null;
	p90RelativeError: number | null;
}

export interface ContextCostReport {
	kind: typeof CONTEXT_COST_KIND;
	version: typeof CONTEXT_COST_VERSION;
	coverage: {
		chats: number;
		jobs: number;
		turns: number;
		extractionRuns: number;
		sideChatAssistantMessages: number;
		sideChatUsageTurns: number;
		calls: number;
		duplicatesSkipped: number;
		invalidEntries: number;
	};
	groups: ContextCostGroup[];
	totals: {
		calls: number;
		tokens: TokenSummary;
		cost: CostSummary;
		unknownCostReasons: Record<string, number>;
	};
	accounting: {
		reasoningIsSubsetOfOutput: true;
		cacheWrite1hIsSubsetOfCacheWrite: true;
		knownUsdIsLowerBoundWhenUnknownOrSubscription: true;
	};
	calibration: {
		basis: "transcript-only-estimate-vs-provider-prompt-usage";
		minSample: number;
		sampleCount: number;
		missing: Record<string, number>;
		byRole: CalibrationRoleSummary[];
		singleCalibrationCoefficientPublished: false;
	};
	runtime: {
		cpu: "missing";
		io: "missing";
		storage: "missing";
		latency: "missing";
		network: "missing";
	};
	checks: {
		sourceReadOnly: true;
		writesPerformed: 0;
		networkRequests: 0;
		symlinksFollowed: 0;
		rawContentInReport: false;
		identifiersInReport: false;
		modelNamesInReport: false;
		pathsInReport: false;
		hashesInReport: false;
		missingStatesExplicit: true;
	};
	limitations: string[];
	missing: string[];
}

export interface ContextCostPricer {
	callCost(call: Partial<CallUsage>, modelId: string): number | null;
	jobCost(job: Pick<JobRecord, "usage">): number | null;
}

export interface ContextCostInput {
	records: ReadonlyArray<ChatRecord>;
	jobs?: ReadonlyArray<JobRecord>;
	price: ContextCostPricer;
	/** Optional coverage flags/counters supplied by the read-only CLI. */
	jobsProvided?: boolean;
	sourceMissing?: ReadonlyArray<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function finiteNonNegative(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
}

function parseModelId(modelId: string): { provider: string; model: string } {
	const colon = modelId.indexOf(":");
	if (colon > 0) {
		return {
			provider: modelId.slice(0, colon) || "unknown",
			model: modelId.slice(colon + 1) || "unknown",
		};
	}
	return {
		provider: "unknown",
		model: modelId.trim() || "unknown",
	};
}

function channelFor(modelId: string, provider: string): CostChannel {
	if (isSubscriptionModel(modelId) || provider === "chatgpt") return "subscription";
	if (provider === CLAUDE_CODE_PROVIDER) return "claude-code";
	if (provider === ANTIGRAVITY_PROVIDER) return "acp";
	if (provider === CUSTOM_PROVIDER.id) return "custom";
	if (provider === "synthetic") return "synthetic";
	if (provider === "unknown") return "unknown";
	return "api";
}

function jobRole(kind: string): CostRole {
	if (kind === "research") return "researcher";
	if (kind === "demo") return "demo_builder";
	if (kind === "visual") return "visual_maker";
	if (kind === "pdf") return "pdf_reader";
	if (kind === "plugin") return "plugin_worker";
	return "unknown";
}

function emptyTokens(): Record<UsageField, { reported: number; missing: number; sum: number }> {
	return {
		inputTokens: { reported: 0, missing: 0, sum: 0 },
		outputTokens: { reported: 0, missing: 0, sum: 0 },
		cacheReadTokens: { reported: 0, missing: 0, sum: 0 },
		cacheWriteTokens: { reported: 0, missing: 0, sum: 0 },
		cacheWrite1hTokens: { reported: 0, missing: 0, sum: 0 },
		reasoningTokens: { reported: 0, missing: 0, sum: 0 },
	};
}

function addTokenFields(
	into: Record<UsageField, { reported: number; missing: number; sum: number }>,
	call: Partial<CallUsage>,
): void {
	for (const field of USAGE_FIELDS) {
		const value = finiteNonNegative(call[field]);
		if (value === null) into[field].missing++;
		else {
			into[field].reported++;
			into[field].sum += value;
		}
	}
}

function finalizeTokens(
	fields: Record<UsageField, { reported: number; missing: number; sum: number }>,
): TokenSummary {
	const out = {} as TokenSummary;
	for (const field of USAGE_FIELDS) {
		out[field] = {
			reported: fields[field].reported,
			missing: fields[field].missing,
			sum: fields[field].reported > 0 ? fields[field].sum : null,
		};
	}
	return out;
}

function costState(
	calls: number,
	knownCalls: number,
	unknownCalls: number,
	subscriptionCalls: number,
): CostState {
	if (calls === 0) return "no-calls";
	if (unknownCalls > 0) return knownCalls > 0 ? "lower-bound" : "unknown";
	if (subscriptionCalls > 0) return knownCalls > 0 ? "lower-bound" : "subscription";
	return "complete";
}

function hasBasicUsage(call: Partial<CallUsage>): boolean {
	return (
		finiteNonNegative(call.inputTokens) !== null &&
		finiteNonNegative(call.outputTokens) !== null
	);
}

function unknownReason(
	call: Partial<CallUsage>,
	channel: CostChannel,
): string {
	if (!hasBasicUsage(call)) return "missing-input-or-output";
	if (
		channel === "claude-code" ||
		channel === "acp" ||
		channel === "custom" ||
		channel === "unknown"
	) {
		return "unpriced-channel";
	}
	return "missing-usage-detail-or-unpriced-model";
}

interface InternalGroup {
	provider: string;
	model: string;
	role: CostRole;
	channel: CostChannel;
	requestCategory: CostCategory;
	turns: number;
	runs: number;
	jobs: number;
	calls: number;
	tokens: Record<UsageField, { reported: number; missing: number; sum: number }>;
	knownUsd: number;
	knownCalls: number;
	unknownCalls: number;
	subscriptionCalls: number;
}

interface InternalTotals {
	calls: number;
	tokens: Record<UsageField, { reported: number; missing: number; sum: number }>;
	knownUsd: number;
	knownCalls: number;
	unknownCalls: number;
	subscriptionCalls: number;
	unknownCostReasons: Record<string, number>;
}

function percentile(sorted: readonly number[], p: number): number | null {
	if (sorted.length === 0) return null;
	const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1));
	return sorted[index]!;
}

/** Build the sanitized Phase 1 offline cost and calibration report. */
export function buildContextCostReport(input: ContextCostInput): ContextCostReport {
	const groups = new Map<string, InternalGroup>();
	const totals: InternalTotals = {
		calls: 0,
		tokens: emptyTokens(),
		knownUsd: 0,
		knownCalls: 0,
		unknownCalls: 0,
		subscriptionCalls: 0,
		unknownCostReasons: {},
	};
	const missing = new Set<string>(input.sourceMissing ?? []);
	let chats = 0;
	let jobsCount = 0;
	let turnsCount = 0;
	let extractionRuns = 0;
	let sideChatAssistantMessages = 0;
	let sideChatUsageTurns = 0;
	let duplicatesSkipped = 0;
	let invalidEntries = 0;
	let jobUsageMissing = 0;
	let extractionUsageMissing = 0;
	let turnUsageMissing = 0;
	let turnRoleUnresolved = 0;

	const calibrationSamples: Array<{ role: CostRole; error: number }> = [];
	const calibrationMissing: Record<string, number> = {};

	const bumpMissing = (reason: string) => {
		calibrationMissing[reason] = (calibrationMissing[reason] ?? 0) + 1;
	};

	const getGroup = (
		modelId: string,
		role: CostRole,
		requestCategory: CostCategory,
	): InternalGroup => {
		const { provider, model } = parseModelId(modelId);
		const channel = channelFor(modelId, provider);
		const key = `${provider}\u0000${model}\u0000${role}\u0000${channel}\u0000${requestCategory}`;
		let group = groups.get(key);
		if (!group) {
			group = {
				provider,
				model,
				role,
				channel,
				requestCategory,
				turns: 0,
				runs: 0,
				jobs: 0,
				calls: 0,
				tokens: emptyTokens(),
				knownUsd: 0,
				knownCalls: 0,
				unknownCalls: 0,
				subscriptionCalls: 0,
			};
			groups.set(key, group);
		}
		return group;
	};

	const addCall = (
		group: InternalGroup,
		modelId: string,
		call: Partial<CallUsage>,
		costOverride?: number | null,
	): void => {
		group.calls++;
		totals.calls++;
		addTokenFields(group.tokens, call);
		addTokenFields(totals.tokens, call);
		if (isSubscriptionModel(modelId)) {
			group.subscriptionCalls++;
			totals.subscriptionCalls++;
			return;
		}
		const cost =
			costOverride !== undefined
				? costOverride
				: input.price.callCost(call, modelId);
		if (cost !== null && Number.isFinite(cost) && cost >= 0) {
			group.knownUsd += cost;
			group.knownCalls++;
			totals.knownUsd += cost;
			totals.knownCalls++;
		} else {
			group.unknownCalls++;
			totals.unknownCalls++;
			const reason = unknownReason(call, group.channel);
			totals.unknownCostReasons[reason] =
				(totals.unknownCostReasons[reason] ?? 0) + 1;
		}
	};

	const seenTurns = new Set<string>();
	const seenExtractions = new Set<string>();
	const seenJobs = new Set<string>();
	const sideAssistantSeen = new Set<string>();
	const sideUsageSeen = new Set<string>();

	for (const record of input.records) {
		if (!isRecord(record) || !nonEmptyString(record.id)) {
			invalidEntries++;
			continue;
		}
		chats++;
		const recordId = record.id;
		const messages = Array.isArray(record.messages)
			? (record.messages as LhMessage[])
			: [];
		const kind = nonEmptyString(record.kind) ?? "teach";

		// Build assistant role map and identity sets without emitting raw ids.
		const compactionIds = new Set<string>();
		const sideAssistantIds = new Set<string>();
		const roleByMessageId = new Map<string, CostRole>();
		const probeRoleMessages = (messages as unknown[]).filter(
			(raw): raw is LhMessage =>
				isRecord(raw) &&
				typeof raw.role === "string" &&
				typeof raw.id === "string" &&
				(raw.role !== "assistant" || Array.isArray(raw.content)),
		);
		const probeDoneIds = probeDoneResultIds(probeRoleMessages);
		let probeDoneSeen = false;
		let teacherSignal = false;

		if (Array.isArray(record.sideChats)) {
			for (const thread of record.sideChats as SideChatThread[]) {
				if (!isRecord(thread) || !Array.isArray(thread.messages)) continue;
				for (const message of thread.messages) {
					if (!isRecord(message) || message.role !== "assistant") continue;
					const id = nonEmptyString(message.id);
					if (!id) continue;
					sideAssistantIds.add(id);
					const sideKey = `${recordId}\u0000${id}`;
					if (!sideAssistantSeen.has(sideKey)) {
						sideAssistantSeen.add(sideKey);
						sideChatAssistantMessages++;
					}
				}
			}
		}

		for (const rawMessage of messages as unknown[]) {
			if (!isRecord(rawMessage)) continue;
			const message = rawMessage as unknown as LhMessage;
			if (message.role === "custom" && message.customType === "compaction") {
				const id = nonEmptyString(message.id);
				if (id) compactionIds.add(id);
				continue;
			}
			if (message.role === "toolResult" && probeDoneIds.has(message.id)) {
				probeDoneSeen = true;
				continue;
			}
			if (message.role !== "assistant") continue;
			const id = nonEmptyString(message.id);
			const blocks = Array.isArray(message.content) ? message.content : [];
			for (const block of blocks) {
				if (!isRecord(block) || block.type !== "toolCall") continue;
				const args = isRecord(block.arguments) ? block.arguments : {};
				if (
					block.name === "plan_init" ||
					((block.name === "quiz" || block.name === "explain") &&
						nonEmptyString(args.nodeId))
				) {
					teacherSignal = true;
				}
			}
			const role: CostRole =
				kind === "practice"
					? "practice"
					: kind === "code_defense"
						? "code_defense"
						: kind === "free_explore"
							? "free_explore"
							: probeDoneSeen || teacherSignal
								? "teacher"
								: "prober";
			if (id) roleByMessageId.set(id, role);
		}

		// Turns: idempotent by (chat, turn id); each entry step is one billed call.
		if (Array.isArray(record.turns)) {
			for (const turn of record.turns) {
				if (!isRecord(turn)) {
					invalidEntries++;
					continue;
				}
				const turnId = nonEmptyString(turn.id);
				if (!turnId) {
					invalidEntries++;
					continue;
				}
				const key = `${recordId}\u0000${turnId}`;
				if (seenTurns.has(key)) {
					duplicatesSkipped++;
					continue;
				}
				seenTurns.add(key);
				turnsCount++;
				const messageId = nonEmptyString(turn.messageId);
				let category: CostCategory = "conversation";
				let role: CostRole;
				if (messageId && sideAssistantIds.has(messageId)) {
					category = "side_chat";
					role = "side_question";
					const sideKey = `${recordId}\u0000${messageId}`;
					if (!sideUsageSeen.has(sideKey)) {
						sideUsageSeen.add(sideKey);
						sideChatUsageTurns++;
					}
				} else if (messageId && compactionIds.has(messageId)) {
					category = "summary";
					role = "summarizer";
				} else if (messageId && roleByMessageId.has(messageId)) {
					role = roleByMessageId.get(messageId)!;
				} else if (kind === "practice") {
					role = "practice";
				} else if (kind === "code_defense") {
					role = "code_defense";
				} else if (kind === "free_explore") {
					role = "free_explore";
				} else {
					role = "unknown";
					turnRoleUnresolved++;
				}
				const modelId = nonEmptyString(turn.model) ?? "unknown";
				const group = getGroup(modelId, role, category);
				group.turns++;
				const rawSteps = Array.isArray(turn.steps) ? turn.steps : [];
				const steps = rawSteps.filter(isRecord) as Partial<CallUsage>[];
				if (steps.length === 0) {
					turnUsageMissing++;
				}
				for (const step of steps) {
					// Each step in a turn log entry is one billed model call;
					// duplicate turn identities were already removed above.
					addCall(group, modelId, step);
				}

				// Calibration: only single-step conversation turns with complete
				// prompt usage can be compared to a transcript-only estimate.
				if (category === "conversation" && rawSteps.length > 0) {
					if (rawSteps.length !== 1) {
						bumpMissing("multi-step-turn-unmapped");
					} else {
						const step = isRecord(rawSteps[0])
							? (rawSteps[0] as Partial<CallUsage>)
							: null;
						const complete =
							step !== null &&
							finiteNonNegative(step.inputTokens) !== null &&
							finiteNonNegative(step.outputTokens) !== null &&
							finiteNonNegative(step.cacheReadTokens) !== null &&
							finiteNonNegative(step.cacheWriteTokens) !== null;
						if (group.channel === "acp") {
							// ACP prompt usage accumulates across internal tool steps;
							// keep it for spend accounting but never treat it as one
							// request's prompt window for calibration.
							bumpMissing("acp-cumulative-usage-not-window");
						} else if (!complete) {
							bumpMissing("incomplete-usage");
						} else {
							const input = finiteNonNegative(step!.inputTokens)!;
							const read = finiteNonNegative(step!.cacheReadTokens)!;
							const write = finiteNonNegative(step!.cacheWriteTokens)!;
							const actualPrompt = input + read + write;
							const responseIndex = messageId
								? messages.findIndex((m) => isRecord(m) && m.id === messageId)
								: -1;
							if (actualPrompt <= 0) {
								bumpMissing("zero-prompt-usage");
							} else if (responseIndex < 0) {
								bumpMissing("response-message-not-found");
							} else {
								const prefix = messages.slice(0, responseIndex);
								const llm = toLlmMessages(prefix as unknown as AgentMessage[]);
								const estimated = estimateTokens(
									llm as unknown as readonly LhMessage[],
								);
								const error = Math.abs(estimated - actualPrompt) / actualPrompt;
								if (Number.isFinite(error)) {
									calibrationSamples.push({ role, error });
								} else {
									bumpMissing("non-finite-error");
								}
							}
						}
					}
				}
			}
		}

		// Extraction runs: idempotent by (chat, startedAt); stage steps by index.
		if (Array.isArray(record.extractions)) {
			for (const run of record.extractions) {
				if (!isRecord(run)) {
					invalidEntries++;
					continue;
				}
				if (
					typeof run.startedAt !== "number" ||
					!Number.isFinite(run.startedAt)
				) {
					invalidEntries++;
					continue;
				}
				const startedAt = String(run.startedAt);
				const key = `${recordId}\u0000${startedAt}`;
				if (seenExtractions.has(key)) {
					duplicatesSkipped++;
					continue;
				}
				seenExtractions.add(key);
				extractionRuns++;
				const stages: Record<string, unknown> = isRecord(run.stages)
					? (run.stages as Record<string, unknown>)
					: {};
				let sawExtractionStage = false;
				for (const stageName of ["extractor", "auditor"] as const) {
					const stage = stages[stageName];
					if (!isRecord(stage)) continue;
					sawExtractionStage = true;
					const modelId = nonEmptyString(stage.model) ?? "unknown";
					const role: CostRole = stageName;
					const group = getGroup(modelId, role, "extraction");
					group.runs++;
					const steps = Array.isArray(stage.steps)
						? stage.steps.filter(isRecord)
						: [];
					if (steps.length === 0) extractionUsageMissing++;
					for (const step of steps) {
						addCall(group, modelId, step as Partial<CallUsage>);
					}
				}
				if (!sawExtractionStage) extractionUsageMissing++;
			}
		}
	}

	// Background jobs from the explicit optional jobs directory.
	const jobRecords = input.jobs ?? [];
	for (const job of jobRecords) {
		if (!isRecord(job)) {
			invalidEntries++;
			continue;
		}
		const jobId = nonEmptyString(job.id);
		if (!jobId) {
			invalidEntries++;
			continue;
		}
		if (seenJobs.has(jobId)) {
			duplicatesSkipped++;
			continue;
		}
		seenJobs.add(jobId);
		jobsCount++;
		const usage = isRecord(job.usage) ? job.usage : null;
		const modelId =
			usage && nonEmptyString(usage.model)
				? nonEmptyString(usage.model)!
				: "unknown";
		const role = jobRole(nonEmptyString(job.kind) ?? "unknown");
		const group = getGroup(modelId, role, "background");
		group.jobs++;
		if (!usage) {
			jobUsageMissing++;
			continue;
		}
		const steps =
			typeof usage.steps === "number" &&
			Number.isSafeInteger(usage.steps) &&
			usage.steps > 0
				? usage.steps
				: 0;
		const calls = Array.isArray(usage.calls)
			? usage.calls.filter(isRecord)
			: [];
		if (steps === 0) {
			jobUsageMissing++;
			continue;
		}
		if (calls.length > 0 && calls.length === steps) {
			for (const call of calls) {
				addCall(group, modelId, call as Partial<CallUsage>);
			}
		} else {
			if (calls.length > 0) {
				// Aggregate pricing only when the persisted calls cannot be
				// matched to steps; never invent per-step detail.
				bumpMissing("job-call-step-mismatch");
			}
			const aggregate: Partial<CallUsage> = {
				inputTokens: usage.inputTokens as number | undefined,
				outputTokens: usage.outputTokens as number | undefined,
				cacheReadTokens: usage.cacheReadTokens as number | undefined,
				cacheWriteTokens: usage.cacheWriteTokens as number | undefined,
				cacheWrite1hTokens: usage.cacheWrite1hTokens as number | undefined,
				reasoningTokens: usage.reasoningTokens as number | undefined,
			};
			const cost = input.price.jobCost(job as Pick<JobRecord, "usage">);
			addCall(group, modelId, aggregate, cost);
		}
	}

	// Calibration summary by role; insufficient samples publish no percentiles.
	const byRoleMap = new Map<CostRole, number[]>();
	for (const sample of calibrationSamples) {
		const list = byRoleMap.get(sample.role) ?? [];
		list.push(sample.error);
		byRoleMap.set(sample.role, list);
	}
	const byRole: CalibrationRoleSummary[] = [...byRoleMap.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([role, values]) => {
			const sorted = [...values].sort((a, b) => a - b);
			const lowSample = sorted.length < CALIBRATION_MIN_SAMPLE;
			return {
				role,
				sampleCount: sorted.length,
				lowSample,
				p50RelativeError: lowSample ? null : percentile(sorted, 0.5),
				p90RelativeError: lowSample ? null : percentile(sorted, 0.9),
			};
		});

	// Assign anonymous provider/model ordinals in deterministic sorted order.
	const providers = [...new Set([...groups.values()].map((g) => g.provider))].sort();
	const models = [...new Set([...groups.values()].map((g) => g.model))].sort();
	const providerOrdinal = new Map(providers.map((p, i) => [p, i + 1]));
	const modelOrdinal = new Map(models.map((m, i) => [m, i + 1]));

	const outputGroups: ContextCostGroup[] = [...groups.values()]
		.map((group) => ({
			providerGroup: providerOrdinal.get(group.provider)!,
			modelGroup: modelOrdinal.get(group.model)!,
			role: group.role,
			channel: group.channel,
			requestCategory: group.requestCategory,
			turns: group.turns,
			runs: group.runs,
			jobs: group.jobs,
			calls: group.calls,
			tokens: finalizeTokens(group.tokens),
			cost: {
				knownUsd: group.knownUsd,
				knownCalls: group.knownCalls,
				unknownCalls: group.unknownCalls,
				subscriptionCalls: group.subscriptionCalls,
				state: costState(
					group.calls,
					group.knownCalls,
					group.unknownCalls,
					group.subscriptionCalls,
				),
			},
		}))
		.sort(
			(a, b) =>
				a.providerGroup - b.providerGroup ||
				a.modelGroup - b.modelGroup ||
				a.role.localeCompare(b.role) ||
				a.channel.localeCompare(b.channel) ||
				a.requestCategory.localeCompare(b.requestCategory),
		);

	// Missing/limitations lists use only fixed codes and messages.
	if (chats === 0) missing.add("source-chats-empty");
	if (input.jobsProvided !== true) missing.add("background-jobs-source-not-provided");
	if (jobRecords.length > 0 && jobUsageMissing > 0) missing.add("some-job-usage-missing");
	if (jobsCount > 0 && jobUsageMissing === jobsCount) {
		missing.add("background-job-usage-missing");
	}
	if (chats > 0 && turnsCount === 0) missing.add("conversation-usage-log-missing");
	if (turnUsageMissing > 0) missing.add("some-turn-usage-missing");
	if (turnRoleUnresolved > 0) missing.add("some-turn-role-unresolved");
	if (extractionRuns > 0 && extractionUsageMissing > 0) {
		missing.add("some-extraction-usage-missing");
	}
	if (
		sideChatAssistantMessages > 0 &&
		sideChatUsageTurns < sideChatAssistantMessages
	) {
		missing.add("some-side-chat-usage-missing");
	}
	if (chats > 0 || jobsCount > 0) {
		missing.add("historical-system-prompt-unavailable");
		missing.add("historical-tool-schemas-unavailable");
	}
	if (calibrationSamples.length === 0) {
		missing.add("calibration-complete-usage-unavailable");
	} else if (byRole.some((entry) => entry.lowSample)) {
		missing.add("calibration-insufficient-samples");
	}
	if (Object.keys(calibrationMissing).length > 0) {
		missing.add("calibration-some-turns-unmapped");
	}
	missing.add("cpu-cost-missing");
	missing.add("io-cost-missing");
	missing.add("storage-cost-missing");
	missing.add("latency-cost-missing");

	const costSummary = (): CostSummary => ({
		knownUsd: totals.knownUsd,
		knownCalls: totals.knownCalls,
		unknownCalls: totals.unknownCalls,
		subscriptionCalls: totals.subscriptionCalls,
		state: costState(
			totals.calls,
			totals.knownCalls,
			totals.unknownCalls,
			totals.subscriptionCalls,
		),
	});

	return {
		kind: CONTEXT_COST_KIND,
		version: CONTEXT_COST_VERSION,
		coverage: {
			chats,
			jobs: jobsCount,
			turns: turnsCount,
			extractionRuns,
			sideChatAssistantMessages,
			sideChatUsageTurns,
			calls: totals.calls,
			duplicatesSkipped,
			invalidEntries,
		},
		groups: outputGroups,
		totals: {
			calls: totals.calls,
			tokens: finalizeTokens(totals.tokens),
			cost: costSummary(),
			unknownCostReasons: { ...totals.unknownCostReasons },
		},
		accounting: {
			reasoningIsSubsetOfOutput: true,
			cacheWrite1hIsSubsetOfCacheWrite: true,
			knownUsdIsLowerBoundWhenUnknownOrSubscription: true,
		},
		calibration: {
			basis: "transcript-only-estimate-vs-provider-prompt-usage",
			minSample: CALIBRATION_MIN_SAMPLE,
			sampleCount: calibrationSamples.length,
			missing: { ...calibrationMissing },
			byRole,
			singleCalibrationCoefficientPublished: false,
		},
		runtime: {
			cpu: "missing",
			io: "missing",
			storage: "missing",
			latency: "missing",
			network: "missing",
		},
		checks: {
			sourceReadOnly: true,
			writesPerformed: 0,
			networkRequests: 0,
			symlinksFollowed: 0,
			rawContentInReport: false,
			identifiersInReport: false,
			modelNamesInReport: false,
			pathsInReport: false,
			hashesInReport: false,
			missingStatesExplicit: true,
		},
		limitations: [
			"Local aggregate estimate only; not a provider invoice or billing guarantee.",
			"Unpriced calls, subscriptions and missing usage stay explicit; known USD is a lower bound when any call is unknown or subscription-billed.",
			"Reasoning tokens are a subset of output tokens; cache-write 1h tokens are a subset of cache-write tokens; neither is added twice.",
			"CPU, I/O, storage and latency runtime costs are not observed by this offline command and are reported as missing.",
			"Historical system prompts and tool schemas are not stored in chat records, so transcript-only calibration marks them missing and publishes no single coefficient.",
			"ACP/Antigravity prompt usage accumulates across internal tool steps; it is retained for spend accounting but excluded from single-step prompt-window calibration.",
			"Provider/model identities are emitted only as anonymous ordinals; raw content, paths, identifiers and model names are never reported.",
		],
		missing: [...missing].sort(),
	};
}
