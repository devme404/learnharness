/**
 * Turn epistemic extraction & idempotent self-healing sync
 * (Cognitive Harness 2.0, §5.2).
 *
 * Scans persisted, cleanly paired `(assistant toolCall, non-error toolResult)`
 * entries in a `ChatRecord` (ignoring `stopReason="error"/"aborted"`,
 * `retryDrops` failed tails, synthetic `call_conc_*` dismissals, and
 * `practice-thinking` intermediate markers), enforces `resolveTombstoneChain()`
 * and `verifyExactQuotes()`, appends idempotently inside `withLedgerWriteLock`,
 * and refreshes only affected nodes via $O(1)$ `applyIncrementalEvent()`.
 */

import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type {
	AttributionStatus,
	ChatRecord,
	CrossScopeEdge,
	DerivedNodeState,
	EpistemicEvent,
	EpistemicTier,
	ErrorKind,
	GraphChain,
	GraphNode,
	RecurringErrorEntry,
	TombstoneEntry,
} from "../core/contracts.ts";
import { quizConfidence } from "../core/epistemic/quiz-confidence.ts";
import { readPracticeTiming } from "./practice-timing.ts";
import { emit } from "../core/events.ts";
import {
	INTERRUPTED_TEXT,
	practiceProblemForCall,
	problemInputForConclude,
	type LhMessage,
} from "../core/native-messages.ts";
import { createTombstoneChainResolver, resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import { applyIncrementalEvent, type FireAncestorTarget } from "../core/epistemic/incremental.ts";
import {
	readEpistemicEventsSnapshot,
	replayEpistemicStateCached,
} from "../core/epistemic/replay-cache.ts";
import { computeFireCreditWeight } from "../core/fire/virtual-anchor.ts";
import { verifyExactQuotes, type ClaimAuditItem } from "../core/assessment/exact-quote.ts";
import type {
	ChatStore,
	CurriculumStore,
	DerivedIndexPort,
	EpistemicStore,
	GraphStore,
	HypergraphStore,
} from "../core/ports.ts";
import { reconcileAutoChapterCompletion } from "./chapter-auto-complete.ts";
import { withLedgerWriteLock } from "./stores.ts";
import { resolveChatScope } from "./session-scope.ts";
import type { ResolvedSessionScope } from "../core/session-scope.ts";

export interface EpistemicSyncDeps {
	chatStore: ChatStore;
	graphStore?: HypergraphStore | GraphStore;
	epistemicStore?: EpistemicStore;
	derivedIndex?: DerivedIndexPort;
	/** Optional in-memory state cache (primarily for tests or hot cache callers). */
	stateCache?: Map<string, DerivedNodeState>;
	/** Curriculum store used to reconcile chapter auto-completion after new events land. */
	curriculumStore?: CurriculumStore;
	/** Set false to skip chapter auto-completion even when a curriculum store is wired. */
	autoCompleteChapters?: boolean;
}

export interface ExtractedEpistemicArtifacts {
	events: EpistemicEvent[];
	recurringErrors: RecurringErrorEntry[];
	downgradedClaims: number;
	/** Model/plugin attributions skipped because they fell outside session scope. */
	skippedOutOfScope?: string[];
}

export interface EpistemicSyncResult {
	appendedEvents: number;
	appendedErrors: number;
	downgradedClaims: number;
	updatedNodeIds: string[];
}

/** Graph nodes for the local-slug alignment — a broken ledger read degrades
 *  to "no known nodes" (the extraction unit's legacy behavior), never to an
 *  exception that would fail the whole settlement/reconciliation. */
function readNodesSafe(
	graphStore?: HypergraphStore | GraphStore,
): ReadonlyArray<Pick<GraphNode, "id" | "name">> {
	try {
		return graphStore?.readNodes() ?? [];
	} catch {
		return [];
	}
}

function readTombstonesSafe(graphStore?: HypergraphStore | GraphStore): TombstoneEntry[] {
	if (graphStore && "readTombstones" in graphStore && typeof graphStore.readTombstones === "function") {
		return graphStore.readTombstones();
	}
	return [];
}

function readCrossEdgesSafe(graphStore?: HypergraphStore | GraphStore): CrossScopeEdge[] {
	if (graphStore && "readCrossEdges" in graphStore && typeof graphStore.readCrossEdges === "function") {
		return graphStore.readCrossEdges();
	}
	return [];
}

function readChainsSafe(graphStore?: HypergraphStore | GraphStore): GraphChain[] {
	return graphStore ? graphStore.readChains() : [];
}

function mapRungToHint(rung: unknown): 0 | 1 | 2 | 3 | 4 | 5 {
	switch (rung) {
		case "R1":
			return 1;
		case "R2":
			return 2;
		case "R3":
			return 3;
		case "R4":
			return 4;
		case "R5":
			return 5;
		default:
			return 0;
	}
}

function mapMissClassToErrorKind(missClass: unknown): ErrorKind | undefined {
	switch (missClass) {
		case "cue":
			return "cue_miss";
		case "discrimination":
			return "discrimination_error";
		case "execution":
			return "execution_slip";
		case "careless":
			return "careless";
		case "structural":
			return "structural";
		default:
			return undefined;
	}
}

function isInterruptedToolResult(result: ToolResultMessage): boolean {
	for (const block of result.content) {
		if (block.type === "text" && block.text === INTERRUPTED_TEXT) {
			return true;
		}
	}
	return false;
}

function extractThinkingTextForSpan(
	messages: readonly LhMessage[],
	fromIndexExclusive: number,
	toIndexExclusive: number,
): string {
	const parts: string[] = [];
	const start = Math.max(0, fromIndexExclusive + 1);
	for (let i = start; i < toIndexExclusive; i++) {
		const msg = messages[i]!;
		if (msg.role === "custom") {
			if (msg.customType === "practice-thinking") {
				const rawText = (msg.details as { text?: unknown } | null)?.text;
				if (typeof rawText === "string" && rawText.trim().length > 0) {
					parts.push(rawText);
				} else if (msg.content.trim().length > 0) {
					parts.push(msg.content);
				}
			} else if (msg.customType === "plugin-problem-submission" && msg.content.trim().length > 0) {
				parts.push(msg.content);
			}
		} else if (msg.role === "user") {
			if (typeof msg.content === "string" && msg.content.trim().length > 0) {
				parts.push(msg.content);
			} else if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "text" && block.text.trim().length > 0) {
						parts.push(block.text);
					}
				}
			}
		}
	}
	return parts.join("\n");
}

function hasFormalLearnerSubmission(
	messages: readonly LhMessage[],
	fromIndexExclusive: number,
	toIndexExclusive: number,
): boolean {
	const start = Math.max(0, fromIndexExclusive + 1);
	for (let i = start; i < toIndexExclusive; i++) {
		const msg = messages[i]!;
		if (msg.role !== "custom") continue;
		if (msg.customType === "practice-thinking") {
			const rawText = (msg.details as { text?: unknown } | null)?.text;
			if (typeof rawText === "string" ? rawText.trim().length > 0 : msg.content.trim().length > 0) {
				return true;
			}
		} else if (msg.customType === "plugin-problem-submission" && msg.content.trim().length > 0) {
			return true;
		}
	}
	return false;
}

/** Find the practice pose problemInputForConclude selects, retaining whether
 *  it was the native `problem` tool (not a plugin problem). */
function findPrecedingPracticeProblemPose(
	messages: readonly LhMessage[],
	concludeCallId: string,
): { messageIndex: number; toolCallId: string; native: boolean } | undefined {
	let mi = messages.findIndex(
		(m) =>
			m.role === "assistant" &&
			(m as AssistantMessage).content.some(
				(b) => b.type === "toolCall" && b.id === concludeCallId,
			),
	);
	if (mi < 0) return undefined;
	const concludeMessageIndex = mi;
	const cleanIds = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult" && !m.isError) cleanIds.add(m.toolCallId);
	}
	for (; mi >= 0; mi--) {
		const m = messages[mi]!;
		if (m.role !== "assistant") continue;
		const assistant = m as LhMessage & AssistantMessage;
		const lastIndex =
			mi === concludeMessageIndex
				? assistant.content.findIndex(
						(b) => b.type === "toolCall" && b.id === concludeCallId,
					) - 1
				: assistant.content.length - 1;
		for (let bi = lastIndex; bi >= 0; bi--) {
			const block = assistant.content[bi]!;
			if (block.type !== "toolCall" || !cleanIds.has(block.id)) continue;
			const problem = practiceProblemForCall(messages, {
				messageId: assistant.id,
				contentIndex: bi,
				toolCallId: block.id,
				toolName: block.name,
			});
			if (!problem) continue;
			return {
				messageIndex: mi,
				toolCallId: block.id,
				native: block.name === "problem" && !problem.pluginProblem,
			};
		}
	}
	return undefined;
}

function findPrecedingProblemMessageIndex(
	messages: readonly LhMessage[],
	concludeMessageIndex: number,
	concludeCallId: string,
): number {
	const cleanIds = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult" && !m.isError) cleanIds.add(m.toolCallId);
	}
	for (let mi = concludeMessageIndex; mi >= 0; mi--) {
		const m = messages[mi]!;
		if (m.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") continue;
		const content = m.content;
		const limit =
			mi === concludeMessageIndex
				? content.findIndex((b) => b.type === "toolCall" && b.id === concludeCallId)
				: content.length;
		for (let bi = limit - 1; bi >= 0; bi--) {
			const block = content[bi]!;
			if (block.type === "toolCall" && block.name === "problem" && cleanIds.has(block.id)) {
				return mi;
			}
		}
	}
	return -1;
}

function parseAuditClaims(raw: unknown): ClaimAuditItem[] {
	if (!Array.isArray(raw)) return [];
	const out: ClaimAuditItem[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const obj = item as Record<string, unknown>;
		if (
			typeof obj.claim !== "string" ||
			(obj.status !== "met" && obj.status !== "partial" && obj.status !== "missing") ||
			typeof obj.exactQuote !== "string"
		) {
			continue;
		}
		const source =
			obj.evidenceSource === "text" ||
			obj.evidenceSource === "image" ||
			obj.evidenceSource === "dictation" ||
			obj.evidenceSource === "code"
				? obj.evidenceSource
				: undefined;
		out.push({
			claim: obj.claim,
			status: obj.status,
			exactQuote: obj.exactQuote,
			...(source ? { evidenceSource: source } : {}),
		});
	}
	return out;
}

function toTimestampIso(tsMs: unknown): string {
	if (typeof tsMs === "number" && Number.isFinite(tsMs) && tsMs > 0) {
		return new Date(tsMs).toISOString();
	}
	return new Date().toISOString();
}

function slugPattern(pattern: string): string {
	const slug = pattern
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return slug || "pattern";
}

function inferTierFromOutcome(
	mode: unknown,
	outcome: string,
	status: AttributionStatus,
): EpistemicTier {
	if (status !== "demonstrated") return 1;
	if (mode === "composition") return 3;
	if (mode === "discrimination" || outcome === "solved") return 2;
	return 1;
}

/** The learner-facing name folded to a comparison key: case, spacing and
 * punctuation are not identity, so "Chain rule" matches "chain-rule". */
function normalizeGraphName(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** The graph-context targets a session was started with (the learner's
 * map picks). Empty when the session carries no graph-context marker. */
function graphContextTargets(messages: readonly LhMessage[]): Array<{ id: string; name: string }> {
	const targets: Array<{ id: string; name: string }> = [];
	for (const msg of messages) {
		if (msg.role !== "custom" || msg.customType !== "graph-context") continue;
		const props = (msg.details as { propositions?: unknown } | null)?.propositions;
		if (!Array.isArray(props)) continue;
		for (const p of props) {
			if (!p || typeof p !== "object") continue;
			const { id, name } = p as { id?: unknown; name?: unknown };
			if (typeof id !== "string" || typeof name !== "string") continue;
			if (!targets.some((t) => t.id === id)) targets.push({ id, name });
		}
	}
	return targets;
}

/** The live graph's resolved identity, built ONCE per extraction. */
interface KnownGraph {
	nodes: ReadonlyArray<Pick<GraphNode, "id" | "name">>;
	ids: ReadonlySet<string>;
}

/**
 * Resolve a teaching question's explicit `graphNodeId` or legacy `nodeId` to
 * a REAL graph node.
 *
 * `nodeId` remains the local plan-tree identifier; future multi-target
 * teaching carries `graphNodeId` as the single exact assessed graph target.
 * An explicit graphNodeId is authoritative: if it is unknown/out-of-scope we
 * skip rather than falling back to a title guess or the legacy sole target.
 *
 * Legacy records (no graphNodeId) keep their honest mappings: a raw id that
 * is already a graph node wins; a single bound target absorbs a local plan
 * slug; multiple targets allow only an unambiguous title/id match. Ambiguous
 * title matches are never guessed. With `knownGraph` supplied (the live sync
 * path — including an EMPTY graph), plan-local slugs that map to no real node
 * are skipped. Without it (pure extraction unit tests that pass no third
 * argument), the id is returned as before.
 *
 * The empty graph is a REAL sync state (fresh profile, prompt-started
 * session before extraction), not the legacy sentinel: the caller's
 * `undefined` vs `KnownGraph` is what distinguishes them.
 */
function resolveTeachNodeId(
	rawNodeId: string,
	explicitGraphNodeId: string | undefined,
	tree: Pick<ChatRecord, "tree">["tree"],
	resolveId: (id: string) => string,
	contextTargets: ReadonlyArray<{ id: string; name: string }>,
	knownGraph: KnownGraph | undefined,
	scopeAllowed?: ReadonlySet<string> | null,
): string | null {
	const inScope = (id: string) => scopeAllowed === null || scopeAllowed === undefined || scopeAllowed.has(id);
	if (explicitGraphNodeId !== undefined) {
		const resolved = resolveId(explicitGraphNodeId);
		if (!knownGraph) return resolved;
		if (!knownGraph.ids.has(resolved)) return null;
		return inScope(resolved) ? resolved : null;
	}
	const resolved = resolveId(rawNodeId);
	if (!knownGraph) return resolved;
	if (knownGraph.ids.has(resolved)) return inScope(resolved) ? resolved : null;

	// Local plan slug: align it only to THIS session's bound target(s),
	// never by matching names across the whole graph.
	if (contextTargets.length === 1) {
		const only = resolveId(contextTargets[0]!.id);
		if (knownGraph.ids.has(only) && inScope(only)) return only;
	}
	if (contextTargets.length > 1) {
		const planTitle = tree?.nodes.find((n) => n.id === rawNodeId)?.title;
		const candidates = [planTitle, rawNodeId]
			.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			.map(normalizeGraphName);
		const matches: string[] = [];
		for (const target of contextTargets) {
			const targetName = normalizeGraphName(target.name);
			if (!candidates.includes(targetName)) continue;
			const candidate = resolveId(target.id);
			if (knownGraph.ids.has(candidate) && inScope(candidate) && !matches.includes(candidate)) {
				matches.push(candidate);
			}
		}
		// Only an unambiguous in-session match may be attributed.
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) return null;
	}
	// No honest mapping — skip the write; the extraction pipeline owns the
	// real node (this is exactly the session it folds into the graph).
	return null;
}

/** A teach_check event credits one call to one primary graph target. Used to
 *  avoid double credit even when a legacy/backfilled row used a different
 *  node id in the eventId tail for the same chat + tool call. */
function teachCallKey(eventId: string, nodeId: string): string | undefined {
	const suffix = `:${nodeId}`;
	if (!eventId.endsWith(suffix)) return undefined;
	const key = eventId.slice(0, -suffix.length);
	return key.length > 0 ? key : undefined;
}

/**
 * Purely extracts idempotent `EpistemicEvent[]` and `RecurringErrorEntry[]`
 * from persisted, cleanly paired `(assistant toolCall, non-error toolResult)`
 * messages inside a `ChatRecord`.
 */
export function extractEffectiveChatEpistemicRecords(
	record: Pick<ChatRecord, "id" | "messages" | "kind"> & Pick<Partial<ChatRecord>, "tree">,
	tombstones: ReadonlyArray<TombstoneEntry> = [],
	knownGraphNodes?: ReadonlyArray<Pick<GraphNode, "id" | "name">>,
	scope?: ResolvedSessionScope,
	chains?: ReadonlyArray<GraphChain>,
	practiceTimings?: ReadonlyArray<{ problemCallId: string; activeMs: number }>,
): ExtractedEpistemicArtifacts {
	const events: EpistemicEvent[] = [];
	const recurringErrors: RecurringErrorEntry[] = [];
	const seenEventIds = new Set<string>();
	const seenErrorIds = new Set<string>();
	const skippedOutOfScope: string[] = [];
	let downgradedClaims = 0;

	if (scope && (scope.status === "restricted" || !scope.graphWritable)) {
		return { events, recurringErrors, downgradedClaims, skippedOutOfScope };
	}
	const resolveId = createTombstoneChainResolver(tombstones);
	const knownGraph: KnownGraph | undefined = knownGraphNodes
		? { nodes: knownGraphNodes, ids: new Set(knownGraphNodes.map((node) => resolveId(node.id))) }
		: undefined;
	const messages = record.messages;
	const scopeBound = Boolean(scope && (scope.status !== "free" || scope.allowedNodeIds !== null));
	const scopeAllowed: ReadonlySet<string> | null | undefined = scope
		? scope.allowedNodeIds === null
			? null
			: new Set(scope.targetNodes.map((node) => resolveId(node.id)))
		: undefined;
	const allowedTarget = (nodeId: string): boolean =>
		!scopeBound || scopeAllowed === null || scopeAllowed === undefined || scopeAllowed!.has(resolveId(nodeId));
	const contextTargets = scope && scopeBound
		? scope.targetNodes.map((node) => ({ id: node.id, name: node.name }))
		: knownGraph
			? graphContextTargets(messages)
			: [];
	const validChainIds = new Set<string>();
	if (scopeBound && chains) {
		for (const chain of chains) {
			const endpoints = [...chain.premises, chain.conclusion].map(resolveId);
			if (endpoints.every((id) => scopeAllowed === null || scopeAllowed === undefined || scopeAllowed!.has(id))) {
				validChainIds.add(chain.id);
			}
		}
	}
	const chainAllowed = (id: string | undefined): string | undefined => {
		if (!id) return undefined;
		if (!scopeBound) return id;
		if (!validChainIds.has(id)) return undefined;
		return id;
	};
	const courseTag = scope?.courseId ? { courseId: scope.courseId } : {};
	const timingByProblemCallId = new Map<string, number>();
	for (const timing of practiceTimings ?? []) {
		if (
			typeof timing.problemCallId === "string" &&
			timing.problemCallId.length > 0 &&
			typeof timing.activeMs === "number" &&
			Number.isFinite(timing.activeMs) &&
			timing.activeMs > 0
		) {
			timingByProblemCallId.set(timing.problemCallId, Math.round(timing.activeMs));
		}
	}
	const knownNodeNameById = new Map<string, string>();
	for (const node of knownGraphNodes ?? []) {
		knownNodeNameById.set(resolveId(node.id), node.name);
	}
	const HIGH_SIGNAL_ERROR_KINDS = new Set<ErrorKind>([
		"structural",
		"regime_bypassed",
		"discrimination_error",
	]);
	const maybePushNonCodingError = (params: {
		idPrefix: string;
		nodeId: string;
		status: AttributionStatus;
		errorKind?: ErrorKind;
		misconceptionTag?: string;
		timestamp: string;
	}) => {
		if (params.status === "demonstrated") return;
		const tag = params.misconceptionTag?.trim();
		const ek = params.errorKind;
		if (!tag && (!ek || !HIGH_SIGNAL_ERROR_KINDS.has(ek))) return;
		const resolvedEk: ErrorKind = ek ?? "structural";
		const label = tag || `${resolvedEk}:${knownNodeNameById.get(params.nodeId) ?? params.nodeId}`;
		const errId = `${params.idPrefix}:${slugPattern(label)}`;
		if (seenErrorIds.has(errId)) return;
		seenErrorIds.add(errId);
		recurringErrors.push({
			id: errId,
			...courseTag,
			nodeId: params.nodeId,
			errorKind: resolvedEk,
			pattern: label,
			count: 1,
			firstSeenAt: params.timestamp,
			lastSeenAt: params.timestamp,
		});
	};

	for (let mi = 0; mi < messages.length; mi++) {
		const msg = messages[mi]!;
		if (msg.role !== "assistant") continue;
		const assistant = msg as LhMessage & AssistantMessage;
		// Ignore failed/aborted responses (including retryDrops failed tail).
		if (assistant.stopReason === "error" || assistant.stopReason === "aborted") continue;

		// Build map of clean non-error toolResults strictly following this assistant turn.
		const resultsByCallId = new Map<string, LhMessage & ToolResultMessage>();
		for (let ri = mi + 1; ri < messages.length; ri++) {
			const candidate = messages[ri]!;
			if (candidate.role !== "toolResult") continue;
			const tr = candidate as LhMessage & ToolResultMessage;
			if (!tr.isError && !resultsByCallId.has(tr.toolCallId)) {
				resultsByCallId.set(tr.toolCallId, tr);
			}
		}

		for (const block of assistant.content) {
			if (block.type !== "toolCall") continue;
			// Exclude synthetic dismissal conclude markers (`call_conc_*`).
			if (block.id.startsWith("call_conc_")) continue;

			const toolResult = resultsByCallId.get(block.id);
			if (!toolResult || isInterruptedToolResult(toolResult)) continue;

			const details = (toolResult.details ?? null) as Record<string, unknown> | null;
			if (details?.questionRecovery === true || details?.dismissed === true) continue;

			const eventTimestamp = toTimestampIso(toolResult.timestamp || assistant.timestamp);
			const args = (block.arguments ?? {}) as Record<string, unknown>;

			if (block.name === "conclude") {
				const outcome = typeof args.outcome === "string" ? args.outcome : "";
				if (outcome === "dismissed") continue;

				const problemPose = findPrecedingPracticeProblemPose(messages, block.id);
				const problemInput = problemInputForConclude(messages, block.id) as
					| (Record<string, unknown> & {
							target?: unknown;
							mode?: unknown;
							targetChainId?: unknown;
					  })
					| undefined;
				const problemMsgIdx = findPrecedingProblemMessageIndex(messages, mi, block.id);
				const learnerSubmission = extractThinkingTextForSpan(messages, problemMsgIdx, mi);

				const auditClaims = parseAuditClaims(args.auditPerEssentialClaim);
				const quoteVerification =
					auditClaims.length > 0 ? verifyExactQuotes(learnerSubmission, auditClaims) : null;
				if (quoteVerification) {
					downgradedClaims += quoteVerification.downgradedCount;
				}
				const exactQuoteDowngraded = quoteVerification?.anyDowngraded ?? false;

				const hintRung = mapRungToHint(args.rung);
				const baseErrorKind = mapMissClassToErrorKind(args.missClass);
				const lockedChainId =
					typeof problemInput?.targetChainId === "string" && problemInput.targetChainId.length > 0
						? problemInput.targetChainId
						: undefined;

				const problemTargetIds = new Set<string>();
				if (Array.isArray(problemInput?.target)) {
					for (const rawTarget of problemInput.target) {
						if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) continue;
						problemTargetIds.add(resolveId(rawTarget.trim()));
					}
				}
				// Practice evidence is explicit per tested target only: an
				// explicit attribution outside this problem's targets is not
				// credited, and a missing list only falls back for an
				// unambiguous single-target native problem with a formal
				// learner submission. Multi-target native probes never receive
				// blanket fallback credit, and explicit empty attributions
				// claim nothing.
				const rawAttributions = Array.isArray(args.nodeAttributions) ? args.nodeAttributions : [];
				if (rawAttributions.length > 0) {
					for (const rawAttr of rawAttributions) {
						if (!rawAttr || typeof rawAttr !== "object") continue;
						const attr = rawAttr as Record<string, unknown>;
						if (typeof attr.nodeId !== "string" || attr.nodeId.trim().length === 0) continue;
						if (
							attr.status !== "demonstrated" &&
							attr.status !== "bypassed" &&
							attr.status !== "slipped" &&
							attr.status !== "failed"
						) {
							// Missing/malformed classification is skipped, never
							// coerced into a false failure.
							continue;
						}
						let status: AttributionStatus = attr.status;
						let errorKind: ErrorKind | undefined =
							typeof attr.errorKind === "string"
								? (attr.errorKind as ErrorKind)
								: status === "demonstrated"
									? undefined
									: baseErrorKind;

						if (status === "demonstrated" && errorKind && errorKind !== "regime_bypassed") {
							errorKind = undefined;
						}
						if (exactQuoteDowngraded && status === "demonstrated") {
							status = "bypassed";
							errorKind = errorKind ?? "structural";
						}

						const resolvedNodeId = resolveId(attr.nodeId.trim());
						if (
							!allowedTarget(resolvedNodeId) ||
							(problemTargetIds.size > 0 && !problemTargetIds.has(resolvedNodeId))
						) {
							skippedOutOfScope.push(resolvedNodeId);
							continue;
						}
						const eventId = `${record.id}:${block.id}:${resolvedNodeId}`;
						if (seenEventIds.has(eventId)) continue;
						seenEventIds.add(eventId);

						const tierEvaluated: EpistemicTier =
							attr.tierEvaluated === 0 ||
							attr.tierEvaluated === 1 ||
							attr.tierEvaluated === 2 ||
							attr.tierEvaluated === 3
								? attr.tierEvaluated
								: inferTierFromOutcome(problemInput?.mode, outcome, status);

						const repUsedRaw = attr.repUsed as { input?: unknown; output?: unknown } | undefined;
						const repUsed =
							repUsedRaw && typeof repUsedRaw.input === "string" && typeof repUsedRaw.output === "string"
								? { input: repUsedRaw.input, output: repUsedRaw.output }
								: undefined;

						const targetChainId = chainAllowed(
							typeof attr.targetChainId === "string" && attr.targetChainId.length > 0
								? attr.targetChainId
								: lockedChainId,
						);

						const latencyMs = problemPose?.toolCallId
							? timingByProblemCallId.get(problemPose.toolCallId)
							: undefined;

						events.push({
							eventId,
							timestamp: eventTimestamp,
							...courseTag,
							sourceKind: "practice",
							nodeId: resolvedNodeId,
							status,
							...(errorKind ? { errorKind } : {}),
							...(targetChainId ? { targetChainId } : {}),
							tierEvaluated,
							...(repUsed ? { repUsed } : {}),
							...(latencyMs !== undefined ? { latencyMs } : {}),
							directAttempt: hintRung === 0 && outcome !== "surrendered",
							hintRung,
							...(typeof attr.regimeTag === "string" ? { regimeTag: attr.regimeTag } : {}),
							...(typeof attr.misconceptionTag === "string"
								? { misconceptionTag: attr.misconceptionTag }
								: {}),
						});
						maybePushNonCodingError({
							idPrefix: `${record.id}:${block.id}:${resolvedNodeId}`,
							nodeId: resolvedNodeId,
							status,
							errorKind,
							misconceptionTag:
								typeof attr.misconceptionTag === "string" ? attr.misconceptionTag : undefined,
							timestamp: eventTimestamp,
						});
					}
				} else if (
					args.nodeAttributions === undefined &&
					problemTargetIds.size === 1 &&
					problemPose?.native === true &&
					hasFormalLearnerSubmission(messages, problemPose.messageIndex, mi)
				) {
					const fallbackNodeId = [...problemTargetIds][0]!;
					if (allowedTarget(fallbackNodeId)) {
						let fallbackStatus: AttributionStatus =
							outcome === "solved" || outcome === "solvedWithHints"
								? "demonstrated"
								: baseErrorKind === "execution_slip"
									? "slipped"
									: "failed";
						let fallbackErrorKind =
							fallbackStatus === "demonstrated" && baseErrorKind !== "regime_bypassed"
								? undefined
								: baseErrorKind;
						if (exactQuoteDowngraded && fallbackStatus === "demonstrated") {
							fallbackStatus = "bypassed";
							fallbackErrorKind = fallbackErrorKind ?? "structural";
						}

						const tierEvaluated = inferTierFromOutcome(
							problemInput?.mode,
							outcome,
							fallbackStatus,
						);
						const scopedLockedChainId = chainAllowed(lockedChainId);
						const eventId = `${record.id}:${block.id}:${fallbackNodeId}`;
						const fallbackLatencyMs = timingByProblemCallId.get(problemPose.toolCallId);
						if (!seenEventIds.has(eventId)) {
							seenEventIds.add(eventId);
							events.push({
								eventId,
								timestamp: eventTimestamp,
								...courseTag,
								sourceKind: "practice",
								nodeId: fallbackNodeId,
								status: fallbackStatus,
								...(fallbackErrorKind ? { errorKind: fallbackErrorKind } : {}),
								...(scopedLockedChainId ? { targetChainId: scopedLockedChainId } : {}),
								tierEvaluated,
								...(fallbackLatencyMs !== undefined ? { latencyMs: fallbackLatencyMs } : {}),
								directAttempt: hintRung === 0 && outcome !== "surrendered",
								hintRung,
							});
							maybePushNonCodingError({
								idPrefix: `${record.id}:${block.id}:${fallbackNodeId}`,
								nodeId: fallbackNodeId,
								status: fallbackStatus,
								errorKind: fallbackErrorKind,
								timestamp: eventTimestamp,
							});
						}
					}
				}

				if (Array.isArray(args.codeErrorPatterns)) {
					for (const rawPattern of args.codeErrorPatterns) {
						if (!rawPattern || typeof rawPattern !== "object") continue;
						const p = rawPattern as Record<string, unknown>;
						if (typeof p.pattern !== "string" || p.pattern.trim().length === 0) continue;
						const pattern = p.pattern.trim();
						const errorKind: ErrorKind =
							typeof p.errorKind === "string"
								? (p.errorKind as ErrorKind)
								: (baseErrorKind ?? "structural");
						const nodeId =
							typeof p.nodeId === "string" && p.nodeId.trim().length > 0
								? resolveTombstoneChain(p.nodeId.trim(), tombstones)
								: undefined;
						if (scopeBound && !nodeId && (scopeAllowed?.size ?? 0) === 0) continue;
						if (nodeId && !allowedTarget(nodeId)) {
							skippedOutOfScope.push(nodeId);
							continue;
						}
						const errId = `${record.id}:${block.id}:${slugPattern(pattern)}`;
						if (seenErrorIds.has(errId)) continue;
						seenErrorIds.add(errId);
						recurringErrors.push({
							id: errId,
							...courseTag,
							...(nodeId ? { nodeId } : {}),
							errorKind,
							pattern,
							count: 1,
							firstSeenAt: eventTimestamp,
							lastSeenAt: eventTimestamp,
						});
					}
				}
				continue;
			}

			if (block.name === "quiz" || block.name === "explain") {
				const rawNodeId = args.nodeId;
				if (typeof rawNodeId !== "string" || rawNodeId.trim().length === 0) continue;
				if (!details) continue;

				let explicitGraphNodeId: string | undefined;
				if (args.graphNodeId !== undefined) {
					if (typeof args.graphNodeId !== "string" || args.graphNodeId.trim().length === 0) continue;
					explicitGraphNodeId = args.graphNodeId.trim();
				}

				const dontKnow = details.dontKnow === true;
				const correct = details.correct;
				if (!dontKnow && typeof correct !== "boolean") continue;

				const status: AttributionStatus = dontKnow || !correct ? "failed" : "demonstrated";
				const resolvedNodeId = resolveTeachNodeId(
					rawNodeId.trim(),
					explicitGraphNodeId,
					record.tree,
					resolveId,
					contextTargets,
					knownGraph,
					scopeBound ? (scopeAllowed ?? null) : undefined,
				);
				// A plan_init-local slug that maps to no real graph node (or
				// resolves outside this session's scope) is never written.
				if (resolvedNodeId === null) continue;
				if (!allowedTarget(resolvedNodeId)) {
					skippedOutOfScope.push(resolvedNodeId);
					continue;
				}
				const eventId = `${record.id}:${block.id}:${resolvedNodeId}`;
				if (seenEventIds.has(eventId)) continue;
				seenEventIds.add(eventId);

				const qType = typeof args.type === "string" ? args.type : "";
				const tierEvaluated: EpistemicTier =
					qType === "predict" || qType === "apply" ? 2 : 1;
				const confidence = dontKnow ? undefined : quizConfidence(details.confidence);

				const teachErrorKind: ErrorKind | undefined =
					status === "failed" ? (dontKnow ? "cue_miss" : "structural") : undefined;
				events.push({
					eventId,
					timestamp: eventTimestamp,
					...courseTag,
					sourceKind: "teach_check",
					nodeId: resolvedNodeId,
					status,
					...(teachErrorKind ? { errorKind: teachErrorKind } : {}),
					tierEvaluated,
					directAttempt: !dontKnow,
					hintRung: 0,
					...(confidence !== undefined ? { confidence } : {}),
				});
				maybePushNonCodingError({
					idPrefix: `${record.id}:${block.id}:${resolvedNodeId}`,
					nodeId: resolvedNodeId,
					status,
					errorKind: teachErrorKind,
					timestamp: eventTimestamp,
				});
			}
		}
	}

	return { events, recurringErrors, downgradedClaims, skippedOutOfScope };
}

function collectChainAncestorsForEvent(
	event: EpistemicEvent,
	chains: ReadonlyArray<GraphChain>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): FireAncestorTarget[] {
	if (event.status !== "demonstrated" || event.errorKind === "regime_bypassed") {
		return [];
	}

	const incomingByConclusion = new Map<string, string[]>();
	for (const chain of chains) {
		const conclusionId = resolveTombstoneChain(chain.conclusion, tombstones);
		const existing = incomingByConclusion.get(conclusionId) ?? [];
		for (const p of chain.premises) {
			const premiseId = resolveTombstoneChain(p, tombstones);
			if (premiseId !== conclusionId && !existing.includes(premiseId)) {
				existing.push(premiseId);
			}
		}
		incomingByConclusion.set(conclusionId, existing);
	}

	const seedPremises = new Set<string>();
	if (event.targetChainId) {
		const locked = chains.find((c) => c.id === event.targetChainId);
		if (locked) {
			for (const p of locked.premises) {
				const resolved = resolveTombstoneChain(p, tombstones);
				if (resolved !== event.nodeId) seedPremises.add(resolved);
			}
		}
	}
	if (seedPremises.size === 0) {
		for (const p of incomingByConclusion.get(event.nodeId) ?? []) {
			seedPremises.add(p);
		}
	}
	if (seedPremises.size === 0) return [];

	const visited = new Set<string>([event.nodeId]);
	const queue: Array<{ nodeId: string; proofDistance: number }> = [];
	for (const p of seedPremises) {
		visited.add(p);
		queue.push({ nodeId: p, proofDistance: 1 });
	}

	const modeAlpha = event.tierEvaluated >= 3 ? 0.65 : event.tierEvaluated >= 2 ? 0.55 : 0.45;
	const fluencyFactor = event.hintRung === 0 ? 1.0 : Math.max(0.5, 1 - 0.1 * event.hintRung);
	const targets: FireAncestorTarget[] = [];
	let head = 0;

	while (head < queue.length) {
		const cur = queue[head++]!;
		targets.push({
			nodeId: cur.nodeId,
			proofDistance: cur.proofDistance,
			weight: computeFireCreditWeight(cur.proofDistance, modeAlpha, fluencyFactor, 0),
		});
		for (const upstream of incomingByConclusion.get(cur.nodeId) ?? []) {
			if (visited.has(upstream)) continue;
			visited.add(upstream);
			queue.push({ nodeId: upstream, proofDistance: cur.proofDistance + 1 });
		}
	}

	return targets;
}

/**
 * Idempotently syncs effective epistemic events and recurring errors for one
 * `chatId`, updating only affected nodes in `derivedIndex` / `stateCache` via
 * $O(1)$ `applyIncrementalEvent()` (never replaying the full ledger per turn).
 */
export async function syncChatEpistemicEvents(
	deps: EpistemicSyncDeps,
	chatId: string,
): Promise<EpistemicSyncResult> {
	if (!deps.epistemicStore) {
		return { appendedEvents: 0, appendedErrors: 0, downgradedClaims: 0, updatedNodeIds: [] };
	}

	const record = deps.chatStore.getChat(chatId);
	if (!record) {
		return { appendedEvents: 0, appendedErrors: 0, downgradedClaims: 0, updatedNodeIds: [] };
	}

	const tombstones = readTombstonesSafe(deps.graphStore);
	const crossEdges = readCrossEdgesSafe(deps.graphStore);
	const allChains = readChainsSafe(deps.graphStore);
	const scope = resolveChatScope(record);
	if (scope.status === "restricted" || !scope.graphWritable) {
		return { appendedEvents: 0, appendedErrors: 0, downgradedClaims: 0, updatedNodeIds: [] };
	}
	const allowedId = (id: string) =>
		scope.allowedNodeIds === null || scope.allowedNodeIds.has(resolveTombstoneChain(id, tombstones));
	const chains = allChains.filter(
		(chain) =>
			allowedId(chain.conclusion) && chain.premises.every((premise) => allowedId(premise)),
	);
	const scopedCrossEdges = crossEdges.filter(
		(edge) => allowedId(edge.fromNodeId) && allowedId(edge.toNodeId),
	);

	let practiceTimings: ReadonlyArray<{ problemCallId: string; activeMs: number }> = [];
	try {
		practiceTimings = readPracticeTiming(chatId);
	} catch {
		practiceTimings = [];
	}

	const extracted = extractEffectiveChatEpistemicRecords(
		record,
		tombstones,
		readNodesSafe(deps.graphStore),
		scope,
		allChains,
		practiceTimings,
	);
	if (extracted.events.length === 0 && extracted.recurringErrors.length === 0) {
		return {
			appendedEvents: 0,
			appendedErrors: 0,
			downgradedClaims: extracted.downgradedClaims,
			updatedNodeIds: [],
		};
	}

	const epistemicStore = deps.epistemicStore;
	const { newlyAppendedEvents, appendedErrors } = await withLedgerWriteLock(() => {
		const freshEvents: EpistemicEvent[] = [];
		const existingTeachCallKeys = new Set<string>();
		if (extracted.events.some((ev) => ev.sourceKind === "teach_check")) {
			for (const existing of epistemicStore.readEvents()) {
				if (existing.sourceKind !== "teach_check") continue;
				const key = teachCallKey(existing.eventId, existing.nodeId);
				if (key) existingTeachCallKeys.add(key);
			}
		}
		for (const ev of extracted.events) {
			if (ev.sourceKind === "teach_check") {
				const key = teachCallKey(ev.eventId, ev.nodeId);
				if (key) {
					if (existingTeachCallKeys.has(key)) continue;
					existingTeachCallKeys.add(key);
				}
			}
			if (epistemicStore.appendEvents([ev]) === 1) {
				freshEvents.push(ev);
			}
		}

		let errorCount = 0;
		if (extracted.recurringErrors.length > 0) {
			const existingIds = new Set(epistemicStore.readRecurringErrors().map((e) => e.id));
			for (const entry of extracted.recurringErrors) {
				if (existingIds.has(entry.id)) continue;
				existingIds.add(entry.id);
				epistemicStore.appendRecurringError(entry);
				errorCount += 1;
			}
		}

		return { newlyAppendedEvents: freshEvents, appendedErrors: errorCount };
	});

	const updatedNodeIds = new Set<string>();
	if (newlyAppendedEvents.length > 0) {
		const ancestorsByEvent = new Map<string, FireAncestorTarget[]>();
		const affectedIds = new Set<string>();

		for (const ev of newlyAppendedEvents) {
			if (!allowedId(ev.nodeId)) continue;
			affectedIds.add(ev.nodeId);
			const ancestors = collectChainAncestorsForEvent(ev, chains, tombstones).filter((anc) =>
				allowedId(anc.nodeId),
			);
			ancestorsByEvent.set(ev.eventId, ancestors);
			for (const anc of ancestors) affectedIds.add(anc.nodeId);
		}

		const workingStates = new Map<string, DerivedNodeState>();
		if (deps.stateCache) {
			for (const id of affectedIds) {
				const st = deps.stateCache.get(id);
				if (st) workingStates.set(id, st);
			}
		}
		if (deps.derivedIndex) {
			const cached = await deps.derivedIndex.getCachedNodeStates([...affectedIds]);
			for (const [id, st] of Object.entries(cached)) {
				if (!workingStates.has(id)) workingStates.set(id, st);
			}
		}
		let postWriteSnapshot: ReturnType<typeof readEpistemicEventsSnapshot> | undefined;
		const getPostWriteSnapshot = () =>
			(postWriteSnapshot ??= readEpistemicEventsSnapshot(epistemicStore));

		const missingAffectedIds = [...affectedIds].filter((id) => !workingStates.has(id));
		if (missingAffectedIds.length > 0) {
			// The derived index cache can be empty/stale after a projection-version
			// invalidation. Rebuild the missing nodes from raw history excluding the
			// newly appended events that will be applied incrementally below.
			const snapshot = getPostWriteSnapshot();
			const appendedIds = new Set(newlyAppendedEvents.map((ev) => ev.eventId));
			const priorEvents = snapshot.events.filter((ev) => !appendedIds.has(ev.eventId));
			const priorRevision = `${snapshot.revision}:exclude:${[...appendedIds].sort().join(",")}`;
			const replayed = replayEpistemicStateCached(
				priorEvents,
				tombstones,
				scopedCrossEdges,
				Date.now(),
				{},
				{
					events: priorRevision,
					eventsTimestampsValid:
						snapshot.timestampsValid &&
						newlyAppendedEvents.every((ev) => Number.isFinite(Date.parse(ev.timestamp))),
				},
			);
			for (const id of missingAffectedIds) {
				const resolved = resolveTombstoneChain(id, tombstones);
				const st = replayed.get(resolved) ?? replayed.get(id);
				if (st) workingStates.set(resolved, st);
			}
		}

		for (const ev of newlyAppendedEvents) {
			if (!allowedId(ev.nodeId)) continue;
			const ancestors = ancestorsByEvent.get(ev.eventId) ?? [];
			applyIncrementalEvent(workingStates, ev, {
				tombstones,
				crossEdges: scopedCrossEdges,
				chainAncestors: ancestors,
			});
			updatedNodeIds.add(ev.nodeId);
			for (const anc of ancestors) updatedNodeIds.add(anc.nodeId);
		}

		if (deps.stateCache) {
			for (const id of updatedNodeIds) {
				const st = workingStates.get(id);
				if (st) deps.stateCache.set(id, st);
			}
		}
		if (deps.derivedIndex && updatedNodeIds.size > 0) {
			const deltas = [...updatedNodeIds]
				.map((id) => workingStates.get(id))
				.filter((st): st is DerivedNodeState => st !== undefined);
			if (deltas.length > 0) {
				await deps.derivedIndex.upsertNodeStateDelta(deltas);
			}
			if (scope.courseId) {
				// Course-scoped cache: replay only events explicitly attributed to
				// this course so shared nodes never inherit another course's state.
				const snapshot = getPostWriteSnapshot();
				const courseStates = replayEpistemicStateCached(
					snapshot.events,
					tombstones,
					scopedCrossEdges,
					Date.now(),
					{ courseId: scope.courseId },
					{ events: snapshot.revision },
				);
				const courseDeltas = [...updatedNodeIds]
					.map((id) => courseStates.get(resolveTombstoneChain(id, tombstones)))
					.filter((st): st is DerivedNodeState => st !== undefined);
				if (courseDeltas.length > 0) {
					await deps.derivedIndex.upsertNodeStateDelta(courseDeltas, scope.courseId);
				}
			}
		}
	}

	if (
		newlyAppendedEvents.length > 0 &&
		scope.courseId &&
		deps.curriculumStore &&
		deps.autoCompleteChapters !== false
	) {
		try {
			await reconcileAutoChapterCompletion(
				{ courseId: scope.courseId },
				{
					curriculumStore: deps.curriculumStore,
					graphStore: deps.graphStore,
					epistemicStore,
				},
			);
		} catch (err) {
			console.error(`[chat ${chatId}] chapter auto-completion failed:`, err);
		}
	}

	if (newlyAppendedEvents.length > 0 || appendedErrors > 0) {
		emit("epistemic-changed", { chatId, nodeIds: [...updatedNodeIds] });
		emit("queue-changed", {});
	}

	return {
		appendedEvents: newlyAppendedEvents.length,
		appendedErrors,
		downgradedClaims: extracted.downgradedClaims,
		updatedNodeIds: [...updatedNodeIds],
	};
}

/**
 * Startup / session-mount self-healing sweep: reconciles any chats updated after
 * `sinceIso` (or specified `chatIds`) whose `persistTurn()` succeeded before
 * epistemic settlement completed.
 */
export async function reconcilePendingEpistemicSync(
	deps: EpistemicSyncDeps,
	options: { sinceIso?: string; chatIds?: ReadonlyArray<string> } = {},
): Promise<{ chatsScanned: number; appendedEvents: number; appendedErrors: number }> {
	if (!deps.epistemicStore) {
		return { chatsScanned: 0, appendedEvents: 0, appendedErrors: 0 };
	}

	const targetIds = options.chatIds
		? [...options.chatIds]
		: deps.chatStore
				.listChats()
				.filter((summary) => !options.sinceIso || summary.updatedAt > options.sinceIso)
				.map((summary) => summary.id);

	let appendedEvents = 0;
	let appendedErrors = 0;

	for (const id of targetIds) {
		const res = await syncChatEpistemicEvents(deps, id);
		appendedEvents += res.appendedEvents;
		appendedErrors += res.appendedErrors;
	}

	return {
		chatsScanned: targetIds.length,
		appendedEvents,
		appendedErrors,
	};
}
