import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import { getGraph } from "../../core/graph.ts";
import type {
	ChatStore,
	DerivedIndexPort,
	EpistemicStore,
	GraphStore,
	HypergraphStore,
} from "../../core/ports.ts";
import type {
	CrossScopeEdge,
	DerivedNodeState,
	GraphChain,
	GraphNode,
	RecurringErrorEntry,
	ScopedGraphNode,
	TombstoneEntry,
} from "../../core/contracts.ts";
import { resolveTombstoneChain, upgradeLegacyGraphNode } from "../../core/hypergraph/index.ts";
import { replayEpistemicState } from "../../core/epistemic/replay.ts";
import { filterNodesForToolScope, toolScopeAllowsNode, type ToolScope } from "../../core/session-scope.ts";

export interface DtudyGraphToolContextShape {
	chatStore: ChatStore;
	graphStore: GraphStore;
	scope?: ToolScope;
}

function filterForScope<T extends { id: string }>(
	items: ReadonlyArray<T>,
	scope: ToolScope | undefined,
): T[] {
	return filterNodesForToolScope(items, scope);
}

/** Read-only GraphStore facade restricted to the current scope BEFORE any
 *  candidate generation, ranking, pagination, cache or model serialization.
 *  Unscoped free workflows keep the original store untouched. */
function scopedGraphStoreForTools(
	store: GraphStore,
	scope: ToolScope | undefined,
	tombstones: ReadonlyArray<TombstoneEntry>,
): GraphStore {
	if (!scope || scope.allowedNodeIds === null) return store;
	const allowed = (id: string) => Boolean(scope.graphReadable && scope.allowedNodeIds!.has(id));
	const nodeAllowed = (line: GraphNode) => allowed(resolveTombstoneChain(line.id, tombstones));
	const chainAllowed = (line: GraphChain) =>
		allowed(resolveTombstoneChain(line.conclusion, tombstones)) &&
		line.premises.every((p) => allowed(resolveTombstoneChain(p, tombstones)));
	const stripProvenance = <T extends { provenance?: Array<{ chatId: string; messageId: string }> }>(line: T): T => ({
		...line,
		...(line.provenance
			? { provenance: line.provenance.filter((pt) => pt.chatId === scope.chatId) }
			: {}),
	});
	const empty = () => [];
	const facade: GraphStore = {
		appendNode: () => { throw new Error("Scoped graph facade is read-only"); },
		readNodes: () => (scope.graphReadable ? store.readNodes().filter(nodeAllowed).map(stripProvenance) : empty()),
		appendChain: () => { throw new Error("Scoped graph facade is read-only"); },
		readChains: () => (scope.graphReadable ? store.readChains().filter(chainAllowed).map(stripProvenance) : empty()),
		appendCheckpoint: () => { throw new Error("Scoped graph facade is read-only"); },
		readCheckpoints: () => (scope.graphReadable ? store.readCheckpoints() : empty()),
		appendCoverage: () => { throw new Error("Scoped graph facade is read-only"); },
		readCoverage: () => (scope.graphReadable ? store.readCoverage() : empty()),
		upsertSource: () => { throw new Error("Scoped graph facade is read-only"); },
		readSources: () => (scope.graphReadable ? store.readSources() : empty()),
		deleteSources: () => 0,
		appendSourceUsage: () => { throw new Error("Scoped graph facade is read-only"); },
		readPositions: () => (scope.graphReadable ? store.readPositions() : {}),
		writePositions: () => { throw new Error("Scoped graph facade is read-only"); },
		rewriteLedgers: () => { throw new Error("Scoped graph facade is read-only"); },
	};
	const withHypergraph = facade as GraphStore & Partial<HypergraphStore>;
	if ("readScopedNodes" in store && typeof (store as HypergraphStore).readScopedNodes === "function") {
		withHypergraph.readScopedNodes = () =>
			scope.graphReadable
				? (store as HypergraphStore)
						.readScopedNodes()
						.filter((node) => allowed(resolveTombstoneChain(node.id, tombstones)))
						.map(stripProvenance)
				: [];
	}
	withHypergraph.readCrossEdges = () =>
		scope.graphReadable && "readCrossEdges" in store && typeof (store as HypergraphStore).readCrossEdges === "function"
			? (store as HypergraphStore)
					.readCrossEdges()
					.filter(
						(edge) =>
							allowed(resolveTombstoneChain(edge.fromNodeId, tombstones)) &&
							allowed(resolveTombstoneChain(edge.toNodeId, tombstones)),
					)
			: [];
	withHypergraph.readTombstones = () => [...tombstones];
	return withHypergraph;
}

/** Scope-filtered read-only GraphStore facade for prober map tools. */
export function dtudyProberGraphDeps(ctx: DtudyGraphToolContextShape) {
	if (ctx.scope && !ctx.scope.graphReadable) return undefined;
	return dtudyAuditorGraphDeps(ctx);
}

/** Scope-filtered read-only GraphStore facade for auditor candidate tools. */
export function dtudyAuditorGraphDeps(ctx: DtudyGraphToolContextShape) {
	return {
		chatStore: ctx.chatStore,
		graphStore: scopedGraphStoreForTools(
			ctx.graphStore,
			ctx.scope,
			readTombstonesSafe(ctx.graphStore),
		),
	};
}

/** Scope-filtered node list for candidate search. */
export function dtudyFilterForScope<T extends { id: string }>(
	items: ReadonlyArray<T>,
	scope: ToolScope | undefined,
): T[] {
	return filterForScope(items, scope);
}

// ─── teacher controlled read-only graph tools & sidecar candidate promotion ──

export interface TeacherGraphToolContext {
	graphStore: HypergraphStore | GraphStore;
	epistemicStore?: EpistemicStore;
	derivedIndex?: DerivedIndexPort;
	/** Uniform session scope; absent preserves free/sidecar behavior. */
	scope?: ToolScope;
}

function readCrossEdgesSafe(store: HypergraphStore | GraphStore): CrossScopeEdge[] {
	if ("readCrossEdges" in store && typeof store.readCrossEdges === "function") {
		return store.readCrossEdges();
	}
	return [];
}

function readTombstonesSafe(store: HypergraphStore | GraphStore): TombstoneEntry[] {
	if (store && "readTombstones" in store && typeof store.readTombstones === "function") {
		return store.readTombstones();
	}
	return [];
}

function readScopedNodesSafe(store: HypergraphStore | GraphStore): ScopedGraphNode[] {
	if ("readScopedNodes" in store && typeof store.readScopedNodes === "function") {
		return store.readScopedNodes();
	}
	return getGraph(store).nodes.map((node) => upgradeLegacyGraphNode(node));
}

async function resolveNodeStatesForIds(
	ctx: TeacherGraphToolContext,
	nodeIds: ReadonlyArray<string>,
	tombstones: ReadonlyArray<TombstoneEntry>,
	crossEdges: ReadonlyArray<CrossScopeEdge>,
): Promise<Map<string, DerivedNodeState>> {
	if (ctx.derivedIndex) {
		const cached = await ctx.derivedIndex.getCachedNodeStates(
			nodeIds.length > 0 ? nodeIds : undefined,
			ctx.scope?.courseId,
		);
		const map = new Map<string, DerivedNodeState>();
		for (const [id, st] of Object.entries(cached)) {
			map.set(id, st);
		}
		if (map.size > 0 || !ctx.epistemicStore) return map;
	}
	if (ctx.epistemicStore) {
		return replayEpistemicState(
			ctx.epistemicStore.readEvents(),
			tombstones,
			crossEdges,
			Date.now(),
			ctx.scope?.courseId
				? { courseId: ctx.scope.courseId }
				: ctx.scope?.allowedNodeIds !== null && ctx.scope?.allowedNodeIds !== undefined
					? { allowedNodeIds: ctx.scope.allowedNodeIds }
					: {},
		);
	}
	return new Map<string, DerivedNodeState>();
}

function isConsolidatedAnchor(state: DerivedNodeState | undefined): boolean {
	if (!state) return false;
	if (state.schedulingPolicy === "dormant") return false;
	if (state.grounding === "multiply_grounded") return true;
	if (state.grounding === "derived_once" && (state.tier >= 2 || state.fsrs.stability >= 3)) {
		return true;
	}
	return state.tier >= 2 && state.fsrs.stability >= 1;
}

function collectPrerequisiteIds(
	targetId: string,
	chains: ReadonlyArray<{ premises: string[]; conclusion: string }>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): string[] {
	const incomingByConclusion = new Map<string, string[]>();
	for (const chain of chains) {
		const conclusionId = resolveTombstoneChain(chain.conclusion, tombstones);
		const list = incomingByConclusion.get(conclusionId) ?? [];
		for (const p of chain.premises) {
			const premiseId = resolveTombstoneChain(p, tombstones);
			if (premiseId !== conclusionId && !list.includes(premiseId)) {
				list.push(premiseId);
			}
		}
		incomingByConclusion.set(conclusionId, list);
	}

	const visited = new Set<string>([targetId]);
	const prereqs: string[] = [];
	const queue: string[] = [targetId];
	let head = 0;
	while (head < queue.length) {
		const cur = queue[head++]!;
		for (const pId of incomingByConclusion.get(cur) ?? []) {
			if (visited.has(pId)) continue;
			visited.add(pId);
			prereqs.push(pId);
			queue.push(pId);
		}
	}
	return prereqs;
}

function collectDirectPrerequisiteIds(
	targetId: string,
	chains: ReadonlyArray<{ premises: string[]; conclusion: string }>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): string[] {
	const out: string[] = [];
	for (const chain of chains) {
		if (resolveTombstoneChain(chain.conclusion, tombstones) !== targetId) continue;
		for (const premise of chain.premises) {
			const id = resolveTombstoneChain(premise, tombstones);
			if (id !== targetId && !out.includes(id)) out.push(id);
		}
	}
	return out;
}

const queryLearnerAnchorsInput = Type.Object({
	nodeId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional target proposition ID whose consolidated isomorphic_to anchors should be returned.",
		}),
	),
	query: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional text filter matched against anchor node name, canonicalKey, or statement.",
		}),
	),
	courseId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional courseId filter on the anchor node.",
		}),
	),
});

const queryMisconceptionHistoryInput = Type.Object({
	nodeId: Type.String({
		minLength: 1,
		description: "Target proposition ID to inspect for active misconceptions and recurring error patterns.",
	}),
	includePrerequisites: Type.Optional(
		Type.Boolean({
			description: "Default true — also include active misconceptions on upstream prerequisite nodes.",
		}),
	),
});

/**
 * Controlled read-only graph tools for Teacher / sidecar sessions:
 *  - `query_learner_anchors`: returns ONLY consolidated `isomorphic_to` cross-course anchors
 *  - `query_misconception_history`: inspects target + prerequisite misconception & error history
 */
export function teacherGraphTools(ctx: TeacherGraphToolContext): Record<string, AgentTool<any>> {
	return {
		query_learner_anchors: {
			name: "query_learner_anchors",
			label: "query_learner_anchors",
			description:
				"Query the learner's consolidated cross-course analogy anchors connected via `isomorphic_to` edges. " +
				"Only already-consolidated propositions are returned so you never analogize from unmastered material.",
			parameters: queryLearnerAnchorsInput,
			execute: serverExecute("query_learner_anchors", queryLearnerAnchorsInput, async (input): Promise<string> => {
				if (ctx.scope && (ctx.scope.courseBound || ctx.scope.allowedNodeIds !== null || !ctx.scope.graphReadable)) {
					return "No consolidated cross-course anchors are available within this session's scope.";
				}
				const tombstones = readTombstonesSafe(ctx.graphStore);
				const crossEdges = readCrossEdgesSafe(ctx.graphStore);
				const isoEdges = crossEdges.filter((edge) => edge.kind === "isomorphic_to");
				if (isoEdges.length === 0) {
					return "No isomorphic_to cross-course anchors exist in the knowledge graph yet.";
				}

				const nodes = readScopedNodesSafe(ctx.graphStore);
				const nodeById = new Map<string, ScopedGraphNode>();
				for (const node of nodes) {
					const activeId = resolveTombstoneChain(node.id, tombstones);
					if (!nodeById.has(activeId) || node.id === activeId) {
						nodeById.set(activeId, node);
					}
				}

				const targetId = input.nodeId ? resolveTombstoneChain(input.nodeId, tombstones) : undefined;
				const candidateAnchorPairs: Array<{ peerId: string; fromId: string; edge: CrossScopeEdge }> = [];
				for (const edge of isoEdges) {
					const fromId = resolveTombstoneChain(edge.fromNodeId, tombstones);
					const toId = resolveTombstoneChain(edge.toNodeId, tombstones);
					if (fromId === toId) continue;
					if (targetId) {
						if (fromId === targetId) candidateAnchorPairs.push({ peerId: toId, fromId, edge });
						else if (toId === targetId) candidateAnchorPairs.push({ peerId: fromId, fromId: toId, edge });
					} else {
						candidateAnchorPairs.push({ peerId: fromId, fromId: toId, edge });
						candidateAnchorPairs.push({ peerId: toId, fromId, edge });
					}
				}

				const peerIds = [...new Set(candidateAnchorPairs.map((pair) => pair.peerId))];
				const states = await resolveNodeStatesForIds(ctx, peerIds, tombstones, crossEdges);

				const needle = input.query?.trim().toLowerCase();
				const seenPeers = new Set<string>();
				const lines: string[] = [];

				for (const pair of candidateAnchorPairs) {
					if (seenPeers.has(pair.peerId)) continue;
					const peerState = states.get(pair.peerId);
					if (!isConsolidatedAnchor(peerState)) continue;
					const peerNode = nodeById.get(pair.peerId);
					if (!peerNode) continue;
					if (input.courseId && !peerNode.courseIds.includes(input.courseId)) continue;
					if (
						needle &&
						!peerNode.name.toLowerCase().includes(needle) &&
						!peerNode.canonicalKey.toLowerCase().includes(needle) &&
						!peerNode.statement.toLowerCase().includes(needle)
					) {
						continue;
					}
					seenPeers.add(pair.peerId);
					const mapping = pair.edge.mappingSpec?.length
						? ` | mapping: ${pair.edge.mappingSpec.map((m) => `${m.fromRole}<->${m.toRole}`).join(", ")}`
						: "";
					lines.push(
						`- [${peerNode.id}] ${peerNode.name} (bearer: ${peerNode.bearer.entity}, courses: ${peerNode.courseIds.join(", ") || "none"}, tier=${peerState!.tier}, stability=${peerState!.fsrs.stability.toFixed(1)}d)${mapping}\n  statement: ${peerNode.statement}`,
					);
				}

				if (lines.length === 0) {
					return "No consolidated isomorphic_to anchors matched the query.";
				}
				return `${lines.length} consolidated isomorphic_to anchor(s):\n${lines.join("\n")}`;
			}),
		},

		query_misconception_history: {
			name: "query_misconception_history",
			label: "query_misconception_history",
			description:
				"Inspect active misconceptions, confusable-neighbor warnings, and recurring error patterns for a target node and its prerequisite nodes.",
			parameters: queryMisconceptionHistoryInput,
			execute: serverExecute("query_misconception_history", queryMisconceptionHistoryInput, async (input): Promise<string> => {
				const tombstones = readTombstonesSafe(ctx.graphStore);
				const targetId = resolveTombstoneChain(input.nodeId, tombstones);
				if (ctx.scope && !toolScopeAllowsNode(ctx.scope, targetId)) {
					return "Target is outside this session's scope.";
				}
				const allCrossEdges = readCrossEdgesSafe(ctx.graphStore);
				const scoped = ctx.scope && ctx.scope.allowedNodeIds !== null;
				const crossEdges = scoped
					? allCrossEdges.filter(
							(edge) =>
								toolScopeAllowsNode(ctx.scope, resolveTombstoneChain(edge.fromNodeId, tombstones)) &&
								toolScopeAllowsNode(ctx.scope, resolveTombstoneChain(edge.toNodeId, tombstones)),
						)
					: allCrossEdges;
				const chains = ctx.graphStore.readChains().filter((chain) =>
					chain.premises.every((p) => !scoped || toolScopeAllowsNode(ctx.scope, resolveTombstoneChain(p, tombstones))) &&
					(!scoped || toolScopeAllowsNode(ctx.scope, resolveTombstoneChain(chain.conclusion, tombstones))),
				);
				const prereqIds =
					input.includePrerequisites === false
						? []
						: scoped
							? collectDirectPrerequisiteIds(targetId, chains, tombstones).slice(0, 1)
							: collectPrerequisiteIds(targetId, chains, tombstones);
				const inspectIds = [targetId, ...prereqIds];

				const nodes = readScopedNodesSafe(ctx.graphStore).filter((n) =>
					toolScopeAllowsNode(ctx.scope, resolveTombstoneChain(n.id, tombstones)),
				);
				const nodeById = new Map(nodes.map((n) => [resolveTombstoneChain(n.id, tombstones), n]));
				const states = await resolveNodeStatesForIds(ctx, inspectIds, tombstones, crossEdges);
				const recurringErrors: RecurringErrorEntry[] = (ctx.epistemicStore?.readRecurringErrors() ?? []).filter(
					(err) => !scoped || !err.nodeId || inspectIds.includes(resolveTombstoneChain(err.nodeId, tombstones)),
				);

				const lines: string[] = [];
				for (const id of inspectIds) {
					const st = states.get(id);
					const misconceptions = st?.activeMisconceptions ?? [];
					const nodeRecurring = recurringErrors.filter(
						(err) => err.nodeId && resolveTombstoneChain(err.nodeId, tombstones) === id,
					);
					const confusables = crossEdges.filter((edge) => {
						if (edge.kind !== "confusable_with" && edge.kind !== "homonym_conflict") return false;
						const a = resolveTombstoneChain(edge.fromNodeId, tombstones);
						const b = resolveTombstoneChain(edge.toNodeId, tombstones);
						return a === id || b === id;
					});
					if (misconceptions.length === 0 && nodeRecurring.length === 0 && confusables.length === 0) {
						continue;
					}
					const node = nodeById.get(id);
					const roleTag = id === targetId ? "target" : "prerequisite";
					const parts: string[] = [];
					if (misconceptions.length > 0) parts.push(`activeMisconceptions=[${misconceptions.join(", ")}]`);
					if (nodeRecurring.length > 0) {
						parts.push(
							`recurringErrors=[${nodeRecurring.map((e) => `${e.pattern}(x${e.count})`).join(", ")}]`,
						);
					}
					if (confusables.length > 0) {
						parts.push(
							`confusables=[${confusables.map((c) => c.separatingFeature ?? c.kind).join("; ")}]`,
						);
					}
					lines.push(`- [${id}] (${roleTag}) ${node?.name ?? id}: ${parts.join(" | ")}`);
				}

				if (lines.length === 0) {
					return `No active misconceptions or recurring error patterns recorded for ${targetId}${prereqIds.length ? ` or its ${prereqIds.length} prerequisite(s)` : ""}.`;
				}
				return `Misconception history for ${targetId} (${inspectIds.length} node(s) checked):\n${lines.join("\n")}`;
			}),
		},
	};
}

export interface PromoteCandidatesContext {
	onPropose?: (candidates: ReadonlyArray<SessionCandidateProposal>) => void;
}

export interface SessionCandidateProposal {
	canonicalKey: string;
	name: string;
	statement: string;
	bearerEntity?: string;
	regime?: string[];
	kliType?: "fact" | "procedure" | "principle" | "strategy";
	reason?: string;
}

const promoteSessionCandidatesInput = Type.Object({
	candidates: Type.Array(
		Type.Object({
			canonicalKey: Type.String({ minLength: 1, description: "English lowercase snake_case canonical key." }),
			name: Type.String({ minLength: 1, description: "Standard English short title." }),
			statement: Type.String({ minLength: 1, description: "Self-contained English proposition statement." }),
			bearerEntity: Type.Optional(Type.String({ minLength: 1 })),
			regime: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
			kliType: Type.Optional(
				Type.Union([
					Type.Literal("fact"),
					Type.Literal("procedure"),
					Type.Literal("principle"),
					Type.Literal("strategy"),
				]),
			),
			reason: Type.Optional(Type.String()),
		}),
		{
			minItems: 1,
			maxItems: 3,
			description: "1–3 English-First candidate propositions proposed for learner confirmation at session end.",
		},
	),
});

/**
 * Sidecar-only tool (`free_explore` / `code_defense`): proposes 1–3 candidate
 * propositions for explicit learner confirmation without mutating the graph
 * or pushing into Today Queue mid-session (§7.3).
 */
export function promoteSessionCandidatesTool(
	ctx: PromoteCandidatesContext = {},
): AgentTool<typeof promoteSessionCandidatesInput> {
	return {
		name: "promote_session_candidates",
		label: "promote_session_candidates",
		description:
			"Propose 1–3 candidate propositions discovered during this sidecar session for explicit learner confirmation before entering the persistent knowledge graph or Today Queue.",
		parameters: promoteSessionCandidatesInput,
		execute: serverExecute("promote_session_candidates", promoteSessionCandidatesInput, async ({ candidates }) => {
			ctx.onPropose?.(candidates);
			return {
				text: `Proposed ${candidates.length} candidate proposition(s) for learner confirmation: ${candidates.map((c) => c.canonicalKey).join(", ")}.`,
				details: { ok: true, pendingConfirmation: true, candidates },
			};
		}),
	};
}
