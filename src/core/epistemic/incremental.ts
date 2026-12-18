/**
 * O(1) per-turn epistemic state refresh (Cognitive Harness 2.0, §4 & §5.2).
 *
 * Updates only the target node (after optional tombstone resolution) and any
 * explicit `chainAncestors` receiving FIRe credit without replaying the full ledger.
 */

import type { DerivedNodeState, EpistemicEvent } from "../contracts/epistemic.ts";
import type { CrossScopeEdge, TombstoneEntry } from "../contracts/hypergraph.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import { createInitialDerivedNodeState, reduceNodeStateWithEvent } from "./replay.ts";
import { isMasteryEvidenceEvent } from "./evidence.ts";

export interface FireAncestorTarget {
	nodeId: string;
	proofDistance: number;
	weight?: number;
}

export interface IncrementalApplyOptions {
	tombstones?: ReadonlyArray<TombstoneEntry>;
	crossEdges?: ReadonlyArray<CrossScopeEdge>;
	chainAncestors?: ReadonlyArray<FireAncestorTarget>;
	nowMs?: number;
}

function resolveConfusableNeighbors(
	nodeId: string,
	crossEdges: ReadonlyArray<CrossScopeEdge> | undefined,
	tombstones: ReadonlyArray<TombstoneEntry> | undefined,
): string[] {
	if (!crossEdges || crossEdges.length === 0) return [];
	const neighbors: string[] = [];
	for (const edge of crossEdges) {
		if (edge.kind !== "confusable_with" && edge.kind !== "homonym_conflict") continue;
		const fromId = tombstones ? resolveTombstoneChain(edge.fromNodeId, tombstones) : edge.fromNodeId;
		const toId = tombstones ? resolveTombstoneChain(edge.toNodeId, tombstones) : edge.toNodeId;
		if (fromId === nodeId && toId !== nodeId && !neighbors.includes(toId)) {
			neighbors.push(toId);
		} else if (toId === nodeId && fromId !== nodeId && !neighbors.includes(fromId)) {
			neighbors.push(fromId);
		}
	}
	return neighbors;
}

/**
 * Applies a single EpistemicEvent to `states` in O(1) (plus O(|chainAncestors|)
 * when FIRe credit is propagated on a clean demonstration).
 */
export function applyIncrementalEvent(
	states: Map<string, DerivedNodeState>,
	event: EpistemicEvent,
	options: IncrementalApplyOptions = {},
): Map<string, DerivedNodeState> {
	if (!isMasteryEvidenceEvent(event)) return states;
	const nowMs = options.nowMs ?? Date.now();
	const targetNodeId = options.tombstones
		? resolveTombstoneChain(event.nodeId, options.tombstones)
		: event.nodeId;

	const prev = states.get(targetNodeId) ?? createInitialDerivedNodeState(targetNodeId);
	const neighbors =
		event.errorKind === "discrimination_error"
			? resolveConfusableNeighbors(targetNodeId, options.crossEdges, options.tombstones)
			: [];

	const updated = reduceNodeStateWithEvent(prev, event, nowMs, neighbors);
	states.set(targetNodeId, updated);

	if (
		options.chainAncestors &&
		options.chainAncestors.length > 0 &&
		event.status === "demonstrated" &&
		event.errorKind !== "regime_bypassed"
	) {
		for (const ancestor of options.chainAncestors) {
			const ancestorId = options.tombstones
				? resolveTombstoneChain(ancestor.nodeId, options.tombstones)
				: ancestor.nodeId;
			if (ancestorId === targetNodeId) continue;

			const prevAncestor = states.get(ancestorId) ?? createInitialDerivedNodeState(ancestorId);
			const weight =
				ancestor.weight ?? Math.max(0.1, 0.7 * Math.pow(0.7, Math.max(0, ancestor.proofDistance - 1)));
			const fireEvent: EpistemicEvent = {
				...event,
				eventId: `${event.eventId}:fire:${ancestorId}`,
				nodeId: ancestorId,
				fireCredit: {
					fromConclusionId: targetNodeId,
					proofDistance: ancestor.proofDistance,
					weight,
				},
			};
			states.set(ancestorId, reduceNodeStateWithEvent(prevAncestor, fireEvent, nowMs));
		}
	}

	return states;
}
