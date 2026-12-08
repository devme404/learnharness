/**
 * O(|V| * |E|) DAG-CAT local heuristic prober & noisy Bayesian updater
 * (Cognitive Harness 2.0, §4).
 *
 * Pure, browser-safe functions for adaptive prerequisite probing over a
 * directed acyclic candidate subgraph under noisy slip/guess observations.
 */

export const DEFAULT_PROBE_SLIP = 0.12;
export const DEFAULT_PROBE_GUESS = 0.15;

export interface DagCatNode {
	id: string;
}

export interface DagCatEdge {
	/** Prerequisite node ID. */
	from: string;
	/** Dependent conclusion node ID. */
	to: string;
}

export interface DagCatSubgraph {
	nodes: ReadonlyArray<string | DagCatNode>;
	edges: ReadonlyArray<DagCatEdge>;
	/** Already-probed node IDs excluded from the next selection. */
	probedIds?: ReadonlySet<string> | ReadonlyArray<string>;
}

export type BeliefInput = ReadonlyMap<string, number> | Readonly<Record<string, number>>;
export type BeliefMap = Record<string, number>;

export interface ProbeSelectionOptions {
	slip?: number;
	guess?: number;
	/** Neighbor coupling attenuation per hop in (0, 1). Defaults to 0.5. */
	neighborDecay?: number;
	/** Default prior belief for nodes absent from `beliefs`. Defaults to 0.5. */
	defaultPrior?: number;
}

export interface ProbeCandidateScore {
	nodeId: string;
	score: number;
	selfInfoGain: number;
	ancestorGain: number;
	descendantGain: number;
}

export interface BeliefUpdateOptions {
	/** Optional DAG edges for damped local neighbor belief propagation. */
	edges?: ReadonlyArray<DagCatEdge>;
	/** Coupling factor in [0, 1] applied to direct/indirect DAG neighbors. Defaults to 0.35. */
	propagateFactor?: number;
	/** Default prior belief when `probedId` or neighbors are absent. Defaults to 0.5. */
	defaultPrior?: number;
}

const PROB_EPS = 1e-6;

function clampProb(p: number): number {
	if (!Number.isFinite(p)) return 0.5;
	return Math.min(1 - PROB_EPS, Math.max(PROB_EPS, p));
}

function binaryEntropy(p: number): number {
	const safe = clampProb(p);
	return -(safe * Math.log2(safe) + (1 - safe) * Math.log2(1 - safe));
}

function mutualInformation(prior: number, slip: number, guess: number): number {
	const p = clampProb(prior);
	const s = clampProb(slip);
	const g = clampProb(guess);
	const pPass = p * (1 - s) + (1 - p) * g;
	const conditionalEntropy = p * binaryEntropy(1 - s) + (1 - p) * binaryEntropy(g);
	return Math.max(0, binaryEntropy(pPass) - conditionalEntropy);
}

function toBeliefRecord(beliefs: BeliefInput, defaultPrior = 0.5): BeliefMap {
	const out: BeliefMap = {};
	if (beliefs instanceof Map) {
		for (const [k, v] of beliefs.entries()) {
			out[k] = clampProb(v);
		}
		return out;
	}
	for (const [k, v] of Object.entries(beliefs)) {
		if (typeof v === "number") {
			out[k] = clampProb(v);
		}
	}
	void defaultPrior;
	return out;
}

function extractNodeIds(candSubgraph: DagCatSubgraph): string[] {
	const set = new Set<string>();
	for (const node of candSubgraph.nodes) {
		const id = typeof node === "string" ? node : node.id;
		if (id) set.add(id);
	}
	for (const edge of candSubgraph.edges) {
		if (edge.from) set.add(edge.from);
		if (edge.to) set.add(edge.to);
	}
	return [...set].sort();
}

function extractProbedSet(probedIds: DagCatSubgraph["probedIds"]): Set<string> {
	if (!probedIds) return new Set<string>();
	if (probedIds instanceof Set) return new Set<string>(probedIds);
	return new Set<string>(probedIds);
}

function buildAdjacency(
	nodeIds: ReadonlyArray<string>,
	edges: ReadonlyArray<DagCatEdge>,
): {
	outgoing: Map<string, string[]>;
	incoming: Map<string, string[]>;
} {
	const outgoing = new Map<string, string[]>();
	const incoming = new Map<string, string[]>();
	for (const id of nodeIds) {
		outgoing.set(id, []);
		incoming.set(id, []);
	}
	for (const edge of edges) {
		if (!edge.from || !edge.to || edge.from === edge.to) continue;
		const outList = outgoing.get(edge.from);
		if (outList && !outList.includes(edge.to)) outList.push(edge.to);
		const inList = incoming.get(edge.to);
		if (inList && !inList.includes(edge.from)) inList.push(edge.from);
	}
	return { outgoing, incoming };
}

function bfsDistances(
	startId: string,
	adjacency: ReadonlyMap<string, ReadonlyArray<string>>,
): Array<{ id: string; distance: number }> {
	const visited = new Set<string>([startId]);
	const queue: Array<{ id: string; distance: number }> = [{ id: startId, distance: 0 }];
	const results: Array<{ id: string; distance: number }> = [];
	let head = 0;

	while (head < queue.length) {
		const current = queue[head++]!;
		for (const nextId of adjacency.get(current.id) ?? []) {
			if (visited.has(nextId)) continue;
			visited.add(nextId);
			const item = { id: nextId, distance: current.distance + 1 };
			results.push(item);
			queue.push(item);
		}
	}

	return results;
}

/**
 * Ranks unprobed candidate nodes in O(|V| * |E|) using local Shannon mutual
 * information plus distance-attenuated prerequisite/dependent expected gain.
 */
export function rankProbeCandidates(
	candSubgraph: DagCatSubgraph,
	beliefs: BeliefInput,
	options: ProbeSelectionOptions = {},
): ProbeCandidateScore[] {
	const nodeIds = extractNodeIds(candSubgraph);
	if (nodeIds.length === 0) return [];

	const probed = extractProbedSet(candSubgraph.probedIds);
	const defaultPrior = clampProb(options.defaultPrior ?? 0.5);
	const slip = clampProb(options.slip ?? DEFAULT_PROBE_SLIP);
	const guess = clampProb(options.guess ?? DEFAULT_PROBE_GUESS);
	const decay = Math.min(0.95, Math.max(0.05, options.neighborDecay ?? 0.5));

	const beliefMap = toBeliefRecord(beliefs, defaultPrior);
	const priorOf = (id: string): number => beliefMap[id] ?? defaultPrior;
	const { outgoing, incoming } = buildAdjacency(nodeIds, candSubgraph.edges);

	const scores: ProbeCandidateScore[] = [];
	for (const nodeId of nodeIds) {
		if (probed.has(nodeId)) continue;

		const p = priorOf(nodeId);
		const selfInfoGain = mutualInformation(p, slip, guess);

		// Passing `nodeId` informs uncertain prerequisite ancestors.
		let ancestorGain = 0;
		for (const anc of bfsDistances(nodeId, incoming)) {
			const pAnc = priorOf(anc.id);
			ancestorGain += p * Math.pow(decay, anc.distance) * binaryEntropy(pAnc) * (1 - pAnc);
		}

		// Failing `nodeId` informs uncertain dependent descendants.
		let descendantGain = 0;
		for (const desc of bfsDistances(nodeId, outgoing)) {
			const pDesc = priorOf(desc.id);
			descendantGain += (1 - p) * Math.pow(decay, desc.distance) * binaryEntropy(pDesc) * pDesc;
		}

		const score = selfInfoGain + ancestorGain + descendantGain;
		scores.push({
			nodeId,
			score,
			selfInfoGain,
			ancestorGain,
			descendantGain,
		});
	}

	scores.sort((a, b) => {
		const diff = b.score - a.score;
		if (Math.abs(diff) > 1e-12) return diff;
		return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
	});

	return scores;
}

/**
 * Selects the next highest-information-gain node ID in O(|V| * |E|), or `null`
 * if no unprobed candidate remains.
 */
export function selectNextProbeNode(
	candSubgraph: DagCatSubgraph,
	beliefs: BeliefInput,
	options: ProbeSelectionOptions = {},
): string | null {
	return rankProbeCandidates(candSubgraph, beliefs, options)[0]?.nodeId ?? null;
}

/**
 * Fault-tolerant Bayesian belief update under noisy observation parameters
 * `(slip = 0.12, guess = 0.15)`. Optionally propagates damped evidence along
 * DAG ancestors (on pass) or descendants (on fail) when `options.edges` is supplied.
 */
export function updateBeliefsWithNoise(
	beliefs: BeliefInput,
	probedId: string,
	passed: boolean,
	slip: number = DEFAULT_PROBE_SLIP,
	guess: number = DEFAULT_PROBE_GUESS,
	options: BeliefUpdateOptions = {},
): BeliefMap {
	const defaultPrior = clampProb(options.defaultPrior ?? 0.5);
	const next = toBeliefRecord(beliefs, defaultPrior);
	const prior = next[probedId] ?? defaultPrior;
	const s = clampProb(slip);
	const g = clampProb(guess);

	let posterior: number;
	if (passed) {
		const num = prior * (1 - s);
		const den = num + (1 - prior) * g;
		posterior = den > 0 ? clampProb(num / den) : prior;
	} else {
		const num = prior * s;
		const den = num + (1 - prior) * (1 - g);
		posterior = den > 0 ? clampProb(num / den) : prior;
	}
	next[probedId] = posterior;

	if (options.edges && options.edges.length > 0) {
		const propagate = Math.min(1, Math.max(0, options.propagateFactor ?? 0.35));
		if (propagate > 0) {
			const nodeIds = new Set<string>([probedId, ...Object.keys(next)]);
			for (const edge of options.edges) {
				if (edge.from) nodeIds.add(edge.from);
				if (edge.to) nodeIds.add(edge.to);
			}
			const { outgoing, incoming } = buildAdjacency([...nodeIds], options.edges);
			const targets = passed
				? bfsDistances(probedId, incoming)
				: bfsDistances(probedId, outgoing);

			for (const target of targets) {
				const prevTarget = next[target.id] ?? defaultPrior;
				const coupling = Math.pow(propagate, target.distance);
				if (passed) {
					// Passing a dependent nudges prerequisite belief upward without exceeding 1.
					next[target.id] = clampProb(prevTarget + coupling * (1 - prevTarget) * (posterior - prior > 0 ? 1 - s : 0.5));
				} else {
					// Failing a prerequisite nudges dependent belief downward without collapsing to 0.
					next[target.id] = clampProb(prevTarget * (1 - coupling * (1 - g) * 0.5));
				}
			}
		}
	}

	return next;
}
