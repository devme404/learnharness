/**
 * THE COMPACTION SERVICE (owner round 14, 2026-10-05): the trigger
 * plumbing around core/compaction's pure cuts and markers.
 *
 * TOPOLOGY (why this is simple): question and problem poses TERMINATE
 * their runs, so the "user is thinking" pause is always a BETWEEN-RUNS
 * window. Compaction therefore never touches a live run:
 *
 *   - SETTLE KICK — a turn settles (onFinish, after persist) and the
 *     projected context is over threshold: the summary starts NOW, in
 *     the background, while the learner reads/answers — usually done
 *     long before the next input arrives.
 *   - TURN-START GATE — every turn (client POST or wake) awaits any
 *     in-flight compaction for its chat BEFORE appends or beginTurn;
 *     if the record is STILL over threshold (cold sessions, kicks that
 *     lost their engine), compaction runs synchronously inside the
 *     request. Structurally gated: nothing model-facing for the chat
 *     interleaves with a running compaction (owner ruling — minimal
 *     surface for anything to go wrong).
 *   - OVERFLOW RECOVERY — a run that dies on context length needs no
 *     special path: the next turn's gate compacts and the fresh run
 *     starts small.
 *
 * The summary is written by the session's OWN conversation model (owner
 * ruling) via the zero-tool one-shot sub-agent seam; its usage lands in
 * the chat's append-only turns log (the money channel) keyed by the
 * marker's id.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import {
	activeCompactionOf,
	buildCompactionPrompt,
	compactionCutIndex,
	COMPACTION_RESERVE_TOKENS,
	estimateContextTokens,
	estimateTokens,
	newCompactionMarker,
	planTreeToText,
	serializeForSummary,
	toLlmMessages,
	type CompactionDetails,
	type ChatRecord,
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
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { ANTIGRAVITY_PROVIDER } from "../agent/antigravity/constants.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** The summarizer's system prompt — server-owned operational framing,
 *  not model-facing doctrine (buildCompactionPrompt carries the shape). */
const SUMMARIZER_SYSTEM_PROMPT =
	"You are the session-compaction summarizer for a tutoring agent. You receive the transcript span to summarize and write exactly the summary the instructions demand — nothing else, no preamble, no meta-commentary.";

/** The one-shot summary call: zero tools, one turn, text out. The engine
 *  is the chat's own conversation engine (owner ruling: the session's
 *  model writes its own summary). Injectable for tests. */
export type Summarizer = (prompt: string, engine: PiEngine) => Promise<{ summary: string; usage: Usage }>;

/** The production summarizer over the sub-agent seam. */
async function subagentSummarizer(prompt: string, engine: PiEngine): Promise<{ summary: string; usage: Usage }> {
	let usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const { text, newMessages } = await runSubagent([], {
		// The engine override is always present (the chat's own conversation
		// engine — owner ruling), so the role label never resolves an
		// engine; "researcher" is the least-wrong existing ModelRole label
		// for a one-shot text job (the cast documents the dead path).
		role: "researcher" as never,
		prompt,
		engine,
		systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
		// Operational work for the foreground conversation, not a worker task.
		bypassWorkerRequestAdmission: true,
		onUsage: (u) => {
			usage = u;
		},
	});
	// A provider-declared incomplete response is not a usable checkpoint,
	// even when it contains nonempty text. Match Pi's compaction failure
	// semantics: leave the existing history and prior summary untouched.
	if (newMessages.some((message) => message.role === "assistant" && message.stopReason === "length")) {
		throw new Error("Compaction summary hit the output limit and is incomplete");
	}
	return { summary: text, usage };
}

/** Everything the service needs from its host (chat-handler wires the
 *  production versions; tests inject). */
export interface CompactionDeps {
	/** Eligibility only for NEW runs; structural waits still apply. */
	canStart?: () => boolean;
	chatStore: ChatStore;
	/** The chat's conversation engine — also the summarizer's. */
	engine: PiEngine;
	/** provider:id of the engine (usage + marker provenance). */
	modelId: string;
	/** The session kind (summarizer wording: tutor vs practice). */
	kind: "teach" | "practice" | "probe";
	/** The effective trigger threshold, RESOLVED by the caller:
	 *  min(settings threshold, contextWindow − reserve) — the owner's
	 *  effective-trigger ruling. The catalog window lookup is the
	 *  caller's (chat-handler has the model id at hand). */
	thresholdTokens: number;
	/** Opt-in reasoning accounting; absent/false uses the original heuristic. */
	includeReasoning?: boolean;
	/** The composed system prompt's token estimate (chars/4) — the
	 *  projection the provider actually receives starts with it. */
	systemPromptTokens: number;
	/** Trigger against a prospective request without recording/summarizing
	 * its new cargo. The cut and summary still use only saved history. */
	projectMessages?: (record: ChatRecord) => readonly LhMessage[];
	/** Injectable summarizer (tests); default = the sub-agent one-shot. */
	summarize?: Summarizer;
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

// ─── the registry (module-global on globalThis, jobs.ts's pattern) ─────────

interface CompactionState {
	inFlight: Map<string, Promise<void>>;
	capacityReports: Map<string, CapacityReport>;
	summaryBlocks: Map<string, { key: string; reason: string }>;
}
const g = globalThis as typeof globalThis & { __lhCompaction?: CompactionState };
function state(): CompactionState {
	const current = (g.__lhCompaction ??= { inFlight: new Map(), capacityReports: new Map(), summaryBlocks: new Map() });
	if (!current.capacityReports) current.capacityReports = new Map();
	if (!current.summaryBlocks) current.summaryBlocks = new Map();
	return current;
}

/** Latest Phase 9 capacity report for a chat (sanitized numbers/enums only).
 * Defined only while dynamic capacity is enabled. */
export function getCapacityReport(chatId: string): CapacityReport | undefined {
	return state().capacityReports.get(chatId);
}

export function clearCapacityReport(chatId: string): void {
	state().capacityReports.delete(chatId);
	state().summaryBlocks.delete(chatId);
}

function setCapacityReport(chatId: string, report: CapacityReport): void {
	const reports = state().capacityReports;
	if (!reports.has(chatId) && reports.size >= 256) {
		const oldest = reports.keys().next().value;
		if (oldest !== undefined) reports.delete(oldest);
	}
	reports.set(chatId, report);
}

/** Is a compaction running for this chat? (The client status event's
 *  server-side twin — tests and the SSE emitter read it.) */
export function compactionInFlight(chatId: string): boolean {
	return state().inFlight.has(chatId);
}

/** Await any in-flight compaction for the chat — the structural gate
 *  every model interaction for the chat passes through. */
export async function awaitCompaction(chatId: string): Promise<void> {
	const running = state().inFlight.get(chatId);
	if (running) await running;
}

// ─── the effective threshold (owner ruling: min(setting, window − reserve)) ─

/** Resolve the effective trigger. Unknown window → the setting alone
 *  (honest: no fake window — the catalog-index precedent). */
export function effectiveThresholdTokens(
	settingTokens: number | undefined,
	contextWindowTokens: number | undefined,
	reserveTokens?: number,
): number {
	return resolveEffectiveThreshold(settingTokens, contextWindowTokens, reserveTokens);
}

function resolveEffectiveThreshold(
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

// ─── the estimate over the ACTIVE projection ────────────────────────────────

/** The projected context estimate: what the next LLM call would carry.
 *  THE TRIGGER LAW (pi's, verified 2026-10-05): anchor on the last
 *  assistant message's provider-reported usage — it already counted
 *  the system prompt, tool declarations, and the provider's own
 *  tokenizer — and chars/4-estimate ONLY messages appended after it.
 *  estimateContextTokens refuses anchors that predate a compaction
 *  marker (that usage described context the next request will NOT
 *  carry), so the fallback path runs the plain heuristic over the
 *  CUT-HONORED projection (never the dropped span) plus the additive
 *  prompt term the anchor would have covered. Supplying a model opts into
 *  reasoning-aware estimates; the service supplies it only when enabled. */
export function projectedContextTokens(messages: readonly LhMessage[], systemPromptTokens: number, model?: PiEngine["model"]): number {
	const est = estimateContextTokens(messages, model);
	if (est.lastUsageIndex !== null) return est.tokens;
	return estimateTokens(toLlmMessages(messages as readonly AgentMessage[]) as unknown as readonly LhMessage[], model) + systemPromptTokens;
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

// ─── the compaction run ─────────────────────────────────────────────────────

/** Run one compaction for the chat (the registry mutex is HELD by the
 *  caller — ensureCompacted). Reads the record fresh, cuts, summarizes,
 *  inserts the marker after the summarized messages, records usage,
 *  notifies. Never throws upward past the registry cleanup. */
async function compact(deps: CompactionDeps, chatId: string): Promise<void> {
	// The actual start seam, shared by preflight, background, and manual
	// callers. An earlier request check is insufficient: a competing answer
	// may claim ownership while ensureCompacted awaits the structural gate.
	// There is no await between this check and starting the summary; an
	// already-running compaction is still awaited by every preflight.
	if (isTurnRunning(chatId)) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	const messages = record.messages;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	const dynamicCapacity = capacityEnabled(deps);
	let capacityPlan: CapacityPlan | undefined;
	let tokensBefore: number;
	let cut: number;
	if (dynamicCapacity) {
		capacityPlan = capacityPlanFor(deps, record);
		tokensBefore = capacityPlan.before.totalTokens;
		if (!capacityPlan.triggered) {
			setCapacityReport(chatId, capacityReportFromPlan(capacityPlan, { status: "below-threshold" }));
			return; // settled beneath while we waited
		}
		if (capacityPlan.overload || capacityPlan.noProgress) {
			const report = capacityReportFromPlan(capacityPlan, {
				status: capacityPlan.overload ? "overload" : "no-progress",
				historySummaryOutcome: "blocked",
				historySummaryReason: capacityPlan.overload ? "overload-before-summary" : "no-progress-cut",
			});
			setCapacityReport(chatId, report);
			if (capacityPlan.overload) logCapacityOverload(chatId, report);
			return;
		}
		const blocked = state().summaryBlocks.get(chatId);
		if (blocked?.key === summaryAttemptKey(deps, record)) {
			const report = capacityReportFromPlan(capacityPlan, {
				status: "no-progress",
				unresolvedReasons: [blocked.reason, "summary-blocked-awaiting-history-change"],
				historySummaryOutcome: "blocked",
				historySummaryReason: blocked.reason,
			});
			setCapacityReport(chatId, report);
			return;
		}
		cut = capacityPlan.cutIndex;
		if (cut <= 0 || cut >= messages.length) {
			setCapacityReport(chatId, capacityReportFromPlan(capacityPlan, { status: "no-progress" }));
			return;
		}
	} else {
		tokensBefore = projectedContextTokens(deps.projectMessages?.(record) ?? messages, deps.systemPromptTokens, model);
		if (tokensBefore <= deps.thresholdTokens) return; // settled beneath while we waited
		cut = compactionCutIndex(messages, undefined, model);
		if (cut <= 0 || cut >= messages.length) return; // no history can be dropped
	}

	// The previous compaction's kept boundary (chained compactions
	// summarize the old summary + what rode after it).
	const previous = activeCompactionOf(messages);
	const prevKept = previous ? messages.findIndex((m) => m.id === previous.details.firstKeptMessageId) : -1;
	// ANTI-CHURN GUARD: when the cut cannot advance past the previous
	// kept boundary, the span is empty (or repeats it) — the kept tail
	// alone carries the projection and re-summarizing the same span
	// cannot shrink it. Reachable only when the threshold sits below
	// kept-tail + summary (a hand-edited record below the settings
	// floor); skipping keeps the loop honest instead of churning.
	if (previous && prevKept !== -1 && cut <= prevKept) {
		if (capacityPlan) {
			setCapacityReport(chatId, capacityReportFromPlan(capacityPlan, {
				status: "no-progress",
				historySummaryOutcome: "blocked",
				historySummaryReason: "cut-did-not-advance",
			}));
		}
		console.info(
			`[chat ${chatId}] compaction skipped — the kept tail alone exceeds the threshold (raise it or shrink the tail)`,
		);
		return;
	}

	// The span: from the PREVIOUS kept boundary through the cut.
	let spanStart = 0;
	let priorSummary: string | null = null;
	if (previous && prevKept > 0) {
		spanStart = prevKept;
		priorSummary = previous.content;
	}
	const span = messages.slice(spanStart, cut);
	// The separately supplied prior summary replaces all summary markers
	// in this span. Without a resolved prior boundary, retain the existing
	// legacy fallback rather than silently discarding summary-only context.
	const summaryMessages = priorSummary
		? span.filter((m) => m.role !== "custom" || m.customType !== "compaction")
		: span;
	let prompt: string;
	try {
		const spanText = serializeForSummary(summaryMessages);
		const fullSpan = priorSummary ? `[SYSTEM NOTE — prior compaction summary, still authoritative where not superseded]\n${priorSummary}\n\n${spanText}` : spanText;

		prompt = buildCompactionPrompt({
			spanText: fullSpan,
			planTreeText: planTreeToText(record.tree, messages),
			kind: deps.kind,
			...(deps.scopeNote ? { scopeNote: deps.scopeNote } : {}),
			...(capacityPlan ? { capacityNote: capacityPromptNote(capacityPlan) } : {}),
		});
	} catch (err) {
		console.error(`[chat ${chatId}] compaction failed:`, err);
		return;
	}

	emit("compaction-changed", { chatId, running: true });
	try {
		const summarize = deps.summarize ?? subagentSummarizer;
		const { summary, usage } = await summarize(prompt, deps.engine);
		const trimmed = summary.trim();
		if (!trimmed) {
			if (capacityPlan) {
				state().summaryBlocks.set(chatId, { key: summaryAttemptKey(deps, record), reason: "empty-summary" });
				setCapacityReport(chatId, capacityReportFromPlan(capacityPlan, {
					status: "no-progress",
					unresolvedReasons: ["empty-summary"],
					historySummaryOutcome: "blocked",
					historySummaryReason: "empty-summary",
				}));
			}
			return; // an empty summary is a refusal artifact — leave the record honest
		}

		const firstKept = messages[cut]!;
		const details: CompactionDetails = {
			firstKeptMessageId: firstKept.id,
			tokensBefore,
			model: deps.modelId,
			at: new Date().toISOString(),
		};
		const marker = newCompactionMarker(trimmed, details);
		// Re-read: the learner may skip or toggle while the summary runs.
		// The marker goes where the summarized chat ended, so the result
		// matches compacting first and acting after (#518).
		const current = deps.chatStore.getChat(chatId);
		if (!current) throw new Error(`Chat not found: ${chatId}`);
		const staleSnapshot = current.messages.length !== messages.length ||
			current.messages.some((message, index) => message.id !== messages[index]!.id);
		if (capacityPlan && staleSnapshot) {
			if (capacityPlan) {
				const report = capacityReportFromPlan(capacityPlan, {
					status: "no-progress",
					unresolvedReasons: ["stale-record-during-summary"],
					historySummaryOutcome: "blocked",
					historySummaryReason: "stale-record-during-summary",
				});
				setCapacityReport(chatId, report);
			}
			return; // never splice a stale cut or log usage for a superseded snapshot
		}
		const end = messages.length;
		let finalCapacityReport: CapacityReport | undefined;
		if (capacityPlan) {
			const currentIds = new Set(current.messages.map((message) => message.id));
			const projective = deps.projectMessages?.(current) ?? current.messages;
			const extras = projective.filter((message) => !currentIds.has(message.id));
			const candidate = [...current.messages.slice(0, end), marker, ...current.messages.slice(end)];
			const afterEstimate = estimateCapacityTokens([...candidate, ...extras], deps.systemPromptTokens, model);
			const keptIds = new Set(current.messages.slice(cut).map((message) => message.id));
			const droppedProtected = [...capacityPlan.protection.messageIds].filter((id) => !keptIds.has(id));
			if (droppedProtected.length > 0) {
				const report = capacityReportFromPlan(capacityPlan, {
					status: "overload",
					estimatedTokensAfter: afterEstimate.totalTokens,
					unresolvedReasons: ["protected-item-would-be-dropped"],
					historySummaryOutcome: "blocked",
					historySummaryReason: "protected-preservation-check-failed",
				});
				state().summaryBlocks.set(chatId, { key: summaryAttemptKey(deps, record), reason: "protected-preservation-check-failed" });
				setCapacityReport(chatId, report);
				logCapacityOverload(chatId, report);
				return;
			}
			const hardCapacity = capacityPlan.limits.hardCapacityTokens;
			if (hardCapacity !== null && afterEstimate.totalTokens > hardCapacity) {
				const report = capacityReportFromPlan(capacityPlan, {
					status: "overload",
					estimatedTokensAfter: afterEstimate.totalTokens,
					tailTokens: estimateTokens(messages.slice(cut), model),
					unknownMarkers: afterEstimate.unknownMarkers,
					unresolvedReasons: ["post-compaction-exceeds-hard-capacity"],
					historySummaryOutcome: "blocked",
					historySummaryReason: "post-compaction-still-over-hard-capacity",
				});
				state().summaryBlocks.set(chatId, { key: summaryAttemptKey(deps, record), reason: "post-compaction-exceeds-hard-capacity" });
				setCapacityReport(chatId, report);
				logCapacityOverload(chatId, report);
				return; // never commit a checkpoint that still cannot be sent safely
			}
			finalCapacityReport = capacityReportFromPlan(capacityPlan, {
				status: "compacted",
				estimatedTokensAfter: afterEstimate.totalTokens,
				tailTokens: estimateTokens(messages.slice(cut), model),
				unknownMarkers: afterEstimate.unknownMarkers,
				unresolvedReasons: afterEstimate.totalTokens > capacityPlan.limits.triggerThresholdTokens
					? ["retained-tail-above-trigger-within-hard-capacity"]
					: [],
				historySummaryOutcome: "applied",
				historySummaryReason: "dynamic-legal-tail",
			});
			details.capacity = {
				status: finalCapacityReport.status,
				configuredThresholdTokens: finalCapacityReport.configuredThresholdTokens,
				triggerThresholdTokens: finalCapacityReport.triggerThresholdTokens,
				modelWindowTokens: finalCapacityReport.modelWindowTokens,
				reserveTokens: finalCapacityReport.reserveTokens,
				hardCapacityTokens: finalCapacityReport.hardCapacityTokens,
				estimatedTokensBefore: finalCapacityReport.estimatedTokensBefore,
				estimatedTokensAfter: afterEstimate.totalTokens,
				protectedTokens: finalCapacityReport.protectedTokens,
				tailTokens: finalCapacityReport.tailTokens,
				summaryReserveTokens: finalCapacityReport.summaryReserveTokens,
				recoverableBudgetTokens: finalCapacityReport.recoverableBudgetTokens,
				windowKnown: finalCapacityReport.windowKnown,
				usageAnchored: finalCapacityReport.usageAnchored,
				unknownMarkers: finalCapacityReport.unknownMarkers,
				unresolvedReasons: finalCapacityReport.unresolvedReasons,
				cutAdvanced: finalCapacityReport.cutAdvanced,
			};
		}
		deps.chatStore.saveMessages(chatId, [...current.messages.slice(0, end), marker, ...current.messages.slice(end)]);
		state().summaryBlocks.delete(chatId);
		if (finalCapacityReport) setCapacityReport(chatId, finalCapacityReport);
		// The money channel: the summary is a real model call on the
		// session's own engine — its usage keys to the marker (provenance:
		// the transcript shows the compaction divider at the marker).
		deps.chatStore.appendTurnUsage(chatId, {
			id: crypto.randomUUID(),
			messageId: marker.id,
			at: details.at,
			model: deps.modelId,
			steps: [
				{
					inputTokens: usage.input,
					outputTokens: usage.output,
					cacheReadTokens: usage.cacheRead,
					cacheWriteTokens: usage.cacheWrite,
					cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
					reasoningTokens: usage.reasoning ?? 0,
				},
			],
		});
		// Notify-then-fetch: the record gained the marker (the client's
		// dividers appear) and the status event ends the send gate.
		emit("record-changed", { chatId });
	} catch (err) {
		// A failed compaction leaves the record untouched — the next
		// turn-start gate retries (the same self-healing law as the
		// extraction trigger).
		console.error(`[chat ${chatId}] compaction failed:`, err);
	} finally {
		emit("compaction-changed", { chatId, running: false });
	}
}

/**
 * The gate + trigger in one: await any in-flight compaction, then — if
 * the record is STILL over threshold — run one synchronously (the
 * caller's request waits; the owner's structural-gate ruling). Idempotent
 * under concurrency through the registry mutex.
 */
export async function ensureCompacted(deps: CompactionDeps, chatId: string): Promise<void> {
	// Skipped under tests, the extraction-trigger precedent: scripted
	// chats are fixtures — the service itself is tested directly with an
	// injected summarizer.
	if (process.env.NODE_ENV === "test" && !deps.summarize) return;
	await awaitCompaction(chatId);
	// Another fresh preflight may have started a summary after our initial
	// structural check. Join it BEFORE any eligibility/threshold early exit:
	// those checks govern new runs, never permission to bypass a live one.
	const concurrent = state().inFlight.get(chatId);
	if (concurrent) {
		await concurrent;
		return;
	}
	// AGY owns its native history and compaction. Preserve the structural
	// wait above, but never generate a host summary or cut for this route.
	if (deps.engine.model.provider === ANTIGRAVITY_PROVIDER) {
		if (capacityEnabled(deps)) clearCapacityReport(chatId);
		return;
	}
	if (deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	if (capacityEnabled(deps)) {
		const plan = capacityPlanFor(deps, record);
		if (!plan.triggered) {
			setCapacityReport(chatId, capacityReportFromPlan(plan, { status: "below-threshold" }));
			return;
		}
		if (plan.overload || plan.noProgress) {
			const report = capacityReportFromPlan(plan, {
				status: plan.overload ? "overload" : "no-progress",
				historySummaryOutcome: "blocked",
				historySummaryReason: plan.overload ? "overload-before-summary" : "no-progress-cut",
			});
			setCapacityReport(chatId, report);
			if (plan.overload) logCapacityOverload(chatId, report);
			return;
		}
	} else if (projectedContextTokens(deps.projectMessages?.(record) ?? record.messages, deps.systemPromptTokens, model) <= deps.thresholdTokens) return;
	const admitted = state().inFlight.get(chatId);
	if (admitted) {
		await admitted;
		return;
	}
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	try {
		await run;
	} finally {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	}
}

/**
 * The settle kick (fire-and-forget): the turn settled, the learner is
 * about to read/answer — if the projection is over threshold, the
 * summary starts NOW and finishes inside the pause. Wired at
 * chat-handler's onFinish tail; engineless or over-threshold-nothing
 * are silent no-ops. The next turn's ensureCompacted gate picks up
 * whatever this leaves running.
 */
export function kickCompaction(buildDeps: () => CompactionDeps | null, chatId: string): void {
	if (state().inFlight.has(chatId)) return;
	const deps = buildDeps();
	if (!deps || deps.engine.model.provider === ANTIGRAVITY_PROVIDER || deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	if (capacityEnabled(deps)) {
		const plan = capacityPlanFor(deps, record);
		if (!plan.triggered) {
			setCapacityReport(chatId, capacityReportFromPlan(plan, { status: "below-threshold" }));
			return;
		}
		if (plan.overload || plan.noProgress) {
			const report = capacityReportFromPlan(plan, {
				status: plan.overload ? "overload" : "no-progress",
				historySummaryOutcome: "blocked",
				historySummaryReason: plan.overload ? "overload-before-summary" : "no-progress-cut",
			});
			setCapacityReport(chatId, report);
			if (plan.overload) logCapacityOverload(chatId, report);
			return;
		}
	} else if (projectedContextTokens(record.messages, deps.systemPromptTokens, deps.includeReasoning ? deps.engine.model : undefined) <= deps.thresholdTokens) return;
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	void run.finally(() => {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	});
}
