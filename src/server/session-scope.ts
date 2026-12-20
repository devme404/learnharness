/**
 * Server composition for the pure session-scope derivation.
 *
 * Loads the current graph/curriculum snapshots, verifies an immutable material
 * snapshot against the same controlled resolver used at creation, and builds
 * the per-turn dynamic scope note (goal, allowed material/nodes, current step,
 * optional one-hop prerequisite). No module-global active course/session.
 */

import type {
  ChatRecord,
  CrossScopeEdge,
  DerivedNodeState,
  GraphChain,
  ScopedGraphNode,
  TombstoneEntry,
} from "../core/contracts.ts";
import type { CourseScope, NaturalChapter } from "../core/contracts/curriculum.ts";
import {
  buildSessionScopePrompt,
  resolveSessionScope,
  type ResolvedSessionScope,
  type SessionScopeGraphInput,
} from "../core/session-scope.ts";
import { upgradeLegacyGraphNode } from "../core/hypergraph/projection.ts";
import { resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import {
  activeProblemOf,
  danglingQuestionOf,
  hasProbeDone,
  type LhMessage,
} from "../core/native-messages.ts";
import { replayEpistemicState } from "../core/epistemic/replay.ts";
import {
  courseNodeIdSet,
  courseScopedCrossEdges,
} from "../core/epistemic/course-scope.ts";
import { stores } from "./stores.ts";
import { MaterialError, resolveMaterialSelection } from "./course-materials.ts";

export interface ChatScopeDeps {
  graphStore?: typeof stores.graphStore;
  curriculumStore?: typeof stores.curriculumStore;
  epistemicStore?: typeof stores.epistemicStore;
}

function readScopedNodes(graphStore: ChatScopeDeps["graphStore"] = stores.graphStore): ScopedGraphNode[] {
  const gs = graphStore as unknown as {
    readScopedNodes?: () => ScopedGraphNode[];
    readNodes: () => Array<Parameters<typeof upgradeLegacyGraphNode>[0]>;
  };
  if (typeof gs.readScopedNodes === "function") return gs.readScopedNodes();
  return gs.readNodes().map((node) => upgradeLegacyGraphNode(node));
}

function readTombstones(graphStore: ChatScopeDeps["graphStore"] = stores.graphStore): TombstoneEntry[] {
  const gs = graphStore as unknown as { readTombstones?: () => TombstoneEntry[] };
  return typeof gs.readTombstones === "function" ? gs.readTombstones() : [];
}

export function resolveChatScope(
  record: Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext">,
  overrides: { materialCheck?: { valid: boolean; reason?: string }; deps?: ChatScopeDeps } = {},
): ResolvedSessionScope {
  const graphStore = overrides.deps?.graphStore ?? stores.graphStore;
  const curriculumStore = overrides.deps?.curriculumStore ?? stores.curriculumStore;
  const snapshot = curriculumStore.readCourses();
  const input: SessionScopeGraphInput = {
    nodes: readScopedNodes(graphStore),
    chains: graphStore.readChains(),
  };
  return resolveSessionScope({
    record,
    graph: input,
    curriculum: { courses: snapshot.courses, chapters: snapshot.chapters },
    tombstones: readTombstones(graphStore),
    ...(overrides.materialCheck ? { materialCheck: overrides.materialCheck } : {}),
  });
}

/** Re-read the selected source (bounded, single source) for a material chat. */
export async function checkChatMaterial(
  record: Pick<ChatRecord, "learningContext">,
): Promise<{ valid: boolean; reason?: string } | undefined> {
  const context = record.learningContext;
  if (!context?.material || !context.courseId) return undefined;
  try {
    await resolveMaterialSelection(context.courseId, context.material);
    return { valid: true };
  } catch (err) {
    if (err instanceof MaterialError) {
      return {
        valid: false,
        reason:
          err.code === "material_changed"
            ? "The source changed after this passage was selected"
            : err.message,
      };
    }
    return { valid: false, reason: "The selected material could not be verified" };
  }
}

/** Async scope resolution: material sessions re-check their immutable snapshot. */
export async function resolveActiveChatScope(
  record: Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext">,
  deps?: ChatScopeDeps,
): Promise<ResolvedSessionScope> {
  const materialCheck = await checkChatMaterial(record);
  return resolveChatScope(record, { ...(materialCheck ? { materialCheck } : {}), ...(deps ? { deps } : {}) });
}

/** Human-readable label for the chat header (uses the same scope derivation). */
export function chatScopeLabel(
  record: Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext">,
): { label?: string; restricted: boolean; reason?: string } {
  const scope = resolveChatScope(record);
  return {
    ...(scope.label ? { label: scope.label } : {}),
    restricted: scope.status === "restricted",
    ...(scope.restrictedReason ? { reason: scope.restrictedReason } : {}),
  };
}

/** Current teaching step derived from the persisted transcript/plan tree. */
export function currentTeachingStep(record: Pick<ChatRecord, "messages" | "tree">): string | undefined {
  const active = activeProblemOf(record.messages);
  if (active) return "practice problem is active; wait for the learner's submission";
  const pending = danglingQuestionOf(record.messages);
  if (pending) return `waiting for the learner's answer to ${pending.tool}`;
  const messages = record.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j]!;
      if (block.type !== "toolCall" || (block.name !== "quiz" && block.name !== "explain")) continue;
      const nodeId = (block.arguments as { nodeId?: unknown } | null | undefined)?.nodeId;
      if (typeof nodeId === "string" && nodeId.trim()) {
        const title = record.tree?.nodes.find((node) => node.id === nodeId)?.title;
        return title ? `checking plan node "${title}" (${nodeId})` : `checking plan node ${nodeId}`;
      }
    }
  }
  if (!hasProbeDone(messages as readonly LhMessage[])) {
    return "probing the learner's starting point within this scope";
  }
  if (record.tree?.nodes.length) {
    return `teaching the plan's next step within this scope (${record.tree.nodes.length} node(s))`;
  }
  return "teaching the session goal";
}

interface ScopedGraphReadCache {
	tombstones(): TombstoneEntry[];
	nodes(): ScopedGraphNode[];
	chapters(): NaturalChapter[];
	chains(): GraphChain[];
	crossEdges(): CrossScopeEdge[];
	reads(): number;
}

function createScopedGraphReadCache(deps?: ChatScopeDeps): ScopedGraphReadCache {
	const graphStore = deps?.graphStore ?? stores.graphStore;
	const curriculumStore = deps?.curriculumStore ?? stores.curriculumStore;
	let cachedTombstones: TombstoneEntry[] | undefined;
	let cachedNodes: ScopedGraphNode[] | undefined;
	let cachedChapters: NaturalChapter[] | undefined;
	let cachedChains: GraphChain[] | undefined;
	let cachedCrossEdges: CrossScopeEdge[] | undefined;
	let readCount = 0;
	return {
		tombstones() {
			if (cachedTombstones === undefined) {
				const hasReader = typeof (graphStore as { readTombstones?: unknown }).readTombstones === "function";
				if (hasReader) readCount++;
				cachedTombstones = readTombstones(graphStore);
			}
			return cachedTombstones;
		},
		nodes() {
			if (cachedNodes === undefined) {
				readCount++;
				cachedNodes = readScopedNodes(graphStore);
			}
			return cachedNodes;
		},
		chapters() {
			if (cachedChapters === undefined) {
				try {
					cachedChapters = curriculumStore.readCourses().chapters;
				} catch {
					// An unreadable curriculum leaves node.courseIds as the only evidence.
					cachedChapters = [];
				}
			}
			return cachedChapters;
		},
		chains() {
			if (cachedChains === undefined) {
				readCount++;
				cachedChains = graphStore.readChains();
			}
			return cachedChains;
		},
		crossEdges() {
			if (cachedCrossEdges === undefined) {
				const store = graphStore as { readCrossEdges?: () => CrossScopeEdge[] };
				if (typeof store.readCrossEdges === "function") {
					readCount++;
					cachedCrossEdges = store.readCrossEdges();
				} else cachedCrossEdges = [];
			}
			return cachedCrossEdges;
		},
		reads: () => readCount,
	};
}

function deriveDirectPrerequisite(
	scope: ResolvedSessionScope,
	record: Pick<ChatRecord, "messages">,
	cache: ScopedGraphReadCache,
	deps?: ChatScopeDeps,
): { id: string; name: string; statement: string } | undefined {
	if (scope.status !== "active" || !scope.graphReadable || scope.source === "material" || !scope.courseId) return undefined;
	if (!scope.allowedNodeIds || scope.allowedNodeIds.size === 0) return undefined;
	const tombstones = cache.tombstones();
	const nodes = cache.nodes();
	const chapters = cache.chapters();
	// Replay this course's own ledger slice. Shared nodes never inherit another
	// course's mastery, and a missing per-course state is "unseen" here rather
	// than a reason to fall back to the global map.
	const allowedNodeIds = courseNodeIdSet(
		scope.courseId,
		{ nodes, chapters },
		tombstones,
	);
	const byId = new Map<string, ScopedGraphNode>();
	for (const node of nodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		if (!allowedNodeIds.has(id)) continue;
		if (!byId.has(id)) byId.set(id, node.id === id ? node : { ...node, id });
	}
	const currentTargetId =
		scope.targetNodes.length === 1
			? scope.targetNodes[0]!.id
			: (() => {
					for (let i = record.messages.length - 1; i >= 0; i--) {
						const msg = record.messages[i]!;
						if (msg.role !== "assistant") continue;
						for (let j = msg.content.length - 1; j >= 0; j--) {
							const block = msg.content[j]!;
							if (block.type !== "toolCall" || (block.name !== "quiz" && block.name !== "explain")) continue;
							const raw = (block.arguments as { nodeId?: unknown } | null | undefined)?.nodeId;
							if (typeof raw === "string") {
								const id = resolveTombstoneChain(raw, tombstones);
								if (allowedNodeIds.has(id) && scope.targetNodes.some((n) => n.id === id)) {
									return id;
								}
							}
						}
					}
					return scope.targetNodes[0]?.id;
				})();
	if (!currentTargetId || !allowedNodeIds.has(currentTargetId)) return undefined;
	const chains = cache.chains();
	const incoming: string[] = [];
	for (const chain of chains) {
		const conclusion = resolveTombstoneChain(chain.conclusion, tombstones);
		if (conclusion !== currentTargetId || !allowedNodeIds.has(conclusion)) continue;
		// The whole reasoning line must stay inside this course. A mixed-course
		// chain is not a legal one-hop prerequisite.
		const premises = chain.premises.map((premise) =>
			resolveTombstoneChain(premise, tombstones),
		);
		if (premises.some((id) => !allowedNodeIds.has(id))) continue;
		for (const id of premises) {
			if (id === currentTargetId || incoming.includes(id)) continue;
			incoming.push(id);
		}
	}
	if (incoming.length === 0) return undefined;
	const events = deps?.epistemicStore?.readEvents() ?? stores.epistemicStore.readEvents();
	const crossEdges = courseScopedCrossEdges(
		cache.crossEdges(),
		allowedNodeIds,
		tombstones,
	);
	const states = replayEpistemicState(
		events,
		tombstones,
		crossEdges,
		Date.now(),
		{ courseId: scope.courseId, allowedNodeIds },
	);
	for (const id of incoming) {
		if (scope.targetNodes.some((target) => target.id === id)) continue;
		const node = byId.get(id);
		if (!node) continue;
		if (node.nodeRole === "supporting") continue;
		const state: DerivedNodeState | undefined = states.get(id);
		if (state && (state.grounding === "multiply_grounded" || (state.tier >= 2 && state.fsrs.stability >= 3))) continue;
		return { id, name: node.name, statement: node.statement };
	}
	return undefined;
}

/**
 * Select at most one direct, same-course, unmastered, non-supporting
 * prerequisite for the current target. Material/restricted scopes get none.
 */
export function selectDirectPrerequisite(
	scope: ResolvedSessionScope,
	record: Pick<ChatRecord, "messages">,
	deps?: ChatScopeDeps,
): { id: string; name: string; statement: string } | undefined {
	return deriveDirectPrerequisite(scope, record, createScopedGraphReadCache(deps), deps);
}

/** Reuse one cached authorized graph read for both the optional helper and
 * the Phase 4 projection inputs. Tombstones resolve every endpoint; mixed or
 * out-of-scope chains/edges are filtered before the pure projector sees them. */
export interface ScopedTurnGraphSession {
	directPrerequisite?: { id: string; name: string; statement: string };
	resolveNodeId(id: string): string;
	projectionGraph(): {
		chains: GraphChain[];
		crossEdges: CrossScopeEdge[];
	};
	extraReads(): number;
}

export function openScopedTurnGraph(
	record: Pick<ChatRecord, "messages">,
	scope: ResolvedSessionScope,
	options: { includeHelper?: boolean; deps?: ChatScopeDeps } = {},
): ScopedTurnGraphSession {
	const cache = createScopedGraphReadCache(options.deps);
	const helper = options.includeHelper === false
		? undefined
		: deriveDirectPrerequisite(scope, record, cache, options.deps);
	const readsAfterHelper = cache.reads();
	const resolveNodeId = (id: string): string => resolveTombstoneChain(id, cache.tombstones());
	return {
		...(helper ? { directPrerequisite: helper } : {}),
		resolveNodeId,
		projectionGraph() {
			const tombstones = cache.tombstones();
			const allowed = scope.allowedNodeIds;
			const chains: GraphChain[] = [];
			for (const chain of cache.chains()) {
				const conclusion = resolveTombstoneChain(chain.conclusion, tombstones);
				const premises = chain.premises.map((premise) => resolveTombstoneChain(premise, tombstones));
				// Keep chains whose conclusion is authorized even when a premise
				// is not: the pure projector observes the mixed-authorization
				// chain and conservatively falls back instead of silently
				// dropping an authorized prerequisite.
				if (allowed !== null && !allowed.has(conclusion)) continue;
				chains.push({ ...chain, premises, conclusion });
			}
			const crossEdges: CrossScopeEdge[] = [];
			for (const edge of cache.crossEdges()) {
				const fromNodeId = resolveTombstoneChain(edge.fromNodeId, tombstones);
				const toNodeId = resolveTombstoneChain(edge.toNodeId, tombstones);
				if (allowed !== null && (!allowed.has(fromNodeId) || !allowed.has(toNodeId))) continue;
				crossEdges.push({ ...edge, fromNodeId, toNodeId });
			}
			return { chains, crossEdges };
		},
		extraReads: () => cache.reads() - readsAfterHelper,
	};
}

/** Complete scope note for one turn (scope + optional helper + current step). */
export function buildDynamicScopeNote(
  record: Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext" | "tree">,
  scope: ResolvedSessionScope,
  options: { includeHelper?: boolean } = {},
): string | undefined {
  const helper =
    options.includeHelper === false ? undefined : selectDirectPrerequisite(scope, record);
  return buildSessionScopePrompt(scope, {
    ...(helper ? { helper } : {}),
    ...(currentTeachingStep(record) ? { currentStep: currentTeachingStep(record) } : {}),
  });
}

/** Canonical, scope-filtered node list for practice target validation and
 *  prompt hints (tombstone-resolved, deduped). */
export function scopedGraphNodesForSession(
  scope: ResolvedSessionScope,
  deps?: ChatScopeDeps,
): Array<{ id: string; name: string; statement: string; courseIds: string[]; nodeRole?: string }> {
  if (!scope.graphReadable) return [];
  const graphStore = deps?.graphStore ?? stores.graphStore;
  const tombstones = readTombstones(graphStore);
  const out = new Map<string, { id: string; name: string; statement: string; courseIds: string[]; nodeRole?: string }>();
  for (const raw of readScopedNodes(graphStore)) {
    const id = resolveTombstoneChain(raw.id, tombstones);
    if (scope.allowedNodeIds !== null && !scope.allowedNodeIds.has(id)) continue;
    if (out.has(id)) continue;
    out.set(id, {
      id,
      name: raw.name,
      statement: raw.statement,
      courseIds: [...raw.courseIds],
      ...(raw.nodeRole ? { nodeRole: raw.nodeRole } : {}),
    });
  }
  return [...out.values()];
}

export function scopedGraphChainsForSession(
  scope: ResolvedSessionScope,
  deps?: ChatScopeDeps,
): Array<{ id: string; premises: string[]; conclusion: string }> {
  if (!scope.graphReadable) return [];
  const graphStore = deps?.graphStore ?? stores.graphStore;
  const tombstones = readTombstones(graphStore);
  const allowed = (id: string) =>
    scope.allowedNodeIds === null || scope.allowedNodeIds.has(resolveTombstoneChain(id, tombstones));
  return graphStore
    .readChains()
    .filter((chain) => allowed(chain.conclusion) && chain.premises.every(allowed));
}
