/**
 * Course-scoped replay inputs shared by the Today queue and the session
 * prerequisite helper.
 *
 * A course's replay set is the union of nodes explicitly bound to the course
 * and nodes listed by its effective chapters. Cross-scope edges are only
 * meaningful when both endpoints remain inside that set, so callers filter
 * them before replay rather than letting a shared node inherit another
 * course's confusable neighbours.
 */

import type {
	CrossScopeEdge,
	NaturalChapter,
	ScopedGraphNode,
	TombstoneEntry,
} from "../contracts.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";

export interface CourseNodeScopeInput {
	nodes: ReadonlyArray<Pick<ScopedGraphNode, "id" | "courseIds">>;
	chapters: ReadonlyArray<Pick<NaturalChapter, "courseId" | "nodeIds">>;
}

/** Canonical, tombstone-resolved node ids for one course. */
export function courseNodeIdSet(
	courseId: string,
	input: CourseNodeScopeInput,
	tombstones: ReadonlyArray<TombstoneEntry> = [],
): Set<string> {
	const out = new Set<string>();
	for (const node of input.nodes) {
		if (!(node.courseIds ?? []).includes(courseId)) continue;
		out.add(resolveTombstoneChain(node.id, tombstones));
	}
	for (const chapter of input.chapters) {
		if (chapter.courseId !== courseId) continue;
		for (const rawId of chapter.nodeIds) {
			out.add(resolveTombstoneChain(rawId, tombstones));
		}
	}
	return out;
}

/** Keep only cross-scope edges whose resolved endpoints both belong to the set. */
export function courseScopedCrossEdges(
	crossEdges: ReadonlyArray<CrossScopeEdge>,
	allowedNodeIds: ReadonlySet<string>,
	tombstones: ReadonlyArray<TombstoneEntry> = [],
): CrossScopeEdge[] {
	return crossEdges.filter(
		(edge) =>
			allowedNodeIds.has(resolveTombstoneChain(edge.fromNodeId, tombstones)) &&
			allowedNodeIds.has(resolveTombstoneChain(edge.toNodeId, tombstones)),
	);
}
