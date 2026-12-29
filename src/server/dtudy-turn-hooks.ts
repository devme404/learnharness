/**
 * Dtudy turn-preparation and post-turn-settlement seam for chat-handler.
 *
 * Owns the Dtudy-specific turn hooks (scope resolution, dynamic context
 * notes, practice budget, DAG-CAT/allocation hints, recent evidence,
 * sidecar agent dispatch, epistemic sync and active-problem locks) so the
 * upstream chat-handler stays a thin composition root.
 */

import { practiceBudgetPromptNote, practiceMemberBudgetMinutes } from "../core/learning-activity.ts";
import { measureRequestFootprint, type RequestFootprintContext } from "../core/request-footprint.ts";
import { COMPACTION_RESERVE_TOKENS } from "../core/compaction.ts";
import {
	capacityOverloadMessage,
	capacityReportFromPlan,
	contextCapacityEnabled,
	estimateCapacityTokens,
	planContextCapacity,
	resolveCapacityLimits,
	type CapacityReport,
} from "../core/context-capacity.ts";
import { activeProblemOf, hasProbeDone, type LhMessage } from "../core/native-messages.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { type ChatRecord, type CrossScopeEdge, type DerivedNodeState, type ErrorKind, type GraphNode, type ScopedGraphNode, type TombstoneEntry } from "../core/contracts.ts";
import { QUESTION_TOOLS } from "../core/pending.ts";
import type { TeachingPace } from "../core/settings.ts";
import { graphToolsEnabled, resolveTeachingPace } from "../core/settings-resolution.ts";
import type { EffectiveSettings } from "../core/settings-resolution.ts";
import { rankProbeCandidates, type DagCatEdge } from "../core/prober/dag-cat.ts";
import { allocateQuestionType, QUESTION_TYPE_CATALOG } from "../core/assessment/allocator.ts";
import { createInitialDerivedNodeState, replayEpistemicState } from "../core/epistemic/replay.ts";
import { upgradeLegacyGraphNode } from "../core/hypergraph/projection.ts";
import { collectRetiredNodeIds, resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import { type ResolvedSessionScope, type ToolScope, resolveSessionScope, toolScopeFromResolved } from "../core/session-scope.ts";
import { createCodeDefenseAgent, createFreeExploreAgent, type AgentBuildOptions, type AgentKind } from "../agent/teacher-agent.ts";
import type { SidecarToolContext } from "../agent/tools.ts";
import type { PiEngine } from "../agent/models.ts";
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
import { syncChatEpistemicEvents } from "./epistemic-sync.ts";
import { buildRecentEvidenceNote, recentEvidenceOptimizationEnabled, type CollectRecentEvidenceOptions } from "./recent-evidence.ts";
import { buildTurnScopeContext, evidenceVisibleMessagesForCurrentModel, scopeAllowsGraphRead } from "./turn-context.ts";
import { sideContextWindow } from "./side-context-budget.ts";
import { catalogContextLimits } from "./model-catalog.ts";
import { effectiveThresholdTokens, getCapacityReport } from "./compaction.ts";
import type { TurnInput } from "../core/input-events.ts";

export { scopedGraphChainsForSession, scopedGraphNodesForSession };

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

// ─── chat-handler hook surface ───────────────────────────────────────────────

export async function validateSessionMaterial(record: ChatRecord): Promise<boolean> {
	return (await checkChatMaterial(record))?.valid !== false;
}

function maxTokenReserve(value: unknown): number {
	return Math.min(
		COMPACTION_RESERVE_TOKENS,
		typeof value === "number" && Number.isFinite(value) && value > 0 ? value : COMPACTION_RESERVE_TOKENS,
	);
}

export function turnThresholdTokens(
	settingTokens: number | undefined,
	contextWindow: number | undefined,
	provider: string,
	model: PiEngine["model"],
	retry: boolean,
	messages: readonly LhMessage[],
): number {
	const capacityOn = contextCapacityEnabled();
	if (!capacityOn) return effectiveThresholdTokens(settingTokens, contextWindow);
	const capacityWindow = provider === CLAUDE_CODE_PROVIDER
		? sideContextWindow(messages, model, contextWindow, retry)
		: contextWindow;
	return effectiveThresholdTokens(settingTokens, capacityWindow, maxTokenReserve(model.maxTokens));
}

export function sideContextReserve(model: PiEngine["model"]): number {
	if (contextCapacityEnabled()) return maxTokenReserve(model.maxTokens);
	return Math.min(COMPACTION_RESERVE_TOKENS, model.maxTokens);
}

export function bindCapacitySendFailure(options: {
	chatId: string;
	input: TurnInput;
	provider: string;
	model: PiEngine["model"];
	estimateModel?: PiEngine["model"];
	configuredThresholdTokens?: number;
	contextWindow: number | undefined;
	nativeConversation: boolean;
}): (messages: readonly LhMessage[], requestContext?: RequestFootprintContext) => CapacityReport | undefined {
	return (messages, requestContext) => {
		if (!contextCapacityEnabled() || options.nativeConversation) return undefined;
		const live = messages.filter((message) => (message as { role: string }).role !== "system");
		const saved = (options.provider === CLAUDE_CODE_PROVIDER || options.provider === ANTIGRAVITY_PROVIDER)
			? stores.chatStore.getChat(options.chatId)?.messages ?? []
			: [];
		const savedIds = new Set(saved.map((message) => message.id));
		const reportHistory = saved.length ? [...saved, ...live.filter((message) => !savedIds.has(message.id))] : live;
		const window = sideContextWindow(reportHistory, options.model, options.contextWindow, options.input.type === "retry");
		const reserveTokens = maxTokenReserve(options.model.maxTokens);
		const limits = resolveCapacityLimits({
			configuredThresholdTokens: options.configuredThresholdTokens,
			contextWindowTokens: window,
			reserveTokens,
			modelMaxTokens: options.model.maxTokens,
		});
		if (limits.hardCapacityTokens === null) return undefined;
		const footprint = measureRequestFootprint(
			requestContext ?? { messages: messages as unknown as RequestFootprintContext["messages"] },
		);
		const nonMessageTokens =
			footprint.system.estimatedTokens + footprint.tools.estimatedTokens +
			footprint.scope.estimatedTokens + footprint.evidence.estimatedTokens;
		const liveEstimate = estimateCapacityTokens(live, 0, options.estimateModel);
		const fullEstimateTokens = liveEstimate.usageAnchored
			? Math.max(liveEstimate.totalTokens, footprint.total.estimatedTokens)
			: Math.max(footprint.total.estimatedTokens, liveEstimate.totalTokens + nonMessageTokens);
		if (fullEstimateTokens <= limits.hardCapacityTokens) return undefined;
		const plan = planContextCapacity({
			messages: live,
			projectedMessages: live,
			systemPromptTokens: nonMessageTokens,
			configuredThresholdTokens: options.configuredThresholdTokens,
			contextWindowTokens: window,
			reserveTokens,
			modelMaxTokens: options.model.maxTokens,
			model: options.estimateModel,
		});
		const report = capacityReportFromPlan(plan, {
			status: "overload",
			unresolvedReasons: ["actual-send-exceeds-hard-capacity"],
		});
		report.estimatedTokensBefore = fullEstimateTokens;
		providerEventNote(options.chatId, "turn", `capacity-report ${JSON.stringify(report)}`);
		return report;
	};
}

export function capacityOverloadError(report: CapacityReport): Error {
	return new Error(capacityOverloadMessage(report));
}

export function capacityOverloadResponse(chatId: string): Response | undefined {
	if (!contextCapacityEnabled()) return undefined;
	const report = getCapacityReport(chatId);
	if (report?.status !== "overload") return undefined;
	providerEventNote(chatId, "turn", `capacity-report ${JSON.stringify(report)}`);
	return Response.json(capacityOverloadEnvelope(report), { status: 413 });
}

export function compactionPromptKindForChat(kind: ChatRecord["kind"], messages: readonly LhMessage[]): "teach" | "practice" | "probe" {
	return compactionPromptKind(kind, messages);
}

export function compactionCapacityOptions(
	record: ChatRecord,
	contextWindow: number | undefined,
	provider: string,
	model: PiEngine["model"],
	configuredThresholdTokens: number | undefined,
	retry: boolean,
): {
	enableCapacity: boolean;
	configuredThresholdTokens: number | undefined;
	contextWindowTokens: number | undefined;
	reserveTokens: number;
	scopeNote: string | undefined;
} {
	const capacityOn = contextCapacityEnabled();
	const reserveTokens = maxTokenReserve(model.maxTokens);
	const capacityWindow = capacityOn && provider === CLAUDE_CODE_PROVIDER
		? sideContextWindow(record.messages, model, contextWindow, retry)
		: contextWindow;
	return {
		enableCapacity: capacityOn,
		configuredThresholdTokens,
		contextWindowTokens: capacityWindow,
		reserveTokens,
		scopeNote: effectiveSettings().graph.enabled
			? buildDynamicScopeNote(record, resolveChatScope(record), { includeHelper: false })
			: undefined,
	};
}

export function kickCompactionCapacity(
	configuredThresholdTokens: number | undefined,
	model: PiEngine["model"],
	kickModelId: string,
	provider: string,
	messages: readonly LhMessage[],
): {
	enableCapacity: boolean;
	configuredThresholdTokens: number | undefined;
	contextWindowTokens: number | undefined;
	reserveTokens: number;
	thresholdTokens: number;
} {
	const capacityOn = contextCapacityEnabled();
	const reserveTokens = maxTokenReserve(model.maxTokens);
	const catalogWindow = catalogContextLimits().get(kickModelId);
	const window = capacityOn && provider === CLAUDE_CODE_PROVIDER
		? sideContextWindow(messages, model, catalogWindow, false)
		: catalogWindow;
	return {
		enableCapacity: capacityOn,
		configuredThresholdTokens,
		contextWindowTokens: window,
		reserveTokens,
		thresholdTokens: capacityOn
			? effectiveThresholdTokens(configuredThresholdTokens, window, reserveTokens)
			: effectiveThresholdTokens(configuredThresholdTokens, catalogWindow),
	};
}

export async function resolveTurnScope(record: ChatRecord): Promise<{
	resolvedScope: ResolvedSessionScope;
	toolScope: ToolScope;
	narrowScope: boolean;
}> {
	const resolvedScope = !effectiveSettings().graph.enabled && !record.learningContext
		? resolveSessionScope({ record, graph: { nodes: [], chains: [] }, curriculum: { courses: [], chapters: [] }, tombstones: [] })
		: await resolveActiveChatScope(record);
	const toolScope = toolScopeFromResolved(resolvedScope);
	const narrowScope = resolvedScope.status === "restricted" || resolvedScope.source === "material";
	return { resolvedScope, toolScope, narrowScope };
}

export function registerTurnLock(chatId: string, messages: readonly LhMessage[]): void {
	activeLockRegistry.registerTurn(chatId);
	syncActiveProblemLock(chatId, messages);
}

export function releaseTurnLock(chatId: string): void {
	activeLockRegistry.unregisterTurn(chatId);
	try { syncActiveProblemLock(chatId, stores.chatStore.getChat(chatId)?.messages ?? []); } catch { /* ignore */ }
}

export function autoReopenIfCompleted(chatId: string, record: ChatRecord, freshSubmission: boolean): void {
	if (freshSubmission && record.completedAt) stores.chatStore.setChatCompleted(chatId, null);
}

export function onInputPersisted(
	chatId: string,
	messages: readonly LhMessage[],
	record: ChatRecord,
	freshSubmission: boolean,
): void {
	syncActiveProblemLock(chatId, messages);
	autoReopenIfCompleted(chatId, record, freshSubmission);
}

export async function applyDynamicContext(
	agentOpts: AgentBuildOptions,
	options: {
		chatId: string;
		record: ChatRecord;
		agentMessages: readonly LhMessage[];
		resolvedScope: ResolvedSessionScope;
		narrowScope: boolean;
		effective: EffectiveSettings;
		engine: PiEngine;
		provider: string;
		hasBuildAgent: boolean;
		teaching: boolean;
		turnUsageId: string;
		systemPromptTokens: number;
		estimateModel?: PiEngine["model"];
	},
): Promise<void> {
	const { chatId, record, agentMessages, resolvedScope, narrowScope, effective, engine, provider, teaching } = options;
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
		provider: engine.model.provider || provider,
		canLookup: !options.hasBuildAgent && graphToolsEnabled(effective) && !narrowScope,
	});
	if (scopeContext.manifest) {
		providerEventNote(chatId, "turn", `scope-manifest ${JSON.stringify(scopeContext.manifest)}`);
	}
	const directPrerequisite = scopeContext.directPrerequisite;
	if (scopeContext.note) dynamicNotes.push(scopeContext.note);
	if (isTeachSession && !teaching) {
		const probeHint = buildProberDagCatHint(agentMessages, resolvedScope);
		if (probeHint) dynamicNotes.push(probeHint);
	} else if (isTeachSession && teaching) {
		const pace = resolveTeachingPace(record.settings, effective.agent);
		dynamicNotes.push(buildTeachingPaceNote(pace));
	} else if (record.kind === "practice") {
		const budgetNote = practiceBudgetPromptNote(practiceBudgetMinutes);
		if (budgetNote) dynamicNotes.push(budgetNote);
		const allocatorHint = buildPracticeAllocatorHint(agentMessages, resolvedScope);
		if (allocatorHint) dynamicNotes.push(allocatorHint);
	}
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
					visibleMessages: evidenceVisibleMessagesForCurrentModel(engine.model.provider || provider, agentMessages),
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
				{ ...record, messages: [...agentMessages] },
				resolvedScope,
				evidenceOptions,
			);
			if (recentEvidence) dynamicNotes.push(recentEvidence);
		} catch {
			/* recent evidence is additive; never block a turn on it */
		}
	}
	if (dynamicNotes.length > 0) agentOpts.dynamicContextNote = dynamicNotes.join("\n\n---\n\n");
	agentOpts.observationAnchor = options.turnUsageId;
	agentOpts.legacySystemPromptTokens = options.systemPromptTokens;
	agentOpts.legacyEstimateModel = options.estimateModel;
}

export function practiceBudgetMinutes(record: ChatRecord, messages: readonly LhMessage[]): number | undefined {
	return record.kind === "practice"
		? practiceMemberBudgetMinutes({
				activityRef: record.activityRef,
				messages,
				target: "next",
				fallbackMinutes: record.learningContext?.budgetMinutes,
			})
		: record.learningContext?.budgetMinutes;
}

export function agentScopeContext(
	effective: EffectiveSettings,
	resolvedScope: ResolvedSessionScope,
	toolScope: ToolScope,
): { allowGraphTools: boolean; sidecarCtx: SidecarToolContext } {
	const narrowScope = resolvedScope.status === "restricted" || resolvedScope.source === "material";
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
	return { allowGraphTools, sidecarCtx };
}

export function createSidecarAgent(
	kind: "code_defense" | "free_explore",
	sidecarCtx: SidecarToolContext,
	agentOpts: AgentBuildOptions,
) {
	return kind === "code_defense"
		? createCodeDefenseAgent(sidecarCtx, agentOpts)
		: createFreeExploreAgent(sidecarCtx, agentOpts);
}

export function teacherAgentScope(toolScope: ToolScope, allowGraphTools: boolean) {
	return {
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
	};
}

export function proberAgentScope(toolScope: ToolScope, allowGraphTools: boolean) {
	return {
		toolScope,
		...(allowGraphTools ? { graphStore: stores.graphStore } : {}),
	};
}

export function afterSettle(chatId: string, dispatched: boolean, stamped: readonly LhMessage[]): void {
	const latestMessages = stores.chatStore.getChat(chatId)?.messages ?? stamped;
	syncActiveProblemLock(chatId, latestMessages);
	if ((stores as Partial<typeof stores>).epistemicStore && dispatched) {
		void syncChatEpistemicEvents(
			{
				chatStore: stores.chatStore,
				graphStore: stores.graphStore,
				epistemicStore: (stores as Partial<typeof stores>).epistemicStore,
				derivedIndex: (stores as Partial<typeof stores>).derivedIndex,
				curriculumStore: stores.curriculumStore,
			},
			chatId,
		).catch((err) => {
			console.error(`[chat ${chatId}] epistemic sync failed:`, err);
		});
	}
}
