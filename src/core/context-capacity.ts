/**
 * Phase 9 (plan §14) dynamic context capacity and tiered reclamation planner.
 *
 * Pure core: no I/O, no network, no model calls, no mutation of saved history.
 * Opt-in via LH_CONTEXT_CAPACITY=1 at the server seam; absent or non-1 leaves
 * the legacy threshold/cut path untouched.
 *
 * The planner separates:
 * - W (known model window) and R (output/safety reserve) → hard input capacity;
 * - the configured/effective compaction trigger threshold (never silently
 *   conflated with the hard capacity);
 * - one-shot accounting of known prompt/usage budget (usage anchors already
 *   include prompt/tools, so the prompt estimate is added only when unanchored);
 * - a dynamic, message-boundary-legal retained tail that preserves protected
 *   messages; when safety cannot be proven, the content is retained or an
 *   explicit overload is reported instead of deleting it.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	COMPACTION_RESERVE_TOKENS,
	DEFAULT_COMPACTION_THRESHOLD_TOKENS,
	activeCompactionOf,
	compactionCutIndex,
	estimateContextTokens,
	estimateMessageTokens,
	estimateTokens,
	keptIndexFor,
} from "./compaction.ts";
import { activeProblemOf, toLlmMessages, type LhMessage, type LhMarkerMessage } from "./native-messages.ts";
import { QUESTION_TOOLS } from "./pending.ts";
import { projectSessionEvidence, type SessionEvidenceEvent } from "./session-evidence.ts";
import { collectCitations } from "./citations.ts";
import { CONFIDENT_THRESHOLD } from "./confidence-calibration.ts";
import type { ChatRecord } from "./contracts/chat.ts";

export const CONTEXT_CAPACITY_ENV = "LH_CONTEXT_CAPACITY";

/** Opt-in Phase 9 switch, independent of all earlier phase flags. */
export function contextCapacityEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return env[CONTEXT_CAPACITY_ENV] === "1";
}

export type CapacityStatus =
	| "below-threshold"
	| "compacted"
	| "overload"
	| "no-progress";

export type CapacityReclaimTier =
	| "early-layers"
	| "exact-duplicate-view"
	| "recoverable-tool-projection"
	| "low-relevance-evidence"
	| "graph-background"
	| "history-summary"
	| "overload-report";

export type CapacityReclaimOutcome =
	| "already-applied"
	| "not-run"
	| "retained"
	| "not-needed"
	| "selected"
	| "blocked"
	| "applied";

export interface CapacityReclaimDecision {
	tier: CapacityReclaimTier;
	outcome: CapacityReclaimOutcome;
	reason: string;
}

export interface CapacityLimitsInput {
	configuredThresholdTokens?: number;
	contextWindowTokens?: number;
	reserveTokens?: number;
	modelMaxTokens?: number;
}

export interface CapacityLimits {
	configuredThresholdTokens: number;
	modelWindowTokens: number | null;
	reserveTokens: number;
	hardCapacityTokens: number | null;
	triggerThresholdTokens: number;
	windowKnown: boolean;
}

function positiveFinite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** W − R is the hard input capacity; the trigger stays separate and never
 * exceeds the hard capacity when the window is known. Unknown window keeps
 * the configured threshold and reports the unknown marker. */
export function resolveCapacityLimits(input: CapacityLimitsInput): CapacityLimits {
	const configured = positiveFinite(input.configuredThresholdTokens)
		? Math.floor(input.configuredThresholdTokens)
		: DEFAULT_COMPACTION_THRESHOLD_TOKENS;
	const reserveBase = input.reserveTokens !== undefined && Number.isFinite(input.reserveTokens) && input.reserveTokens >= 0
		? Math.floor(input.reserveTokens)
		: COMPACTION_RESERVE_TOKENS;
	const reserve = positiveFinite(input.modelMaxTokens)
		? Math.min(reserveBase, Math.floor(input.modelMaxTokens))
		: reserveBase;
	if (!positiveFinite(input.contextWindowTokens)) {
		return {
			configuredThresholdTokens: configured,
			modelWindowTokens: null,
			reserveTokens: reserve,
			hardCapacityTokens: null,
			triggerThresholdTokens: configured,
			windowKnown: false,
		};
	}
	const windowTokens = Math.floor(input.contextWindowTokens);
	const hardCapacityTokens = Math.max(1, windowTokens - reserve);
	return {
		configuredThresholdTokens: configured,
		modelWindowTokens: windowTokens,
		reserveTokens: reserve,
		hardCapacityTokens,
		triggerThresholdTokens: Math.min(configured, hardCapacityTokens),
		windowKnown: true,
	};
}

export interface CapacityEstimate {
	totalTokens: number;
	usageTokens: number;
	trailingTokens: number;
	systemPromptTokens: number;
	/** Where the system prompt estimate was counted. Usage anchors already
	 * include it; unanchored heuristic adds it exactly once. */
	promptAccounting: "included-in-usage" | "added-heuristic";
	usageAnchored: boolean;
	unknownMarkers: string[];
}

/** Estimate the projected request without double-counting a known prompt
 * budget. Same estimator law as projectedContextTokens, made explicit. */
export function estimateCapacityTokens(
	messages: readonly LhMessage[],
	systemPromptTokens: number,
	model?: Model<Api>,
): CapacityEstimate {
	const promptTokens = Math.max(0, Math.ceil(Number.isFinite(systemPromptTokens) ? systemPromptTokens : 0));
	const est = estimateContextTokens(messages, model);
	if (est.lastUsageIndex !== null) {
		return {
			totalTokens: est.tokens,
			usageTokens: est.usageTokens,
			trailingTokens: est.trailingTokens,
			systemPromptTokens: promptTokens,
			promptAccounting: "included-in-usage",
			usageAnchored: true,
			unknownMarkers: [],
		};
	}
	let projected: number;
	try {
		projected = estimateTokens(toLlmMessages(messages as unknown as Parameters<typeof toLlmMessages>[0]) as unknown as readonly LhMessage[], model);
	} catch {
		projected = estimateTokens(messages, model);
	}
	return {
		totalTokens: projected + promptTokens,
		usageTokens: 0,
		trailingTokens: projected,
		systemPromptTokens: promptTokens,
		promptAccounting: "added-heuristic",
		usageAnchored: false,
		unknownMarkers: ["usage-unknown"],
	};
}

export type CapacityProtectionCategory =
	| "caller"
	| "explicit-selection"
	| "pending-pose"
	| "active-problem"
	| "current-turn"
	| "error-repair"
	| "high-confidence-error"
	| "evidence-repair"
	| "symbolic-derivation"
	| "source-citation"
	| "commitment"
	| "goal-plan"
	| "user-requirement";

export interface CapacityProtection {
	/** Earliest protected index in the active span, or null when none found. */
	earliestIndex: number | null;
	/** Unique protected message indices in the active span. */
	indices: ReadonlySet<number>;
	messageIds: ReadonlySet<string>;
	protectedTokens: number;
	categories: Partial<Record<CapacityProtectionCategory, number>>;
	/** Structural evidence that could not be verified, so high-risk content
	 * cannot be safely assumed absent. Callers fall back conservatively. */
	unverifiedReasons: string[];
}

function collectTextStrings(value: unknown, out: string[], depth = 0): void {
	if (depth > 8 || value === null || value === undefined) return;
	if (typeof value === "string") {
		if (value.trim()) out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const entry of value) collectTextStrings(entry, out, depth + 1);
		return;
	}
	if (typeof value === "object") {
		for (const entry of Object.values(value as Record<string, unknown>)) collectTextStrings(entry, out, depth + 1);
	}
}

function textHasCitation(text: string): boolean {
	return text.includes("lh-citation:") || text.includes("lh-evidence://v1/") ||
		text.includes("lh-evidence:") || text.includes("[tutor-quote-") ||
		text.includes("[tutor_citation") || collectCitations(text).length > 0;
}

function messageHasCitation(message: LhMessage): boolean {
	const raw = message as { content?: unknown; arguments?: unknown };
	const strings: string[] = [];
	collectTextStrings(raw.content, strings);
	if (message.role === "assistant" && Array.isArray((message as { content?: unknown }).content)) {
		for (const block of (message as { content: Array<{ type?: string; arguments?: unknown }> }).content) {
			if (block?.type === "toolCall") collectTextStrings(block.arguments, strings);
		}
	}
	return strings.some(textHasCitation);
}

function textHasSymbolicMath(text: string): boolean {
	return /\$\$[\s\S]+\$\$|\$[^$\n]+\$|\\\(|\\\)|\\\[|\\\]|\\[a-zA-Z]{2,}/.test(text);
}

function messageHasSymbolicDerivation(message: LhMessage): boolean {
	if (message.role === "assistant") {
		const rawContent: unknown = (message as { content?: unknown }).content;
		if (typeof rawContent === "string") return textHasSymbolicMath(rawContent);
		const content = rawContent;
		if (!Array.isArray(content)) return false;
		for (const block of content as Array<{ type?: string; text?: string; thinking?: string }>) {
			if (typeof block?.text === "string" && textHasSymbolicMath(block.text)) return true;
		}
	}
	return false;
}

function hasExplicitGraphSelection(message: LhMessage): boolean {
	if (message.role !== "custom" || message.customType !== "graph-context") return false;
	const details = message.details as { propositions?: unknown; chains?: unknown; learning?: unknown } | null | undefined;
	const props = details?.propositions;
	const chains = details?.chains;
	return (Array.isArray(props) && props.length > 0) || (Array.isArray(chains) && chains.length > 0);
}

function graphContextCarriesGoalPlan(message: LhMessage): boolean {
	if (message.role !== "custom" || message.customType !== "graph-context") return false;
	const details = message.details as { learning?: unknown } | null | undefined;
	const learning = details?.learning;
	if (!learning || typeof learning !== "object") return false;
	const record = learning as Record<string, unknown>;
	return ["goal", "courseGoal", "courseTitle", "chapterTitle", "targetNodeIds", "material", "chapterKeyPoints"]
		.some((key) => {
			const value = record[key];
			if (typeof value === "string") return value.trim().length > 0;
			if (Array.isArray(value)) return value.length > 0;
			return value !== null && value !== undefined;
		});
}

function eventPosKey(pos: { messageId: string; partIndex: number }): string {
	return `${pos.messageId}:${pos.partIndex}`;
}

function isIndependentPracticeOutcome(event: SessionEvidenceEvent): boolean {
	if (event.outcome !== "solved") return false;
	return !(typeof event.rung === "string" && event.rung.trim().length > 0 && event.rung !== "R0");
}

/** Deterministic conservative protection scan. Structural facts only: no
 * semantic guessing about whether unrelated-looking text is safe to drop.
 * Caller-supplied message ids are always protected. */
export function detectProtectedMessages(
	messages: readonly LhMessage[],
	startIndex: number,
	model?: Model<Api>,
	protectedMessageIds?: Iterable<string>,
): CapacityProtection {
	const start = Math.max(0, Math.min(startIndex, messages.length));
	const indices = new Set<number>();
	const categories: Partial<Record<CapacityProtectionCategory, number>> = {};
	const unverifiedReasons = new Set<string>();
	const add = (index: number, category: CapacityProtectionCategory) => {
		if (index < start || index >= messages.length) return;
		indices.add(index);
		categories[category] = (categories[category] ?? 0) + 1;
	};
	const findCallIndex = (toolCallId: string): number => {
		for (let i = messages.length - 1; i >= start; i--) {
			const message = messages[i]!;
			if (message.role !== "assistant") continue;
			if (message.content.some((block) => block.type === "toolCall" && block.id === toolCallId)) return i;
		}
		return -1;
	};
	const resultIndicesByCall = new Map<string, number>();
	for (let i = start; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			resultIndicesByCall.set(message.toolCallId, i);
		}
	}

	if (protectedMessageIds) {
		const wanted = new Set(protectedMessageIds);
		if (wanted.size > 0) {
			for (let i = start; i < messages.length; i++) {
				if (wanted.has(messages[i]!.id)) add(i, "caller");
			}
		}
	}

	// Explicit learner graph selections, goal/plan context, and structured
	// plan calls stay preserved (Phase 4 + Phase 9 boundaries).
	for (let i = start; i < messages.length; i++) {
		const message = messages[i]!;
		if (hasExplicitGraphSelection(message)) add(i, "explicit-selection");
		if (graphContextCarriesGoalPlan(message)) add(i, "goal-plan");
		if (message.role === "custom" && message.customType === "practice-next") add(i, "user-requirement");
		if (message.role === "custom" && message.customType === "practice-thinking") add(i, "active-problem");
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const args = block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)
					? block.arguments as Record<string, unknown>
					: undefined;
				if (block.name === "plan_init") {
					add(i, "goal-plan");
					const resultIndex = resultIndicesByCall.get(block.id);
					if (resultIndex !== undefined) add(resultIndex, "goal-plan");
				}
				const committed = args && (
					(typeof args.correctAnswer === "string" && args.correctAnswer.trim().length > 0) ||
					(Array.isArray(args.correctAnswer) && args.correctAnswer.length > 0) ||
					(typeof args.modelSolution === "string" && args.modelSolution.trim().length > 0)
				);
				if (committed) {
					add(i, "commitment");
					const resultIndex = resultIndicesByCall.get(block.id);
					if (resultIndex !== undefined) add(resultIndex, "commitment");
				}
			}
			if (messageHasSymbolicDerivation(message)) add(i, "symbolic-derivation");
		}
	}

	// Current turn / in-progress teaching exchange: latest learner message
	// (including a side-question exchange or practice thinking submission).
	for (let i = messages.length - 1; i >= start; i--) {
		const message = messages[i]! as { role?: string; customType?: string; content?: unknown };
		if (message.role === "user" || message.role === "custom" && (message.customType === "side-question" || message.customType === "practice-thinking") && typeof message.content === "string" && message.content.length > 0) {
			add(i, "current-turn");
			break;
		}
	}

	// Pending tool calls / unanswered poses: any assistant toolCall without
	// a result anywhere later in the active span.
	const resultIds = new Set<string>();
	for (let i = start; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "toolResult" && typeof message.toolCallId === "string") resultIds.add(message.toolCallId);
	}
	for (let i = messages.length - 1; i >= start; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant") continue;
		if (message.stopReason === "error" || message.stopReason === "aborted") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && !resultIds.has(block.id)) add(i, "pending-pose");
		}
	}

	// Active practice problem call and its latest thinking submission.
	const activeProblem = activeProblemOf(messages);
	if (activeProblem) {
		const callIndex = findCallIndex(activeProblem.toolCallId);
		if (callIndex >= 0) add(callIndex, "active-problem");
		for (let i = messages.length - 1; i >= start; i--) {
			const message = messages[i]!;
			if (message.role === "custom" && message.customType === "practice-thinking") {
				const problemCallId = (message.details as { problemCallId?: unknown } | null)?.problemCallId;
				if (problemCallId === activeProblem.toolCallId) add(i, "active-problem");
				break;
			}
		}
	}

	// All structured tool errors / failed assistant generations and the retry
	// that follows them stay paired, not only the latest error.
	for (let i = start; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) {
			add(i, "error-repair");
			continue;
		}
		if (message.role !== "toolResult" || message.isError !== true) continue;
		add(i, "error-repair");
		const callIndex = findCallIndex(message.toolCallId);
		if (callIndex >= 0) add(callIndex, "error-repair");
		for (let j = i + 1; j < messages.length; j++) {
			const later = messages[j]!;
			if (later.role !== "toolResult" || later.isError === true || later.toolName !== message.toolName) continue;
			add(j, "error-repair");
			const retryCall = findCallIndex(later.toolCallId);
			if (retryCall >= 0) add(retryCall, "error-repair");
			break;
		}
	}

	// Latest question/problem exchange (current teaching/checkpoint process).
	for (let i = messages.length - 1; i >= start; i--) {
		const message = messages[i]!;
		if (message.role !== "toolResult") continue;
		if ((QUESTION_TOOLS as readonly string[]).includes(message.toolName) || message.toolName === "problem") {
			const callIndex = findCallIndex(message.toolCallId);
			add(callIndex >= 0 ? callIndex : i, "current-turn");
			break;
		}
	}

	// Every explicit source/citation-bearing message, not only the latest.
	for (let i = start; i < messages.length; i++) {
		if (messageHasCitation(messages[i]!)) add(i, "source-citation");
	}

	// Structural evidence: high-confidence misses and later repairs, using
	// the same projectSessionEvidence seam as Phase 3, never keywords.
	let evidenceEvents: readonly SessionEvidenceEvent[] | null = null;
	try {
		const projected = projectSessionEvidence({
			id: "capacity-scan",
			title: "capacity-scan",
			createdAt: "",
			updatedAt: "",
			messages: messages as LhMessage[],
		} as unknown as ChatRecord);
		evidenceEvents = projected?.events ?? null;
	} catch {
		evidenceEvents = null;
	}
	if (!evidenceEvents) {
		unverifiedReasons.add("structural-evidence-unverifiable");
	} else {
		const questionsByPos = new Map<string, SessionEvidenceEvent>();
		const problemsByPos = new Map<string, SessionEvidenceEvent>();
		for (const event of evidenceEvents) {
			if (event.kind === "question") questionsByPos.set(eventPosKey(event), event);
			else if (event.kind === "problem") problemsByPos.set(eventPosKey(event), event);
		}
		const missOrderByNode = new Map<string, number>();
		for (const [order, event] of evidenceEvents.entries()) {
			if (event.kind !== "answer" || event.dismissed === true || event.dontKnow === true) continue;
			if (event.correct !== false || typeof event.confidence !== "number" || event.confidence < CONFIDENT_THRESHOLD) continue;
			add(event.messageIndex, "high-confidence-error");
			const pose = event.pose ? questionsByPos.get(eventPosKey(event.pose)) : undefined;
			if (pose) add(pose.messageIndex, "high-confidence-error");
			if (pose?.nodeId && !missOrderByNode.has(pose.nodeId)) missOrderByNode.set(pose.nodeId, order);
		}
		for (const [order, event] of evidenceEvents.entries()) {
			if (event.kind === "answer" && event.correct === true && event.dismissed !== true && event.dontKnow !== true) {
				const pose = event.pose ? questionsByPos.get(eventPosKey(event.pose)) : undefined;
				const missOrder = pose?.nodeId ? missOrderByNode.get(pose.nodeId) : undefined;
				if (missOrder !== undefined && order > missOrder) {
					add(event.messageIndex, "evidence-repair");
					if (pose) add(pose.messageIndex, "evidence-repair");
				}
			} else if (event.kind === "outcome" && isIndependentPracticeOutcome(event) && event.pose) {
				const poseKey = eventPosKey(event.pose);
				const problem = problemsByPos.get(poseKey);
				const matched = problem?.targets?.some((target) => {
					const missOrder = missOrderByNode.get(target);
					return missOrder !== undefined && order > missOrder;
				});
				if (matched) {
					add(event.messageIndex, "evidence-repair");
					add(event.pose.messageIndex, "evidence-repair");
					for (const work of evidenceEvents) {
						if (work.kind === "work" && work.pose && eventPosKey(work.pose) === poseKey) {
							add(work.messageIndex, "evidence-repair");
						}
					}
				}
			}
		}
	}

	let earliestIndex: number | null = null;
	let protectedTokens = 0;
	const messageIds = new Set<string>();
	for (const index of [...indices].sort((a, b) => a - b)) {
		earliestIndex ??= index;
		protectedTokens += estimateMessageTokens(messages[index]!, model);
		messageIds.add(messages[index]!.id);
	}
	return {
		earliestIndex,
		indices,
		messageIds,
		protectedTokens,
		categories,
		unverifiedReasons: [...unverifiedReasons].sort(),
	};
}

function isLegalCutCandidate(message: LhMessage): boolean {
	if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) return false;
	if (message.role === "custom") {
		if (["compaction", "plan-block", "problem-dismissed", "problem-dismissal-undone"].includes(message.customType)) return false;
		if (message.customType === "side-question" && !message.content) return false;
	}
	return message.role === "user" || message.role === "assistant" || message.role === "custom";
}

/** Nearest legal cut candidate at or before index, never above floor. */
function legalCutAtOrBefore(messages: readonly LhMessage[], index: number, floor: number): number {
	for (let i = Math.min(index, messages.length - 1); i >= floor; i--) {
		if (isLegalCutCandidate(messages[i]!)) return i;
	}
	return floor;
}

export function defaultSummaryReserveTokens(baseTokens: number): number {
	const base = positiveFinite(baseTokens) ? baseTokens : DEFAULT_COMPACTION_THRESHOLD_TOKENS;
	return Math.min(4_096, Math.max(128, Math.ceil(base * 0.02)));
}

export interface CapacityPlanInput {
	/** Saved history used for the legal cut and protection boundaries. */
	messages: readonly LhMessage[];
	/** Effective request projection (saved history plus any undelivered cargo). */
	projectedMessages?: readonly LhMessage[];
	systemPromptTokens: number;
	configuredThresholdTokens?: number;
	/** Backward-compatible alias when the caller has only an effective threshold. */
	thresholdTokens?: number;
	contextWindowTokens?: number;
	reserveTokens?: number;
	modelMaxTokens?: number;
	model?: Model<Api>;
	protectedMessageIds?: Iterable<string>;
	summaryReserveTokens?: number;
}

export interface CapacityPlan {
	limits: CapacityLimits;
	before: CapacityEstimate;
	triggered: boolean;
	projectedExtraTokens: number;
	protection: CapacityProtection;
	summaryReserveTokens: number;
	keepRecentTokens: number;
	cutIndex: number;
	startIndex: number;
	cutAdvanced: boolean;
	noProgress: boolean;
	protectedBoundary: number | null;
	tailTokens: number;
	plannedAfterTokens: number;
	overload: boolean;
	unresolvedReasons: string[];
	unknownMarkers: string[];
	recoverableBudgetTokens: number;
	reclaim: CapacityReclaimDecision[];
}

/** Plan one compaction/reclamation decision without mutating any state. */
export function planContextCapacity(input: CapacityPlanInput): CapacityPlan {
	const limits = resolveCapacityLimits({
		configuredThresholdTokens: input.configuredThresholdTokens ?? input.thresholdTokens,
		contextWindowTokens: input.contextWindowTokens,
		reserveTokens: input.reserveTokens,
		modelMaxTokens: input.modelMaxTokens,
	});
	const projected = input.projectedMessages ?? input.messages;
	const before = estimateCapacityTokens(projected, input.systemPromptTokens, input.model);
	const triggered = before.totalTokens > limits.triggerThresholdTokens;
	const unknownMarkers = new Set(before.unknownMarkers);
	if (!limits.windowKnown) unknownMarkers.add("window-unknown");

	const previous = activeCompactionOf(input.messages);
	const prevKept = previous ? keptIndexFor(input.messages, previous) : -1;
	const startIndex = previous ? Math.max(0, prevKept) : 0;

	const protection = detectProtectedMessages(input.messages, startIndex, input.model, input.protectedMessageIds);
	const evidenceUnverifiable = protection.unverifiedReasons.length > 0;
	if (evidenceUnverifiable) unknownMarkers.add("structural-evidence-unverifiable");

	const safeProjectionTokens = (messages: readonly LhMessage[]): number => {
		try {
			return estimateTokens(
				toLlmMessages(messages as unknown as Parameters<typeof toLlmMessages>[0]) as unknown as readonly LhMessage[],
				input.model,
			);
		} catch {
			return estimateTokens(messages, input.model);
		}
	};
	const savedHeuristic = safeProjectionTokens(input.messages);
	const projectedHeuristic = safeProjectionTokens(projected);
	const projectedExtraTokens = Math.max(0, projectedHeuristic - savedHeuristic);

	const summaryReserveTokens = Math.max(
		0,
		Math.floor(input.summaryReserveTokens ?? defaultSummaryReserveTokens(limits.hardCapacityTokens ?? limits.triggerThresholdTokens)),
	);
	const overhead = Math.max(0, Math.ceil(input.systemPromptTokens)) + summaryReserveTokens + projectedExtraTokens;
	const availableByTarget = Math.max(0, limits.triggerThresholdTokens - overhead);
	const availableByHard = limits.hardCapacityTokens === null ? Number.POSITIVE_INFINITY : Math.max(0, limits.hardCapacityTokens - overhead);
	const keepRecentTokens = Math.min(availableByTarget, availableByHard);

	const dynamicCut = compactionCutIndex(input.messages, keepRecentTokens, input.model);
	const protectedBoundary = protection.earliestIndex === null
		? null
		: legalCutAtOrBefore(input.messages, protection.earliestIndex, startIndex);
	const plannedCutIndex = protectedBoundary === null ? dynamicCut : Math.min(dynamicCut, protectedBoundary);
	const cutIndex = evidenceUnverifiable ? startIndex : plannedCutIndex;
	const cutAdvanced = !evidenceUnverifiable && cutIndex > startIndex && cutIndex < input.messages.length;
	const noProgress = !cutAdvanced;
	const tailTokens = cutIndex < input.messages.length ? estimateTokens(input.messages.slice(cutIndex), input.model) : 0;
	const plannedAfterTokens = overhead + tailTokens;

	const unresolvedReasons: string[] = [...protection.unverifiedReasons];
	const protectedMinTailTokens = protectedBoundary === null ? 0 : estimateTokens(input.messages.slice(protectedBoundary), input.model);
	let overload = false;
	if (limits.hardCapacityTokens !== null && before.totalTokens > limits.hardCapacityTokens) {
		if (noProgress) {
			overload = true;
			unresolvedReasons.push("cut-cannot-advance");
		}
		if (protectedBoundary !== null && overhead + protectedMinTailTokens > limits.hardCapacityTokens) {
			overload = true;
			unresolvedReasons.push("protected-items-exceed-hard-capacity");
		}
		if (cutAdvanced && plannedAfterTokens > limits.hardCapacityTokens) {
			overload = true;
			unresolvedReasons.push("required-content-exceeds-hard-capacity");
		}
	}
	if (!overload && noProgress && triggered) unresolvedReasons.push("cut-cannot-advance");

	const recoverableBase = limits.hardCapacityTokens ?? limits.triggerThresholdTokens;
	const recoverableBudgetTokens = Math.max(
		0,
		recoverableBase - Math.max(0, Math.ceil(input.systemPromptTokens)) - summaryReserveTokens - protection.protectedTokens,
	);

	const reclaim: CapacityReclaimDecision[] = [
		{ tier: "early-layers", outcome: "not-run", reason: "early-layers-not-invoked-here; resident-projections-counted-once" },
		{ tier: "exact-duplicate-view", outcome: "retained", reason: "no-proven-safe-reclaim-in-capacity-module" },
		{ tier: "recoverable-tool-projection", outcome: "retained", reason: "recovery-not-verified" },
		{ tier: "low-relevance-evidence", outcome: "retained", reason: "relevance-not-guessed" },
		{ tier: "graph-background", outcome: "retained", reason: "relevance-not-guessed" },
		{
			tier: "history-summary",
			outcome: !triggered ? "not-needed" : overload || noProgress ? "blocked" : "selected",
			reason: !triggered ? "below-threshold" : overload ? "overload-before-summary" : noProgress ? "no-progress-cut" : "dynamic-legal-tail",
		},
		{ tier: "overload-report", outcome: overload ? "applied" : "not-needed", reason: overload ? "hard-capacity-or-protected" : "not-overloaded" },
	];

	return {
		limits,
		before,
		triggered,
		projectedExtraTokens,
		protection,
		summaryReserveTokens,
		keepRecentTokens,
		cutIndex,
		startIndex,
		cutAdvanced,
		noProgress,
		protectedBoundary,
		tailTokens,
		plannedAfterTokens,
		overload,
		unresolvedReasons: [...new Set(unresolvedReasons)],
		unknownMarkers: [...unknownMarkers].sort(),
		recoverableBudgetTokens,
		reclaim,
	};
}

export interface CapacityReport {
	mode: "dynamic";
	status: CapacityStatus;
	configuredThresholdTokens: number;
	triggerThresholdTokens: number;
	modelWindowTokens: number | null;
	reserveTokens: number;
	hardCapacityTokens: number | null;
	estimatedTokensBefore: number;
	estimatedTokensAfter: number | null;
	protectedTokens: number;
	tailTokens: number;
	summaryReserveTokens: number;
	recoverableBudgetTokens: number;
	windowKnown: boolean;
	usageAnchored: boolean;
	unknownMarkers: string[];
	unresolvedReasons: string[];
	reclaim: CapacityReclaimDecision[];
	cutAdvanced: boolean;
}

export interface CapacityReportPatch {
	status?: CapacityStatus;
	estimatedTokensAfter?: number | null;
	tailTokens?: number;
	protectedTokens?: number;
	unknownMarkers?: readonly string[];
	unresolvedReasons?: readonly string[];
	cutAdvanced?: boolean;
	historySummaryOutcome?: CapacityReclaimOutcome;
	historySummaryReason?: string;
}

/** Build a sanitized numeric/enum report (no message text, ids, paths). */
export function capacityReportFromPlan(plan: CapacityPlan, patch: CapacityReportPatch = {}): CapacityReport {
	const status = patch.status
		?? (plan.overload ? "overload" : !plan.triggered ? "below-threshold" : plan.noProgress ? "no-progress" : "compacted");
	const unknownMarkers = new Set([...plan.unknownMarkers, ...(patch.unknownMarkers ?? [])]);
	const unresolvedReasons = [...new Set([...plan.unresolvedReasons, ...(patch.unresolvedReasons ?? [])])];
	const reclaim = plan.reclaim.map((decision) => {
		if (decision.tier !== "history-summary" || !patch.historySummaryOutcome) return { ...decision };
		return {
			...decision,
			outcome: patch.historySummaryOutcome,
			reason: patch.historySummaryReason ?? decision.reason,
		};
	});
	return {
		mode: "dynamic",
		status,
		configuredThresholdTokens: plan.limits.configuredThresholdTokens,
		triggerThresholdTokens: plan.limits.triggerThresholdTokens,
		modelWindowTokens: plan.limits.modelWindowTokens,
		reserveTokens: plan.limits.reserveTokens,
		hardCapacityTokens: plan.limits.hardCapacityTokens,
		estimatedTokensBefore: plan.before.totalTokens,
		estimatedTokensAfter: patch.estimatedTokensAfter ?? null,
		protectedTokens: patch.protectedTokens ?? plan.protection.protectedTokens,
		tailTokens: patch.tailTokens ?? plan.tailTokens,
		summaryReserveTokens: plan.summaryReserveTokens,
		recoverableBudgetTokens: plan.recoverableBudgetTokens,
		windowKnown: plan.limits.windowKnown,
		usageAnchored: plan.before.usageAnchored,
		unknownMarkers: [...unknownMarkers].sort(),
		unresolvedReasons,
		reclaim,
		cutAdvanced: patch.cutAdvanced ?? plan.cutAdvanced,
	};
}

export function capacityOverloadMessage(report: CapacityReport): string {
	const hard = report.hardCapacityTokens === null ? "unknown" : String(report.hardCapacityTokens);
	const after = report.estimatedTokensAfter === null ? String(report.estimatedTokensBefore) : String(report.estimatedTokensAfter);
	const reasons = report.unresolvedReasons.length > 0 ? report.unresolvedReasons.join(", ") : "capacity-exceeded";
	return `Context capacity overload (${reasons}). Estimated tokens ${after} exceed effective input capacity ${hard} ` +
		`(model window ${report.modelWindowTokens ?? "unknown"}, reserve ${report.reserveTokens}, threshold ${report.triggerThresholdTokens}; ` +
		`protected ${report.protectedTokens}, retained tail ${report.tailTokens}). The request was not sent. ` +
		"Continue in a new session, remove large attachments, or select a model with a larger context window; saved history was kept intact.";
}
