/**
 * Whole-course diagnostic and mixed-practice planning, plus evidence-only
 * outcome statistics. Pure and browser-safe: every number is derived from
 * real course-attributed `EpistemicEvent`s and saved practice transcripts.
 *
 * Mastery evidence deliberately excludes `section_summary`, `external_sync`
 * and legacy `drill:` events (the shared mastery-evidence guard covers the
 * latter two except `external_sync`, which is lecture coverage, not mastery).
 */

import type {
	ChatRecord,
	DerivedNodeState,
	EpistemicEvent,
	NaturalChapter,
	TombstoneEntry,
} from "./contracts.ts";
import { isMasteryEvidenceEvent } from "./epistemic/evidence.ts";
import { courseNodeIdSet } from "./epistemic/course-scope.ts";
import { resolveTombstoneChain } from "./hypergraph/tombstones.ts";
import { projectSessionEvidence } from "./session-evidence.ts";

/** Lightweight context describing where a practice chat sits inside an active
 *  whole-course diagnostic run. Used to offer a seamless next-batch action. */
export interface DiagnosticBatchContext {
	courseId: string;
	courseTitle: string;
	runId: string;
	batchIndex: number;
	totalBatches: number;
	isLastBatch: boolean;
}

export type DiagnosticMethod = "recall" | "discrimination" | "composition";

export const DIAGNOSTIC_METHODS: readonly DiagnosticMethod[] = [
	"recall",
	"discrimination",
	"composition",
];

export const DIAGNOSTIC_BATCH_SIZE = 4;
export const DIAGNOSTIC_MIXED_TARGET_LIMIT = 8;
export const DIAGNOSTIC_DELAYED_RETEST_MS = 86_400_000;
/** Timed voluntary chapter probe choices: short focused vs longer comprehensive. */
export const DIAGNOSTIC_CHAPTER_PROBE_BUDGET_OPTIONS = [
	{ minutes: 6, label: "Short · 6 min" },
	{ minutes: 15, label: "Standard · 15 min" },
	{ minutes: 30, label: "Comprehensive · 30 min" },
] as const;
export const DIAGNOSTIC_CHAPTER_PROBE_DEFAULT_MINUTES = 6;
/** Epistemic confidence is stored as a probability, so 0.7 = 70%. */
export const DIAGNOSTIC_CONFIDENCE_THRESHOLD = 0.7;

export interface DiagnosticCourseNode {
	id: string;
	name?: string;
	statement?: string;
	courseIds?: ReadonlyArray<string>;
	nodeRole?: string;
}

export interface DiagnosticStat {
	numerator: number;
	denominator: number;
	percent: number | null;
}

export interface DiagnosticDelayedRetestEntry {
	nodeId: string;
	nodeName?: string;
	chapterId?: string;
	chapterTitle?: string;
	confidence: number;
	mistakenAt: string;
	eventId: string;
}

export interface DiagnosticOutcomeStats {
	/** Later independent (unassisted, no-hint) retests at least 24h after an
	 *  earlier error on the same node. Numerator passed; denominator retests. */
	delayedIndependentPasses: DiagnosticStat;
	/** High-confidence mistakes whose next recorded outcome on the node is
	 *  again non-demonstrated. Denominator excludes mistakes with no later evidence. */
	highConfidenceMistakeRecurrence: DiagnosticStat;
	/** Independent practice outcomes whose problem carried an identifiable
	 *  method (`mode`) and an explicit per-problem target (never a batch scope). */
	independentMethodChoice: DiagnosticStat;
	/** Known nodes skipped when the latest diagnostic plan was built. */
	skippedPractice: DiagnosticStat;
	dismissedProblems: DiagnosticStat;
	/** Distinct course nodes with at least one allowed real evidence event. */
	assessedCourseCoverage: DiagnosticStat;
	/** Course chapters with assessed evidence, including skeleton/outline-only
	 *  chapters assessed by a real outline-practice outcome. Denominator includes
	 *  every chapter of the course, including skeleton chapters. */
	assessedChapterCoverage: DiagnosticStat;
	skeletonChapters: number;
}

export interface DiagnosticEvidenceSummary {
	stats: DiagnosticOutcomeStats;
	delayedRetestEntries: DiagnosticDelayedRetestEntry[];
	assessedNodeIds: string[];
	assessedChapterIds: string[];
	allNodeIds: string[];
	allChapterIds: string[];
	skeletonChapterIds: string[];
}

export interface DiagnosticPlannedBatch {
	batchId: string;
	index: number;
	chapterIds: string[];
	nodeIds: string[];
	outlineOnlyChapterIds: string[];
	/** Server-internal method selection; never exposed in the public overview. */
	hiddenMethods: Record<string, DiagnosticMethod>;
}

export interface DiagnosticPlan {
	batchSize: number;
	batches: DiagnosticPlannedBatch[];
	skippedNodeIds: string[];
	plannedNodeIds: string[];
	plannedChapterIds: string[];
	allNodeIds: string[];
	allChapterIds: string[];
	skeletonChapterIds: string[];
}

export interface BuildDiagnosticPlanInput {
	courseId: string;
	chapters: ReadonlyArray<NaturalChapter>;
	nodes: ReadonlyArray<DiagnosticCourseNode>;
	states?: ReadonlyMap<string, DerivedNodeState>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	batchSize?: number;
}

export interface MixedPracticeTarget {
	nodeId: string;
	chapterId?: string;
	hiddenMethod: DiagnosticMethod;
}

export interface MixedPracticePlan {
	courseId: string;
	targets: MixedPracticeTarget[];
	chapterIds: string[];
	hiddenMethods: Record<string, DiagnosticMethod>;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.round(value)));
}

export function sortCourseChapters(
	chapters: ReadonlyArray<NaturalChapter>,
	courseId: string,
): NaturalChapter[] {
	return chapters
		.filter((chapter) => chapter.courseId === courseId)
		.sort((a, b) =>
			a.order !== b.order
				? a.order - b.order
				: a.chapterId < b.chapterId
					? -1
					: a.chapterId > b.chapterId
						? 1
						: 0,
		);
}

/** Existing, tombstone-resolved node ids bound to one course. Missing graph
 *  rows are not counted as assessable nodes or scheduled into sessions. */
export function resolveExistingCourseNodeIds(
	input: Pick<BuildDiagnosticPlanInput, "courseId" | "chapters" | "nodes" | "tombstones">,
): Set<string> {
	const tombstones = input.tombstones ?? [];
	const existing = new Set(
		input.nodes
			.map((node) => resolveTombstoneChain(node.id, tombstones))
			.filter((id) => id.length > 0),
	);
	const scoped = courseNodeIdSet(
		input.courseId,
		{
			nodes: input.nodes.map((node) => ({
				id: node.id,
				courseIds: [...(node.courseIds ?? [])],
			})),
			chapters: input.chapters,
		},
		tombstones,
	);
	for (const id of [...scoped]) {
		if (!existing.has(id)) scoped.delete(id);
	}
	return scoped;
}

function uniqueExistingChapterNodeIds(
	chapter: NaturalChapter,
	existingNodeIds: ReadonlySet<string>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): string[] {
	const out: string[] = [];
	for (const rawId of chapter.nodeIds) {
		const id = resolveTombstoneChain(rawId, tombstones);
		if (!existingNodeIds.has(id) || out.includes(id)) continue;
		out.push(id);
	}
	return out;
}

/**
 * A node is "known" only with strong, non-misconception evidence: repeated
 * grounded demonstrations, or a clean tier≥2 demonstration with repetition
 * and stability. External coverage, summaries and legacy drills are already
 * absent from the diagnostic replay.
 */
export function isKnownDiagnosticNode(state: DerivedNodeState | undefined): boolean {
	if (!state || state.activeMisconceptions.length > 0) return false;
	if (state.grounding === "multiply_grounded") return true;
	return (
		state.grounding === "derived_once" &&
		state.tier >= 2 &&
		state.fsrs.reps >= 2 &&
		state.fsrs.stability >= 3
	);
}

export interface SelectChapterProbeInput {
	chapter: Pick<NaturalChapter, "nodeIds">;
	nodes: ReadonlyArray<DiagnosticCourseNode>;
	states?: ReadonlyMap<string, DerivedNodeState>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
}

/** Existing chapter nodes that are still gaps (not strongly known), preserving
 * chapter order. Used for voluntary extra chapter probes and focused repair. */
export function selectChapterProbeTargets(input: SelectChapterProbeInput): string[] {
	const tombstones = input.tombstones ?? [];
	const existing = new Set(
		input.nodes
			.map((node) => resolveTombstoneChain(node.id, tombstones))
			.filter((id) => id.length > 0),
	);
	const targets: string[] = [];
	for (const rawId of input.chapter.nodeIds) {
		const id = resolveTombstoneChain(rawId, tombstones);
		if (!existing.has(id) || targets.includes(id)) continue;
		if (isKnownDiagnosticNode(input.states?.get(id))) continue;
		targets.push(id);
	}
	return targets;
}

/** Hidden mixed-method choice for one node: the learner never picks it and the
 *  public overview never lists it. */
export function selectHiddenDiagnosticMethod(
	state: DerivedNodeState | undefined,
	ordinal: number,
): DiagnosticMethod {
	if (!state || state.grounding === "unseen" || state.grounding === "imported_only") {
		return "recall";
	}
	if (state.activeMisconceptions.length > 0) {
		return ordinal % 2 === 0 ? "discrimination" : "composition";
	}
	if (state.tier <= 1) {
		return ordinal % 2 === 0 ? "recall" : "discrimination";
	}
	return ordinal % 2 === 0 ? "discrimination" : "composition";
}

function makeBatch(
	index: number,
	chapterIds: string[],
	nodeIds: string[],
	outlineOnlyChapterIds: string[],
	states: ReadonlyMap<string, DerivedNodeState> | undefined,
): DiagnosticPlannedBatch {
	const hiddenMethods: Record<string, DiagnosticMethod> = {};
	for (const [i, nodeId] of nodeIds.entries()) {
		hiddenMethods[nodeId] = selectHiddenDiagnosticMethod(states?.get(nodeId), index + i);
	}
	return {
		batchId: `batch_${index + 1}`,
		index,
		chapterIds,
		nodeIds,
		outlineOnlyChapterIds,
		hiddenMethods,
	};
}

/** Build bounded diagnostic batches over the whole course. Every chapter is
 *  represented: chapters with no extracted concepts become outline-only
 *  batches instead of being dropped. Strong known nodes are skipped. */
export function buildDiagnosticPlan(input: BuildDiagnosticPlanInput): DiagnosticPlan {
	const batchSize = clampInt(input.batchSize, DIAGNOSTIC_BATCH_SIZE, 1, 8);
	const tombstones = input.tombstones ?? [];
	const courseChapters = sortCourseChapters(input.chapters, input.courseId);
	const existingNodeIds = new Set(
		input.nodes.map((node) => resolveTombstoneChain(node.id, tombstones)),
	);
	const courseNodeIds = resolveExistingCourseNodeIds(input);
	const nodeById = new Map<string, DiagnosticCourseNode>();
	for (const node of input.nodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		if (!nodeById.has(id)) nodeById.set(id, { ...node, id });
	}

	const batches: DiagnosticPlannedBatch[] = [];
	const skippedNodeIds: string[] = [];
	const plannedNodeIds: string[] = [];
	const plannedChapterIds: string[] = [];
	const skeletonChapterIds: string[] = [];
	const seenInChapters = new Set<string>();
	const skipped = new Set<string>();

	const pushSkipped = (id: string) => {
		if (skipped.has(id)) return;
		skipped.add(id);
		skippedNodeIds.push(id);
	};

	for (const chapter of courseChapters) {
		const chapterNodes = uniqueExistingChapterNodeIds(chapter, existingNodeIds, tombstones);
		for (const id of chapterNodes) seenInChapters.add(id);
		if (chapter.materializationStatus === "skeleton" || chapterNodes.length === 0) {
			skeletonChapterIds.push(chapter.chapterId);
		}
		if (chapterNodes.length === 0) {
			batches.push(
				makeBatch(
					batches.length,
					[chapter.chapterId],
					[],
					[chapter.chapterId],
					input.states,
				),
			);
			if (!plannedChapterIds.includes(chapter.chapterId)) {
				plannedChapterIds.push(chapter.chapterId);
			}
			continue;
		}
		const gaps: string[] = [];
		for (const id of chapterNodes) {
			if (isKnownDiagnosticNode(input.states?.get(id))) {
				pushSkipped(id);
			} else {
				gaps.push(id);
			}
		}
		for (let offset = 0; offset < gaps.length; offset += batchSize) {
			const chunk = gaps.slice(offset, offset + batchSize);
			batches.push(
				makeBatch(batches.length, [chapter.chapterId], chunk, [], input.states),
			);
			plannedNodeIds.push(...chunk);
			if (!plannedChapterIds.includes(chapter.chapterId)) {
				plannedChapterIds.push(chapter.chapterId);
			}
		}
	}

	// Course-bound concepts not yet placed in any chapter still belong to the
	// whole course; they ride a final chapter-less batch.
	const unassigned: string[] = [];
	for (const id of courseNodeIds) {
		if (seenInChapters.has(id)) continue;
		if (isKnownDiagnosticNode(input.states?.get(id))) {
			pushSkipped(id);
		} else if (nodeById.has(id)) {
			unassigned.push(id);
		}
	}
	for (let offset = 0; offset < unassigned.length; offset += batchSize) {
		const chunk = unassigned.slice(offset, offset + batchSize);
		batches.push(makeBatch(batches.length, [], chunk, [], input.states));
		plannedNodeIds.push(...chunk);
	}

	return {
		batchSize,
		batches,
		skippedNodeIds,
		plannedNodeIds,
		plannedChapterIds,
		allNodeIds: [...courseNodeIds],
		allChapterIds: courseChapters.map((chapter) => chapter.chapterId),
		skeletonChapterIds,
	};
}

function weaknessScore(state: DerivedNodeState | undefined): number {
	if (!state) return 8;
	const grounding =
		state.grounding === "unseen"
			? 6
			: state.grounding === "imported_only"
				? 5
				: state.grounding === "externally_covered"
					? 4
					: state.grounding === "derived_once"
						? 2.5
						: 0.5;
	return (
		grounding +
		state.activeMisconceptions.length * 2 +
		(3 - state.tier) * 0.5 +
		Math.min(2, state.fsrs.lapses * 0.5) -
		state.fluencyEma * 0.2
	);
}

export interface SelectMixedPracticeInput {
	courseId: string;
	chapters: ReadonlyArray<NaturalChapter>;
	nodes: ReadonlyArray<DiagnosticCourseNode>;
	states?: ReadonlyMap<string, DerivedNodeState>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	limit?: number;
}

/** Pick weak concepts interleaved across chapters, bounded to one session's
 *  target cap. The method per target is selected internally and hidden. */
export function selectMixedPracticeTargets(
	input: SelectMixedPracticeInput,
): MixedPracticePlan {
	const limit = clampInt(input.limit, DIAGNOSTIC_MIXED_TARGET_LIMIT, 1, 32);
	const tombstones = input.tombstones ?? [];
	const courseChapters = sortCourseChapters(input.chapters, input.courseId);
	const existingNodeIds = new Set(
		input.nodes.map((node) => resolveTombstoneChain(node.id, tombstones)),
	);
	const courseNodeIds = resolveExistingCourseNodeIds(input);
	const order = new Map<string, number>();
	for (const [i, chapter] of courseChapters.entries()) {
		order.set(chapter.chapterId, i);
	}

	type Bucket = { key: string; chapterId?: string; candidates: string[]; best: number; order: number };
	const buckets: Bucket[] = [];
	const seen = new Set<string>();
	const addBucket = (chapterId: string | undefined, nodeIds: string[]) => {
		const candidates = nodeIds
			.filter((id) => !seen.has(id))
			.sort((a, b) => {
				const diff = weaknessScore(input.states?.get(b)) - weaknessScore(input.states?.get(a));
				if (Math.abs(diff) > 1e-9) return diff;
				return a < b ? -1 : a > b ? 1 : 0;
			});
		if (candidates.length === 0) return;
		for (const id of candidates) seen.add(id);
		buckets.push({
			key: chapterId ?? "__unassigned__",
			...(chapterId ? { chapterId } : {}),
			candidates,
			best: weaknessScore(input.states?.get(candidates[0]!)),
			order: chapterId ? (order.get(chapterId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER,
		});
	};

	for (const chapter of courseChapters) {
		addBucket(
			chapter.chapterId,
			uniqueExistingChapterNodeIds(chapter, existingNodeIds, tombstones),
		);
	}
	const chapterCovered = new Set(buckets.flatMap((bucket) => bucket.candidates));
	const unassigned = [...courseNodeIds].filter(
		(id) => existingNodeIds.has(id) && !chapterCovered.has(id),
	);
	addBucket(undefined, unassigned);

	// More urgent chapters go first, but round-robin guarantees cross-chapter
	// mixing whenever at least two chapters still have candidates.
	buckets.sort((a, b) =>
		b.best !== a.best ? b.best - a.best : a.order !== b.order ? a.order - b.order : a.key < b.key ? -1 : 1,
	);

	const chosen: Array<{ nodeId: string; chapterId?: string }> = [];
	let round = 0;
	while (chosen.length < limit) {
		let added = false;
		for (const bucket of buckets) {
			if (chosen.length >= limit) break;
			const nodeId = bucket.candidates[round];
			if (!nodeId) continue;
			chosen.push({ nodeId, ...(bucket.chapterId ? { chapterId: bucket.chapterId } : {}) });
			added = true;
		}
		if (!added) break;
		round++;
	}

	const hiddenMethods: Record<string, DiagnosticMethod> = {};
	const targets = chosen.map((item, index) => {
		const method = selectHiddenDiagnosticMethod(input.states?.get(item.nodeId), index);
		hiddenMethods[item.nodeId] = method;
		return {
			nodeId: item.nodeId,
			...(item.chapterId ? { chapterId: item.chapterId } : {}),
			hiddenMethod: method,
		};
	});
	const chapterIds: string[] = [];
	for (const target of targets) {
		if (target.chapterId && !chapterIds.includes(target.chapterId)) {
			chapterIds.push(target.chapterId);
		}
	}
	return { courseId: input.courseId, targets, chapterIds, hiddenMethods };
}

function normalizeConfidence(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const normalized = value > 1 && value <= 100 ? value / 100 : value;
	return Math.min(1, Math.max(0, normalized));
}

function isHighConfidenceMistake(event: EpistemicEvent): boolean {
	if (event.status === "demonstrated") return false;
	const confidence = normalizeConfidence(event.confidence);
	return confidence !== undefined && confidence >= DIAGNOSTIC_CONFIDENCE_THRESHOLD;
}

function eventTimeMs(event: EpistemicEvent): number {
	const parsed = Date.parse(event.timestamp);
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Diagnostics treat only real, course-attributed mastery evidence as input.
 * `section_summary`, `external_sync` and legacy `drill:` events are excluded;
 * `verified_drill:` remains valid mastery evidence.
 */
export function filterDiagnosticEvidenceEvents(
	events: ReadonlyArray<EpistemicEvent>,
	options: {
		courseId?: string;
		allowedNodeIds?: ReadonlySet<string>;
		tombstones?: ReadonlyArray<TombstoneEntry>;
	} = {},
): EpistemicEvent[] {
	const tombstones = options.tombstones ?? [];
	const out: EpistemicEvent[] = [];
	const seen = new Set<string>();
	for (const event of events) {
		if (!isMasteryEvidenceEvent(event)) continue;
		if (event.sourceKind === "external_sync") continue;
		if (event.nodeId.startsWith("drill:")) continue;
		if (options.courseId !== undefined && event.courseId !== options.courseId) continue;
		const nodeId = resolveTombstoneChain(event.nodeId, tombstones);
		if (options.allowedNodeIds && !options.allowedNodeIds.has(nodeId)) continue;
		if (seen.has(event.eventId)) continue;
		seen.add(event.eventId);
		out.push(event);
	}
	return out;
}

function resolveCourseChapterNodeIds(
	courseId: string,
	chapters: ReadonlyArray<NaturalChapter>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Map<string, string[]> {
	const byChapter = new Map<string, string[]>();
	for (const chapter of sortCourseChapters(chapters, courseId)) {
		const ids: string[] = [];
		for (const rawId of chapter.nodeIds) {
			const id = resolveTombstoneChain(rawId, tombstones);
			if (!ids.includes(id)) ids.push(id);
		}
		byChapter.set(chapter.chapterId, ids);
	}
	return byChapter;
}

function makeStat(numerator: number, denominator: number): DiagnosticStat {
	return {
		numerator,
		denominator,
		percent: denominator > 0 ? Math.round((numerator / denominator) * 100) : null,
	};
}

function analyzePracticeTranscripts(
	chats: ReadonlyArray<ChatRecord>,
	courseId: string,
	allowedNodeIds: ReadonlySet<string>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Pick<DiagnosticOutcomeStats, "independentMethodChoice" | "dismissedProblems"> {
	let presented = 0;
	let dismissed = 0;
	let numerator = 0;
	let denominator = 0;
	for (const chat of chats) {
		if ((chat.kind ?? "teach") !== "practice") continue;
		if (chat.learningContext?.courseId !== courseId) continue;
		const evidence = projectSessionEvidence(chat);
		if (!evidence) continue;
		const problems = new Map<string, { mode?: string; targets?: string[] }>();
		for (const row of evidence.events) {
			if (row.kind === "problem") {
				presented++;
				problems.set(`${row.messageId}:${row.partIndex}`, {
					...(row.mode ? { mode: row.mode } : {}),
					...(row.targets ? { targets: row.targets } : {}),
				});
				continue;
			}
			if (row.kind !== "outcome" || !row.pose) continue;
			const problem = problems.get(`${row.pose.messageId}:${row.pose.partIndex}`);
			if (!problem) continue;
			if (row.dismissed || row.outcome === "dismissed") {
				dismissed++;
				problems.delete(`${row.pose.messageId}:${row.pose.partIndex}`);
				continue;
			}
			const mode = problem.mode;
			if (!mode || !DIAGNOSTIC_METHODS.includes(mode as DiagnosticMethod)) continue;
			const targets = (problem.targets ?? [])
				.map((id) => resolveTombstoneChain(id, tombstones))
				.filter((id) => allowedNodeIds.has(id));
			// A problem with no explicit per-problem target is not identifiable;
			// never fall back to the session/batch scope.
			if (targets.length === 0) continue;
			const independent = (!row.rung || row.rung === "R0") && row.outcome !== "surrendered";
			if (!independent) continue;
			denominator++;
			if (row.outcome === "solved") numerator++;
		}
	}
	return {
		independentMethodChoice: makeStat(numerator, denominator),
		dismissedProblems: makeStat(dismissed, presented),
	};
}

export function hasRealDiagnosticResponse(chat: ChatRecord): boolean {
	const evidence = projectSessionEvidence(chat);
	if (!evidence) return false;
	for (const row of evidence.events) {
		if (row.kind === "outcome" && !row.dismissed && row.outcome && row.outcome !== "dismissed") {
			return true;
		}
		if (row.kind === "answer" && !row.dismissed && (typeof row.correct === "boolean" || row.dontKnow)) {
			return true;
		}
	}
	return false;
}

export interface DiagnosticOutcomeStatsInput {
	courseId: string;
	chapters: ReadonlyArray<NaturalChapter>;
	nodes: ReadonlyArray<DiagnosticCourseNode>;
	events: ReadonlyArray<EpistemicEvent>;
	chats?: ReadonlyArray<ChatRecord>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	skippedNodeIds?: ReadonlyArray<string>;
	nowMs?: number;
}

/** Derive every outcome statistic from real evidence with explicit denominators. */
export function buildDiagnosticEvidenceSummary(
	input: DiagnosticOutcomeStatsInput,
): DiagnosticEvidenceSummary {
	const nowMs = input.nowMs ?? Date.now();
	const tombstones = input.tombstones ?? [];
	const allNodeIds = resolveExistingCourseNodeIds(input);
	const allChapterIds = sortCourseChapters(input.chapters, input.courseId).map(
		(chapter) => chapter.chapterId,
	);
	const chapterNodes = resolveCourseChapterNodeIds(input.courseId, input.chapters, tombstones);
	const skeletonChapterIds = sortCourseChapters(input.chapters, input.courseId)
		.filter((chapter) => {
			const count = (chapterNodes.get(chapter.chapterId) ?? []).length;
			return chapter.materializationStatus === "skeleton" || count === 0;
		})
		.map((chapter) => chapter.chapterId);

	const allowedEvents = filterDiagnosticEvidenceEvents(input.events, {
		courseId: input.courseId,
		allowedNodeIds: allNodeIds,
		tombstones,
	});

	const eventsByNode = new Map<
		string,
		Array<{ event: EpistemicEvent; ts: number; index: number }>
	>();
	for (const [index, event] of allowedEvents.entries()) {
		const nodeId = resolveTombstoneChain(event.nodeId, tombstones);
		const list = eventsByNode.get(nodeId) ?? [];
		list.push({ event, ts: eventTimeMs(event), index });
		eventsByNode.set(nodeId, list);
	}
	for (const list of eventsByNode.values()) {
		list.sort((a, b) => a.ts - b.ts || a.index - b.index);
	}

	let delayedNumerator = 0;
	let delayedDenominator = 0;
	let recurrenceNumerator = 0;
	let recurrenceDenominator = 0;
	const assessedNodeIds = new Set<string>();
	const latestIndependentDemoMs = new Map<string, number>();

	for (const [nodeId, list] of eventsByNode) {
		for (const item of list) assessedNodeIds.add(nodeId);
		for (let i = 0; i < list.length; i++) {
			const current = list[i]!;
			const event = current.event;
			if (event.directAttempt && event.hintRung === 0) {
				const hasDelayedPriorError = list
					.slice(0, i)
					.some(
						(prior) =>
							prior.event.status !== "demonstrated" &&
							current.ts - prior.ts >= DIAGNOSTIC_DELAYED_RETEST_MS,
					);
				if (hasDelayedPriorError) {
					delayedDenominator++;
					if (event.status === "demonstrated") delayedNumerator++;
				}
				if (event.status === "demonstrated") {
					const prev = latestIndependentDemoMs.get(nodeId) ?? 0;
					if (current.ts > prev) latestIndependentDemoMs.set(nodeId, current.ts);
				}
			}
			if (isHighConfidenceMistake(event)) {
				const next = list[i + 1];
				if (next) {
					recurrenceDenominator++;
					if (next.event.status !== "demonstrated") recurrenceNumerator++;
				}
			}
		}
	}

	const nodeNameById = new Map<string, string>();
	for (const node of input.nodes) {
		if (typeof node.name === "string" && node.name.trim()) {
			nodeNameById.set(resolveTombstoneChain(node.id, tombstones), node.name.trim());
		}
	}
	const chapterByNode = new Map<string, { chapterId: string; title: string }>();
	for (const chapter of sortCourseChapters(input.chapters, input.courseId)) {
		for (const id of chapterNodes.get(chapter.chapterId) ?? []) {
			if (!chapterByNode.has(id)) {
				chapterByNode.set(id, { chapterId: chapter.chapterId, title: chapter.title });
			}
		}
	}

	const delayedRetestEntries: DiagnosticDelayedRetestEntry[] = [];
	for (const [nodeId, list] of eventsByNode) {
		let latestMistake: { event: EpistemicEvent; ts: number } | undefined;
		for (const item of list) {
			if (isHighConfidenceMistake(item.event)) latestMistake = item;
		}
		if (!latestMistake) continue;
		if (nowMs - latestMistake.ts < DIAGNOSTIC_DELAYED_RETEST_MS) continue;
		const independentPassAfter = list.some(
			(item) =>
				item.ts - latestMistake!.ts >= DIAGNOSTIC_DELAYED_RETEST_MS &&
				item.event.status === "demonstrated" &&
				item.event.directAttempt &&
				item.event.hintRung === 0,
		);
		if (independentPassAfter) continue;
		const chapter = chapterByNode.get(nodeId);
		const confidence = normalizeConfidence(latestMistake.event.confidence) ?? 0;
		delayedRetestEntries.push({
			nodeId,
			...(nodeNameById.get(nodeId) ? { nodeName: nodeNameById.get(nodeId) } : {}),
			...(chapter ? { chapterId: chapter.chapterId, chapterTitle: chapter.title } : {}),
			confidence,
			mistakenAt: latestMistake.event.timestamp,
			eventId: latestMistake.event.eventId,
		});
	}
	delayedRetestEntries.sort(
		(a, b) =>
			b.confidence - a.confidence ||
			Date.parse(a.mistakenAt) - Date.parse(b.mistakenAt) ||
			(a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0),
	);

	// Outline-only chapters are assessed only by a real response in a saved
	// session explicitly bound to that chapter and carrying no node targets.
	const outlineAssessedChapters = new Set<string>();
	for (const chat of input.chats ?? []) {
		const context = chat.learningContext;
		if (!context || context.courseId !== input.courseId) continue;
		if (!context.chapterId) continue;
		const targetIds = context.targetNodeIds ?? [];
		if (targetIds.length > 0) continue;
		const chapterNodeIds = chapterNodes.get(context.chapterId) ?? [];
		if (chapterNodeIds.length > 0) continue;
		if (hasRealDiagnosticResponse(chat)) outlineAssessedChapters.add(context.chapterId);
	}

	const assessedChapterIds = sortCourseChapters(input.chapters, input.courseId)
		.filter((chapter) => {
			const ids = chapterNodes.get(chapter.chapterId) ?? [];
			if (ids.some((id) => assessedNodeIds.has(id))) return true;
			return outlineAssessedChapters.has(chapter.chapterId);
		})
		.map((chapter) => chapter.chapterId);

	const skippedSet = new Set<string>();
	for (const rawId of input.skippedNodeIds ?? []) {
		const id = resolveTombstoneChain(rawId, tombstones);
		if (allNodeIds.has(id)) skippedSet.add(id);
	}
	const { independentMethodChoice, dismissedProblems } = analyzePracticeTranscripts(
		input.chats ?? [],
		input.courseId,
		allNodeIds,
		tombstones,
	);

	return {
		stats: {
			delayedIndependentPasses: makeStat(delayedNumerator, delayedDenominator),
			highConfidenceMistakeRecurrence: makeStat(
				recurrenceNumerator,
				recurrenceDenominator,
			),
			independentMethodChoice,
			dismissedProblems,
			skippedPractice: makeStat(skippedSet.size, allNodeIds.size),
			assessedCourseCoverage: makeStat(assessedNodeIds.size, allNodeIds.size),
			assessedChapterCoverage: makeStat(assessedChapterIds.length, allChapterIds.length),
			skeletonChapters: skeletonChapterIds.length,
		},
		delayedRetestEntries,
		assessedNodeIds: [...assessedNodeIds],
		assessedChapterIds,
		allNodeIds: [...allNodeIds],
		allChapterIds,
		skeletonChapterIds,
	};
}

// ─── Public overview / action DTOs (shared by the route and Today UI) ────────

export interface DiagnosticOverviewCourseSummary {
	courseId: string;
	title: string;
	lifecycle: string;
}

export interface DiagnosticOverviewChapter {
	chapterId: string;
	title: string;
	order: number;
	materializationStatus: string;
	nodeCount: number;
	skeleton: boolean;
	completed: boolean;
}

export interface DiagnosticBatchOverview {
	batchId: string;
	index: number;
	chapterIds: string[];
	nodeIds: string[];
	outlineOnlyChapterIds: string[];
	status: "pending" | "in_progress" | "completed" | "skipped";
	chatId?: string;
	startedAt?: string;
	completedAt?: string;
	assessedNodeIds: string[];
	assessedNodeCount: number;
	outlineAssessed: boolean;
}

export interface DiagnosticRunOverview {
	runId: string;
	createdAt: string;
	updatedAt: string;
	status: "active" | "completed";
	batchSize: number;
	currentBatchIndex: number | null;
	totalBatches: number;
	completedBatches: number;
	plannedNodeCount: number;
	plannedChapterCount: number;
	assessedPlannedNodeCount: number;
	outlineChapterCount: number;
	assessedOutlineChapterCount: number;
	skippedNodeIds: string[];
	batches: DiagnosticBatchOverview[];
}

export interface DiagnosticLinkedSessionOverview {
	chatId: string;
	createdAt: string;
	nodeIds: string[];
	chapterIds: string[];
}

export interface DiagnosticCourseOverview {
	courseId: string;
	courseTitle: string;
	goal?: string;
	lifecycle: string;
	chapters: DiagnosticOverviewChapter[];
	run: DiagnosticRunOverview | null;
	mixed: DiagnosticLinkedSessionOverview | null;
	delayedRetest: DiagnosticLinkedSessionOverview | null;
	delayedRetestEntries: DiagnosticDelayedRetestEntry[];
	stats: DiagnosticOutcomeStats;
	hasNodes: boolean;
}

export interface DiagnosticOverviewResponse {
	courses: DiagnosticOverviewCourseSummary[];
	selectedCourseId?: string;
	overview: DiagnosticCourseOverview | null;
}

export interface DiagnosticSessionLaunch {
	chatId: string;
	title: string;
	/** Present only when the target chat still needs its opening turn sent. */
	openingPrompt?: string;
}

/** Compact Today-row summary for a diagnostic state with a ready action. */
export interface TodayDiagnosticPrompt {
	kind: "active_batch" | "delayed_retest";
	courseId: string;
	courseTitle: string;
	label: string;
	detail: string;
	chatId?: string;
	batchIndex?: number;
	totalBatches?: number;
	dueCount?: number;
}

export interface DiagnosticActionResponse {
	ok: true;
	action: string;
	overview: DiagnosticCourseOverview | null;
	session?: DiagnosticSessionLaunch;
	message?: string;
}
