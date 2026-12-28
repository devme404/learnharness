/**
 * Tarjan SCC folding for AND/OR derivation hypergraphs (Cognitive Harness 2.0, §4).
 *
 * Identifies strongly connected components (mutual-derivation cycles), folds them
 * into deterministic equivalence-clique supernodes, and rewrites chains into an
 * acyclic DAG while strictly preserving independent AND/OR derivation routes.
 */

import type { GraphChain, GraphEdge } from "../contracts/graph.ts";

export interface EquivalenceClique {
	cliqueId: string;
	memberIds: string[];
	internalChainIds: string[];
}

export interface FoldedChain {
	id: string;
	premises: string[];
	conclusion: string;
	sourceChainIds: string[];
}

export interface FoldedHypergraph {
	cliques: EquivalenceClique[];
	nodeToClique: Record<string, string>;
	dagNodeIds: string[];
	dagChains: FoldedChain[];
	dagEdges: GraphEdge[];
}

/**
 * Runs Tarjan's SCC algorithm over the directed premise -> conclusion graph,
 * folds cycles into equivalence cliques, and produces acyclic DAG chains/edges.
 * Never prunes independent OR derivation routes for ancestor coverage.
 */
export function foldSccEquivalenceCliques<T extends { id: string }>(
	nodes: ReadonlyArray<T>,
	chains: ReadonlyArray<Pick<GraphChain, "id" | "premises" | "conclusion">>,
): FoldedHypergraph {
	const nodeSet = new Set<string>();
	for (const node of nodes) nodeSet.add(node.id);
	for (const chain of chains) {
		nodeSet.add(chain.conclusion);
		for (const premise of chain.premises) nodeSet.add(premise);
	}

	const sortedNodeIds = [...nodeSet].sort();
	const adj = new Map<string, string[]>();
	for (const id of sortedNodeIds) adj.set(id, []);

	for (const chain of chains) {
		for (const premise of chain.premises) {
			const neighbors = adj.get(premise)!;
			if (!neighbors.includes(chain.conclusion)) {
				neighbors.push(chain.conclusion);
			}
		}
	}
	for (const neighbors of adj.values()) neighbors.sort();

	// Tarjan's strongly connected components algorithm (emits SCCs in reverse topological order).
	let nextIndex = 0;
	const indexMap = new Map<string, number>();
	const lowlinkMap = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const rawSccs: string[][] = [];

	function strongConnect(v: string): void {
		const vIndex = nextIndex++;
		indexMap.set(v, vIndex);
		lowlinkMap.set(v, vIndex);
		stack.push(v);
		onStack.add(v);

		for (const w of adj.get(v) ?? []) {
			if (!indexMap.has(w)) {
				strongConnect(w);
				lowlinkMap.set(v, Math.min(lowlinkMap.get(v)!, lowlinkMap.get(w)!));
			} else if (onStack.has(w)) {
				lowlinkMap.set(v, Math.min(lowlinkMap.get(v)!, indexMap.get(w)!));
			}
		}

		if (lowlinkMap.get(v) === indexMap.get(v)) {
			const component: string[] = [];
			while (true) {
				const w = stack.pop()!;
				onStack.delete(w);
				component.push(w);
				if (w === v) break;
			}
			component.sort();
			rawSccs.push(component);
		}
	}

	for (const id of sortedNodeIds) {
		if (!indexMap.has(id)) {
			strongConnect(id);
		}
	}

	const nodeToClique: Record<string, string> = {};
	const cliqueById = new Map<string, EquivalenceClique>();
	const dagNodeIds: string[] = [];

	// Reverse Tarjan order is topological order (premises before conclusions).
	for (let i = rawSccs.length - 1; i >= 0; i--) {
		const members = rawSccs[i]!;
		if (members.length > 1) {
			const cliqueId = `clique_${members[0]!}`;
			cliqueById.set(cliqueId, {
				cliqueId,
				memberIds: members,
				internalChainIds: [],
			});
			for (const memberId of members) {
				nodeToClique[memberId] = cliqueId;
			}
			dagNodeIds.push(cliqueId);
		} else {
			const singleId = members[0]!;
			nodeToClique[singleId] = singleId;
			dagNodeIds.push(singleId);
		}
	}

	const dagChainByKey = new Map<string, FoldedChain>();
	const edgeSet = new Set<string>();
	const dagEdges: GraphEdge[] = [];

	for (const chain of chains) {
		const conclusionRep = nodeToClique[chain.conclusion] ?? chain.conclusion;
		const premiseReps = [
			...new Set(
				chain.premises
					.map((p) => nodeToClique[p] ?? p)
					.filter((pRep) => pRep !== conclusionRep),
			),
		].sort();

		if (premiseReps.length === 0) {
			const clique = cliqueById.get(conclusionRep);
			if (clique && !clique.internalChainIds.includes(chain.id)) {
				clique.internalChainIds.push(chain.id);
			}
			continue;
		}

		// Preserve every distinct (premises, conclusion) hyperedge (AND/OR routes).
		const key = `${premiseReps.join("+")}>${conclusionRep}`;
		const existing = dagChainByKey.get(key);
		if (existing) {
			if (!existing.sourceChainIds.includes(chain.id)) {
				existing.sourceChainIds.push(chain.id);
			}
		} else {
			dagChainByKey.set(key, {
				id: chain.id,
				premises: premiseReps,
				conclusion: conclusionRep,
				sourceChainIds: [chain.id],
			});
		}

		for (const pRep of premiseReps) {
			const edgeKey = `${pRep}->${conclusionRep}`;
			if (!edgeSet.has(edgeKey)) {
				edgeSet.add(edgeKey);
				dagEdges.push({ from: pRep, to: conclusionRep });
			}
		}
	}

	const cliques = [...cliqueById.values()].sort((a, b) =>
		a.cliqueId < b.cliqueId ? -1 : a.cliqueId > b.cliqueId ? 1 : 0,
	);
	const dagChains = [...dagChainByKey.values()].sort((a, b) =>
		a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
	);
	dagEdges.sort((a, b) =>
		a.from !== b.from
			? a.from < b.from
				? -1
				: 1
			: a.to < b.to
				? -1
				: a.to > b.to
					? 1
					: 0,
	);

	return {
		cliques,
		nodeToClique,
		dagNodeIds,
		dagChains,
		dagEdges,
	};
}

/**
 * Returns true if adding `candidate` (premises -> conclusion) to `existingChains`
 * would introduce a directed cycle (including a self-loop).
 */
export function wouldIntroduceCycle(
	existingChains: ReadonlyArray<{ premises: ReadonlyArray<string>; conclusion: string }>,
	candidate: { premises: ReadonlyArray<string>; conclusion: string },
): boolean {
	if (candidate.premises.includes(candidate.conclusion)) return true;
	if (candidate.premises.length === 0) return false;

	const targetPremises = new Set(candidate.premises);
	const adj = new Map<string, string[]>();
	for (const chain of existingChains) {
		for (const premise of chain.premises) {
			const list = adj.get(premise);
			if (list) list.push(chain.conclusion);
			else adj.set(premise, [chain.conclusion]);
		}
	}

	const visited = new Set<string>([candidate.conclusion]);
	const stack: string[] = [candidate.conclusion];
	while (stack.length > 0) {
		const current = stack.pop()!;
		for (const next of adj.get(current) ?? []) {
			if (targetPremises.has(next)) return true;
			if (!visited.has(next)) {
				visited.add(next);
				stack.push(next);
			}
		}
	}
	return false;
}
