/**
 * Course-scoped graph and epistemic replay inputs shared by the Today queue
 * and chapter progress reads. Keeping one implementation prevents mastery
 * projections from drifting across courses or between screens.
 */

import type {
	CrossScopeEdge,
	DerivedNodeState,
	EpistemicEvent,
	NaturalChapter,
	ScopedGraphNode,
	TombstoneEntry,
} from "../core/index.ts";
import {
	courseNodeIdSet,
	courseScopedCrossEdges,
} from "../core/epistemic/course-scope.ts";
import { replayEpistemicStateCached } from "../core/epistemic/index.ts";
import { projectEffectiveEpistemicEvents } from "../core/curriculum/external-coverage.ts";
import type { GraphStore, HypergraphStore } from "../core/ports.ts";

export function readHypergraphData(graphStore: HypergraphStore | GraphStore): {
	nodes: ScopedGraphNode[];
	chains: ReturnType<GraphStore["readChains"]>;
	crossEdges: CrossScopeEdge[];
	tombstones: TombstoneEntry[];
} {
	const nodes: ScopedGraphNode[] =
		"readScopedNodes" in graphStore &&
		typeof graphStore.readScopedNodes === "function"
			? graphStore.readScopedNodes()
			: graphStore.readNodes().map((n) => ({
					...n,
					canonicalKey: n.id,
					courseIds: [],
					nodeRole: "concept" as const,
					bearer: { kind: "other" as const, entity: "general" },
					regime: [],
					corePolarity: "neutral",
					kliType: "principle" as const,
					repTags: [],
					surfaceTerms: [],
				}));

	const chains = graphStore.readChains();
	const crossEdges =
		"readCrossEdges" in graphStore &&
		typeof graphStore.readCrossEdges === "function"
			? graphStore.readCrossEdges()
			: [];
	const tombstones =
		"readTombstones" in graphStore &&
		typeof graphStore.readTombstones === "function"
			? graphStore.readTombstones()
			: [];

	return { nodes, chains, crossEdges, tombstones };
}

export function buildCourseScopedStates(
	nodes: ReadonlyArray<ScopedGraphNode>,
	chapters: ReadonlyArray<NaturalChapter>,
	courses: ReadonlyArray<{ courseId: string }>,
	events: ReadonlyArray<EpistemicEvent>,
	tombstones: ReadonlyArray<TombstoneEntry>,
	crossEdges: ReadonlyArray<CrossScopeEdge>,
	nowMs: number,
): Record<string, Map<string, DerivedNodeState>> {
	const effectiveEvents = projectEffectiveEpistemicEvents(events, chapters);
	const out: Record<string, Map<string, DerivedNodeState>> = {};
	for (const course of courses) {
		const allowedNodeIds = courseNodeIdSet(
			course.courseId,
			{ nodes, chapters },
			tombstones,
		);
		const edges = courseScopedCrossEdges(crossEdges, allowedNodeIds, tombstones);
		out[course.courseId] = replayEpistemicStateCached(
			effectiveEvents,
			tombstones,
			edges,
			nowMs,
			{ courseId: course.courseId, allowedNodeIds },
		);
	}
	return out;
}
