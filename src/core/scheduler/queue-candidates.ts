/**
 * Candidate bundle generation for the unified MPC daily queue solver:
 *  - Phase 1: Outer Fringe (`new_encode` + optional 5-min `warmup_review`)
 *  - Phase 1b: Targeted teaching for verified gaps in externally covered material
 *  - Phase 2: Grounded due/at-risk/misconception reviews, `micro_repair`, and
 *    chapter-level grouped `l2_probe` diagnostics
 */

import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
} from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import type { GraphChain } from "../contracts/graph.ts";
import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import { isCourseSchedulable } from "../curriculum/model.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import type { CandidateBundle } from "./course-block-order.ts";
import {
	isNodeDeferredAnywhere,
	isNodeDeferredInCourse,
} from "./deferrals.ts";
import {
	DEFAULT_WARMUP_RETENTION_THRESHOLD,
	estimateStateRetrievability,
	isStateGrounded,
	type OuterFringeResult,
} from "./outer-fringe.ts";
import {
	L2_PROBE_MINUTES,
	MS_PER_DAY,
	WARMUP_REVIEW_MINUTES,
	type ApplyEnergyAndPriorityFn,
	type QueueActionKind,
	type QueueItem,
	type SchedulableNode,
} from "./queue-types.ts";
import { computeExpectedReadinessGain } from "./readiness-scoring.ts";

export interface BuildQueueCandidatesContext {
	fringe: OuterFringeResult;
	chains: ReadonlyArray<Pick<GraphChain, "id" | "premises" | "conclusion">>;
	tombstones: ReadonlyArray<TombstoneEntry>;
	nodeById: ReadonlyMap<string, SchedulableNode>;
	courseById: ReadonlyMap<string, CourseScope>;
	hasCourseCatalog: boolean;
	activeConstraints: ReadonlyArray<ScheduleConstraint>;
	nowMs: number;
	isLowEnergy: boolean;
	warmupRetentionThreshold?: number;
	blockedCourseIds: ReadonlySet<string>;
	frozenNewCourseIds: ReadonlySet<string>;
	globalFreezeNew: boolean;
	deferredIndex: ReadonlyMap<string, ReadonlySet<string>>;
	excludedItemIds: ReadonlySet<string>;
	completedProbeItemIds: ReadonlySet<string>;
	teachingGapNodeIdsByCourse: ReadonlyMap<string, ReadonlySet<string>>;
	targetedTeachingNodeIds: ReadonlySet<string>;
	outDegreeByNode: ReadonlyMap<string, number>;
	directMilestonesByNode: ReadonlyMap<string, Milestone[]>;
	ancestorMilestonesByNode: ReadonlyMap<string, Milestone[]>;
	isNodeCourseEligible: (courseIds: ReadonlyArray<string>) => boolean;
	chaptersForNodeInCourse: (
		nodeId: string,
		courseId: string | undefined,
	) => NaturalChapter[];
	chapterForNode: (
		nodeId: string,
		courseId: string | undefined,
	) => NaturalChapter | undefined;
	chapterNodeIndex: (
		chapter: NaturalChapter | undefined,
		nodeId: string,
	) => number | undefined;
	isNodeExcludedInCourse: (nodeId: string, courseId: string) => boolean;
	isNodeExcludedAnywhere: (nodeId: string) => boolean;
	isNodeExcludedFor: (nodeId: string, courseId: string | undefined) => boolean;
	isTargetedTeachingNode: (nodeId: string, courseId: string | undefined) => boolean;
	isCompletedProbeGapTarget: (nodeId: string, courseId: string | undefined) => boolean;
	isCompletedProbeReleaseTarget: (nodeId: string, courseId: string | undefined) => boolean;
	isNewEncodeAllowedByChapterGate: (nodeId: string, courseId: string | undefined) => boolean;
	pickPrimaryCourseForNode: (
		nodeId: string,
		courseIds: ReadonlyArray<string>,
	) => string | undefined;
	lookupState: (nodeId: string, courseId?: string) => DerivedNodeState | undefined;
	applyEnergyAndPriority: ApplyEnergyAndPriorityFn;
}

export interface BuildQueueCandidatesResult {
	bundles: CandidateBundle[];
	skippedNodeIds: string[];
}

export function buildQueueCandidates(
	ctx: BuildQueueCandidatesContext,
): BuildQueueCandidatesResult {
	const {
		fringe,
		chains,
		tombstones,
		nodeById,
		courseById,
		hasCourseCatalog,
		activeConstraints,
		nowMs,
		isLowEnergy,
		warmupRetentionThreshold,
		blockedCourseIds,
		frozenNewCourseIds,
		globalFreezeNew,
		deferredIndex,
		excludedItemIds,
		completedProbeItemIds,
		teachingGapNodeIdsByCourse,
		targetedTeachingNodeIds,
		outDegreeByNode,
		directMilestonesByNode,
		ancestorMilestonesByNode,
		isNodeCourseEligible,
		chaptersForNodeInCourse,
		chapterForNode,
		chapterNodeIndex,
		isNodeExcludedInCourse,
		isNodeExcludedAnywhere,
		isNodeExcludedFor,
		isTargetedTeachingNode,
		isCompletedProbeGapTarget,
		isCompletedProbeReleaseTarget,
		isNewEncodeAllowedByChapterGate,
		pickPrimaryCourseForNode,
		lookupState,
		applyEnergyAndPriority,
	} = ctx;

	const bundles: CandidateBundle[] = [];
	const skippedNodeIds: string[] = [...fringe.retiredNodeIds];

	// 1. Candidate bundles from Outer Fringe (`new_encode` + optional 5-min `warmup_review`).
	const bundledItemIds = new Set<string>();
	const fringeNodeIds = new Set<string>();
	for (const fNode of fringe.fringeNodes) {
		fringeNodeIds.add(fNode.nodeId);
		const node = nodeById.get(fNode.nodeId);
		if (!node) continue;
		const courseIds = fNode.courseIds;
		if (!isNodeCourseEligible(courseIds)) {
			skippedNodeIds.push(node.id);
			continue;
		}
		let primaryCourseId = pickPrimaryCourseForNode(node.id, courseIds);
		if (
			isNodeExcludedFor(node.id, primaryCourseId) &&
			!isCompletedProbeReleaseTarget(node.id, primaryCourseId)
		) {
			skippedNodeIds.push(node.id);
			continue;
		}
		if (hasCourseCatalog && !primaryCourseId) {
			skippedNodeIds.push(node.id);
			continue;
		}
		const targetedForFringe = isTargetedTeachingNode(node.id, primaryCourseId);
		if (
			primaryCourseId &&
			!targetedForFringe &&
			!isNewEncodeAllowedByChapterGate(node.id, primaryCourseId)
		) {
			const fallbackCourseId = [...new Set(courseIds)]
				.filter((cid) => cid !== primaryCourseId)
				.filter(
					(cid) =>
						!blockedCourseIds.has(cid) &&
						!isNodeDeferredInCourse(deferredIndex, node.id, cid) &&
						(!isNodeExcludedInCourse(node.id, cid) ||
							isCompletedProbeReleaseTarget(node.id, cid)),
				)
				.filter((cid) => {
					if (!hasCourseCatalog) return true;
					const course = courseById.get(cid);
					return course ? isCourseSchedulable(course) : false;
				})
				.filter((cid) => isNewEncodeAllowedByChapterGate(node.id, cid))
				.filter(
					(cid) => !globalFreezeNew && !frozenNewCourseIds.has(cid),
				)
				.sort()[0];
			if (fallbackCourseId) primaryCourseId = fallbackCourseId;
			else continue;
		}
		if (
			isNodeExcludedFor(node.id, primaryCourseId) &&
			!isCompletedProbeReleaseTarget(node.id, primaryCourseId)
		) {
			skippedNodeIds.push(node.id);
			continue;
		}
		const fringeItemId = `q:new_encode:${node.id}`;
		if (excludedItemIds.has(fringeItemId) || bundledItemIds.has(fringeItemId)) {
			continue;
		}
		if (globalFreezeNew || (primaryCourseId && frozenNewCourseIds.has(primaryCourseId))) {
			continue;
		}

		const chapter = chapterForNode(node.id, primaryCourseId);
		const nodeChapterIndex = chapterNodeIndex(chapter, node.id);
		const estMinutes =
			chapter?.estimatedMinutes && chapter.nodeIds.length > 0
				? Math.min(25, Math.max(10, Math.round(chapter.estimatedMinutes / chapter.nodeIds.length)))
				: 15;

		const { gain, milestoneIds } = computeExpectedReadinessGain({
			nodeId: node.id,
			courseIds,
			currentR: 0,
			projectedR: 0.88,
			outDegree: fNode.outDegree,
			directMilestones: directMilestonesByNode.get(node.id) ?? [],
			ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
			courseById,
			activeConstraints,
			nowMs,
		});

		const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
			node,
			"new_encode",
			gain,
			estMinutes,
		);

		const primary: QueueItem = {
			itemId: fringeItemId,
			nodeId: node.id,
			title: node.name,
			courseId: primaryCourseId,
			chapterId: chapter?.chapterId,
			actionKind: "new_encode",
			phase: "encode",
			estimatedMinutes: estMinutes,
			expectedReadinessGain: gain,
			priorityScore,
			retrievability: targetedForFringe
				? +estimateStateRetrievability(lookupState(node.id, primaryCourseId), nowMs).toFixed(4)
				: 0,
			milestoneIds,
			reasons: [
				...(targetedForFringe
					? ["targeted_teaching", "verified_external_gap"]
					: ["outer_fringe_ready"]),
				...(deferredByEnergy ? ["low_energy_suppressed"] : []),
			],
			...(deferredByEnergy ? { deferredByEnergy: true } : {}),
		};

		const warmups: QueueItem[] = [];
		const warmupThreshold =
			warmupRetentionThreshold ?? DEFAULT_WARMUP_RETENTION_THRESHOLD;
		for (const weakId of fNode.weakPremiseIds) {
			const weakNode = nodeById.get(weakId);
			if (!weakNode) continue;
			const weakCourseIds = weakNode.courseIds ?? [];
			const weakPrimary = pickPrimaryCourseForNode(weakId, weakCourseIds);
			if ((hasCourseCatalog || weakCourseIds.length > 0) && !weakPrimary) continue;
			if (weakCourseIds.length === 0 && isNodeDeferredAnywhere(deferredIndex, weakId)) {
				continue;
			}
			if (isNodeExcludedFor(weakId, weakPrimary)) continue;
			const weakState = lookupState(weakId, weakPrimary);
			if (
				weakState?.schedulingPolicy === "shadow_retired" ||
				weakState?.schedulingPolicy === "dormant" ||
				weakState?.microRepair?.active
			) {
				continue;
			}
			const weakR = estimateStateRetrievability(weakState, nowMs);
			if (!(weakR < warmupThreshold)) continue;
			const warmupItemId = `q:warmup:${weakId}:for:${node.id}`;
			if (excludedItemIds.has(warmupItemId)) continue;
			const weakGain = computeExpectedReadinessGain({
				nodeId: weakId,
				courseIds: weakPrimary ? [weakPrimary] : (weakNode.courseIds ?? courseIds),
				currentR: weakR,
				projectedR: 0.9,
				outDegree: outDegreeByNode.get(weakId) ?? 1,
				directMilestones: directMilestonesByNode.get(weakId) ?? [],
				ancestorMilestones: ancestorMilestonesByNode.get(weakId) ?? [],
				courseById,
				activeConstraints,
				nowMs,
			});
			warmups.push({
				itemId: warmupItemId,
				nodeId: weakId,
				title: weakNode.name,
				courseId: weakPrimary,
				chapterId: chapterForNode(weakId, weakPrimary)?.chapterId,
				actionKind: "warmup_review",
				phase: "warmup",
				estimatedMinutes: WARMUP_REVIEW_MINUTES,
				expectedReadinessGain: weakGain.gain,
				priorityScore: +(weakGain.gain / WARMUP_REVIEW_MINUTES).toFixed(6),
				retrievability: +weakR.toFixed(4),
				isWarmupForNodeId: node.id,
				milestoneIds: weakGain.milestoneIds,
				reasons: ["prerequisite_decay_warmup"],
			});
		}

		const totalMinutes =
			primary.estimatedMinutes + warmups.reduce((sum, w) => sum + w.estimatedMinutes, 0);
		const totalGain =
			primary.expectedReadinessGain +
			warmups.reduce((sum, w) => sum + w.expectedReadinessGain, 0);
		const bundleScore = isLowEnergy
			? priorityScore
			: +(totalGain / Math.max(1, totalMinutes)).toFixed(6);

		bundles.push({
			primary,
			warmups,
			totalMinutes,
			totalGain,
			bundleScore,
			courseKey: primaryCourseId ?? "__general__",
			obligation: false,
			...(chapter
				? {
						chapterOrder: chapter.order,
						chapterId: chapter.chapterId,
						...(nodeChapterIndex !== undefined
							? { nodeOrderInChapter: nodeChapterIndex }
							: {}),
				  }
				: {}),
		});
		bundledItemIds.add(primary.itemId);
	}

	// 1b. Targeted teaching for verified gaps in externally covered material.
	// These are new_encode sessions and are never charged against the probe cap.
	for (const [courseId, gapNodeIds] of [...teachingGapNodeIdsByCourse.entries()].sort(
		([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
	)) {
		const course = courseById.get(courseId);
		if (hasCourseCatalog && (!course || !isCourseSchedulable(course))) continue;
		if (blockedCourseIds.has(courseId)) continue;
		if (globalFreezeNew || frozenNewCourseIds.has(courseId)) continue;
		for (const nodeId of [...gapNodeIds].sort()) {
			const node = nodeById.get(nodeId);
			if (!node || node.nodeRole === "supporting") continue;
			const completedProbeOverride = isCompletedProbeGapTarget(node.id, courseId);
			if (isNodeExcludedInCourse(node.id, courseId) && !completedProbeOverride) continue;
			if (isNodeDeferredInCourse(deferredIndex, node.id, courseId)) continue;
			const itemId = `q:new_encode:${node.id}`;
			if (excludedItemIds.has(itemId) || bundledItemIds.has(itemId)) continue;
			const state = lookupState(node.id, courseId);
			if (
				state?.schedulingPolicy === "shadow_retired" ||
				state?.schedulingPolicy === "dormant"
			) {
				continue;
			}
			const ownChapters = chaptersForNodeInCourse(node.id, courseId);
			const nonSkippedChapters = ownChapters.filter(
				(ch) => ch.materializationStatus !== "skipped",
			);
			if (ownChapters.length > 0 && nonSkippedChapters.length === 0) continue;
			const chapter = nonSkippedChapters[0] ?? chapterForNode(node.id, courseId);
			const nodeChapterIndex = chapterNodeIndex(chapter, node.id);
			const estMinutes =
				chapter?.estimatedMinutes && chapter.nodeIds.length > 0
					? Math.min(25, Math.max(10, Math.round(chapter.estimatedMinutes / chapter.nodeIds.length)))
					: 15;
			const r = estimateStateRetrievability(state, nowMs);
			const courseIdsForNode = [courseId];
			const { gain, milestoneIds } = computeExpectedReadinessGain({
				nodeId: node.id,
				courseIds: courseIdsForNode,
				currentR: r,
				projectedR: 0.9,
				outDegree: outDegreeByNode.get(node.id) ?? 0,
				directMilestones: directMilestonesByNode.get(node.id) ?? [],
				ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
				courseById,
				activeConstraints,
				nowMs,
			});
			const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
				node,
				"new_encode",
				gain,
				estMinutes,
				state,
			);
			const primary: QueueItem = {
				itemId,
				nodeId: node.id,
				title: node.name,
				courseId,
				chapterId: chapter?.chapterId,
				actionKind: "new_encode",
				phase: "encode",
				estimatedMinutes: estMinutes,
				expectedReadinessGain: gain,
				priorityScore,
				retrievability: +r.toFixed(4),
				milestoneIds,
				reasons: [
					"targeted_teaching",
					"verified_external_gap",
					...(deferredByEnergy ? ["low_energy_suppressed"] : []),
				],
				...(deferredByEnergy ? { deferredByEnergy: true } : {}),
			};
			const warmups: QueueItem[] = [];
			const warmupThreshold =
				warmupRetentionThreshold ?? DEFAULT_WARMUP_RETENTION_THRESHOLD;
			const weakPremiseCandidates = new Set<string>();
			for (const chain of chains) {
				if (resolveTombstoneChain(chain.conclusion, tombstones) !== node.id) continue;
				for (const rawPremise of chain.premises) {
					const prem = resolveTombstoneChain(rawPremise, tombstones);
					if (prem !== node.id) weakPremiseCandidates.add(prem);
				}
			}
			for (const weakId of [...weakPremiseCandidates].sort()) {
				const weakNode = nodeById.get(weakId);
				if (!weakNode || weakNode.nodeRole === "supporting") continue;
				const weakCourseIds = weakNode.courseIds ?? [];
				const weakPrimary = pickPrimaryCourseForNode(weakId, weakCourseIds);
				if ((hasCourseCatalog || weakCourseIds.length > 0) && !weakPrimary) continue;
				if (weakCourseIds.length === 0 && isNodeDeferredAnywhere(deferredIndex, weakId)) {
					continue;
				}
				if (isNodeExcludedFor(weakId, weakPrimary)) continue;
				const weakState = lookupState(weakId, weakPrimary ?? courseId);
				if (!isStateGrounded(weakState)) continue;
				if (
					weakState?.schedulingPolicy === "shadow_retired" ||
					weakState?.schedulingPolicy === "dormant" ||
					weakState?.microRepair?.active
				) {
					continue;
				}
				const weakR = estimateStateRetrievability(weakState, nowMs);
				if (!(weakR < warmupThreshold)) continue;
				const warmupItemId = `q:warmup:${weakId}:for:${node.id}`;
				if (excludedItemIds.has(warmupItemId)) continue;
				const weakGain = computeExpectedReadinessGain({
					nodeId: weakId,
					courseIds: weakPrimary ? [weakPrimary] : courseIdsForNode,
					currentR: weakR,
					projectedR: 0.9,
					outDegree: outDegreeByNode.get(weakId) ?? 1,
					directMilestones: directMilestonesByNode.get(weakId) ?? [],
					ancestorMilestones: ancestorMilestonesByNode.get(weakId) ?? [],
					courseById,
					activeConstraints,
					nowMs,
				});
				warmups.push({
					itemId: warmupItemId,
					nodeId: weakId,
					title: weakNode.name,
					courseId: weakPrimary,
					chapterId: chapterForNode(weakId, weakPrimary)?.chapterId,
					actionKind: "warmup_review",
					phase: "warmup",
					estimatedMinutes: WARMUP_REVIEW_MINUTES,
					expectedReadinessGain: weakGain.gain,
					priorityScore: +(weakGain.gain / WARMUP_REVIEW_MINUTES).toFixed(6),
					retrievability: +weakR.toFixed(4),
					isWarmupForNodeId: node.id,
					milestoneIds: weakGain.milestoneIds,
					reasons: ["prerequisite_decay_warmup"],
				});
			}
			const totalMinutes =
				primary.estimatedMinutes + warmups.reduce((sum, w) => sum + w.estimatedMinutes, 0);
			const totalGain =
				primary.expectedReadinessGain +
				warmups.reduce((sum, w) => sum + w.expectedReadinessGain, 0);
			const bundleScore = isLowEnergy
				? priorityScore
				: +(totalGain / Math.max(1, totalMinutes)).toFixed(6);
			bundles.push({
				primary,
				warmups,
				totalMinutes,
				totalGain,
				bundleScore,
				courseKey: courseId,
				obligation: false,
				...(chapter
					? {
							chapterOrder: chapter.order,
							chapterId: chapter.chapterId,
							...(nodeChapterIndex !== undefined
								? { nodeOrderInChapter: nodeChapterIndex }
								: {}),
					  }
					: {}),
			});
			bundledItemIds.add(primary.itemId);
		}
	}

	// 2. Candidate bundles for already-grounded due / at-risk / misconception nodes.
	interface PendingProbeTarget {
		id: string;
		name: string;
		statement: string;
		gain: number;
		milestoneIds: string[];
		retrievability: number;
	}
	interface PendingProbeGroup {
		courseId?: string;
		chapterId?: string;
		chapterTitle?: string;
		chapterOrder: number;
		targets: PendingProbeTarget[];
	}
	const pendingProbeGroups = new Map<string, PendingProbeGroup>();
	for (const node of [...nodeById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
		if (fringeNodeIds.has(node.id)) continue;
		// Supporting nodes assist a concept's derivation; they never own a queue slot.
		if (node.nodeRole === "supporting") continue;
		const courseIds = node.courseIds ?? [];
		if (!isNodeCourseEligible(courseIds)) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		const primaryCourseId = pickPrimaryCourseForNode(node.id, courseIds);
		if ((hasCourseCatalog || courseIds.length > 0) && !primaryCourseId) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		if (courseIds.length === 0 && isNodeDeferredAnywhere(deferredIndex, node.id)) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		if (isNodeExcludedFor(node.id, primaryCourseId)) continue;
		const chapter = chapterForNode(node.id, primaryCourseId);
		const state = lookupState(node.id, primaryCourseId);
		if (!state) continue;
		if (
			state.schedulingPolicy === "shadow_retired" ||
			state.schedulingPolicy === "dormant"
		) {
			if (!skippedNodeIds.includes(node.id)) skippedNodeIds.push(node.id);
			continue;
		}
		if (!isStateGrounded(state)) continue;
		const r = estimateStateRetrievability(state, nowMs);
		const course = primaryCourseId ? courseById.get(primaryCourseId) : undefined;
		const minBand = course?.targetRetentionBand[0] ?? 0.82;
		const isDue = state.fsrs.due > 0 && state.fsrs.due <= nowMs + MS_PER_DAY;
		const repairState = state.microRepair;
		const repairActive = repairState?.active === true;
		const repairDue = repairActive && repairState.dueAtMs !== null && repairState.dueAtMs <= nowMs;
		// A near-due FSRS review must not requeue a pending repair under another name.
		if (repairActive && !repairDue) continue;
		const needsExternalProbe =
			state.grounding === "externally_covered" &&
			state.tier === 0 &&
			state.fsrs.reps === 0;

		if (
			!isDue &&
			r >= minBand &&
			!repairDue &&
			!needsExternalProbe
		) {
			continue;
		}

		let actionKind: QueueActionKind;
		let estMinutes: number;
		const reasons: string[] = [];

		if (needsExternalProbe) {
			actionKind = "l2_probe";
			estMinutes = L2_PROBE_MINUTES;
			reasons.push("external_coverage_probe");
		} else if (repairDue) {
			actionKind = "micro_repair";
			estMinutes = 7;
			reasons.push(
				state.activeMisconceptions.length > 0 ? "active_misconception" : "unverified_regime",
				"micro_repair_due",
			);
			if (repairState?.highConfidence === true) {
				reasons.push("high_confidence_error_delayed_retest");
			}
		} else if (state.tier >= 1 && state.fsrs.reps >= 1) {
			actionKind = "practice_interleave";
			estMinutes = 8;
			reasons.push(isDue ? "fsrs_due" : "retention_below_band");
		} else {
			actionKind = "review_recall";
			estMinutes = 6;
			reasons.push(isDue ? "fsrs_due" : "retention_below_band");
		}

		const { gain, milestoneIds } = computeExpectedReadinessGain({
			nodeId: node.id,
			courseIds,
			currentR: r,
			projectedR: 0.92,
			outDegree: outDegreeByNode.get(node.id) ?? 0,
			directMilestones: directMilestonesByNode.get(node.id) ?? [],
			ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
			courseById,
			activeConstraints,
			nowMs,
		});

		if (actionKind === "l2_probe") {
			// A verified teaching gap is taught directly, never diagnosed again today.
			if (targetedTeachingNodeIds.has(node.id)) continue;
			const ownChapters = chaptersForNodeInCourse(node.id, primaryCourseId);
			const nonSkippedChapters = ownChapters.filter(
				(ch) => ch.materializationStatus !== "skipped",
			);
			if (ownChapters.length > 0 && nonSkippedChapters.length === 0) {
				continue;
			}
			const probeChapter = nonSkippedChapters[0] ?? chapter;
			const courseKey = primaryCourseId ?? "__general__";
			const chapterId = probeChapter?.chapterId;
			const groupKey = chapterId
				? `${courseKey}::chapter::${chapterId}`
				: `${courseKey}::node::${node.id}`;
			const existing = pendingProbeGroups.get(groupKey);
			const group: PendingProbeGroup =
				existing ?? {
					...(primaryCourseId ? { courseId: primaryCourseId } : {}),
					...(chapterId ? { chapterId } : {}),
					...(probeChapter?.title ? { chapterTitle: probeChapter.title } : {}),
					chapterOrder: probeChapter ? probeChapter.order : Number.POSITIVE_INFINITY,
					targets: [],
				};
			group.targets.push({
				id: node.id,
				name: node.name,
				statement:
					typeof node.statement === "string" && node.statement.trim()
						? node.statement
						: node.name,
				gain,
				milestoneIds,
				retrievability: r,
			});
			if (!existing) pendingProbeGroups.set(groupKey, group);
			continue;
		}

		const isReviewObligation = isDue || state.fsrs.state === 3;
		const repairBoost =
			actionKind === "micro_repair"
				? repairState?.highConfidence === true
					? 1.6
					: 1.25
				: 1.0;
		const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
			node,
			actionKind,
			gain * repairBoost,
			estMinutes,
			state,
		);
		if (deferredByEnergy) reasons.push("low_energy_suppressed");

		const primaryChapter = chapterForNode(node.id, primaryCourseId);
		const primaryChapterNodeIndex = chapterNodeIndex(primaryChapter, node.id);
		const groundedItemId = `q:${actionKind}:${node.id}`;
		if (excludedItemIds.has(groundedItemId) || bundledItemIds.has(groundedItemId)) continue;
		const primary: QueueItem = {
			itemId: groundedItemId,
			nodeId: node.id,
			title: node.name,
			courseId: primaryCourseId,
			chapterId: primaryChapter?.chapterId,
			actionKind,
			phase: "interleave_practice",
			estimatedMinutes: estMinutes,
			expectedReadinessGain: +(gain * repairBoost).toFixed(6),
			priorityScore,
			retrievability: +r.toFixed(4),
			milestoneIds,
			reasons,
			...(deferredByEnergy ? { deferredByEnergy: true } : {}),
		};

		bundles.push({
			primary,
			warmups: [],
			totalMinutes: estMinutes,
			totalGain: primary.expectedReadinessGain,
			bundleScore: priorityScore,
			courseKey: primaryCourseId ?? "__general__",
			obligation: isReviewObligation,
			...(actionKind === "micro_repair"
				? { highConfidenceRepair: repairState?.highConfidence === true }
				: {}),
			...(primaryChapter
				? {
						chapterOrder: primaryChapter.order,
						chapterId: primaryChapter.chapterId,
						...(primaryChapterNodeIndex !== undefined
							? { nodeOrderInChapter: primaryChapterNodeIndex }
							: {}),
				  }
				: {}),
		});
		bundledItemIds.add(primary.itemId);
	}

	// Build one integrated diagnostic per course/chapter (single-node chapters included).
	for (const group of pendingProbeGroups.values()) {
		const targets = [...group.targets]
			.filter(
				(target) =>
					!targetedTeachingNodeIds.has(target.id) &&
					!(group.courseId
						? isNodeExcludedInCourse(target.id, group.courseId)
						: isNodeExcludedAnywhere(target.id)),
			)
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		if (targets.length === 0) continue;
		const representative = targets[0]!;
		const totalGain = +targets
			.reduce((sum, target) => sum + target.gain, 0)
			.toFixed(6);
		const milestoneIds = [...new Set(targets.flatMap((target) => target.milestoneIds))];
		const baseScore = totalGain / Math.max(1, L2_PROBE_MINUTES);
		const priorityScore = +((isLowEnergy ? baseScore * 1.3 : baseScore)).toFixed(6);
		const courseKey = group.courseId ?? "__general__";
		const itemId = group.chapterId
			? `q:l2_probe:chapter:${courseKey}:${group.chapterId}`
			: `q:l2_probe:node:${courseKey}:${representative.id}`;
		if (completedProbeItemIds.has(itemId) || excludedItemIds.has(itemId)) continue;
		const title =
			typeof group.chapterTitle === "string" && group.chapterTitle.trim().length > 0
				? group.chapterTitle
				: representative.name;
		const primary: QueueItem = {
			itemId,
			nodeId: representative.id,
			title,
			...(group.courseId ? { courseId: group.courseId } : {}),
			...(group.chapterId ? { chapterId: group.chapterId } : {}),
			actionKind: "l2_probe",
			phase: "interleave_practice",
			estimatedMinutes: L2_PROBE_MINUTES,
			expectedReadinessGain: totalGain,
			priorityScore,
			retrievability: +representative.retrievability.toFixed(4),
			milestoneIds,
			reasons: ["external_coverage_probe"],
			probeTargets: targets.map((target) => ({
				id: target.id,
				name: target.name,
				statement: target.statement,
			})),
		};
		bundles.push({
			primary,
			warmups: [],
			totalMinutes: L2_PROBE_MINUTES,
			totalGain,
			bundleScore: priorityScore,
			courseKey,
			obligation: false,
			chapterOrder: group.chapterOrder,
			...(group.chapterId ? { chapterId: group.chapterId } : {}),
		});
		bundledItemIds.add(primary.itemId);
	}

	return { bundles, skippedNodeIds };
}
