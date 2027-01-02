/**
 * Budgeted knapsack selection and explicit extension (`extraPlan`) placement
 * for the unified MPC daily queue solver:
 *  - Phase 3: 50% new-teaching target, obligations & practice/reviews, optional
 *    probes (respecting probe & repair caps), and remainder fill.
 *  - Phase 3b: Reserved `extraPlan` allocation and slot placement.
 */

import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
} from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import { isCourseSchedulable } from "../curriculum/model.ts";
import {
	orderBundlesForSelection,
	type CandidateBundle,
	type ProbeOrder,
} from "./course-block-order.ts";
import {
	isNodeDeferredAnywhere,
	isNodeDeferredInCourse,
} from "./deferrals.ts";
import {
	estimateStateRetrievability,
	isStateGrounded,
} from "./outer-fringe.ts";
import {
	L2_PROBE_MINUTES,
	MS_PER_DAY,
	l2ProbeCapMinutes,
	type ApplyEnergyAndPriorityFn,
	type DailyQueueInput,
	type QueueItem,
	type SchedulableNode,
	type UnplacedQueueItem,
} from "./queue-types.ts";
import { computeExpectedReadinessGain } from "./readiness-scoring.ts";
import {
	formatClockMinutes,
	type EffectiveSlotWindow,
} from "./slot-windows.ts";

export interface SelectedEncodeUnit {
	courseKey: string;
	priority: number;
	items: QueueItem[];
	chapterOrder?: number;
	chapterId?: string;
	targetedTeaching?: boolean;
}

export interface SlotCursor {
	start: number;
	end: number;
	courseId?: string;
	cursor: number;
}

export interface SelectQueueBundlesContext {
	bundles: CandidateBundle[];
	nowMs: number;
	hasCourseCatalog: boolean;
	courseById: ReadonlyMap<string, CourseScope>;
	nodeById: ReadonlyMap<string, SchedulableNode>;
	chaptersByNodeId: ReadonlyMap<string, NaturalChapter[]>;
	blockedCourseIds: ReadonlySet<string>;
	courseMinuteCaps: ReadonlyMap<string, number>;
	explicitlyExternallyCoveredChapterKeys: ReadonlySet<string>;
	deferredIndex: ReadonlyMap<string, ReadonlySet<string>>;
	excludedItemIds: ReadonlySet<string>;
	completedProbeItemIds: ReadonlySet<string>;
	activeProbeItemIds: ReadonlySet<string>;
	targetedTeachingNodeIds: ReadonlySet<string>;
	outDegreeByNode: ReadonlyMap<string, number>;
	directMilestonesByNode: ReadonlyMap<string, Milestone[]>;
	ancestorMilestonesByNode: ReadonlyMap<string, Milestone[]>;
	activeConstraints: ReadonlyArray<ScheduleConstraint>;
	slotWindows: ReadonlyArray<EffectiveSlotWindow>;
	hasSlots: boolean;
	slotMinutes: number;
	availableMinutes: number;
	normalAvailableMinutes: number;
	normalBudgetMinutes: number;
	repairCapMinutes: number;
	extraPlan: DailyQueueInput["extraPlan"];
	requestedExtraMinutes: number;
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
	isCompletedProbeGapTarget: (nodeId: string, courseId: string | undefined) => boolean;
	isCompletedProbeReleaseTarget: (nodeId: string, courseId: string | undefined) => boolean;
	pickPrimaryCourseForNode: (
		nodeId: string,
		courseIds: ReadonlyArray<string>,
	) => string | undefined;
	lookupState: (nodeId: string, courseId?: string) => DerivedNodeState | undefined;
	applyEnergyAndPriority: ApplyEnergyAndPriorityFn;
}

export interface SelectQueueBundlesResult {
	encodeUnits: SelectedEncodeUnit[];
	practiceItems: QueueItem[];
	probeOrderByItemId: Map<string, ProbeOrder>;
	unplacedItems: UnplacedQueueItem[];
	repairUsedMinutes: number;
	slotCursors: SlotCursor[];
}

export function selectQueueBundles(
	ctx: SelectQueueBundlesContext,
): SelectQueueBundlesResult {
	const {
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
	} = ctx;

	// 3. Budgeted knapsack selection: new teaching gets a ~50% target first
	//    (in course/chapter order, with prerequisite warmups), then obligations
	//    and practice/reviews, then optional probes, then any remaining capacity
	//    tops up new teaching. Caps are always based on the total day budget.
	const orderedBundles = orderBundlesForSelection(bundles);

	let remainingMinutes = normalAvailableMinutes;
	let repairUsedMinutes = 0;
	let probeUsedMinutes = 0;
	const probeCapMinutes = l2ProbeCapMinutes(normalBudgetMinutes);
	const priorProbeMinutes =
		new Set([...completedProbeItemIds, ...activeProbeItemIds]).size *
		L2_PROBE_MINUTES;
	const probeOrderByItemId = new Map<string, ProbeOrder>();
	for (const bundle of orderedBundles) {
		if (bundle.primary.actionKind !== "l2_probe") continue;
		const chapterId = bundle.chapterId ?? "";
		probeOrderByItemId.set(bundle.primary.itemId, {
			chapterOrder: bundle.chapterOrder ?? Number.POSITIVE_INFINITY,
			chapterId,
			nodeId: bundle.primary.nodeId,
			explicitlyExternallyCovered:
				chapterId.length > 0 &&
				explicitlyExternallyCoveredChapterKeys.has(
					`${bundle.courseKey}::${chapterId}`,
				),
		});
	}
	const courseUsedMinutes = new Map<string, number>();
	const scheduledNodeIds = new Set<string>();
	const encodeUnits: SelectedEncodeUnit[] = [];
	const practiceItems: QueueItem[] = [];
	const slotCursors: SlotCursor[] = slotWindows.map((slot) => ({
		start: slot.start,
		end: slot.end,
		courseId: slot.courseId,
		cursor: slot.start,
	}));
	const maxSlotLength = slotWindows.reduce(
		(max, slot) => Math.max(max, slot.end - slot.start),
		0,
	);
	const unplacedItems: UnplacedQueueItem[] = [];
	const itemsFitWindow = (
		items: QueueItem[],
		window: { courseId?: string },
	): boolean =>
		window.courseId === undefined ||
		items.every((item) => item.courseId === window.courseId);
	const findSlotFit = (
		items: QueueItem[],
		totalMinutes: number,
	): { place: boolean; slotIndex?: number; start?: number; reason?: string } => {
		if (!hasSlots) return { place: true };
		if (maxSlotLength === 0) {
			return { place: false, reason: "no_confirmed_slots" };
		}
		const index = slotCursors.findIndex(
			(slot) =>
				itemsFitWindow(items, slot) && slot.end - slot.cursor >= totalMinutes,
		);
		if (index !== -1) {
			return { place: true, slotIndex: index, start: slotCursors[index]!.cursor };
		}
		const primary = items[items.length - 1];
		if (primary?.actionKind === "new_encode" && maxSlotLength < 15) {
			return { place: false, reason: "short_slot_favors_review" };
		}
		if (slotMinutes < totalMinutes) {
			return { place: false, reason: "no_confirmed_slot_capacity" };
		}
		return { place: false, reason: "no_slot_fits_activity" };
	};

	type BundleSelectionOutcome =
		| { status: "selected"; netCost: number }
		| { status: "unplaced" | "skipped" };
	const attemptedBundleItemIds = new Set<string>();
	const trySelectBundle = (
		bundle: CandidateBundle,
		options: {
			retryAttempted?: boolean;
			budgetLimit?: number;
			suppressBudgetUnplaced?: boolean;
		} = {},
	): BundleSelectionOutcome => {
		const itemId = bundle.primary.itemId;
		if (excludedItemIds.has(itemId)) return { status: "skipped" };
		if (!options.retryAttempted && attemptedBundleItemIds.has(itemId)) {
			return { status: "skipped" };
		}
		attemptedBundleItemIds.add(itemId);
		const candidateNodeIds =
			bundle.primary.actionKind === "l2_probe" && bundle.primary.probeTargets?.length
				? bundle.primary.probeTargets.map((target) => target.id)
				: [bundle.primary.nodeId];
		if (bundle.primary.actionKind === "l2_probe") {
			if (candidateNodeIds.some((id) => targetedTeachingNodeIds.has(id))) {
				return { status: "skipped" };
			}
			if (
				candidateNodeIds.some((id) =>
					bundle.primary.courseId
						? isNodeExcludedInCourse(id, bundle.primary.courseId)
						: isNodeExcludedAnywhere(id),
				)
			) {
				return { status: "skipped" };
			}
			if (candidateNodeIds.some((id) => scheduledNodeIds.has(id))) {
				return { status: "skipped" };
			}
		} else {
			const isTargetedTeachingBundle =
				bundle.primary.actionKind === "new_encode" &&
				bundle.primary.reasons.includes("targeted_teaching");
			const completedProbeOverride =
				isTargetedTeachingBundle &&
				isCompletedProbeGapTarget(bundle.primary.nodeId, bundle.primary.courseId);
			const completedProbeRelease =
				bundle.primary.actionKind === "new_encode" &&
				!isTargetedTeachingBundle &&
				isCompletedProbeReleaseTarget(
					bundle.primary.nodeId,
					bundle.primary.courseId,
				);
			if (
				isNodeExcludedFor(bundle.primary.nodeId, bundle.primary.courseId) &&
				!completedProbeOverride &&
				!completedProbeRelease
			) {
				return { status: "skipped" };
			}
			if (scheduledNodeIds.has(bundle.primary.nodeId)) {
				return { status: "skipped" };
			}
		}

		const isAutoRepair = bundle.primary.actionKind === "micro_repair";
		if (isAutoRepair && repairUsedMinutes + bundle.primary.estimatedMinutes > repairCapMinutes) {
			unplacedItems.push({
				itemId: bundle.primary.itemId,
				title: bundle.primary.title,
				actionKind: bundle.primary.actionKind,
				estimatedMinutes: bundle.primary.estimatedMinutes,
				reason: "micro_repair_cap",
			});
			return { status: "unplaced" };
		}
		const isExternalProbe = bundle.primary.actionKind === "l2_probe";
		const isReservedActiveProbe =
			isExternalProbe && activeProbeItemIds.has(bundle.primary.itemId);
		if (
			isExternalProbe &&
			!isReservedActiveProbe &&
			priorProbeMinutes + probeUsedMinutes + bundle.primary.estimatedMinutes >
				probeCapMinutes
		) {
			unplacedItems.push({
				itemId: bundle.primary.itemId,
				title: bundle.primary.title,
				actionKind: bundle.primary.actionKind,
				estimatedMinutes: bundle.primary.estimatedMinutes,
				reason: "l2_probe_cap",
			});
			return { status: "unplaced" };
		}

		// Warmups for `new_encode` must precede the encoding item; if a weak premise
		// was already tentatively placed in `practiceItems`, promote it to a 5-min warmup.
		const eligibleWarmups = bundle.warmups.filter(
			(w) =>
				!excludedItemIds.has(w.itemId) &&
				!isNodeExcludedFor(w.nodeId, w.courseId),
		);
		const neededWarmups = eligibleWarmups.filter(
			(w) => !scheduledNodeIds.has(w.nodeId),
		);
		const promotedFromPractice: QueueItem[] = [];
		let refundedMinutes = 0;
		if (bundle.primary.actionKind === "new_encode") {
			for (const w of eligibleWarmups) {
				const pIdx = practiceItems.findIndex(
					(p) =>
						p.nodeId === w.nodeId &&
						!(p.actionKind === "l2_probe" && (p.probeTargets?.length ?? 0) > 1),
				);
				if (pIdx !== -1) {
					const removed = practiceItems[pIdx]!;
					promotedFromPractice.push(removed);
					refundedMinutes += removed.estimatedMinutes;
					if (!neededWarmups.some((nw) => nw.nodeId === w.nodeId)) {
						neededWarmups.push(w);
					}
				}
			}
		}

		const netCost =
			bundle.primary.estimatedMinutes +
			neededWarmups.reduce((s, w) => s + w.estimatedMinutes, 0) -
			refundedMinutes;

		const bundleItems = [...neededWarmups, bundle.primary];
		const placement = findSlotFit(bundleItems, netCost);
		if (!placement.place) {
			unplacedItems.push({
				itemId: bundle.primary.itemId,
				title: bundle.primary.title,
				actionKind: bundle.primary.actionKind,
				estimatedMinutes: bundle.primary.estimatedMinutes,
				reason: placement.reason ?? "no_slot_fits_activity",
			});
			return { status: "unplaced" };
		}

		const budgetLimit = Math.min(
			remainingMinutes,
			Math.max(0, options.budgetLimit ?? remainingMinutes),
		);
		if (netCost > budgetLimit) {
			if (!options.suppressBudgetUnplaced && budgetLimit > 0) {
				unplacedItems.push({
					itemId: bundle.primary.itemId,
					title: bundle.primary.title,
					actionKind: bundle.primary.actionKind,
					estimatedMinutes: bundle.primary.estimatedMinutes,
					reason: "budget_exhausted",
				});
			}
			return { status: "unplaced" };
		}

		// Respect per-course daily cap constraints.
		const cid = bundle.primary.courseId;
		if (cid && courseMinuteCaps.has(cid)) {
			const cap = courseMinuteCaps.get(cid)!;
			const used = courseUsedMinutes.get(cid) ?? 0;
			let sameCourseRefund = 0;
			for (const removed of promotedFromPractice) {
				if (removed.courseId === cid) sameCourseRefund += removed.estimatedMinutes;
			}
			if (
				used -
					sameCourseRefund +
					bundle.primary.estimatedMinutes +
					neededWarmups
						.filter((w) => w.courseId === cid)
						.reduce((s, w) => s + w.estimatedMinutes, 0) >
				cap
			) {
				return { status: "skipped" };
			}
		}

		if (hasSlots && placement.slotIndex !== undefined) {
			const slot = slotCursors[placement.slotIndex]!;
			let itemSlotStart = placement.start ?? slot.cursor;
			for (const item of bundleItems) {
				const start = itemSlotStart;
				const end = start + item.estimatedMinutes;
				item.slot = {
					start: formatClockMinutes(start),
					end: formatClockMinutes(end),
				};
				itemSlotStart = end;
			}
			slot.cursor += netCost;
		}

		for (const removed of promotedFromPractice) {
			const idx = practiceItems.indexOf(removed);
			if (idx !== -1) practiceItems.splice(idx, 1);
			if (removed.courseId) {
				courseUsedMinutes.set(
					removed.courseId,
					Math.max(0, (courseUsedMinutes.get(removed.courseId) ?? 0) - removed.estimatedMinutes),
				);
			}
		}

		for (const w of neededWarmups) {
			scheduledNodeIds.add(w.nodeId);
			if (w.courseId) {
				courseUsedMinutes.set(
					w.courseId,
					(courseUsedMinutes.get(w.courseId) ?? 0) + w.estimatedMinutes,
				);
			}
		}
		if (bundle.primary.actionKind === "new_encode") {
			scheduledNodeIds.add(bundle.primary.nodeId);
			encodeUnits.push({
				courseKey: bundle.courseKey,
				priority: bundle.bundleScore,
				items: [...neededWarmups, bundle.primary],
				...(bundle.chapterOrder !== undefined
					? { chapterOrder: bundle.chapterOrder }
					: {}),
				...(bundle.chapterId !== undefined
					? { chapterId: bundle.chapterId }
					: {}),
				...(bundle.primary.reasons.includes("targeted_teaching")
					? { targetedTeaching: true }
					: {}),
			});
		} else {
			scheduledNodeIds.add(bundle.primary.nodeId);
			if (isExternalProbe) {
				for (const nodeId of candidateNodeIds) scheduledNodeIds.add(nodeId);
			}
			practiceItems.push(bundle.primary);
		}

		remainingMinutes -= netCost;
		if (isAutoRepair) repairUsedMinutes += bundle.primary.estimatedMinutes;
		if (isExternalProbe && !isReservedActiveProbe) {
			probeUsedMinutes += bundle.primary.estimatedMinutes;
		}
		if (cid) {
			courseUsedMinutes.set(
				cid,
				(courseUsedMinutes.get(cid) ?? 0) + bundle.primary.estimatedMinutes,
			);
		}
		for (let i = unplacedItems.length - 1; i >= 0; i -= 1) {
			if (
				unplacedItems[i]!.itemId === itemId &&
				unplacedItems[i]!.reason === "budget_exhausted"
			) {
				unplacedItems.splice(i, 1);
			}
		}
		return { status: "selected", netCost };
	};

	const selectedBundleItemIds = new Set<string>();
	const newBundles = orderedBundles.filter(
		(bundle) => bundle.primary.actionKind === "new_encode",
	);
	const otherBundles = orderedBundles.filter(
		(bundle) => bundle.primary.actionKind !== "new_encode",
	);
	const newTeachingTargetMinutes = Math.ceil(normalAvailableMinutes * 0.5);
	let newTeachingMinutes = 0;
	const runBundle = (bundle: CandidateBundle): BundleSelectionOutcome => {
		const outcome = trySelectBundle(bundle);
		if (outcome.status === "selected") {
			selectedBundleItemIds.add(bundle.primary.itemId);
		}
		return outcome;
	};

	// First pass: prioritized continuous new teaching (course/chapter order and
	// prerequisite warmups) up to the ~50% target.
	for (const bundle of newBundles) {
		if (newTeachingMinutes >= newTeachingTargetMinutes) break;
		if (remainingMinutes <= 0 && practiceItems.length === 0) break;
		const outcome = runBundle(bundle);
		if (outcome.status === "selected") newTeachingMinutes += outcome.netCost;
	}
	// Obligations and practice/reviews next, then probes (existing bucket order).
	for (const bundle of otherBundles) {
		if (remainingMinutes <= 0 && practiceItems.length === 0) break;
		runBundle(bundle);
	}
	// If capacity remains after everything else, top up with more new teaching so
	// a day with only new material still uses the available budget.
	for (const bundle of newBundles) {
		if (selectedBundleItemIds.has(bundle.primary.itemId)) continue;
		if (attemptedBundleItemIds.has(bundle.primary.itemId)) continue;
		if (remainingMinutes <= 0 && practiceItems.length === 0) break;
		const outcome = runBundle(bundle);
		if (outcome.status === "selected") newTeachingMinutes += outcome.netCost;
	}

	// Any unused normal capacity is available after the normal plan; the reserved
	// explicit-extra portion is included in `availableMinutes` but not in
	// `normalAvailableMinutes`, so ordinary work could not consume it.
	const ordinaryUsedMinutes = normalAvailableMinutes - remainingMinutes;
	remainingMinutes = Math.max(0, availableMinutes - ordinaryUsedMinutes);

	// 3b. Extra plan: explicit learner extension gets its reserved portion first,
	//     then allocates matching work for the requested course/preference.
	if (extraPlan) {
		const requestedExtra = requestedExtraMinutes;
		const preference = extraPlan.preference;
		const preferredCourseId =
			typeof extraPlan.courseId === "string" && extraPlan.courseId.trim().length > 0
				? extraPlan.courseId.trim()
				: undefined;
		let preferredCourseAllowed = true;
		if (preferredCourseId) {
			if (blockedCourseIds.has(preferredCourseId)) preferredCourseAllowed = false;
			if (hasCourseCatalog) {
				const preferred = courseById.get(preferredCourseId);
				if (!preferred || !isCourseSchedulable(preferred)) preferredCourseAllowed = false;
			}
		}
		let extraRemaining = preferredCourseAllowed
			? Math.min(remainingMinutes, requestedExtra)
			: 0;
		let extraTeachingSelected = false;
		let extraPracticeSelected = false;

		const markExtraTeaching = (bundle: CandidateBundle): void => {
			if (!bundle.primary.reasons.includes("extra_plan")) {
				bundle.primary.reasons.push("extra_plan");
			}
			const reason = `extra_${preference}_teaching`;
			if (!bundle.primary.reasons.includes(reason)) {
				bundle.primary.reasons.push(reason);
			}
		};

		// Real new teaching bundles (new_encode, including targeted teaching) for
		// explicit repair requests and as an auto fallback when practice has no
		// candidate; explicit new requests select only genuinely new teaching.
		const selectExtraNewTeaching = (
			mode: "all" | "targeted" | "non_targeted",
		): void => {
			if (!preferredCourseAllowed || extraRemaining <= 0) return;
			for (const bundle of newBundles) {
				if (extraRemaining <= 0) break;
				if (bundle.primary.actionKind !== "new_encode") continue;
				const targeted = bundle.primary.reasons.includes("targeted_teaching");
				if (mode === "targeted" && !targeted) continue;
				if (mode === "non_targeted" && targeted) continue;
				if (preferredCourseId && bundle.primary.courseId !== preferredCourseId) {
					continue;
				}
				if (selectedBundleItemIds.has(bundle.primary.itemId)) continue;
				if (scheduledNodeIds.has(bundle.primary.nodeId)) continue;
				const outcome = trySelectBundle(bundle, {
					retryAttempted: true,
					budgetLimit: extraRemaining,
					suppressBudgetUnplaced: true,
				});
				if (outcome.status === "selected") {
					selectedBundleItemIds.add(bundle.primary.itemId);
					markExtraTeaching(bundle);
					extraTeachingSelected = true;
					extraRemaining -= outcome.netCost;
				}
			}
		};

		if (preference === "new") {
			selectExtraNewTeaching("non_targeted");
		} else if (preference === "repair") {
			selectExtraNewTeaching("targeted");
		}

		if (preference !== "new" && extraRemaining >= 8 && preferredCourseAllowed) {
			interface ExtraCandidate {
				node: SchedulableNode;
				courseId?: string;
				state: DerivedNodeState;
				r: number;
				gain: number;
				milestoneIds: string[];
				priorityScore: number;
				deferredByEnergy: boolean;
				rank: number;
				chapterId?: string;
				chapterOrder?: number;
				nodeOrderInChapter?: number;
			}
			const extraCandidates: ExtraCandidate[] = [];
			for (const node of [...nodeById.values()].sort((a, b) =>
				a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
			)) {
				if (node.nodeRole === "supporting") continue;
				if (scheduledNodeIds.has(node.id)) continue;
				if (targetedTeachingNodeIds.has(node.id)) continue;
				const extraItemId = `q:practice_interleave:${node.id}`;
				if (excludedItemIds.has(extraItemId)) continue;
				const courseIdsForNode = node.courseIds ?? [];
				let courseId: string | undefined;
				if (preferredCourseId) {
					const inPreferred =
						courseIdsForNode.includes(preferredCourseId) ||
						(chaptersByNodeId.get(node.id) ?? []).some(
							(ch) => ch.courseId === preferredCourseId,
						);
					if (!inPreferred) continue;
					courseId = preferredCourseId;
				} else {
					courseId = pickPrimaryCourseForNode(node.id, courseIdsForNode);
					if ((hasCourseCatalog || courseIdsForNode.length > 0) && !courseId) continue;
				}
				if (courseId) {
					if (hasCourseCatalog) {
						const course = courseById.get(courseId);
						if (!course || !isCourseSchedulable(course)) continue;
					}
					if (
						blockedCourseIds.has(courseId) ||
						isNodeExcludedInCourse(node.id, courseId) ||
						isNodeDeferredInCourse(deferredIndex, node.id, courseId)
					) {
						continue;
					}
				} else if (
					isNodeExcludedAnywhere(node.id) ||
					(courseIdsForNode.length === 0 &&
						isNodeDeferredAnywhere(deferredIndex, node.id))
				) {
					continue;
				}
				const state = lookupState(node.id, courseId);
				if (!state || !isStateGrounded(state)) continue;
				if (
					state.schedulingPolicy === "shadow_retired" ||
					state.schedulingPolicy === "dormant"
				) {
					continue;
				}
				if (
					state.grounding === "externally_covered" &&
					state.tier === 0 &&
					state.fsrs.reps === 0
				) {
					continue;
				}
				if (state.microRepair?.active) continue;
				const chapter = chapterForNode(node.id, courseId);
				const nodeChapterIndex = chapterNodeIndex(chapter, node.id);
				const r = estimateStateRetrievability(state, nowMs);
				const courseIdsForGain = courseId
					? [courseId]
					: (node.courseIds ?? []);
				const { gain, milestoneIds } = computeExpectedReadinessGain({
					nodeId: node.id,
					courseIds: courseIdsForGain,
					currentR: r,
					projectedR: 0.92,
					outDegree: outDegreeByNode.get(node.id) ?? 0,
					directMilestones: directMilestonesByNode.get(node.id) ?? [],
					ancestorMilestones: ancestorMilestonesByNode.get(node.id) ?? [],
					courseById,
					activeConstraints,
					nowMs,
				});
				const { priorityScore, deferredByEnergy } = applyEnergyAndPriority(
					node,
					"practice_interleave",
					gain,
					8,
					state,
				);
				let preferenceMultiplier = 1;
				if (preference === "auto") {
					preferenceMultiplier = 1 + 0.5 * Math.max(0, 1 - r);
				} else if (preference === "repair") {
					const misconceptionBoost = state.activeMisconceptions.length > 0 ? 2.5 : 1;
					preferenceMultiplier =
						misconceptionBoost * (1 + Math.max(0, 0.85 - r) * 2);
				} else if (preference === "exam") {
					const linked = [
						...(directMilestonesByNode.get(node.id) ?? []),
						...(ancestorMilestonesByNode.get(node.id) ?? []),
					];
					let nearestDays: number | null = null;
					for (const milestone of linked) {
						if (courseId && milestone.courseId !== courseId) continue;
						const dueMs = Date.parse(milestone.dueDate);
						if (!Number.isFinite(dueMs)) continue;
						const days = Math.max(0.25, (dueMs - nowMs) / MS_PER_DAY);
						if (nearestDays === null || days < nearestDays) nearestDays = days;
					}
					preferenceMultiplier =
						nearestDays === null ? 0.1 : 1 + 3 * Math.exp(-nearestDays / 14);
				}
				const rank = +(priorityScore * preferenceMultiplier).toFixed(6);
				extraCandidates.push({
					node,
					courseId,
					state,
					r,
					gain,
					milestoneIds,
					priorityScore,
					deferredByEnergy,
					rank,
					chapterId: chapter?.chapterId,
					...(chapter?.order !== undefined
						? { chapterOrder: chapter.order }
						: {}),
					...(nodeChapterIndex !== undefined
						? { nodeOrderInChapter: nodeChapterIndex }
						: {}),
				});
			}
			extraCandidates.sort((a, b) => {
				const rankDiff = b.rank - a.rank;
				if (rankDiff !== 0) return rankDiff;
				const aChapterOrder = a.chapterOrder ?? Number.POSITIVE_INFINITY;
				const bChapterOrder = b.chapterOrder ?? Number.POSITIVE_INFINITY;
				if (aChapterOrder !== bChapterOrder) return aChapterOrder - bChapterOrder;
				const aChapter = a.chapterId ?? "";
				const bChapter = b.chapterId ?? "";
				if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
				const aNodeOrder = a.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
				const bNodeOrder = b.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
				if (aNodeOrder !== bNodeOrder) return aNodeOrder - bNodeOrder;
				return a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0;
			});
			let orderedExtraCandidates = extraCandidates;
			if (preference === "mixed" && extraCandidates.length > 1) {
				const groups = new Map<string, ExtraCandidate[]>();
				for (const candidate of extraCandidates) {
					const key = `${candidate.courseId ?? ""}::${candidate.chapterId ?? ""}`;
					const list = groups.get(key);
					if (list) list.push(candidate);
					else groups.set(key, [candidate]);
				}
				const groupKeys = [...groups.keys()].sort((a, b) =>
					a < b ? -1 : a > b ? 1 : 0,
				);
				const mixed: ExtraCandidate[] = [];
				let offset = 0;
				let added = true;
				while (added) {
					added = false;
					for (const key of groupKeys) {
						const list = groups.get(key)!;
						if (offset < list.length) {
							mixed.push(list[offset]!);
							added = true;
						}
					}
					offset += 1;
				}
				orderedExtraCandidates = mixed;
			}
			for (const candidate of orderedExtraCandidates) {
				if (extraRemaining < 8) break;
				if (scheduledNodeIds.has(candidate.node.id)) continue;
				const itemId = `q:practice_interleave:${candidate.node.id}`;
				if (excludedItemIds.has(itemId)) continue;
				const cid = candidate.courseId;
				if (cid && courseMinuteCaps.has(cid)) {
					const cap = courseMinuteCaps.get(cid)!;
					const used = courseUsedMinutes.get(cid) ?? 0;
					if (used + 8 > cap) continue;
				}
				const primary: QueueItem = {
					itemId,
					nodeId: candidate.node.id,
					title: candidate.node.name,
					courseId: cid,
					chapterId: candidate.chapterId,
					actionKind: "practice_interleave",
					phase: "interleave_practice",
					estimatedMinutes: 8,
					expectedReadinessGain: candidate.gain,
					priorityScore: candidate.priorityScore,
					retrievability: +candidate.r.toFixed(4),
					milestoneIds: candidate.milestoneIds,
					reasons: [
						"extra_plan",
						`extra_${preference}_practice`,
						...(candidate.deferredByEnergy ? ["low_energy_suppressed"] : []),
					],
					...(candidate.deferredByEnergy ? { deferredByEnergy: true } : {}),
				};
				const placement = findSlotFit([primary], 8);
				if (!placement.place) {
					unplacedItems.push({
						itemId,
						title: primary.title,
						actionKind: primary.actionKind,
						estimatedMinutes: primary.estimatedMinutes,
						reason: placement.reason ?? "no_slot_fits_activity",
					});
					continue;
				}
				if (hasSlots && placement.slotIndex !== undefined) {
					const slot = slotCursors[placement.slotIndex]!;
					const start = placement.start ?? slot.cursor;
					primary.slot = {
						start: formatClockMinutes(start),
						end: formatClockMinutes(start + 8),
					};
					slot.cursor += 8;
				}
				practiceItems.push(primary);
				scheduledNodeIds.add(candidate.node.id);
				extraPracticeSelected = true;
				remainingMinutes -= 8;
				extraRemaining -= 8;
				if (cid) {
					courseUsedMinutes.set(cid, (courseUsedMinutes.get(cid) ?? 0) + 8);
				}
			}
		}

		if (preference === "auto" && extraRemaining > 0) {
			selectExtraNewTeaching("all");
		} else if (
			preference === "repair" &&
			!extraTeachingSelected &&
			!extraPracticeSelected &&
			extraRemaining > 0
		) {
			selectExtraNewTeaching("all");
		}
	}

	return {
		encodeUnits,
		practiceItems,
		probeOrderByItemId,
		unplacedItems,
		repairUsedMinutes,
		slotCursors,
	};
}
