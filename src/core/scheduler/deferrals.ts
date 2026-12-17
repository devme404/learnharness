/**
 * Course-scoped triage deferral helpers.
 *
 * Deferrals are stored per course (`deferredNodeIdsByCourse`). A shared node
 * deferred in one course stays eligible through another active course that
 * never deferred it; it is blocked only where every eligible course defers it.
 * Pure and IO-free.
 */

import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";

export type DeferredNodeIdsByCourse = Readonly<
	Record<string, ReadonlyArray<string>>
>;

export type DeferredNodeIndex = ReadonlyMap<string, ReadonlySet<string>>;

export function buildDeferredNodeIndex(
	deferredNodeIdsByCourse: DeferredNodeIdsByCourse | undefined,
	tombstones: ReadonlyArray<TombstoneEntry>,
): DeferredNodeIndex {
	const index = new Map<string, Set<string>>();
	if (!deferredNodeIdsByCourse) return index;
	for (const [courseId, nodeIds] of Object.entries(deferredNodeIdsByCourse)) {
		const set = new Set<string>();
		for (const rawId of nodeIds) {
			set.add(resolveTombstoneChain(rawId, tombstones));
		}
		index.set(courseId, set);
	}
	return index;
}

export function isNodeDeferredInCourse(
	index: DeferredNodeIndex,
	nodeId: string,
	courseId: string,
): boolean {
	return index.get(courseId)?.has(nodeId) ?? false;
}

/** Fallback only for nodes with no course attribution at all. */
export function isNodeDeferredAnywhere(
	index: DeferredNodeIndex,
	nodeId: string,
): boolean {
	for (const ids of index.values()) {
		if (ids.has(nodeId)) return true;
	}
	return false;
}

/**
 * Whether a node is blocked by deferrals given its course memberships.
 * With no course attribution, any deferral blocks it (legacy unbound shape).
 */
export function isNodeBlockedByDeferrals(
	index: DeferredNodeIndex,
	nodeId: string,
	courseIds: ReadonlyArray<string>,
): boolean {
	const unique = [...new Set(courseIds)];
	if (unique.length === 0) return isNodeDeferredAnywhere(index, nodeId);
	return unique.every((courseId) =>
		isNodeDeferredInCourse(index, nodeId, courseId),
	);
}
