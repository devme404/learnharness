/**
 * Today's activity accounting, exclusions, probe release targets, lesson gaps,
 * teaching gaps, and diagnostic prompts for `computeTodayQueue`.
 */

import {
	buildDiagnosticEvidenceSummary,
	CHAPTER_SPRINT_ACTIVITY_PREFIX,
	decodeActivityReference,
	isAutoProbeActivityItemId,
	isIndependentPassEvent,
	isMasteryEvidenceEvent,
	isStateGrounded,
	RESEARCH_ACTIVITY_PREFIX,
	resolveTombstoneChain,
	type ChatSummary,
	type DerivedNodeState,
	type EpistemicEvent,
	type NaturalChapter,
	type ScopedGraphNode,
	type TodayDiagnosticPrompt,
	type TombstoneEntry,
} from "../core/index.ts";
import { studyBlockItemIds } from "../core/study-blocks.ts";
import type { ChatStore } from "../core/ports.ts";
import type { DiagnosticStore } from "../store/diagnostics.ts";
import type { DailyQueueExtension } from "./daily-extension.ts";
import type { ResolvedQueueServiceDeps } from "./queue-service-types.ts";
import { stores } from "./stores.ts";

export interface LessonGap {
	courseId: string;
	nodeId: string;
	chatId: string;
	title: string;
}

export interface TodayRow {
	chatId: string;
	title: string;
	activityRef: string;
	courseId?: string;
	minutes: number;
	measured: boolean;
}

export interface TodayProgress {
	completed: TodayRow[];
	active: TodayRow[];
	measuredMinutes: number;
	estimatedMinutes: number;
	usedMinutes: number;
	addedMinutes: number;
	date: string;
	preference?: string;
	courseId?: string;
}

export interface TodayAutoProbeUsage {
	completedItemIds: string[];
	activeItemIds: string[];
}

export interface TodayActivityChat {
	chat: ChatSummary;
	decoded: NonNullable<ReturnType<typeof decodeActivityReference>>;
	members: string[];
	allItemIds: string[];
	courseId?: string;
}

const ACTIVITY_ESTIMATE_MINUTES: ReadonlyArray<readonly [string, number]> = [
	["q:l2_probe:", 6],
	["l2_probe:", 6],
	["q:review_recall:", 6],
	["review_recall:", 6],
	["q:practice_interleave:", 8],
	["practice_interleave:", 8],
	["q:micro_repair:", 7],
	["micro_repair:", 7],
	["q:warmup:", 5],
	["warmup:", 5],
	["q:new_encode:", 15],
	["new_encode:", 15],
	["q:closed_book_drill:", 10],
	["closed_book_drill:", 10],
];

export function buildTodayDiagnosticPrompts(
	activeCourses: ReadonlyArray<{ courseId: string; title?: string }>,
	loaded: {
		chapters: ReadonlyArray<NaturalChapter>;
		nodes: ReadonlyArray<ScopedGraphNode>;
		tombstones: ReadonlyArray<TombstoneEntry>;
		events: ReadonlyArray<EpistemicEvent>;
	},
	resolved: ResolvedQueueServiceDeps,
	nowMs: number,
): TodayDiagnosticPrompt[] {
	const prompts: TodayDiagnosticPrompt[] = [];
	if (activeCourses.length === 0) return prompts;
	let diagnosticState: ReturnType<DiagnosticStore["read"]> | null = null;
	try {
		const diagnosticStore =
			resolved.diagnosticStore ??
			(stores as Partial<typeof stores>).diagnosticStore;
		diagnosticState = diagnosticStore?.read() ?? null;
	} catch {
		// An unavailable diagnostic store skips active-batch prompts only.
		diagnosticState = null;
	}
	for (const course of activeCourses) {
		try {
			const courseTitle = course.title?.trim() || course.courseId;
			const courseState = diagnosticState?.courses[course.courseId];
			const activeRun = courseState?.activeRunId
				? courseState.runs.find(
						(run) =>
							run.runId === courseState.activeRunId && run.status === "active",
					)
				: undefined;
			const batchIndex = activeRun?.currentBatchIndex ?? -1;
			if (
				activeRun &&
				batchIndex >= 0 &&
				batchIndex < activeRun.batches.length
			) {
				const batch = activeRun.batches[batchIndex];
				if (batch && batch.status !== "completed" && batch.status !== "skipped") {
					prompts.push({
						kind: "active_batch",
						courseId: course.courseId,
						courseTitle,
						label: "Resume diagnostic batch",
						detail: `Batch ${batchIndex + 1} of ${activeRun.batches.length}`,
						...(batch.chatId ? { chatId: batch.chatId } : {}),
						batchIndex,
						totalBatches: activeRun.batches.length,
					});
				}
			}
			const courseChapters = loaded.chapters.filter(
				(chapter) => chapter.courseId === course.courseId,
			);
			const { delayedRetestEntries } = buildDiagnosticEvidenceSummary({
				courseId: course.courseId,
				chapters: courseChapters,
				nodes: loaded.nodes,
				events: loaded.events,
				chats: [],
				tombstones: loaded.tombstones,
				skippedNodeIds: [],
				nowMs,
			});
			const dueCount = delayedRetestEntries.length;
			if (dueCount > 0) {
				prompts.push({
					kind: "delayed_retest",
					courseId: course.courseId,
					courseTitle,
					label: "Retest delayed errors",
					detail: `${dueCount} high-confidence miss${dueCount === 1 ? "" : "es"} ready`,
					dueCount,
				});
			}
		} catch {
			// A missing or unreadable diagnostic store never blocks Today's queue.
		}
	}
	return prompts;
}

export function studyBlockMembers(itemId: string): string[] {
	try {
		const resolved = studyBlockItemIds(itemId);
		const unique = [
			...new Set(
				resolved.filter(
					(id): id is string => typeof id === "string" && id.length > 0,
				),
			),
		];
		return unique.length > 0 ? unique : [itemId];
	} catch {
		return [itemId];
	}
}

export function collectTodayActivityChats(
	chatStore: ChatStore | undefined,
	dateIso: string,
): TodayActivityChat[] {
	const out: TodayActivityChat[] = [];
	try {
		const chats =
			chatStore && typeof chatStore.listChats === "function"
				? chatStore.listChats()
				: [];
		for (const chat of chats) {
			if (typeof chat.activityRef !== "string") continue;
			const decoded = decodeActivityReference(chat.activityRef);
			if (!decoded || decoded.date !== dateIso) continue;
			const members = studyBlockMembers(decoded.itemId);
			const allItemIds = [...new Set([decoded.itemId, ...members])];
			const courseId =
				chat.learningContext?.courseId?.trim() || decoded.courseId;
			out.push({
				chat,
				decoded,
				members,
				allItemIds,
				...(courseId ? { courseId } : {}),
			});
		}
	} catch {
		// A broken chat listing must not break queue reads; no progress inferred.
	}
	return out;
}

/** Reads only chat summaries: never opens raw transcripts. */
export function collectTodayAutoProbeUsage(
	chatStore: ChatStore | undefined,
	dateIso: string,
	activityChats?: ReadonlyArray<TodayActivityChat>,
): TodayAutoProbeUsage {
	const completed = new Set<string>();
	const active = new Set<string>();
	const rows = activityChats ?? collectTodayActivityChats(chatStore, dateIso);
	for (const row of rows) {
		const probeIds = row.members.filter((itemId) =>
			isAutoProbeActivityItemId(itemId),
		);
		if (probeIds.length === 0) continue;
		for (const itemId of probeIds) {
			if (row.chat.completedAt) completed.add(itemId);
			else active.add(itemId);
		}
	}
	for (const itemId of completed) active.delete(itemId);
	return {
		completedItemIds: [...completed].sort(),
		activeItemIds: [...active].sort(),
	};
}

export function parseActivityEstimateMinutes(itemId: string): number {
	const lower = itemId.toLowerCase();
	for (const [prefix, minutes] of ACTIVITY_ESTIMATE_MINUTES) {
		if (lower.startsWith(prefix)) return minutes;
	}
	return 0;
}

export function estimateActivityMinutes(
	members: ReadonlyArray<string>,
	chat: ChatSummary,
): number {
	const uniqueMembers = [...new Set(members)];
	let parsedTotal = 0;
	for (const itemId of uniqueMembers) {
		parsedTotal += parseActivityEstimateMinutes(itemId);
	}
	if (uniqueMembers.length > 1) {
		// Grouped study blocks launch with a per-problem budget, so the members'
		// own per-item estimates sum to the honest session estimate.
		return parsedTotal > 0 ? parsedTotal : 10;
	}
	const budget = chat.learningContext?.budgetMinutes;
	if (
		typeof budget === "number" &&
		Number.isInteger(budget) &&
		budget > 0 &&
		budget <= 1440
	) {
		return budget;
	}
	return parsedTotal > 0 ? parsedTotal : 10;
}

export function readSubmittedActivityTimings(
	reader: (chatId: string) => ReadonlyArray<{ activeMs: number; submitted: boolean }>,
	chatId: string,
): { submittedCount: number; activeMs: number } | null {
	try {
		const timings = reader(chatId);
		let totalMs = 0;
		let submittedCount = 0;
		for (const timing of timings) {
			if (timing?.submitted !== true) continue;
			if (
				typeof timing.activeMs !== "number" ||
				!Number.isFinite(timing.activeMs) ||
				timing.activeMs < 0
			) {
				continue;
			}
			submittedCount += 1;
			totalMs += timing.activeMs;
		}
		if (submittedCount === 0) return null;
		return { submittedCount, activeMs: totalMs };
	} catch {
		return null;
	}
}

export function estimateUnmeasuredMemberMinutes(
	members: ReadonlyArray<string>,
	remainingCount: number,
	chat: ChatSummary,
): number {
	if (remainingCount <= 0) return 0;
	const uniqueMembers = [...new Set(members)];
	if (uniqueMembers.length === 0) return 0;
	if (uniqueMembers.length === 1) {
		return estimateActivityMinutes(uniqueMembers, chat) * remainingCount;
	}
	const parsedMinutes = uniqueMembers.map(parseActivityEstimateMinutes);
	if (parsedMinutes.every((minutes) => minutes > 0)) {
		const distinct = new Set(parsedMinutes);
		if (distinct.size === 1) {
			return parsedMinutes[0]! * remainingCount;
		}
		const average =
			parsedMinutes.reduce((sum, minutes) => sum + minutes, 0) /
			parsedMinutes.length;
		return Math.max(1, Math.round(average * remainingCount));
	}
	const fallbackTotal = estimateActivityMinutes(uniqueMembers, chat);
	return Math.max(
		0,
		Math.round((fallbackTotal / uniqueMembers.length) * remainingCount),
	);
}

export function buildTodayProgress(
	activityChats: ReadonlyArray<TodayActivityChat>,
	dateIso: string,
	extension: DailyQueueExtension | undefined,
	readingTiming: (
		chatId: string,
	) => ReadonlyArray<{ activeMs: number; submitted: boolean }>,
): TodayProgress {
	const completedRows: Array<{ row: TodayRow; completedAt: string }> = [];
	const activeRows: TodayRow[] = [];
	let measuredMinutes = 0;
	let estimatedMinutes = 0;
	for (const source of activityChats) {
		const submitted = readSubmittedActivityTimings(
			readingTiming,
			source.chat.id,
		);
		const memberCount = new Set(source.members).size;
		let rowMinutes: number;
		let rowMeasuredMinutes = 0;
		let rowEstimatedMinutes = 0;
		if (submitted === null) {
			rowMinutes = estimateActivityMinutes(source.members, source.chat);
			rowEstimatedMinutes = rowMinutes;
		} else {
			rowMeasuredMinutes =
				submitted.activeMs > 0
					? Math.max(1, Math.round(submitted.activeMs / 60_000))
					: 0;
			const remainingCount = Math.max(
				0,
				memberCount - submitted.submittedCount,
			);
			rowEstimatedMinutes = estimateUnmeasuredMemberMinutes(
				source.members,
				remainingCount,
				source.chat,
			);
			rowMinutes = rowMeasuredMinutes + rowEstimatedMinutes;
		}
		const row: TodayRow = {
			chatId: source.chat.id,
			title: source.chat.title,
			activityRef: source.chat.activityRef!,
			...(source.courseId ? { courseId: source.courseId } : {}),
			minutes: rowMinutes,
			measured:
				submitted !== null && rowEstimatedMinutes === 0,
		};
		measuredMinutes += rowMeasuredMinutes;
		estimatedMinutes += rowEstimatedMinutes;
		if (source.chat.completedAt) {
			completedRows.push({ row, completedAt: source.chat.completedAt });
		} else {
			activeRows.push(row);
		}
	}
	completedRows.sort(
		(a, b) =>
			b.completedAt.localeCompare(a.completedAt) ||
			a.row.chatId.localeCompare(b.row.chatId),
	);
	activeRows.sort((a, b) => a.chatId.localeCompare(b.chatId));
	return {
		completed: completedRows.map((entry) => entry.row),
		active: activeRows,
		measuredMinutes,
		estimatedMinutes,
		usedMinutes: measuredMinutes + estimatedMinutes,
		addedMinutes: extension?.addedMinutes ?? 0,
		date: dateIso,
		...(extension?.preference ? { preference: extension.preference } : {}),
		...(extension?.courseId ? { courseId: extension.courseId } : {}),
	};
}

export function resolvedNodeIds(
	ids: ReadonlyArray<string>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): string[] {
	return [...new Set(ids.map((id) => resolveTombstoneChain(id, tombstones)))].filter(
		(id) => id.length > 0,
	);
}

export function resolveItemExclusionTargets(
	itemId: string,
	fallbackCourseId: string | undefined,
	chapters: ReadonlyArray<NaturalChapter>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Array<{ courseId: string; nodeIds: string[] }> {
	const course = fallbackCourseId?.trim() || undefined;
	if (itemId.startsWith("q:l2_probe:chapter:")) {
		const rest = itemId.slice("q:l2_probe:chapter:".length);
		let chapter: NaturalChapter | undefined;
		if (course && rest.startsWith(`${course}:`)) {
			const chapterId = rest.slice(course.length + 1);
			chapter = chapters.find(
				(candidate) =>
					candidate.courseId === course && candidate.chapterId === chapterId,
			);
		}
		if (!chapter) {
			chapter = chapters.find(
				(candidate) =>
					itemId ===
					`q:l2_probe:chapter:${candidate.courseId}:${candidate.chapterId}`,
			);
		}
		if (!chapter) {
			chapter = chapters.find((candidate) =>
				rest.endsWith(`:${candidate.chapterId}`),
			);
		}
		if (!chapter) return [];
		const chapterCourse =
			course ??
			(chapter.courseId !== "__general__" ? chapter.courseId : undefined);
		return [
			{
				courseId: chapterCourse ?? "__general__",
				nodeIds: resolvedNodeIds(chapter.nodeIds, tombstones),
			},
		];
	}
	if (itemId.startsWith("q:l2_probe:node:")) {
		const rest = itemId.slice("q:l2_probe:node:".length);
		const split = rest.lastIndexOf(":");
		const courseKey = split >= 0 ? rest.slice(0, split) : undefined;
		const nodeId = split >= 0 ? rest.slice(split + 1) : rest;
		if (!nodeId) return [];
		const targetCourse =
			course ??
			(courseKey && courseKey !== "__general__" ? courseKey : undefined);
		return [
			{
				courseId: targetCourse ?? "__general__",
				nodeIds: resolvedNodeIds([nodeId], tombstones),
			},
		];
	}
	if (itemId.startsWith("q:warmup:")) {
		const rest = itemId.slice("q:warmup:".length);
		const marker = ":for:";
		const markerIndex = rest.indexOf(marker);
		const nodeId = markerIndex >= 0 ? rest.slice(0, markerIndex) : rest;
		if (!nodeId) return [];
		return [
			{
				courseId: course ?? "__general__",
				nodeIds: resolvedNodeIds([nodeId], tombstones),
			},
		];
	}
	if (itemId.startsWith("q:l2_probe:")) {
		const rest = itemId.slice("q:l2_probe:".length);
		const split = rest.lastIndexOf(":");
		const nodeId = split >= 0 ? rest.slice(split + 1) : rest;
		if (!nodeId) return [];
		return [
			{
				courseId: course ?? "__general__",
				nodeIds: resolvedNodeIds([nodeId], tombstones),
			},
		];
	}
	const match = /^q:[a-z_]+:(.+)$/.exec(itemId);
	if (!match) return [];
	const nodeId = match[1]!;
	return [
		{
			courseId: course ?? "__general__",
			nodeIds: resolvedNodeIds([nodeId], tombstones),
		},
	];
}

export function resolveActivityExclusionTargets(
	source: TodayActivityChat,
	chapters: ReadonlyArray<NaturalChapter>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Array<{ courseId: string; nodeIds: string[] }> {
	// Sprints and research consume time, while the normal epistemic replay
	// determines which scheduled concepts still need work.
	if (
		source.decoded.itemId.startsWith(CHAPTER_SPRINT_ACTIVITY_PREFIX) ||
		source.decoded.itemId.startsWith(RESEARCH_ACTIVITY_PREFIX)
	) return [];
	const explicitTargets = source.chat.learningContext?.targetNodeIds;
	if (
		Array.isArray(explicitTargets) &&
		explicitTargets.some((id) => typeof id === "string" && id.length > 0)
	) {
		return [
			{
				courseId: source.courseId ?? "__general__",
				nodeIds: resolvedNodeIds(
					explicitTargets.filter(
						(id): id is string => typeof id === "string" && id.length > 0,
					),
					tombstones,
				),
			},
		];
	}
	const targets: Array<{ courseId: string; nodeIds: string[] }> = [];
	for (const itemId of source.allItemIds) {
		targets.push(
			...resolveItemExclusionTargets(
				itemId,
				source.courseId,
				chapters,
				tombstones,
			),
		);
	}
	return targets;
}

export function buildTodayExclusions(
	activityChats: ReadonlyArray<TodayActivityChat>,
	chapters: ReadonlyArray<NaturalChapter>,
	tombstones: ReadonlyArray<TombstoneEntry>,
	nodes: ReadonlyArray<ScopedGraphNode>,
): {
	excludedItemIds: string[];
	excludedNodeIdsByCourse: Record<string, string[]>;
} {
	const coursesByNode = new Map<string, string[]>();
	for (const node of nodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		const list = coursesByNode.get(id) ?? [];
		for (const courseId of node.courseIds ?? []) {
			if (!list.includes(courseId)) list.push(courseId);
		}
		coursesByNode.set(id, list);
	}
	const itemIds = new Set<string>();
	const nodesByCourse = new Map<string, Set<string>>();
	const addNodes = (target: { courseId: string; nodeIds: string[] }) => {
		if (target.nodeIds.length === 0) return;
		const targetCourses =
			target.courseId === "__general__"
				? [...new Set(target.nodeIds.flatMap((nodeId) => coursesByNode.get(nodeId) ?? []))]
				: [target.courseId];
		if (targetCourses.length === 0) targetCourses.push("__general__");
		for (const courseId of targetCourses) {
			const list = nodesByCourse.get(courseId) ?? new Set<string>();
			for (const nodeId of target.nodeIds) list.add(nodeId);
			nodesByCourse.set(courseId, list);
		}
	};
	for (const source of activityChats) {
		for (const itemId of source.allItemIds) itemIds.add(itemId);
		for (const target of resolveActivityExclusionTargets(
			source,
			chapters,
			tombstones,
		)) {
			addNodes(target);
		}
	}
	const excludedNodeIdsByCourse: Record<string, string[]> = {};
	for (const [courseId, set] of [...nodesByCourse.entries()].sort(
		(a, b) => a[0].localeCompare(b[0]),
	)) {
		if (set.size > 0) excludedNodeIdsByCourse[courseId] = [...set].sort();
	}
	return {
		excludedItemIds: [...itemIds].sort(),
		excludedNodeIdsByCourse,
	};
}

export function buildTeachingGapNodeIdsByCourse(
	events: ReadonlyArray<EpistemicEvent>,
	nodes: ReadonlyArray<ScopedGraphNode>,
	courseStatesByCourse: Readonly<Record<string, Map<string, DerivedNodeState>>>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Record<string, string[]> {
	interface OrderedEvent {
		event: EpistemicEvent;
		index: number;
		tsMs: number;
		nodeId: string;
		courseId: string;
	}
	const coursesByNode = new Map<string, string[]>();
	for (const node of nodes) {
		const resolved = resolveTombstoneChain(node.id, tombstones);
		const list = coursesByNode.get(resolved) ?? [];
		for (const courseId of node.courseIds ?? []) {
			if (!list.includes(courseId)) list.push(courseId);
		}
		coursesByNode.set(resolved, list);
	}
	const ordered: OrderedEvent[] = [];
	for (const [index, event] of events.entries()) {
		if (typeof event.nodeId !== "string" || event.nodeId.length === 0) continue;
		const nodeId = resolveTombstoneChain(event.nodeId, tombstones);
		let courseId = event.courseId;
		if (!courseId) {
			const candidates = (coursesByNode.get(nodeId) ?? []).filter(
				(id) => Object.prototype.hasOwnProperty.call(courseStatesByCourse, id),
			);
			if (candidates.length === 1) courseId = candidates[0];
		}
		if (!courseId) continue;
		const parsed = Date.parse(event.timestamp);
		ordered.push({
			event,
			index,
			tsMs: Number.isFinite(parsed) ? parsed : 0,
			nodeId,
			courseId,
		});
	}
	ordered.sort((a, b) => a.tsMs - b.tsMs || a.index - b.index);
	const externalFirstMs = new Map<string, Map<string, number>>();
	for (const entry of ordered) {
		if (entry.event.sourceKind !== "external_sync") continue;
		const byNode =
			externalFirstMs.get(entry.courseId) ?? new Map<string, number>();
		const existing = byNode.get(entry.nodeId);
		if (existing === undefined || entry.tsMs < existing) {
			byNode.set(entry.nodeId, entry.tsMs);
		}
		externalFirstMs.set(entry.courseId, byNode);
	}
	const outcomeByCourse = new Map<string, Map<string, "success" | "fail">>();
	for (const entry of ordered) {
		const { event, nodeId, courseId } = entry;
		if (event.sourceKind === "external_sync") continue;
		if (!isMasteryEvidenceEvent(event)) continue;
		if (event.sourceKind === "section_summary") continue;
		const status = event.status as string;
		if (status === "skipped") continue;
		const errorKind = event.errorKind as string | undefined;
		if (errorKind === "skipped") continue;
		const map = outcomeByCourse.get(courseId) ?? new Map();
		if (status === "demonstrated") {
			if (
				event.directAttempt === true &&
				event.hintRung === 0 &&
				errorKind !== "regime_bypassed"
			) {
				map.set(nodeId, "success");
				outcomeByCourse.set(courseId, map);
			}
			continue;
		}
		if (status !== "failed") continue;
		if (errorKind === "careless" || errorKind === "execution_slip") continue;
		const firstExternal = externalFirstMs.get(courseId)?.get(nodeId);
		if (firstExternal === undefined || firstExternal > entry.tsMs) continue;
		map.set(nodeId, "fail");
		outcomeByCourse.set(courseId, map);
	}
	const gapByCourse: Record<string, string[]> = {};
	for (const [courseId, outcomes] of outcomeByCourse) {
		const courseStates = courseStatesByCourse[courseId];
		const external = externalFirstMs.get(courseId);
		const ids: string[] = [];
		for (const [nodeId, outcome] of outcomes) {
			if (outcome !== "fail") continue;
			const state = courseStates?.get(nodeId);
			const isExternal =
				external?.has(nodeId) === true ||
				state?.grounding === "externally_covered";
			if (!isExternal) continue;
			ids.push(nodeId);
		}
		if (ids.length > 0) gapByCourse[courseId] = ids.sort();
	}
	return gapByCourse;
}

export function buildTodayLessonGaps(
	activityChats: ReadonlyArray<TodayActivityChat>,
	events: ReadonlyArray<EpistemicEvent>,
	courseStatesByCourse: Readonly<Record<string, Map<string, DerivedNodeState>>>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): LessonGap[] {
	const chronological = events
		.map((event, index) => {
			const parsed = Date.parse(event.timestamp);
			return {
				event,
				index,
				tsMs: Number.isFinite(parsed) ? parsed : 0,
				nodeId: resolveTombstoneChain(event.nodeId, tombstones),
			};
		})
		.sort((a, b) => a.tsMs - b.tsMs || a.index - b.index);
	const gaps: Array<{ gap: LessonGap; completedAt: string }> = [];
	for (const source of activityChats) {
		if (!source.chat.completedAt) continue;
		const newEncodeItemId = source.allItemIds.find(
			(id) => id.startsWith("q:new_encode:") || id.startsWith("new_encode:"),
		);
		if (!newEncodeItemId) continue;
		const rawNodeId = newEncodeItemId.slice(
			newEncodeItemId.indexOf("new_encode:") + "new_encode:".length,
		);
		if (!rawNodeId) continue;
		const nodeId = resolveTombstoneChain(rawNodeId, tombstones);
		const courseId = source.courseId?.trim();
		if (!courseId) continue;
		const state = courseStatesByCourse[courseId]?.get(nodeId);
		if (isStateGrounded(state)) continue;
		const scopedEvents = chronological.filter(
			(entry) =>
				entry.nodeId === nodeId && entry.event.courseId === courseId,
		);
		const chatPrefix = `${source.chat.id}:`;
		let lastFailureIndex = -1;
		for (const [index, entry] of scopedEvents.entries()) {
			const event = entry.event;
			if (event.sourceKind !== "teach_check") continue;
			if (!event.eventId.startsWith(chatPrefix)) continue;
			if (event.status !== "failed") continue;
			if (
				event.errorKind === "careless" ||
				event.errorKind === "execution_slip"
			) {
				continue;
			}
			lastFailureIndex = index;
		}
		if (lastFailureIndex < 0) continue;
		const passedLater = scopedEvents
			.slice(lastFailureIndex + 1)
			.some(
				(entry) =>
					isMasteryEvidenceEvent(entry.event) &&
					isIndependentPassEvent(entry.event),
			);
		if (passedLater) continue;
		const title = source.chat.title.trim() || nodeId;
		gaps.push({
			gap: { courseId, nodeId, chatId: source.chat.id, title },
			completedAt: source.chat.completedAt,
		});
	}
	gaps.sort(
		(a, b) =>
			b.completedAt.localeCompare(a.completedAt) ||
			a.gap.chatId.localeCompare(b.gap.chatId),
	);
	return gaps.map((entry) => entry.gap);
}

export function resolveProbeChatTargets(
	source: TodayActivityChat,
	chapters: ReadonlyArray<NaturalChapter>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Array<{ courseId: string; nodeIds: string[] }> {
	const explicit = source.chat.learningContext?.targetNodeIds;
	if (Array.isArray(explicit)) {
		const valid = explicit.filter(
			(id): id is string => typeof id === "string" && id.length > 0,
		);
		if (valid.length > 0) {
			return [
				{
					courseId: source.courseId ?? source.decoded.courseId ?? "__general__",
					nodeIds: resolvedNodeIds(valid, tombstones),
				},
			];
		}
	}
	const targets: Array<{ courseId: string; nodeIds: string[] }> = [];
	for (const itemId of source.allItemIds) {
		if (!isAutoProbeActivityItemId(itemId)) continue;
		targets.push(
			...resolveItemExclusionTargets(
				itemId,
				source.courseId,
				chapters,
				tombstones,
			),
		);
	}
	return targets;
}

export function buildCompletedProbeNodeIdsByCourse(
	activityChats: ReadonlyArray<TodayActivityChat>,
	chapters: ReadonlyArray<NaturalChapter>,
	tombstones: ReadonlyArray<TombstoneEntry>,
	excludedItemIds: ReadonlyArray<string>,
): Record<string, string[]> {
	const completedProbeNodesByCourse = new Map<string, Set<string>>();
	const blockerNodesByCourse = new Map<string, Set<string>>();
	const generalBlockerNodeIds = new Set<string>();
	const addNodes = (
		map: Map<string, Set<string>>,
		target: { courseId: string; nodeIds: string[] },
	) => {
		if (target.nodeIds.length === 0) return;
		const set = map.get(target.courseId) ?? new Set<string>();
		for (const nodeId of target.nodeIds) set.add(nodeId);
		map.set(target.courseId, set);
	};
	for (const source of activityChats) {
		const isAutoProbe = source.members.some((itemId) =>
			isAutoProbeActivityItemId(itemId),
		);
		if (isAutoProbe && source.chat.completedAt) {
			for (const target of resolveProbeChatTargets(
				source,
				chapters,
				tombstones,
			)) {
				addNodes(completedProbeNodesByCourse, target);
			}
			continue;
		}
		// Active sessions (including active probes) and completed non-probe
		// activities block releasing a submitted probe target for teaching.
		for (const target of resolveActivityExclusionTargets(
			source,
			chapters,
			tombstones,
		)) {
			if (target.courseId === "__general__") {
				for (const nodeId of target.nodeIds) generalBlockerNodeIds.add(nodeId);
			} else {
				addNodes(blockerNodesByCourse, target);
			}
		}
	}
	const excludedItems = new Set(excludedItemIds);
	const result: Record<string, string[]> = {};
	for (const [courseId, completed] of [...completedProbeNodesByCourse.entries()].sort(
		([a], [b]) => a.localeCompare(b),
	)) {
		const blockers = blockerNodesByCourse.get(courseId);
		const eligible = [...completed]
			.filter(
				(nodeId) =>
					!blockers?.has(nodeId) &&
					!generalBlockerNodeIds.has(nodeId) &&
					!excludedItems.has(`q:new_encode:${nodeId}`),
			)
			.sort();
		if (eligible.length > 0) result[courseId] = eligible;
	}
	return result;
}
