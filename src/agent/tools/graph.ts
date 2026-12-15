import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import { getGraph, graphSessionIndex, graphSessionPropositions } from "../../core/graph.ts";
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
import { createPropositionCandidateSearch, propositionCandidateBatch, type CandidateBatch, type CandidateProposition, type CandidateRequest } from "../../core/proposition-candidates.ts";
import { filterNodesForToolScope, toolScopeAllowsNode, type ToolScope } from "../../core/session-scope.ts";

/**
 * THE PROBER'S GRAPH TOOLS (wave 7, owner-locked 2026-09-23): context
 * injection is dead — zero configuration beyond chat models. The prober
 * reads the learner's persistent knowledge map through two tools instead,
 * replacing the old injected block with on-demand eyes.
 *
 * Names + levels + dating ONLY — no statement text, no session contents
 * (owner ruling: the map's ORGANIZATION is the prober's business, its
 * prose is not). The data comes from Platform's pure core seams
 * (graphSessionIndex / graphSessionPropositions) over the same ports the
 * snapshot reads, so the prober and the learner's graph view can never
 * disagree.
 *
 * Registered on the prober ONLY when the settings gate opens
 * (graphToolsEnabled — the graph master switch AND the agent.graphTools
 * toggle); the composition root decides, the factory just receives the
 * store (absent = the gate is closed, no map tools — tests drive this).
 */

/** What the graph tools close over: the stores the session views read. */
export interface GraphToolContext {
	chatStore: ChatStore;
	graphStore: GraphStore;
	/** Optional uniform session scope; absent preserves free workflows. */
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

const listSessionsInput = Type.Object({});

const listPropositionsInput = Type.Object({
	session: Type.String({
		minLength: 1,
		description: "The session's id exactly as list_sessions reported it (a chat id or a notes source id)",
	}),
});

export function proberGraphTools(ctx: GraphToolContext): Record<string, AgentTool<any>> {
	if (ctx.scope && !ctx.scope.graphReadable) return {};
	const tombstones = ctx.graphStore ? readTombstonesSafe(ctx.graphStore) : [];
	const deps = {
		chatStore: ctx.chatStore,
		graphStore: scopedGraphStoreForTools(ctx.graphStore, ctx.scope, tombstones),
	};
	return {
		list_sessions: {
			name: "list_sessions",
			label: "list_sessions",
			description:
				"List the sessions of the learner's persistent knowledge graph — every chat or imported-notes file that ever contributed a proposition, most recent first. The map is organized into birth-session clusters (propositions grouped by the session they were first learned in), and session names are those clusters' labels. " +
				"Each line: the session's name, kind (chat/file), how many propositions were born in it, its dates, and its id — use that id with list_propositions. " +
				"Reading this first shows what he has already covered and when, before you probe anything.",
			parameters: listSessionsInput,
			execute: serverExecute("list_sessions", listSessionsInput, async (): Promise<string> => {
				const sessions = graphSessionIndex(deps);
				if (sessions.length === 0) return "The knowledge graph is empty — no session has contributed propositions yet.";
				const lines = sessions.map((s, i) =>
					`${i + 1}. ${s.name} (${s.kind}, ${s.propositions} proposition${s.propositions === 1 ? "" : "s"}, ` +
					`born ${s.createdAt ?? "unknown date"}${s.updatedAt ? `, last active ${s.updatedAt}` : ""}) — id: ${s.id}`,
				);
				return `${sessions.length} session(s) in the knowledge graph, most recent first:\n${lines.join("\n")}`;
			}),
		},
		list_propositions: {
			name: "list_propositions",
			label: "list_propositions",
			description:
				"List the propositions BORN in one knowledge-graph session — what was covered there. " +
				"Names only — no statement text, no session contents (owner ruling 2026-09-23: the map's ORGANIZATION is your business, its prose is not).",
			parameters: listPropositionsInput,
			execute: serverExecute("list_propositions", listPropositionsInput, async ({ session }): Promise<string> => {
				const propositions = graphSessionPropositions(deps, session);
				if (propositions.length === 0) {
					return `No propositions born in session "${session}". Call list_sessions for the current ids.`;
				}
				const lines = propositions.map((p) => `- ${p.name}`);
				return `${propositions.length} proposition(s) covered in this session:\n${lines.join("\n")}`;
			}),
		},
	};
}

// ─── the auditor's graph tools (2026-09-27 relink) ───────────────────────────

/**
 * THE AUDITOR'S TOOLSET — the extraction auditor explores the graph to
 * place new propositions instead of receiving it injected (owner ruling
 * 2026-09-27: a full-graph dump bloats context as the graph grows; the
 * auditor looks up identity candidates itself). Auditor-specific
 * versions, deliberately different from the prober's:
 *
 *   find_candidates   batched, ranked lexical lookup using the proposed
 *                     findings themselves; five candidates per finding,
 *                     explicit pagination, full statements and matched
 *                     aliases, deduplicated within the returned batch.
 *   list_sessions     the birth-session index, no timestamps.
 *   list_propositions full proposition text (optional exploration fallback).
 *
 * No timestamps anywhere: identity work needs content, not chronology.
 * Read-only, pure core seams, same ports the snapshot reads.
 */

export interface AuditorCandidateBatch {
	matches: Array<{ propositionId: string; candidateIds: string[]; nextCursor: string | null }>;
	candidates: CandidateBatch["candidates"];
}

interface CandidateLookup {
	id: string;
	hints?: readonly string[];
	cursor?: string;
}

/** Prepare the first page in code, and keep all continuations bound to this
 * audit's immutable queries. A new search cannot accidentally inherit an old
 * offset. Tokens are opaque, per-audit and stable when a request is repeated;
 * none of this suppresses previously returned records. */
export function prepareAuditorReview(ctx: GraphToolContext, propositions: readonly CandidateProposition[] = []): {
	initialCandidates: AuditorCandidateBatch;
	tools: Record<string, AgentTool<any>>;
} {
	const scopedStore = scopedGraphStoreForTools(
		ctx.graphStore,
		ctx.scope,
		readTombstonesSafe(ctx.graphStore),
	);
	const deps = { chatStore: ctx.chatStore, graphStore: scopedStore };
	const findInput = Type.Object({
		propositions: Type.Array(Type.Object({
			id: Type.String({ minLength: 1, description: "An id from the proposed findings. Its name, statement and aliases are searched automatically." }),
			hints: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
				description: "Optional alternative words or phrases to add to the search. Plain text, not glob patterns.",
			})),
			cursor: Type.Optional(Type.String({ minLength: 1, description: "Continue a previous query with its nextCursor. Do not supply hints with a cursor; its query is already fixed. Omit cursor to start a new search at its first page." })),
		}, { additionalProperties: false }), { minItems: 1, description: "Look up only findings needing a specific additional search. Include each id once." }),
	}, { additionalProperties: false });
	let search: ReturnType<typeof createPropositionCandidateSearch> | undefined;
	const continuations = new Map<string, CandidateRequest>();
	const tokens = new Map<string, string>();
	function lookup(requests: readonly CandidateLookup[]): AuditorCandidateBatch {
		const queries = requests.map((request): CandidateRequest => {
			if (request.cursor === undefined) return { id: request.id, hints: request.hints ? [...request.hints] : undefined };
			if (request.hints !== undefined) throw new Error("A continuation already fixes its query. Omit hints, or omit cursor to start a new search.");
			const query = continuations.get(request.cursor);
			if (!query || query.id !== request.id) throw new Error("Unknown cursor for this finding and audit. Start a fresh lookup without cursor.");
			return query;
		});
		search ??= createPropositionCandidateSearch(filterForScope(getGraph(deps.graphStore).nodes, ctx.scope));
		const batch = propositionCandidateBatch(search, propositions, queries);
		return {
			matches: batch.matches.map((match, index) => {
				let nextCursor: string | null = null;
				if (match.nextOffset !== null) {
					const query = { ...queries[index]!, offset: match.nextOffset };
					const key = JSON.stringify([query.id, query.hints ?? [], query.offset]);
					nextCursor = tokens.get(key) ?? randomUUID();
					tokens.set(key, nextCursor);
					continuations.set(nextCursor, query);
				}
				return { propositionId: match.propositionId, candidateIds: match.candidateIds, nextCursor };
			}),
			candidates: batch.candidates,
		};
	}
	const initialCandidates = lookup([...new Set(propositions.map((proposition) => proposition.id))].map((id) => ({ id })));
	const tools: Record<string, AgentTool<any>> = {
		find_candidates: {
			name: "find_candidates",
			label: "find_candidates",
			description:
				"Find existing proposition candidates for a batch of proposed ids, using their full text and optional hints. " +
				"Ranks word overlap across names, statements and aliases, not exact phrases or glob patterns. " +
				"The first page is already in your input. A new search returns five ranked candidates; nextCursor continues that exact query. " +
				"Each candidate's full statement and relevant matched aliases appear once in candidates; matches lists its ids per finding. " +
				"An unmatched finding can remain new; a continuation is an option, not a requirement to keep searching. " +
				"There is no cross-call suppression: repeating a request returns its full page again.",
			parameters: findInput,
			execute: serverExecute("find_candidates", findInput, async (input) => lookup(input.propositions)),
		},
		list_sessions: {
			name: "list_sessions",
			label: "list_sessions",
			description:
				"List the knowledge graph's birth sessions — every chat or imported-notes file that ever contributed a proposition. " +
				"Each line: name, kind, proposition count, id. Use the id with list_propositions to see what a session covered.",
			parameters: Type.Object({}),
			execute: serverExecute("list_sessions", Type.Object({}), async (): Promise<string> => {
				const sessions = graphSessionIndex(deps);
				if (sessions.length === 0) return "The knowledge graph is empty — no session has contributed propositions yet.";
				const lines = sessions.map((s, i) => `${i + 1}. ${s.name} (${s.kind}, ${s.propositions} proposition${s.propositions === 1 ? "" : "s"}) — id: ${s.id}`);
				return `${sessions.length} session(s):\n${lines.join("\n")}`;
			}),
		},
		list_propositions: {
			name: "list_propositions",
			label: "list_propositions",
			description:
				"List the propositions BORN in one session, with FULL statement text — the content-level view for identity work " +
				"(deciding whether a new proposition is really one of these).",
			parameters: listPropositionsInput,
			execute: serverExecute("list_propositions", listPropositionsInput, async ({ session }): Promise<string> => {
				const propositions = graphSessionPropositions(deps, session);
				if (propositions.length === 0) return `No propositions born in session "${session}". Call list_sessions for the current ids.`;
				const nodes = new Map(getGraph(deps.graphStore).nodes.map((n) => [n.id, n]));
				const lines = propositions.map((p) => {
					const node = nodes.get(p.nodeId);
					return `- ${p.nodeId} :: ${p.name}\n  statement: ${node?.statement ?? "(unknown)"}`;
				});
				return `${propositions.length} proposition(s) born in this session:\n${lines.join("\n")}`;
			}),
		},
	};
	return { initialCandidates, tools };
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
