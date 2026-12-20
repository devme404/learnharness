/**
 * Today follow-on teaching forecast.
 *
 * Pure, local-only planning for spare minutes after today's actionable queue.
 * It iteratively calls the real `solveDailyQueue` with simulated grounded
 * assumptions for only the lessons selected so far (today's ready lessons plus
 * earlier forecast rounds). Nothing here persists evidence, marks completion,
 * or invents real learner data; every simulated state exists only in local
 * cloned lookups for this forecast.
 */

import {
	createInitialDerivedNodeState,
	isCourseSchedulable,
	isStateGrounded,
	learningDateIso,
	lookupNodeState,
	resolveDayBudget,
	resolveEffectiveSlotWindows,
	resolveTombstoneChain,
	solveDailyQueue,
	type DailyQueueInput,
	type DailyQueueResult,
	type DerivedNodeState,
	type NaturalChapter,
	type NodeStateLookup,
	type QueueItem,
	type ScheduleConstraint,
	type ScopedGraphNode,
	type TimeSlot,
} from "../core/index.ts";

const MS_PER_DAY = 86_400_000;
const MAX_CONTINUATION_SOLVER_CALLS = 24;
const MAX_CONTINUATION_ITEMS = 64;
const SIMULATED_RETENTION_DAYS = 3;

export interface ContinuationItem {
	courseId: string;
	chapterId: string;
	nodeId: string;
	title: string;
	estimatedMinutes: number;
	unlockAfter: string;
}

export interface QueueContinuation {
	items: ContinuationItem[];
	totalMinutes: number;
	unallocatedMinutes: number;
	blockers: string[];
}

export interface BuildQueueContinuationInput {
	input: DailyQueueInput;
	result: DailyQueueResult;
}

interface MutableStateLookup {
	overrides: Map<string, DerivedNodeState>;
	set(nodeId: string, state: DerivedNodeState): void;
	get(nodeId: string, courseId?: string): DerivedNodeState | undefined;
	lookup: NodeStateLookup;
}

function createMutableLookup(
	base: NodeStateLookup | undefined,
): MutableStateLookup {
	const overrides = new Map<string, DerivedNodeState>();
	return {
		overrides,
		set(nodeId, state) {
			overrides.set(nodeId, state);
		},
		get(nodeId, courseId) {
			return overrides.get(nodeId) ?? lookupNodeState(base, nodeId, courseId);
		},
		lookup: {
			getNodeState(nodeId: string, courseId?: string) {
				const overridden = overrides.get(nodeId);
				if (overridden) return overridden;
				return lookupNodeState(base, nodeId, courseId);
			},
		},
	};
}

interface OccupiedClockInterval {
	start: number;
	end: number;
}

function parseSlotClockMinutes(value: string): number | null {
	const match = /^(\d{2}):(\d{2})$/.exec(value);
	if (!match) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
	if (hour === 24 && minute !== 0) return null;
	return hour * 60 + minute;
}

function formatSlotClockMinutes(total: number): string {
	const clamped = Math.max(0, Math.min(1440, Math.round(total)));
	return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
}

function collectOccupiedSlotIntervals(
	items: ReadonlyArray<QueueItem>,
): OccupiedClockInterval[] {
	const intervals: OccupiedClockInterval[] = [];
	for (const item of items) {
		if (!item.slot) continue;
		const start = parseSlotClockMinutes(item.slot.start);
		const end = parseSlotClockMinutes(item.slot.end);
		if (start === null || end === null || start >= end) continue;
		intervals.push({ start, end });
	}
	return intervals;
}

function mergeClockIntervals(
	intervals: ReadonlyArray<OccupiedClockInterval>,
): OccupiedClockInterval[] {
	const sorted = intervals
		.filter((interval) => interval.start < interval.end)
		.map((interval) => ({ ...interval }))
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: OccupiedClockInterval[] = [];
	for (const interval of sorted) {
		const last = merged[merged.length - 1];
		if (last && interval.start <= last.end) {
			last.end = Math.max(last.end, interval.end);
		} else {
			merged.push(interval);
		}
	}
	return merged;
}

function remainingSlotsAfterOccupancy(
	baseSlots: ReadonlyArray<TimeSlot>,
	knownCourseIds: ReadonlySet<string> | undefined,
	occupied: ReadonlyArray<OccupiedClockInterval>,
): { slots: TimeSlot[]; minutes: number } {
	const mergedOccupied = mergeClockIntervals(occupied);
	const windows = resolveEffectiveSlotWindows(baseSlots, knownCourseIds);
	const slots: TimeSlot[] = [];
	let minutes = 0;
	for (const window of windows) {
		let segments: OccupiedClockInterval[] = [
			{ start: window.start, end: window.end },
		];
		for (const block of mergedOccupied) {
			const next: OccupiedClockInterval[] = [];
			for (const segment of segments) {
				if (block.end <= segment.start || block.start >= segment.end) {
					next.push(segment);
					continue;
				}
				if (block.start > segment.start) {
					next.push({ start: segment.start, end: block.start });
				}
				if (block.end < segment.end) {
					next.push({ start: block.end, end: segment.end });
				}
			}
			segments = next;
		}
		for (const segment of segments) {
			if (segment.start >= segment.end) continue;
			slots.push({
				start: formatSlotClockMinutes(segment.start),
				end: formatSlotClockMinutes(segment.end),
				...(window.courseId !== undefined
					? { courseId: window.courseId }
					: {}),
			});
			minutes += segment.end - segment.start;
		}
	}
	return { slots, minutes };
}

function hasOwn(
	record: object,
	key: string,
): boolean {
	return Object.prototype.hasOwnProperty.call(record, key);
}

function cloneWithSimulatedGrounding(
	previous: DerivedNodeState | undefined,
	nodeId: string,
	nowMs: number,
): DerivedNodeState {
	const base = previous ?? createInitialDerivedNodeState(nodeId);
	return {
		...base,
		nodeId,
		// A selected lesson is assumed to have landed as a first derivation for
		// forecasting only. Never upgrade stronger existing evidence.
		grounding:
			base.grounding === "multiply_grounded"
				? "multiply_grounded"
				: "derived_once",
		fsrs: {
			...base.fsrs,
			due: nowMs + SIMULATED_RETENTION_DAYS * MS_PER_DAY,
			stability: Math.max(base.fsrs.stability, SIMULATED_RETENTION_DAYS),
			difficulty: base.fsrs.difficulty > 0 ? base.fsrs.difficulty : 5,
			lastAnchorMs: nowMs,
			implicitStreak: 0,
			reps: Math.max(1, base.fsrs.reps),
			state: 2,
		},
	};
}

function isConstraintActiveOnDate(
	constraint: ScheduleConstraint,
	dateIso: string,
): boolean {
	if (!constraint.active) return false;
	if (constraint.startDate && dateIso < constraint.startDate.slice(0, 10)) return false;
	if (constraint.endDate && dateIso > constraint.endDate.slice(0, 10)) return false;
	return true;
}

function pluralMinutes(minutes: number): string {
	return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export function buildQueueContinuation(
	params: BuildQueueContinuationInput,
): QueueContinuation {
	const { input, result } = params;
	const nowMs = input.nowMs ?? Date.now();
	const dateIso = learningDateIso(nowMs);
	const tombstones = input.tombstones ?? [];
	const spareMinutes = Math.max(0, Math.floor(result.remainingMinutes));

	const nodeById = new Map<
		string,
		Pick<ScopedGraphNode, "id" | "name"> &
			Partial<Pick<ScopedGraphNode, "courseIds" | "nodeRole" | "statement">>
	>();
	for (const node of input.nodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		const existing = nodeById.get(id);
		if (!existing || existing.nodeRole === "supporting") {
			nodeById.set(id, node);
		}
	}

	const courseById = new Map(
		(input.courses ?? []).map((course) => [course.courseId, course]),
	);
	const chapterById = new Map<string, NaturalChapter>();
	const chaptersByCourse = new Map<string, NaturalChapter[]>();
	for (const chapter of input.chapters ?? []) {
		chapterById.set(chapter.chapterId, chapter);
		const list = chaptersByCourse.get(chapter.courseId) ?? [];
		list.push(chapter);
		chaptersByCourse.set(chapter.courseId, list);
	}
	for (const list of chaptersByCourse.values()) {
		list.sort(
			(a, b) =>
				a.order - b.order || a.chapterId.localeCompare(b.chapterId),
		);
	}

	const deferredNodeSets = new Map<string, Set<string>>();
	for (const [courseId, rawIds] of Object.entries(
		input.deferredNodeIdsByCourse ?? {},
	)) {
		deferredNodeSets.set(
			courseId,
			new Set(rawIds.map((id) => resolveTombstoneChain(id, tombstones))),
		);
	}

	const originalState = (
		nodeId: string,
		courseId: string | undefined,
	): DerivedNodeState | undefined => {
		if (
			courseId &&
			input.courseStates &&
			hasOwn(input.courseStates, courseId)
		) {
			return lookupNodeState(input.courseStates[courseId], nodeId);
		}
		return lookupNodeState(input.states, nodeId, courseId);
	};
	const originallyGrounded = (
		nodeId: string,
		courseId: string | undefined,
	): boolean => isStateGrounded(originalState(nodeId, courseId));

	const originallyCoversChapter = (
		chapter: NaturalChapter,
	): boolean => {
		if (
			(typeof chapter.completedAt === "string" &&
				chapter.completedAt.trim().length > 0) ||
			(typeof chapter.externallyCoveredAt === "string" &&
				chapter.externallyCoveredAt.trim().length > 0)
		) {
			return true;
		}
		const rawNodeIds = [
			...new Set(
				chapter.nodeIds.map((rawId) =>
					resolveTombstoneChain(rawId, tombstones),
				),
			),
		];
		if (rawNodeIds.length === 0) return false;
		const blockingNodeIds: string[] = [];
		const deferred = deferredNodeSets.get(chapter.courseId);
		for (const nodeId of rawNodeIds) {
			const node = nodeById.get(nodeId);
			if (!node) continue;
			if (node.nodeRole === "supporting") continue;
			const state = originalState(nodeId, chapter.courseId);
			if (
				state?.schedulingPolicy === "shadow_retired" ||
				state?.schedulingPolicy === "dormant"
			) {
				continue;
			}
			if (deferred?.has(nodeId)) continue;
			blockingNodeIds.push(nodeId);
		}
		return blockingNodeIds.every((nodeId) =>
			originallyGrounded(nodeId, chapter.courseId),
		);
	};

	// Cloned per-course state lookups plus a global fallback. Original maps are
	// never mutated.
	const courseLookups = new Map<string, MutableStateLookup>();
	const globalLookup = createMutableLookup(input.states);
	const getCourseLookup = (courseId: string): MutableStateLookup => {
		const existing = courseLookups.get(courseId);
		if (existing) return existing;
		const base =
			input.courseStates && hasOwn(input.courseStates, courseId)
				? input.courseStates[courseId]
				: undefined;
		const created = createMutableLookup(base);
		courseLookups.set(courseId, created);
		return created;
	};
	const addSimulatedGrounded = (
		nodeId: string,
		courseId: string | undefined,
	): void => {
		if (!nodeById.has(nodeId)) return;
		const target =
			courseId && input.courseStates && hasOwn(input.courseStates, courseId)
				? getCourseLookup(courseId)
				: globalLookup;
		if (target.overrides.has(nodeId)) return;
		const previous = target.get(nodeId, courseId);
		target.set(
			nodeId,
			cloneWithSimulatedGrounding(previous, nodeId, nowMs),
		);
	};

	const seenNodeIds = new Set<string>();
	const excludedItemIds = new Set<string>(input.excludedItemIds ?? []);
	const selectedByNode = new Map<
		string,
		{ title: string; chapterId?: string; courseId?: string }
	>();
	const courseSpentMinutes = new Map<string, number>();

	const addCourseMinutes = (courseId: string | undefined, minutes: number) => {
		if (!courseId) return;
		courseSpentMinutes.set(
			courseId,
			(courseSpentMinutes.get(courseId) ?? 0) + minutes,
		);
	};

	// Today's actionable result is unchanged; derive local exclusions and
	// simulated grounding assumptions only for selected ready new lessons.
	for (const item of result.items) {
		seenNodeIds.add(item.nodeId);
		excludedItemIds.add(item.itemId);
		addCourseMinutes(item.courseId, item.estimatedMinutes);
		if (item.actionKind !== "new_encode") continue;
		if (!nodeById.has(item.nodeId)) continue;
		selectedByNode.set(item.nodeId, {
			title: item.title,
			chapterId: item.chapterId,
			courseId: item.courseId,
		});
		addSimulatedGrounded(item.nodeId, item.courseId);
	}

	const continuationItems: ContinuationItem[] = [];
	const blockers: string[] = [];
	const addBlocker = (message: string) => {
		if (message && !blockers.includes(message)) blockers.push(message);
	};
	const skippedUnmaterializedChapterTitles = new Set<string>();
	let lastRoundResult: DailyQueueResult | undefined;
	let lastRoundRemainingMinutes = spareMinutes;
	let totalMinutes = 0;
	let forecastSpentMinutes = 0;
	let ordinarySpentMinutes = 0;
	let extensionSpentMinutes = 0;
	let solverCalls = 0;

	const baseUsedMinutes = Math.max(0, input.usedMinutes ?? 0);
	const actualTotalMinutes = result.totalMinutes;
	const baseExcludedNodeIdsByCourse = input.excludedNodeIdsByCourse;
	const hasSlots = input.slots !== undefined;
	const knownCourseIds =
		hasSlots && input.courses && input.courses.length > 0
			? new Set(input.courses.map((course) => course.courseId))
			: undefined;
	const occupiedSlotIntervals: OccupiedClockInterval[] = hasSlots
		? collectOccupiedSlotIntervals(result.items)
		: [];
	const extraPlan = input.extraPlan;
	const requestedExtraMinutes =
		extraPlan && Number.isFinite(extraPlan.minutes)
			? Math.max(0, Math.round(extraPlan.minutes))
			: 0;
	const extraPreference = extraPlan?.preference;
	const extraCourseId =
		typeof extraPlan?.courseId === "string" && extraPlan.courseId.trim().length > 0
			? extraPlan.courseId.trim()
			: undefined;
	const resolution =
		input.dayBudget ??
		resolveDayBudget({
			dateIso,
			todayIso: dateIso,
			manualTodayMinutes: input.budgetMinutes,
			hardMaxMinutes: input.hardMaxMinutes,
			constraints: input.constraints ?? [],
		});
	const normalResolutionMinutes = extraPlan
		? Math.max(0, resolution.minutes - requestedExtraMinutes)
		: resolution.minutes;
	const slotMinutes = hasSlots
		? resolveEffectiveSlotWindows(input.slots ?? [], knownCourseIds).reduce(
				(sum, slot) => sum + slot.end - slot.start,
				0,
			)
		: undefined;
	const normalBudgetMinutes = hasSlots
		? Math.min(normalResolutionMinutes, slotMinutes ?? 0)
		: normalResolutionMinutes;
	const normalAvailableMinutes = Math.max(
		0,
		normalBudgetMinutes - baseUsedMinutes,
	);
	const extraNodeIds = new Set<string>();
	let extraActualMinutes = 0;
	if (extraPlan) {
		for (const item of result.items) {
			if (!item.reasons.includes("extra_plan")) continue;
			extraActualMinutes += item.estimatedMinutes;
			extraNodeIds.add(item.nodeId);
		}
		for (const item of result.items) {
			if (item.reasons.includes("extra_plan")) continue;
			if (
				item.isWarmupForNodeId &&
				extraNodeIds.has(item.isWarmupForNodeId)
			) {
				extraActualMinutes += item.estimatedMinutes;
			}
		}
	}
	const ordinaryActualMinutes = extraPlan
		? Math.max(0, actualTotalMinutes - extraActualMinutes)
		: actualTotalMinutes;
	const ordinaryUnusedMinutes = extraPlan
		? Math.min(
				spareMinutes,
				Math.max(0, Math.floor(normalAvailableMinutes - ordinaryActualMinutes)),
			)
		: spareMinutes;
	const extensionUnusedMinutes = extraPlan
		? Math.max(0, spareMinutes - ordinaryUnusedMinutes)
		: 0;

	const describeUnlockAfter = (
		item: Pick<QueueItem, "courseId" | "chapterId" | "nodeId">,
	): string => {
		const dependencyTitles: string[] = [];
		const addDependency = (title: string | undefined) => {
			const trimmed = title?.trim();
			if (!trimmed || dependencyTitles.includes(trimmed)) return;
			dependencyTitles.push(trimmed);
		};

		const chapter = item.chapterId
			? chapterById.get(item.chapterId)
			: undefined;
		if (item.courseId && chapter) {
			const courseChapters = chaptersByCourse.get(item.courseId) ?? [];
			let nearestPriorUncovered: NaturalChapter | undefined;
			for (const other of courseChapters) {
				if (other.chapterId === chapter.chapterId) continue;
				if (other.materializationStatus === "skipped") continue;
				const isPrior =
					other.order < chapter.order ||
					(other.order === chapter.order &&
						other.chapterId.localeCompare(chapter.chapterId) < 0);
				if (!isPrior) continue;
				if (originallyCoversChapter(other)) continue;
				nearestPriorUncovered = other;
			}
			if (nearestPriorUncovered) {
				addDependency(
					nearestPriorUncovered.title.trim() || "the previous chapter",
				);
			}
			for (const prereqId of chapter.prerequisiteChapterIds ?? []) {
				const prereq = chapterById.get(prereqId);
				if (!prereq || prereq.chapterId === chapter.chapterId) continue;
				if (prereq.chapterId === nearestPriorUncovered?.chapterId) continue;
				if (originallyCoversChapter(prereq)) continue;
				addDependency(prereq.title.trim() || "the prerequisite chapter");
			}
		}

		for (const chain of input.chains) {
			if (
				resolveTombstoneChain(chain.conclusion, tombstones) !== item.nodeId
			) {
				continue;
			}
			for (const rawPremise of chain.premises) {
				const premiseId = resolveTombstoneChain(rawPremise, tombstones);
				if (premiseId === item.nodeId) continue;
				const selected = selectedByNode.get(premiseId);
				if (!selected) continue;
				const selectedChapterTitle = selected.chapterId
					? chapterById.get(selected.chapterId)?.title.trim()
					: undefined;
				if (
					selectedChapterTitle &&
					dependencyTitles.includes(selectedChapterTitle)
				) {
					continue;
				}
				addDependency(selected.title);
			}
		}

		if (dependencyTitles.length === 0) return "the previous step";
		return dependencyTitles.slice(0, 3).join(", ");
	};

	const activeCourseCapById = new Map<string, number>();
	for (const constraint of input.constraints ?? []) {
		if (!isConstraintActiveOnDate(constraint, dateIso)) continue;
		if (
			constraint.kind === "course_cap" &&
			constraint.courseId &&
			typeof constraint.maxMinutesPerDay === "number" &&
			Number.isFinite(constraint.maxMinutesPerDay)
		) {
			activeCourseCapById.set(
				constraint.courseId,
				Math.max(0, Math.round(constraint.maxMinutesPerDay)),
			);
		}
	}

	const buildAdjustedConstraints = (): ScheduleConstraint[] => {
		const constraints = input.constraints ?? [];
		return constraints.map((constraint) => {
			if (
				constraint.kind !== "course_cap" ||
				!constraint.courseId ||
				typeof constraint.maxMinutesPerDay !== "number" ||
				!Number.isFinite(constraint.maxMinutesPerDay)
			) {
				return constraint;
			}
			const spent = courseSpentMinutes.get(constraint.courseId) ?? 0;
			return {
				...constraint,
				maxMinutesPerDay: Math.max(
					0,
					Math.round(constraint.maxMinutesPerDay) - spent,
				),
			};
		});
	};

	const buildForecastInput = (
		mode: "ordinary" | "extension",
	): DailyQueueInput => {
		const { extraPlan: _extraPlan, ...baseInput } = input;
		const courseStates: Record<string, NodeStateLookup> | undefined =
			baseInput.courseStates
				? Object.fromEntries(
						Object.entries(baseInput.courseStates).map(([courseId, lookup]) => [
							courseId,
							courseLookups.get(courseId)?.lookup ?? lookup,
						]),
					)
				: undefined;
		const forecastSlots = hasSlots
			? remainingSlotsAfterOccupancy(
					baseInput.slots ?? [],
					knownCourseIds,
					occupiedSlotIntervals,
				)
			: undefined;
		const phaseResolution =
			mode === "extension"
				? {
						...resolution,
						minutes: extensionUnusedMinutes,
						rawMinutes: extensionUnusedMinutes,
					}
				: extraPlan
					? {
							...resolution,
							minutes: normalResolutionMinutes,
							rawMinutes: Math.max(
								0,
								resolution.rawMinutes - requestedExtraMinutes,
							),
						}
					: resolution;
		let forecastUsedMinutes =
			mode === "extension"
				? extensionSpentMinutes
				: baseUsedMinutes + ordinaryActualMinutes + ordinarySpentMinutes;
		if (forecastSlots) {
			// Occupied slots are removed from the forecast's time windows and their
			// minutes must not also be deducted from the remaining budget.
			const capacity = Math.max(
				0,
				Math.min(phaseResolution.minutes, forecastSlots.minutes),
			);
			const desiredAvailable = Math.max(
				0,
				mode === "extension"
					? extensionUnusedMinutes - extensionSpentMinutes
					: ordinaryUnusedMinutes - ordinarySpentMinutes,
			);
			forecastUsedMinutes = Math.max(0, capacity - desiredAvailable);
		}
		const extensionBudget: Partial<DailyQueueInput> =
			mode === "extension"
				? {
						extraPlan: {
							minutes: extensionUnusedMinutes,
							preference: "new",
							...(extraCourseId ? { courseId: extraCourseId } : {}),
						},
						dayBudget: phaseResolution,
						budgetMinutes: extensionUnusedMinutes,
					}
				: extraPlan
					? {
							dayBudget: phaseResolution,
							budgetMinutes: normalResolutionMinutes,
						}
					: {};
		return {
			...baseInput,
			...(courseStates ? { courseStates } : {}),
			states: baseInput.courseStates
				? baseInput.states
				: globalLookup.lookup,
			...((forecastSlots ? { slots: forecastSlots.slots } : {})),
			...extensionBudget,
			usedMinutes: forecastUsedMinutes,
			excludedItemIds: [...excludedItemIds].sort(),
			constraints: buildAdjustedConstraints(),
			...(baseExcludedNodeIdsByCourse
				? { excludedNodeIdsByCourse: baseExcludedNodeIdsByCourse }
				: {}),
		};
	};

	const acceptRoundNewItems = (
		roundResult: DailyQueueResult,
		phaseRemainingMinutes: number,
		acceptItem: (item: QueueItem) => boolean,
	): { accepted: number; acceptedMinutes: number } => {
		const roundNewItems = roundResult.items.filter(
			(item) => item.actionKind === "new_encode",
		);
		let accepted = 0;
		let acceptedMinutes = 0;
		for (const item of roundNewItems) {
			if (continuationItems.length >= MAX_CONTINUATION_ITEMS) break;
			if (!acceptItem(item)) {
				excludedItemIds.add(item.itemId);
				continue;
			}
			if (!item.courseId || !item.chapterId) continue;
			if (seenNodeIds.has(item.nodeId)) continue;
			const chapter = chapterById.get(item.chapterId);
			if (!chapter) continue;
			if (chapter.materializationStatus !== "materialized") {
				skippedUnmaterializedChapterTitles.add(
					chapter.title.trim() || "the next chapter",
				);
				excludedItemIds.add(item.itemId);
				continue;
			}
			const node = nodeById.get(item.nodeId);
			if (!node || node.nodeRole === "supporting") {
				excludedItemIds.add(item.itemId);
				continue;
			}
			const warmupMinutes = roundResult.items
				.filter(
					(candidate) =>
						candidate.actionKind === "warmup_review" &&
						candidate.isWarmupForNodeId === item.nodeId,
				)
				.reduce((sum, candidate) => sum + candidate.estimatedMinutes, 0);
			const estimatedMinutes =
				Math.max(0, Math.round(item.estimatedMinutes)) +
				Math.max(0, Math.round(warmupMinutes));
			if (estimatedMinutes <= 0) continue;
			const remainingForPhase = Math.max(
				0,
				phaseRemainingMinutes - acceptedMinutes,
			);
			if (estimatedMinutes > remainingForPhase) {
				addBlocker(
					`Next lesson "${item.title}" needs ${pluralMinutes(estimatedMinutes)}; ${pluralMinutes(remainingForPhase)} remain.`,
				);
				excludedItemIds.add(item.itemId);
				continue;
			}
			const unlockAfter = describeUnlockAfter(item);
			continuationItems.push({
				courseId: item.courseId,
				chapterId: item.chapterId,
				nodeId: item.nodeId,
				title: item.title,
				estimatedMinutes,
				unlockAfter,
			});
			seenNodeIds.add(item.nodeId);
			excludedItemIds.add(item.itemId);
			selectedByNode.set(item.nodeId, {
				title: item.title,
				chapterId: item.chapterId,
				courseId: item.courseId,
			});
			addSimulatedGrounded(item.nodeId, item.courseId);
			addCourseMinutes(item.courseId, estimatedMinutes);
			totalMinutes += estimatedMinutes;
			forecastSpentMinutes += estimatedMinutes;
			acceptedMinutes += estimatedMinutes;
			accepted += 1;
		}
		// Also exclude non-teaching items returned alongside selected teaching so
		// they never consume a later round's budget or repeat as busywork.
		for (const item of roundResult.items) {
			if (item.actionKind === "new_encode") continue;
			excludedItemIds.add(item.itemId);
		}
		return { accepted, acceptedMinutes };
	};

	const excludeNonTeachingRoundItems = (
		roundResult: DailyQueueResult,
	): boolean => {
		let addedExclusion = false;
		for (const item of roundResult.items) {
			if (excludedItemIds.has(item.itemId)) continue;
			excludedItemIds.add(item.itemId);
			addedExclusion = true;
		}
		return addedExclusion;
	};

	while (
		solverCalls < MAX_CONTINUATION_SOLVER_CALLS &&
		continuationItems.length < MAX_CONTINUATION_ITEMS &&
		ordinarySpentMinutes < ordinaryUnusedMinutes
	) {
		solverCalls += 1;
		const roundResult = solveDailyQueue(buildForecastInput("ordinary"));
		lastRoundResult = roundResult;
		if (hasSlots) {
			occupiedSlotIntervals.push(
				...collectOccupiedSlotIntervals(roundResult.items),
			);
		}
		const roundNewItems = roundResult.items.filter(
			(item) => item.actionKind === "new_encode",
		);
		if (roundNewItems.length === 0) {
			// Exclude any non-teaching work the forecaster surfaced so a later call
			// still focuses on follow-on teaching instead of repeating busywork.
			if (!excludeNonTeachingRoundItems(roundResult)) break;
			continue;
		}
		const outcome = acceptRoundNewItems(
			roundResult,
			Math.min(
				ordinaryUnusedMinutes - ordinarySpentMinutes,
				spareMinutes - totalMinutes,
			),
			() => true,
		);
		ordinarySpentMinutes += outcome.acceptedMinutes;
		lastRoundRemainingMinutes = Math.max(
			0,
			ordinaryUnusedMinutes - ordinarySpentMinutes,
		);
		if (outcome.accepted === 0) break;
	}

	if (
		extraPlan &&
		extensionUnusedMinutes > 0 &&
		(extraPreference === "auto" || extraPreference === "new")
	) {
		while (
			solverCalls < MAX_CONTINUATION_SOLVER_CALLS &&
			continuationItems.length < MAX_CONTINUATION_ITEMS &&
			extensionSpentMinutes < extensionUnusedMinutes &&
			totalMinutes < spareMinutes
		) {
			solverCalls += 1;
			const roundResult = solveDailyQueue(buildForecastInput("extension"));
			lastRoundResult = roundResult;
			if (hasSlots) {
				occupiedSlotIntervals.push(
					...collectOccupiedSlotIntervals(roundResult.items),
				);
			}
			const roundNewItems = roundResult.items.filter(
				(item) => item.actionKind === "new_encode",
			);
			if (roundNewItems.length === 0) {
				if (!excludeNonTeachingRoundItems(roundResult)) break;
				continue;
			}
			const outcome = acceptRoundNewItems(
				roundResult,
				Math.min(
					extensionUnusedMinutes - extensionSpentMinutes,
					spareMinutes - totalMinutes,
				),
				(item) => !extraCourseId || item.courseId === extraCourseId,
			);
			extensionSpentMinutes += outcome.acceptedMinutes;
			lastRoundRemainingMinutes = Math.max(
				0,
				extensionUnusedMinutes - extensionSpentMinutes,
			);
			if (outcome.accepted === 0) break;
		}
	}

	const unallocatedMinutes = Math.max(0, spareMinutes - totalMinutes);
	const remainingReservedExtensionMinutes = Math.max(
		0,
		extensionUnusedMinutes - extensionSpentMinutes,
	);

	const hasRemainingMaterializedNode = (courseId?: string): boolean => {
		for (const chapter of input.chapters ?? []) {
			if (chapter.materializationStatus !== "materialized") continue;
			if (courseId && chapter.courseId !== courseId) continue;
			const course = courseById.get(chapter.courseId);
			if (course && !isCourseSchedulable(course)) continue;
			for (const rawNodeId of chapter.nodeIds) {
				const nodeId = resolveTombstoneChain(rawNodeId, tombstones);
				const node = nodeById.get(nodeId);
				if (!node || node.nodeRole === "supporting") continue;
				if (seenNodeIds.has(nodeId)) continue;
				if (originallyGrounded(nodeId, chapter.courseId)) continue;
				return true;
			}
		}
		return false;
	};

	if (unallocatedMinutes > 0) {
		for (const title of skippedUnmaterializedChapterTitles) {
			addBlocker(`Next chapter "${title}" is not materialized yet.`);
		}

		const globalFreeze = (input.constraints ?? []).some(
			(constraint) =>
				isConstraintActiveOnDate(constraint, dateIso) &&
				constraint.kind === "freeze_new" &&
				!constraint.courseId,
		);
		if (globalFreeze && hasRemainingMaterializedNode()) {
			addBlocker("New lessons are frozen by a schedule constraint.");
		}
		const frozenCourseIds = new Set<string>();
		for (const constraint of input.constraints ?? []) {
			if (!isConstraintActiveOnDate(constraint, dateIso)) continue;
			if (constraint.kind === "freeze_new" && constraint.courseId) {
				frozenCourseIds.add(constraint.courseId);
			}
		}
		for (const courseId of [...frozenCourseIds].sort()) {
			if (!hasRemainingMaterializedNode(courseId)) continue;
			const title = courseById.get(courseId)?.title?.trim() || courseId;
			addBlocker(`New lessons are frozen for ${title}.`);
		}

		const cappedCourseIds = new Set<string>();
		for (const constraint of input.constraints ?? []) {
			if (!isConstraintActiveOnDate(constraint, dateIso)) continue;
			if (
				constraint.kind !== "course_cap" ||
				!constraint.courseId ||
				typeof constraint.maxMinutesPerDay !== "number" ||
				!Number.isFinite(constraint.maxMinutesPerDay)
			) {
				continue;
			}
			if (constraint.courseId) cappedCourseIds.add(constraint.courseId);
		}
		for (const courseId of [...cappedCourseIds].sort()) {
			const cap = activeCourseCapById.get(courseId);
			if (cap === undefined) continue;
			const spent = courseSpentMinutes.get(courseId) ?? 0;
			if (spent < cap) continue;
			if (!hasRemainingMaterializedNode(courseId)) continue;
			const title = courseById.get(courseId)?.title?.trim() || courseId;
			addBlocker(`Daily course cap reached for ${title}.`);
		}

		if (extraPlan && remainingReservedExtensionMinutes > 0) {
			const extensionCourseTitle = extraCourseId
				? courseById.get(extraCourseId)?.title?.trim() || extraCourseId
				: undefined;
			const preferenceLabel = extraPreference ?? "mixed";
			const scopeLabel = extensionCourseTitle
				? ` in ${extensionCourseTitle}`
				: "";
			if (preferenceLabel !== "auto" && preferenceLabel !== "new") {
				addBlocker(
					`Reserved extension minutes for ${preferenceLabel}${scopeLabel} are not forecast as new lessons; ${pluralMinutes(remainingReservedExtensionMinutes)} remain unallocated.`,
				);
			} else if (extensionSpentMinutes === 0) {
				addBlocker(
					extensionCourseTitle
						? `Reserved extension minutes remain unallocated: no eligible new lesson in ${extensionCourseTitle} was forecast.`
						: "Reserved extension minutes remain unallocated: no eligible new lesson was forecast.",
				);
			} else {
				addBlocker(
					`Reserved extension minutes remain unallocated: ${pluralMinutes(remainingReservedExtensionMinutes)} of reserved extension work${scopeLabel} could not be forecast.`,
				);
			}
		}

		const unplacedNew = (lastRoundResult?.unplacedItems ?? []).find(
			(unplaced) => unplaced.actionKind === "new_encode",
		);
		if (unplacedNew) {
			if (unplacedNew.reason === "budget_exhausted") {
				addBlocker(
					`Next lesson "${unplacedNew.title}" needs ${pluralMinutes(unplacedNew.estimatedMinutes)}; ${pluralMinutes(Math.max(0, lastRoundRemainingMinutes))} remain.`,
				);
			} else if (
				unplacedNew.reason.startsWith("no_") ||
				unplacedNew.reason.includes("slot")
			) {
				addBlocker(
					"The next materialized lesson does not fit the remaining confirmed slots.",
				);
			}
		}

		if (blockers.length === 0) {
			if (!hasRemainingMaterializedNode()) {
				addBlocker("No more materialized follow-on lessons remain.");
			} else {
				addBlocker(
					"The next materialized lessons are locked by prerequisites or schedule constraints.",
				);
			}
		}
	}

	return {
		items: continuationItems,
		totalMinutes,
		unallocatedMinutes,
		blockers,
	};
}
