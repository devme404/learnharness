import type { Usage } from "@earendil-works/pi-ai";
import {
	createCodeDefenseAgent,
	createFreeExploreAgent,
	createPracticeAgent,
	createProberAgent,
	createTeacherAgent,
	type AgentBuildOptions,
	type AgentKind,
	type TeachingAgent,
} from "../agent/teacher-agent.ts";
import type { SidecarToolContext } from "../agent/tools.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { connectionBackgroundAllowed as subscriptionBackgroundAllowed, connectionScopeCurrent, isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { nativeSubscriptionError } from "../agent/subscription-stream.ts";
import { chatGPTStreamError } from "../agent/chatgpt-stream.ts";
import { SubscriptionRequestCycle, type SubscriptionDispatchLifecycle } from "../agent/subscription-request-cycle.ts";
import { reconstructRequestCause } from "../core/native-messages.ts";
import { createJobRunner } from "../agent/subagents/runner.ts";
import { createExtractionPipeline } from "../agent/subagents/extraction.ts";
import type { ModelRole } from "../../config.ts";
import {
	deliverJobResult,
	noteSteersDurable,
	reconcileUserSteers,
	registerLiveAgent,
	restoreUncommittedAutomatic,
	setJobRespawn,
	setTurnRunner,
	settleSteers,
	steerLiveChat,
	unregisterLiveAgent,
} from "./jobs.ts";
import { runPiTurn } from "./pi/ui-stream.ts";
import { NativeConfirmedInputs } from "./pi/native-confirmed-inputs.ts";
import { setFileAccessPolicy } from "../agent/tools/file-access.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { collectToolCallIds } from "./pi/call-ids.ts";
import { providerEventNote } from "../agent/provider-events.ts";
import { activeLockRegistry, effectiveSettings, stores } from "./stores.ts";
import {
	buildDynamicScopeNote,
	checkChatMaterial,
	resolveActiveChatScope,
	resolveChatScope,
	scopedGraphChainsForSession,
	scopedGraphNodesForSession,
} from "./session-scope.ts";
import {
	filterNodesForToolScope,
	toolScopeFromResolved,
	type ResolvedSessionScope,
	type ToolScope,
} from "../core/session-scope.ts";
import { syncChatEpistemicEvents } from "./epistemic-sync.ts";
import { getPluginAgentContributions, getPluginHost } from "./plugins.ts";
import { preparePluginQuestionSubmission, reconcilePluginQuestionCompatibility, type QuestionTypeResolver } from "./plugin-questions.ts";
import { searchAvailable, searchProvider } from "./search.ts";
import { prepareSubmissionImages, prepareSubmissionImageChannels, prepareProblemSubmissionImageChannels, submissionImagePolicyKey } from "./submission-images.ts";
import { preparePluginProblemSubmission, requirePluginProblemTarget, type ProblemTypeResolver } from "./plugin-problems.ts";
import { providerKeyPresent } from "./keys.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { closeLiveAcpSession, verifyAcpResumePrefix } from "../agent/antigravity/acp-agent.ts";
import { markUnsynchronizedNativePose, nativePoseError, NativePoseSettlementError, settleNativeResume } from "./antigravity-pose.ts";
import {
	extractionEnabled,
	graphToolsEnabled,
	resolveConversationSpec,
	resolveRoleSpec,
	resolveTeachingPace,
} from "../core/settings-resolution.ts";
import { modelsNotConfigured, providerKeyMissing as providerKeyMissingEnvelope, ROLE_SLOT, type ModelSlotName, type ProviderKeyMissing, type TeachingPace } from "../core/settings.ts";
import { beginTurn, endTurn, isTurnRunning } from "./turn-liveness.ts";
import { claimPreparingTurn, type TurnPreparation } from "./turn-preparation.ts";
import { applyParkedDismissal } from "./dismissal-park.ts";
import { sideConversationEntries } from "../core/side-chat.ts";
import { sideChats, type SideChatService } from "./side-chat.ts";
import { savedSessionMemory } from "./session-query/evidence.ts";
import { buildRecentEvidenceNote, recentEvidenceOptimizationEnabled, type CollectRecentEvidenceOptions } from "./recent-evidence.ts";
import { buildTurnScopeContext, evidenceVisibleMessagesForCurrentModel, scopeAllowsGraphRead } from "./turn-context.ts";
import { ANTIGRAVITY_SIDE_CONTEXT_BUDGET_ERROR, SIDE_CONTEXT_BUDGET_ERROR, nativeSideBudget, sideBudgetRetryDrops, sideContextWindow } from "./side-context-budget.ts";
import { registerTurn, rememberTurnFailure, unregisterTurn } from "./turn-runs.ts";
import { persistTurn, triggerExtraction, TurnPersistenceError } from "./turn-service.ts";
import { hasProbeDone, hasUnresolvedQuestion, isNeutralTailMarker, pendingPluginQuestionOf, pluginQuestionCallsOf, pluginQuestionResultMatches, questionCallsOf, activeProblemOf } from "../core/native-messages.ts";
import { readPluginQuestionMessageAnnotation, samePluginQuestionOccurrence, type PluginQuestionOccurrence } from "../core/plugin-questions.ts";
import { composeInstructions } from "../agent/teacher-agent.ts";
import { practiceBudgetPromptNote, practiceMemberBudgetMinutes } from "../core/learning-activity.ts";
import { ensureCompacted, kickCompaction, effectiveThresholdTokens, projectedContextTokens, compactionInFlight, getCapacityReport } from "./compaction.ts";
import { COMPACTION_RESERVE_TOKENS } from "../core/compaction.ts";
import { measureRequestFootprint, type RequestFootprintContext } from "../core/request-footprint.ts";
import {
	capacityOverloadMessage,
	capacityReportFromPlan,
	contextCapacityEnabled,
	estimateCapacityTokens,
	planContextCapacity,
	resolveCapacityLimits,
	type CapacityReport,
} from "../core/context-capacity.ts";
import { catalogContextLimits, refreshConnectionCatalog } from "./model-catalog.ts";
import { emit } from "../core/events.ts";
import { settledTurnResponse } from "./turn-runs.ts";
import { asAgentMessages, type LhMessage } from "../core/native-messages.ts";
import { QUERY_SESSIONS_TOOL, QUESTION_TOOLS } from "../core/pending.ts";
import {
	ChatInputError,
	assertPluginQuestionInputAllowed,
	assertNativeSubmissionTarget,
	inputAppends,
	parseChatInput,
	questionRecoveryAppends,
	retryDrops,
	type TurnInput,
} from "../core/input-events.ts";
import { steerDelivered } from "../core/contracts.ts";
import type {
	CallUsage,
	ChatRecord,
	CrossScopeEdge,
	DerivedNodeState,
	ErrorKind,
	GraphNode,
	ScopedGraphNode,
	TombstoneEntry,
} from "../core/contracts.ts";
import { rankProbeCandidates, type DagCatEdge } from "../core/prober/dag-cat.ts";
import { allocateQuestionType, QUESTION_TYPE_CATALOG } from "../core/assessment/allocator.ts";
import { createInitialDerivedNodeState, replayEpistemicState } from "../core/epistemic/replay.ts";
import { upgradeLegacyGraphNode } from "../core/hypergraph/projection.ts";
import { collectRetiredNodeIds, resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";

/**
 * One chat turn over the server-owned native record. Framework-free (plain
 * Request/Response) so tests can drive it directly with a scripted faux
 * engine — the Next route handler in app/api/chat is a one-line wrapper.
 *
 * THE INPUT-EVENTS CONTRACT (Wave B, owner ruling 2026-09-26): POST /api/chat
 * carries {chatId, input} — one explicit event (text / answer / verdict /
 * continue), never a client transcript. The server owns the record; this
 * module is the TURN COMPOSITION ROOT: it turns the event into native
 * record appends (core/input-events.ts), builds the agent from the record
 * (the record IS the agent state — state.messages = record.messages,
 * continue()), and runs the turn as a background object (pi/ui-stream.ts).
 * Wake-pipeline steers ride the same composition (TurnInput's steer kind).
 *
 * THE SAME COMPOSITION serves both entry points: client requests and the
 * wake pipeline's server-side steers (src/server/jobs.ts) — one code path
 * for write-ahead persistence, turn liveness, and the turn services.
 */

/** Fresh check only at new background-run admission; never cancel a run
 * already in progress when the opt-in is switched off. */
function connectionBackgroundAllowed(provider: string): boolean {
	return subscriptionBackgroundAllowed(provider) && ((provider !== CLAUDE_CODE_PROVIDER && provider !== ANTIGRAVITY_PROVIDER) || providerKeyPresent(provider));
}

function settlementErrorText(error: unknown): string {
	return error instanceof TurnPersistenceError || error instanceof NativePoseSettlementError ? error.message : "An error occurred.";
}

function compactionAgentKind(kind: ChatRecord["kind"]): AgentKind {
	if (kind === "practice") return "practice";
	if (kind === "code_defense") return "code_defense";
	if (kind === "free_explore") return "free_explore";
	return "teacher";
}

function compactionPromptKind(kind: ChatRecord["kind"], messages: readonly LhMessage[]): "teach" | "practice" | "probe" {
	if (kind === "practice") return "practice";
	if (kind === "code_defense" || kind === "free_explore") return "teach";
	return hasProbeDone(messages) ? "teach" : "probe";
}

function capacityOverloadEnvelope(report: CapacityReport): Record<string, unknown> {
	return {
		code: "context-capacity-overload",
		error: capacityOverloadMessage(report),
		capacity: report,
	};
}

function readTombstonesSafe(): TombstoneEntry[] {
	const gs = stores.graphStore as { readTombstones?: () => TombstoneEntry[] };
	return typeof gs.readTombstones === "function" ? gs.readTombstones() : [];
}

function readCrossEdgesSafe(): CrossScopeEdge[] {
	const gs = stores.graphStore as { readCrossEdges?: () => CrossScopeEdge[] };
	return typeof gs.readCrossEdges === "function" ? gs.readCrossEdges() : [];
}

function readScopedNodesSafe(): ScopedGraphNode[] {
	const gs = stores.graphStore as {
		readScopedNodes?: () => ScopedGraphNode[];
		readNodes: () => GraphNode[];
	};
	if (typeof gs.readScopedNodes === "function") return gs.readScopedNodes();
	return gs.readNodes().map((n) => upgradeLegacyGraphNode(n));
}

function extractGraphContextNodeIds(messages: readonly LhMessage[]): string[] {
	const ids: string[] = [];
	for (const msg of messages) {
		if (msg.role !== "custom" || msg.customType !== "graph-context") continue;
		const props = (msg.details as { propositions?: unknown } | null | undefined)?.propositions;
		if (!Array.isArray(props)) continue;
		for (const item of props) {
			const id = (item as { id?: unknown } | null)?.id;
			if (typeof id === "string" && id.trim().length > 0) ids.push(id.trim());
		}
	}
	return ids;
}

function cleanToolResultNames(messages: readonly LhMessage[]): Map<string, string | null> {
	const names = new Map<string, string | null>();
	for (const message of messages) {
		if (message.role !== "toolResult" || message.isError === true) continue;
		if (typeof message.toolCallId !== "string" || typeof message.toolName !== "string") continue;
		const existing = names.get(message.toolCallId);
		if (existing === undefined) names.set(message.toolCallId, message.toolName);
		else if (existing !== message.toolName) names.set(message.toolCallId, null);
	}
	return names;
}

function isVerifiedAssistantCall(
	message: Extract<LhMessage, { role: "assistant" }>,
	block: Extract<Extract<LhMessage, { role: "assistant" }>["content"][number], { type: "toolCall" }>,
	cleanResults: ReadonlyMap<string, string | null>,
): boolean {
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "pending") return false;
	if ((block as { argumentsError?: unknown }).argumentsError) return false;
	return cleanResults.get(block.id) === block.name;
}

export function extractCurrentEvidenceTargetIds(
	messages: readonly LhMessage[],
	scope: ResolvedSessionScope,
	kind: ChatRecord["kind"],
	resolve: (id: string) => string,
): string[] {
	if (!scopeAllowsGraphRead(scope)) return [];
	const allowedSet = scope.allowedNodeIds;
	const allowed = (raw: string): string | undefined => {
		const resolved = resolve(raw);
		return allowedSet.has(resolved) ? resolved : undefined;
	};
	const add = (out: string[], id: unknown) => {
		if (typeof id !== "string" || !id.trim()) return;
		const resolved = allowed(id.trim());
		if (resolved && !out.includes(resolved)) out.push(resolved);
	};
	if (kind === "practice") {
		const practiceTargets: string[] = [];
		for (const id of extractPracticeTargetNodeIds(messages)) add(practiceTargets, id);
		if (practiceTargets.length > 0) return practiceTargets;
	} else {
		const targetIds = new Set(scope.targetNodes.map(node => resolve(node.id)));
		const cleanQuestionResults = cleanToolResultNames(messages);
		let ambiguous = false;
		for (let i = messages.length - 1; i >= 0 && !ambiguous; i--) {
			const message = messages[i]!;
			if (message.role !== "assistant") continue;
			for (let j = message.content.length - 1; j >= 0; j--) {
				const block = message.content[j]!;
				if (block.type !== "toolCall") continue;
				if (!(QUESTION_TOOLS as readonly string[]).includes(block.name)) continue;
				if (!isVerifiedAssistantCall(message, block, cleanQuestionResults)) continue;
				const args = block.arguments as { graphNodeId?: unknown } | null | undefined;
				if (typeof args?.graphNodeId !== "string" || !args.graphNodeId.trim()) continue;
				const graphNodeId = allowed(args.graphNodeId.trim());
				if (graphNodeId && (targetIds.has(graphNodeId) || targetIds.size === 0)) return [graphNodeId];
				ambiguous = true;
				break;
			}
		}
		if (!ambiguous) {
			const picks: string[] = [];
			for (const id of extractGraphContextNodeIds(messages)) add(picks, id);
			if (picks.length > 0) return picks;
		}
	}
	if (scope.targetNodes.length === 1) {
		const only = allowed(scope.targetNodes[0]!.id);
		if (only) return [only];
	}
	return [];
}

export function confusableNodeIdsForTargets(
	targetIds: readonly string[],
	scope: ResolvedSessionScope,
	resolve: (id: string) => string,
): string[] {
	if (targetIds.length === 0 || !scopeAllowsGraphRead(scope) || !scope.courseId) return [];
	const allowedSet = scope.allowedNodeIds;
	const targets = new Set(targetIds.map(resolve));
	const out: string[] = [];
	for (const edge of readCrossEdgesSafe()) {
		if (edge.kind !== "confusable_with" && edge.kind !== "homonym_conflict") continue;
		const from = resolve(edge.fromNodeId);
		const to = resolve(edge.toNodeId);
		const neighbor = targets.has(from) ? to : targets.has(to) ? from : undefined;
		if (!neighbor || targets.has(neighbor) || !allowedSet.has(neighbor) || !allowedSet.has(from) || !allowedSet.has(to)) continue;
		if (!out.includes(neighbor)) out.push(neighbor);
	}
	return out;
}

function extractPracticeTargetNodeIds(messages: readonly LhMessage[]): string[] {
	const cleanResults = cleanToolResultNames(messages);
	const targetsFromInput = (input: unknown): string[] => {
		const raw = (input as { target?: unknown } | null | undefined)?.target;
		return Array.isArray(raw)
			? raw.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
			: [];
	};
	const active = activeProblemOf(messages);
	if (active) {
		let activeVerified = false;
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type !== "toolCall" || block.id !== active.toolCallId) continue;
				if (isVerifiedAssistantCall(message, block, cleanResults)) activeVerified = true;
			}
		}
		if (activeVerified) {
			const activeTargets = targetsFromInput(active.input);
			if (activeTargets.length > 0) return activeTargets;
		}
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		if (msg.role !== "assistant") continue;
		for (let j = msg.content.length - 1; j >= 0; j--) {
			const block = msg.content[j]!;
			if (block.type !== "toolCall" || block.name !== "problem") continue;
			if (!isVerifiedAssistantCall(msg, block, cleanResults)) continue;
			const targets = targetsFromInput(block.arguments);
			if (targets.length > 0) return targets;
		}
	}
	return extractGraphContextNodeIds(messages);
}

function beliefFromDerivedState(state: DerivedNodeState | undefined): number {
	if (!state) return 0.5;
	let prior = 0.5;
	if (state.grounding === "multiply_grounded") prior = 0.9;
	else if (state.grounding === "derived_once") prior = 0.75;
	else if (state.grounding === "externally_covered") prior = 0.65;
	if (state.activeMisconceptions.length > 0) {
		return Math.min(prior, 0.45);
	}
	if (state.fsrs.lapses > 0) {
		return Math.max(0.25, prior - 0.15);
	}
	return prior;
}

/** The pace note injected into a Teacher turn's dynamic context (owner,
 *  2026-12-12): one switch on the system prompt's method — how much
 *  explanation lands per turn and how often a question interrupts it. Kept
 *  out of the static prompt so the learner can flip it mid-session. */
export function buildTeachingPaceNote(pace: TeachingPace): string {
	switch (pace) {
		case "concise":
			return (
				"[Teaching Pace: concise]\n" +
				"Optimize for high signal per minute. Cover one full plan node (core intuition, key formula/mechanism, and applicability regime) in a single tight, clear explanation. Skip `type: \"predict\"` questions. End each node with ONE sharp applied `type: \"check\"` question; once answered correctly, advance directly to the next node without extra filler."
			);
		case "deep":
			return (
				"[Teaching Pace: deep]\n" +
				"Use the full fine-grained `predict → teach → check` cycle one reasoning step at a time, verifying every foundation and derivation step individually until it lands as self-evident."
			);
		case "standard":
		default:
			return (
				"[Teaching Pace: standard]\n" +
				"Teach in coherent concept chunks (roughly one plan node or one self-contained mechanism per turn) rather than micro-stepping every sentence. End each chunk with ONE diagnostic `type: \"check\"` question. Do NOT fire `type: \"predict\"` routinely on every step — reserve `type: \"predict\"` only for genuinely counter-intuitive twists or critical branching derivations where guessing exposes a live misconception."
			);
	}
}

/** The DAG-CAT candidate scope (owner, 2026-12-13): from the learner's
 *  picks, only DIRECT unmastered prerequisites may join — never the
 *  downstream nodes a pick would unlock, never an already-mastered
 *  neighbour hijacking the session's direction, never a `supporting`
 *  extraction node. With no picks, supporting nodes are excluded too.
 *  Pure; the hint builder supplies the graph facts. */
export function selectDagCatCandidateIds(input: {
	nodeIds: ReadonlyArray<string>;
	supportingNodeIds: ReadonlySet<string>;
	edges: ReadonlyArray<DagCatEdge>;
	pickedIds: ReadonlyArray<string>;
	beliefs: Readonly<Record<string, number>>;
	masteryThreshold?: number;
}): string[] {
	const masteryThreshold = input.masteryThreshold ?? 0.75;
	// No explicit candidates -> no graph hint. Never fall back to the whole
	// graph (or an activeNodes[0] default); the current scoped goal continues.
	if (input.pickedIds.length === 0) return [];
	const pickedSet = new Set(input.pickedIds);
	const candidates = new Set<string>(input.pickedIds);
	for (const edge of input.edges) {
		if (!pickedSet.has(edge.to) || edge.from === edge.to) continue;
		if (input.supportingNodeIds.has(edge.from)) continue;
		if ((input.beliefs[edge.from] ?? 0.5) >= masteryThreshold) continue;
		candidates.add(edge.from);
	}
	return [...candidates];
}

function scopeReplayOptions(scope?: ResolvedSessionScope): { courseId?: string; allowedNodeIds?: ReadonlySet<string> } {
	if (!scope) return {};
	if (scope.courseId) return { courseId: scope.courseId };
	if (scope.allowedNodeIds !== null) return { allowedNodeIds: scope.allowedNodeIds };
	return {};
}

function buildProberDagCatHint(messages: readonly LhMessage[], scope?: ResolvedSessionScope): string | undefined {
	try {
		if (scope && (scope.status === "restricted" || scope.source === "material" || !scope.graphReadable || (scope.allowedNodeIds && scope.allowedNodeIds.size === 0))) return undefined;
		const rawNodes = readScopedNodesSafe();
		if (rawNodes.length === 0) return undefined;
		const tombstones = readTombstonesSafe();
		const allCrossEdges = readCrossEdgesSafe();
		const retired = collectRetiredNodeIds(tombstones);
		const nodeById = new Map<string, ScopedGraphNode>();
		// A node is supporting only when EVERY active row for its resolved id
		// says so; one concept row keeps it eligible. First row wins for the
		// display identity — the same rule getGraph() applies.
		const supportingNodeIds = new Set<string>();
		const nonSupportingNodeIds = new Set<string>();
		for (const node of rawNodes) {
			if (retired.has(node.id)) continue;
			const resolvedId = resolveTombstoneChain(node.id, tombstones);
			if (scope?.allowedNodeIds && !scope.allowedNodeIds.has(resolvedId)) continue;
			if (!nodeById.has(resolvedId)) nodeById.set(resolvedId, node);
			if (node.nodeRole === "supporting") supportingNodeIds.add(resolvedId);
			else nonSupportingNodeIds.add(resolvedId);
		}
		for (const id of nonSupportingNodeIds) supportingNodeIds.delete(id);
		if (nodeById.size === 0) return undefined;
		const allowedEdge = (id: string) => !scope?.allowedNodeIds || scope.allowedNodeIds.has(id);
		const crossEdges = scope?.allowedNodeIds
			? allCrossEdges.filter(
					(edge) =>
						allowedEdge(resolveTombstoneChain(edge.fromNodeId, tombstones)) &&
						allowedEdge(resolveTombstoneChain(edge.toNodeId, tombstones)),
				)
			: allCrossEdges;

		const chains = stores.graphStore.readChains();
		const edges: DagCatEdge[] = [];
		for (const chain of chains) {
			const to = resolveTombstoneChain(chain.conclusion, tombstones);
			if (!nodeById.has(to)) continue;
			for (const premise of chain.premises) {
				const from = resolveTombstoneChain(premise, tombstones);
				if (from !== to && nodeById.has(from) && allowedEdge(from)) edges.push({ from, to });
			}
		}

		let pickedIds = extractGraphContextNodeIds(messages)
			.map((id) => resolveTombstoneChain(id, tombstones))
			.filter((id) => nodeById.has(id));
		if (pickedIds.length === 0 && scope?.targetNodes.length) {
			pickedIds = scope.targetNodes.map((node) => node.id).filter((id) => nodeById.has(id));
		}
		if (pickedIds.length === 0) return undefined;

		const epistemicStore = (stores as Partial<typeof stores>).epistemicStore;
		const beliefs: Record<string, number> = {};
		if (epistemicStore) {
			const events = epistemicStore.readEvents();
			if (events.length > 0) {
				const states = replayEpistemicState(events, tombstones, crossEdges, Date.now(), scopeReplayOptions(scope));
				for (const id of nodeById.keys()) {
					beliefs[id] = beliefFromDerivedState(states.get(id));
				}
			}
		}

		const candidateIds = selectDagCatCandidateIds({
			nodeIds: [...nodeById.keys()],
			supportingNodeIds,
			edges,
			pickedIds,
			beliefs,
		});

		const ranked = rankProbeCandidates({ nodes: candidateIds, edges }, beliefs);
		const top = ranked[0];
		if (!top) return undefined;
		const node = nodeById.get(top.nodeId);
		const label = node ? `${node.name} (${top.nodeId})` : top.nodeId;
		return `[DAG-CAT Probe Hint] Recommended next probe target: ${label} (infoGain=${top.score.toFixed(3)}).`;
	} catch {
		return undefined;
	}
}

function buildPracticeAllocatorHint(messages: readonly LhMessage[], scope?: ResolvedSessionScope): string | undefined {
	try {
		if (scope && (scope.status === "restricted" || scope.source === "material" || !scope.graphReadable || (scope.allowedNodeIds && scope.allowedNodeIds.size === 0))) return undefined;
		const rawScoped = readScopedNodesSafe();
		if (rawScoped.length === 0) return undefined;
		const tombstones = readTombstonesSafe();
		const allCrossEdges = readCrossEdgesSafe();
		const retired = collectRetiredNodeIds(tombstones);
		const activeNodes: ScopedGraphNode[] = [];
		const nodeById = new Map<string, ScopedGraphNode>();
		for (const node of rawScoped) {
			if (retired.has(node.id)) continue;
			const resolvedId = resolveTombstoneChain(node.id, tombstones);
			if (scope?.allowedNodeIds && !scope.allowedNodeIds.has(resolvedId)) continue;
			if (!nodeById.has(resolvedId) || node.id === resolvedId) {
				nodeById.set(resolvedId, node);
			}
		}
		for (const node of nodeById.values()) activeNodes.push(node);
		if (activeNodes.length === 0) return undefined;
		const crossEdges = scope?.allowedNodeIds
			? allCrossEdges.filter(
					(edge) =>
						scope.allowedNodeIds!.has(resolveTombstoneChain(edge.fromNodeId, tombstones)) &&
						scope.allowedNodeIds!.has(resolveTombstoneChain(edge.toNodeId, tombstones)),
				)
			: allCrossEdges;

		let requestedIds = extractPracticeTargetNodeIds(messages).map((id) =>
			resolveTombstoneChain(id, tombstones),
		);
		if (requestedIds.length === 0 && scope?.targetNodes.length === 1) {
			requestedIds = [scope.targetNodes[0]!.id];
		}
		const targetNode = requestedIds
			.map((id) => nodeById.get(id))
			.find((n): n is ScopedGraphNode => n !== undefined);
		if (!targetNode) return undefined;

		const epistemicStore = (stores as Partial<typeof stores>).epistemicStore;
		const events = epistemicStore ? epistemicStore.readEvents() : [];
		const scopedEvents = scope?.courseId
			? events.filter((event) => event.courseId === scope.courseId)
			: events;
		const states =
			scopedEvents.length > 0
				? replayEpistemicState(scopedEvents, tombstones, crossEdges, Date.now(), scopeReplayOptions(scope))
				: new Map<string, DerivedNodeState>();
		const state = states.get(targetNode.id) ?? createInitialDerivedNodeState(targetNode.id);

		let lastErrorKind: ErrorKind | undefined;
		for (let i = scopedEvents.length - 1; i >= 0; i--) {
			const ev = scopedEvents[i]!;
			if (resolveTombstoneChain(ev.nodeId, tombstones) !== targetNode.id) continue;
			if (ev.errorKind) {
				lastErrorKind = ev.errorKind;
				break;
			}
		}

		const hasConfusablePeers = crossEdges.some((edge) => {
			if (edge.kind !== "confusable_with" && edge.kind !== "homonym_conflict") return false;
			const a = resolveTombstoneChain(edge.fromNodeId, tombstones);
			const b = resolveTombstoneChain(edge.toNodeId, tombstones);
			return a === targetNode.id || b === targetNode.id;
		});
		const drillBank = (stores as Partial<typeof stores>).drillBankStore;
		const hasCompiledDrills = drillBank ? drillBank.readDrills({ nodeId: targetNode.id }).length > 0 : false;

		const allocation = allocateQuestionType({
			node: targetNode,
			state,
			lastErrorKind,
			hasConfusablePeers,
			hasCompiledDrills,
		});
		const spec = QUESTION_TYPE_CATALOG[allocation.selected];
		return `[Assessment Allocation Hint] Target node: ${targetNode.name} (${targetNode.id}) | grounding=${state.grounding}, tier=${state.tier}${lastErrorKind ? `, lastError=${lastErrorKind}` : ""}. Recommended questionKind=${allocation.selected} (${spec.name}).`;
	} catch {
		return undefined;
	}
}

function syncActiveProblemLock(chatId: string, messages: readonly LhMessage[]): void {
	const active = activeProblemOf(messages);
	const rawTarget = (active?.input as { target?: unknown } | null | undefined)?.target;
	if (Array.isArray(rawTarget)) {
		const targets = rawTarget.filter((id): id is string => typeof id === "string" && id.length > 0);
		activeLockRegistry.setActiveProblemNodes(chatId, targets);
		return;
	}
	activeLockRegistry.clearActiveProblemNodes(chatId);
}

/** A final learner result can wake a whole tool batch, not just its call.
 * Supply exact source occurrences and already-saved results to ACP; the new
 * result stays in current input, outside the bounded historical handoff. */
function nativeAnswerBatch(messages: readonly LhMessage[], input: TurnInput, appends: readonly LhMessage[]) {
	const submitted = appends[0];
	if (appends.length !== 1 || submitted?.role !== "toolResult") return;
	let target: PluginQuestionOccurrence | undefined;
	if (input.type === "answer") {
		const pending = questionCallsOf(messages).find(call => call.status === "answerable");
		if (pending?.toolCallId === submitted.toolCallId && pending.tool === submitted.toolName) {
			target = { messageId: pending.messageId, contentIndex: pending.contentIndex, toolCallId: pending.toolCallId, toolName: pending.tool };
		}
	} else if (input.type === "plugin-question-answer") {
		target = pendingPluginQuestionOf(messages)?.occurrence;
		if (!target || !submitted.lhQuestionOccurrence || !samePluginQuestionOccurrence(target, submitted.lhQuestionOccurrence)) return;
	}
	if (!target) return;
	const ownerAt = messages.findIndex(message => message.id === target.messageId);
	const owner = messages[ownerAt];
	if (owner?.role !== "assistant") return;

	const tail = messages.slice(ownerAt + 1);
	// Legacy results have no occurrence annotation. Bind them only within
	// the adjacent batch, modulo the same neutral markers as continuation.
	const end = tail.findIndex(message => message.role !== "toolResult" && !isNeutralTailMarker(message));
	const adjacent = end < 0 ? tail : tail.slice(0, end);
	const calls: PluginQuestionOccurrence[] = [];
	const resultMessageIds: string[] = [];
	for (const [contentIndex, call] of owner.content.entries()) {
		if (call.type !== "toolCall") continue;
		const occurrence = { messageId: owner.id, contentIndex, toolCallId: call.id, toolName: call.name };
		if (samePluginQuestionOccurrence(occurrence, target)) {
			calls.push(occurrence);
			continue;
		}
		const annotation = readPluginQuestionMessageAnnotation(owner, contentIndex);
		const bound = annotation.status === "posed" || annotation.status === "unreadable";
		const results = bound ? tail.filter(result => pluginQuestionResultMatches(result, occurrence, annotation))
			: adjacent.filter(result => result.role === "toolResult" && result.toolCallId === call.id && result.toolName === call.name &&
				!result.lhQuestionOccurrence && (result.isError || (annotation.status === "absent" && (!(QUESTION_TOOLS as readonly string[]).includes(call.name) || result.details != null))));
		if (results.length !== 1 || (!bound && owner.content.some((other, index) => index !== contentIndex && other.type === "toolCall" && other.id === call.id && other.name === call.name))) continue;
		calls.push(occurrence);
		resultMessageIds.push(results[0]!.id);
	}
	return { calls, resultMessageIds };
}

const jobRunner = createJobRunner({
	chatStore: stores.chatStore,
	jobStore: stores.jobStore,
	deliver: deliverJobResult,
	// BYOK (owner, 2026-09-22): job engines resolve the chain — role
	// override → slot → NOTHING — read FRESH per job (a settings PUT
	// between dispatch and spawn lands); an empty chain flows through as
	// undefined and the runner refuses the spawn honestly.
	engineFor: (role) =>
		resolveEngine(role),
	prepareEngine: (role) => resolveStageProvider(role) === ANTIGRAVITY_PROVIDER
		? refreshConnectionCatalog(ANTIGRAVITY_PROVIDER) : undefined,
	// Key-presence gate (provider-key interlude, 2026-09-25): the runner
	// reads the resolved engine's provider and asks THIS check (the agent
	// layer may not read the key store); a missing key refuses the spawn
	// with the 503-envelope family instead of dying mid-run.
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
	// Search port wave (2026-09-20): the researcher's web_search runs on the
	// injected port — resolved FRESH per job (key rotations land immediately).
	// null = honestly unavailable; the dispatch-level drop (below) uses the
	// same signal so keyless servers never see the research tool at all.
	searchProvider,
});
/** The app's ONE extraction pipeline instance — both front doors share it:
 *  quiz-triggered session runs (turn-service) and notes imports
 *  (/api/graph/import) hit the same single-flight registry. */
export const extraction = createExtractionPipeline({
	...stores,
	validateSessionMaterial: async (record) => (await checkChatMaterial(record))?.valid !== false,
	getChunkTokens: () => effectiveSettings().graph.extractionChunkTokens,
	stageProvider: (role) => resolveStageProvider(role),
	prepareStages: () => {
		const providers = [resolveStageProvider("extractor"), resolveStageProvider("auditor")];
		// Do not contact a catalog when one stage has no configured model.
		if (providers.some((provider) => !provider)) return undefined;
		const chatGPT = providers.includes("chatgpt");
		const native = providers.find((provider) => provider !== "chatgpt" && isSubscriptionProvider(provider));
		const antigravity = providers.includes(ANTIGRAVITY_PROVIDER);
		if (!chatGPT && !native && !antigravity) return undefined;
		// Native subscription IDs share one snapshot transport. Refresh only
		// the selected transports; AGY has its own on-demand local discovery.
		return Promise.all([
			...(chatGPT ? [refreshConnectionCatalog("chatgpt")] : []),
			...(native ? [refreshConnectionCatalog(native)] : []),
			...(antigravity ? [refreshConnectionCatalog(ANTIGRAVITY_PROVIDER)] : []),
		]).then(() => undefined);
	},
	// BYOK (owner, 2026-09-22): the extraction stages resolve the chain —
	// role override → slot → NOTHING — read FRESH per stage call; an empty
	// chain flows through as undefined and the pipeline refuses the run
	// with the typed ModelsNotConfiguredError. Direct test values still win.
	engineFor: (role) =>
		resolveEngine(role),
	// Key-presence gate (provider-key interlude, 2026-09-25): same check
	// the job runner gets — a stage engine whose provider key is gone
	// refuses BEFORE any batch runs (the typed throw), never mid-run.
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
});


// Wake-pipeline wiring (contracts.ts "THE ASYNC PROTOCOL" §4): the pipeline
// delivers its steers through THIS composition root (one event: the steer
// marker, appended natively under the turn claim), and crash recovery
// re-spawns orphaned sub-agent loops through THIS runner.
setTurnRunner(async (chatId, input) => {
	const res = await handleChatInput(chatId, input);
	// Drive the stream to completion server-side — nobody else will read it,
	// and onFinish (persist, extraction, endTurn) only runs when it drains.
	await res.arrayBuffer().catch(() => undefined);
	return res.status;
});
/** The settings-resolved engine for one role — BYOK (owner, 2026-09-22):
 *  the chain (role override → slot → NOTHING) may end empty, and undefined
 *  flows through to the per-need refusal gates (runner/extraction), read
 *  FRESH so a settings PUT between dispatch and spawn lands. */
function resolveStageProvider(role: ModelRole): string | undefined {
	return resolveRoleSpec(role, stores.settingsStore.readSettings())?.provider;
}

function resolveEngine(role: ModelRole): PiEngine | undefined {
	const spec = resolveRoleSpec(role, stores.settingsStore.readSettings());
	return spec ? piEngineForSpec(spec, true, undefined, retentionForSlot(ROLE_SLOT[role])) : undefined;
}

/** Slot policy is independent of model overrides. Read fresh per operation,
 * including parked conversations, background loops and compaction. */
function retentionForSlot(slot: ModelSlotName) {
	return () => stores.settingsStore.readSettings()?.models?.[slot]?.cacheRetention;
}

setJobRespawn((jobId) => void jobRunner.runJob(jobId));
// The learner-filesystem policy (file-access wave): every tool registry is
// built in this composition root, so the seam is installed here — the
// tools read it fresh per call (allowed folders + the app's private paths).
setFileAccessPolicy(fileAccessPolicy);

/** The route-facing entry: parse {chatId, input} and run one turn. */
export async function handleChatRequest(
	req: Request,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean }) => TeachingAgent,
	sideContext: Pick<SideChatService, "snapshot"> = sideChats,
): Promise<Response> {
	let body: { chatId?: unknown; input?: unknown } | null;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (body === null) return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	const chatId = typeof body.chatId === "string" ? body.chatId : "";
	if (!chatId) return Response.json({ error: "Unknown chat" }, { status: 404 });
	let input: TurnInput;
	try {
		input = parseChatInput(body.input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}
	return handleChatInput(chatId, input, buildAgent, sideContext);
}

/**
 * The turn composition: one input event → native record appends → one
 * agent turn as a background object. Also the wake pipeline's entry
 * (TurnInput's steer kind appends the marker under the same claim).
 */
export async function handleChatInput(
	chatId: string,
	input: TurnInput,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean }) => TeachingAgent,
	sideContext: Pick<SideChatService, "snapshot"> = sideChats,
): Promise<Response> {
	await reconcilePluginQuestionCompatibility(stores.chatStore, chatId);
	const initialRecord = stores.chatStore.getChat(chatId);
	if (!initialRecord) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}
	let record = initialRecord;

	const capturedSession = { createdAt: record.createdAt, kind: record.kind };
	const freshSubmission = input.type === "text" || input.type === "thinking" || input.type === "answer" || input.type === "plugin-question-answer" || input.type === "plugin-problem-submission";
	const nativePoseAdmission = (candidate: typeof record) => {
		if (!freshSubmission) return;
		return nativePoseError(candidate);
	};
	const preliminaryPoseError = nativePoseAdmission(record);
	// A known settlement failure in this process must not reach a grader.
	// Cached CLI authority is not needed to answer a canonical pending pose.
	if (preliminaryPoseError) return Response.json({ error: preliminaryPoseError }, { status: 409 });
	try {
		assertPluginQuestionInputAllowed(record.messages, input);
		if (input.type !== "steers") assertNativeSubmissionTarget(record.messages, input);
		if (input.type === "plugin-problem-submission") requirePluginProblemTarget(record, input);
		if (input.type === "plugin-question-answer") {
			const pending = pendingPluginQuestionOf(record.messages);
			if (!pending || pending.questionId !== input.questionId || !samePluginQuestionOccurrence(pending.occurrence, input.occurrence))
				throw new ChatInputError("This question is no longer pending. Sync the saved session before trying again.");
		}
	}
	catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
	if ((input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && isTurnRunning(chatId))
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	let questionResolver: QuestionTypeResolver | undefined;
	let problemResolver: ProblemTypeResolver | undefined;
	if (input.type === "plugin-problem-submission") {
		try {
			const host = await getPluginHost();
			problemResolver = (pluginId, typeId, version) => host.resolveProblemType(pluginId, typeId, version);
		} catch { return Response.json({ error: "Problem unavailable" }, { status: 400 }); }
	}
	if (input.type === "plugin-question-answer") {
		try {
			const host = await getPluginHost();
			questionResolver = (pluginId, typeId, version) => host.resolveQuestionType(pluginId, typeId, version);
		} catch { return Response.json({ error: "Question unavailable" }, { status: 400 }); }
	}

	// Refuse an ineligible Retry before catalog refresh, compaction, or any
	// turn/write effects. Revalidate after the awaited gates below too.
	if (input.type === "retry") {
		try {
			retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	if (input.type === "retry-question") {
		try { questionRecoveryAppends(record.messages, input); }
		catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// THE UNIVERSAL TURN GATE (BYOK, owner, 2026-09-22): a turn needs the
	// CONVERSATION chain — the chat's own model override over the strong
	// slot — and there is no factory floor; when both are empty the turn
	// refuses honestly with the machine-readable 503 envelope (new sessions
	// and continuing ones alike — wake-pipeline turns ride this same path).
	// Placement is deliberate: BEFORE beginTurn (no liveness effects), the
	// write-ahead persist (nothing durable changes), and every downstream
	// resolution (jobs/extraction gate per-need on their own tiers).
	const effective = effectiveSettings();
	const conversation = resolveConversationSpec(record.settings, effective.models.strong);
	if (!conversation) {
		const envelope = modelsNotConfigured(["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	// THE KEY-PRESENCE GATE (provider-key interlude, owner, 2026-09-25): a
	// pinned model is not enough — its PROVIDER's key must be present, or
	// the turn dies mid-stream masked to a generic error. Truth is env-first
	// (providerKeyPresent reads what pi-ai would read at request time), so
	// an env-shadowed key passes. Same placement discipline as the models
	// gate: BEFORE beginTurn (no liveness effects) and the write-ahead
	// persist (nothing durable changes); wake-pipeline turns ride the same
	// path. The affected tier is strong — the conversation chain's own tier
	// (a chat.model override still resolves through it).
	if (isSubscriptionProvider(conversation.provider) || conversation.provider === ANTIGRAVITY_PROVIDER) await refreshConnectionCatalog(conversation.provider);
	const refreshed = stores.chatStore.getChat(chatId);
	if (!refreshed) return Response.json({ error: "Unknown chat" }, { status: 404 });
	const poseError = nativePoseAdmission(refreshed);
	if (poseError) return Response.json({ error: poseError }, { status: 409 });
	if (isSubscriptionProvider(conversation.provider)) {
		if (input.type === "steers" && !connectionBackgroundAllowed(conversation.provider)) {
			return Response.json({ error: "Background use is off for this connection. Automatic follow-up remains deferred in its queue." }, { status: 403 });
		}
	}
	if (!providerKeyPresent(conversation.provider)) {
		const envelope = providerKeyMissingEnvelope(conversation.provider, ["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	// THE COMPACTION GATE (owner round 14, 2026-10-05 — the structural
	// ruling: NOTHING model-facing for this chat interleaves with a
	// running compaction): await any in-flight compaction (the settle
	// kick usually finished inside the learner's answer pause), and if
	// the record is STILL over threshold, compact synchronously — this
	// request waits. Skipped under tests (the extraction precedent);
	// placement mirrors the BYOK/key gates — BEFORE appends and
	// beginTurn, no liveness effects — and the record re-reads after
	// because compaction appends the marker.
	const callPurpose = { background: input.type === "steers" || (input.type === "continue" && reconstructRequestCause(record.messages) !== "foreground") };
	let requestCycle: SubscriptionRequestCycle | undefined;
	const tentativeSideIds = new Set<string>();
	const admittedSideIds = new Set<string>();
	let preparedSideIds = new Set<string>();
	const admitSideContext = () => { for (const id of preparedSideIds) admittedSideIds.add(id); };
	const lifecycle: SubscriptionDispatchLifecycle = {
		captured: (scope) => requestCycle?.captured(scope),
		beforeDispatch: (scope) => { requestCycle?.beforeDispatch(scope); admitSideContext(); },
		noDispatch: (kind) => requestCycle?.noDispatch(kind),
	};
	let conversationEngine: PiEngine;
	let compactionEngine: PiEngine;
	try {
		conversationEngine = piEngineForSpec(conversation, () => callPurpose.background, lifecycle, retentionForSlot("strong"));
		compactionEngine = conversation.provider === ANTIGRAVITY_PROVIDER ? conversationEngine : piEngineForSpec(conversation, true, undefined, retentionForSlot("strong"));
	}
	catch { return Response.json({ error: conversation.provider === "chatgpt" ? chatGPTStreamError("model catalog") : isSubscriptionProvider(conversation.provider) ? nativeSubscriptionError(conversation.provider, "model catalog") : "The selected model is unavailable." }, { status: 503 }); }
	const capturedPolicy = submissionImagePolicyKey(conversationEngine);
	const capturedConversation = JSON.stringify(conversation);
	try {
		switch (input.type) {
			case "text": case "thinking":
				input = { ...input, images: await prepareSubmissionImages(input.images, conversationEngine) };
				break;
			case "answer":
				input = { ...input, answer: { ...input.answer, images: await prepareSubmissionImageChannels(input.answer.images, conversationEngine) } };
				break;
			case "plugin-problem-submission":
				input = { ...input, images: await prepareProblemSubmissionImageChannels(input.images, conversationEngine) };
				break;
			case "plugin-question-answer":
				input = { ...input, images: await prepareSubmissionImageChannels(input.images, conversationEngine) };
				break;
		}
	} catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
	const modelIdForCompaction = `${conversationEngine.model.provider}:${conversationEngine.model.id}`;
	const contextWindow = catalogContextLimits().get(modelIdForCompaction);
	const capacityOn = contextCapacityEnabled();
	const engineMaxTokens = conversationEngine.model.maxTokens;
	const engineReserveTokens = Math.min(
		COMPACTION_RESERVE_TOKENS,
		typeof engineMaxTokens === "number" && Number.isFinite(engineMaxTokens) && engineMaxTokens > 0
			? engineMaxTokens
			: COMPACTION_RESERVE_TOKENS,
	);
	const capacityContextWindow = capacityOn && conversation.provider === CLAUDE_CODE_PROVIDER
		? sideContextWindow(record.messages, conversationEngine.model, contextWindow, input.type === "retry")
		: contextWindow;
	const thresholdTokens = capacityOn
		? effectiveThresholdTokens(effective.compaction?.thresholdTokens, capacityContextWindow, engineReserveTokens)
		: effectiveThresholdTokens(effective.compaction?.thresholdTokens, contextWindow);
	const systemPromptTokens = Math.ceil(composeInstructions(record.kind === "practice" ? "practice" : "teacher",
		undefined, effective.agent.tools[QUERY_SESSIONS_TOOL] !== false).length / 4);
	const estimateModel = effective.compaction.includeReasoning ? conversationEngine.model : undefined;
	const nativeConversation = !buildAgent && conversation.provider === ANTIGRAVITY_PROVIDER;
	const writeOptions = nativeConversation ? { nativeSettlement: true } : undefined;
	let nativePromptAdmitted = false;
	const nativeBudget = (messages: readonly LhMessage[]) => {
		const live = messages.filter(message => (message as { role: string }).role !== "system");
		const reference = record.antigravityResume;
		const modelId = conversationEngine.model.id;
		// A retained ref is only a hint. In particular, the native budget's
		// delta estimator does not count intervening other-provider responses.
		if (nativePromptAdmitted || !reference || live.slice(reference.messageCount).some(message => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted"))
			return nativeSideBudget(live, modelId, 0, nativePromptAdmitted);
		const proved = verifyAcpResumePrefix({ owner: chatId, reference, messages: live.slice(0, reference.messageCount), modelId, thinkingLevel: conversationEngine.level ?? "off" });
		return nativeSideBudget(live, modelId, proved ? reference.messageCount : 0, false);
	};
	const requestWindowFor = (messages: readonly LhMessage[]) => {
		const live = messages.filter((message) => (message as { role: string }).role !== "system");
		// Hard admission is not the compaction trigger. CLI capacity comes from
		// this request's latest matching session report, never catalog placeholders.
		// Re-resolve at every gate: new responses/compaction can invalidate it.
		// Retry's transient SDK prefix omits ALL tail failures. Keep the saved
		// history in the metadata-only view so omission cannot revive a report
		// invalidated by a genuine provider failure. New live responses win.
		const saved = (conversation.provider === CLAUDE_CODE_PROVIDER || conversation.provider === ANTIGRAVITY_PROVIDER) ? stores.chatStore.getChat(chatId)?.messages ?? [] : [];
		const savedIds = new Set(saved.map((message) => message.id));
		const reportHistory = saved.length ? [...saved, ...live.filter((message) => !savedIds.has(message.id))] : live;
		return sideContextWindow(reportHistory, conversationEngine.model, contextWindow, input.type === "retry");
	};
	const sideReserveTokens = capacityOn
		? engineReserveTokens
		: Math.min(COMPACTION_RESERVE_TOKENS, conversationEngine.model.maxTokens);
	const fitsSideContext = (messages: readonly LhMessage[]) => {
		if (nativeConversation) return nativeBudget(messages) === "fits";
		const live = messages.filter((message) => (message as { role: string }).role !== "system");
		const window = requestWindowFor(messages);
		const budget = window === undefined ? thresholdTokens : Math.max(1, window - sideReserveTokens);
		return projectedContextTokens(live, systemPromptTokens, estimateModel) <= budget;
	};
	const capacitySendFailure = (messages: readonly LhMessage[], requestContext?: RequestFootprintContext): CapacityReport | undefined => {
		if (!capacityOn || nativeConversation) return undefined;
		const live = messages.filter((message) => (message as { role: string }).role !== "system");
		const window = requestWindowFor(messages);
		const limits = resolveCapacityLimits({
			configuredThresholdTokens: effective.compaction?.thresholdTokens,
			contextWindowTokens: window,
			reserveTokens: engineReserveTokens,
			modelMaxTokens: conversationEngine.model.maxTokens,
		});
		if (limits.hardCapacityTokens === null) return undefined;
		// The final admission estimate covers the REAL prepared request:
		// effective prompt/overrides, plugin instructions, dynamic evidence/scope
		// and actual tool declarations, not just a bare prompt length.
		const footprint = measureRequestFootprint(
			requestContext ?? { messages: messages as unknown as RequestFootprintContext["messages"] },
		);
		const nonMessageTokens =
			footprint.system.estimatedTokens + footprint.tools.estimatedTokens +
			footprint.scope.estimatedTokens + footprint.evidence.estimatedTokens;
		const liveEstimate = estimateCapacityTokens(live, 0, estimateModel);
		// Compare two complete estimates conservatively: the usage-anchored one
		// already includes the original prompt/tools, while the full footprint
		// covers current prompt/tools/messages. Never add both prompt terms.
		const fullEstimateTokens = liveEstimate.usageAnchored
			? Math.max(liveEstimate.totalTokens, footprint.total.estimatedTokens)
			: Math.max(footprint.total.estimatedTokens, liveEstimate.totalTokens + nonMessageTokens);
		if (fullEstimateTokens <= limits.hardCapacityTokens) return undefined;
		const plan = planContextCapacity({
			messages: live,
			projectedMessages: live,
			systemPromptTokens: nonMessageTokens,
			configuredThresholdTokens: effective.compaction?.thresholdTokens,
			contextWindowTokens: window,
			reserveTokens: engineReserveTokens,
			modelMaxTokens: conversationEngine.model.maxTokens,
			model: estimateModel,
		});
		const report = capacityReportFromPlan(plan, {
			status: "overload",
			unresolvedReasons: ["actual-send-exceeds-hard-capacity"],
		});
		report.estimatedTokensBefore = fullEstimateTokens;
		return report;
	};
	const sideBudgetError = () => new Error(nativeConversation ? ANTIGRAVITY_SIDE_CONTEXT_BUDGET_ERROR : SIDE_CONTEXT_BUDGET_ERROR);
	const beforeCompaction = record.messages;
	await ensureCompacted(
		{
			chatStore: stores.chatStore,
			engine: compactionEngine,
			canStart: () => !isTurnRunning(chatId) && connectionBackgroundAllowed(conversation.provider),
			modelId: modelIdForCompaction,
			kind: compactionPromptKind(record.kind, record.messages),
			includeReasoning: effective.compaction.includeReasoning,
			thresholdTokens,
			systemPromptTokens,
			enableCapacity: capacityOn,
			configuredThresholdTokens: effective.compaction?.thresholdTokens,
			contextWindowTokens: capacityContextWindow,
			reserveTokens: engineReserveTokens,
			scopeNote: buildDynamicScopeNote(record, resolveChatScope(record), { includeHelper: false }),
			projectMessages: (current) => {
				try {
					if (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") {
						// The processed result does not exist yet. Count only saved
						// history + raw side cargo, never a guessed result or an early
						// plugin callback. The exact assembled request is checked later.
						if (input.type === "plugin-question-answer") {
							const pending = pendingPluginQuestionOf(current.messages);
							if (!pending || pending.questionId !== input.questionId || !samePluginQuestionOccurrence(pending.occurrence, input.occurrence)) return current.messages;
							if (questionCallsOf(current.messages).length || pluginQuestionCallsOf(current.messages).some(call =>
								(call.status === "answerable" || call.status === "unreadable") && !samePluginQuestionOccurrence(call.occurrence, pending.occurrence))) return current.messages;
						} else {
							requirePluginProblemTarget(current, input);
							if (hasUnresolvedQuestion(current.messages)) return current.messages;
						}
						const updates = sideConversationEntries({ messages: current.messages, sideChats: sideContext.snapshot(chatId) });
						return updates.length ? [...current.messages, ...updates] : current.messages;
					}
					const next = input.type === "steers" ? input.steers.filter((entry) => !steerDelivered(current.messages, entry.id)) : inputAppends(current, input);
					const after = [...current.messages, ...next];
					if (hasUnresolvedQuestion(after)) return current.messages;
					const updates = sideConversationEntries({ messages: current.messages, sideChats: sideContext.snapshot(chatId) }, after);
					if (!updates.length) return current.messages;
					const projected = [...current.messages, ...(input.type === "answer" || input.type === "retry-question" ? [...next, ...updates] : [...updates, ...next])];
					const omitted = input.type === "retry" ? retryDrops(current.messages) : new Set<string>();
					return projected.filter((message) => !omitted.has(message.id));
				} catch (error) {
					if (error instanceof ChatInputError) return current.messages; // normal input validation follows the gate
					throw error;
				}
			},
		},
		chatId,
	);
	if (capacityOn) {
		const capacityReport = getCapacityReport(chatId);
		if (capacityReport?.status === "overload") {
			providerEventNote(chatId, "turn", `capacity-report ${JSON.stringify(capacityReport)}`);
			return Response.json(capacityOverloadEnvelope(capacityReport), { status: 413 });
		}
	}
	const compactedRecord = stores.chatStore.getChat(chatId);
	if (!compactedRecord) return Response.json({ error: "Unknown chat" }, { status: 404 });
	record = compactedRecord;
	const resolvedScope = await resolveActiveChatScope(record);
	const toolScope = toolScopeFromResolved(resolvedScope);
	const narrowScope =
		resolvedScope.status === "restricted" || resolvedScope.source === "material";
	let pluginContributions: AgentBuildOptions["pluginContributions"];
	if (!buildAgent && !narrowScope) {
		try { pluginContributions = await getPluginAgentContributions(); }
		catch (error) {
			// Plugin startup failures must not make the native lesson unusable.
			console.error("[plugins] Agent contributions unavailable:", error);
		}
	}
	// Final admission seam: every image/preflight await is over. Resolve via
	// the SAME conversation chain, never a parallel role catalog. No await
	// may intervene before the save-only write or beginTurn/write below.
	const staleSubmission = () => Response.json({ code: "submission-stale", error: "The submission target or selected model changed. Your input has been kept." }, { status: 412 });
	const submissionIsCurrent = (checkModel = true) => {
		if (!freshSubmission) return true;
		if (record.createdAt !== capturedSession.createdAt || record.kind !== capturedSession.kind || nativePoseAdmission(record)) return false;
		try {
			if (checkModel) {
				const spec = resolveConversationSpec(record.settings, effectiveSettings().models.strong);
				if (!spec || JSON.stringify(spec) !== capturedConversation) return false;
				const checked = piEngineForSpec(spec, () => callPurpose.background, lifecycle, retentionForSlot("strong"));
				if (submissionImagePolicyKey(checked) !== capturedPolicy || checked.level !== conversationEngine.level) return false;
			}
			assertPluginQuestionInputAllowed(record.messages, input);
			if (input.type !== "steers") assertNativeSubmissionTarget(record.messages, input);
			if (input.type === "plugin-problem-submission") requirePluginProblemTarget(record, input);
			if (input.type === "plugin-question-answer") {
				const pending = pendingPluginQuestionOf(record.messages);
				if (!pending || pending.questionId !== input.questionId || !samePluginQuestionOccurrence(pending.occurrence, input.occurrence)) return false;
			}
		} catch { return false; }
		return true;
	};
	if (!submissionIsCurrent()) return staleSubmission();
	// Recompute Retry eligibility on current truth, still before beginTurn.
	// A compaction marker or another writer may have landed during awaits.
	// These omissions affect ONLY the agent context, never the saved record.
	let retryOmissions = new Set<string>();
	if (input.type === "retry") {
		try {
			retryOmissions = sideBudgetRetryDrops(beforeCompaction, record.messages) ?? retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// The input's native appends (pure; the honest 400 for an answer with no
	// pending question call). Computed BEFORE beginTurn so a refused input
	// leaves no liveness effects; read against the CURRENT record. Wave C:
	// the idle wake carries EVERY queued marker (steerDelivered filters a
	// re-fire of an already-landed one) - with claimSteers gone, this wake
	// input is the only steer appender; in-run delivery rides pi's own
	// follow-up queue and never builds an input event at all.
	let preparation: TurnPreparation | undefined;
	let turnClaimed = false;
	let handedOff = false;
	let inputSaved = false;
	const releaseOwnership = () => {
		if (preparation) preparation.finish();
		else { endTurn(chatId); unregisterTurn(chatId); }
		activeLockRegistry.unregisterTurn(chatId);
	};
	// The entire owned region includes grading, persistence and construction.
	// Every pre-handoff exit closes waiting views and releases its own claim.
	try {
	let appends;
	try {
		assertPluginQuestionInputAllowed(record.messages, input);
		// A competing preflight can start compaction during the contribution
		// await above. No await separates this structural check from ownership
		// or the save-only sibling branch below.
		if (compactionInFlight(chatId))
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		if ((input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && isTurnRunning(chatId))
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		if (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") {
			const questionSubmission = input.type === "plugin-question-answer" ? preparePluginQuestionSubmission({ id: chatId, messages: record.messages }, input, questionResolver!) : undefined;
			const problemSubmission = input.type === "plugin-problem-submission" ? preparePluginProblemSubmission(record, input, problemResolver!) : undefined;
			const submission = questionSubmission ?? problemSubmission!;
			const work = questionSubmission?.grade ?? problemSubmission?.process;
			if (work) {
				const claim = claimPreparingTurn(chatId);
				if (!claim) return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
				preparation = claim;
				turnClaimed = true;
				activeLockRegistry.registerTurn(chatId);
				syncActiveProblemLock(chatId, record.messages);
				const outcome = await work(preparation.signal);
				// No captured history may be written after asynchronous plugin processing.
				const current = stores.chatStore.getChat(chatId);
				if (!current || !preparation.isCurrent()) return staleSubmission();
				record = current;
				// Admission pins this submission's model/provider. Later picker
				// changes apply to the next request, not to this accepted work.
				if (!submissionIsCurrent(false)) return staleSubmission();
				preparation.signal.throwIfAborted();
				appends = submission.finish({ id: chatId, kind: record.kind, messages: record.messages }, outcome);
			} else appends = submission.finish({ id: chatId, kind: record.kind, messages: record.messages });
		} else appends = input.type === "steers"
			? input.steers.filter((s) => !steerDelivered(record.messages, s.id))
			: inputAppends(record, input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}

	// THE PARALLEL-QUESTION GATE (owner, 2026-10-03 — the deepseek parallel
	// batch incident): an answer that leaves a SIBLING question dangling
	// defers its wake. The dock advances to the next question (the client's
	// optimistic result + record-changed carry the view); the LAST answer
	// fires the one reaction turn with every result ADJACENT to its calling
	// assistant message — the provider shape law (a tool result appended
	// after an intervening assistant message is rejected, which stranded
	// the sibling question permanently pre-fix). Nothing else can generate
	// while a question dangles (job wakes wait, continuation folds refuse,
	// the composer gates), so adjacency holds by construction.
	if ((input.type === "answer" || input.type === "plugin-question-answer") && hasUnresolvedQuestion([...record.messages, ...appends])) {
		const merged = [...record.messages, ...appends];
		try { stores.chatStore.saveMessages(chatId, merged, writeOptions); inputSaved = true; }
		catch (err) {
			console.error(`[chat ${chatId}] write-ahead persist failed:`, err);
			return new Response("Your input could not be saved. Please try again.", { status: 500 });
		}
		// AUTO-REOPEN (session lifecycle): a learner who types into a finished
		// session is continuing it — the stamp clears with the new message.
		if (freshSubmission && record.completedAt) stores.chatStore.setChatCompleted(chatId, null);
		emit("record-changed", { chatId });
		return settledTurnResponse(); // the cheap terminal — no beginTurn, no turn
	}

	// One turn per chat, ever. A second request while a turn runs means a
	// stale/remounted client raced a live one — letting it through would
	// double-run the teacher and clobber the first turn's persist.
	if (!preparation && !beginTurn(chatId)) {
		console.info(`[chat ${chatId}] turn already in flight — request rejected`);
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	}

	turnClaimed = true;
	activeLockRegistry.registerTurn(chatId);
	syncActiveProblemLock(chatId, record.messages);

	// Write-ahead persistence: the input's native appends go on disk BEFORE
	// the turn starts - the learner's answer is durable the instant the
	// request arrives, and any remount, second tab, or server crash reads
	// truth instead of the pre-answer record. (Wave C: the wake's markers
	// ride this same write-ahead - the pump de-queued them at fire, so this
	// is the ONLY copy ever appended.)
	// Prospectively check new exchanges from ALL threads for early automatic
	// refusal. This snapshot does not authorize the final assembled request;
	// SDK preparation re-collects live text and validates queued steering too.
	const sideContextSnapshots = sideContext.snapshot(chatId);
	const afterInput = [...record.messages, ...appends];
	const sideQuestions = hasUnresolvedQuestion(afterInput) ? [] : sideConversationEntries({
		messages: record.messages, sideChats: sideContextSnapshots,
	}, afterInput);
	const withSideQuestions = input.type === "answer" || input.type === "retry-question" || input.type === "plugin-question-answer" ? [...appends, ...sideQuestions] : [...sideQuestions, ...appends];
	const prospective = [...record.messages, ...withSideQuestions].filter((message) => !retryOmissions.has(message.id));
	const sideContextBlocked = sideQuestions.length > 0 && !fitsSideContext(prospective);
	// An automatic batch has not been admitted; refuse it without persisting
	// its markers. Its existing caller retains/restores the queued work.
	if (sideContextBlocked && isSubscriptionProvider(conversation.provider) && input.type === "steers") {
		endTurn(chatId);
		return new Response(sideBudgetError().message, { status: 400 });
	}
	// Only the learner/automatic input is write-ahead. Raw exchanges are
	// already durable in sideChats; their delivery entries join the SDK
	// request at its preparation boundary, and publish only if admitted.
	const merged = [...record.messages, ...appends];
	// Retry preserves every persisted attempt. Pi needs a non-assistant
	// tail to start continue(), so its temporary history omits the trailing
	// failures only. Count that SAME temporary prefix at settlement, or the
	// retained failures would make persistTurn skip genuinely new output.
	const agentMessages = input.type === "retry" ? merged.filter((m) => !retryOmissions.has(m.id)) : merged;
	const stagedAutomatic = isSubscriptionProvider(conversation.provider) && input.type === "steers";
	let persistBaseCount = stagedAutomatic ? record.messages.length : agentMessages.length;
	try {
		// Other providers append to the canonical record without mutating its
		// native session. Keep the saved hint; AGY re-proves it before reuse.
		if (!buildAgent && conversation.provider !== ANTIGRAVITY_PROVIDER) void closeLiveAcpSession(chatId);
		if (!stagedAutomatic) {
			stores.chatStore.saveMessages(chatId, merged, writeOptions);
			inputSaved = true;
			syncActiveProblemLock(chatId, merged);
			// AUTO-REOPEN: sending into a completed session resumes it.
			if (freshSubmission && record.completedAt) stores.chatStore.setChatCompleted(chatId, null);
		}
	} catch (err) {
		console.error(`[chat ${chatId}] write-ahead persist failed:`, err);
		return new Response("Your input could not be saved. Please try again.", { status: 500 });
	}
	// Visibility bookkeeping is not the canonical save. Its failure must
	// neither misreport a saved input as lost nor prevent the turn running.
	try {
		if (!stagedAutomatic) noteSteersDurable(chatId, merged);
	} catch (err) {
		console.error(`[chat ${chatId}] input visibility bookkeeping failed:`, err);
	}

	// MONEY CHANNEL (wave 4): one collector per request, fed by the agent's
	// message_end events. Every model call's usage lands in the chat record's
	// append-only turns log at onFinish — idempotent per turn id.
	const turnUsageId = crypto.randomUUID();
	const steps: CallUsage[] = [];
	const collectUsage = (usage: Usage) => {
		steps.push({
			inputTokens: usage.input,
			outputTokens: usage.output,
			cacheReadTokens: usage.cacheRead,
			cacheWriteTokens: usage.cacheWrite,
			cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
			// Optional in pi's Usage — persisted as 0, never dropped.
			reasoningTokens: usage.reasoning ?? 0,
		});
	};

	// AGENT CONSTRUCTION BRANCH: the transcript
	// is the seam — a probe_done call in the record means the probe is
	// concluded: build the TEACHER (planning + the full toolset). Otherwise
	// the session is still probing: build the PROBER (quiz/ask + probe_done).
	// Both share this whole composition (write-ahead persist, liveness,
	// steers, usage, extraction) — only the agent differs.
	const teaching = hasProbeDone(agentMessages);
	// BYOK (owner, 2026-09-22): the conversation chain was resolved by the
	// turn gate above (chat.model override → strong slot → refused) — the
	// engine build is pure from here; thinking levels clamp natively.
	// (Built once above the compaction gate; reused verbatim.)
	const engine = conversationEngine;
	// Provider-qualified stamp (model slots wave): matches the price table's
	// provider:id keys.
	const modelId = `${engine.model.provider}:${engine.model.id}`;
	// Tests inject a factory: the agent is stateless per turn, so each
	// request builds a fresh one off the record — the factory mirrors that
	// seam exactly. Wave B: the record IS the agent state (native messages;
	// the record's id field strips at the wire in toLlmMessages).
	// CROSS-STREAM SEAM (P2 reconciliation, 2026-09-19): `toolToggles`
	// rides the build opts as the user-level DELTA map (absent key =
	// enabled). The main-session query port is injected here, never in the
	// side-chat or background composition paths.
	if (isSubscriptionProvider(conversation.provider)) requestCycle = new SubscriptionRequestCycle({
		initialMessages: asAgentMessages(agentMessages),
		staged: stagedAutomatic ? asAgentMessages(appends) : undefined,
		foregroundOwed: !callPurpose.background,
		purpose: callPurpose,
		scopeCurrent: (scope) => connectionScopeCurrent(conversation.provider, scope),
		commitStaged: () => {
			stores.chatStore.saveMessages(chatId, merged, writeOptions);
			persistBaseCount = merged.length;
			noteSteersDurable(chatId, merged);
		},
		restoreAutomatic: (automaticIds, retainedIds) => restoreUncommittedAutomatic(chatId, constructed, automaticIds, retainedIds),
	});
	let pendingSideBudgetError: Error | undefined;
	const nativeAcp = nativeConversation;
	const nativeInputs = nativeAcp ? new NativeConfirmedInputs(agentMessages) : undefined;
	const nativeInputStart = () => {
		const savedCount = agentMessages.length - appends.length;
		// A deferred practice dismissal can append a synthetic conclude call.
		// Render its call in the handoff and keep the result with current input.
		const generatedCall = appends.findLastIndex(message => message.role === "assistant");
		// Retry/Continue already have their runnable input on disk. Keep the
		// restored tail, including its whole tool-result batch, in current input.
		const boundary = generatedCall >= 0 ? savedCount + generatedCall + 1
			: input.type === "retry" || input.type === "continue" ? agentMessages.findLastIndex(message => message.role === "assistant") + 1
			: savedCount;
		return agentMessages.slice(0, boundary).filter(message => (message as { role: string }).role !== "system").length;
	};
	const requiredBatch = nativeAcp ? nativeAnswerBatch(record.messages, input, appends) : undefined;
	const agentOpts: AgentBuildOptions = {
		pluginContributions,
		engine,
		callPurpose,
		requestCycle,
		...(nativeAcp ? {
			acpResume: {
				resume: stores.chatStore.getChat(chatId)?.antigravityResume,
				invalidateResume: () => stores.chatStore.saveAntigravityResume(chatId),
				historyHandoff: { inputStart: nativeInputStart(), requiredBatch },
			},
			onNativePromptDispatched: (messages) => {
				// Each actual ACP prompt admits its own snapshot, including
				// overlapping native steering prompts. A failed setup or local
				// context refusal must leave undelivered references pending.
				nativePromptAdmitted = true;
				nativeInputs?.notePrompt(messages);
				for (const message of messages) {
					const id = (message as LhMessage).id;
					if (tentativeSideIds.has(id)) admittedSideIds.add(id);
				}
			},
		} : {}),
		messages: asAgentMessages(agentMessages),
		validateContext: (messages, requestContext) => {
			// This is the SDK's ACTUAL request, after both prepared references
			// and already-drained steering have joined it. A pre-queue estimate
			// cannot authorize this combined payload.
			preparedSideIds = new Set(messages.map((message) => (message as LhMessage).id).filter((id) => tentativeSideIds.has(id)));
			const capacityFailure = capacityOn && !nativeAcp ? capacitySendFailure(messages as readonly LhMessage[], requestContext) : undefined;
			if (capacityFailure) providerEventNote(chatId, "turn", `capacity-report ${JSON.stringify(capacityFailure)}`);
			if (pendingSideBudgetError || capacityFailure || (preparedSideIds.size > 0 && !fitsSideContext(messages as readonly LhMessage[]))) {
				pendingSideBudgetError = capacityFailure
					? new Error(capacityOverloadMessage(capacityFailure))
					: pendingSideBudgetError ?? sideBudgetError();
				const rejected = new Set([...tentativeSideIds].filter((id) => !admittedSideIds.has(id)));
				// Only unadmitted reference entries are withdrawn from transient
				// loop state. No saved prefix, learner steer or completed tool is removed.
				constructed.state.messages = constructed.state.messages.filter((message) => !rejected.has((message as LhMessage).id));
				requestCycle?.rejectLocalRequest(rejected);
				throw pendingSideBudgetError;
			}
			// Native ACP confirms actual prompt dispatch separately. The
			// ordinary BYOK paths have no subscription admission gate.
			if (!requestCycle && !nativeAcp) admitSideContext();
		},
		contextUpdates: (messages) => {
			pendingSideBudgetError = undefined;
			const current = stores.chatStore.getChat(chatId);
			if (!current) return [];
			const saved = new Set(current.messages.map((message) => message.id));
			// Only unsaved null-detail SDK acknowledgements are placeholders;
			// real graded answers and legacy saved null results still resolve.
			const live = messages.filter((message) => message.role !== "toolResult" || message.isError || message.details !== null ||
				saved.has((message as LhMessage).id) || !(QUESTION_TOOLS as readonly string[]).includes(message.toolName)) as LhMessage[];
			if (hasUnresolvedQuestion(live)) return [];
			// Include the loop's already-injected entries, but don't fold saved
			// suffixes twice. Full disk history keeps the pre-compaction ledger.
			const pending = live.filter((message) => message.role === "custom" && message.customType === "side-question" && !saved.has(message.id));
			const history = [...current.messages, ...pending];
			const updates = sideConversationEntries({ messages: history, sideChats: sideContext.snapshot(chatId) });
			// No genuine matching native report yet: defer optional exchanges,
			// without blocking the learner's own native task or inventing a
			// catalogue capacity/host compaction target.
			if (updates.length && nativeAcp && nativeBudget([...live, ...updates]) === "unknown") return [];
			if (updates.length && !fitsSideContext([...live, ...updates])) {
				pendingSideBudgetError = sideBudgetError();
				return []; // no delivery watermark for exchanges the model cannot receive
			}
			for (const update of updates) tentativeSideIds.add(update.id);
			return asAgentMessages(updates);
		},
		onUsage: collectUsage,
		observationAnchor: turnUsageId,
		legacySystemPromptTokens: systemPromptTokens,
		legacyEstimateModel: estimateModel,
		toolToggles: effective.agent.tools,
		sessionMemory: savedSessionMemory,
		// Debug (owner, 2026-10-04): teacher/prober raw provider events under
		// LH_PROVIDER_EVENTS=1 (provider-events.ts); no-op otherwise.
		chatId,
		// The prompt-override switches (P2, 2026-09-19): same resolution
		// point as the tool delta — the agent layer composes the system
		// prompt fresh per turn, swapping in any enabled override segments.
		promptSwitches: effective.agent.prompts,
	};
	const isTeachSession = !record.kind || record.kind === "teach";
	const practiceBudgetMinutes = record.kind === "practice"
		? practiceMemberBudgetMinutes({
				activityRef: record.activityRef,
				messages: agentMessages,
				target: "next",
				fallbackMinutes: record.learningContext?.budgetMinutes,
			})
		: record.learningContext?.budgetMinutes;
	const dynamicNotes: string[] = [];
	const evidenceOptimized = recentEvidenceOptimizationEnabled();
	const scopeContext = buildTurnScopeContext(record, resolvedScope, {
		optimized: evidenceOptimized,
		messages: agentMessages,
		provider: engine.model.provider || conversation.provider,
		// Conservative lookup check: only the built-in agent path can confirm
		// the map readers (injected buildAgent factories and graph/narrow-scope
		// gates cannot), so anything unconfirmed falls back to full scope.
		canLookup: !buildAgent && graphToolsEnabled(effective) && !narrowScope,
	});
	if (scopeContext.manifest) {
		// Reuse the existing provider-event debug output (LH_PROVIDER_EVENTS=1);
		// the manifest contains only enums/numbers and no user content.
		providerEventNote(chatId, "turn", `scope-manifest ${JSON.stringify(scopeContext.manifest)}`);
	}
	const directPrerequisite = scopeContext.directPrerequisite;
	if (scopeContext.note) dynamicNotes.push(scopeContext.note);
	if (isTeachSession && !teaching) {
		const probeHint = buildProberDagCatHint(agentMessages, resolvedScope);
		if (probeHint) dynamicNotes.push(probeHint);
	} else if (isTeachSession && teaching) {
		// The pace gate (owner, 2026-12-12): the session's own override, then
		// the learner's global default — read fresh each turn.
		const pace = resolveTeachingPace(record.settings, effective.agent);
		dynamicNotes.push(buildTeachingPaceNote(pace));
	} else if (record.kind === "practice") {
		const budgetNote = practiceBudgetPromptNote(practiceBudgetMinutes);
		if (budgetNote) dynamicNotes.push(budgetNote);
		const allocatorHint = buildPracticeAllocatorHint(agentMessages, resolvedScope);
		if (allocatorHint) dynamicNotes.push(allocatorHint);
	}
	// Shared real recent evidence for all three conversation agents
	// (probing, teaching and practice). Course-scoped and excerpted; a
	// read failure never blocks the turn.
	if (isTeachSession || record.kind === "practice") {
		const legacyOptions: CollectRecentEvidenceOptions = {
			courseIdRestricted: narrowScope || effective.agent.tools?.query_sessions === false,
		};
		let evidenceOptions: CollectRecentEvidenceOptions = legacyOptions;
		if (evidenceOptimized) {
			try {
				let resolveNodeId: ((id: string) => string) | undefined;
				let focusTargetIds: string[] = [];
				let confusableNodeIds: string[] = [];
				if (scopeAllowsGraphRead(resolvedScope)) {
					const tombstones = readTombstonesSafe();
					resolveNodeId = (id: string) => resolveTombstoneChain(id, tombstones);
					focusTargetIds = extractCurrentEvidenceTargetIds(agentMessages, resolvedScope, record.kind, resolveNodeId);
					confusableNodeIds = confusableNodeIdsForTargets(focusTargetIds, resolvedScope, resolveNodeId);
				}
				evidenceOptions = {
					...legacyOptions,
					optimized: true,
					visibleMessages: evidenceVisibleMessagesForCurrentModel(engine.model.provider || conversation.provider, agentMessages),
					targetNodeIds: focusTargetIds,
					...(directPrerequisite ? { prerequisiteNodeIds: [directPrerequisite.id] } : {}),
					...(confusableNodeIds.length ? { confusableNodeIds } : {}),
					...(resolveNodeId ? { resolveNodeId } : {}),
				};
			} catch {
				evidenceOptions = { ...legacyOptions, optimized: false };
			}
		}
		try {
			const recentEvidence = await buildRecentEvidenceNote(
				{ ...record, messages: agentMessages },
				resolvedScope,
				evidenceOptions,
			);
			if (recentEvidence) dynamicNotes.push(recentEvidence);
		} catch {
			/* recent evidence is additive; never block a turn on it */
		}
	}
	if (dynamicNotes.length > 0) agentOpts.dynamicContextNote = dynamicNotes.join("\n\n---\n\n");
	const allowGraphTools = graphToolsEnabled(effective) && !narrowScope;
	const sidecarCtx: SidecarToolContext = allowGraphTools
		? {
				graph: {
					graphStore: stores.graphStore,
					epistemicStore: (stores as Partial<typeof stores>).epistemicStore,
					derivedIndex: (stores as Partial<typeof stores>).derivedIndex,
					scope: toolScope,
				},
				toolScope,
			}
		: { toolScope };
	// AGENT DISPATCH BRANCH: sidecar sessions (`code_defense`, `free_explore`)
	// and `practice` build their dedicated agents from turn 1; teaching
	// sessions split between prober and teacher across `probe_done`.
	// `buildAgent` stays honored across all kinds for deterministic tests.
	const constructed: TeachingAgent = buildAgent
		? buildAgent({ ...agentOpts, teaching })
		: record.kind === "code_defense"
			? createCodeDefenseAgent(sidecarCtx, agentOpts)
			: record.kind === "free_explore"
				? createFreeExploreAgent(sidecarCtx, agentOpts)
				: record.kind === "practice"
					? createPracticeAgent(
							{
								chatId,
								chatStore: stores.chatStore,
								// Scoped target validation: the allowed list is the session scope,
								// never the whole graph.
								graphNodes: () => scopedGraphNodesForSession(resolvedScope),
								graphChains: () => scopedGraphChainsForSession(resolvedScope),
								toolScope,
								budgetMinutes: practiceBudgetMinutes,
								// THE RARELY-NEEDED SET (owner round 10): research + pdf jobs
								// (same runner/gating as the teacher's — research honestly
								// absent when no engine is live) and the map readers behind
								// the SAME settings gate as the prober's.
								jobs: {
									chatId,
									jobStore: stores.jobStore,
									spawn: (job, input) => void jobRunner.runJob(job.id, input),
									searchAvailable,
								},
								labRunner: (stores as Partial<typeof stores>).labRunner,
								...(graphToolsEnabled(effective) ? { graph: { chatStore: stores.chatStore, graphStore: stores.graphStore, scope: toolScope } } : {}),
							},
							agentOpts,
						)
					: teaching
						? createTeacherAgent(
								{
									chatId,
									chatStore: stores.chatStore,
									jobStore: stores.jobStore,
									spawn: (job, input) => void jobRunner.runJob(job.id, input),
									// The registry drop's signal (2026-09-20): no live engine
									// = no research tool in the teacher's registry.
									searchAvailable,
									toolScope,
									...(allowGraphTools
										? {
												graph: {
													graphStore: stores.graphStore,
													epistemicStore: (stores as Partial<typeof stores>).epistemicStore,
													derivedIndex: (stores as Partial<typeof stores>).derivedIndex,
													scope: toolScope,
												},
											}
										: {}),
								},
								agentOpts,
							)
						: createProberAgent(
								{
									chatId,
									chatStore: stores.chatStore,
									deliver: (steer) => void deliverJobResult(steer),
									// Fix wave (2026-09-20): the prober carries research + pdf
									// dispatch (owner ruling — phase-omnipresent), so its ctx
									// needs the same job wiring as the teacher's.
									jobStore: stores.jobStore,
									spawn: (job, input) => void jobRunner.runJob(job.id, input),
									searchAvailable,
									toolScope,
									// The map reader (wave 7): the prober reads the learner's
									// knowledge graph through tools when the gate opens —
									// graph master switch AND the agent.graphTools toggle.
									...(allowGraphTools ? { graphStore: stores.graphStore } : {}),
								},
								agentOpts,
							);

	// A test-injected agent gets no usage collector (tests assert the
	// transcript, not the money channel); when it's ours, usage flows through
	// the factory's subscription (wired above via onUsage).
	try {
		// THE TURN AS A BACKGROUND OBJECT (owner ruling, 2026-09-25):
		// runPiTurn executes decoupled from this response — the POST stream
		// is just the FIRST subscriber (a view). A client disconnect can no
		// longer abort the turn; the remote kill is the abort channel, and
		// late views reattach via GET /api/chats/[id]/stream.
		// Wave C (owner correction, 2026-09-26 — steering): register the live
		// agent BEFORE runPiTurn — the loop's start steering-poll drains the
		// queue SYNCHRONOUSLY inside that call, so a later registration would
		// miss it. Registration also steers any pending registry markers into
		// this run: a marker parked behind a just-answered quiz rides THIS
		// run's first LLM call (the native replacement for continuation
		// coalescing). Settlement still cannot beat the flow below: it needs
		// a streamed response, which never happens inside the constructor.
		registerLiveAgent(chatId, constructed, input.type !== "steers" && input.type !== "continue",
			input.type === "steers" ? new Set(appends.map((message) => message.id)) : undefined);
		// Debug recorder run marker (owner, 2026-10-04): correlates the
		// JSONL event stream with the record's turns; no-op unless
		// LH_PROVIDER_EVENTS=1.
		providerEventNote(chatId, "turn", `run start (base: ${agentMessages.length} messages)`);
		let stampedThisTurn: readonly LhMessage[] = [];
		const handle = runPiTurn({
			agent: constructed,
			requestCycle,
			// The next-turn SDK hook covers internal calls. The steering poll
			// supplies the same fresh cargo on the first/recovery call, with
			// normal lifecycle events and no extra provider request.
			beforeCycle: () => {
				for (const message of agentOpts.contextUpdates!(constructed.state.messages)) constructed.steer(message);
			},
			// The coalescing window seam (COMPACTION LAW, 2026-10-09): tests
			// tighten it via LH_UPDATE_FLUSH_MS; production rides the 100ms
			// default in ui-stream.
			...(process.env.LH_UPDATE_FLUSH_MS ? { updateFlushMs: Number(process.env.LH_UPDATE_FLUSH_MS) } : {}),
			// THE LACAN FIX (2026-10-04): seed the uniquifier with every
			// tool-call id the record already holds — a provider that resets
			// ids per response (DeepSeek) then gets fresh unique ids for this
			// turn's calls at the wire boundary, on the wire, in the record,
			// and in the next turn's context alike.
			usedToolCallIds: new Set(collectToolCallIds(merged)),
			// Stream-level failures are provider/transport internals — masked,
			// like the SDK defaults. Tool-input validation messages never
			// route through here: they ride the error-result path and reach the
			// transcript directly (the retry context the model saw).
			onError: (error) => {
				if (conversation.provider === "chatgpt") return chatGPTStreamError(String(error));
				if (isSubscriptionProvider(conversation.provider)) return nativeSubscriptionError(conversation.provider, String(error));
				console.error(`[chat ${chatId}] turn error:`, error);
				return "An error occurred.";
			},
			onSettleError: settlementErrorText,
			onSettleFailure: (error, reportedErrorText) => {
				if (preparation && !preparation.isCurrent()) return;
				let nativeFailures;
				if (nativeAcp) {
					void closeLiveAcpSession(chatId);
					try { stores.chatStore.saveAntigravityResume(chatId); }
					catch (cacheError) { console.error("Could not invalidate Antigravity resume cache", cacheError); }
					nativeFailures = error instanceof NativePoseSettlementError ? error.nativeFailures : markUnsynchronizedNativePose(stores.chatStore, chatId, stampedThisTurn).nativeFailures;
				}
				// POST only acknowledges acceptance; the submitter may attach
				// after this turn has already failed and left the registry.
				rememberTurnFailure(chatId, reportedErrorText ?? settlementErrorText(error), nativeFailures);
				try { applyParkedDismissal(stores.chatStore, chatId, writeOptions); }
				catch (dismissalError) { console.error(`[chat ${chatId}] parked dismissal failed:`, dismissalError); }
				finally {
					releaseOwnership();
					unregisterLiveAgent(chatId);
					try { syncActiveProblemLock(chatId, stores.chatStore.getChat(chatId)?.messages ?? []); } catch { /* ignore */ }
				}
				// The canonical save may have succeeded before later bookkeeping
				// threw. Reconcile against actual durability, never replay input
				// merely because usage/extraction/other settlement work failed.
				const persisted = stores.chatStore.getChat(chatId)?.messages ?? [];
				reconcileUserSteers(chatId, persisted);
				settleSteers(chatId, persisted, true, constructed);
			},
			onFinish: (turnMessages, isAborted) => {
				if (preparation && !preparation.isCurrent()) return;
				// Wave B: append only messages past the temporary agent prefix.
				// Retry's saved record still includes its earlier failed attempts.
				// Unadmitted reference entries cannot become delivery watermarks
				// merely because a local/provider refusal settled the running turn.
				const admittedMessages = turnMessages.filter((message) => {
					const id = (message as LhMessage).id;
					if (tentativeSideIds.has(id) && !admittedSideIds.has(id)) return false;
					// If native steering never dispatched, leave its live registry
					// entry pending rather than stamping it into the saved record.
					return nativeInputs?.retain(message) ?? true;
				});
				const stamped = persistTurn(stores.chatStore, chatId, persistBaseCount, admittedMessages, isAborted, writeOptions);
				stampedThisTurn = stamped;
				noteSteersDurable(chatId, stores.chatStore.getChat(chatId)?.messages ?? stamped);
				// usage log append (idempotent per turn id) — the stats bar
				// refolds this on the client after the turn settles. The
				// provenance message is the turn's FIRST new assistant message.
				const response = stamped.find((m) => (m as { role?: string }).role === "assistant");
				if (response && steps.length > 0) {
					stores.chatStore.appendTurnUsage(chatId, {
						id: turnUsageId,
						messageId: response.id,
						at: new Date().toISOString(),
						model: modelId,
						steps,
					}, writeOptions);
				}
				// GRAPH GATE (settings-storage wave, 2026-09-19): the write channel —
				// extraction, its auditor — dies with the master switch.
				// PRACTICE & SIDECARS: only teaching sessions trigger automatic
				// extraction; practice, code_defense, and free_explore never do.
				if ((!requestCycle || requestCycle.dispatched) && (!record.kind || record.kind === "teach") && extractionEnabled(effective.graph)) {
					// Fresh per-turn read of the graph section's chunk budget
					// (extraction-UX redesign, 2026-09-24): the trigger compares
					// against it and the pipeline's batches share it.
					triggerExtraction(stores, extraction, chatId, effective.graph.extractionChunkTokens);
				}
				// PARKED DISMISSAL (owner, 2026-10-04): a dismissal that arrived
				// mid-turn was parked by the dismiss route (202); now that
				// persistTurn has landed the turn's messages, apply it against
				// real truth — BEFORE endTurn, so "turn-settled" guarantees a
				// subsequent fetch reads the dismissal already in the record
				// (the same ordering law as persistTurn itself).
				applyParkedDismissal(stores.chatStore, chatId, writeOptions);
				// A warm ACP session is only a cache of the canonical transcript.
				// Publish its verified identity after every durable settlement write
				// and before relinquishing turn ownership.
				if (nativeAcp) {
					settleNativeResume(stores.chatStore, chatId, { modelId: engine.model.id, thinkingLevel: engine.level ?? "off" }, isAborted, stamped);
				}
				const latestMessages = stores.chatStore.getChat(chatId)?.messages ?? stamped;
				syncActiveProblemLock(chatId, latestMessages);
				if ((stores as Partial<typeof stores>).epistemicStore && (!requestCycle || requestCycle.dispatched)) {
					void syncChatEpistemicEvents(
						{
							chatStore: stores.chatStore,
							graphStore: stores.graphStore,
							epistemicStore: (stores as Partial<typeof stores>).epistemicStore,
							derivedIndex: (stores as Partial<typeof stores>).derivedIndex,
						},
						chatId,
					).catch((err) => {
						console.error(`[chat ${chatId}] epistemic sync failed:`, err);
					});
				}
				// Any helper activity after the last model call stays pending;
				// settlement never injects it behind the agent's context.
				// LAST: a poller that sees not-in-flight must read an already-persisted
				// record — endTurn only after persistTurn has done its job.
				releaseOwnership();
				// Wave C steer settlement: the live agent is dead (no more
				// followUp handoffs) - reconcile the steer registry against
				// what this run actually persisted (in-run injections
				// resolve; stranded markers return to pending), then let
				// the pump take any stragglers down the idle wake.
				unregisterLiveAgent(chatId);
				settleSteers(chatId, stamped, false, constructed);
				// Composer steers (2026-10-03): delivered ids dropped, stranded
				// ones stay parked for the chat's next run (the registry is the
				// stranding safety net — the agent's undrained copy died above).
				reconcileUserSteers(chatId, stamped);
				// THE SETTLE KICK (owner round 14): the turn settled — if the
				// projection is now over threshold, the summary starts in the
				// background, INSIDE the learner's reading/answering pause
				// (question/problem poses end runs, so this moment is always a
				// between-runs window). The next turn's ensureCompacted gate
				// awaits whatever this leaves running; a lost engine or a
				// beneath-threshold record is a silent no-op. Skipped under
				// tests (the extraction precedent — scripted chats are
				// fixtures; the service itself is pinned directly).
				if (process.env.NODE_ENV !== "test" && !pendingSideBudgetError && (!requestCycle || requestCycle.dispatched))
					kickCompaction(() => {
						const fresh = effectiveSettings();
						const spec = resolveConversationSpec(stores.chatStore.getChat(chatId)?.settings, fresh.models.strong);
						if (!spec || spec.provider === ANTIGRAVITY_PROVIDER || !connectionBackgroundAllowed(spec.provider)) return null;
						let kickEngine: PiEngine;
						try { kickEngine = piEngineForSpec(spec, true, undefined, retentionForSlot("strong")); } catch { return null; }
						const kickModelId = `${kickEngine.model.provider}:${kickEngine.model.id}`;
						const freshRecord = stores.chatStore.getChat(chatId);
						if (!freshRecord) return null;
						const kickCapacityOn = contextCapacityEnabled();
						const kickMaxTokens = kickEngine.model.maxTokens;
						const kickReserve = Math.min(
							COMPACTION_RESERVE_TOKENS,
							typeof kickMaxTokens === "number" && Number.isFinite(kickMaxTokens) && kickMaxTokens > 0
								? kickMaxTokens
								: COMPACTION_RESERVE_TOKENS,
						);
						const kickCatalogWindow = catalogContextLimits().get(kickModelId);
						const kickWindow = kickCapacityOn && spec.provider === CLAUDE_CODE_PROVIDER
							? sideContextWindow(freshRecord.messages, kickEngine.model, kickCatalogWindow, false)
							: kickCatalogWindow;
						return {
							chatStore: stores.chatStore,
							engine: kickEngine,
							canStart: () => !isTurnRunning(chatId) && connectionBackgroundAllowed(spec.provider),
							modelId: kickModelId,
							kind: compactionPromptKind(freshRecord.kind, freshRecord.messages),
							includeReasoning: fresh.compaction.includeReasoning,
							enableCapacity: kickCapacityOn,
							configuredThresholdTokens: fresh.compaction?.thresholdTokens,
							contextWindowTokens: kickWindow,
							reserveTokens: kickReserve,
							thresholdTokens: kickCapacityOn
								? effectiveThresholdTokens(fresh.compaction?.thresholdTokens, kickWindow, kickReserve)
								: effectiveThresholdTokens(fresh.compaction?.thresholdTokens, kickCatalogWindow),
							systemPromptTokens: Math.ceil(composeInstructions(freshRecord.kind === "practice" ? "practice" : "teacher",
								undefined, fresh.agent.tools[QUERY_SESSIONS_TOOL] !== false).length / 4),
						};
					}, chatId);
			},
		});
		// The turn is now a live background object: register it so any view
		// can reattach (GET /api/chats/[id]/stream) or remotely abort it
		// (POST /api/activity/abort, kind "turn"). Registration after the
		// runPiTurn call is race-free: the agent loop only ticks in later
		// microtasks, so settle (and thus unregister) cannot beat us here.
		if (preparation) preparation.handoff(handle);
		else registerTurn(chatId, handle);
		handedOff = true;
		// CONNECTION DIET B (owner, 2026-10-10 — the parallel-session freeze
		// postmortem): the POST no longer holds the turn's SSE stream open for
		// its whole duration. It acknowledges acceptance and CLOSES; the
		// submitter attaches through GET /api/chats/[id]/stream — the same
		// universal reattach wire a returning visitor uses. The browser's
		// 6-connections-per-origin pool is the scarce resource. A graded
		// submission is the explicit exception: its POST stays open through
		// grading and the canonical save, then closes before teacher output. The
		// turn itself is a server-side process (ruling 2026-09-25) — it never
		// needed this connection, only a view did.
		if (stagedAutomatic && requestCycle && !(await requestCycle.admission)) return Response.json({ error: "Automatic follow-up remains deferred in its queue." }, { status: 403 });
		return Response.json({ ok: true });
	} catch (err) {
		console.error(`[chat ${chatId}] turn failed to start:`, err);
		if (preparation && inputSaved) {
			// The answer and outcome are already durable. Report the later
			// teacher failure through the existing retained stream notice.
			rememberTurnFailure(chatId, "Failed to start the turn");
			return Response.json({ ok: true });
		}
		return Response.json({ error: "Failed to start the turn" }, { status: 500 });
	}
	} catch (err) {
		if (preparation && inputSaved) {
			console.error(`[chat ${chatId}] accepted answer continuation failed:`, err);
			rememberTurnFailure(chatId, "Failed to start the turn");
			return Response.json({ ok: true });
		}
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		if (preparation?.signal.aborted) {
			return Response.json({ error: preparation.signal.reason instanceof Error ? preparation.signal.reason.message : "Question unavailable" }, { status: 409 });
		}
		if (turnClaimed) {
			console.error(`[chat ${chatId}] turn failed to start:`, err);
			return Response.json({ error: "Failed to start the turn" }, { status: 500 });
		}
		throw err;
	} finally {
		if (turnClaimed && !handedOff) {
			try {
				if (!preparation || preparation.isCurrent()) applyParkedDismissal(stores.chatStore, chatId, writeOptions);
			} catch (err) { console.error(`[chat ${chatId}] parked dismissal failed:`, err); }
			finally {
				if (!preparation || preparation.isCurrent()) unregisterLiveAgent(chatId);
				releaseOwnership();
				try { syncActiveProblemLock(chatId, stores.chatStore.getChat(chatId)?.messages ?? []); } catch { /* ignore */ }
			}
		}
	}
}
