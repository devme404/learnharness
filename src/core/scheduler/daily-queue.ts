/**
 * Unified MPC Daily Queue Solver (Cognitive Harness 2.0, §3.3).
 *
 * Ranks candidate learning actions using the single scheduling currency:
 *   Priority(a) = E[ΔMilestoneReadiness(a)] / E[Minutes(a)]
 *
 * Enforces:
 *  - Prerequisite decay warmup: inserts a 5-minute `warmup_review` immediately
 *    before a `new_encode` item when any prerequisite has R < 0.75.
 *  - Chapter progression: gates new teaching to the earliest uncovered chapter
 *    by order per course, with grounded external coverage counting as covered.
 *  - Continuous course blocks: keeps warmups, encoding, probes, practice and
 *    reviews for one course together (manual mixed practice is separate).
 *  - Chapter-level external probes: groups eligible l2_probe nodes per
 *    course/chapter into one integrated diagnostic, ordered by chapter and
 *    capped at 20% of available minutes in aggregate.
 *  - Lifecycle & policy filtering: excludes `archived`/`paused`/`planned` courses,
 *    `shadow_retired`/`dormant` nodes, and triage-deferred nodes.
 *  - Energy-level modulation: suppresses high-cost encoding/synthesis when energy is low.
 */

import type { CourseScope, NaturalChapter } from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import { isCourseSchedulable } from "../curriculum/model.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import { learningDateIso } from "../learning-date.ts";
import { resolveDayBudget } from "./budget.ts";
import { orderQueueItemsIntoCourseBlocks } from "./course-block-order.ts";
import {
	buildDeferredNodeIndex,
	isNodeDeferredInCourse,
} from "./deferrals.ts";
import { isDeadlineRisk, microRepairCapMinutes } from "./micro-repair.ts";
import {
	computeOuterFringe,
	DEFAULT_WARMUP_RETENTION_THRESHOLD,
	isStateGrounded,
	lookupNodeState,
} from "./outer-fringe.ts";
import { buildQueueCandidates } from "./queue-candidates.ts";
import { selectQueueBundles } from "./queue-selection.ts";
import type {
	ApplyEnergyAndPriorityFn,
	DailyQueueInput,
	DailyQueueResult,
	NextChapter,
	SchedulableNode,
} from "./queue-types.ts";
import {
	buildMilestoneLinkage,
	isHighLoadTask,
	normalizeEnergyLevel,
} from "./readiness-scoring.ts";
import {
	isConstraintActiveOnDate,
	resolveEffectiveSlotWindows,
} from "./slot-windows.ts";

export { DEFAULT_DAILY_BUDGET_MINUTES } from "./budget.ts";
export {
	WARMUP_REVIEW_MINUTES,
	L2_PROBE_MINUTES,
	L2_PROBE_CAP_RATIO,
	L2_PROBE_ITEM_PREFIX,
	isAutoProbeActivityItemId,
	l2ProbeCapMinutes,
} from "./queue-types.ts";
export type {
	UnplacedQueueItem,
	QueueActionKind,
	QueuePhase,
	QueueItem,
	SchedulableNode,
	DailyQueueInput,
	NextChapter,
	DailyQueueResult,
} from "./queue-types.ts";
export {
	resolveEffectiveSlotWindows,
	effectiveSlotMinutes,
} from "./slot-windows.ts";
export type { TimeSlot, EffectiveSlotWindow } from "./slot-windows.ts";
export {
	normalizeEnergyLevel,
	energyLevelPreset,
} from "./readiness-scoring.ts";
export type { EnergyLevel, EnergyPreset } from "./readiness-scoring.ts";

/**
 * Solves today's budgeted learning queue using the unified MPC objective
 * E[ΔMilestoneReadiness(a)] / E[Minutes(a)].
 */
export function solveDailyQueue(input: DailyQueueInput): DailyQueueResult {
	const nowMs = input.nowMs ?? Date.now();
	const dateIso = learningDateIso(nowMs);
	const energy = normalizeEnergyLevel(input.energyLevel);
	const isLowEnergy = energy < 0.45;
	const tombstones = input.tombstones ?? [];
	const constraints = input.constraints ?? [];
	const activeConstraints = constraints.filter((c) => isConstraintActiveOnDate(c, dateIso));
	const completedProbeItemIds = new Set(input.completedProbeItemIds ?? []);
	const activeProbeItemIds = new Set(input.activeProbeItemIds ?? []);
	for (const itemId of completedProbeItemIds) activeProbeItemIds.delete(itemId);

	const courses = input.courses ?? [];
	const chapters = input.chapters ?? [];
	const milestones = input.milestones ?? [];

	const courseById = new Map<string, CourseScope>();
	for (const c of courses) courseById.set(c.courseId, c);
	const hasCourseCatalog = courseById.size > 0;

	const resolution =
		input.dayBudget ??
		resolveDayBudget({
			dateIso,
			todayIso: dateIso,
			manualTodayMinutes: input.budgetMinutes,
			hardMaxMinutes: input.hardMaxMinutes,
			constraints,
		});
	const knownCourseIds = hasCourseCatalog ? new Set(courseById.keys()) : undefined;
	const slotWindows = resolveEffectiveSlotWindows(input.slots ?? [], knownCourseIds);
	const hasSlots = input.slots !== undefined;
	const slotMinutes = slotWindows.reduce((sum, slot) => sum + slot.end - slot.start, 0);
	const extraPlan = input.extraPlan;
	const requestedExtraMinutes =
		extraPlan && Number.isFinite(extraPlan.minutes)
			? Math.max(0, Math.round(extraPlan.minutes))
			: 0;
	const normalResolutionMinutes = extraPlan
		? Math.max(0, resolution.minutes - requestedExtraMinutes)
		: resolution.minutes;
	const budgetMinutes = hasSlots
		? Math.min(resolution.minutes, slotMinutes)
		: resolution.minutes;
	const normalBudgetMinutes = hasSlots
		? Math.min(normalResolutionMinutes, slotMinutes)
		: normalResolutionMinutes;
	// `budgetMinutes` is the total authorized/available amount for the day
	// (including an explicit extension). Completed minutes consume that total,
	// including confirmed slot capacity; automatic probe caps remain based on
	// the normal day budget rather than the explicit extension.
	const usedMinutesRaw = input.usedMinutes ?? 0;
	const usedMinutes = Number.isFinite(usedMinutesRaw) ? Math.max(0, usedMinutesRaw) : 0;
	const availableMinutes = Math.max(0, budgetMinutes - usedMinutes);
	const normalAvailableMinutes = Math.max(0, normalBudgetMinutes - usedMinutes);
	const rawBudgetMinutes = resolution.rawMinutes;
	const blockedByConstraints = [...resolution.blockedByConstraints];
	const deadlineRisk =
		input.deadlineRisk ??
		isDeadlineRisk({
			milestones,
			courses,
			nowMs,
		});
	const repairCapMinutes = microRepairCapMinutes(budgetMinutes, { deadlineRisk });

	const sortChapters = (a: NaturalChapter, b: NaturalChapter) =>
		a.order - b.order || a.chapterId.localeCompare(b.chapterId);
	const chaptersByNodeId = new Map<string, NaturalChapter[]>();
	const chaptersByCourseId = new Map<string, NaturalChapter[]>();
	for (const ch of chapters) {
		const ownCourse = chaptersByCourseId.get(ch.courseId);
		if (ownCourse) ownCourse.push(ch);
		else chaptersByCourseId.set(ch.courseId, [ch]);
		for (const rawId of ch.nodeIds) {
			const id = resolveTombstoneChain(rawId, tombstones);
			const list = chaptersByNodeId.get(id);
			if (list) {
				if (!list.some((existing) => existing.chapterId === ch.chapterId)) list.push(ch);
			} else {
				chaptersByNodeId.set(id, [ch]);
			}
		}
	}
	for (const list of chaptersByCourseId.values()) list.sort(sortChapters);
	const explicitlyExternallyCoveredChapterKeys = new Set<string>();
	for (const ch of chapters) {
		if (
			typeof ch.externallyCoveredAt === "string" &&
			ch.externallyCoveredAt.trim().length > 0
		) {
			explicitlyExternallyCoveredChapterKeys.add(`${ch.courseId}::${ch.chapterId}`);
		}
	}

	const blockedCourseIds = new Set<string>();
	const frozenNewCourseIds = new Set<string>();
	let globalFreezeNew = false;
	const courseMinuteCaps = new Map<string, number>();

	for (const con of activeConstraints) {
		if (con.kind === "blackout_dates" && con.courseId) {
			blockedCourseIds.add(con.courseId);
			blockedByConstraints.push(con.id);
		} else if (con.kind === "freeze_new") {
			if (con.courseId) frozenNewCourseIds.add(con.courseId);
			else globalFreezeNew = true;
			blockedByConstraints.push(con.id);
		} else if (
			con.kind === "course_cap" &&
			con.courseId &&
			typeof con.maxMinutesPerDay === "number" &&
			Number.isFinite(con.maxMinutesPerDay)
		) {
			courseMinuteCaps.set(con.courseId, Math.max(0, Math.round(con.maxMinutesPerDay)));
		}
	}

	const nodeById = new Map<string, SchedulableNode>();
	for (const n of input.nodes) {
		const id = resolveTombstoneChain(n.id, tombstones);
		const chapterCourses = (chaptersByNodeId.get(id) ?? []).map((ch) => ch.courseId);
		const mergedCourseIds = [...new Set([...(n.courseIds ?? []), ...chapterCourses])];
		const existing = nodeById.get(id);
		if (existing) {
			const mergedRole =
				[existing.nodeRole, n.nodeRole].find(
					(role) => role !== undefined && role !== "supporting",
				) ??
				(existing.nodeRole === "supporting" && n.nodeRole === "supporting"
					? "supporting"
					: undefined);
			const { nodeRole: _droppedRole, ...existingWithoutRole } = existing;
			nodeById.set(id, {
				...existingWithoutRole,
				...(mergedRole ? { nodeRole: mergedRole } : {}),
				courseIds: [...new Set([...(existing.courseIds ?? []), ...mergedCourseIds])],
			});
		} else {
			nodeById.set(id, { ...n, id, courseIds: mergedCourseIds });
		}
	}

	const isNodeCourseEligible = (courseIds: ReadonlyArray<string>): boolean => {
		if (courseIds.length === 0) return !hasCourseCatalog;
		const schedulable = hasCourseCatalog
			? courseIds.filter((cid) => {
					const c = courseById.get(cid);
					return c ? isCourseSchedulable(c) && !blockedCourseIds.has(cid) : false;
				})
			: courseIds.filter((cid) => !blockedCourseIds.has(cid));
		return schedulable.length > 0;
	};

	const chaptersForNodeInCourse = (
		nodeId: string,
		courseId: string | undefined,
	): NaturalChapter[] => {
		if (!courseId) return [];
		return (chaptersByNodeId.get(nodeId) ?? [])
			.filter((ch) => ch.courseId === courseId)
			.sort(sortChapters);
	};

	const chapterForNode = (nodeId: string, courseId: string | undefined): NaturalChapter | undefined =>
		chaptersForNodeInCourse(nodeId, courseId)[0];
	const chapterNodeIndex = (
		chapter: NaturalChapter | undefined,
		nodeId: string,
	): number | undefined => {
		if (!chapter) return undefined;
		const index = chapter.nodeIds.findIndex(
			(rawId) => resolveTombstoneChain(rawId, tombstones) === nodeId,
		);
		return index >= 0 ? index : undefined;
	};

	const deferredIndex = buildDeferredNodeIndex(
		input.deferredNodeIdsByCourse,
		tombstones,
	);
	const excludedItemIds = new Set(input.excludedItemIds ?? []);
	const excludedNodeIndex = buildDeferredNodeIndex(
		input.excludedNodeIdsByCourse,
		tombstones,
	);
	const isNodeExcludedInCourse = (nodeId: string, courseId: string): boolean =>
		excludedNodeIndex.get(courseId)?.has(nodeId) ?? false;
	const isNodeExcludedAnywhere = (nodeId: string): boolean => {
		for (const ids of excludedNodeIndex.values()) {
			if (ids.has(nodeId)) return true;
		}
		return false;
	};
	const isNodeExcludedFor = (nodeId: string, courseId: string | undefined): boolean =>
		courseId ? isNodeExcludedInCourse(nodeId, courseId) : isNodeExcludedAnywhere(nodeId);

	const teachingGapNodeIdsByCourse = new Map<string, Set<string>>();
	const targetedTeachingNodeIds = new Set<string>();
	for (const [courseId, rawIds] of Object.entries(input.teachingGapNodeIdsByCourse ?? {})) {
		const set = teachingGapNodeIdsByCourse.get(courseId) ?? new Set<string>();
		for (const rawId of rawIds) {
			const resolved = resolveTombstoneChain(rawId, tombstones);
			set.add(resolved);
			targetedTeachingNodeIds.add(resolved);
		}
		teachingGapNodeIdsByCourse.set(courseId, set);
	}
	const isTargetedTeachingNode = (nodeId: string, courseId: string | undefined): boolean =>
		targetedTeachingNodeIds.has(nodeId) ||
		(courseId ? teachingGapNodeIdsByCourse.get(courseId)?.has(nodeId) ?? false : false);

	const completedProbeGapNodeIdsByCourse = new Map<string, Set<string>>();
	for (const [courseId, rawIds] of Object.entries(
		input.completedProbeGapNodeIdsByCourse ?? {},
	)) {
		const set = completedProbeGapNodeIdsByCourse.get(courseId) ?? new Set<string>();
		for (const rawId of rawIds) {
			set.add(resolveTombstoneChain(rawId, tombstones));
		}
		completedProbeGapNodeIdsByCourse.set(courseId, set);
	}
	const isCompletedProbeTarget = (
		nodeId: string,
		courseId: string | undefined,
	): boolean =>
		!!courseId &&
		(completedProbeGapNodeIdsByCourse.get(courseId)?.has(nodeId) ?? false);
	const isCompletedProbeGapTarget = (
		nodeId: string,
		courseId: string | undefined,
	): boolean =>
		!!courseId &&
		isCompletedProbeTarget(nodeId, courseId) &&
		(teachingGapNodeIdsByCourse.get(courseId)?.has(nodeId) ?? false);

	const primaryCourseByNode = new Map<string, string>();
	const stateLookup = {
		getNodeState(nodeId: string, courseId?: string): DerivedNodeState | undefined {
			if (
				courseId &&
				input.courseStates &&
				Object.prototype.hasOwnProperty.call(input.courseStates, courseId)
			) {
				return lookupNodeState(input.courseStates[courseId], nodeId);
			}
			return lookupNodeState(input.states, nodeId);
		},
	};
	const lookupState = (nodeId: string, courseId?: string) =>
		stateLookup.getNodeState(nodeId, courseId ?? primaryCourseByNode.get(nodeId));
	const isCompletedProbeReleaseTarget = (
		nodeId: string,
		courseId: string | undefined,
	): boolean => {
		if (!isCompletedProbeTarget(nodeId, courseId)) return false;
		if (isTargetedTeachingNode(nodeId, courseId)) return false;
		const state = stateLookup.getNodeState(nodeId, courseId);
		if (!state) return true;
		if (
			state.schedulingPolicy === "shadow_retired" ||
			state.schedulingPolicy === "dormant"
		) {
			return false;
		}
		// A demonstrated success already grounds the node; mere external coverage
		// (or unseen/imported state) is still released for ordinary teaching.
		return (
			state.grounding !== "derived_once" &&
			state.grounding !== "multiply_grounded"
		);
	};

	const isChapterExplicitlyCovered = (chapter: NaturalChapter): boolean =>
		(typeof chapter.completedAt === "string" && chapter.completedAt.trim().length > 0) ||
		(typeof chapter.externallyCoveredAt === "string" &&
			chapter.externallyCoveredAt.trim().length > 0);

	const isChapterCoveredForProgression = (
		chapter: NaturalChapter,
		courseId: string,
	): boolean => {
		if (isChapterExplicitlyCovered(chapter)) return true;
		const rawNodeIds = [
			...new Set(chapter.nodeIds.map((rawId) => resolveTombstoneChain(rawId, tombstones))),
		];
		// An empty non-skipped chapter is a real skeleton gap, never vacuously covered.
		if (rawNodeIds.length === 0) return false;
		const blockingNodeIds: string[] = [];
		for (const nodeId of rawNodeIds) {
			const node = nodeById.get(nodeId);
			if (!node) continue;
			if (node.nodeRole === "supporting") continue;
			const state = stateLookup.getNodeState(nodeId, courseId);
			if (
				state?.schedulingPolicy === "shadow_retired" ||
				state?.schedulingPolicy === "dormant"
			) {
				continue;
			}
			if (isNodeDeferredInCourse(deferredIndex, nodeId, courseId)) continue;
			blockingNodeIds.push(nodeId);
		}
		// Missing/untouchable/deferred nodes never starve later chapters forever.
		return blockingNodeIds.every((nodeId) =>
			isStateGrounded(stateLookup.getNodeState(nodeId, courseId)),
		);
	};

	const earliestUncoveredChapterByCourse = new Map<string, NaturalChapter>();
	for (const [courseId, ownChapters] of chaptersByCourseId) {
		for (const chapter of ownChapters) {
			if (chapter.materializationStatus === "skipped") continue;
			if (isChapterCoveredForProgression(chapter, courseId)) continue;
			earliestUncoveredChapterByCourse.set(courseId, chapter);
			break;
		}
	}

	// The outline-only frontier is visible without generating or scheduling
	// anything: active, unblocked/unfrozen courses whose earliest uncovered
	// chapter still needs materialization.
	const nextChapters: NextChapter[] = [];
	for (const course of courses) {
		if (!isCourseSchedulable(course)) continue;
		if (blockedCourseIds.has(course.courseId)) continue;
		if (globalFreezeNew || frozenNewCourseIds.has(course.courseId)) continue;
		const chapter = earliestUncoveredChapterByCourse.get(course.courseId);
		if (!chapter) continue;
		if (
			chapter.materializationStatus !== "skeleton" &&
			chapter.materializationStatus !== "queued"
		) {
			continue;
		}
		nextChapters.push({
			courseId: course.courseId,
			chapterId: chapter.chapterId,
			order: chapter.order,
			title: chapter.title,
		});
	}
	nextChapters.sort((a, b) =>
		a.courseId !== b.courseId
			? a.courseId < b.courseId
				? -1
				: 1
			: a.order - b.order || a.chapterId.localeCompare(b.chapterId),
	);

	const isNewEncodeAllowedByChapterGate = (
		nodeId: string,
		courseId: string | undefined,
	): boolean => {
		if (!courseId) return true;
		const ownChapters = chaptersForNodeInCourse(nodeId, courseId);
		if (ownChapters.length === 0) return true;
		const nonSkipped = ownChapters.filter(
			(chapter) => chapter.materializationStatus !== "skipped",
		);
		if (nonSkipped.length === 0) return false;
		const earliest = earliestUncoveredChapterByCourse.get(courseId);
		if (earliest) {
			if (
				nonSkipped.some((chapter) => chapter.chapterId === earliest.chapterId)
			) {
				return true;
			}
		}
		if (!isCompletedProbeReleaseTarget(nodeId, courseId)) return false;
		// Released probe targets in already-covered chapters may be taught as long
		// as they do not jump ahead of the earliest uncovered chapter.
		if (!earliest) return true;
		return nonSkipped.some(
			(chapter) =>
				chapter.order < earliest.order ||
				(chapter.order === earliest.order &&
					chapter.chapterId <= earliest.chapterId),
		);
	};

	const pickPrimaryCourseForNode = (
		nodeId: string,
		courseIds: ReadonlyArray<string>,
	): string | undefined => {
		if (courseIds.length === 0) return undefined;
		const eligible = [...new Set(courseIds)]
			.filter((cid) => {
				if (
					blockedCourseIds.has(cid) ||
					isNodeDeferredInCourse(deferredIndex, nodeId, cid) ||
					(isNodeExcludedInCourse(nodeId, cid) &&
						!isCompletedProbeReleaseTarget(nodeId, cid))
				) {
					return false;
				}
				if (!hasCourseCatalog) return true;
				const c = courseById.get(cid);
				return c ? isCourseSchedulable(c) : false;
			})
			.sort();
		if (eligible.length === 0) return undefined;
		const releaseMatch = eligible.find((cid) =>
			isCompletedProbeReleaseTarget(nodeId, cid),
		);
		if (releaseMatch) return releaseMatch;
		const currentMatch = eligible.find((cid) => {
			const currentId = courseById.get(cid)?.currentChapterId;
			if (!currentId) return false;
			return (chaptersByNodeId.get(nodeId) ?? []).some(
				(ch) => ch.courseId === cid && ch.chapterId === currentId,
			);
		});
		if (currentMatch) return currentMatch;
		// Prefer a course with grounded scoped evidence instead of lending another
		// course's unseen state as primary attribution.
		const groundedMatch = eligible.find((cid) =>
			isStateGrounded(stateLookup.getNodeState(nodeId, cid)),
		);
		return groundedMatch ?? eligible[0];
	};

	const nodeForFringe: SchedulableNode[] = [];
	const forcedFringeNodeIds = new Set<string>();
	for (const node of nodeById.values()) {
		const primary = pickPrimaryCourseForNode(node.id, node.courseIds ?? []);
		if (primary) {
			primaryCourseByNode.set(node.id, primary);
			if (isCompletedProbeReleaseTarget(node.id, primary)) {
				forcedFringeNodeIds.add(node.id);
			}
		}
		if (hasCourseCatalog && !primary) {
			// Keep supporting-role metadata available to the fringe so it can
			// strip supporting premises from chains even when every course
			// defers the supporting node. Supporting rows are never scheduled.
			if (node.nodeRole === "supporting") nodeForFringe.push(node);
			continue;
		}
		nodeForFringe.push(node);
	}

	const fringe = computeOuterFringe({
		nodes: nodeForFringe,
		chains: input.chains,
		tombstones,
		states: stateLookup,
		primaryCourseByNode,
		forceUngroundedNodeIds: forcedFringeNodeIds,
		chapters,
		courses,
		deferredNodeIdsByCourse: input.deferredNodeIdsByCourse,
		nowMs,
		warmupRetentionThreshold: input.warmupRetentionThreshold ?? DEFAULT_WARMUP_RETENTION_THRESHOLD,
	});

	const outDegreeByNode = new Map<string, number>();
	for (const node of nodeById.values()) {
		const rep = fringe.folded.nodeToClique[node.id] ?? node.id;
		const deg = fringe.folded.dagEdges.filter((e) => e.from === rep).length;
		outDegreeByNode.set(node.id, deg);
	}

	const { directMilestonesByNode, ancestorMilestonesByNode } = buildMilestoneLinkage(
		milestones,
		chapters,
		input.chains,
		tombstones,
	);

	const applyEnergyAndPriority: ApplyEnergyAndPriorityFn = (
		node,
		actionKind,
		baseGain,
		minutes,
		state,
	) => {
		let score = baseGain / Math.max(1, minutes);
		let deferredByEnergy = false;
		if (isLowEnergy) {
			if (isHighLoadTask(node, actionKind, state)) {
				score *= 0.35;
				deferredByEnergy = true;
			} else {
				score *= 1.3;
			}
		} else if (energy >= 0.85 && isHighLoadTask(node, actionKind, state)) {
			score *= 1.1;
		}
		return { priorityScore: +score.toFixed(6), deferredByEnergy };
	};

	const { bundles, skippedNodeIds } = buildQueueCandidates({
		fringe,
		chains: input.chains,
		tombstones,
		nodeById,
		courseById,
		hasCourseCatalog,
		activeConstraints,
		nowMs,
		isLowEnergy,
		warmupRetentionThreshold: input.warmupRetentionThreshold,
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
	});

	const {
		encodeUnits,
		practiceItems,
		probeOrderByItemId,
		unplacedItems,
		repairUsedMinutes,
		slotCursors,
	} = selectQueueBundles({
		bundles,
		nowMs,
		hasCourseCatalog,
		courseById,
		nodeById,
		chaptersByNodeId,
		blockedCourseIds,
		courseMinuteCaps,
		explicitlyExternallyCoveredChapterKeys,
		deferredIndex,
		excludedItemIds,
		completedProbeItemIds,
		activeProbeItemIds,
		targetedTeachingNodeIds,
		outDegreeByNode,
		directMilestonesByNode,
		ancestorMilestonesByNode,
		activeConstraints,
		slotWindows,
		hasSlots,
		slotMinutes,
		availableMinutes,
		normalAvailableMinutes,
		normalBudgetMinutes,
		repairCapMinutes,
		extraPlan,
		requestedExtraMinutes,
		chapterForNode,
		chapterNodeIndex,
		isNodeExcludedInCourse,
		isNodeExcludedAnywhere,
		isNodeExcludedFor,
		isCompletedProbeGapTarget,
		isCompletedProbeReleaseTarget,
		pickPrimaryCourseForNode,
		lookupState,
		applyEnergyAndPriority,
	});

	// 4. Sequence: keep each course's warmups, encoding, probes and practice/reviews
	//    in one continuous block. Manual mixed practice is a separate surface.
	const items = orderQueueItemsIntoCourseBlocks({
		encodeUnits,
		practiceItems,
		probeOrderByItemId,
		isLowEnergy,
	});

	const totalMinutes = items.reduce((sum, item) => sum + item.estimatedMinutes, 0);

	return {
		items,
		totalMinutes,
		budgetMinutes,
		rawBudgetMinutes,
		remainingMinutes: Math.max(0, budgetMinutes - usedMinutes - totalMinutes),
		energyLevel: energy,
		blockedByConstraints: [...new Set(blockedByConstraints)],
		budgetAssumption: resolution.assumption,
		slotMinutes,
		unplacedItems,
		outerFringeCount: fringe.fringeNodes.length,
		skippedNodeIds: [...new Set(skippedNodeIds)].sort(),
		deadlineRisk,
		microRepairCapMinutes: repairCapMinutes,
		microRepairMinutes: repairUsedMinutes,
		generalMinutesLeft: Math.max(0, Math.min(budgetMinutes - usedMinutes - totalMinutes, hasSlots
			? slotCursors.reduce((sum, slot) => sum + (slot.courseId ? 0 : slot.end - slot.cursor), 0)
			: budgetMinutes)),
		nextChapters,
	};
}
