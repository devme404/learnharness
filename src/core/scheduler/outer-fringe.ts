/**
 * Outer Fringe solver over SCC-folded hypergraph & natural chapter status
 * (Cognitive Harness 2.0, §3.3 & §4).
 *
 * Pure, browser-safe computation: zero IO, zero `node:*` imports.
 */

import type {
	CourseScope,
	NaturalChapter,
} from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import type { GraphChain, GraphNode } from "../contracts/graph.ts";
import type { ScopedGraphNode, TombstoneEntry } from "../contracts/hypergraph.ts";
import { isCourseSchedulable } from "../curriculum/model.ts";
import { computeRetrievability, FSRS_MS_PER_DAY } from "../fire/fsrs.ts";
import { foldSccEquivalenceCliques, type FoldedHypergraph } from "../hypergraph/scc.ts";
import { collectRetiredNodeIds, resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import {
	buildDeferredNodeIndex,
	isNodeDeferredAnywhere,
	isNodeDeferredInCourse,
} from "./deferrals.ts";

export const DEFAULT_WARMUP_RETENTION_THRESHOLD = 0.75;

export interface CourseAwareNodeStateLookup {
	getNodeState(nodeId: string, courseId?: string): DerivedNodeState | undefined;
}

export type NodeStateLookup =
	| ReadonlyMap<string, DerivedNodeState>
	| Readonly<Record<string, DerivedNodeState>>
	| CourseAwareNodeStateLookup;

export interface OuterFringeInput {
	nodes: ReadonlyArray<
		Pick<GraphNode, "id" | "name"> &
			Partial<Pick<ScopedGraphNode, "courseIds" | "nodeRole">>
	>;
	chains: ReadonlyArray<Pick<GraphChain, "id" | "premises" | "conclusion">>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	states?: NodeStateLookup;
	/** Deterministic primary course per resolved node id (same source as queue items). */
	primaryCourseByNode?: ReadonlyMap<string, string>;
	/** Completed-probe targets released for ordinary teaching even when their
	 *  only state is external coverage; still subject to normal fringe gates. */
	forceUngroundedNodeIds?: ReadonlySet<string>;
	chapters?: ReadonlyArray<NaturalChapter>;
	courses?: ReadonlyArray<CourseScope>;
	deferredNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	nowMs?: number;
	warmupRetentionThreshold?: number;
}

export interface OuterFringeNode {
	nodeId: string;
	cliqueId: string;
	isRoot: boolean;
	readyChainIds: string[];
	premiseIds: string[];
	weakPremiseIds: string[];
	outDegree: number;
	courseIds: string[];
	chapterIds: string[];
}

export interface OuterFringeResult {
	fringeNodes: OuterFringeNode[];
	blockedNodeIds: string[];
	retiredNodeIds: string[];
	folded: FoldedHypergraph;
}

export function lookupNodeState(
	states: NodeStateLookup | undefined,
	nodeId: string,
	courseId?: string,
): DerivedNodeState | undefined {
	if (!states) return undefined;
	if (states instanceof Map) return states.get(nodeId);
	if (typeof (states as CourseAwareNodeStateLookup).getNodeState === "function") {
		return (states as CourseAwareNodeStateLookup).getNodeState(nodeId, courseId);
	}
	return (states as Readonly<Record<string, DerivedNodeState>>)[nodeId];
}

export function isStateGrounded(state: DerivedNodeState | undefined): boolean {
	if (!state) return false;
	return (
		state.grounding === "derived_once" ||
		state.grounding === "multiply_grounded" ||
		state.grounding === "externally_covered"
	);
}

export function estimateStateRetrievability(
	state: DerivedNodeState | undefined,
	nowMs: number,
): number {
	if (!state || !isStateGrounded(state)) return 0;
	if (state.fsrs.stability <= 0 || state.fsrs.lastAnchorMs === null) {
		return state.grounding === "externally_covered" ? 0.65 : 0;
	}
	const elapsedDays = Math.max(0, (nowMs - state.fsrs.lastAnchorMs) / FSRS_MS_PER_DAY);
	return computeRetrievability(state.fsrs.stability, elapsedDays);
}

function isChapterPrerequisiteSatisfied(
	prereqChapter: NaturalChapter | undefined,
	states: NodeStateLookup | undefined,
	tombstones: ReadonlyArray<TombstoneEntry>,
): boolean {
	if (!prereqChapter) return true;
	if (prereqChapter.materializationStatus === "skipped") return true;
	if (prereqChapter.nodeIds.length === 0) {
		return prereqChapter.materializationStatus === "materialized";
	}
	return prereqChapter.nodeIds.every((rawId) => {
		const id = resolveTombstoneChain(rawId, tombstones);
		return isStateGrounded(lookupNodeState(states, id, prereqChapter.courseId));
	});
}

function isChapterEligibleForFringe(
	chapter: NaturalChapter,
	chapterById: ReadonlyMap<string, NaturalChapter>,
	states: NodeStateLookup | undefined,
	tombstones: ReadonlyArray<TombstoneEntry>,
): boolean {
	if (chapter.materializationStatus === "skipped") return false;
	const prereqs = chapter.prerequisiteChapterIds ?? [];
	if (prereqs.length === 0) return true;
	return prereqs.every((prereqId) =>
		isChapterPrerequisiteSatisfied(chapterById.get(prereqId), states, tombstones),
	);
}

/**
 * Computes the unlearned Outer Fringe nodes ready for encoding after folding
 * mutual-derivation cycles (Tarjan SCC), resolving tombstones, and checking
 * course lifecycle & natural chapter prerequisite status.
 */
export function computeOuterFringe(input: OuterFringeInput): OuterFringeResult {
	const nowMs = input.nowMs ?? Date.now();
	const warmupThreshold = input.warmupRetentionThreshold ?? DEFAULT_WARMUP_RETENTION_THRESHOLD;
	const tombstones = input.tombstones ?? [];
	const retiredByTombstone = collectRetiredNodeIds(tombstones);

	const courseById = new Map<string, CourseScope>();
	for (const c of input.courses ?? []) {
		courseById.set(c.courseId, c);
	}
	const hasCourseCatalog = courseById.size > 0;
	const stateFor = (id: string, explicitCourseId?: string) =>
		lookupNodeState(input.states, id, explicitCourseId ?? input.primaryCourseByNode?.get(id));

	const chapterById = new Map<string, NaturalChapter>();
	const chaptersByNodeId = new Map<string, NaturalChapter[]>();
	for (const ch of input.chapters ?? []) {
		chapterById.set(ch.chapterId, ch);
		for (const rawNodeId of ch.nodeIds) {
			const nodeId = resolveTombstoneChain(rawNodeId, tombstones);
			const list = chaptersByNodeId.get(nodeId);
			if (list) {
				if (!list.some((existing) => existing.chapterId === ch.chapterId)) list.push(ch);
			} else {
				chaptersByNodeId.set(nodeId, [ch]);
			}
		}
	}

	const deferredIndex = buildDeferredNodeIndex(
		input.deferredNodeIdsByCourse,
		tombstones,
	);

	const activeNodeMap = new Map<
		string,
		{ id: string; courseIds: string[] }
	>();
	const retiredNodeIds = new Set<string>(retiredByTombstone);
	// A node is supporting only when every active row for its resolved id says so;
	// a single concept / language_semantic_rule row keeps it schedulable.
	const supportingNodeIds = new Set<string>();
	const nonSupportingNodeIds = new Set<string>();

	for (const rawNode of input.nodes) {
		const id = resolveTombstoneChain(rawNode.id, tombstones);
		if (retiredByTombstone.has(rawNode.id) && id === rawNode.id) {
			continue;
		}
		const state = stateFor(id);
		if (state?.schedulingPolicy === "shadow_retired") {
			retiredNodeIds.add(id);
			continue;
		}
		if (rawNode.nodeRole === "supporting") {
			supportingNodeIds.add(id);
		} else {
			nonSupportingNodeIds.add(id);
		}

		const chapterCourses = (chaptersByNodeId.get(id) ?? []).map((ch) => ch.courseId);
		const mergedCourseIds = [
			...new Set([...(rawNode.courseIds ?? []), ...chapterCourses]),
		];
		const existing = activeNodeMap.get(id);
		if (existing) {
			for (const cid of mergedCourseIds) {
				if (!existing.courseIds.includes(cid)) existing.courseIds.push(cid);
			}
		} else {
			activeNodeMap.set(id, { id, courseIds: mergedCourseIds });
		}
	}

	for (const id of nonSupportingNodeIds) supportingNodeIds.delete(id);
	for (const id of supportingNodeIds) activeNodeMap.delete(id);

	const remappedChains: Array<Pick<GraphChain, "id" | "premises" | "conclusion">> = [];
	for (const chain of input.chains) {
		const conclusion = resolveTombstoneChain(chain.conclusion, tombstones);
		if (supportingNodeIds.has(conclusion)) continue;
		const premises = [
			...new Set(
				chain.premises
					.map((p) => resolveTombstoneChain(p, tombstones))
					.filter((p) => p !== conclusion && !supportingNodeIds.has(p)),
			),
		];
		// Dropping a supporting premise must never leave the conclusion locked:
		// an emptied premise set means the chain is skipped, not a deadlock.
		if (premises.length === 0) continue;
		remappedChains.push({
			id: chain.id,
			premises,
			conclusion,
		});
	}

	const activeNodes = [...activeNodeMap.values()];
	const folded = foldSccEquivalenceCliques(activeNodes, remappedChains);

	const membersByRep = new Map<string, string[]>();
	for (const [nodeId, rep] of Object.entries(folded.nodeToClique)) {
		const list = membersByRep.get(rep);
		if (list) list.push(nodeId);
		else membersByRep.set(rep, [nodeId]);
	}

	const groundedReps = new Set<string>();
	for (const [rep, memberIds] of membersByRep.entries()) {
		if (memberIds.some((mid) => isStateGrounded(stateFor(mid)))) {
			groundedReps.add(rep);
		}
	}

	const incomingChainsByRep = new Map<string, typeof folded.dagChains>();
	const outDegreeByRep = new Map<string, number>();
	for (const edge of folded.dagEdges) {
		outDegreeByRep.set(edge.from, (outDegreeByRep.get(edge.from) ?? 0) + 1);
	}
	for (const chain of folded.dagChains) {
		const list = incomingChainsByRep.get(chain.conclusion);
		if (list) list.push(chain);
		else incomingChainsByRep.set(chain.conclusion, [chain]);
	}

	const fringeNodes: OuterFringeNode[] = [];
	const blockedNodeIds: string[] = [];

	for (const node of activeNodes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
		const state = stateFor(node.id);
		if (state?.schedulingPolicy === "dormant") {
			continue;
		}
		if (
			isStateGrounded(state) &&
			!input.forceUngroundedNodeIds?.has(node.id)
		) {
			continue;
		}

		// Course lifecycle gate: if courses catalog is present and node belongs to courses,
		// at least one course must be schedulable ("active").
		if (hasCourseCatalog && node.courseIds.length > 0) {
			const anySchedulable = node.courseIds.some((cid) => {
				const course = courseById.get(cid);
				return course ? isCourseSchedulable(course) : false;
			});
			if (!anySchedulable) continue;
		}

		// Course-scoped deferrals: blocked only when every eligible course defers it.
		// A shared node deferred in one course remains ready through another course.
		if (node.courseIds.length === 0) {
			if (isNodeDeferredAnywhere(deferredIndex, node.id)) continue;
		} else {
			const eligibleCourseIds = node.courseIds.filter((cid) => {
				if (!hasCourseCatalog) return true;
				const course = courseById.get(cid);
				return course ? isCourseSchedulable(course) : false;
			});
			if (
				eligibleCourseIds.length === 0 ||
				eligibleCourseIds.every((cid) =>
					isNodeDeferredInCourse(deferredIndex, node.id, cid),
				)
			) {
				continue;
			}
		}

		// Natural chapter gate: if mapped to chapters, at least one chapter in an
		// active course must not be skipped and must satisfy prerequisiteChapterIds.
		const nodeChapters = chaptersByNodeId.get(node.id) ?? [];
		if (nodeChapters.length > 0) {
			const eligibleChapters = nodeChapters.filter((ch) => {
				if (hasCourseCatalog) {
					const course = courseById.get(ch.courseId);
					if (course && !isCourseSchedulable(course)) return false;
				}
				return isChapterEligibleForFringe(ch, chapterById, input.states, tombstones);
			});
			if (eligibleChapters.length === 0) {
				blockedNodeIds.push(node.id);
				continue;
			}
		}

		const rep = folded.nodeToClique[node.id] ?? node.id;
		const incomingChains = incomingChainsByRep.get(rep) ?? [];

		if (incomingChains.length === 0) {
			fringeNodes.push({
				nodeId: node.id,
				cliqueId: rep,
				isRoot: true,
				readyChainIds: [],
				premiseIds: [],
				weakPremiseIds: [],
				outDegree: outDegreeByRep.get(rep) ?? 0,
				courseIds: [...node.courseIds],
				chapterIds: nodeChapters.map((c) => c.chapterId),
			});
			continue;
		}

		const satisfiedChains = incomingChains.filter((chain) =>
			chain.premises.every((pRep) => groundedReps.has(pRep)),
		);
		if (satisfiedChains.length === 0) {
			blockedNodeIds.push(node.id);
			continue;
		}

		// Pick the ready OR chain with the fewest weak premises (and shortest premise set).
		const rankedChains = satisfiedChains
			.map((chain) => {
				const premiseIds: string[] = [];
				const weakPremiseIds: string[] = [];
				for (const pRep of chain.premises) {
					const repMembers = membersByRep.get(pRep) ?? [pRep];
					const groundedMembers = repMembers.filter((mid) =>
						isStateGrounded(stateFor(mid)),
					);
					const bestMember = groundedMembers.sort((a, b) => {
						const rA = estimateStateRetrievability(stateFor(a), nowMs);
						const rB = estimateStateRetrievability(stateFor(b), nowMs);
						return rB - rA;
					})[0] ?? repMembers[0]!;
					premiseIds.push(bestMember);
					const r = estimateStateRetrievability(stateFor(bestMember), nowMs);
					if (r < warmupThreshold) {
						weakPremiseIds.push(bestMember);
					}
				}
				return {
					chainId: chain.id,
					premiseIds,
					weakPremiseIds,
				};
			})
			.sort((a, b) =>
				a.weakPremiseIds.length !== b.weakPremiseIds.length
					? a.weakPremiseIds.length - b.weakPremiseIds.length
					: a.premiseIds.length - b.premiseIds.length,
			);

		const best = rankedChains[0]!;
		fringeNodes.push({
			nodeId: node.id,
			cliqueId: rep,
			isRoot: false,
			readyChainIds: satisfiedChains.map((c) => c.id),
			premiseIds: best.premiseIds,
			weakPremiseIds: best.weakPremiseIds,
			outDegree: outDegreeByRep.get(rep) ?? 0,
			courseIds: [...node.courseIds],
			chapterIds: nodeChapters.map((c) => c.chapterId),
		});
	}

	return {
		fringeNodes,
		blockedNodeIds,
		retiredNodeIds: [...retiredNodeIds].sort(),
		folded,
	};
}
