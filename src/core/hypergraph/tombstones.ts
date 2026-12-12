/**
 * Immutable tombstone chain resolution (Cognitive Harness 2.0, §2.2 & §4).
 *
 * Resolves retired node IDs across transitive `merge_into` and `split_into`
 * redirects to the currently active node ID with cycle protection.
 */

import type { TombstoneEntry } from "../contracts/hypergraph.ts";

export interface TombstoneResolution {
	/** Resolved active primary node ID (`toId` for merge_into, `coreId` for split_into). */
	primaryId: string;
	/** Whether a cycle was encountered and broken safely during traversal. */
	cycleDetected: boolean;
	/** Ordered node IDs traversed from the starting ID (inclusive). */
	traversedIds: string[];
	/** Secondary boundary node IDs spawned along any traversed `split_into` steps. */
	splitDeltaIds: string[];
}

function buildRedirectMaps(tombstones: ReadonlyArray<TombstoneEntry>): {
	primaryRedirects: Map<string, string>;
	splitDeltas: Map<string, string[]>;
} {
	const primaryRedirects = new Map<string, string>();
	const splitDeltas = new Map<string, string[]>();

	for (const entry of tombstones) {
		if (entry.kind === "merge_into") {
			for (const fromId of entry.fromIds) {
				if (fromId !== entry.toId) {
					primaryRedirects.set(fromId, entry.toId);
				}
			}
		} else if (entry.kind === "split_into") {
			if (entry.fromId !== entry.coreId) {
				primaryRedirects.set(entry.fromId, entry.coreId);
			}
			const list = splitDeltas.get(entry.fromId);
			if (list) {
				if (!list.includes(entry.deltaId)) list.push(entry.deltaId);
			} else {
				splitDeltas.set(entry.fromId, [entry.deltaId]);
			}
		}
	}

	return { primaryRedirects, splitDeltas };
}

/**
 * Transitively resolves `id` across `merge_into` and `split_into` tombstones
 * to its active target ID, stopping safely if a cycle is encountered.
 */
export function resolveTombstoneChain(
	id: string,
	tombstones: ReadonlyArray<TombstoneEntry>,
): string {
	return resolveTombstoneTargets(id, tombstones).primaryId;
}

/**
 * A resolver over ONE immutable tombstone snapshot. The redirect maps are
 * built once here instead of per id — the extraction/settlement path
 * resolves a whole graph's node ids per turn, where rebuilding the maps for
 * every id is quadratic in practice.
 */
export function createTombstoneChainResolver(
	tombstones: ReadonlyArray<TombstoneEntry>,
): (id: string) => string {
	if (tombstones.length === 0) return (id: string) => id;
	const maps = buildRedirectMaps(tombstones);
	return (id: string) => resolveTargetsWithMaps(id, maps).primaryId;
}

/**
 * Transitively resolves `id` across tombstones and returns traversal metadata
 * including cycle detection and any spawned `split_into` delta node IDs.
 */
export function resolveTombstoneTargets(
	id: string,
	tombstones: ReadonlyArray<TombstoneEntry>,
): TombstoneResolution {
	if (tombstones.length === 0) {
		return {
			primaryId: id,
			cycleDetected: false,
			traversedIds: [id],
			splitDeltaIds: [],
		};
	}
	return resolveTargetsWithMaps(id, buildRedirectMaps(tombstones));
}

function resolveTargetsWithMaps(
	id: string,
	{ primaryRedirects, splitDeltas }: ReturnType<typeof buildRedirectMaps>,
): TombstoneResolution {
	let current = id;
	const visited = new Set<string>([current]);
	const traversedIds: string[] = [current];
	const splitDeltaIds: string[] = [];
	let cycleDetected = false;

	while (true) {
		const deltas = splitDeltas.get(current);
		if (deltas) {
			for (const deltaId of deltas) {
				if (!splitDeltaIds.includes(deltaId)) {
					splitDeltaIds.push(deltaId);
				}
			}
		}
		const next = primaryRedirects.get(current);
		if (next === undefined) break;
		if (visited.has(next)) {
			cycleDetected = true;
			break;
		}
		visited.add(next);
		traversedIds.push(next);
		current = next;
	}

	return {
		primaryId: current,
		cycleDetected,
		traversedIds,
		splitDeltaIds,
	};
}

/**
 * Returns the set of node IDs retired by `merge_into` or `split_into` tombstones.
 */
export function collectRetiredNodeIds(
	tombstones: ReadonlyArray<TombstoneEntry>,
): Set<string> {
	const retired = new Set<string>();
	for (const entry of tombstones) {
		if (entry.kind === "merge_into") {
			for (const fromId of entry.fromIds) {
				if (fromId !== entry.toId) retired.add(fromId);
			}
		} else if (entry.kind === "split_into") {
			if (entry.fromId !== entry.coreId) retired.add(entry.fromId);
		}
	}
	return retired;
}
