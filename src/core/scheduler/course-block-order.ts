/**
 * Deterministic ordering for candidate bundle selection and continuous
 * course-block queue sequencing.
 */

import type { QueueItem } from "./queue-types.ts";

export interface CandidateBundle {
	primary: QueueItem;
	warmups: QueueItem[];
	totalMinutes: number;
	totalGain: number;
	bundleScore: number;
	courseKey: string;
	/** Due/relearning obligation protected from optional probes/new work. */
	obligation: boolean;
	highConfidenceRepair?: boolean;
	chapterOrder?: number;
	chapterId?: string;
	nodeOrderInChapter?: number;
}

export interface ProbeOrder {
	chapterOrder: number;
	chapterId: string;
	nodeId: string;
	explicitlyExternallyCovered: boolean;
}

export interface CourseEncodeUnit {
	priority: number;
	items: QueueItem[];
	chapterOrder?: number;
	chapterId?: string;
	targetedTeaching?: boolean;
}

export function orderQueueItemsIntoCourseBlocks(params: {
	encodeUnits: Array<{
		courseKey: string;
		priority: number;
		items: QueueItem[];
		chapterOrder?: number;
		chapterId?: string;
		targetedTeaching?: boolean;
	}>;
	practiceItems: QueueItem[];
	probeOrderByItemId: ReadonlyMap<string, ProbeOrder>;
	isLowEnergy: boolean;
}): QueueItem[] {
	interface CourseBlock {
		courseKey: string;
		maxPriority: number;
		encode: CourseEncodeUnit[];
		practice: QueueItem[];
	}
	const blocks = new Map<string, CourseBlock>();
	const getBlock = (courseKey: string): CourseBlock => {
		const existing = blocks.get(courseKey);
		if (existing) return existing;
		const created: CourseBlock = {
			courseKey,
			maxPriority: Number.NEGATIVE_INFINITY,
			encode: [],
			practice: [],
		};
		blocks.set(courseKey, created);
		return created;
	};

	for (const unit of params.encodeUnits) {
		const block = getBlock(unit.courseKey);
		block.maxPriority = Math.max(block.maxPriority, unit.priority);
		block.encode.push({
			priority: unit.priority,
			items: [...unit.items],
			...(unit.chapterOrder !== undefined
				? { chapterOrder: unit.chapterOrder }
				: {}),
			...(unit.chapterId !== undefined ? { chapterId: unit.chapterId } : {}),
			...(unit.targetedTeaching ? { targetedTeaching: true } : {}),
		});
	}
	for (const item of params.practiceItems) {
		const block = getBlock(item.courseId ?? "__general__");
		block.maxPriority = Math.max(block.maxPriority, item.priorityScore);
		block.practice.push(item);
	}

	const orderedBlocks = [...blocks.values()].sort((a, b) => {
		// For normal/high energy, ready teaching blocks lead regardless of
		// optional probe gains inflating block.maxPriority. Low-energy order stays
		// unchanged.
		if (!params.isLowEnergy) {
			const aHasTeaching = a.encode.length > 0;
			const bHasTeaching = b.encode.length > 0;
			if (aHasTeaching !== bHasTeaching) return aHasTeaching ? -1 : 1;
		}
		if (b.maxPriority !== a.maxPriority) return b.maxPriority - a.maxPriority;
		return a.courseKey < b.courseKey
			? -1
			: a.courseKey > b.courseKey
				? 1
				: 0;
	});

	return orderedBlocks.flatMap((block) => {
		const probes = block.practice
			.filter((item) => item.actionKind === "l2_probe")
			.sort((a, b) => {
				const ao = params.probeOrderByItemId.get(a.itemId);
				const bo = params.probeOrderByItemId.get(b.itemId);
				const aOrder = ao?.chapterOrder ?? Number.POSITIVE_INFINITY;
				const bOrder = bo?.chapterOrder ?? Number.POSITIVE_INFINITY;
				if (aOrder !== bOrder) return aOrder - bOrder;
				const aChapter = ao?.chapterId ?? "";
				const bChapter = bo?.chapterId ?? "";
				if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
				const aNode = ao?.nodeId ?? a.nodeId;
				const bNode = bo?.nodeId ?? b.nodeId;
				return aNode < bNode ? -1 : aNode > bNode ? 1 : 0;
			});
		const otherPractice = block.practice.filter(
			(item) => item.actionKind !== "l2_probe",
		);
		const practiceSegment = [...probes, ...otherPractice];
		const encodeSegment = block.encode.flatMap((unit) => unit.items);
		if (params.isLowEnergy) {
			return [...practiceSegment, ...encodeSegment];
		}

		const targetedEncode = block.encode.filter((unit) => unit.targetedTeaching);
		const regularEncode = block.encode.filter((unit) => !unit.targetedTeaching);
		const targetedSegment = targetedEncode.flatMap((unit) => unit.items);
		if (regularEncode.length === 0) {
			return [...encodeSegment, ...practiceSegment];
		}

		const probeOrder = (item: QueueItem): ProbeOrder | undefined =>
			params.probeOrderByItemId.get(item.itemId);
		const isHoistedProbe = (item: QueueItem): boolean => {
			const order = probeOrder(item);
			if (!order?.explicitlyExternallyCovered) return false;
			return regularEncode.some(
				(unit) =>
					(unit.chapterOrder ?? Number.POSITIVE_INFINITY) >
					order.chapterOrder,
			);
		};
		const hoistedProbes = probes.filter(isHoistedProbe);
		const remainingProbes = probes.filter((item) => !isHoistedProbe(item));
		const teachingAndEarlyProbes: QueueItem[] = [];
		let hoistedIndex = 0;
		for (const unit of regularEncode) {
			const unitOrder = unit.chapterOrder ?? Number.POSITIVE_INFINITY;
			while (hoistedIndex < hoistedProbes.length) {
				const probe = hoistedProbes[hoistedIndex]!;
				const probeOrderValue =
					probeOrder(probe)?.chapterOrder ?? Number.POSITIVE_INFINITY;
				if (probeOrderValue >= unitOrder) break;
				teachingAndEarlyProbes.push(probe);
				hoistedIndex += 1;
			}
			teachingAndEarlyProbes.push(...unit.items);
		}
		while (hoistedIndex < hoistedProbes.length) {
			teachingAndEarlyProbes.push(hoistedProbes[hoistedIndex]!);
			hoistedIndex += 1;
		}
		return [
			...targetedSegment,
			...teachingAndEarlyProbes,
			...remainingProbes,
			...otherPractice,
		];
	});
}

export function compareBundleTieBreak(a: CandidateBundle, b: CandidateBundle): number {
	const aOrder = a.chapterOrder ?? Number.POSITIVE_INFINITY;
	const bOrder = b.chapterOrder ?? Number.POSITIVE_INFINITY;
	if (aOrder !== bOrder) return aOrder - bOrder;
	const aChapter = a.chapterId ?? "";
	const bChapter = b.chapterId ?? "";
	if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
	const aNodeOrder = a.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
	const bNodeOrder = b.nodeOrderInChapter ?? Number.POSITIVE_INFINITY;
	if (aNodeOrder !== bNodeOrder) return aNodeOrder - bNodeOrder;
	const aItem = a.primary.itemId;
	const bItem = b.primary.itemId;
	if (aItem !== bItem) return aItem < bItem ? -1 : 1;
	const aNode = a.primary.nodeId;
	const bNode = b.primary.nodeId;
	return aNode < bNode ? -1 : aNode > bNode ? 1 : 0;
}

export function compareWithinCourseByChapter(a: CandidateBundle, b: CandidateBundle): number {
	const aOrder = a.chapterOrder ?? Number.POSITIVE_INFINITY;
	const bOrder = b.chapterOrder ?? Number.POSITIVE_INFINITY;
	if (aOrder !== bOrder) return aOrder - bOrder;
	const aChapter = a.chapterId ?? "";
	const bChapter = b.chapterId ?? "";
	if (aChapter !== bChapter) return aChapter < bChapter ? -1 : 1;
	if (a.bundleScore !== b.bundleScore) return b.bundleScore - a.bundleScore;
	return compareBundleTieBreak(a, b);
}

export function interleaveByCourse(items: CandidateBundle[]): CandidateBundle[] {
	if (items.length <= 1) return [...items];
	const byCourse = new Map<string, CandidateBundle[]>();
	for (const item of items) {
		const list = byCourse.get(item.courseKey);
		if (list) list.push(item);
		else byCourse.set(item.courseKey, [item]);
	}
	for (const list of byCourse.values()) list.sort(compareWithinCourseByChapter);
	const courseKeys = [...byCourse.keys()].sort((a, b) => {
		const aFirst = byCourse.get(a)![0]!;
		const bFirst = byCourse.get(b)![0]!;
		const aOrder = aFirst.chapterOrder ?? Number.POSITIVE_INFINITY;
		const bOrder = bFirst.chapterOrder ?? Number.POSITIVE_INFINITY;
		if (aOrder !== bOrder) return aOrder - bOrder;
		return a < b ? -1 : a > b ? 1 : 0;
	});
	const ordered: CandidateBundle[] = [];
	let offset = 0;
	let added = true;
	while (added) {
		added = false;
		for (const courseKey of courseKeys) {
			const list = byCourse.get(courseKey)!;
			if (offset < list.length) {
				ordered.push(list[offset]!);
				added = true;
			}
		}
		offset += 1;
	}
	return ordered;
}

/**
 * Deterministic total ordering for bundle selection: obligations first, then
 * ready new teaching before optional probes, with each course's early chapter
 * prefix preserved and courses interleaved fairly.
 */
export function orderBundlesForSelection(bundles: CandidateBundle[]): CandidateBundle[] {
	const obligations: CandidateBundle[] = [];
	const newTeaching: CandidateBundle[] = [];
	const practice: CandidateBundle[] = [];
	const probes: CandidateBundle[] = [];
	for (const bundle of bundles) {
		if (bundle.obligation) obligations.push(bundle);
		else if (bundle.primary.actionKind === "new_encode") newTeaching.push(bundle);
		else if (bundle.primary.actionKind === "l2_probe") probes.push(bundle);
		else practice.push(bundle);
	}
	obligations.sort((a, b) => {
		if (!!a.highConfidenceRepair !== !!b.highConfidenceRepair) {
			return a.highConfidenceRepair ? -1 : 1;
		}
		if (a.bundleScore !== b.bundleScore) return b.bundleScore - a.bundleScore;
		return compareBundleTieBreak(a, b);
	});
	return [
		...obligations,
		...interleaveByCourse(newTeaching),
		...interleaveByCourse(practice),
		...interleaveByCourse(probes),
	];
}
