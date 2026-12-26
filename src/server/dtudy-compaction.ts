/**
 * Dtudy Phase 9 dynamic-capacity compaction seam (thin hook layer).
 *
 * Keeps upstream `compaction.ts` near-verbatim by owning the dynamic
 * capacity planner integration: reports, summary-attempt blocks, overload
 * logging, protection checks, and capacity-aware threshold gates.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	estimateContextTokens,
	estimateTokens,
	toLlmMessages,
	type ChatRecord,
	type CompactionDetails,
	type LhMessage,
	type LhMarkerMessage,
} from "../core/index.ts";
import {
	capacityOverloadMessage,
	capacityReportFromPlan,
	contextCapacityEnabled,
	estimateCapacityTokens,
	planContextCapacity,
	resolveCapacityLimits,
	type CapacityPlan,
	type CapacityReport,
} from "../core/context-capacity.ts";
import { ANTIGRAVITY_PROVIDER } from "../agent/antigravity/constants.ts";
import type { PiEngine } from "../agent/models.ts";
import type { CompactionDeps } from "./compaction.ts";

declare module "./compaction.ts" {
	interface CompactionDeps {
		/** Fixed scope prompt that must survive compaction. */
		scopeNote?: string;
		/** Opt-in Phase 9 dynamic capacity (default reads LH_CONTEXT_CAPACITY=1). */
		enableCapacity?: boolean;
		/** Configured trigger threshold before window clamping (Phase 9). */
		configuredThresholdTokens?: number;
		/** Known model context window W; absent keeps the setting + unknown marker. */
		contextWindowTokens?: number;
		/** Output/safety reserve R (defaults to COMPACTION_RESERVE_TOKENS). */
		reserveTokens?: number;
		/** Caller-supplied structural protected message ids (Phase 9). */
		protectedMessageIds?: Iterable<string>;
		/** Test/integration override for summary space reservation. */
		summaryReserveTokens?: number;
	}
}

// ─── capacity report + summary-block registry ────────────────────────────────

interface DtudyCompactionState {
	capacityReports: Map<string, CapacityReport>;
	summaryBlocks: Map<string, { key: string; reason: string }>;
}
const g = globalThis as typeof globalThis & { __dtudyCompactionCapacity?: DtudyCompactionState };
function dtudyState(): DtudyCompactionState {
	return (g.__dtudyCompactionCapacity ??= {
		capacityReports: new Map(),
		summaryBlocks: new Map(),
	});
}

/** Latest Phase 9 capacity report for a chat (sanitized numbers/enums only).
 * Defined only while dynamic capacity is enabled. */
export function getCapacityReport(chatId: string): CapacityReport | undefined {
	return dtudyState().capacityReports.get(chatId);
}

export function clearCapacityReport(chatId: string): void {
	dtudyState().capacityReports.delete(chatId);
	dtudyState().summaryBlocks.delete(chatId);
}

function setCapacityReport(chatId: string, report: CapacityReport): void {
	const reports = dtudyState().capacityReports;
	if (!reports.has(chatId) && reports.size >= 256) {
		const oldest = reports.keys().next().value;
		if (oldest !== undefined) reports.delete(oldest);
	}
	reports.set(chatId, report);
}

// ─── effective threshold (capacity-aware reserve) ────────────────────────────

export function effectiveThresholdTokensForReserve(
	settingTokens: number | undefined,
	contextWindowTokens: number | undefined,
	reserveTokens?: number,
): number {
	return resolveCapacityLimits({
		configuredThresholdTokens: settingTokens,
		contextWindowTokens,
		...(reserveTokens !== undefined ? { reserveTokens } : {}),
	}).triggerThresholdTokens;
}

// ─── Phase 9 dynamic capacity helpers ───────────────────────────────────────

function capacityEnabled(deps: CompactionDeps): boolean {
	return deps.enableCapacity ?? contextCapacityEnabled();
}

function capacityPlanFor(deps: CompactionDeps, record: ChatRecord): CapacityPlan {
	const projected = deps.projectMessages?.(record) ?? record.messages;
	return planContextCapacity({
		messages: record.messages,
		projectedMessages: projected,
		systemPromptTokens: deps.systemPromptTokens,
		configuredThresholdTokens: deps.configuredThresholdTokens,
		thresholdTokens: deps.thresholdTokens,
		contextWindowTokens: deps.contextWindowTokens,
		reserveTokens: deps.reserveTokens,
		modelMaxTokens: deps.engine.model.maxTokens,
		model: deps.includeReasoning ? deps.engine.model : undefined,
		protectedMessageIds: deps.protectedMessageIds,
		summaryReserveTokens: deps.summaryReserveTokens,
	});
}

function logCapacityOverload(chatId: string, report: CapacityReport): void {
	console.warn(`[chat ${chatId}] ${capacityOverloadMessage(report)}`);
}

function summaryAttemptKey(deps: CompactionDeps, record: ChatRecord): string {
	const messages = record.messages;
	const first = messages[0];
	const last = messages.at(-1);
	return [
		messages.length,
		first?.id ?? "",
		last?.id ?? "",
		last?.timestamp ?? "",
		deps.thresholdTokens,
		deps.configuredThresholdTokens ?? "",
		deps.contextWindowTokens ?? "",
		deps.reserveTokens ?? "",
		deps.summaryReserveTokens ?? "",
		deps.includeReasoning === true ? "r1" : "r0",
	].join(":");
}

function capacityPromptNote(plan: CapacityPlan): string {
	const categories = Object.entries(plan.protection.categories)
		.filter(([, count]) => (count ?? 0) > 0)
		.map(([category, count]) => `${category}:${count}`)
		.join(", ");
	return `Keep protected tail items verbatim and do not drop them (${plan.protection.indices.size} structural items${categories ? `; ${categories}` : ""}). The retained tail is not part of the transcript to summarize; do not duplicate it.`;
}

function legacyProjectedContextTokens(
	messages: readonly LhMessage[],
	systemPromptTokens: number,
	model?: PiEngine["model"],
): number {
	const est = estimateContextTokens(messages, model);
	if (est.lastUsageIndex !== null) return est.tokens;
	return estimateTokens(toLlmMessages(messages as unknown as readonly AgentMessage[]) as unknown as readonly LhMessage[], model) + systemPromptTokens;
}

// ─── gate hooks for ensureCompacted / kickCompaction ─────────────────────────

/** AGY owns its native history and compaction; clear stale capacity state
 * when capacity mode is on. Returns true when this route must stop here. */
export function antigravityCompactionGate(deps: CompactionDeps, chatId: string): boolean {
	if (deps.engine.model.provider !== ANTIGRAVITY_PROVIDER) return false;
	if (capacityEnabled(deps)) clearCapacityReport(chatId);
	return true;
}

export function shouldSkipEnsureCompaction(
	deps: CompactionDeps,
	record: ChatRecord,
	chatId: string,
	model: PiEngine["model"] | undefined,
): boolean {
	if (capacityEnabled(deps)) {
		const plan = capacityPlanFor(deps, record);
		if (!plan.triggered) {
			setCapacityReport(chatId, capacityReportFromPlan(plan, { status: "below-threshold" }));
			return true;
		}
		if (plan.overload || plan.noProgress) {
			const report = capacityReportFromPlan(plan, {
				status: plan.overload ? "overload" : "no-progress",
				historySummaryOutcome: "blocked",
				historySummaryReason: plan.overload ? "overload-before-summary" : "no-progress-cut",
			});
			setCapacityReport(chatId, report);
			if (plan.overload) logCapacityOverload(chatId, report);
			return true;
		}
		return false;
	}
	return legacyProjectedContextTokens(
		deps.projectMessages?.(record) ?? record.messages,
		deps.systemPromptTokens,
		model,
	) <= deps.thresholdTokens;
}

export function shouldSkipKickCompaction(deps: CompactionDeps, record: ChatRecord, chatId: string): boolean {
	if (capacityEnabled(deps)) {
		const plan = capacityPlanFor(deps, record);
		if (!plan.triggered) {
			setCapacityReport(chatId, capacityReportFromPlan(plan, { status: "below-threshold" }));
			return true;
		}
		if (plan.overload || plan.noProgress) {
			const report = capacityReportFromPlan(plan, {
				status: plan.overload ? "overload" : "no-progress",
				historySummaryOutcome: "blocked",
				historySummaryReason: plan.overload ? "overload-before-summary" : "no-progress-cut",
			});
			setCapacityReport(chatId, report);
			if (plan.overload) logCapacityOverload(chatId, report);
			return true;
		}
		return false;
	}
	return legacyProjectedContextTokens(
		record.messages,
		deps.systemPromptTokens,
		deps.includeReasoning ? deps.engine.model : undefined,
	) <= deps.thresholdTokens;
}

// ─── compact() capacity controller ──────────────────────────────────────────

export interface CompactCapacityController {
	readonly abort: boolean;
	readonly tokensBefore: number;
	readonly cut: number;
	onCutDidNotAdvance(): void;
	onEmptySummary(): void;
	promptExtras(deps: CompactionDeps): { scopeNote?: string; capacityNote?: string };
	prepareCommit(input: {
		deps: CompactionDeps;
		current: ChatRecord;
		messages: readonly LhMessage[];
		marker: LhMarkerMessage;
		cut: number;
		details: CompactionDetails;
		model: PiEngine["model"] | undefined;
	}): boolean;
	afterCommit(): void;
}

export function beginCompactionCapacity(
	deps: CompactionDeps,
	record: ChatRecord,
	chatId: string,
): CompactCapacityController | undefined {
	if (!capacityEnabled(deps)) return undefined;
	const plan = capacityPlanFor(deps, record);
	const tokensBefore = plan.before.totalTokens;
	const abortController = (): CompactCapacityController => ({
		abort: true,
		tokensBefore,
		cut: 0,
		onCutDidNotAdvance() {},
		onEmptySummary() {},
		promptExtras() { return {}; },
		prepareCommit: () => false,
		afterCommit() {},
	});
	if (!plan.triggered) {
		setCapacityReport(chatId, capacityReportFromPlan(plan, { status: "below-threshold" }));
		return abortController();
	}
	if (plan.overload || plan.noProgress) {
		const report = capacityReportFromPlan(plan, {
			status: plan.overload ? "overload" : "no-progress",
			historySummaryOutcome: "blocked",
			historySummaryReason: plan.overload ? "overload-before-summary" : "no-progress-cut",
		});
		setCapacityReport(chatId, report);
		if (plan.overload) logCapacityOverload(chatId, report);
		return abortController();
	}
	const blocked = dtudyState().summaryBlocks.get(chatId);
	if (blocked?.key === summaryAttemptKey(deps, record)) {
		const report = capacityReportFromPlan(plan, {
			status: "no-progress",
			unresolvedReasons: [blocked.reason, "summary-blocked-awaiting-history-change"],
			historySummaryOutcome: "blocked",
			historySummaryReason: blocked.reason,
		});
		setCapacityReport(chatId, report);
		return abortController();
	}
	const cut = plan.cutIndex;
	if (cut <= 0 || cut >= record.messages.length) {
		setCapacityReport(chatId, capacityReportFromPlan(plan, { status: "no-progress" }));
		return abortController();
	}
	let finalReport: CapacityReport | undefined;
	return {
		abort: false,
		tokensBefore,
		cut,
		onCutDidNotAdvance() {
			setCapacityReport(chatId, capacityReportFromPlan(plan, {
				status: "no-progress",
				historySummaryOutcome: "blocked",
				historySummaryReason: "cut-did-not-advance",
			}));
		},
		onEmptySummary() {
			dtudyState().summaryBlocks.set(chatId, { key: summaryAttemptKey(deps, record), reason: "empty-summary" });
			setCapacityReport(chatId, capacityReportFromPlan(plan, {
				status: "no-progress",
				unresolvedReasons: ["empty-summary"],
				historySummaryOutcome: "blocked",
				historySummaryReason: "empty-summary",
			}));
		},
		promptExtras(promptDeps) {
			return {
				...(promptDeps.scopeNote ? { scopeNote: promptDeps.scopeNote } : {}),
				capacityNote: capacityPromptNote(plan),
			};
		},
		prepareCommit({ deps: commitDeps, current, messages, marker, cut: commitCut, details, model }) {
			const staleSnapshot = current.messages.length !== messages.length ||
				current.messages.some((message, index) => message.id !== messages[index]!.id);
			if (staleSnapshot) {
				const report = capacityReportFromPlan(plan, {
					status: "no-progress",
					unresolvedReasons: ["stale-record-during-summary"],
					historySummaryOutcome: "blocked",
					historySummaryReason: "stale-record-during-summary",
				});
				setCapacityReport(chatId, report);
				return false; // never splice a stale cut or log usage for a superseded snapshot
			}
			const end = messages.length;
			const currentIds = new Set(current.messages.map((message) => message.id));
			const projective = commitDeps.projectMessages?.(current) ?? current.messages;
			const extras = projective.filter((message) => !currentIds.has(message.id));
			const candidate = [...current.messages.slice(0, end), marker, ...current.messages.slice(end)];
			const afterEstimate = estimateCapacityTokens([...candidate, ...extras], commitDeps.systemPromptTokens, model);
			const keptIds = new Set(current.messages.slice(commitCut).map((message) => message.id));
			const droppedProtected = [...plan.protection.messageIds].filter((id) => !keptIds.has(id));
			if (droppedProtected.length > 0) {
				const report = capacityReportFromPlan(plan, {
					status: "overload",
					estimatedTokensAfter: afterEstimate.totalTokens,
					unresolvedReasons: ["protected-item-would-be-dropped"],
					historySummaryOutcome: "blocked",
					historySummaryReason: "protected-preservation-check-failed",
				});
				dtudyState().summaryBlocks.set(chatId, { key: summaryAttemptKey(commitDeps, record), reason: "protected-preservation-check-failed" });
				setCapacityReport(chatId, report);
				logCapacityOverload(chatId, report);
				return false;
			}
			const hardCapacity = plan.limits.hardCapacityTokens;
			if (hardCapacity !== null && afterEstimate.totalTokens > hardCapacity) {
				const report = capacityReportFromPlan(plan, {
					status: "overload",
					estimatedTokensAfter: afterEstimate.totalTokens,
					tailTokens: estimateTokens(messages.slice(commitCut), model),
					unknownMarkers: afterEstimate.unknownMarkers,
					unresolvedReasons: ["post-compaction-exceeds-hard-capacity"],
					historySummaryOutcome: "blocked",
					historySummaryReason: "post-compaction-still-over-hard-capacity",
				});
				dtudyState().summaryBlocks.set(chatId, { key: summaryAttemptKey(commitDeps, record), reason: "post-compaction-exceeds-hard-capacity" });
				setCapacityReport(chatId, report);
				logCapacityOverload(chatId, report);
				return false; // never commit a checkpoint that still cannot be sent safely
			}
			finalReport = capacityReportFromPlan(plan, {
				status: "compacted",
				estimatedTokensAfter: afterEstimate.totalTokens,
				tailTokens: estimateTokens(messages.slice(commitCut), model),
				unknownMarkers: afterEstimate.unknownMarkers,
				unresolvedReasons: afterEstimate.totalTokens > plan.limits.triggerThresholdTokens
					? ["retained-tail-above-trigger-within-hard-capacity"]
					: [],
				historySummaryOutcome: "applied",
				historySummaryReason: "dynamic-legal-tail",
			});
			details.capacity = {
				status: finalReport.status,
				configuredThresholdTokens: finalReport.configuredThresholdTokens,
				triggerThresholdTokens: finalReport.triggerThresholdTokens,
				modelWindowTokens: finalReport.modelWindowTokens,
				reserveTokens: finalReport.reserveTokens,
				hardCapacityTokens: finalReport.hardCapacityTokens,
				estimatedTokensBefore: finalReport.estimatedTokensBefore,
				estimatedTokensAfter: afterEstimate.totalTokens,
				protectedTokens: finalReport.protectedTokens,
				tailTokens: finalReport.tailTokens,
				summaryReserveTokens: finalReport.summaryReserveTokens,
				recoverableBudgetTokens: finalReport.recoverableBudgetTokens,
				windowKnown: finalReport.windowKnown,
				usageAnchored: finalReport.usageAnchored,
				unknownMarkers: finalReport.unknownMarkers,
				unresolvedReasons: finalReport.unresolvedReasons,
				cutAdvanced: finalReport.cutAdvanced,
			};
			return true;
		},
		afterCommit() {
			dtudyState().summaryBlocks.delete(chatId);
			if (finalReport) setCapacityReport(chatId, finalReport);
		},
	};
}

export function compactionPromptExtras(
	deps: CompactionDeps,
	capacity: CompactCapacityController | undefined,
): { scopeNote?: string; capacityNote?: string } {
	if (!capacity || capacity.abort) {
		return deps.scopeNote ? { scopeNote: deps.scopeNote } : {};
	}
	return capacity.promptExtras(deps);
}
